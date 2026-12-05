/**
 * 出站写①：区域平台减免结算提交的单测。
 *
 * 这一层是本产品**第一条真正把数据送出院的写**，因此测的不是「能不能发出去」，
 * 而是「会不会多发一笔」：
 *
 * 1. **每个请求都必须带 `Idempotency-Key` 与 `Authorization: Bearer`**——
 *    少一个头，这笔提交就不具备「重投只产生一笔结算」的性质；
 * 2. **重试不换键、报文逐字节相同**——退避重试时换一个键等于新开一笔结算；
 * 3. **401 / 404 / 4xx 一律不重试**——重试一百次也是错的，只是把结算日拖长；
 * 4. **5xx / 连接失败 / 超时才重试**，且重试预算有上限；
 * 5. **回执解析失败即整批挂起**，不静默改数——不把「解析不出来」猜成
 *    「受理了 0 条」；
 * 6. **报文字段按结算清单口径齐备**：键一律在，取不到的值是 null（空项）。
 *
 * 测试替身（假的 POST 客户端）**只出现在本文件**；产品代码里没有替身。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_SUBMIT_BACKOFF_MS,
  DEFAULT_SUBMIT_MAX_ATTEMPTS,
  DEFAULT_SUBMIT_TIMEOUT_MS,
  REGIONAL_SUBMIT_OUTCOME_LABELS_ZH,
  REGIONAL_SETTLEMENT_PATH,
  REGIONAL_SUBMIT_OUTCOMES,
  RegionalPostError,
  SETTLEMENT_BODY_FIELDS,
  SETTLEMENT_FIELD_BASIS,
  buildSettlementBody,
  classifySubmitStatus,
  createRegionalSettlementOutbound,
  idempotencyKeyMatchesBatch,
  parseSettlementReceipt,
  submitWaiverSettlement,
  sumYuanStrings,
  yuanToCents,
  type RegionalPostClient,
  type RegionalPostRequest,
  type RegionalPostResponse,
} from '../../src/outbound/regional-submit.ts';
import { isOutboundTimeout } from '../../src/workflow/receipt.ts';
import { isKnownErrorCode } from '../../src/workflow/errors.ts';
import { idempotencyKeyFor } from '../../src/workflow/idempotency.ts';

const BASE_URL = 'https://regional.example.gov.cn';
const TOKEN = 'test-token-0123456789';
const BATCH_NO = 'DEMO-BATCH-0001';
const CATALOG_VERSION = 'CAT-DEMO-A';
const IDEMPOTENCY_KEY = `${BATCH_NO}-${CATALOG_VERSION}`;

/** 记录收到的每次请求（用于断言请求头与报文）。 */
interface CapturedRequest extends RegionalPostRequest {
  attempt: number;
}

class FakePostClient implements RegionalPostClient {
  readonly captured: CapturedRequest[] = [];
  private readonly responder: (
    request: RegionalPostRequest,
    attempt: number,
  ) => RegionalPostResponse | Promise<RegionalPostResponse>;

  constructor(
    responder: (
      request: RegionalPostRequest,
      attempt: number,
    ) => RegionalPostResponse | Promise<RegionalPostResponse>,
  ) {
    this.responder = responder;
  }

  async post(request: RegionalPostRequest): Promise<RegionalPostResponse> {
    this.captured.push({ ...request, attempt: this.captured.length + 1 });
    return await this.responder(request, this.captured.length);
  }
}

/** 抛网络失败的假客户端。 */
class FailingPostClient implements RegionalPostClient {
  readonly captured: CapturedRequest[] = [];
  private readonly kind: 'timeout' | 'network';

  constructor(kind: 'timeout' | 'network') {
    this.kind = kind;
  }

  async post(request: RegionalPostRequest): Promise<RegionalPostResponse> {
    this.captured.push({ ...request, attempt: this.captured.length + 1 });
    throw new RegionalPostError(
      this.kind,
      this.kind === 'timeout' ? '结算提交超时（上限 10000 毫秒）' : '结算提交网络失败（TypeError）',
    );
  }
}

