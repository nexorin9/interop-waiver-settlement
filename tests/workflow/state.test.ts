/**
 * 流程引擎⑨：批次状态机与「挂起待人工确认」的单测。
 *
 * 覆盖九条线：
 *
 * 1. **状态词表穷举**——七个状态固定，没有自由文本；每个状态都有中文说法；
 * 2. **迁移表穷举**——每一对 (从, 到) 都过一遍：合法的放行，非法的**拒绝**
 *    并报固定错误码 `illegal_state_transition`（指名从哪个到哪个）；
 * 3. **挂起必须带原因**——没有原因的挂起一律拒绝（挂起要说得清为什么）；
 * 4. **双人确认的纯判定**——两个岗位各一人且是两个人才成立；缺一方、
 *    同一人顶两岗、有一方驳回、记录不合法，四种「不成立」逐条指名；
 * 5. **逐条确认**——确认一条不等于确认全批；批次级确认才覆盖全批；
 * 6. **未确认不得进入 submitted**——前置校验拒绝并指名未确认条目数与缺谁；
 * 7. **引擎级 · 待确认就挂起**——有差异没确认 → 批次停在 `held`、
 *    提交步跳过、**零外发调用**、读模型给出未确认条目数与原因；
 * 8. **引擎级 · 双人确认成立才放行**——两个岗位签完 → 提交步真的走外发、
 *    批次推进到 `submitted`；提交步的条件被去掉时，前置校验仍然挡住；
 * 9. **审计留痕**——状态迁移与确认记录写进审计表，且只增不改。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  AUTHORITY_BITS,
  AuthorityGate,
  type AuthorityRecord,
  type AuthorityResolver,
} from '../../src/workflow/authority.ts';
import { BATCH_STATES, describeBatchState } from '../../src/workflow/batch-state.ts';
import { loadWorkflowDefinition, type WorkflowDefinition } from '../../src/workflow/definition.ts';
import { WorkflowError } from '../../src/workflow/errors.ts';
import { WorkflowEngine, type InboxCandidate } from '../../src/workflow/engine.ts';
import {
  createBusinessHandlers,
  type BusinessHandlerDeps,
  type OutboundSettlementRequest,
  type SettlementOutbound,
  type StepHandlerRegistry,
} from '../../src/workflow/handlers.ts';
import { openStoreDatabase } from '../../src/store/schema.ts';
import { SqliteRunStore } from '../../src/store/sqlite-store.ts';
import {
  BATCH_TRANSITIONS,
  CONFIRMATION_DENIAL_REASONS,
  CONFIRMATION_ROLES,
  HOLD_REASONS,
  assertSubmittable,
  assertTransition,
  decideBatchConfirmation,
  decideCaseConfirmation,
  holdReasonForErrorCode,
  isHoldReason,
  isLegalTransition,
  type BatchState,
  type ConfirmationRecord,
} from '../../src/workflow/state.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(HERE, '..', '..');

const { definition } = loadWorkflowDefinition(join(PROJECT_ROOT, 'config', 'waiver-flow.yaml'));

const OPERATOR = '医保办对账岗·占位经办人';
const BATCH_NO = '占位批次己';

/** 确认人：两个岗位各一个**不同的人**。 */
const REVIEWER = { role: '医保办对账岗' as const, approver: '医保办对账岗·张三' };
const SETTLER = { role: '财务科结算岗' as const, approver: '财务科结算岗·李四' };

/** 造一条确认记录。 */
function confirmation(
  overrides: Partial<ConfirmationRecord> = {},
): ConfirmationRecord {
  return {
    case_id: null,
    role: REVIEWER.role,
    approver: REVIEWER.approver,
    approved: true,
    at: '2026-01-01T09:00:00.000Z',
    ...overrides,
  };
}

/* ------------------------------------------------------------------ *
 * 替身
 * ------------------------------------------------------------------ */

/** 外发替身：记录 claim 与 submit 被调用了几次。 */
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
      receipt_no: `${request.batch_no}-占位回执-001`,
      accepted_count: request.items.length,
      rejected: [],
    };
  }
}

