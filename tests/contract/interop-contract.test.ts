/**
 * 对接契约测试：按 `docs/interop-spec.md` 跑。
 *
 * 这一层验的不是「函数返回了什么」，而是**规范里写的那些要求，产品真的做到了**。
 * 因此它用**本地替身**（真起的 HTTP 服务）+ **真实 `fetch` 客户端**：
 * 路径、方法、请求头、报文字节、回执结构都走真实协议路径。
 * 替身同时执行规范里的硬要求（路径不对 404、令牌不对 401、缺幂等键 400、
 * 报文缺键 400），所以「不合规的报文能过」这件事在契约层就露出来了。
 *
 * 四条契约用例（对应规范第 8 节）：
 *
 * 1. **提交 → 回执核对**：请求符合规范 2.1；回执可归属到本批；逐条受理状态齐备。
 * 2. **部分成功按条落库**：平台部分受理时逐条落库（已受理条不回滚），
 *    固定错误码 `partial_accepted`。
 * 3. **幂等重投不产生第二次外发**：本地 claim 挡住第二次外发；即使外发出去，
 *    平台侧按 `Idempotency-Key` 去重，**只受理一笔**、回执号不变。
 * 4. **报文字段覆盖结算清单必填口径**：报文字段键齐备、取不到为 `null`（空项）、
 *    缺失 ≠ 零；每个字段都能指回一条「文件 + 文号 + 条款」依据（不自造字段）。
 *
 * 外加一条 **W2 院内台账回写**契约：报文符合规范 2.2、用**同一个幂等键**、
 * 回写失败**不回滚**主提交（批次仍为 `submitted`）。
 *
 * **替身不是最终集成面**：最终集成面是规范第 1 节列的真实端点，
 * 凭据从环境变量读（`REGIONAL_PLATFORM_BASE_URL` / `REGIONAL_PLATFORM_TOKEN` /
 * `HIS_BASE_URL` / `HIS_TOKEN`）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  HIS_WRITEBACK_BODY_FIELDS,
  decideWritebackDisposition,
  writebackWaiverBatch,
} from '../../src/outbound/his-writeback.ts';
import {
  REGIONAL_SETTLEMENT_PATH,
  SETTLEMENT_BODY_FIELDS,
  SETTLEMENT_FIELD_BASIS,
  buildSettlementBody,
  submitWaiverSettlement,
} from '../../src/outbound/regional-submit.ts';
import {
  InMemoryIdempotencyClaimStore,
  claimTargetFor,
  idempotencyKeyFor,
} from '../../src/workflow/idempotency.ts';
import {
  InMemorySettlementReceiptStore,
  verifyReceiptEnvelope,
  type SettlementReceiptEnvelope,
} from '../../src/workflow/receipt.ts';
import { isKnownErrorCode } from '../../src/workflow/errors.ts';
import { startHisLedgerStub, startRegionalStub } from './stub-platform.ts';

const PLATFORM_TOKEN = 'contract-platform-token-0123456789';
const HIS_TOKEN = 'contract-his-token-0123456789';
const BATCH_NO = 'CONTRACT-BATCH-0001';
const CATALOG_VERSION = 'CAT-CONTRACT-A';
const IDEMPOTENCY_KEY = idempotencyKeyFor(BATCH_NO, [CATALOG_VERSION]);

/** 规范里的样例明细（脱敏占位）。 */
const ITEMS = [
  {
    case_id: 'CONTRACT-CASE-0001',
    institution_code: 'H000000000000010',
    project_code: 'PRJ-LAB-URATE',
    patient_ref: '脱敏居民-001',
    original_amount: '220.00',
    waiver_amount: '220.00',
    payable_amount: '0.00',
    basis_clause: '第二十八条',
  },
  {
    case_id: 'CONTRACT-CASE-0002',
    institution_code: 'H000000000000010',
    project_code: 'PRJ-EXG-CHEST',
    patient_ref: '脱敏居民-002',
    original_amount: '180.00',
    waiver_amount: '180.00',
    payable_amount: '0.00',
    basis_clause: '第二十八条',
  },
];

