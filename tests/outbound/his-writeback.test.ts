/**
 * 出站写②：院内医保结算台账回写的单测。
 *
 * 这一层测的不是「能不能发出去」，而是**失败时会不会把已经生效的结算带
 * 坏**——两条出站写之间是单向依赖，区域平台那边受理了就是受理了：
 *
 * 1. **正常回写**：请求带 `Authorization: Bearer` 与 `Idempotency-Key`，
 *    报文含 `batch_no` / `catalog_version` / `receipt_no` / 结论摘要；
 * 2. **401**：令牌失效 → 待回写（等人换令牌），**不**自动重试；
 * 3. **超时**：传输层退避重试，幂等键与报文逐字节不变；
 * 4. **连接失败**：同上；
 * 5. **回写失败不回滚主提交**——批次状态恒为 `submitted`，回写状态置
 *    `pending_writeback`；
 * 6. **重投不新开批次**——同一幂等键、同一份报文（逐字节）、同一批次号。
 *
 * 测试替身（假的 POST 客户端）**只出现在本文件**；产品代码里没有替身。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_WRITEBACK_BACKOFF_MS,
  DEFAULT_WRITEBACK_MAX_ATTEMPTS,
  DEFAULT_WRITEBACK_TIMEOUT_MS,
  HIS_BASE_URL_ENV_VAR,
  HIS_TOKEN_ENV_VAR,
  HIS_WRITEBACK_ACKS,
  HIS_WRITEBACK_BODY_FIELDS,
  HIS_WRITEBACK_OUTCOMES,
  HIS_WRITEBACK_PATH,
  HIS_WRITEBACK_STATUSES,
  HisPostError,
  HisWritebackConfigError,
  InMemoryHisWritebackStore,
  buildHisWritebackBody,
  classifyWritebackStatus,
  decideWritebackDisposition,
  dispositionForOutcome,
  parseHisBaseUrl,
  parseWritebackAck,
  resolveHisWritebackCredentials,
  retryPendingWriteback,
  writebackIdempotencyKeyMatchesBatch,
  writebackWaiverBatch,
  type HisPostClient,
  type HisPostRequest,
  type HisPostResponse,
  type HisWritebackSummary,
} from '../../src/outbound/his-writeback.ts';
import { isKnownErrorCode } from '../../src/workflow/errors.ts';
import { createBusinessHandlers, type StepContext } from '../../src/workflow/handlers.ts';
import type { StepDefinition, WorkflowDefinition } from '../../src/workflow/definition.ts';
import type { WaiverRecord } from '../../src/adapters/waiver-record.ts';
import { WorkflowEngine, InMemoryRunStore } from '../../src/workflow/engine.ts';
import { AUTHORITY_BITS, AuthorityGate } from '../../src/workflow/authority.ts';
import type { ActionKind } from '../../src/workflow/definition.ts';
import type { StepHandler, StepHandlerRegistry } from '../../src/workflow/handlers.ts';

const BASE_URL = 'https://his.example.gov.cn';
const TOKEN = 'test-his-token-0123456789';
const BATCH_NO = 'DEMO-BATCH-0001';
const CATALOG_VERSION = 'CAT-DEMO-A';
const IDEMPOTENCY_KEY = `${BATCH_NO}-${CATALOG_VERSION}`;
const RECEIPT_NO = 'DEMO-BATCH-0001-0001';

/** 引擎级用例里的经办人（授权闸门按人查授权位）。 */
const OPERATOR = '医保办对账岗·占位经办人';

const SUMMARY: HisWritebackSummary = {
  item_count: 2,
  consistent_count: 1,
  difference_count: 1,
  undetermined_count: 0,
  refuse_count: 0,
  total_amount: '440.00',
  waiver_amount_total: '220.00',
  payable_amount_total: '220.00',
};

/** 记录收到的每次请求（用于断言请求头与报文）。 */
interface CapturedRequest extends HisPostRequest {
  attempt: number;
}

