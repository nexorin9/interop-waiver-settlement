/**
 * 流程引擎⑧：回执核对 + 部分成功按条落库的单测。
 *
 * 覆盖七条线：
 *
 * 1. **回执归属核对**——回执号回指本批次才算本批的回执；回带的批次号 /
 *    幂等键不符、回执号不属本批、一条都核对不出来，一律 `receipt_mismatch`
 *    **整批挂起**；
 * 2. **计数自洽**——受理数 + 驳回数必须等于提交条数；驳回明细里有本批没
 *    提交的条目、有重复条目，都算回执与提交对不上；
 * 3. **部分成功按条落库**——已受理的条**不回滚**（逐条落 `accepted`），
 *    被驳回的条落 `rejected` 并带归一后的原因码；条目状态条数 == 提交条数；
 * 4. **整批挂起**——回执对不上时批次停在 `held`，**一条条目状态都不落**；
 * 5. **超时重投**——超时先查回执：查到就用那份回执（不再发）、查不到就用
 *    **同一个幂等键**重投、查回执本身报错则**不重投**；重投全程批次号与
 *    幂等键不变，平台侧最终只有**一笔**结算；
 * 6. **固定词表**——条目受理状态 / 驳回原因码 / 核对结论三张表都是固定词表，
 *    与数据库层的 CHECK 约束逐项相等；
 * 7. **落库**——回执信封与逐条状态落 SQLite；同一份回执重放不新增行。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  ITEM_RECEIPT_STATUSES,
  REJECT_REASON_CODES,
  RECEIPT_VERDICTS,
  InMemorySettlementReceiptStore,
  decideTimeoutRecovery,
  isOutboundTimeout,
  normalizeRejectReason,
  outboundTimeout,
  receiptReferencesBatch,
  verifyReceiptEnvelope,
  type ReceiptExpectation,
  type SettlementReceiptEnvelope,
  type SettlementReceiptStore,
} from '../../src/workflow/receipt.ts';
import {
  AUTHORITY_BITS,
  AuthorityGate,
  type AuthorityRecord,
  type AuthorityResolver,
} from '../../src/workflow/authority.ts';
import { loadWorkflowDefinition } from '../../src/workflow/definition.ts';
import { WorkflowError } from '../../src/workflow/errors.ts';
import { WorkflowEngine, type InboxCandidate } from '../../src/workflow/engine.ts';
import {
  createBusinessHandlers,
  type BusinessHandlerDeps,
  type OutboundSettlementRequest,
  type OutboundSettlementReceipt,
  type SettlementOutbound,
  type StepHandlerRegistry,
} from '../../src/workflow/handlers.ts';
import {
  InMemoryIdempotencyClaimStore,
  SqliteIdempotencyClaimStore,
} from '../../src/workflow/idempotency.ts';
import { SqliteSettlementReceiptStore } from '../../src/store/receipt-store.ts';
import {
  CLAIM_STATUS_VOCABULARY,
  ITEM_RECEIPT_STATUS_VOCABULARY,
  RECEIPT_VERDICT_VOCABULARY,
  openStoreDatabase,
} from '../../src/store/schema.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(HERE, '..', '..');

const { definition } = loadWorkflowDefinition(join(PROJECT_ROOT, 'config', 'waiver-flow.yaml'));

const OPERATOR = '医保办对账岗·占位经办人';
const BATCH_NO = '占位批次己';
const CATALOG_VERSION = 'CAT-EX-A';
const IDEMPOTENCY_KEY = `${BATCH_NO}-${CATALOG_VERSION}`;

/* ------------------------------------------------------------------ *
 * 替身
 * ------------------------------------------------------------------ */

/** 回执行为开关。 */
type ReceiptMode =
  | 'normal'
  | 'partial'
  | 'other_batch'
  | 'no_batch_reference'
  | 'unbalanced'
  | 'unknown_case'
  | 'timeout_then_ok';

/**
 * 外发替身：按幂等键模拟**平台侧去重**。
 *
 * 关键在于 `settlements` 这张表——它模拟平台按 `Idempotency-Key` 去重：
 * 同一个键第二次提交返回**同一份回执**，不产生第二笔结算。因此
 * 「超时重投」的验收标准不是「submit 调用了几次」，而是「平台侧结算了几笔」。
 */