/** 提交一次（真实 fetch 客户端 + 本地替身）。 */
async function submit(
  baseUrl: string,
  items: readonly (typeof ITEMS)[number][] = ITEMS,
): Promise<{
  ok: boolean;
  receipt: SettlementReceiptEnvelope | null;
  error_code: string | null;
  attempts: number;
  idempotency_key: string;
  body: unknown;
}> {
  const result = await submitWaiverSettlement({
    batch_no: BATCH_NO,
    catalog_version: CATALOG_VERSION,
    idempotency_key: IDEMPOTENCY_KEY,
    items: items as never,
    env: {
      REGIONAL_PLATFORM_BASE_URL: baseUrl,
      REGIONAL_PLATFORM_TOKEN: PLATFORM_TOKEN,
    },
    backoff_ms: 0,
    sleep: async () => {},
  });
  return {
    ok: result.ok,
    receipt: result.receipt,
    error_code: result.error_code,
    attempts: result.attempts,
    idempotency_key: result.idempotency_key,
    body: result.body,
  };
}

/* ================================================================== *
 * 契约用例①：提交 → 回执核对
 * ================================================================== */

test('契约①：提交报文符合规范 2.1，回执可归属到本批且逐条状态齐备', async () => {
  const stub = await startRegionalStub({ token: PLATFORM_TOKEN });
  try {
    const result = await submit(stub.url);
    assert.equal(result.ok, true);
    assert.equal(result.error_code, null);
    assert.equal(result.attempts, 1);

    // ① 请求本身符合规范：路径、鉴权、幂等键、内容类型。
    assert.equal(stub.hits.length, 1);
    const hit = stub.hits[0];
    assert.equal(hit.method, 'POST');
    assert.equal(hit.url, REGIONAL_SETTLEMENT_PATH);
    assert.equal(hit.authorization, `Bearer ${PLATFORM_TOKEN}`);
    assert.equal(hit.idempotency_key, IDEMPOTENCY_KEY);
    assert.match(hit.content_type, /application\/json/);

    // ② 报文字段齐备（规范 2.1）。
    const body = JSON.parse(hit.body) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), [...SETTLEMENT_BODY_FIELDS.top].sort());
    const items = body['items'] as Record<string, unknown>[];
    assert.equal(items.length, ITEMS.length);
    for (const item of items) {
      assert.deepEqual(Object.keys(item).sort(), [...SETTLEMENT_BODY_FIELDS.item].sort());
    }
    const totals = body['totals'] as Record<string, unknown>;
    assert.deepEqual(Object.keys(totals).sort(), [...SETTLEMENT_BODY_FIELDS.totals].sort());

    // ③ 回执核对：归属明确、逐条受理状态齐备、结论 matched。
    const envelope = result.receipt;
    assert.ok(envelope);
    const verification = verifyReceiptEnvelope(envelope, {
      batch_no: BATCH_NO,
      catalog_version: CATALOG_VERSION,
      idempotency_key: IDEMPOTENCY_KEY,
      submitted_case_ids: ITEMS.map((item) => item.case_id),
    });
    assert.equal(verification.verdict, 'matched');
    assert.equal(verification.error_code, null);
    assert.equal(verification.submitted_count, ITEMS.length);
    assert.equal(verification.accepted_count, ITEMS.length);
    assert.equal(verification.items.length, ITEMS.length);
    assert.deepEqual(
      verification.items.map((item) => item.status),
      ITEMS.map(() => 'accepted'),
    );
    // 回执号按规范回指本批次（`receiptReferencesBatch`）。
    assert.match(envelope.receipt_no, new RegExp(`^${BATCH_NO}-`));
  } finally {
    await stub.close();
  }
});

/* ================================================================== *
 * 契约用例②：部分成功按条落库
 * ================================================================== */

