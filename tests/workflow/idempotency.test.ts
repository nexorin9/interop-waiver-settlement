/**
 * 流程引擎⑦：幂等 claim（同一批次不产生第二次外发）的单测。
 *
 * 覆盖八条线：
 *
 * 1. **幂等键与 claim 目标**——键是 `<批次号>-<互认目录版本>`，键与目标同源；
 * 2. **纯判定函数**——三种结局逐条穷举（取得 / 进行中 / 命中既有提交）；
 * 3. **固定词表**——claim 状态四个词，不允许自由文本；
 * 4. **持久 claim**——SQLite 落库，同一 (批次, 版本) 只落一行；
 * 5. **唯一约束**——绕过应用直接插第二行被数据库拒绝；
 * 6. **状态流转**——claimed → submitted（回填回执号）→ receipted；
 *    released 后可重新取得；已回执的 claim 不允许释放（二次扣款防线）；
 * 7. **同批次投递 3 次 → 外发调用数 = 1**（引擎级主路径断言）；
 * 8. **并发抢同一 claim → 只有一个进入外发**（引擎级 + 存储级）。
 *
 * 另附两条纪律断言：授权闸门拒绝时**不产生 claim 行**；命中既有提交时
 * **复用既有回执号**（下游「回执核对」步骤因此仍能跑，不被跳过）。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  CLAIM_STATUSES,
  InMemoryIdempotencyClaimStore,
  SqliteIdempotencyClaimStore,
  claimTargetFor,
  decideClaim,
  idempotencyKeyFor,
  type IdempotencyTarget,
} from '../../src/workflow/idempotency.ts';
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
  type SettlementOutbound,
  type StepHandlerRegistry,
} from '../../src/workflow/handlers.ts';
import { CLAIM_STATUS_VOCABULARY, openStoreDatabase } from '../../src/store/schema.ts';
import { SqliteSettlementReceiptStore } from '../../src/store/receipt-store.ts';
import type { SettlementReceiptStore } from '../../src/workflow/receipt.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(HERE, '..', '..');

const { definition } = loadWorkflowDefinition(join(PROJECT_ROOT, 'config', 'waiver-flow.yaml'));

const OPERATOR = '医保办对账岗·占位经办人';
const BATCH_NO = '占位批次己';
const CATALOG_VERSION = 'CAT-EX-A';

/* ------------------------------------------------------------------ *
 * 替身
 * ------------------------------------------------------------------ */

/** 外发替身：记录 submit 被调用了几次。 */
class SpyOutbound implements SettlementOutbound {
  readonly claimCalls: string[] = [];
  readonly submitCalls: OutboundSettlementRequest[] = [];

  async claim(key: string) {
    this.claimCalls.push(key);
    return { key, claimed: true };
  }

  async submit(request: OutboundSettlementRequest) {
    this.submitCalls.push(request);
    return {
      // 回执号按对接规范回指本批次（`<批次号>-<流水号>`）：回执核对要靠它
      // 确认「这份回执是本批的」，不回指的回执一律整批挂起。
      receipt_no: `${request.batch_no}-占位回执-001`,
      accepted_count: request.items.length,
      rejected: [],
    };
  }

  get submitCount(): number {
    return this.submitCalls.length;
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
  authority?: AuthorityGate | null;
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
    authority:
      options.authority === undefined
        ? new AuthorityGate({ resolver: activeResolver() })
        : options.authority,
  });
}