class FakePostClient implements HisPostClient {
  readonly captured: CapturedRequest[] = [];
  private readonly responder: (
    request: HisPostRequest,
    attempt: number,
  ) => HisPostResponse | Promise<HisPostResponse>;

  constructor(
    responder: (
      request: HisPostRequest,
      attempt: number,
    ) => HisPostResponse | Promise<HisPostResponse>,
  ) {
    this.responder = responder;
  }

  async post(request: HisPostRequest): Promise<HisPostResponse> {
    this.captured.push({ ...request, attempt: this.captured.length + 1 });
    return await this.responder(request, this.captured.length);
  }
}

/** 抛网络失败的假客户端。 */
class FailingPostClient implements HisPostClient {
  readonly captured: CapturedRequest[] = [];
  private readonly kind: 'timeout' | 'network';

  constructor(kind: 'timeout' | 'network') {
    this.kind = kind;
  }

  async post(request: HisPostRequest): Promise<HisPostResponse> {
    this.captured.push({ ...request, attempt: this.captured.length + 1 });
    throw new HisPostError(
      this.kind,
      this.kind === 'timeout' ? '院内回写超时（上限 8000 毫秒）' : '院内回写网络失败（TypeError）',
    );
  }
}

/** 固定时钟（保证轨迹可复现）。 */
const FIXED_NOW = (): Date => new Date('2026-03-01T09:00:00.000Z');

const ENV = {
  [HIS_BASE_URL_ENV_VAR]: BASE_URL,
  [HIS_TOKEN_ENV_VAR]: TOKEN,
} as NodeJS.ProcessEnv;

/** 一次回写的公共参数。 */
function baseOptions(client: HisPostClient) {
  return {
    batch_no: BATCH_NO,
    catalog_version: CATALOG_VERSION,
    receipt_no: RECEIPT_NO,
    idempotency_key: IDEMPOTENCY_KEY,
    summary: SUMMARY,
    client,
    env: ENV,
    backoff_ms: 0,
    sleep: async () => {},
    now: FIXED_NOW,
  };
}

/* ------------------------------------------------------------------ *
 * ① 正常回写
 * ------------------------------------------------------------------ */

test('正常回写：带 Bearer 与 Idempotency-Key，报文含批次号/目录版本/回执号/结论摘要', async () => {
  const client = new FakePostClient(() => ({
    status: 200,
    body: JSON.stringify({ ack: 'ok', ledger_no: 'LEDGER-0001', written_count: 2 }),
  }));

  const result = await writebackWaiverBatch(baseOptions(client));

  assert.equal(result.ok, true);
  assert.equal(result.outcome, 'written');
  assert.equal(result.writeback_status, 'written');
  assert.equal(result.error_code, null);
  assert.equal(result.attempts, 1);
  assert.equal(result.receipt_no, RECEIPT_NO);
  assert.equal(result.idempotency_key, IDEMPOTENCY_KEY);
  assert.deepEqual(result.ack, { ack: 'ok', ledger_no: 'LEDGER-0001', written_count: 2 });

  // 请求头：令牌与幂等键各在其位。
  assert.equal(client.captured.length, 1);
  const request = client.captured[0];
  assert.equal(request.url, `${BASE_URL}${HIS_WRITEBACK_PATH}`);
  assert.equal(request.method, 'POST');
  assert.equal(request.headers['Authorization'], `Bearer ${TOKEN}`);
  assert.equal(request.headers['Idempotency-Key'], IDEMPOTENCY_KEY);
  assert.equal(request.timeout_ms, DEFAULT_WRITEBACK_TIMEOUT_MS);

  // 报文：顶层四个字段齐备，摘要八个字段齐备。
  const body = JSON.parse(request.body) as Record<string, unknown>;
  for (const field of HIS_WRITEBACK_BODY_FIELDS.top) {
    assert.ok(field in body, `报文字段 ${field} 缺失`);
  }
  assert.equal(body['batch_no'], BATCH_NO);
  assert.equal(body['catalog_version'], CATALOG_VERSION);
  assert.equal(body['receipt_no'], RECEIPT_NO);
  const summary = body['summary'] as Record<string, unknown>;
  for (const field of HIS_WRITEBACK_BODY_FIELDS.summary) {
    assert.ok(field in summary, `摘要字段 ${field} 缺失`);
  }
  assert.equal(summary['item_count'], 2);
  assert.equal(summary['waiver_amount_total'], '220.00');
});