const SAMPLE_ITEMS = [
  {
    case_id: 'CASE-0001',
    institution_code: 'H000000000000010',
    project_code: 'PRJ-LAB-URATE',
    patient_ref: '脱敏居民-001',
    original_amount: '220.00',
    waiver_amount: '220.00',
    payable_amount: '0.00',
    basis_clause: '第十九条、第二十八条',
  },
  {
    case_id: 'CASE-0002',
    institution_code: 'H000000000000010',
    project_code: 'PRJ-IMG-CT',
    patient_ref: '脱敏居民-002',
    original_amount: '350.50',
    waiver_amount: '350.50',
    payable_amount: '0.00',
    basis_clause: '第十八条、第二十八条',
  },
];

/** 一份合法的平台回执。 */
function okReceiptBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    receipt_no: `${BATCH_NO}-0001`,
    batch_no: BATCH_NO,
    idempotency_key: IDEMPOTENCY_KEY,
    accepted_count: 2,
    rejected: [],
    ...overrides,
  });
}

const BASE_OPTIONS = {
  batch_no: BATCH_NO,
  catalog_version: CATALOG_VERSION,
  idempotency_key: IDEMPOTENCY_KEY,
  items: SAMPLE_ITEMS,
  env: { REGIONAL_PLATFORM_BASE_URL: BASE_URL, REGIONAL_PLATFORM_TOKEN: TOKEN },
  backoff_ms: 0,
  sleep: async () => {},
};

/* ------------------------------------------------------------------ *
 * ① 正常提交
 * ------------------------------------------------------------------ */

test('正常提交：请求头带 Bearer 与 Idempotency-Key，解析出回执信封', async () => {
  const client = new FakePostClient(() => ({ status: 200, body: okReceiptBody() }));
  const result = await submitWaiverSettlement({ ...BASE_OPTIONS, client });

  assert.equal(result.ok, true);
  assert.equal(result.outcome, 'submitted');
  assert.equal(result.error_code, null);
  assert.equal(result.attempts, 1);
  assert.equal(result.hold_batch, false);
  assert.ok(result.receipt);
  assert.equal(result.receipt.receipt_no, `${BATCH_NO}-0001`);
  assert.equal(result.receipt.accepted_count, 2);
  assert.deepEqual(result.receipt.rejected, []);
  assert.equal(result.idempotency_key, IDEMPOTENCY_KEY);

  // 每次请求都带幂等键与 Bearer。
  assert.equal(client.captured.length, 1);
  const sent = client.captured[0];
  assert.equal(sent.method, 'POST');
  assert.equal(sent.url, `${BASE_URL}${REGIONAL_SETTLEMENT_PATH}`);
  assert.equal(sent.headers['Authorization'], `Bearer ${TOKEN}`);
  assert.equal(sent.headers['Idempotency-Key'], IDEMPOTENCY_KEY);
  assert.match(sent.headers['Content-Type'] ?? '', /application\/json/);
  assert.equal(sent.timeout_ms, DEFAULT_SUBMIT_TIMEOUT_MS);
});

test('正常提交：报文字段按结算清单口径齐备，键在、值为空项', async () => {
  const client = new FakePostClient(() => ({ status: 200, body: okReceiptBody() }));
  const result = await submitWaiverSettlement({ ...BASE_OPTIONS, client });

  const body = JSON.parse(client.captured[0].body) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body), [...SETTLEMENT_BODY_FIELDS.top]);

  const items = body['items'] as Record<string, unknown>[];
  assert.equal(items.length, 2);
  for (const item of items) {
    assert.deepEqual(Object.keys(item), [...SETTLEMENT_BODY_FIELDS.item]);
  }

  const totals = body['totals'] as Record<string, unknown>;
  assert.deepEqual(Object.keys(totals), [...SETTLEMENT_BODY_FIELDS.totals]);
  assert.equal(totals['total_amount'], '570.50');
  assert.equal(totals['waiver_amount_total'], '570.50');
  assert.equal(totals['payable_amount_total'], '0.00');
  assert.equal(totals['item_count'], 2);

  // 报文与结果里的 body 一致（留痕用）。
  assert.deepEqual(result.body, body);
});

test('报文字段依据表覆盖每一个报文字段（不自造字段）', () => {
  const declared = new Set<string>();
  for (const spec of SETTLEMENT_FIELD_BASIS) declared.add(spec.field);
  const all = [
    ...SETTLEMENT_BODY_FIELDS.top,
    ...SETTLEMENT_BODY_FIELDS.item,
    ...SETTLEMENT_BODY_FIELDS.totals,
  ];
  for (const field of all) {
    assert.ok(declared.has(field), `报文字段 ${field} 缺少依据登记`);
  }
  // 依据里不得出现无出处的条目。
  for (const spec of SETTLEMENT_FIELD_BASIS) {
    assert.ok(spec.source.trim() !== '', `字段 ${spec.field} 的依据为空`);
    assert.ok(spec.clause_zh.trim() !== '', `字段 ${spec.field} 的口径说明为空`);
  }
});

