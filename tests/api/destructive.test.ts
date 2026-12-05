/**
 * 破坏性操作接口（实时工作台⑥ · 撤回确认 / 重跑批次）。
 *
 * 验四层，每层都守住一条纪律：
 *
 *  1. **撤回语义**——撤回是**追加**一条标记、作废此前的确认，留痕不删；
 *     此后的重新确认才生效（不撤就再也签不回来了）；
 *  2. **请求体校验**——撤回必须署名、岗位必须在固定词表内；
 *  3. **路由与错误码**——固定码、固定 HTTP 状态，已结算的批次撤不了也
 *     重跑不了（钱已经出去了）；
 *  4. **留痕**——撤回单独记一类审计动作，不写成「驳回」。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createDestructiveApiRouter,
  parseRerunBody,
  parseWithdrawBody,
  type DestructiveWriteApi,
} from '../../src/api/destructive.ts';
import { WorkflowError } from '../../src/workflow/errors.ts';
import {
  CONFIRMATION_ROLES,
  decideBatchConfirmation,
  decideCaseConfirmation,
  effectiveConfirmationRecords,
  type ConfirmationRecord,
} from '../../src/workflow/state.ts';

const CASE_ID = 'CASE-K0001';
const REVIEWER = { role: '医保办对账岗' as const, approver: '医保办对账岗·张三' };
const SETTLER = { role: '财务科结算岗' as const, approver: '财务科结算岗·李四' };

/** 造一条确认记录。 */
function confirmation(overrides: Partial<ConfirmationRecord> = {}): ConfirmationRecord {
  return {
    case_id: CASE_ID,
    role: REVIEWER.role,
    approver: REVIEWER.approver,
    approved: true,
    at: '2026-11-30T08:00:00.000Z',
    ...overrides,
  };
}

/** 造一条撤回记录。 */
function withdrawal(overrides: Partial<ConfirmationRecord> = {}): ConfirmationRecord {
  return {
    case_id: null,
    role: REVIEWER.role,
    approver: REVIEWER.approver,
    approved: false,
    at: '2026-11-30T09:00:00.000Z',
    withdraws: true,
    ...overrides,
  };
}

/* ------------------------------------------------------------------ *
 * ① 撤回语义
 * ------------------------------------------------------------------ */

test('撤回作废此前的确认，但不把这一条拖成「有一方没通过」', () => {
  const records = [confirmation(), confirmation(SETTLER), withdrawal()];
  const decision = decideCaseConfirmation(records, CASE_ID);

  // 撤回之前签的两笔不再计入 → 又缺两个岗位。
  assert.equal(decision.confirmed, false);
  assert.deepEqual(decision.missing_roles, [...CONFIRMATION_ROLES]);
  // **不是**「有一方没通过」——撤回不是驳回，两者的处置动作不一样。
  assert.notEqual(decision.denial_reason, 'not_approved');
  assert.equal(decision.denial_reason, 'role_missing');
});

test('撤回之后的重新确认生效（撤了还能再签，不会把批次签死）', () => {
  const records = [
    confirmation(),
    confirmation(SETTLER),
    withdrawal(),
    confirmation({ at: '2026-11-30T10:00:00.000Z' }),
    confirmation({ ...SETTLER, at: '2026-11-30T10:05:00.000Z' }),
  ];
  const decision = decideCaseConfirmation(records, CASE_ID);
  assert.equal(decision.confirmed, true);
  assert.deepEqual(decision.missing_roles, []);
  // 双人确认仍然是两个人。
  assert.equal(new Set(decision.approvers).size, 2);
});

test('批次级判定同样认撤回（撤回是批次级动作）', () => {
  const status = decideBatchConfirmation(
    '占位批次己',
    [confirmation(), confirmation(SETTLER), withdrawal()],
    [CASE_ID],
  );
  assert.equal(status.confirmed, false);
  assert.equal(status.unconfirmed_count, 1);
  assert.equal(status.can_submit, false);
  assert.deepEqual(status.missing_roles, [...CONFIRMATION_ROLES]);
});

test('effectiveConfirmationRecords 以最近一次撤回为分界', () => {
  const records = [confirmation(), withdrawal(), confirmation()];
  const effective = effectiveConfirmationRecords(records);
  assert.equal(effective.length, 1);
  assert.equal(effective[0]?.at, '2026-11-30T08:00:00.000Z');
  // 没有撤回时原样返回。
  assert.equal(effectiveConfirmationRecords([confirmation()]).length, 1);
});

test('撤回之前的记录写得不合法，也不把这一条拖成不成立（已作废就不看）', () => {
  const records = [confirmation({ role: '不存在的岗位' as never }), withdrawal()];
  const decision = decideCaseConfirmation(records, CASE_ID);
  assert.equal(decision.denial_reason, 'role_missing');
});

/* ------------------------------------------------------------------ *
 * ② 请求体校验
 * ------------------------------------------------------------------ */

test('撤回请求体：岗位必须在词表内、必须署名', () => {
  assert.throws(
    () => parseWithdrawBody({ role: '随便什么岗', approver: '张三' }),
    (err: unknown) => err instanceof WorkflowError && err.code === 'invalid_request_body',
  );
  assert.throws(
    () => parseWithdrawBody({ role: REVIEWER.role, approver: '   ' }),
    (err: unknown) => err instanceof WorkflowError && err.code === 'invalid_request_body',
  );
  assert.throws(
    () => parseWithdrawBody(null),
    (err: unknown) => err instanceof WorkflowError && err.code === 'invalid_request_body',
  );
  const parsed = parseWithdrawBody({ role: SETTLER.role, approver: ' 财务科结算岗·李四 ' });
  assert.equal(parsed.role, SETTLER.role);
  assert.equal(parsed.approver, '财务科结算岗·李四');
});