test('契约②：平台部分受理时逐条落库，已受理条不回滚，错误码固定为 partial_accepted', async () => {
  const stub = await startRegionalStub({
    token: PLATFORM_TOKEN,
    reject_case_ids: ['CONTRACT-CASE-0002'],
  });
  try {
    const result = await submit(stub.url);
    assert.equal(result.ok, true);
    const envelope = result.receipt;
    assert.ok(envelope);
    assert.equal(envelope.accepted_count, 1);
    assert.equal(envelope.rejected.length, 1);
    assert.equal(envelope.rejected[0].case_id, 'CONTRACT-CASE-0002');

    const verification = verifyReceiptEnvelope(envelope, {
      batch_no: BATCH_NO,
      catalog_version: CATALOG_VERSION,
      idempotency_key: IDEMPOTENCY_KEY,
      submitted_case_ids: ITEMS.map((item) => item.case_id),
    });
    assert.equal(verification.verdict, 'partial');
    assert.equal(verification.error_code, 'partial_accepted');
    assert.ok(isKnownErrorCode('partial_accepted'));

    // 逐条状态：条数恒等于提交条数，受理 / 驳回各归其位。
    assert.equal(verification.items.length, ITEMS.length);
    const byId = new Map(verification.items.map((item) => [item.case_id, item]));
    assert.equal(byId.get('CONTRACT-CASE-0001')?.status, 'accepted');
    assert.equal(byId.get('CONTRACT-CASE-0001')?.reason_code, null);
    assert.equal(byId.get('CONTRACT-CASE-0002')?.status, 'rejected');
    assert.ok(byId.get('CONTRACT-CASE-0002')?.reason_code);

    // 落库：逐条状态入库，已受理条仍在（不回滚）。
    const store = new InMemorySettlementReceiptStore({
      now: () => new Date('2026-03-01T08:00:00.000Z'),
    });
    const record = await store.recordReceipt(envelope, verification, {
      operator: '医保办对账岗（脱敏）',
      catalog_version: CATALOG_VERSION,
    });
    assert.equal(record.verdict, 'partial');
    assert.equal(record.accepted_count, 1);
    assert.equal(record.rejected_count, 1);

    const stored = await store.listItems(BATCH_NO);
    assert.equal(stored.length, ITEMS.length);
    assert.equal(stored.filter((item) => item.status === 'accepted').length, 1);
    assert.equal(stored.filter((item) => item.status === 'rejected').length, 1);
  } finally {
    await stub.close();
  }
});

/* ================================================================== *
 * 契约用例③：幂等重投不产生第二次外发
 * ================================================================== */

test('契约③：本地 claim 挡住第二次外发，平台侧按键去重只受理一笔', async () => {
  const stub = await startRegionalStub({ token: PLATFORM_TOKEN });
  try {
    // ① 本地 claim 层：第一次取得，第二次命中既有提交 → 不外发。
    const claims = new InMemoryIdempotencyClaimStore({
      now: () => new Date('2026-03-01T08:00:00.000Z'),
    });
    const target = claimTargetFor(BATCH_NO, [CATALOG_VERSION]);
    const first = await claims.claim(target);
    assert.equal(first.acquired, true);
    assert.equal(first.outcome, 'acquired');
    assert.equal(first.idempotency_key, IDEMPOTENCY_KEY);

    const submitted = await submit(stub.url);
    assert.equal(submitted.ok, true);
    const receiptNo = submitted.receipt?.receipt_no ?? '';
    await claims.markSubmitted(target, receiptNo);

    const second = await claims.claim(target);
    assert.equal(second.acquired, false);
    assert.equal(second.outcome, 'duplicate_submitted');
    assert.equal(second.receipt_no, receiptNo);

    // ② 平台侧：即使请求又发出去（claim 丢失、进程重启等），平台按键去重，
    //    仍然只受理一笔，回执号不变。
    const replay = await submit(stub.url);
    assert.equal(replay.ok, true);
    assert.equal(replay.idempotency_key, IDEMPOTENCY_KEY);
    assert.equal(stub.settlements.size, 1);
    assert.equal(replay.receipt?.receipt_no, receiptNo);
    assert.equal(replay.receipt?.accepted_count, ITEMS.length);

    // ③ 重投的报文与第一次逐字节相同（同键、同报文）。
    assert.equal(stub.hits.length, 2);
    assert.equal(stub.hits[0].body, stub.hits[1].body);
    assert.equal(stub.hits[0].idempotency_key, stub.hits[1].idempotency_key);
  } finally {
    await stub.close();
  }
});

/* ================================================================== *
 * 契约用例④：报文字段覆盖结算清单必填口径
 * ================================================================== */