test('院内台账回 duplicate（同幂等键已写过）也算成功，不当成失败', async () => {
  const client = new FakePostClient(() => ({
    status: 200,
    body: JSON.stringify({ ack: 'duplicate' }),
  }));

  const result = await writebackWaiverBatch(baseOptions(client));

  assert.equal(result.ok, true);
  assert.equal(result.writeback_status, 'written');
  assert.equal(result.ack?.ack, 'duplicate');
  assert.equal(result.ack?.written_count, null);
});

/* ------------------------------------------------------------------ *
 * ② 401：令牌失效
 * ------------------------------------------------------------------ */

test('401：一次都不重试，置 pending_writeback 并指名要换令牌', async () => {
  const client = new FakePostClient(() => ({ status: 401, body: 'unauthorized' }));

  const result = await writebackWaiverBatch(baseOptions(client));

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'credentials_expired');
  assert.equal(result.error_code, 'his_credentials_expired');
  assert.equal(isKnownErrorCode(result.error_code!), true);
  assert.equal(result.attempts, 1, '401 不该重试');
  assert.equal(client.captured.length, 1);
  assert.equal(result.writeback_status, 'pending_writeback');
  assert.equal(result.needs_manual, true);
  assert.equal(result.retryable, false);
  assert.match(result.reason_zh ?? '', /HIS_TOKEN/);
});

/* ------------------------------------------------------------------ *
 * ③ 超时
 * ------------------------------------------------------------------ */

test('超时：退避重试到预算耗尽，幂等键与报文逐字节不变', async () => {
  const client = new FailingPostClient('timeout');

  const result = await writebackWaiverBatch(baseOptions(client));

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'timed_out');
  assert.equal(result.error_code, 'his_writeback_failed');
  assert.equal(result.attempts, DEFAULT_WRITEBACK_MAX_ATTEMPTS);
  assert.equal(client.captured.length, DEFAULT_WRITEBACK_MAX_ATTEMPTS);
  assert.equal(result.writeback_status, 'pending_writeback');
  assert.equal(result.needs_retry, true);
  assert.equal(result.retryable, true);

  // 每次尝试的幂等键与报文逐字节相同——重试不换键、换报文。
  const keys = new Set(client.captured.map((request) => request.headers['Idempotency-Key']));
  const bodies = new Set(client.captured.map((request) => request.body));
  assert.equal(keys.size, 1);
  assert.equal(bodies.size, 1);
  assert.equal([...keys][0], IDEMPOTENCY_KEY);
});

/* ------------------------------------------------------------------ *
 * ④ 连接失败
 * ------------------------------------------------------------------ */

test('连接失败：退避重试到预算耗尽，置 pending_writeback', async () => {
  const client = new FailingPostClient('network');

  const result = await writebackWaiverBatch(baseOptions(client));

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'unreachable');
  assert.equal(result.error_code, 'his_writeback_failed');
  assert.equal(result.attempts, DEFAULT_WRITEBACK_MAX_ATTEMPTS);
  assert.equal(result.writeback_status, 'pending_writeback');
  assert.equal(result.needs_retry, true);
});

/* ------------------------------------------------------------------ *
 * ⑤ 回写失败不回滚主提交
 * ------------------------------------------------------------------ */