test('重跑请求体：操作人可空，但不是字符串就拒', () => {
  assert.deepEqual(parseRerunBody(undefined), { operator: '' });
  assert.deepEqual(parseRerunBody({ operator: ' 医保办对账岗·张三 ' }), { operator: '医保办对账岗·张三' });
  assert.throws(
    () => parseRerunBody({ operator: 42 }),
    (err: unknown) => err instanceof WorkflowError && err.code === 'invalid_request_body',
  );
});

/* ------------------------------------------------------------------ *
 * ③ 路由与错误码
 * ------------------------------------------------------------------ */

/** 造一个假的破坏性写入侧。 */
function fakeDestructive(overrides: Partial<DestructiveWriteApi> = {}): DestructiveWriteApi {
  return {
    withdrawConfirmations: () => ({
      withdrawn_count: 12,
      confirmation: {
        batch_no: '占位批次己',
        pending_case_ids: [CASE_ID],
        pending_count: 1,
        confirmed_count: 0,
        unconfirmed_case_ids: [CASE_ID],
        unconfirmed_count: 1,
        confirmed: false,
        confirmed_roles: [],
        missing_roles: [...CONFIRMATION_ROLES],
        missing_counts: { 医保办对账岗: 1, 财务科结算岗: 1 },
        denial_reason: 'role_missing',
        reason_zh: '还有 1 条待确认条目未完成双人确认',
        can_submit: false,
      },
    }),
    rerunBatch: async () => ({
      batch_no: '占位批次己',
      accepted: true,
      run_id: 'RUN-0001',
      run_status: 'completed',
      error_code: null,
      message: '已重跑一遍',
    }),
    ...overrides,
  };
}

/** 造一个请求。 */
function request(method: string, path: string, body?: unknown) {
  return { method, path, query: {}, body };
}

test('撤回端点：合法请求回 200，并给出作废条数与最新确认状态', async () => {
  const router = createDestructiveApiRouter({
    destructive: fakeDestructive(),
    fallback: async () => ({ status: 404, headers: {}, body: { error: { code: 'route_not_found' } } }),
  });
  const response = await router(
    request('POST', '/api/v1/batches/占位批次己/confirmations/withdraw', {
      role: REVIEWER.role,
      approver: REVIEWER.approver,
    }),
  );
  assert.equal(response.status, 200);
  const body = response.body as { withdrawn_count: number; confirmation: { can_submit: boolean } };
  assert.equal(body.withdrawn_count, 12);
  assert.equal(body.confirmation.can_submit, false);
});

test('撤回端点：请求体不合法 → 400 + 固定码', async () => {
  const router = createDestructiveApiRouter({
    destructive: fakeDestructive(),
    fallback: async () => ({ status: 404, headers: {}, body: {} }),
  });
  const response = await router(
    request('POST', '/api/v1/batches/占位批次己/confirmations/withdraw', { role: '瞎写的岗位' }),
  );
  assert.equal(response.status, 400);
  const body = response.body as { error: { code: string } };
  assert.equal(body.error.code, 'invalid_request_body');
});

test('撤回端点：批次已结算 → 409 + illegal_state_transition', async () => {
  const router = createDestructiveApiRouter({
    destructive: fakeDestructive({
      withdrawConfirmations: () => {
        throw new WorkflowError('illegal_state_transition', '批次已结算，撤不回来', {
          batch_no: '占位批次己',
        });
      },
    }),
    fallback: async () => ({ status: 404, headers: {}, body: {} }),
  });
  const response = await router(
    request('POST', '/api/v1/batches/占位批次己/confirmations/withdraw', {
      role: REVIEWER.role,
      approver: REVIEWER.approver,
    }),
  );
  assert.equal(response.status, 409);
  const body = response.body as { error: { code: string } };
  assert.equal(body.error.code, 'illegal_state_transition');
});

test('重跑端点：回 200 并带回执形状的结论', async () => {
  const router = createDestructiveApiRouter({
    destructive: fakeDestructive(),
    fallback: async () => ({ status: 404, headers: {}, body: {} }),
  });
  const response = await router(request('POST', '/api/v1/batches/占位批次己/rerun', {}));
  assert.equal(response.status, 200);
  const body = response.body as { outcome: { run_id: string; accepted: boolean } };
  assert.equal(body.outcome.run_id, 'RUN-0001');
  assert.equal(body.outcome.accepted, true);
});

test('破坏性端点只认 POST；其余路径原样交给兜底路由', async () => {
  let fallbackHits = 0;
  const router = createDestructiveApiRouter({
    destructive: fakeDestructive(),
    fallback: async () => {
      fallbackHits += 1;
      return { status: 404, headers: {}, body: {} };
    },
  });
  const wrongMethod = await router(request('GET', '/api/v1/batches/占位批次己/rerun'));
  assert.equal(wrongMethod.status, 405);
  const other = await router(request('GET', '/api/v1/batches'));
  assert.equal(other.status, 404);
  assert.equal(fallbackHits, 1);
});
