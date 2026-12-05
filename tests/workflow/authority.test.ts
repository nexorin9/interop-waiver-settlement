/**
 * 流程引擎⑥：运行前 fail-closed 授权闸门 的单测。
 *
 * 覆盖七条线：
 *
 * 1. **纯判定函数**——授权记录 + 所需授权位 → 允许 / 拒绝，逐条穷举；
 * 2. **fail-closed**——查询报错、返回空、没接查询通道，一律拒绝；
 * 3. **外发权限位**——提交类步骤缺「对外提交结算权」时拒绝，并指名缺哪一项；
 * 4. **撤权后重放同一批次**——拒绝、零外发调用、批次停在 held；
 * 5. **授权查询报错 / 令牌过期**——同样拒绝，同样零外发调用；
 * 6. **不落库**——运行前被拒时不创建运行、库里一行都不写；
 * 7. **不产生幂等 claim 行**——闸门拒绝时 claim 与外发都没被调用过。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  AUTHORITY_BIT_LABELS,
  AUTHORITY_BITS,
  AUTHORITY_DENIAL_REASONS,
  BASE_AUTHORITY_BIT,
  ELEVATED_AUTHORITY_BIT,
  AuthorityGate,
  createSnapshotAuthorityResolver,
  decideAuthority,
  loadAuthoritySnapshot,
  type AuthorityRecord,
  type AuthorityResolver,
} from '../../src/workflow/authority.ts';
import { BATCH_STATES, describeBatchState } from '../../src/workflow/batch-state.ts';
import { loadWorkflowDefinition } from '../../src/workflow/definition.ts';
import { WorkflowEngine, type EngineOptions, type InboxCandidate } from '../../src/workflow/engine.ts';
import {
  createBusinessHandlers,
  type BusinessHandlerDeps,
  type OutboundSettlementRequest,
  type SettlementOutbound,
  type StepHandlerRegistry,
} from '../../src/workflow/handlers.ts';
import { openStoreDatabase } from '../../src/store/schema.ts';
import { SqliteRunStore } from '../../src/store/sqlite-store.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(HERE, '..', '..');

const { definition } = loadWorkflowDefinition(join(PROJECT_ROOT, 'config', 'waiver-flow.yaml'));

const OPERATOR = '医保办对账岗·占位经办人';

/** 授权齐备的记录。 */
function activeRecord(overrides: Partial<AuthorityRecord> = {}): AuthorityRecord {
  return {
    operator: OPERATOR,
    status: 'active',
    authorities: [...AUTHORITY_BITS],
    token_expires_at: null,
    ...overrides,
  };
}

/**
 * 依次给出查询结果的解析器。
 *
 * 队列用完就重复最后一个——这样「运行前一次、提交前一次」的两次查询
 * 可以分别安排不同结果（撤权就发生在跑的过程中）。
 */
function makeResolver(responses: Array<AuthorityRecord | Error>): AuthorityResolver & {
  calls: number;
} {
  let index = 0;
  const resolver = {
    calls: 0,
    async resolve(operator: string): Promise<AuthorityRecord> {
      const response = responses[Math.min(index, responses.length - 1)];
      index += 1;
      resolver.calls += 1;
      if (response instanceof Error) throw response;
      return response;
    },
  };
  return resolver;
}

/** 外发替身：记录 claim 与 submit 被调用了几次（真实协议随出站写任务落地）。 */
class SpyOutbound implements SettlementOutbound {
  readonly claimCalls: string[] = [];
  readonly submitCalls: OutboundSettlementRequest[] = [];
  private readonly claimed = new Set<string>();