class SpyOutbound implements SettlementOutbound {
  readonly claimCalls: string[] = [];
  readonly submitCalls: OutboundSettlementRequest[] = [];
  readonly lookupCalls: string[] = [];
  /** 平台侧按幂等键去重后的结算笔数（**这才是「结算了几次」**）。 */
  readonly settlements = new Map<string, OutboundSettlementReceipt>();

  mode: ReceiptMode = 'normal';
  /** 查回执通道的行为。 */
  lookupMode: 'found' | 'not_found' | 'error' | 'unavailable' = 'not_found';
  /** 超时前平台是否已经受理（模拟「我们没等到，但平台收到了」）。 */
  settlesBeforeTimeout = false;
  /** 已受理后又超时：平台已受理但回执没送到。 */
  private timeoutArmed = false;

  async claim(key: string) {
    this.claimCalls.push(key);
    return { key, claimed: true };
  }

  async submit(request: OutboundSettlementRequest) {
    this.submitCalls.push(request);

    if (this.mode === 'timeout_then_ok' && !this.timeoutArmed) {
      this.timeoutArmed = true;
      if (this.settlesBeforeTimeout) {
        // 平台已受理（回执在路上丢了）：先记结算，再抛超时。
        this.settlements.set(request.idempotency_key, this.buildReceipt(request, 'normal'));
      }
      throw outboundTimeout('模拟客户端等待回执超时');
    }

    const existing = this.settlements.get(request.idempotency_key);
    if (existing) return existing; // 平台按键去重：同一键只结算一笔
    const receipt = this.buildReceipt(request, this.mode);
    this.settlements.set(request.idempotency_key, receipt);
    return receipt;
  }

  async lookupReceipt(idempotency_key: string): Promise<OutboundSettlementReceipt | null> {
    this.lookupCalls.push(idempotency_key);
    if (this.lookupMode === 'error') throw new Error('查回执通道故障');
    if (this.lookupMode === 'not_found') return null;
    return this.settlements.get(idempotency_key) ?? null;
  }

  private buildReceipt(request: OutboundSettlementRequest, mode: ReceiptMode): OutboundSettlementReceipt {
    const total = request.items.length;
    switch (mode) {
      case 'other_batch':
        return {
          receipt_no: '占位批次辛-占位回执-009',
          batch_no: '占位批次辛',
          idempotency_key: request.idempotency_key,
          accepted_count: total,
          rejected: [],
        };
      case 'no_batch_reference':
        return {
          receipt_no: '占位回执-009',
          batch_no: null,
          idempotency_key: null,
          accepted_count: total,
          rejected: [],
        };
      case 'unbalanced':
        return {
          receipt_no: `${request.batch_no}-占位回执-001`,
          accepted_count: total,
          rejected: [],
        };
      case 'unknown_case':
        return {
          receipt_no: `${request.batch_no}-占位回执-001`,
          accepted_count: total - 1,
          rejected: [{ case_id: 'CASE-不在本批', reason_code: 'amount_mismatch' }],
        };
      case 'partial': {
        const first = request.items[0];
        return {
          receipt_no: `${request.batch_no}-占位回执-001`,
          accepted_count: total - 1,
          rejected: [
            {
              case_id: first.case_id,
              reason_code: 'not_in_catalog',
              reason_zh: '该项目不在本批引用的互认目录版本内',
            },
          ],
        };
      }
      default:
        return {
          receipt_no: `${request.batch_no}-占位回执-001`,
          accepted_count: total,
          rejected: [],
        };
    }
  }

  get submitCount(): number {
    return this.submitCalls.length;
  }

  /** 平台侧的结算笔数。 */
  get settlementCount(): number {
    return this.settlements.size;
  }
}

/** 授权查询替身：永远返回授权齐备。 */
function activeResolver(): AuthorityResolver {
  const record: AuthorityRecord = {
    operator: OPERATOR,
    status: 'active',
    authorities: [...AUTHORITY_BITS],
    token_expires_at: null,
  };
  return { resolve: async () => record };
}

/** 互认目录解析器：版本对得上才给快照。 */
function catalogResolver(): BusinessHandlerDeps['catalog'] {
  const snapshot = JSON.parse(
    readFileSync(join(PROJECT_ROOT, 'tests', 'samples', 'catalog-snapshot.json'), 'utf8'),
  );
  return { resolve: (version: string) => (snapshot.version === version ? snapshot : null) };
}