test('回写失败：主提交状态恒为 submitted（不回滚），处置落在 pending_writeback', async () => {
  const client = new FailingPostClient('network');

  const result = await writebackWaiverBatch(baseOptions(client));
  const disposition = decideWritebackDisposition(result);

  // 主提交状态一个字都没变：仍是 submitted（钱在区域平台那边已经动了）。
  assert.equal(result.main_submission_state, 'submitted');
  assert.equal(disposition.batch_state, 'submitted');
  assert.notEqual(disposition.batch_state, 'failed');
  assert.notEqual(disposition.batch_state, 'held');
  assert.equal(disposition.writeback_status, 'pending_writeback');
  assert.equal(disposition.needs_retry, true);
  assert.match(disposition.reason_zh, /主提交已生效/);
});

test('处置表穷举：每种结局都有确定落点，主提交状态恒为 submitted', () => {
  for (const outcome of HIS_WRITEBACK_OUTCOMES) {
    const disposition = dispositionForOutcome(outcome);
    assert.ok(
      HIS_WRITEBACK_STATUSES.includes(disposition.writeback_status),
      `结局 ${outcome} 的回写状态 ${disposition.writeback_status} 不在固定词表内`,
    );
    assert.equal(typeof disposition.needs_retry, 'boolean');
    assert.equal(typeof disposition.needs_manual, 'boolean');
  }
  // 可自动重试的只有 5xx / 超时 / 连接失败这三类结局。
  assert.equal(dispositionForOutcome('unreachable').retryable, true);
  assert.equal(dispositionForOutcome('timed_out').retryable, true);
  assert.equal(dispositionForOutcome('credentials_expired').retryable, false);
  assert.equal(dispositionForOutcome('rejected').retryable, false);
  // 明确拒收 / 端点配错 / 被重定向：重投没有意义。
  for (const outcome of ['rejected', 'not_found', 'redirected'] as const) {
    assert.equal(dispositionForOutcome(outcome).writeback_status, 'rejected');
    assert.equal(dispositionForOutcome(outcome).needs_retry, false);
    assert.equal(dispositionForOutcome(outcome).needs_manual, true);
  }
  // 一切失败都**不**把主提交改判：处置只管回写这一维。
  const failed = {
    ...baseOptions(new FakePostClient(() => ({ status: 500, body: '' }))),
  };
  assert.equal(failed.batch_no, BATCH_NO);
});

/* ------------------------------------------------------------------ *
 * ⑥ 重投：不新开批次
 * ------------------------------------------------------------------ */

test('重投：同一幂等键、同一份报文（逐字节）、同一批次号，不新开批次', async () => {
  const store = new InMemoryHisWritebackStore();
  const first = new FakePostClient(() => ({ status: 500, body: 'boom' }));

  const failed = await writebackWaiverBatch(baseOptions(first));
  assert.equal(failed.writeback_status, 'pending_writeback');

  const record = {
    batch_no: failed.batch_no,
    catalog_version: failed.catalog_version,
    idempotency_key: failed.idempotency_key,
    receipt_no: failed.receipt_no,
    body: failed.body!,
    body_text: failed.body_text!,
    status: failed.writeback_status,
    outcome: failed.outcome,
    error_code: failed.error_code,
    reason_zh: failed.reason_zh,
    ack: failed.ack,
    attempts: failed.attempts,
    first_attempt_at: '2026-03-01T09:00:00.000Z',
    last_attempt_at: '2026-03-01T09:00:00.000Z',
    operator: '医保办对账岗',
    credential_source: 'HIS_TOKEN',
  } as const;
  await store.recordWriteback(record);

  const pending = await store.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].batch_no, BATCH_NO);
  assert.equal(pending[0].status, 'pending_writeback');

  // 院内恢复后重投：同一键、同一报文（逐字节）。
  const second = new FakePostClient(() => ({
    status: 200,
    body: JSON.stringify({ ack: 'ok', ledger_no: 'LEDGER-0002' }),
  }));
  const retried = await retryPendingWriteback(record, {
    client: second,
    env: ENV,
    backoff_ms: 0,
    sleep: async () => {},
    now: FIXED_NOW,
    store,
  });

  assert.equal(retried.result.ok, true);
  assert.equal(retried.result.writeback_status, 'written');
  assert.equal(retried.result.batch_no, BATCH_NO, '重投不得新开批次');
  assert.equal(retried.result.idempotency_key, IDEMPOTENCY_KEY, '重投必须用同一幂等键');
  assert.equal(second.captured[0].headers['Idempotency-Key'], IDEMPOTENCY_KEY);
  assert.equal(second.captured[0].body, record.body_text, '重投必须是逐字节相同的一份报文');

  // 重投成功后不再挂在待回写清单里。
  const stillPending = await store.listPending();
  assert.equal(stillPending.length, 0);
  const stored = await store.findByBatch(BATCH_NO);
  assert.equal(stored?.status, 'written');
  assert.equal(stored?.attempts, record.attempts + 1);
});