  async claim(key: string) {
    this.claimCalls.push(key);
    const fresh = !this.claimed.has(key);
    this.claimed.add(key);
    return { key, claimed: fresh };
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

  /** 外发调用总次数（claim + submit）。 */
  get totalCalls(): number {
    return this.claimCalls.length + this.submitCalls.length;
  }
}

/** 造一个投递目录：inbox/waiver/<批次号>/<明细文件>。 */
function makeInbox(batchNo = '占位批次甲'): string {
  const root = mkdtempSync(join(tmpdir(), 'waiver-authority-'));
  const batchDir = join(root, 'inbox', 'waiver', batchNo);
  mkdirSync(batchDir, { recursive: true });
  copyFileSync(
    join(PROJECT_ROOT, 'tests', 'samples', 'waiver_batch_sample.xlsx'),
    join(batchDir, 'waiver_batch_sample.xlsx'),
  );
  return root;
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

/** 互认目录解析器：版本对得上才给快照。 */
function catalogResolver(): BusinessHandlerDeps['catalog'] {
  const snapshot = JSON.parse(
    readFileSync(join(PROJECT_ROOT, 'tests', 'samples', 'catalog-snapshot.json'), 'utf8'),
  );
  return { resolve: (version: string) => (snapshot.version === version ? snapshot : null) };
}

/**
 * 造一个引擎：双人确认已放行（confirm_ok=true），提交步因此会真的走到
 * 授权闸门跟前。确认闭环本身在流程引擎⑨落地，这里用注入的方式把闸门打开。
 */
function makeEngine(options: {
  authority?: AuthorityGate | null;
  outbound?: SettlementOutbound | null;
  store?: EngineOptions['store'];
}): WorkflowEngine {
  const outbound = options.outbound ?? new SpyOutbound();
  const business = createBusinessHandlers({
    catalog: catalogResolver(),
    outbound,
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
    store: options.store,
    operator: OPERATOR,
    authority:
      options.authority === undefined ? new AuthorityGate({ resolver: makeResolver([activeRecord()]) }) : options.authority,
  });
}

/* ------------------------------------------------------------------ *
 * 1. 纯判定函数
 * ------------------------------------------------------------------ */

test('纯判定函数：授权齐备放行，四种拒绝情形逐条指名', () => {
  const now = new Date('2026-03-01T00:00:00.000Z');

  // 放行
  const allowed = decideAuthority(activeRecord(), [BASE_AUTHORITY_BIT, ELEVATED_AUTHORITY_BIT], now);
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.denial_reason, null);
  assert.equal(allowed.error_code, null);
  assert.deepEqual(allowed.missing_bits, []);

  // 查无此人
  const unknown = decideAuthority(
    activeRecord({ status: 'unknown' }),
    [BASE_AUTHORITY_BIT],
    now,
  );
  assert.equal(unknown.allowed, false);
  assert.equal(unknown.denial_reason, 'authority_unknown_operator');

  // 已撤权
  const revoked = decideAuthority(activeRecord({ status: 'revoked' }), [BASE_AUTHORITY_BIT], now);
  assert.equal(revoked.allowed, false);
  assert.equal(revoked.denial_reason, 'authority_revoked');

  // 令牌过期
  const expired = decideAuthority(
    activeRecord({ token_expires_at: '2026-02-28T23:59:59.000Z' }),
    [BASE_AUTHORITY_BIT],
    now,
  );
  assert.equal(expired.allowed, false);
  assert.equal(expired.denial_reason, 'authority_token_expired');
  assert.equal(expired.error_code, 'credentials_expired');

  // 令牌还没过期 → 放行
  const notExpired = decideAuthority(
    activeRecord({ token_expires_at: '2026-03-02T00:00:00.000Z' }),
    [BASE_AUTHORITY_BIT],
    now,
  );
  assert.equal(notExpired.allowed, true);
});

test('纯判定函数：缺授权位时指名缺哪一项', () => {
  const decision = decideAuthority(
    activeRecord({ authorities: [BASE_AUTHORITY_BIT] }),
    [BASE_AUTHORITY_BIT, ELEVATED_AUTHORITY_BIT],
    new Date('2026-03-01T00:00:00.000Z'),
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.denial_reason, 'authority_bit_missing');
  assert.deepEqual(decision.missing_bits, [ELEVATED_AUTHORITY_BIT]);
  assert.match(decision.message_zh, /对外提交结算权/);
  assert.match(decision.message_zh, /waiver_submit/);
});

test('拒绝原因与授权位都是固定词表，不允许自由文本', () => {
  assert.deepEqual([...AUTHORITY_DENIAL_REASONS], [
    'authority_lookup_failed',
    'authority_token_expired',
    'authority_revoked',
    'authority_unknown_operator',
    'authority_bit_missing',
  ]);
  assert.deepEqual([...AUTHORITY_BITS], ['waiver_review', 'waiver_submit']);
  for (const bit of AUTHORITY_BITS) {
    assert.ok(AUTHORITY_BIT_LABELS[bit], `授权位 ${bit} 必须有中文说法`);
  }
});

/* ------------------------------------------------------------------ *
 * 2. fail-closed
 * ------------------------------------------------------------------ */

test('授权查询报错 → 拒绝（fail-closed），不按「有权限」放行', async () => {
  const gate = new AuthorityGate({
    resolver: makeResolver([new Error('院内授权查询接口 500')]),
  });
  const decision = await gate.check({ operator: OPERATOR, required_bits: [BASE_AUTHORITY_BIT] });
  assert.equal(decision.allowed, false);
  assert.equal(decision.denial_reason, 'authority_lookup_failed');
  assert.equal(decision.error_code, 'owner_unauthorized');
  assert.match(decision.message_zh, /fail-closed/);
  assert.deepEqual(gate.stats(), { checked: 1, granted: 0, denied: 1 });
});

test('授权查询返回空 / 没接查询通道 → 同样拒绝', async () => {
  const empty = new AuthorityGate({
    resolver: { resolve: async () => null as unknown as AuthorityRecord },
  });
  const emptyDecision = await empty.check({
    operator: OPERATOR,
    required_bits: [BASE_AUTHORITY_BIT],
  });
  assert.equal(emptyDecision.allowed, false);
  assert.equal(emptyDecision.denial_reason, 'authority_lookup_failed');

  const unconfigured = new AuthorityGate();
  assert.equal(unconfigured.configured, false);
  const unconfiguredDecision = await unconfigured.check({
    operator: OPERATOR,
    required_bits: [BASE_AUTHORITY_BIT],
  });
  assert.equal(unconfiguredDecision.allowed, false);
  assert.equal(unconfiguredDecision.denial_reason, 'authority_lookup_failed');
  assert.match(unconfiguredDecision.message_zh, /未接入院内授权查询通道/);
});

/* ------------------------------------------------------------------ *
 * 3 + 4 + 5. 引擎集成：三条拒绝路径
 * ------------------------------------------------------------------ */

test('撤权后重放同一批次 → 拒绝、零外发调用、批次停在 held', async () => {
  const root = makeInbox();
  try {
    const outbound = new SpyOutbound();
    // 可变的授权记录：先给齐备的，跑完之后改成已撤权（模拟结算日重投时人已被撤权）。
    let current = activeRecord();
    let queryCount = 0;
    const resolver: AuthorityResolver = {
      async resolve(): Promise<AuthorityRecord> {
        queryCount += 1;
        return current;
      },
    };
    const engine = makeEngine({
      authority: new AuthorityGate({ resolver }),
      outbound,
    });

    // 第一遍：授权齐备 → 提交步真的走到外发通道。
    const first = await engine.trigger(makeCandidate('占位批次乙'));
    assert.equal(first.outcome, 'executed');
    assert.equal(first.run_status, 'completed');
    assert.equal(outbound.claimCalls.length, 1, '放行时应当取得一次幂等 claim');
    assert.equal(outbound.submitCalls.length, 1, '放行时应当产生一次外发调用');

    // 授权被撤：结算日把同一批重新投进来。
    current = activeRecord({ status: 'revoked' });
    const queriesBefore = queryCount;
    const replay = await engine.trigger(makeCandidate('占位批次乙'));

    assert.equal(replay.outcome, 'rejected');
    assert.equal(replay.run_id, null, '被闸门拒绝的批次不得创建运行');
    assert.equal(replay.error_code, 'owner_unauthorized');
    assert.match(replay.message, /授权闸门拒绝本批/);
    assert.ok(queryCount > queriesBefore, '重放必须重查一次授权位，不能拿上一轮的结论顶替');

    // 零外发调用：重放没有新增任何 claim 与 submit。
    assert.equal(outbound.claimCalls.length, 1, '重放不得新增幂等 claim');
    assert.equal(outbound.submitCalls.length, 1, '重放不得新增外发调用');

    // 批次状态机（流程引擎⑨）：上一轮已经结算并归档——钱已经动过，
    // 归档态**不会**被这次重放改写成「待处理」。真正防住二次结算的是
    // 幂等 claim 与授权闸门，不是状态回退。
    assert.equal(engine.batchState('占位批次乙'), 'archived');
    assert.equal(engine.batchHoldReason('占位批次乙'), null);
    assert.ok(BATCH_STATES.includes(engine.batchState('占位批次乙')!));
    assert.match(describeBatchState('archived'), /归档/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('授权查询报错 → 提交步被拒、零外发调用、批次停在 held', async () => {
  const root = makeInbox();
  try {
    const outbound = new SpyOutbound();
    // 第一次查询（运行前预检）放行，第二次（提交步前重查）报错。
    const resolver = makeResolver([activeRecord(), new Error('院内授权查询接口 500')]);
    const engine = makeEngine({
      authority: new AuthorityGate({ resolver }),
      outbound,
    });

    const outcome = await engine.trigger(makeCandidate('占位批次丙'));
    assert.equal(outcome.outcome, 'executed');
    assert.equal(outcome.run_status, 'failed');
    assert.equal(outcome.error_code, 'owner_unauthorized');

    const traces = engine.listStepTraces(outcome.run_id!);
    const submitTrace = traces.find((trace) => trace.step_id === 'idempotent_submit')!;
    assert.equal(submitTrace.status, 'failed');
    assert.equal(submitTrace.error_code, 'owner_unauthorized');
    assert.match(submitTrace.error_message ?? '', /fail-closed/);

    // 零外发调用、零幂等 claim。
    assert.equal(outbound.totalCalls, 0, '闸门拒绝后不得有任何 claim 或外发调用');
    assert.deepEqual(outbound.claimCalls, []);
    assert.deepEqual(outbound.submitCalls, []);

    // 批次停在 held。
    assert.equal(engine.batchState('占位批次丙'), 'held');
    assert.notEqual(engine.batchState('占位批次丙'), 'submitted');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('令牌过期 → 提交步被拒、零外发调用、批次停在 held', async () => {
  const root = makeInbox();
  try {
    const outbound = new SpyOutbound();
    const resolver = makeResolver([
      activeRecord(),
      activeRecord({ token_expires_at: '2020-01-01T00:00:00.000Z' }),
    ]);
    const engine = makeEngine({
      authority: new AuthorityGate({ resolver }),
      outbound,
    });

    const outcome = await engine.trigger(makeCandidate('占位批次丁'));
    assert.equal(outcome.outcome, 'executed');
    assert.equal(outcome.run_status, 'failed');
    assert.equal(outcome.error_code, 'credentials_expired');

    const traces = engine.listStepTraces(outcome.run_id!);
    const submitTrace = traces.find((trace) => trace.step_id === 'idempotent_submit')!;
    assert.equal(submitTrace.status, 'failed');
    assert.equal(submitTrace.error_code, 'credentials_expired');
    assert.match(submitTrace.error_message ?? '', /过期/);

    assert.equal(outbound.totalCalls, 0, '令牌过期不得产生任何外发调用');
    assert.deepEqual(outbound.claimCalls, []);
    assert.equal(engine.batchState('占位批次丁'), 'held');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('缺外发权限位 → 拒绝并指名缺哪一项', async () => {
  const root = makeInbox();
  try {
    const outbound = new SpyOutbound();
    const engine = makeEngine({
      authority: new AuthorityGate({
        resolver: makeResolver([activeRecord({ authorities: [BASE_AUTHORITY_BIT] })]),
      }),
      outbound,
    });

    const outcome = await engine.trigger(makeCandidate('占位批次戊'));
    assert.equal(outcome.outcome, 'rejected');
    assert.equal(outcome.error_code, 'owner_unauthorized');
    assert.match(outcome.message, /对外提交结算权/);
    assert.match(outcome.message, /waiver_submit/);
    assert.equal(outbound.totalCalls, 0);
    assert.equal(engine.batchState('占位批次戊'), 'held');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('未接授权查询通道 → 提交步硬闸照样拒绝，零外发调用', async () => {
  const root = makeInbox();
  try {
    const outbound = new SpyOutbound();
    // 闸门**没有**接授权查询通道：运行前预检跳过，但钱往外走的那一步
    // 必须照样拒绝——「没查」不等于「有权限」。
    const engine = makeEngine({ authority: null, outbound });

    const outcome = await engine.trigger(makeCandidate('占位批次壬'));
    assert.equal(outcome.outcome, 'executed');
    assert.equal(outcome.run_status, 'failed');
    assert.equal(outcome.error_code, 'owner_unauthorized');

    const traces = engine.listStepTraces(outcome.run_id!);
    const submitTrace = traces.find((trace) => trace.step_id === 'idempotent_submit')!;
    assert.equal(submitTrace.status, 'failed');
    assert.equal(submitTrace.error_code, 'owner_unauthorized');
    assert.match(submitTrace.error_message ?? '', /未接入院内授权查询通道/);

    assert.equal(outbound.totalCalls, 0, '没接查询通道不得产生任何 claim 或外发调用');
    assert.deepEqual(outbound.claimCalls, []);
    assert.deepEqual(outbound.submitCalls, []);
    assert.equal(engine.batchState('占位批次壬'), 'held');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('授权齐备 → 提交步放行，外发调用恰好一次', async () => {
  const root = makeInbox();
  try {
    const outbound = new SpyOutbound();
    const engine = makeEngine({
      authority: new AuthorityGate({ resolver: makeResolver([activeRecord()]) }),
      outbound,
    });

    const outcome = await engine.trigger(makeCandidate('占位批次己'));
    assert.equal(outcome.outcome, 'executed');
    assert.equal(outcome.run_status, 'completed');

    const traces = engine.listStepTraces(outcome.run_id!);
    const submitTrace = traces.find((trace) => trace.step_id === 'idempotent_submit')!;
    assert.equal(submitTrace.status, 'done');
    assert.equal(submitTrace.error_code, null);

    assert.equal(outbound.claimCalls.length, 1);
    assert.equal(outbound.submitCalls.length, 1);
    assert.equal(outbound.submitCalls[0].idempotency_key, '占位批次己-CAT-EX-A');
    // 放行的证据要留在轨迹里（事后能回指「凭什么放行」）。
    const output = submitTrace.output as { authority?: { allowed?: boolean } };
    assert.equal(output.authority?.allowed, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 6. 不落库
 * ------------------------------------------------------------------ */

test('运行前被闸门拒绝：不创建运行、库里一行都不写', async () => {
  const root = makeInbox();
  const dbPath = join(root, 'waiver.db');
  try {
    const db = openStoreDatabase(dbPath);
    const store = new SqliteRunStore(db, { operator: OPERATOR });
    const outbound = new SpyOutbound();
    const engine = makeEngine({
      authority: new AuthorityGate({
        resolver: makeResolver([activeRecord({ status: 'revoked' })]),
      }),
      outbound,
      store,
    });

    const outcome = await engine.trigger(makeCandidate('占位批次庚'));
    assert.equal(outcome.outcome, 'rejected');
    assert.equal(outcome.run_id, null);

    // 引擎侧：没有运行、没有轨迹。
    assert.equal(engine.listRuns().length, 0);
    assert.equal(engine.listStepTraces('run-0001').length, 0);

    // 库侧：runs / step_traces / audit 三张表一行都没写。
    const count = (table: string): number =>
      Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    assert.equal(count('runs'), 0, '被拒批次不得落运行记录');
    assert.equal(count('step_traces'), 0, '被拒批次不得落步骤轨迹');
    assert.equal(count('audit'), 0, '被拒批次不得落审计记录');

    assert.equal(outbound.totalCalls, 0, '被拒批次零外发调用');
    assert.equal(engine.batchState('占位批次庚'), 'held');
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 7. 幂等 claim 不产生 + 快照替身
 * ------------------------------------------------------------------ */

test('幂等键按「批次号-互认目录版本」生成，同批次重投键不变', async () => {
  const root = makeInbox();
  try {
    const outbound = new SpyOutbound();
    const engine = makeEngine({
      authority: new AuthorityGate({ resolver: makeResolver([activeRecord()]) }),
      outbound,
    });
    await engine.trigger(makeCandidate('占位批次辛'));
    assert.equal(outbound.claimCalls[0], '占位批次辛-CAT-EX-A');

    // 同一批次再跑一次：claim 命中既有键 → 不再产生第二次外发。
    const engine2 = makeEngine({
      authority: new AuthorityGate({ resolver: makeResolver([activeRecord()]) }),
      outbound,
    });
    await engine2.trigger(makeCandidate('占位批次辛'));
    assert.equal(outbound.claimCalls.length, 2, '重投仍会取一次 claim（幂等键不变）');
    assert.equal(outbound.submitCalls.length, 1, '命中既有 claim 不得产生第二次外发');
    assert.equal(outbound.claimCalls[1], outbound.claimCalls[0], '同一批次的幂等键必须一致');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('授权快照替身：查无此人按「查不到」拒绝，撤权按「已撤权」拒绝', async () => {
  const resolver = createSnapshotAuthorityResolver({
    operator: OPERATOR,
    status: 'active',
    authorities: [...AUTHORITY_BITS],
    token_expires_at: null,
  });
  const gate = new AuthorityGate({ resolver });
  const allowed = await gate.check({
    operator: OPERATOR,
    required_bits: [BASE_AUTHORITY_BIT, ELEVATED_AUTHORITY_BIT],
  });
  assert.equal(allowed.allowed, true);

  const unknown = await gate.check({ operator: '另一个人', required_bits: [BASE_AUTHORITY_BIT] });
  assert.equal(unknown.allowed, false);
  assert.equal(unknown.denial_reason, 'authority_unknown_operator');
});

test('授权快照文件读入：缺字段即报错，不静默放行', () => {
  const root = mkdtempSync(join(tmpdir(), 'waiver-authority-snapshot-'));
  try {
    const path = join(root, 'authority.json');
    writeFileSync(path, JSON.stringify({ operator: OPERATOR, status: 'active', authorities: [] }));
    const snapshot = loadAuthoritySnapshot(path);
    assert.equal(snapshot.operator, OPERATOR);
    assert.equal(snapshot.status, 'active');
    assert.deepEqual(snapshot.authorities, []);

    writeFileSync(path, JSON.stringify({ status: 'active' }));
    assert.throws(() => loadAuthoritySnapshot(path), /operator/);

    writeFileSync(path, JSON.stringify({ operator: OPERATOR, status: '乱写的状态' }));
    assert.throws(() => loadAuthoritySnapshot(path), /status/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