test('取不到的值写成 null（§3「有则必填，无则空项」），键不缺失', async () => {
  const client = new FakePostClient(() => ({ status: 200, body: okReceiptBody() }));
  await submitWaiverSettlement({
    ...BASE_OPTIONS,
    items: [
      {
        case_id: 'CASE-0003',
        institution_code: null,
        project_code: '',
        patient_ref: null,
        original_amount: '',
        waiver_amount: '',
        payable_amount: '',
        basis_clause: '第二十八条',
      },
    ],
    client,
  });

  const body = JSON.parse(client.captured[0].body) as {
    items: Record<string, unknown>[];
    totals: Record<string, unknown>;
  };
  const item = body.items[0];
  assert.equal(item['institution_code'], null);
  assert.equal(item['project_code'], null);
  assert.equal(item['patient_ref'], null);
  assert.equal(item['original_amount'], null);
  // 合计不拿缺项按 0 凑：任一项缺失则合计为 null。
  assert.equal(body.totals['total_amount'], null);
  assert.equal(body.totals['item_count'], 1);
});

/* ------------------------------------------------------------------ *
 * ② 401
 * ------------------------------------------------------------------ */

test('401：报凭据失效固定码，不重试，一次都不多发', async () => {
  const client = new FakePostClient(() => ({ status: 401, body: '{"error":"token expired"}' }));
  const result = await submitWaiverSettlement({ ...BASE_OPTIONS, client });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'credentials_expired');
  assert.equal(result.error_code, 'platform_credentials_expired');
  assert.equal(result.attempts, 1);
  assert.equal(client.captured.length, 1);
  assert.equal(result.hold_batch, true);
  assert.match(result.hold_reason_zh ?? '', /挂起/);
});

/* ------------------------------------------------------------------ *
 * ③ 404
 * ------------------------------------------------------------------ */

test('404：报端点不配固定码，不重试', async () => {
  const client = new FakePostClient(() => ({ status: 404, body: '{"error":"not found"}' }));
  const result = await submitWaiverSettlement({ ...BASE_OPTIONS, client });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'not_found');
  assert.equal(result.error_code, 'integration_config_invalid');
  assert.equal(result.attempts, 1);
  assert.equal(client.captured.length, 1);
  assert.match(result.reason_zh ?? '', /端点/);
});

/* ------------------------------------------------------------------ *
 * ④ 5xx：可重试，退避后仍失败
 * ------------------------------------------------------------------ */

test('5xx：退避重试到上限，每次都带同一幂等键与逐字节相同的报文', async () => {
  const client = new FakePostClient(() => ({ status: 503, body: '{"error":"busy"}' }));
  const sleeps: number[] = [];
  const result = await submitWaiverSettlement({
    ...BASE_OPTIONS,
    client,
    backoff_ms: DEFAULT_SUBMIT_BACKOFF_MS,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'unreachable');
  assert.equal(result.error_code, 'webhook_failed');
  assert.equal(result.attempts, DEFAULT_SUBMIT_MAX_ATTEMPTS);
  assert.equal(client.captured.length, DEFAULT_SUBMIT_MAX_ATTEMPTS);

  // 每次请求的幂等键一致，报文逐字节一致（重试不换键、不换报文）。
  const bodies = new Set(client.captured.map((c) => c.body));
  assert.equal(bodies.size, 1);
  for (const sent of client.captured) {
    assert.equal(sent.headers['Idempotency-Key'], IDEMPOTENCY_KEY);
    assert.equal(sent.headers['Authorization'], `Bearer ${TOKEN}`);
  }

  // 退避是指数的：基数 × 2^(n-1)。
  assert.equal(sleeps.length, DEFAULT_SUBMIT_MAX_ATTEMPTS - 1);
  assert.equal(sleeps[0], DEFAULT_SUBMIT_BACKOFF_MS);
  assert.equal(sleeps[1], DEFAULT_SUBMIT_BACKOFF_MS * 2);
});

test('5xx 后重试成功：只用一次外发结算，回执正常解析', async () => {
  let calls = 0;
  const client = new FakePostClient(() => {
    calls += 1;
    return calls === 1
      ? { status: 500, body: '{"error":"boom"}' }
      : { status: 200, body: okReceiptBody() };
  });
  const result = await submitWaiverSettlement({ ...BASE_OPTIONS, client });

  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.outcome, 'submitted');
  assert.equal(client.captured.length, 2);
  assert.equal(client.captured[0].headers['Idempotency-Key'], client.captured[1].headers['Idempotency-Key']);
});