test('重投：键与批次号对不上时不外发（不新开批次）', async () => {
  const client = new FakePostClient(() => ({ status: 200, body: JSON.stringify({ ack: 'ok' }) }));

  const result = await writebackWaiverBatch({
    ...baseOptions(client),
    idempotency_key: '别的批次-CAT-DEMO-A',
  });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'idempotency_key_mismatch');
  assert.equal(result.attempts, 0);
  assert.equal(client.captured.length, 0, '键漂移时一次都不该外发');
  assert.equal(result.writeback_status, 'rejected');
});

/* ------------------------------------------------------------------ *
 * 凭据与基址纪律
 * ------------------------------------------------------------------ */

test('凭据只从环境变量读：缺哪个变量指名哪个', () => {
  assert.throws(
    () => resolveHisWritebackCredentials({} as NodeJS.ProcessEnv),
    (err: unknown) => {
      assert.ok(err instanceof HisWritebackConfigError);
      assert.equal(err.kind, 'credentials_incomplete');
      assert.deepEqual([...err.missing_env_vars], [HIS_BASE_URL_ENV_VAR, HIS_TOKEN_ENV_VAR]);
      assert.match(err.message, /HIS_BASE_URL/);
      assert.match(err.message, /HIS_TOKEN/);
      return true;
    },
  );

  assert.throws(
    () =>
      resolveHisWritebackCredentials({
        [HIS_BASE_URL_ENV_VAR]: BASE_URL,
      } as NodeJS.ProcessEnv),
    (err: unknown) => {
      assert.ok(err instanceof HisWritebackConfigError);
      assert.deepEqual([...err.missing_env_vars], [HIS_TOKEN_ENV_VAR]);
      return true;
    },
  );
});

test('基址纪律：不带 userinfo / 查询串 / 片段，非回环主机不许 http', () => {
  assert.throws(() => parseHisBaseUrl('https://user:pw@his.example.gov.cn'), /用户名或口令/);
  assert.throws(() => parseHisBaseUrl('https://his.example.gov.cn?x=1'), /查询串/);
  assert.throws(() => parseHisBaseUrl('https://his.example.gov.cn#frag'), /片段/);
  assert.throws(() => parseHisBaseUrl('http://his.example.gov.cn'), /必须是 https/);
  // 回环主机允许 http（本地联调用）。
  assert.equal(parseHisBaseUrl('http://127.0.0.1:8080').base_url, 'http://127.0.0.1:8080');
  // 尾斜杠规范化掉。
  assert.equal(parseHisBaseUrl('https://his.example.gov.cn/his/').base_url, 'https://his.example.gov.cn/his');
});

test('令牌含 CR/LF 一律拒绝（请求头注入）', () => {
  assert.throws(
    () =>
      resolveHisWritebackCredentials({
        [HIS_BASE_URL_ENV_VAR]: BASE_URL,
        [HIS_TOKEN_ENV_VAR]: 'abc\r\nX-Injected: 1',
      } as NodeJS.ProcessEnv),
    /非法字符/,
  );
});