/** 建一个临时 SQLite 库（跑完删掉）。 */
function makeDb(): { db: ReturnType<typeof openStoreDatabase>; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'waiver-claim-'));
  const db = openStoreDatabase(join(root, 'waiver.db'));
  return {
    db,
    cleanup: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/* ------------------------------------------------------------------ *
 * 1. 幂等键与 claim 目标
 * ------------------------------------------------------------------ */

test('幂等键：<批次号>-<互认目录版本>；键与 claim 目标同源', () => {
  assert.equal(idempotencyKeyFor(BATCH_NO, [CATALOG_VERSION]), `${BATCH_NO}-${CATALOG_VERSION}`);
  // 多目录版本：排序拼接，同一批次每次算出来一样
  assert.equal(
    idempotencyKeyFor(BATCH_NO, ['2026-Q2', '2026-Q1']),
    `${BATCH_NO}-2026-Q1+2026-Q2`,
  );
  // 顺序不同、同样的版本集合 → 同一个键
  assert.equal(
    idempotencyKeyFor(BATCH_NO, ['2026-Q1', '2026-Q2']),
    idempotencyKeyFor(BATCH_NO, ['2026-Q2', '2026-Q1']),
  );
  // 空版本不参与
  assert.equal(idempotencyKeyFor(BATCH_NO, ['  ', '']), `${BATCH_NO}-`);

  const target = claimTargetFor(BATCH_NO, [CATALOG_VERSION]);
  assert.deepEqual(target, { batch_no: BATCH_NO, catalog_version: CATALOG_VERSION });
  // 键与目标的版本部分必须一致——否则会出现「键一样但目标不一样」的幽灵重复
  assert.ok(`${target.batch_no}-${target.catalog_version}` === idempotencyKeyFor(BATCH_NO, [CATALOG_VERSION]));
});

/* ------------------------------------------------------------------ *
 * 2. 纯判定函数
 * ------------------------------------------------------------------ */

test('纯判定函数：三种结局逐条穷举', () => {
  const target: IdempotencyTarget = { batch_no: BATCH_NO, catalog_version: CATALOG_VERSION };

  // ① 没有既有记录 → 取得
  const fresh = decideClaim(null, target);
  assert.equal(fresh.outcome, 'acquired');
  assert.equal(fresh.acquired, true);
  assert.equal(fresh.status, 'claimed');
  assert.equal(fresh.receipt_no, null);
  assert.equal(fresh.existing, null);

  const base = {
    idempotency_key: `${BATCH_NO}-${CATALOG_VERSION}`,
    batch_no: BATCH_NO,
    catalog_version: CATALOG_VERSION,
    receipt_no: null,
    run_id: 'run-0001',
    operator: OPERATOR,
    claimed_at: '2026-03-01T00:00:00.000Z',
    updated_at: '2026-03-01T00:00:00.000Z',
    release_reason: null,
  };

  // ② 已占坑、提交进行中 → 不并发外发
  const inProgress = decideClaim({ ...base, status: 'claimed' }, target);
  assert.equal(inProgress.outcome, 'in_progress');
  assert.equal(inProgress.acquired, false);
  assert.match(inProgress.message_zh, /正在进行中/);

  // ③ 已提交 → 复用既有回执号，不外发
  const submitted = decideClaim(
    { ...base, status: 'submitted', receipt_no: `${BATCH_NO}-占位回执-001` },
    target,
  );
  assert.equal(submitted.outcome, 'duplicate_submitted');
  assert.equal(submitted.acquired, false);
  assert.equal(submitted.receipt_no, `${BATCH_NO}-占位回执-001`);
  assert.match(submitted.message_zh, /命中既有提交/);

  // ④ 已回执 → 同上
  const receipted = decideClaim(
    { ...base, status: 'receipted', receipt_no: `${BATCH_NO}-占位回执-001` },
    target,
  );
  assert.equal(receipted.outcome, 'duplicate_submitted');
  assert.equal(receipted.receipt_no, `${BATCH_NO}-占位回执-001`);

  // ⑤ 人工释放过 → 可以重新取得
  const released = decideClaim({ ...base, status: 'released', release_reason: '线下已处理' }, target);
  assert.equal(released.outcome, 'acquired');
  assert.equal(released.acquired, true);
});

/* ------------------------------------------------------------------ *
 * 3. 固定词表
 * ------------------------------------------------------------------ */

test('claim 状态是固定词表，数据库层与应用层一致', () => {
  assert.deepEqual([...CLAIM_STATUSES], ['claimed', 'submitted', 'receipted', 'released']);
  assert.deepEqual([...CLAIM_STATUS_VOCABULARY], [...CLAIM_STATUSES]);
});

/* ------------------------------------------------------------------ *
 * 4 + 5. 持久 claim 与唯一约束
 * ------------------------------------------------------------------ */

test('持久 claim：同一 (批次, 目录版本) 只落一行，第二次取不到', async () => {
  const { db, cleanup } = makeDb();
  try {
    const store = new SqliteIdempotencyClaimStore(db, { operator: OPERATOR });
    const target = { batch_no: BATCH_NO, catalog_version: CATALOG_VERSION };

    const first = await store.claim(target, { run_id: 'run-0001' });
    assert.equal(first.acquired, true);

    const second = await store.claim(target, { run_id: 'run-0002' });
    assert.equal(second.acquired, false);
    assert.equal(second.outcome, 'in_progress');
    assert.equal(second.existing?.run_id, 'run-0001');

    const rows = db.prepare('SELECT COUNT(*) AS n FROM idempotency_claims').get() as { n: number };
    assert.equal(Number(rows.n), 1, '同一键只允许一行 claim');
  } finally {
    cleanup();
  }
});

test('唯一约束在数据库层生效：绕过应用插第二行被拒', () => {
  const { db, cleanup } = makeDb();
  try {
    const insert = db.prepare(
      `INSERT INTO idempotency_claims (
         idempotency_key, batch_no, catalog_version, status,
         receipt_no, run_id, operator, claimed_at, updated_at, release_reason
       ) VALUES (?, ?, ?, 'claimed', NULL, NULL, NULL, ?, ?, NULL)`,
    );
    const at = '2026-03-01T00:00:00.000Z';
    insert.run('键-1', '批次甲', 'CAT-EX-A', at, at);
    assert.throws(
      () => insert.run('键-2', '批次甲', 'CAT-EX-A', at, at),
      /UNIQUE|constraint/i,
      '同一 (批次, 目录版本) 的第二行必须被唯一约束拒绝',
    );
    // 不同目录版本 → 允许另一行
    insert.run('键-3', '批次甲', 'CAT-EX-B', at, at);
    const rows = db.prepare('SELECT COUNT(*) AS n FROM idempotency_claims').get() as { n: number };
    assert.equal(Number(rows.n), 2);
  } finally {
    cleanup();
  }
});

test('状态词表外的取值被数据库拒绝', () => {
  const { db, cleanup } = makeDb();
  try {
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO idempotency_claims (
               idempotency_key, batch_no, catalog_version, status,
               receipt_no, run_id, operator, claimed_at, updated_at, release_reason
             ) VALUES (?, ?, ?, 'whatever', NULL, NULL, NULL, ?, ?, NULL)`,
          )
          .run('键-1', '批次甲', 'CAT-EX-A', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'),
      /CHECK|constraint/i,
      'claim 状态必须落在固定词表内',
    );
  } finally {
    cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * 6. 状态流转
 * ------------------------------------------------------------------ */

test('状态流转：claimed → submitted（回填回执号）→ receipted', async () => {
  const { db, cleanup } = makeDb();
  try {
    const store = new SqliteIdempotencyClaimStore(db, { operator: OPERATOR });
    const target = { batch_no: BATCH_NO, catalog_version: CATALOG_VERSION };

    await store.claim(target, { run_id: 'run-0001' });
    let record = await store.get(target);
    assert.equal(record?.status, 'claimed');
    assert.equal(record?.receipt_no, null);
    assert.equal(record?.operator, OPERATOR, '留痕要记经办人');

    await store.markSubmitted(target, `${BATCH_NO}-占位回执-001`, { run_id: 'run-0001' });
    record = await store.get(target);
    assert.equal(record?.status, 'submitted');
    assert.equal(record?.receipt_no, `${BATCH_NO}-占位回执-001`);

    await store.markReceipted(target, `${BATCH_NO}-占位回执-001`, { run_id: 'run-0001' });
    record = await store.get(target);
    assert.equal(record?.status, 'receipted');
  } finally {
    cleanup();
  }
});

test('已回执的 claim 不允许释放（释放 = 允许二次扣款）', async () => {
  const { db, cleanup } = makeDb();
  try {
    const store = new SqliteIdempotencyClaimStore(db, { operator: OPERATOR });
    const target = { batch_no: BATCH_NO, catalog_version: CATALOG_VERSION };

    await store.claim(target);
    await store.markSubmitted(target, `${BATCH_NO}-占位回执-001`);
    await store.markReceipted(target, `${BATCH_NO}-占位回执-001`);

    const refused = await store.release(target, '想再发一次');
    assert.equal(refused.released, false);
    assert.match(refused.reason_zh, /不允许释放/);
    assert.equal((await store.get(target))?.status, 'receipted');
  } finally {
    cleanup();
  }
});

test('人工释放后可重新取得 claim（释放必须写明原因）', async () => {
  const { db, cleanup } = makeDb();
  try {
    const store = new SqliteIdempotencyClaimStore(db, { operator: OPERATOR });
    const target = { batch_no: BATCH_NO, catalog_version: CATALOG_VERSION };

    await store.claim(target);
    const released = await store.release(target, '区域平台线下已处理，批次作废');
    assert.equal(released.released, true);
    assert.equal(released.record?.status, 'released');
    assert.equal(released.record?.release_reason, '区域平台线下已处理，批次作废');

    const again = await store.claim(target, { run_id: 'run-0002' });
    assert.equal(again.acquired, true, '释放后允许重新取得');
    const record = await store.get(target);
    assert.equal(record?.status, 'claimed');
    assert.equal(record?.release_reason, null);
  } finally {
    cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * 7. 引擎级：同批次投递 3 次 → 外发调用数 = 1
 * ------------------------------------------------------------------ */

test('同批次投递 3 次 → 外发调用数 = 1，claim 行始终一条', async () => {
  const { db, cleanup } = makeDb();
  try {
    const store = new SqliteIdempotencyClaimStore(db, { operator: OPERATOR });
    const outbound = new SpyOutbound();
    const engine = makeEngine({ outbound, claims: store, receipts: new SqliteSettlementReceiptStore(db, { operator: OPERATOR }) });

    for (let i = 0; i < 3; i += 1) {
      const outcome = await engine.trigger(makeCandidate(BATCH_NO));
      assert.equal(outcome.outcome, 'executed');
      assert.equal(outcome.run_status, 'completed');
    }

    assert.equal(outbound.submitCount, 1, '同一批次投递 3 次只允许一次外发');
    const rows = db.prepare('SELECT COUNT(*) AS n FROM idempotency_claims').get() as { n: number };
    assert.equal(Number(rows.n), 1);
    const record = await store.get({ batch_no: BATCH_NO, catalog_version: CATALOG_VERSION });
    // 回执核对通过（流程引擎⑧）后 claim 从 `submitted` 推进到 `receipted`：
    // 这一行 claim 就是「这批结算已核对完成」的权威答案，此后不允许被释放。
    assert.equal(record?.status, 'receipted');
    assert.equal(record?.receipt_no, `${BATCH_NO}-占位回执-001`);

    // 三次运行的提交步：第一次 done，后两次 skipped（命中既有提交）。
    const runs = engine.listRuns();
    assert.equal(runs.length, 3);
    const submitStatuses = runs.map(
      (run) => engine.listStepTraces(run.run_id).find((t) => t.step_id === 'idempotent_submit')?.status,
    );
    assert.deepEqual(submitStatuses, ['done', 'skipped', 'skipped']);

    // 后两次的跳过原因写明「命中既有提交」，并带上复用的回执号
    for (const run of runs.slice(1)) {
      const trace = engine.listStepTraces(run.run_id).find((t) => t.step_id === 'idempotent_submit');
      assert.match(String(trace?.error_message), /命中既有提交/);
      const output = trace?.output as Record<string, unknown>;
      assert.equal(output['outbound_calls'], 0);
      assert.equal(output['claim_taken'], false);
      assert.equal(output['reused_receipt_no'], `${BATCH_NO}-占位回执-001`);
      assert.equal(output['idempotency_key'], `${BATCH_NO}-${CATALOG_VERSION}`);
    }
  } finally {
    cleanup();
  }
});

test('命中既有提交 → 复用回执号，下游「回执核对」步骤仍能跑', async () => {
  const { db, cleanup } = makeDb();
  try {
    const store = new SqliteIdempotencyClaimStore(db, { operator: OPERATOR });
    const outbound = new SpyOutbound();
    const engine = makeEngine({ outbound, claims: store, receipts: new SqliteSettlementReceiptStore(db, { operator: OPERATOR }) });

    await engine.trigger(makeCandidate(BATCH_NO));
    await engine.trigger(makeCandidate(BATCH_NO));

    const runs = engine.listRuns();
    const second = runs[1];
    const receiptStep = engine
      .listStepTraces(second.run_id)
      .find((t) => t.step_id === 'receipt_verify');
    assert.equal(receiptStep?.status, 'done', '复用回执号后回执核对步骤不应被跳过');
    assert.equal(
      (receiptStep?.output as Record<string, unknown>)['receipt_no'],
      `${BATCH_NO}-占位回执-001`,
    );
    assert.equal(outbound.submitCount, 1);
  } finally {
    cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * 8. 并发抢同一 claim
 * ------------------------------------------------------------------ */

test('并发两个运行抢同一 claim → 只有一个进入外发', async () => {
  const { db, cleanup } = makeDb();
  try {
    const store = new SqliteIdempotencyClaimStore(db, { operator: OPERATOR });
    const outbound = new SpyOutbound();
    const engine = makeEngine({ outbound, claims: store, receipts: new SqliteSettlementReceiptStore(db, { operator: OPERATOR }) });

    const [a, b] = await Promise.all([
      engine.trigger(makeCandidate(BATCH_NO)),
      engine.trigger(makeCandidate(BATCH_NO)),
    ]);

    assert.equal(outbound.submitCount, 1, '并发抢同一个幂等键只能有一次外发');
    const outcomes = [a, b];
    assert.ok(
      outcomes.some((o) => o.outcome === 'executed'),
      '至少有一次真正执行',
    );
    const rows = db.prepare('SELECT COUNT(*) AS n FROM idempotency_claims').get() as { n: number };
    assert.equal(Number(rows.n), 1, '并发下仍然只有一行 claim');
  } finally {
    cleanup();
  }
});

test('存储级并发：两次同时 claim 同一键，只有一个取得', async () => {
  const { db, cleanup } = makeDb();
  try {
    const store = new SqliteIdempotencyClaimStore(db, { operator: OPERATOR });
    const target = { batch_no: BATCH_NO, catalog_version: CATALOG_VERSION };

    const [a, b] = await Promise.all([store.claim(target), store.claim(target)]);
    const acquired = [a, b].filter((decision) => decision.acquired).length;
    assert.equal(acquired, 1, '同一键只允许一个取得 claim');
    const rows = db.prepare('SELECT COUNT(*) AS n FROM idempotency_claims').get() as { n: number };
    assert.equal(Number(rows.n), 1);
  } finally {
    cleanup();
  }
});

test('内存实现与 SQLite 实现的判定口径一致', async () => {
  const memory = new InMemoryIdempotencyClaimStore();
  const { db, cleanup } = makeDb();
  try {
    const durable = new SqliteIdempotencyClaimStore(db);
    const target = { batch_no: BATCH_NO, catalog_version: CATALOG_VERSION };

    const m1 = await memory.claim(target);
    const d1 = await durable.claim(target);
    assert.equal(m1.outcome, d1.outcome);
    assert.equal(m1.acquired, d1.acquired);
    assert.equal(m1.idempotency_key, d1.idempotency_key);

    const m2 = await memory.claim(target);
    const d2 = await durable.claim(target);
    assert.equal(m2.outcome, d2.outcome);
    assert.equal(m2.acquired, d2.acquired);
  } finally {
    cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * 9. 闸门拒绝 → 不产生 claim 行
 * ------------------------------------------------------------------ */

test('提交步的授权硬闸拒绝 → 不产生 claim 行、不产生外发调用', async () => {
  const { db, cleanup } = makeDb();
  try {
    const store = new SqliteIdempotencyClaimStore(db, { operator: OPERATOR });
    const outbound = new SpyOutbound();
    // 第一次查（运行前预检）放行，第二次查（提交步硬闸）撤权——
    // 撤权发生在批次跑的过程当中，正是这道硬闸存在的意义。
    const revoked: AuthorityRecord = {
      operator: OPERATOR,
      status: 'revoked',
      authorities: [],
      token_expires_at: null,
    };
    let calls = 0;
    const resolver: AuthorityResolver = {
      async resolve(): Promise<AuthorityRecord> {
        calls += 1;
        return calls === 1
          ? { operator: OPERATOR, status: 'active', authorities: [...AUTHORITY_BITS], token_expires_at: null }
          : revoked;
      },
    };

    const engine = makeEngine({
      outbound,
      claims: store,
      authority: new AuthorityGate({ resolver }),
    });

    const outcome = await engine.trigger(makeCandidate(BATCH_NO));
    assert.equal(outcome.outcome, 'executed');
    assert.equal(outcome.run_status, 'failed');
    assert.equal(outcome.error_code, 'owner_unauthorized');

    assert.equal(outbound.submitCount, 0, '闸门拒绝不得产生外发调用');
    const rows = db.prepare('SELECT COUNT(*) AS n FROM idempotency_claims').get() as { n: number };
    assert.equal(Number(rows.n), 0, '闸门拒绝不得占掉提交名额（claim 不得先于授权）');
  } finally {
    cleanup();
  }
});

test('运行前预检就拒绝 → 不建运行、不产生 claim 行', async () => {
  const { db, cleanup } = makeDb();
  try {
    const store = new SqliteIdempotencyClaimStore(db, { operator: OPERATOR });
    const outbound = new SpyOutbound();
    const engine = makeEngine({
      outbound,
      claims: store,
      // 未接授权查询通道 → 运行前预检按 fail-closed 拒绝
      authority: new AuthorityGate(),
    });

    const outcome = await engine.trigger(makeCandidate(BATCH_NO));
    assert.equal(outcome.outcome, 'rejected');
    assert.equal(outcome.error_code, 'owner_unauthorized');
    assert.equal(outcome.run_id, null);

    assert.equal(outbound.submitCount, 0);
    const rows = db.prepare('SELECT COUNT(*) AS n FROM idempotency_claims').get() as { n: number };
    assert.equal(Number(rows.n), 0);
  } finally {
    cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * 10. claim 落库失败 → fail-closed（不外发）
 * ------------------------------------------------------------------ */

test('claim 落库失败 → 显式报错并 fail-closed（不外发）', async () => {
  const { db, cleanup } = makeDb();
  try {
    const store = new SqliteIdempotencyClaimStore(db, { operator: OPERATOR });
    // 把表删掉，模拟「库还没迁移 / 库坏了 / 磁盘满了」
    db.exec('DROP TABLE idempotency_claims');

    await assert.rejects(
      () => store.claim({ batch_no: BATCH_NO, catalog_version: CATALOG_VERSION }),
      (err: unknown) => {
        assert.ok(err instanceof WorkflowError);
        assert.equal(err.code, 'database_error');
        assert.match(err.message, /幂等 claim 落库失败/);
        return true;
      },
    );
  } finally {
    cleanup();
  }
});

test('claim 落库失败时提交步判失败，且不产生外发调用', async () => {
  const { db, cleanup } = makeDb();
  try {
    const store = new SqliteIdempotencyClaimStore(db, { operator: OPERATOR });
    const outbound = new SpyOutbound();
    const engine = makeEngine({ outbound, claims: store, receipts: new SqliteSettlementReceiptStore(db, { operator: OPERATOR }) });
    db.exec('DROP TABLE idempotency_claims');

    const outcome = await engine.trigger(makeCandidate(BATCH_NO));
    assert.equal(outcome.run_status, 'failed');
    assert.equal(outcome.error_code, 'database_error');
    assert.equal(outbound.submitCount, 0, 'claim 拿不到就不得外发');

    const run = engine.listRuns()[0];
    const submitTrace = engine
      .listStepTraces(run.run_id)
      .find((t) => t.step_id === 'idempotent_submit');
    assert.equal(submitTrace?.status, 'failed');
    assert.equal(submitTrace?.error_code, 'database_error');
  } finally {
    cleanup();
  }
});