test('4xx（除 401/404 外）：不重试，报拒收固定码', async () => {
  const client = new FakePostClient(() => ({ status: 422, body: '{"error":"bad batch"}' }));
  const result = await submitWaiverSettlement({ ...BASE_OPTIONS, client });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'rejected');
  assert.equal(result.error_code, 'settlement_rejected');
  assert.equal(result.attempts, 1);
  assert.equal(client.captured.length, 1);
});

test('3xx：不跟随重定向，报配置不合规，不把令牌带去别处', async () => {
  const client = new FakePostClient(() => ({ status: 302, body: '' }));
  const result = await submitWaiverSettlement({ ...BASE_OPTIONS, client });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'redirected');
  assert.equal(result.error_code, 'integration_config_invalid');
  assert.equal(result.attempts, 1);
});

/* ------------------------------------------------------------------ *
 * ⑤ 超时
 * ------------------------------------------------------------------ */

test('超时：退避重试到上限后报超时，幂等键全程不变', async () => {
  const client = new FakePostClient(() => {
    throw new RegionalPostError('timeout', '结算提交超时（上限 10000 毫秒）');
  });
  const result = await submitWaiverSettlement({ ...BASE_OPTIONS, client });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'timed_out');
  assert.equal(result.error_code, 'webhook_failed');
  assert.equal(result.attempts, DEFAULT_SUBMIT_MAX_ATTEMPTS);
  for (const sent of client.captured) {
    assert.equal(sent.headers['Idempotency-Key'], IDEMPOTENCY_KEY);
  }
});

/* ------------------------------------------------------------------ *
 * ⑥ 响应解析失败
 * ------------------------------------------------------------------ */

test('回执解析失败：报固定码并整批挂起，不静默改数', async () => {
  const client = new FakePostClient(() => ({ status: 200, body: '{"accepted_count":2}' }));
  const result = await submitWaiverSettlement({ ...BASE_OPTIONS, client });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'invalid_receipt');
  assert.equal(result.error_code, 'regional_receipt_invalid');
  assert.equal(result.receipt, null);
  assert.equal(result.hold_batch, true);
  assert.match(result.hold_reason_zh ?? '', /挂起/);
  // 受理条数没解析出来就不许填 0——「缺失 ≠ 零」这条纪律同样管回执。
  assert.doesNotMatch(result.hold_reason_zh ?? '', /受理 0 条/);
});

test('回执解析失败：受理条数不是整数、驳回明细结构不对，逐项指名', () => {
  const bad = parseSettlementReceipt(JSON.stringify({ receipt_no: 'R-1', accepted_count: '2' }));
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.equal(bad.failure.error_code, 'regional_receipt_invalid');
    assert.equal(bad.failure.field, 'accepted_count');
  }

  const badRejected = parseSettlementReceipt(
    JSON.stringify({ receipt_no: 'R-1', accepted_count: 1, rejected: [{ reason_code: 'X' }] }),
  );
  assert.equal(badRejected.ok, false);
  if (!badRejected.ok) {
    assert.equal(badRejected.failure.field, 'rejected[0].case_id');
  }

  const notJson = parseSettlementReceipt('not json at all');
  assert.equal(notJson.ok, false);
  if (!notJson.ok) {
    assert.equal(notJson.failure.field, null);
  }
});

test('回执解析：逐条驳回明细被解析出来（部分成功时按条落库用）', () => {
  const parsed = parseSettlementReceipt(
    JSON.stringify({
      receipt_no: `${BATCH_NO}-0002`,
      accepted_count: 1,
      rejected: [{ case_id: 'CASE-0002', reason_code: 'ITEM_NOT_IN_CATALOG', reason_zh: '不在互认目录内' }],
    }),
  );
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.receipt.accepted_count, 1);
    assert.equal(parsed.receipt.rejected.length, 1);
    assert.equal(parsed.receipt.rejected[0].case_id, 'CASE-0002');
    assert.equal(parsed.receipt.rejected[0].reason_code, 'ITEM_NOT_IN_CATALOG');
  }
});