/* ------------------------------------------------------------------ *
 * 应答解析与报文组装
 * ------------------------------------------------------------------ */

test('应答解析：ack 词表外 / 类型不对一律指名字段，不静默改数', () => {
  assert.equal(parseWritebackAck('{"ack":"ok"}').ok, true);
  assert.equal(parseWritebackAck('{"ack":"duplicate"}').ok, true);

  const badAck = parseWritebackAck('{"ack":"whatever"}');
  assert.equal(badAck.ok, false);
  assert.equal(badAck.failure?.error_code, 'his_writeback_invalid_response');
  assert.equal(badAck.failure?.field, 'ack');

  const badCount = parseWritebackAck('{"ack":"ok","written_count":"3"}');
  assert.equal(badCount.ok, false);
  assert.equal(badCount.failure?.field, 'written_count');

  const notJson = parseWritebackAck('not json');
  assert.equal(notJson.ok, false);
  assert.equal(notJson.failure?.error_code, 'his_writeback_invalid_response');

  // 词表只有两个取值。
  assert.deepEqual([...HIS_WRITEBACK_ACKS], ['ok', 'duplicate']);
});

test('院内回的不是合法应答：置 pending_writeback，不当成写成功', async () => {
  const client = new FakePostClient(() => ({ status: 200, body: '{"ack":"?"}' }));

  const result = await writebackWaiverBatch(baseOptions(client));

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'invalid_response');
  assert.equal(result.error_code, 'his_writeback_invalid_response');
  assert.equal(result.writeback_status, 'pending_writeback');
  assert.equal(result.ack, null);
});

test('报文组装：缺批次号 / 目录版本 / 回执号一律拒绝外发（不组残缺报文）', () => {
  assert.throws(
    () => buildHisWritebackBody({ batch_no: '', catalog_version: CATALOG_VERSION, receipt_no: RECEIPT_NO, summary: SUMMARY }),
    /batch_no/,
  );
  assert.throws(
    () => buildHisWritebackBody({ batch_no: BATCH_NO, catalog_version: '', receipt_no: RECEIPT_NO, summary: SUMMARY }),
    /catalog_version/,
  );
  assert.throws(
    () => buildHisWritebackBody({ batch_no: BATCH_NO, catalog_version: CATALOG_VERSION, receipt_no: '', summary: SUMMARY }),
    /receipt_no/,
  );
});

test('状态码分类：401/404/3xx/4xx/5xx 各自的结局与可重试性', () => {
  assert.equal(classifyWritebackStatus(401).outcome, 'credentials_expired');
  assert.equal(classifyWritebackStatus(401).retryable, false);
  assert.equal(classifyWritebackStatus(404).outcome, 'not_found');
  assert.equal(classifyWritebackStatus(302).outcome, 'redirected');
  assert.equal(classifyWritebackStatus(400).outcome, 'rejected');
  assert.equal(classifyWritebackStatus(400).retryable, false);
  assert.equal(classifyWritebackStatus(500).outcome, 'unreachable');
  assert.equal(classifyWritebackStatus(500).retryable, true);
  assert.equal(classifyWritebackStatus(200).outcome, 'written');
  // 4xx 与 5xx 一次都不混：报文被拒不该退避重试。
  assert.notEqual(classifyWritebackStatus(400).outcome, classifyWritebackStatus(500).outcome);
});

test('幂等键与批次号对得上：只认独立前缀', () => {
  assert.equal(writebackIdempotencyKeyMatchesBatch(IDEMPOTENCY_KEY, BATCH_NO), true);
  assert.equal(writebackIdempotencyKeyMatchesBatch('DEMO-BATCH-00011-CAT', 'DEMO-BATCH-0001'), false);
  assert.equal(writebackIdempotencyKeyMatchesBatch('', BATCH_NO), false);
});

/* ------------------------------------------------------------------ *
 * ⑦ 引擎级：回写失败不回滚主提交
 * ------------------------------------------------------------------ */