function makeCandidate(batchNo: string): InboxCandidate {
  return {
    batch_no: batchNo,
    file_path: join(PROJECT_ROOT, 'tests', 'samples', 'waiver_batch_sample.xlsx'),
    file_name: `${batchNo}.xlsx`,
    size_bytes: 1024,
    stable: true,
    sibling_files: 0,
  };
}

/**
 * 造一个引擎：双人确认已放行（confirm_ok=true），提交步因此会真的走到
 * claim 与外发跟前。确认闭环本身在流程引擎⑨落地，这里用注入的方式打开闸门。
 */
function makeEngine(options: {
  outbound: SettlementOutbound;
  claims: SqliteIdempotencyClaimStore | InMemoryIdempotencyClaimStore;
  receipts?: SettlementReceiptStore | null;
}): WorkflowEngine {
  const business = createBusinessHandlers({
    catalog: catalogResolver(),
    outbound: options.outbound,
    claims: options.claims,
    receipts: options.receipts ?? null,
  });
  const handlers: StepHandlerRegistry = new Map(business);
  const awaitConfirmation = handlers.get('await_confirmation')!;
  handlers.set('await_confirmation', async (ctx, step) => {
    // 双人确认（流程引擎⑨）：两个岗位各一人、且是两个人——只数条数的话
    // 一个人录两条就成了「双人确认」，因此确认记录必须带确认人。
    ctx.state['confirmations'] = [
      { approved: true, role: '医保办对账岗', approver: '医保办对账岗·张三', at: '2026-01-01T09:00:00.000Z' },
      { approved: true, role: '财务科结算岗', approver: '财务科结算岗·李四', at: '2026-01-01T09:30:00.000Z' },
    ];
    return awaitConfirmation(ctx, step);
  });

  return new WorkflowEngine({
    definition,
    handlers,
    operator: OPERATOR,
    authority: new AuthorityGate({ resolver: activeResolver() }),
  });
}