/* ------------------------------------------------------------------ *
 * 幂等键纪律
 * ------------------------------------------------------------------ */

test('幂等键与批次号对不上：一次都不外发', async () => {
  const client = new FakePostClient(() => ({ status: 200, body: okReceiptBody() }));
  const result = await submitWaiverSettlement({
    ...BASE_OPTIONS,
    idempotency_key: 'OTHER-BATCH-0009-CAT-DEMO-A',
    client,
  });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'idempotency_key_mismatch');
  assert.equal(result.attempts, 0);
  assert.equal(client.captured.length, 0);
  assert.equal(result.hold_batch, true);
});

test('幂等键口径与引擎一致：<批次号>-<互认目录版本>', () => {
  assert.equal(idempotencyKeyFor(BATCH_NO, [CATALOG_VERSION]), IDEMPOTENCY_KEY);
  assert.equal(idempotencyKeyMatchesBatch(IDEMPOTENCY_KEY, BATCH_NO), true);
  assert.equal(idempotencyKeyMatchesBatch('OTHER-0001-CAT-DEMO-A', BATCH_NO), false);
  assert.equal(idempotencyKeyMatchesBatch('', BATCH_NO), false);
});

/* ------------------------------------------------------------------ *
 * 凭据纪律
 * ------------------------------------------------------------------ */

test('凭据不齐：指名缺哪个环境变量，一次都不外发', async () => {
  const client = new FakePostClient(() => ({ status: 200, body: okReceiptBody() }));
  const result = await submitWaiverSettlement({
    ...BASE_OPTIONS,
    env: { REGIONAL_PLATFORM_BASE_URL: BASE_URL },
    client,
  });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'integration_config_invalid');
  assert.equal(client.captured.length, 0);
  assert.match(result.reason_zh ?? '', /REGIONAL_PLATFORM_TOKEN/);
});

/* ------------------------------------------------------------------ *
 * 端口适配
 * ------------------------------------------------------------------ */

test('端口适配：成功时把回执交给引擎（回执号 / 受理条数 / 驳回明细）', async () => {
  const outbound = createRegionalSettlementOutbound({
    client: new FakePostClient(() => ({ status: 200, body: okReceiptBody() })),
    env: { REGIONAL_PLATFORM_BASE_URL: BASE_URL, REGIONAL_PLATFORM_TOKEN: TOKEN },
    backoff_ms: 0,
    sleep: async () => {},
  });

  const receipt = await outbound.submit({
    batch_no: BATCH_NO,
    catalog_version: CATALOG_VERSION,
    idempotency_key: IDEMPOTENCY_KEY,
    items: SAMPLE_ITEMS,
  });
  assert.equal(receipt.receipt_no, `${BATCH_NO}-0001`);
  assert.equal(receipt.accepted_count, 2);
  assert.deepEqual(receipt.rejected, []);
});

test('端口适配：超时抛的是引擎认得的超时信号（走「先查回执再决定重投」）', async () => {
  const outbound = createRegionalSettlementOutbound({
    client: new FailingPostClient('timeout'),
    env: { REGIONAL_PLATFORM_BASE_URL: BASE_URL, REGIONAL_PLATFORM_TOKEN: TOKEN },
    max_attempts: 1,
    backoff_ms: 0,
    sleep: async () => {},
  });

  await assert.rejects(
    () =>
      outbound.submit({
        batch_no: BATCH_NO,
        catalog_version: CATALOG_VERSION,
        idempotency_key: IDEMPOTENCY_KEY,
        items: SAMPLE_ITEMS,
      }),
    (err: unknown) => {
      assert.equal(isOutboundTimeout(err), true);
      return true;
    },
  );
});

test('端口适配：解析失败抛固定码并带 hold_batch，批次停在挂起', async () => {
  const outbound = createRegionalSettlementOutbound({
    client: new FakePostClient(() => ({ status: 200, body: '{"accepted_count":1}' })),
    env: { REGIONAL_PLATFORM_BASE_URL: BASE_URL, REGIONAL_PLATFORM_TOKEN: TOKEN },
    backoff_ms: 0,
    sleep: async () => {},
  });

  await assert.rejects(
    () =>
      outbound.submit({
        batch_no: BATCH_NO,
        catalog_version: CATALOG_VERSION,
        idempotency_key: IDEMPOTENCY_KEY,
        items: SAMPLE_ITEMS,
      }),
    (err: unknown) => {
      const workflowError = err as { code?: string; details?: Record<string, unknown> };
      assert.equal(workflowError.code, 'regional_receipt_invalid');
      assert.equal(workflowError.details?.['hold_batch'], true);
      return true;
    },
  );
});