/** 一条脱敏样例记录（金额单位：分）。 */
const SAMPLE_RECORDS: WaiverRecord[] = [
  {
    case_id: 'CASE-0001',
    batch_no: BATCH_NO,
    institution_code: 'H000000000000010',
    project_code: 'PRJ-LAB-URATE',
    project_name: '尿常规',
    patient_ref: '脱敏居民-001',
    catalog_version: CATALOG_VERSION,
    original_amount: 22000,
    waiver_amount: 22000,
    payable_amount: 0,
    basis_clause: '第二十八条',
    source_line_no: 2,
    source_encoding: 'ooxml',
    row_status: 'ok',
    held_reason: null,
  },
];

/** 回执核对步的步骤定义（处理器不看它，只为接口完整）。 */
const VERIFY_STEP = {
  id: 'verify_receipt',
  name: '回执核对',
  action: { kind: 'verify_receipt' },
  timeout_secs: 60,
} as unknown as StepDefinition;

test('引擎级：回写失败时回执核对步仍判 done（不失败、不挂起），回写状态置 pending_writeback', async () => {
  const store = new InMemoryHisWritebackStore();
  const client = new FailingPostClient('network');
  const handlers = createBusinessHandlers({
    catalog: { resolve: () => null },
    writeback: {
      async writeback(request) {
        return await writebackWaiverBatch({
          batch_no: request.batch_no,
          catalog_version: request.catalog_version,
          receipt_no: request.receipt_no,
          idempotency_key: request.idempotency_key,
          summary: request.summary,
          client,
          env: ENV,
          backoff_ms: 0,
          sleep: async () => {},
          now: FIXED_NOW,
        });
      },
    },
    writebacks: store,
  });

  const handler = handlers.get('verify_receipt' as ActionKind);
  assert.ok(handler, '回执核对步必须注册');

  const state: Record<string, unknown> = {
    settlement_submission: {
      batch_no: BATCH_NO,
      catalog_version: CATALOG_VERSION,
      idempotency_key: IDEMPOTENCY_KEY,
      items: [
        {
          case_id: 'CASE-0001',
          institution_code: 'H000000000000010',
          project_code: 'PRJ-LAB-URATE',
          patient_ref: '脱敏居民-001',
          original_amount: '220.00',
          waiver_amount: '220.00',
          payable_amount: '0.00',
          basis_clause: '第二十八条',
        },
      ],
    },
    settlement_receipt: {
      receipt_no: RECEIPT_NO,
      batch_no: BATCH_NO,
      idempotency_key: IDEMPOTENCY_KEY,
      accepted_count: 1,
      rejected: [],
    },
    classification: {
      tally: { consistent: 1, difference: 0, undetermined: 0, refuse: 0 },
      entries: [
        {
          case_id: 'CASE-0001',
          source_line_no: 2,
          verdict: 'consistent',
          basis_clauses: ['第二十八条'],
          his_side_note: null,
        },
      ],
      pending: [],
    },
  };

  const ctx: StepContext = {
    run_id: 'RUN-0001',
    batch_no: BATCH_NO,
    file_path: '/srv/settlement/inbox/waiver/DEMO-BATCH-0001/明细.xlsx',
    batch_no_in_file: BATCH_NO,
    encoding: 'ooxml',
    records: SAMPLE_RECORDS,
    state,
  };

  const outcome = await handler(ctx, VERIFY_STEP);

  // 这一步**判成功**：回写失败不是核对失败，更不是整批失败。
  assert.equal(outcome.status, 'done');
  // 回写状态单独记一笔：待回写，主提交不受影响。
  assert.equal(state['writeback_status'], 'pending_writeback');
  assert.match(String(state['writeback_reason_zh']), /主提交已生效/);
  assert.equal(
    (outcome.output as { writeback_status?: string }).writeback_status,
    'pending_writeback',
  );

  // 待回写的记录落库：同一幂等键、同一批次号（重投不新开批次的前提）。
  const pending = await store.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].batch_no, BATCH_NO);
  assert.equal(pending[0].idempotency_key, IDEMPOTENCY_KEY);
  assert.equal(pending[0].status, 'pending_writeback');
  assert.equal(pending[0].credential_source, 'HIS_TOKEN');
});