test('契约④：报文字段键齐备、取不到为 null（空项）、缺失 ≠ 零，且每个字段都有依据', () => {
  // ① 键齐备：顶层 / items[] / totals 的字段集与规范一致。
  const body = buildSettlementBody({
    batch_no: BATCH_NO,
    catalog_version: CATALOG_VERSION,
    items: [
      {
        case_id: 'CONTRACT-CASE-0001',
        institution_code: 'H000000000000010',
        project_code: 'PRJ-LAB-URATE',
        patient_ref: '脱敏居民-001',
        original_amount: '220.00',
        // 取不到的金额：空字符串 → 空项（null），不是 0。
        waiver_amount: '',
        payable_amount: '220.00',
        basis_clause: '第二十八条',
      },
    ],
  });
  assert.deepEqual(Object.keys(body).sort(), [...SETTLEMENT_BODY_FIELDS.top].sort());
  assert.deepEqual(Object.keys(body.items[0]).sort(), [...SETTLEMENT_BODY_FIELDS.item].sort());
  assert.deepEqual(Object.keys(body.totals).sort(), [...SETTLEMENT_BODY_FIELDS.totals].sort());

  // ② 空项：键在、值为 null ——「有则必填，无则空项」（结算清单字段规范 §3）。
  assert.equal(body.items[0].waiver_amount, null);
  assert.equal('waiver_amount' in body.items[0], true);

  // ③ 缺失 ≠ 零：缺失项不参与合计，合计为 null 而非 0.00。
  assert.equal(body.totals.waiver_amount_total, null);
  assert.notEqual(body.totals.waiver_amount_total, '0.00');
  // 其余分项齐全的合计照常算出。
  assert.equal(body.totals.total_amount, '220.00');
  assert.equal(body.totals.payable_amount_total, '220.00');
  assert.equal(body.totals.item_count, 1);

  // ④ 不自造字段：每个出站字段都能指回一条「文件 + 文号 + 条款」依据。
  const basisFields = new Set(SETTLEMENT_FIELD_BASIS.map((entry) => entry.field));
  const outboundFields = [
    ...SETTLEMENT_BODY_FIELDS.top,
    ...SETTLEMENT_BODY_FIELDS.item,
    ...SETTLEMENT_BODY_FIELDS.totals,
  ];
  for (const field of outboundFields) {
    assert.ok(basisFields.has(field), `报文字段 ${field} 没有依据条目`);
  }
  for (const entry of SETTLEMENT_FIELD_BASIS) {
    assert.match(entry.source, /domain\/dictionaries\/医保结算清单字段规范\.md|国卫医发|医保办发|医保发/);
  }

  // ⑤ 结算清单必填口径的落法：键齐备的字段一个不少，取不到的值是 null。
  const actualKeys = new Set([
    ...Object.keys(body),
    ...Object.keys(body.items[0]),
    ...Object.keys(body.totals),
  ]);
  for (const field of outboundFields) {
    assert.ok(actualKeys.has(field), `报文字段 ${field} 在实际报文里缺失`);
  }
});

/* ================================================================== *
 * 契约用例⑤：W2 院内台账回写（规范 2.2 + 单向依赖）
 * ================================================================== */