test('端口适配：claim 同一幂等键只取得一次', async () => {
  const outbound = createRegionalSettlementOutbound({
    client: new FakePostClient(() => ({ status: 200, body: okReceiptBody() })),
    env: { REGIONAL_PLATFORM_BASE_URL: BASE_URL, REGIONAL_PLATFORM_TOKEN: TOKEN },
  });

  const first = await outbound.claim(IDEMPOTENCY_KEY);
  const second = await outbound.claim(IDEMPOTENCY_KEY);
  assert.equal(first.claimed, true);
  assert.equal(second.claimed, false);
  assert.equal(second.key, IDEMPOTENCY_KEY);
});

/* ------------------------------------------------------------------ *
 * 词表与口径
 * ------------------------------------------------------------------ */

test('结局词表固定，且每个结局都能对上引擎的固定错误码', () => {
  assert.deepEqual([...REGIONAL_SUBMIT_OUTCOMES], [
    'submitted',
    'credentials_expired',
    'not_found',
    'rejected',
    'redirected',
    'unreachable',
    'timed_out',
    'invalid_receipt',
  ]);
  for (const outcome of REGIONAL_SUBMIT_OUTCOMES) {
    assert.ok(REGIONAL_SUBMIT_OUTCOME_LABELS_ZH[outcome].trim() !== '');
  }
  // 引擎侧的错误码都是词表内的（WorkflowError 构造时校验，这里提前断言）。
  for (const code of [
    'platform_credentials_expired',
    'integration_config_invalid',
    'settlement_rejected',
    'webhook_failed',
    'regional_receipt_invalid',
    'idempotency_key_mismatch',
  ]) {
    assert.equal(isKnownErrorCode(code), true, `${code} 不在错误码词表内`);
  }
});

test('状态码分类：只有 5xx 可重试，401/404/其它 4xx/3xx 都不可重试', () => {
  assert.equal(classifySubmitStatus(200).retryable, false);
  assert.equal(classifySubmitStatus(401).retryable, false);
  assert.equal(classifySubmitStatus(403).retryable, false);
  assert.equal(classifySubmitStatus(404).retryable, false);
  assert.equal(classifySubmitStatus(409).retryable, false);
  assert.equal(classifySubmitStatus(422).retryable, false);
  assert.equal(classifySubmitStatus(302).retryable, false);
  assert.equal(classifySubmitStatus(500).retryable, true);
  assert.equal(classifySubmitStatus(503).retryable, true);
});

test('金额：分整数运算，缺失不等于零', () => {
  assert.equal(yuanToCents('220.00'), 22000);
  assert.equal(yuanToCents('0.01'), 1);
  assert.equal(yuanToCents('0.005'), null);
  assert.equal(yuanToCents(''), null);
  assert.equal(yuanToCents(null), null);
  // 0 是 0（参与合计），null 是缺失（不参与，合计为 null）。
  assert.equal(sumYuanStrings(['1.00', '0.00']), '1.00');
  assert.equal(sumYuanStrings(['1.00', null]), null);
  assert.equal(sumYuanStrings([]), '0.00');
});

test('报文组装：空字符串归一成 null（空项），依据条款号原样带出', () => {
  const body = buildSettlementBody({
    batch_no: BATCH_NO,
    catalog_version: CATALOG_VERSION,
    items: [
      {
        case_id: 'CASE-0001',
        institution_code: '  ',
        project_code: 'PRJ-LAB-URATE',
        patient_ref: '脱敏居民-001',
        original_amount: '220.00',
        waiver_amount: '220.00',
        payable_amount: '0.00',
        basis_clause: '第十九条、第二十八条',
      },
    ],
  });
  assert.equal(body.items[0].institution_code, null);
  assert.equal(body.items[0].basis_clause, '第十九条、第二十八条');
  assert.equal(body.batch_no, BATCH_NO);
  assert.equal(body.catalog_version, CATALOG_VERSION);
});