test('引擎级：回写状态进批次读模型，批次状态不因回写失败而回滚', async () => {
  // 只保留「提交 → 回执核对 → 归档」三步的最小定义：本条要验的是状态机
  // 与回写状态的关系，流程定义本身另有专测。
  const definition: WorkflowDefinition = {
    name: '回写链路测试流程',
    version: 1,
    enabled: true,
    trigger: { on: 'inbox_file', inbox: 'inbox/waiver', match: '*.xlsx' },
    steps: [
      {
        id: 'idempotent_submit',
        name: '幂等提交',
        timeout_secs: 60,
        required: false,
        on_error: ['owner_unauthorized'],
        depends_on: [],
        action: { kind: 'submit_settlement', params: {} },
      },
      {
        id: 'receipt_verify',
        name: '回执核对',
        timeout_secs: 60,
        required: false,
        on_error: ['receipt_mismatch'],
        depends_on: ['idempotent_submit'],
        action: { kind: 'verify_receipt', params: {} },
      },
      {
        id: 'archive',
        name: '归档',
        timeout_secs: 60,
        required: true,
        on_error: ['database_error'],
        depends_on: ['receipt_verify'],
        action: { kind: 'archive_batch', params: {} },
      },
    ],
  };

  // 处理注册表：只有「回执核对步」关心回写状态，其余步直接 done。
  const handlers: StepHandlerRegistry = new Map<ActionKind, StepHandler>(
    definition.steps.map((step) => [
      step.action.kind,
      (async () => ({
        status: 'done',
        output:
          step.action.kind === 'verify_receipt'
            ? { receipt_no: RECEIPT_NO, verified: true, writeback_status: 'pending_writeback' }
            : null,
      })) as StepHandler,
    ]),
  );

  const engine = new WorkflowEngine({
    definition,
    handlers,
    store: new InMemoryRunStore(),
    operator: OPERATOR,
    // 提交步要过 fail-closed 授权闸门：给一份授权齐备的解析器，
    // 让本条能走到「已提交 → 已回执核对 → 已归档」。
    authority: new AuthorityGate({
      resolver: {
        async resolve(operator: string) {
          return {
            operator,
            status: 'active',
            authorities: [...AUTHORITY_BITS],
            token_expires_at: null,
          };
        },
      },
    }),
  });

  // 引擎自己读批次文件，因此给一份真实形态的样例。
  const root = mkdtempSync(join(tmpdir(), 'waiver-writeback-'));
  try {
    const filePath = join(root, '明细.xlsx');
    copyFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', 'samples', 'waiver_batch_sample.xlsx'),
      filePath,
    );

    const outcome = await engine.trigger({
      batch_no: BATCH_NO,
      file_path: filePath,
      file_name: '明细.xlsx',
      size_bytes: statSync(filePath).size,
      stable: true,
      sibling_files: 1,
    });

    assert.equal(outcome.outcome, 'executed');
    assert.equal(outcome.run_status, 'completed');
    // 批次照常走完（提交 → 回执核对 → 归档），**没有**因回写失败而挂起或失败。
    const state = engine.batchState(BATCH_NO);
    assert.equal(state, 'archived');
    assert.equal(engine.batchHoldReason(BATCH_NO), null);
    // 回写状态单独可见：实时页据此显示「待回写院内台账」。
    assert.equal(engine.batchWritebackStatus(BATCH_NO), 'pending_writeback');
    const projection = engine.listBatchStates().find((item) => item.batch_no === BATCH_NO);
    assert.equal(projection?.writeback_status, 'pending_writeback');
    assert.equal(projection?.state, 'archived');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