/** 授权齐备（提交步的硬闸要放行，否则测不到提交）。 */
function activeResolver(): AuthorityResolver {
  const record: AuthorityRecord = {
    operator: OPERATOR,
    status: 'active',
    authorities: [...AUTHORITY_BITS],
    token_expires_at: null,
  };
  return { async resolve() { return record; } };
}

/** 互认目录解析器：版本对得上才给快照。 */
function catalogResolver(): BusinessHandlerDeps['catalog'] {
  const snapshot = JSON.parse(
    readFileSync(join(PROJECT_ROOT, 'tests', 'samples', 'catalog-snapshot.json'), 'utf8'),
  );
  return { resolve: (version: string) => (snapshot.version === version ? snapshot : null) };
}

/** 造一个投递目录：inbox/waiver/<批次号>/<明细文件>。 */
function makeInbox(batchNo = BATCH_NO): string {
  const root = mkdtempSync(join(tmpdir(), 'waiver-state-'));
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

/**
 * 造一个引擎。
 *
 * `confirmations` 为空 → 没人签 → 提交步应当跳过；给了两条（两个岗位各
 * 一人）→ 双人确认成立 → 提交步真的走外发。
 */
function makeEngine(options: {
  confirmations?: ConfirmationRecord[];
  outbound?: SettlementOutbound | null;
  definition?: WorkflowDefinition;
  store?: ConstructorParameters<typeof SqliteRunStore>[0] extends never ? never : any;
  authority?: AuthorityGate | null;
} = {}): WorkflowEngine {
  const outbound = options.outbound ?? new SpyOutbound();
  const business = createBusinessHandlers({
    catalog: catalogResolver(),
    outbound,
  });
  const handlers: StepHandlerRegistry = new Map(business);
  const awaitConfirmation = handlers.get('await_confirmation')!;
  const confirmations = options.confirmations ?? [];
  handlers.set('await_confirmation', async (ctx, step) => {
    ctx.state['confirmations'] = confirmations;
    return awaitConfirmation(ctx, step);
  });

  return new WorkflowEngine({
    definition: options.definition ?? definition,
    handlers,
    store: options.store,
    operator: OPERATOR,
    authority:
      options.authority === undefined
        ? new AuthorityGate({ resolver: activeResolver() })
        : options.authority,
  });
}

/* ------------------------------------------------------------------ *
 * 1. 状态词表穷举：固定，没有自由文本
 * ------------------------------------------------------------------ */

test('状态词表：七个状态固定，每个都有中文说法，没有自由文本', () => {
  assert.deepEqual(
    [...BATCH_STATES],
    ['pending', 'running', 'held', 'submitted', 'receipted', 'archived', 'failed'],
  );
  for (const state of BATCH_STATES) {
    const label = describeBatchState(state);
    assert.ok(label.length > 0, `状态 ${state} 缺少中文说法`);
    assert.ok(!/[a-z_]/.test(label), `状态 ${state} 的中文说法里混进了英文标识`);
  }
  // 迁移表覆盖每一个状态，且目标全在词表内。
  assert.deepEqual(Object.keys(BATCH_TRANSITIONS).sort(), [...BATCH_STATES].sort());
  for (const state of BATCH_STATES) {
    for (const target of BATCH_TRANSITIONS[state]) {
      assert.ok(
        (BATCH_STATES as readonly string[]).includes(target),
        `迁移表里的目标 ${target} 不在状态词表内`,
      );
    }
  }
});

/* ------------------------------------------------------------------ *
 * 2. 迁移表穷举：非法的迁移一律拒绝并报固定错误码
 * ------------------------------------------------------------------ */

test('迁移表穷举：非法迁移被拒，错误码固定且指名从哪个到哪个', () => {
  const legal: Array<[BatchState | null, BatchState]> = [];
  for (const from of [null, ...BATCH_STATES]) {
    for (const to of BATCH_STATES) {
      if (isLegalTransition(from, to)) legal.push([from, to]);
      else {
        assert.throws(
          () => assertTransition(from, to, to === 'held' ? 'step_failed' : null),
          (err: unknown) => {
            assert.ok(err instanceof WorkflowError);
            assert.equal(err.code, 'illegal_state_transition');
            assert.equal(err.details['from'], from);
            assert.equal(err.details['to'], to);
            assert.ok(Array.isArray(err.details['allowed']));
            return true;
          },
          `${from ?? '未开始'} → ${to} 应当被拒`,
        );
      }
    }
  }
  // 关键的几条必须是合法的：结算日真正走得到的那几条。
  for (const [from, to] of [
    [null, 'running'],
    ['running', 'held'],
    ['held', 'running'],
    ['held', 'submitted'],
    ['running', 'submitted'],
    ['submitted', 'receipted'],
    ['receipted', 'archived'],
    ['archived', 'running'],
  ] as Array<[BatchState, BatchState]>) {
    assert.ok(legal.some(([f, t]) => f === from && t === to), `${from} → ${to} 应当合法`);
  }
});

test('挂起必须带原因：没有原因的挂起一律拒绝（挂起要说得清为什么）', () => {
  assert.throws(
    () => assertTransition('running', 'held', null),
    (err: unknown) => {
      assert.ok(err instanceof WorkflowError);
      assert.equal(err.code, 'illegal_state_transition');
      return true;
    },
  );
  // 挂起原因也是固定词表。
  assert.ok(HOLD_REASONS.includes('awaiting_confirmation'));
  assert.ok(HOLD_REASONS.includes('step_failed'));
  assert.ok(HOLD_REASONS.includes('step_timeout'));
  assert.equal(isHoldReason('awaiting_confirmation'), true);
  assert.equal(isHoldReason('随便写的理由'), false);
});

test('错误码 → 挂起原因：授权类归授权、回执类归回执、其余归普通失败', () => {
  assert.equal(holdReasonForErrorCode('owner_unauthorized'), 'authority_denied');
  assert.equal(holdReasonForErrorCode('credentials_expired'), 'authority_denied');
  assert.equal(holdReasonForErrorCode('receipt_mismatch'), 'receipt_mismatch');
  assert.equal(holdReasonForErrorCode('receipt_missing'), 'receipt_missing');
  assert.equal(holdReasonForErrorCode('partial_accepted'), 'partial_accepted');
  assert.equal(holdReasonForErrorCode('step_failed'), 'step_failed');
  assert.equal(holdReasonForErrorCode(null), 'step_failed');
});

/* ------------------------------------------------------------------ *
 * 3. 双人确认的纯判定
 * ------------------------------------------------------------------ */

test('双人确认：两个岗位各一人且是两个人才成立', () => {
  const decision = decideCaseConfirmation(
    [confirmation(REVIEWER), confirmation(SETTLER)],
    'CASE-1',
  );
  assert.equal(decision.confirmed, true);
  assert.deepEqual(decision.confirmed_roles, [...CONFIRMATION_ROLES]);
  assert.deepEqual(decision.missing_roles, []);
  assert.equal(decision.denial_reason, null);
  assert.equal(decision.approvers.length, 2);
});

test('双人确认：缺一方不成立，并指名缺哪个岗位', () => {
  const decision = decideCaseConfirmation([confirmation(REVIEWER)], 'CASE-1');
  assert.equal(decision.confirmed, false);
  assert.deepEqual(decision.missing_roles, ['财务科结算岗']);
  assert.equal(decision.denial_reason, 'role_missing');
  assert.match(decision.reason_zh, /财务科结算岗/);
});

test('双人确认：同一个人代表两个岗位不算双人确认', () => {
  const decision = decideCaseConfirmation(
    [
      confirmation({ role: '医保办对账岗', approver: '同一个人' }),
      confirmation({ role: '财务科结算岗', approver: '同一个人' }),
    ],
    'CASE-1',
  );
  assert.equal(decision.confirmed, false);
  assert.equal(decision.denial_reason, 'same_approver');
  assert.match(decision.reason_zh, /同一个人/);
});

test('双人确认：有一方明确驳回 → 不成立，并指出是谁驳回', () => {
  const decision = decideCaseConfirmation(
    [
      confirmation(REVIEWER),
      confirmation({ role: '财务科结算岗', approver: SETTLER.approver, approved: false }),
    ],
    'CASE-1',
  );
  assert.equal(decision.confirmed, false);
  assert.equal(decision.denial_reason, 'not_approved');
  assert.match(decision.reason_zh, /财务科结算岗/);
});

test('双人确认：记录不合法（岗位不在词表内 / 确认人未署名）一律不成立', () => {
  const badRole = decideCaseConfirmation(
    [confirmation({ role: '某个不存在的岗位' as never, approver: '张三' })],
    'CASE-1',
  );
  assert.equal(badRole.confirmed, false);
  assert.equal(badRole.denial_reason, 'invalid_record');

  const noApprover = decideCaseConfirmation(
    [confirmation({ approver: '' })],
    'CASE-1',
  );
  assert.equal(noApprover.confirmed, false);
  assert.equal(noApprover.denial_reason, 'invalid_record');

  // 四种「不成立」的原因都在固定词表内。
  for (const reason of CONFIRMATION_DENIAL_REASONS) {
    assert.ok(reason.length > 0);
  }
});

test('确认是逐条的：确认一条不等于确认全批；批次级确认才覆盖全批', () => {
  const perCase = [confirmation({ ...REVIEWER, case_id: 'CASE-1' }), confirmation({ ...SETTLER, case_id: 'CASE-1' })];
  assert.equal(decideCaseConfirmation(perCase, 'CASE-1').confirmed, true);
  assert.equal(decideCaseConfirmation(perCase, 'CASE-2').confirmed, false);

  const batchLevel = [confirmation(REVIEWER), confirmation(SETTLER)];
  assert.equal(decideCaseConfirmation(batchLevel, 'CASE-1').confirmed, true);
  assert.equal(decideCaseConfirmation(batchLevel, 'CASE-2').confirmed, true);
});

/* ------------------------------------------------------------------ *
 * 4. 批次级确认状态（实时页读模型）
 * ------------------------------------------------------------------ */

test('批次确认状态：逐条归拢，给出未确认条目数与原因', () => {
  const status = decideBatchConfirmation(
    BATCH_NO,
    [confirmation({ ...REVIEWER, case_id: 'CASE-1' }), confirmation({ ...SETTLER, case_id: 'CASE-1' })],
    ['CASE-1', 'CASE-2'],
  );
  assert.equal(status.pending_count, 2);
  assert.equal(status.confirmed_count, 1);
  assert.equal(status.unconfirmed_count, 1);
  assert.deepEqual(status.unconfirmed_case_ids, ['CASE-2']);
  assert.equal(status.can_submit, false);
  assert.match(status.reason_zh, /1 条/);
});

test('批次确认状态：本批没有差异项 → 无需人工确认，可提交', () => {
  const status = decideBatchConfirmation(BATCH_NO, [], []);
  assert.equal(status.pending_count, 0);
  assert.equal(status.unconfirmed_count, 0);
  assert.equal(status.confirmed, true);
  assert.equal(status.can_submit, true);
  assert.match(status.reason_zh, /无需人工确认/);
});

/* ------------------------------------------------------------------ *
 * 5. 未确认不得进入 submitted
 * ------------------------------------------------------------------ */

test('未确认不得进入 submitted：前置校验拒绝，并指名未确认条目数与缺谁', () => {
  const status = decideBatchConfirmation(BATCH_NO, [confirmation(REVIEWER)], ['CASE-1', 'CASE-2']);
  assert.equal(status.can_submit, false);
  assert.throws(
    () => assertSubmittable(status),
    (err: unknown) => {
      assert.ok(err instanceof WorkflowError);
      assert.equal(err.code, 'confirmation_incomplete');
      assert.equal(err.details['unconfirmed_count'], 2);
      assert.deepEqual(err.details['missing_roles'], ['财务科结算岗']);
      assert.ok(Array.isArray(err.details['unconfirmed_case_ids']));
      return true;
    },
  );
  // 已确认的批次不该被这条校验挡住。
  assert.doesNotThrow(() =>
    assertSubmittable(
      decideBatchConfirmation(BATCH_NO, [confirmation(REVIEWER), confirmation(SETTLER)], ['CASE-1']),
    ),
  );
});

/* ------------------------------------------------------------------ *
 * 6. 引擎级：待确认就挂起，零外发调用
 * ------------------------------------------------------------------ */

test('引擎级 · 有差异没人确认 → 批次挂在 held、提交步跳过、零外发调用', async () => {
  const root = makeInbox();
  try {
    const outbound = new SpyOutbound();
    const engine = makeEngine({ outbound, confirmations: [] });
    const outcome = await engine.trigger(makeCandidate(BATCH_NO));

    assert.equal(outcome.outcome, 'executed');
    assert.equal(outcome.run_status, 'completed');

    // 提交步没有外发：一步都没走到外发通道。
    const traces = engine.listStepTraces(outcome.run_id!);
    const submit = traces.find((trace) => trace.step_id === 'idempotent_submit');
    assert.ok(submit, '轨迹里应有「幂等提交」这一步');
    assert.equal(submit.status, 'skipped');
    assert.equal(outbound.submitCalls.length, 0, '未确认不得产生外发调用');
    assert.equal(outbound.claimCalls.length, 0, '未确认不得占提交名额（不落幂等 claim）');

    // 批次挂在 held，挂起原因是「待人工确认」。
    assert.equal(engine.batchState(BATCH_NO), 'held');
    assert.equal(engine.batchHoldReason(BATCH_NO), 'awaiting_confirmation');

    // 读模型：未确认条目数与原因都在。
    const status = engine.batchConfirmationStatus(BATCH_NO);
    assert.ok(status.pending_count > 0, '样例批次里有差异项，应当待确认');
    assert.equal(status.unconfirmed_count, status.pending_count);
    assert.equal(status.can_submit, false);
    assert.ok(status.missing_roles.length > 0);
    assert.match(status.reason_zh, /双人确认/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('引擎级 · 双人确认成立 → 提交步真的走外发、批次推进到 submitted', async () => {
  const root = makeInbox();
  try {
    const outbound = new SpyOutbound();
    const engine = makeEngine({
      outbound,
      confirmations: [confirmation(REVIEWER), confirmation(SETTLER)],
    });
    const outcome = await engine.trigger(makeCandidate(BATCH_NO));

    assert.equal(outcome.run_status, 'completed');
    assert.equal(outbound.submitCalls.length, 1, '双人确认成立应当产生一次外发调用');

    const traces = engine.listStepTraces(outcome.run_id!);
    const submit = traces.find((trace) => trace.step_id === 'idempotent_submit');
    assert.equal(submit?.status, 'done');

    // 批次状态推进：submitted → receipted → archived。
    assert.equal(engine.batchState(BATCH_NO), 'archived');
    assert.equal(engine.batchHoldReason(BATCH_NO), null);

    // 确认状态读模型：全部确认完成，可提交。
    const status = engine.batchConfirmationStatus(BATCH_NO);
    assert.equal(status.confirmed, true);
    assert.equal(status.can_submit, true);
    assert.equal(status.unconfirmed_count, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('引擎级 · 提交步的条件被去掉时，前置校验仍然挡住（未确认不得提交）', async () => {
  const root = makeInbox();
  try {
    const outbound = new SpyOutbound();
    // 把提交步的条件去掉：这时唯一挡住提交的就是状态机的前置校验。
    const stripped: WorkflowDefinition = {
      ...definition,
      steps: definition.steps.map((step) =>
        step.id === 'idempotent_submit' ? { ...step, if: undefined } : step,
      ),
    };
    const engine = makeEngine({ outbound, confirmations: [], definition: stripped });
    const outcome = await engine.trigger(makeCandidate(BATCH_NO));

    const traces = engine.listStepTraces(outcome.run_id!);
    const submit = traces.find((trace) => trace.step_id === 'idempotent_submit');
    assert.ok(submit);
    assert.equal(submit.status, 'failed');
    assert.equal(submit.error_code, 'confirmation_incomplete');
    assert.match(submit.error_message ?? '', /未确认不得提交结算/);
    assert.equal(outbound.submitCalls.length, 0, '未确认不得产生外发调用');
    assert.equal(engine.batchState(BATCH_NO), 'held');
    assert.equal(engine.batchHoldReason(BATCH_NO), 'awaiting_confirmation');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 7. 引擎级：某步失败 / 超时 → 挂起，原因正确
 * ------------------------------------------------------------------ */

test('引擎级 · 某步失败 → 批次挂起，挂起原因落在固定词表内', async () => {
  const root = makeInbox();
  try {
    const outbound = new SpyOutbound();
    const business = createBusinessHandlers({ catalog: catalogResolver(), outbound });
    const handlers: StepHandlerRegistry = new Map(business);
    // 让「三方绑定」这一步炸掉：某步失败 → 批次挂起。
    handlers.set('bind_entities', async () => {
      throw new WorkflowError('source_unreachable', '院内侧取数不可达（测试注入）');
    });
    const engine = new WorkflowEngine({
      definition,
      handlers,
      operator: OPERATOR,
      authority: new AuthorityGate({ resolver: activeResolver() }),
    });
    const outcome = await engine.trigger(makeCandidate(BATCH_NO));

    assert.equal(outcome.run_status, 'failed');
    assert.equal(engine.batchState(BATCH_NO), 'held');
    const reason = engine.batchHoldReason(BATCH_NO);
    assert.ok(reason !== null);
    assert.ok(isHoldReason(reason), `挂起原因 ${reason} 不在固定词表内`);
    assert.equal(reason, 'step_failed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 8. 审计留痕：状态迁移与确认记录写进审计表，且只增不改
 * ------------------------------------------------------------------ */

test('审计留痕：状态迁移与确认记录落审计表（只增不改）', async () => {
  const root = makeInbox();
  const dbRoot = mkdtempSync(join(tmpdir(), 'waiver-state-db-'));
  try {
    const db = openStoreDatabase(join(dbRoot, 'waiver.db'));
    const store = new SqliteRunStore(db, { operator: OPERATOR });
    const outbound = new SpyOutbound();
    const engine = makeEngine({
      outbound,
      confirmations: [confirmation(REVIEWER), confirmation(SETTLER)],
      store,
    });
    const outcome = await engine.trigger(makeCandidate(BATCH_NO));
    assert.equal(outcome.run_status, 'completed');

    // 审计表里有状态迁移事件。
    const stateEvents = store
      .listEvents(outcome.run_id!)
      .filter((event) => event.kind === 'batch_state_changed');
    assert.ok(stateEvents.length >= 2, '至少应有「核对中」与「已提交」两次状态迁移留痕');
    const submitted = stateEvents.find((event) => event.status === 'submitted');
    assert.ok(submitted, '应当有推进到 submitted 的迁移事件');
    assert.deepEqual((submitted.payload as { to?: string }).to, 'submitted');

    // 确认记录也落审计表，带结构化载荷（岗位 / 确认人 / 条目）。
    const confirmations = store
      .listEvents(outcome.run_id!)
      .filter((event) => event.kind === 'confirmation_recorded');
    assert.equal(confirmations.length, 2, '两条确认各留一行');
    const payload = confirmations[0].payload as { role?: string; approver?: string };
    assert.ok(payload.role !== undefined);
    assert.ok(payload.approver !== undefined);

    // 只增不改：审计行改不动、删不掉。
    const rowId = (
      db.prepare('SELECT id FROM audit WHERE kind = ?').all('confirmation_recorded') as Array<{
        id: number;
      }>
    )[0].id;
    assert.throws(
      () => db.prepare('UPDATE audit SET message = ? WHERE id = ?').run('改写', rowId),
      /append_only_violation/,
      '审计行不允许被改写',
    );
    assert.throws(
      () => db.prepare('DELETE FROM audit WHERE id = ?').run(rowId),
      /append_only_violation/,
      '审计行不允许被删除',
    );

    db.close();
  } finally {
    rmSync(dbRoot, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