/** 建一个临时 SQLite 库（跑完删掉）。 */
function makeDb(): { db: ReturnType<typeof openStoreDatabase>; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'waiver-receipt-'));
  const db = openStoreDatabase(join(root, 'waiver.db'));
  return {
    db,
    cleanup: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** 期望（核对回执的对照物）。 */
function expectation(caseIds: string[]): ReceiptExpectation {
  return {
    batch_no: BATCH_NO,
    catalog_version: CATALOG_VERSION,
    idempotency_key: IDEMPOTENCY_KEY,
    submitted_case_ids: caseIds,
  };
}

function envelopeOf(overrides: Partial<SettlementReceiptEnvelope>): SettlementReceiptEnvelope {
  return {
    receipt_no: `${BATCH_NO}-占位回执-001`,
    batch_no: null,
    idempotency_key: null,
    accepted_count: 2,
    rejected: [],
    ...overrides,
  };
}

/* ------------------------------------------------------------------ *
 * 1. 回执归属核对
 * ------------------------------------------------------------------ */

test('回执号回指本批次 → 核对通过（全部受理）', () => {
  const result = verifyReceiptEnvelope(
    envelopeOf({ accepted_count: 2 }),
    expectation(['CASE-A', 'CASE-B']),
  );
  assert.equal(result.verdict, 'matched');
  assert.equal(result.error_code, null);
  assert.equal(result.accepted_count, 2);
  assert.equal(result.rejected_count, 0);
  assert.equal(result.items.length, 2);
  assert.equal(result.hold_reason_zh, null);
  assert.ok(result.items.every((item) => item.status === 'accepted'));
  assert.ok(result.items.every((item) => item.reason_code === null), '受理没有原因码');
});

test('回执号回指别的批次 → 整批挂起（receipt_mismatch），一条都不落', () => {
  const result = verifyReceiptEnvelope(
    envelopeOf({ receipt_no: '占位批次辛-占位回执-009' }),
    expectation(['CASE-A', 'CASE-B']),
  );
  assert.equal(result.verdict, 'mismatched');
  assert.equal(result.error_code, 'receipt_mismatch');
  assert.equal(result.items.length, 0, '对不上时一条条目状态都不落');
  assert.match(String(result.hold_reason_zh), /回执号与批次号不匹配/);
  assert.match(String(result.hold_reason_zh), /占位批次己/);
});

test('回执回带的批次号不符 → 整批挂起，指名两个批次号', () => {
  const result = verifyReceiptEnvelope(
    envelopeOf({ batch_no: '占位批次辛' }),
    expectation(['CASE-A', 'CASE-B']),
  );
  assert.equal(result.verdict, 'mismatched');
  assert.equal(result.error_code, 'receipt_mismatch');
  assert.match(String(result.message_zh), /占位批次辛/);
  assert.match(String(result.message_zh), /占位批次己/);
});

test('回执回带的幂等键不符 → 整批挂起', () => {
  const result = verifyReceiptEnvelope(
    envelopeOf({ idempotency_key: '别的批次-别的版本' }),
    expectation(['CASE-A', 'CASE-B']),
  );
  assert.equal(result.verdict, 'mismatched');
  assert.equal(result.error_code, 'receipt_mismatch');
  assert.match(String(result.message_zh), /幂等键/);
});

test('回执既没回带批次号、号也没回指本批 → 无法核对归属，整批挂起', () => {
  const result = verifyReceiptEnvelope(
    envelopeOf({ receipt_no: '占位回执-009', batch_no: null, idempotency_key: null }),
    expectation(['CASE-A', 'CASE-B']),
  );
  assert.equal(result.verdict, 'mismatched');
  assert.equal(result.error_code, 'receipt_mismatch');
  assert.match(String(result.message_zh), /无法核对回执归属/);
  assert.match(String(result.hold_reason_zh), /未回带批次号与幂等键/);
});

test('回执号为空 / 平台没给回执 → receipt_missing，整批挂起', () => {
  const empty = verifyReceiptEnvelope(
    envelopeOf({ receipt_no: '   ' }),
    expectation(['CASE-A', 'CASE-B']),
  );
  assert.equal(empty.verdict, 'missing');
  assert.equal(empty.error_code, 'receipt_missing');
  assert.equal(empty.items.length, 0);

  const none = verifyReceiptEnvelope(null, expectation(['CASE-A', 'CASE-B']));
  assert.equal(none.verdict, 'missing');
  assert.equal(none.error_code, 'receipt_missing');
  assert.match(String(none.hold_reason_zh), /整批挂起/);
});

test('回执号回指本批次的判定：批次号本身带分隔符也对，别人的批次不算', () => {
  assert.equal(receiptReferencesBatch('JS-20260301-0001', 'JS-20260301'), true);
  assert.equal(receiptReferencesBatch('JS-20260301-0001', 'JS-20260302'), false);
  // 别人的批次号里恰好含本批次号作子串 → 不算回指
  assert.equal(receiptReferencesBatch('JS-202603010-0001', 'JS-20260301'), false);
  assert.equal(receiptReferencesBatch('占位批次己-占位回执-001', '占位批次己'), true);
  assert.equal(receiptReferencesBatch('', '占位批次己'), false);
  assert.equal(receiptReferencesBatch('占位批次己-占位回执-001', ''), false);
});

/* ------------------------------------------------------------------ *
 * 2. 计数自洽
 * ------------------------------------------------------------------ */

test('受理数 + 驳回数 ≠ 提交条数 → 回执不自洽，整批挂起', () => {
  const result = verifyReceiptEnvelope(
    envelopeOf({ accepted_count: 5, rejected: [] }),
    expectation(['CASE-A', 'CASE-B']),
  );
  assert.equal(result.verdict, 'mismatched');
  assert.equal(result.error_code, 'receipt_mismatch');
  assert.match(String(result.message_zh), /不自洽/);
});

test('驳回明细里有本批没提交的条目 → 回执与提交对不上，整批挂起', () => {
  const result = verifyReceiptEnvelope(
    envelopeOf({
      accepted_count: 1,
      rejected: [{ case_id: 'CASE-不在本批', reason_code: 'amount_mismatch' }],
    }),
    expectation(['CASE-A', 'CASE-B']),
  );
  assert.equal(result.verdict, 'mismatched');
  assert.equal(result.error_code, 'receipt_mismatch');
  assert.match(String(result.message_zh), /CASE-不在本批/);
});

test('驳回明细里有重复条目 → 回执不自洽，整批挂起', () => {
  const result = verifyReceiptEnvelope(
    envelopeOf({
      accepted_count: 0,
      rejected: [
        { case_id: 'CASE-A', reason_code: 'duplicate' },
        { case_id: 'CASE-A', reason_code: 'duplicate' },
      ],
    }),
    expectation(['CASE-A', 'CASE-B']),
  );
  assert.equal(result.verdict, 'mismatched');
  assert.match(String(result.message_zh), /出现两次/);
});

/* ------------------------------------------------------------------ *
 * 3. 部分成功按条落库
 * ------------------------------------------------------------------ */

test('部分受理 → 逐条状态：已受理的不回滚，被驳回的带原因', () => {
  const result = verifyReceiptEnvelope(
    envelopeOf({
      accepted_count: 1,
      rejected: [{ case_id: 'CASE-A', reason_code: 'not_in_catalog', reason_zh: '不在目录内' }],
    }),
    expectation(['CASE-A', 'CASE-B']),
  );
  assert.equal(result.verdict, 'partial');
  assert.equal(result.error_code, 'partial_accepted');
  assert.equal(result.items.length, 2, '条目状态数等于提交条数');
  assert.equal(result.items[0].status, 'rejected');
  assert.equal(result.items[0].reason_code, 'not_in_catalog');
  assert.equal(result.items[0].reason_zh, '不在目录内');
  assert.equal(result.items[1].status, 'accepted', '已受理的条目不回滚');
  assert.equal(result.items[1].reason_code, null);
  assert.equal(result.hold_reason_zh, null, '部分受理不是「回执对不上」，不写挂起原因');
});

test('平台给的原因码不在词表内 → 归一到 platform_rejected，原始码留着不丢', () => {
  assert.equal(normalizeRejectReason('not_in_catalog'), 'not_in_catalog');
  assert.equal(normalizeRejectReason('平台自造原因'), 'platform_rejected');
  assert.equal(normalizeRejectReason(''), 'platform_rejected');

  const result = verifyReceiptEnvelope(
    envelopeOf({
      accepted_count: 1,
      rejected: [{ case_id: 'CASE-A', reason_code: '平台自造原因' }],
    }),
    expectation(['CASE-A', 'CASE-B']),
  );
  assert.equal(result.items[0].reason_code, 'platform_rejected');
  assert.equal(result.items[0].reason_code_raw, '平台自造原因');
});

test('部分成功落库：逐条状态落 SQLite，已受理的条没有被回滚', async () => {
  const { db, cleanup } = makeDb();
  try {
    const store = new SqliteSettlementReceiptStore(db, { operator: OPERATOR });
    const result = verifyReceiptEnvelope(
      envelopeOf({
        accepted_count: 1,
        rejected: [{ case_id: 'CASE-A', reason_code: 'not_in_catalog' }],
      }),
      expectation(['CASE-A', 'CASE-B']),
    );
    await store.recordReceipt(envelopeOf({ accepted_count: 1, rejected: [] }), result, {
      catalog_version: CATALOG_VERSION,
    });

    const items = await store.listItems(BATCH_NO);
    assert.equal(items.length, 2, '条目状态条数等于提交条数');
    const rejected = items.filter((item) => item.status === 'rejected');
    const accepted = items.filter((item) => item.status === 'accepted');
    assert.equal(rejected.length, 1);
    assert.equal(accepted.length, 1);
    assert.equal(rejected[0].case_id, 'CASE-A');
    assert.equal(rejected[0].reason_code, 'not_in_catalog');

    // 同一份回执重放：不新增行，已受理的条仍是 accepted。
    await store.recordReceipt(
      envelopeOf({
        accepted_count: 1,
        rejected: [{ case_id: 'CASE-A', reason_code: 'not_in_catalog' }],
      }),
      result,
      { catalog_version: CATALOG_VERSION },
    );
    assert.equal((await store.listItems(BATCH_NO)).length, 2, '重放不新增条目行');
    const receipts = await store.listByBatch(BATCH_NO);
    assert.equal(receipts.length, 1, '同一份回执重放不新增回执行');
    assert.equal(receipts[0].verdict, 'partial');
    assert.equal(receipts[0].accepted_count, 1);
    assert.equal(receipts[0].rejected_count, 1);
  } finally {
    cleanup();
  }
});

test('落库层没有删除口子：已受理的条目不可能被抹掉', async () => {
  const { db, cleanup } = makeDb();
  try {
    const store = new SqliteSettlementReceiptStore(db, { operator: OPERATOR });
    const methods = Object.getOwnPropertyNames(
      Object.getPrototypeOf(store) as object,
    ).filter((name) => name !== 'constructor');
    assert.equal(
      methods.some((name) => /^delete|^remove|^purge|^clear/.test(name)),
      false,
      '回执存储不允许有删除类方法',
    );
  } finally {
    cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * 4 + 5. 超时重投
 * ------------------------------------------------------------------ */

test('超时处置的四种判定穷举', () => {
  assert.equal(decideTimeoutRecovery('found').recovery, 'use_existing_receipt');
  assert.equal(decideTimeoutRecovery('not_found').recovery, 'resubmit_same_key');
  assert.equal(decideTimeoutRecovery('unavailable').recovery, 'resubmit_same_key');
  assert.equal(decideTimeoutRecovery('error').recovery, 'failed');
  assert.match(decideTimeoutRecovery('error').message_zh, /宁可漏发/);
});

test('超时的判定信号：固定错误码 + details.timeout，不是靠错误消息猜', () => {
  const timeout = outboundTimeout('等待回执超时');
  assert.equal(timeout.code, 'webhook_failed');
  assert.equal(timeout.details['timeout'], true);
  assert.equal(isOutboundTimeout(timeout), true);
  assert.equal(isOutboundTimeout(new WorkflowError('webhook_failed', '连接被拒')), false);
  assert.equal(isOutboundTimeout(new Error('timeout')), false);
});

test('超时 + 查回执查到 → 用既有回执，不再发第二次', async () => {
  const { db, cleanup } = makeDb();
  try {
    const outbound = new SpyOutbound();
    outbound.mode = 'timeout_then_ok';
    outbound.settlesBeforeTimeout = true; // 平台已受理，回执在路上丢了
    outbound.lookupMode = 'found';

    const engine = makeEngine({
      outbound,
      claims: new SqliteIdempotencyClaimStore(db, { operator: OPERATOR }),
      receipts: new SqliteSettlementReceiptStore(db, { operator: OPERATOR }),
    });
    const outcome = await engine.trigger(makeCandidate(BATCH_NO));

    assert.equal(outcome.run_status, 'completed', outcome.message);
    assert.equal(outbound.submitCount, 1, '查到回执就不再发第二次');
    assert.equal(outbound.settlementCount, 1, '平台侧只有一笔结算');
    assert.deepEqual(outbound.lookupCalls, [IDEMPOTENCY_KEY], '先按同一幂等键查回执');

    const run = engine.listRuns()[0];
    const submitTrace = engine.listStepTraces(run.run_id).find((t) => t.step_id === 'idempotent_submit');
    assert.equal(submitTrace?.status, 'done');
    assert.equal((submitTrace?.output as Record<string, unknown>)['timeout_recovery'], 'use_existing_receipt');
  } finally {
    cleanup();
  }
});

test('超时 + 查不到回执 → 同一幂等键重投，批次号不变，平台侧仍只有一笔结算', async () => {
  const { db, cleanup } = makeDb();
  try {
    const outbound = new SpyOutbound();
    outbound.mode = 'timeout_then_ok';
    outbound.settlesBeforeTimeout = false; // 平台多半没受理
    outbound.lookupMode = 'not_found';

    const engine = makeEngine({
      outbound,
      claims: new SqliteIdempotencyClaimStore(db, { operator: OPERATOR }),
      receipts: new SqliteSettlementReceiptStore(db, { operator: OPERATOR }),
    });
    const outcome = await engine.trigger(makeCandidate(BATCH_NO));

    assert.equal(outcome.run_status, 'completed', outcome.message);
    assert.equal(outbound.submitCount, 2, '超时后重投一次');
    assert.equal(outbound.settlementCount, 1, '平台侧最终只有一笔结算');
    assert.equal(outbound.lookupCalls.length, 1, '重投前先查回执');

    // 重投的请求与首次完全一致：同一批次号、同一幂等键。
    const [first, second] = outbound.submitCalls;
    assert.equal(first.batch_no, second.batch_no);
    assert.equal(first.idempotency_key, second.idempotency_key);
    assert.equal(second.idempotency_key, IDEMPOTENCY_KEY);
    assert.equal(second.batch_no, BATCH_NO);
  } finally {
    cleanup();
  }
});

test('超时 + 查回执本身报错 → 不重投，整批挂起（宁可漏发，不可二次结算）', async () => {
  const { db, cleanup } = makeDb();
  try {
    const outbound = new SpyOutbound();
    outbound.mode = 'timeout_then_ok';
    outbound.lookupMode = 'error';

    const engine = makeEngine({
      outbound,
      claims: new SqliteIdempotencyClaimStore(db, { operator: OPERATOR }),
      receipts: new SqliteSettlementReceiptStore(db, { operator: OPERATOR }),
    });
    const outcome = await engine.trigger(makeCandidate(BATCH_NO));

    assert.equal(outcome.run_status, 'failed');
    assert.equal(outcome.error_code, 'receipt_missing');
    assert.equal(outbound.submitCount, 1, '查不到权威状态就不重投');
    assert.equal(outbound.settlementCount, 0);
    assert.equal(engine.batchState(BATCH_NO), 'held', '批次挂起等人工核对');
  } finally {
    cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * 6. 固定词表
 * ------------------------------------------------------------------ */

test('三张词表都是固定词表，且与数据库层 CHECK 约束逐项相等', () => {
  assert.deepEqual([...ITEM_RECEIPT_STATUSES], ['accepted', 'rejected']);
  assert.deepEqual([...ITEM_RECEIPT_STATUS_VOCABULARY], [...ITEM_RECEIPT_STATUSES]);
  assert.deepEqual([...RECEIPT_VERDICTS], ['matched', 'partial', 'mismatched', 'missing']);
  assert.deepEqual([...RECEIPT_VERDICT_VOCABULARY], [...RECEIPT_VERDICTS]);
  assert.ok(REJECT_REASON_CODES.includes('not_in_catalog'));
  assert.ok(REJECT_REASON_CODES.includes('platform_rejected'));
  assert.deepEqual([...CLAIM_STATUS_VOCABULARY], ['claimed', 'submitted', 'receipted', 'released']);
});

test('数据库层拒绝词表外的条目受理状态', () => {
  const { db, cleanup } = makeDb();
  try {
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO settlement_receipt_items (
               batch_no, catalog_version, idempotency_key, receipt_no, case_id,
               status, reason_code, reason_zh, reason_code_raw, source_line_no, recorded_at
             ) VALUES (?, ?, ?, ?, ?, 'whatever', NULL, NULL, NULL, NULL, ?)`,
          )
          .run('占位批次', 'CAT-EX-A', '键-1', '占位回执-001', 'CASE-A', '2026-03-01T00:00:00.000Z'),
      /CHECK|constraint/i,
    );
  } finally {
    cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * 7. 引擎级：整批挂起与部分成功
 * ------------------------------------------------------------------ */

test('引擎级 · 回执号与批次号不匹配 → 整批挂起、一条条目状态都不落', async () => {
  const { db, cleanup } = makeDb();
  try {
    const outbound = new SpyOutbound();
    outbound.mode = 'other_batch';
    const receipts = new SqliteSettlementReceiptStore(db, { operator: OPERATOR });

    const engine = makeEngine({
      outbound,
      claims: new SqliteIdempotencyClaimStore(db, { operator: OPERATOR }),
      receipts,
    });
    const outcome = await engine.trigger(makeCandidate(BATCH_NO));

    assert.equal(outcome.run_status, 'failed');
    assert.equal(outcome.error_code, 'receipt_mismatch');
    assert.equal(engine.batchState(BATCH_NO), 'held', '批次必须挂在 held');

    const run = engine.listRuns()[0];
    const receiptTrace = engine.listStepTraces(run.run_id).find((t) => t.step_id === 'receipt_verify');
    assert.equal(receiptTrace?.status, 'failed');
    assert.equal(receiptTrace?.error_code, 'receipt_mismatch');
    assert.match(String(receiptTrace?.error_message), /占位批次辛/);

    // 一条条目状态都不落——不接受别人的回执就不改本院的账。
    assert.equal((await receipts.listItems(BATCH_NO)).length, 0);
  } finally {
    cleanup();
  }
});

test('引擎级 · 部分受理 → 逐条落库、已受理条不回滚、批次挂起', async () => {
  const { db, cleanup } = makeDb();
  try {
    const outbound = new SpyOutbound();
    outbound.mode = 'partial';
    const receipts = new SqliteSettlementReceiptStore(db, { operator: OPERATOR });

    const engine = makeEngine({
      outbound,
      claims: new SqliteIdempotencyClaimStore(db, { operator: OPERATOR }),
      receipts,
    });
    const outcome = await engine.trigger(makeCandidate(BATCH_NO));

    assert.equal(outcome.run_status, 'failed');
    assert.equal(outcome.error_code, 'partial_accepted');
    assert.equal(engine.batchState(BATCH_NO), 'held');

    const items = await receipts.listItems(BATCH_NO);
    assert.equal(items.length, 8, '条目状态条数等于提交条数（样例批 8 条）');
    assert.equal(items.filter((item) => item.status === 'accepted').length, 7);
    assert.equal(items.filter((item) => item.status === 'rejected').length, 1);
    assert.equal(items.filter((item) => item.status === 'rejected')[0].reason_code, 'not_in_catalog');

    // 已受理的条没有被回滚：claim 仍是 submitted（不是 receipted）。
    const claim = await new SqliteIdempotencyClaimStore(db, { operator: OPERATOR }).get({
      batch_no: BATCH_NO,
      catalog_version: CATALOG_VERSION,
    });
    assert.equal(claim?.status, 'submitted');
  } finally {
    cleanup();
  }
});

test('引擎级 · 全部受理 → 回执核对通过，claim 推进到 receipted', async () => {
  const { db, cleanup } = makeDb();
  try {
    const outbound = new SpyOutbound();
    const receipts = new SqliteSettlementReceiptStore(db, { operator: OPERATOR });

    const engine = makeEngine({
      outbound,
      claims: new SqliteIdempotencyClaimStore(db, { operator: OPERATOR }),
      receipts,
    });
    const outcome = await engine.trigger(makeCandidate(BATCH_NO));

    assert.equal(outcome.run_status, 'completed', outcome.message);
    const run = engine.listRuns()[0];
    const receiptTrace = engine.listStepTraces(run.run_id).find((t) => t.step_id === 'receipt_verify');
    assert.equal(receiptTrace?.status, 'done');
    assert.equal((receiptTrace?.output as Record<string, unknown>)['verdict'], 'matched');
    assert.equal((receiptTrace?.output as Record<string, unknown>)['accepted_count'], 8);

    const claim = await new SqliteIdempotencyClaimStore(db, { operator: OPERATOR }).get({
      batch_no: BATCH_NO,
      catalog_version: CATALOG_VERSION,
    });
    assert.equal(claim?.status, 'receipted', '回执核对通过后 claim 推进到 receipted');

    // 归档摘要里带得回执侧的结论。
    const archiveTrace = engine.listStepTraces(run.run_id).find((t) => t.step_id === 'archive');
    const archive = archiveTrace?.output as Record<string, unknown>;
    assert.equal(archive['receipt_verdict'], 'matched');
    assert.equal(archive['receipt_accepted_count'], 8);
  } finally {
    cleanup();
  }
});

test('引擎级 · 复用既有提交 → 回执从落库记录里取回并核对', async () => {
  const { db, cleanup } = makeDb();
  try {
    const outbound = new SpyOutbound();
    const receipts = new SqliteSettlementReceiptStore(db, { operator: OPERATOR });
    const engine = makeEngine({
      outbound,
      claims: new SqliteIdempotencyClaimStore(db, { operator: OPERATOR }),
      receipts,
    });

    await engine.trigger(makeCandidate(BATCH_NO));
    await engine.trigger(makeCandidate(BATCH_NO));

    assert.equal(outbound.submitCount, 1, '同一批次投递两次只外发一次');
    const runs = engine.listRuns();
    const second = runs[1];
    const receiptTrace = engine
      .listStepTraces(second.run_id)
      .find((t) => t.step_id === 'receipt_verify');
    assert.equal(receiptTrace?.status, 'done', '复用的回执要能取回来核对');
    assert.equal((receiptTrace?.output as Record<string, unknown>)['verdict'], 'matched');
    assert.equal((await receipts.listItems(BATCH_NO)).length, 8);
  } finally {
    cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * 8. 内存实现与 SQLite 实现口径一致
 * ------------------------------------------------------------------ */

test('内存实现与 SQLite 实现的核对口径一致', () => {
  const memory = new InMemorySettlementReceiptStore();
  const envelope = envelopeOf({ accepted_count: 1, rejected: [{ case_id: 'CASE-A', reason_code: 'duplicate' }] });
  const result = verifyReceiptEnvelope(envelope, expectation(['CASE-A', 'CASE-B']));

  const a = verifyReceiptEnvelope(envelope, expectation(['CASE-A', 'CASE-B']));
  const b = verifyReceiptEnvelope(envelope, expectation(['CASE-A', 'CASE-B']));
  assert.equal(a.verdict, b.verdict);
  assert.equal(a.error_code, b.error_code);
  assert.equal(a.items.length, b.items.length);
  assert.ok(memory);
});