test('契约⑤：院内台账回写报文符合规范 2.2、用同一个幂等键，回写失败不回滚主提交', async () => {
  const platform = await startRegionalStub({ token: PLATFORM_TOKEN });
  const ledger = await startHisLedgerStub({ token: HIS_TOKEN });
  try {
    const submitted = await submit(platform.url);
    assert.equal(submitted.ok, true);
    const receiptNo = submitted.receipt?.receipt_no ?? '';

    // ① 正常回写：报文字段齐备、幂等键与主提交同键。
    const written = await writebackWaiverBatch({
      batch_no: BATCH_NO,
      catalog_version: CATALOG_VERSION,
      receipt_no: receiptNo,
      idempotency_key: IDEMPOTENCY_KEY,
      summary: {
        item_count: ITEMS.length,
        consistent_count: ITEMS.length,
        difference_count: 0,
        undetermined_count: 0,
        refuse_count: 0,
        total_amount: '400.00',
        waiver_amount_total: '400.00',
        payable_amount_total: '0.00',
      },
      env: { HIS_BASE_URL: ledger.url, HIS_TOKEN },
      backoff_ms: 0,
      sleep: async () => {},
    });
    assert.equal(written.ok, true);
    assert.equal(written.writeback_status, 'written');
    assert.equal(written.main_submission_state, 'submitted');
    assert.equal(ledger.hits.length, 1);
    assert.equal(ledger.hits[0].idempotency_key, IDEMPOTENCY_KEY);
    assert.equal(ledger.hits[0].authorization, `Bearer ${HIS_TOKEN}`);
    const writebackBody = JSON.parse(ledger.hits[0].body) as Record<string, unknown>;
    assert.deepEqual(Object.keys(writebackBody).sort(), [...HIS_WRITEBACK_BODY_FIELDS.top].sort());
    const summary = writebackBody['summary'] as Record<string, unknown>;
    assert.deepEqual(Object.keys(summary).sort(), [...HIS_WRITEBACK_BODY_FIELDS.summary].sort());
    assert.equal(writebackBody['receipt_no'], receiptNo);
  } finally {
    await platform.close();
    await ledger.close();
  }

  // ② 院内不可用：回写失败，但主提交**不回滚**（单向依赖）。
  const failingLedger = await startHisLedgerStub({ token: HIS_TOKEN, force_status: 500 });
  try {
    const failed = await writebackWaiverBatch({
      batch_no: BATCH_NO,
      catalog_version: CATALOG_VERSION,
      receipt_no: 'CONTRACT-BATCH-0001-1',
      idempotency_key: IDEMPOTENCY_KEY,
      summary: {
        item_count: ITEMS.length,
        consistent_count: ITEMS.length,
        difference_count: 0,
        undetermined_count: 0,
        refuse_count: 0,
        total_amount: '400.00',
        waiver_amount_total: '400.00',
        payable_amount_total: '0.00',
      },
      env: { HIS_BASE_URL: failingLedger.url, HIS_TOKEN },
      backoff_ms: 0,
      sleep: async () => {},
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.writeback_status, 'pending_writeback');
    assert.equal(failed.main_submission_state, 'submitted');
    const disposition = decideWritebackDisposition(failed);
    assert.equal(disposition.batch_state, 'submitted');
    assert.equal(disposition.writeback_status, 'pending_writeback');
    assert.equal(disposition.needs_retry, true);
  } finally {
    await failingLedger.close();
  }
});

/* ================================================================== *
 * 契约用例⑥：规范文档自身的三节齐备（字段级规范 / 幂等语义 / 错误码表）
 * ================================================================== */

test('契约⑥：interop-spec.md 含字段级规范、幂等语义、错误码表三节，且写明本轮不提供冲正', async () => {
  const { readFile } = await import('node:fs/promises');
  const spec = await readFile(new URL('../../docs/interop-spec.md', import.meta.url), 'utf8');

  assert.match(spec, /^## 2\. 字段级规范/m);
  assert.match(spec, /^## 3\. 幂等语义/m);
  assert.match(spec, /^## 4\. 错误码表/m);
  assert.match(spec, /^## 6\. 冲正与撤回约定（本轮不提供冲正）/m);
  assert.match(spec, /本轮不提供冲正/);
  // 冲正约定必须写明「不得暴露不可用的撤回按钮」。
  assert.match(spec, /不得暴露不可用的撤回/);

  // 错误码表里的码必须都在固定词表内（不允许规范里写一个词表外的码）。
  const { ERROR_CODES } = await import('../../src/workflow/errors.ts');
  const known = new Set<string>(ERROR_CODES.map((spec_) => spec_.code));
  const tableRows = [
    ...spec
      .slice(spec.indexOf('## 4. 错误码表'), spec.indexOf('## 5. 超时与重投约定'))
      .matchAll(/^\| `([a-z_]+)` \| /gm),
  ].map((match) => match[1]);
  assert.ok(tableRows.length >= 30, `错误码表行数偏少：${tableRows.length}`);
  for (const code of tableRows) {
    assert.ok(known.has(code), `规范里的错误码 ${code} 不在固定词表内`);
  }
  // 词表里的每一个码都应在规范里出现（规范是这套词表对外的完整说明）。
  for (const code of known) {
    assert.ok(tableRows.includes(code), `固定词表里的错误码 ${code} 没有写进规范`);
  }

  // 凭据来源与缺失时的启动行为必须写明。
  assert.match(spec, /^## 7\. 凭据来源与读取方式/m);
  assert.match(spec, /拒绝启动并指名变量/);
  for (const envVar of [
    'REGIONAL_PLATFORM_BASE_URL',
    'REGIONAL_PLATFORM_TOKEN',
    'HIS_BASE_URL',
    'HIS_TOKEN',
    'HIS_DB_HOST',
    'HIS_DB_PORT',
    'HIS_DB_USER',
    'HIS_DB_PASSWORD',
  ]) {
    assert.ok(spec.includes(envVar), `规范里没有凭据位 ${envVar}`);
  }
});

/* ================================================================== *
 * 契约用例⑦：spec.md「部署与集成」与本规范三处不打架
 * ================================================================== */

test('契约⑦：spec.md 部署与集成与本规范在边界 / 凭据位 / 替身位置三处一致', async () => {
  const { readFile, access } = await import('node:fs/promises');
  const interop = await readFile(new URL('../../docs/interop-spec.md', import.meta.url), 'utf8');

  // 凭据位：规范里列的凭据变量必须与代码里真正读的那一套**完全相同**。
  const { REGIONAL_BASE_URL_ENV_VAR, REGIONAL_TOKEN_ENV_VAR } = await import(
    '../../src/adapters/regional-catalog.ts'
  );
  const { HIS_BASE_URL_ENV_VAR, HIS_TOKEN_ENV_VAR } = await import(
    '../../src/outbound/his-writeback.ts'
  );
  const { HIS_CREDENTIAL_ENV_VARS, HIS_CHARSET_ENV_VAR } = await import(
    '../../src/adapters/his-db.ts'
  );
  const codeEnvVars = [
    REGIONAL_BASE_URL_ENV_VAR,
    REGIONAL_TOKEN_ENV_VAR,
    HIS_BASE_URL_ENV_VAR,
    HIS_TOKEN_ENV_VAR,
    ...HIS_CREDENTIAL_ENV_VARS,
    HIS_CHARSET_ENV_VAR,
  ];
  const credSection = interop.slice(
    interop.indexOf('## 7. 凭据来源与读取方式'),
    interop.indexOf('## 8. 契约测试与替身位置'),
  );
  for (const envVar of codeEnvVars) {
    assert.ok(credSection.includes(envVar), `规范第 7 节没有凭据位 ${envVar}`);
  }

  // round 根的 spec.md 只在编排仓里存在；项目单独发布时该文件不在，
  // 此时跨文件核对自动跳过（本用例仍然跑完规范自身的一致性断言）。
  let specPath: URL | null = null;
  try {
    await access(new URL('../../../spec.md', import.meta.url));
    specPath = new URL('../../../spec.md', import.meta.url);
  } catch {
    specPath = null;
  }
  if (specPath === null) {
    assert.ok(true, 'round 根 spec.md 不在场（项目已独立发布），跨文件核对跳过');
    return;
  }

  const spec = await readFile(specPath, 'utf8');
  const deploy = spec.slice(
    spec.indexOf('## 部署与集成'),
    spec.indexOf('## 产品化 notes'),
  );

  // ① 边界：写侧两条与规范第 1.1 节一一对应；冲正两边都说不做。
  assert.match(deploy, /写侧＝区域平台减免结算提交 \+ 院内医保结算台账回写/);
  assert.match(deploy, /区域平台冲正\/撤回本轮不实现/);
  assert.match(interop, /POST \{REGIONAL_PLATFORM_BASE_URL\}\/api\/v1\/interop\/waiver-settlements/);
  assert.match(interop, /POST \{HIS_BASE_URL\}\/api\/v1\/settlement\/waiver-batches/);
  assert.match(interop, /本轮不提供冲正/);

  // ② 凭据位：spec.md 点名的凭据变量与代码里那一套逐项相等。
  const specCredLine = deploy
    .split('\n')
    .find((line) => line.includes('**凭据位**'));
  assert.ok(specCredLine, 'spec.md 部署与集成里没有凭据位说明');
  for (const envVar of codeEnvVars) {
    assert.ok(specCredLine.includes(envVar), `spec.md 凭据位少了 ${envVar}`);
  }
  assert.match(specCredLine, /拒绝启动并指名变量/);

  // ③ 替身位置：两边都写明替身不是最终集成面。
  assert.match(deploy, /替身不得成为最终集成面/);
  assert.match(interop, /替身不是最终集成面/);
  assert.match(deploy, /tests\/contract/);
});
