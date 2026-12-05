/**
 * 流程引擎⑨：批次状态机与「挂起待人工确认」。
 *
 * 一句话：**批次走到哪一步是状态机说了算，钱能不能往外走是双人确认说了算**，
 * 两件事互不代替。
 *
 * ## 为什么要单独一层状态机
 *
 * 前八条主线各自解决一段路：取数、判定、勾稽、超时、授权、幂等、回执。
 * 但它们回答的都是「这一步成没成」，没人回答「这批现在算什么、
 * 接下来该谁动手」。结算日真正卡住的是后者——
 *
 * - 医保办看到核对表有差异，**不能自己点提交**：差一条就是一笔医保基金；
 * - 财务科没看过，这批就不该提交；
 * - 授权被撤了、平台部分受理了、回执对不上批次了——这三种「停住」的原因
 *   完全不同，处置也不同，不能都记成一句「失败」。
 *
 * 所以状态机把批次状态钉成固定词表
 * （`pending → running → held → submitted → receipted → archived`，另有 `failed`），
 * 每次迁移都要过一次合法性检查；**非法迁移直接拒绝并报固定错误码**，
 * 不静默改状态。
 *
 * ## 两条进入 `held` 的路径（本条落地的部分）
 *
 * 1. **待人工确认**：本批有「有差异」或「不可判定」的条目，而双人确认还没
 *    成立 → 批次挂在 `held`，提交按钮禁用并写明原因；
 * 2. **某步失败或超时**：跑不下去 → 批次挂在 `held`（而不是让它烂在
 *    `running` 里假装还在跑）。
 *
 * 其余路径**不得**进入 `held`：
 *
 * - 钱已经动过的状态（`submitted` / `receipted` / `archived`）**不允许退回**
 *   `held`——那时候要处理的是回执与台账，不是「要不要提交」；
 * - 不带原因的挂起一律拒绝（挂起必须说清为什么，医保办才知道找谁）。
 *
 * ## 双人确认的口径
 *
 * 「双人」不是「两条记录」，是**两个岗位各一人**：
 *
 * - `医保办对账岗` 一人 + `财务科结算岗` 一人，缺任一方不成立；
 * - 两个人必须是**不同的人**——同一个人不能代表两个岗位（那不叫双人确认，
 *   那是自己签自己的字）；
 * - 确认是**逐条**的：哪一条有差异，哪一条就要谁来确认。
 *
 * 确认记录是**只增不改**的审计事实：写进审计表，写完不改、不删。
 *
 * ## 与上游的关系
 *
 * 上游工作流引擎的审批动作（`ActionDef::RequestApproval`）走的是
 * `approval_not_supported` 分支——**未实现**（注释原文「Approval gates are
 * not yet implemented, marking as failed」）。因此本模块**不记为源能力**，
 * 而��按上游的「闸门 + 轨迹 + 固定错误码」范式**自建**。自建依据：
 * 国卫医发〔2022〕6号 第三十二条（监督检查，不得隐瞒）与第三十四条
 * （实时监测）——落到工程上就是「人工处置的事实必须留痕，且留痕不可被抹掉」。
 * 逐条摘录见 `docs/basis/`。
 */
import { WorkflowError } from './errors.ts';
import {
  BATCH_STATES,
  BATCH_STATE_LABELS,
  describeBatchState,
  isBatchState,
  type BatchState,
} from './batch-state.ts';

export { BATCH_STATES, BATCH_STATE_LABELS, describeBatchState, isBatchState };
export type { BatchState } from './batch-state.ts';

/* ------------------------------------------------------------------ *
 * 迁移表
 * ------------------------------------------------------------------ */

/**
 * 合法迁移表（固定，不允许自由组合）。
 *
 * 这张表是「批次能不能走到那一步」的**唯一**答案；引擎里任何一处想改
 * 批次状态都必须走它，绕过它就等于让状态机失效。
 *
 * - `pending → running`：这一批开始核对；
 * - `running → held`：有差异待确认，或某步失败 / 超时；
 * - `held → running`：处理完重新跑（人工处置完了再投一次）；
 * - `held → submitted`：双人确认成立，放行提交；
 * - `running → submitted`：确认在跑之前就成立（无差异项或确认已录）时，
 *   提交步在本轮运行里直接完成；
 * - `submitted → receipted`：回执核对通过；
 * - `receipted → archived`：归档；
 * - `* → failed`：跑不下去；
 * - `failed → running / held`：原样重投。
 *
 * **重投会把批次重新打开**：结算日把同一批 xlsx 再投一次是家常便饭
 * （文件传了半截、平台重发、医保办手工重投），所以任何一个状态都能被
 * 新一轮运行重新打开成 `running`——「已归档」不是「这个批次号不能再出现」。
 * 真正防止二次扣款的不是状态机，而是**幂等 claim**：同一批次重投只产生
 * 一次外发调用。
 *
 * **钱动过之后仍然可以挂起**：平台已经受理了，回执却对不上本批次
 * （`receipt_mismatch`）、没取到可核对的回执（`receipt_missing`）或只受理了
 * 一部分（`partial_accepted`）——这三种挂起要处理的是回执与台账，不是
 * 「要不要提交」。挂起原因落在固定词表里，处置各不相同。
 *
 * **归档态（`archived`）只认重新打开**：已归档的批次不再直接挂起——
 * 挂起必须发生在一轮**正在跑的**运行里（状态是 `running`），否则
 * 「这批为什么停了」就说不清了。
 */
export const BATCH_TRANSITIONS: Readonly<Record<BatchState, readonly BatchState[]>> = {
  pending: ['running', 'held', 'failed'],
  running: ['held', 'submitted', 'failed'],
  held: ['running', 'submitted', 'failed'],
  submitted: ['running', 'receipted', 'held', 'failed'],
  receipted: ['running', 'archived', 'held', 'failed'],
  archived: ['running'],
  failed: ['running', 'held'],
};

/** 终态（到这儿就不再迁了）。 */
export const TERMINAL_BATCH_STATES: readonly BatchState[] = ['archived'];

/** 钱已经动过的状态（平台侧已受理，结算事实成立）。 */
export const SETTLED_BATCH_STATES: readonly BatchState[] = ['submitted', 'receipted', 'archived'];

/* ------------------------------------------------------------------ *
 * 挂起原因
 * ------------------------------------------------------------------ */

/**
 * 挂起原因词表（固定，不允许自由文本）。
 *
 * 每种原因的处置不同：待确认要人来看，授权被撤要找信息科，回执对不上要
 * 找区域平台——所以原因必须落在词表里，医保办看到的是一句能照着做的处置。
 */
export const HOLD_REASONS = [
  /** 有差异或不可判定待双人确认。 */
  'awaiting_confirmation',
  /** 某步失败。 */
  'step_failed',
  /** 某步超时。 */
  'step_timeout',
  /** 授权闸门拒绝（撤权 / 令牌过期 / 缺授权位 / 查不到）。 */
  'authority_denied',
  /** 回执与批次对不上。 */
  'receipt_mismatch',
  /** 未取到可核对的回执。 */
  'receipt_missing',
  /** 平台部分受理，驳回项待人工处理。 */
  'partial_accepted',
  /** 院内侧未取到（HIS 只读视图连不上 / 缺权限 / 缺列），等院内恢复后重取。 */
  'source_unavailable',
  /** 互认目录版本取不到（区域平台已清理该版本 / 未取到），等平台补发后重取。 */
  'catalog_unavailable',
  /** 区域平台对接令牌失效或被拒（401），等信息科换令牌后重取。 */
  'platform_credentials_expired',
] as const;

export type HoldReason = (typeof HOLD_REASONS)[number];

/** 挂起原因的院内说法（界面与核对表直接用）。 */
export const HOLD_REASON_LABELS: Record<HoldReason, string> = {
  awaiting_confirmation: '有待人工确认的条目，双人确认尚未成立',
  step_failed: '流程某一步失败，批次已停住',
  step_timeout: '流程某一步超时，批次已停住',
  authority_denied: '经办人授权未通过，批次未提交',
  receipt_mismatch: '回执与本批次对不上，整批挂起等人工核对',
  receipt_missing: '未取到可核对的回执，批次挂起等人工核对',
  partial_accepted: '平台部分受理，驳回条目待人工处理',
  source_unavailable: '取数来源未取到（HIS 视图 / 区域平台目录不可达 / 缺权限 / 缺列），批次挂起等来源恢复后重取',
  catalog_unavailable: '互认目录版本取不到（区域平台已清理该版本），批次挂起等平台补发后重取',
  platform_credentials_expired: '区域平台对接令牌失效或被拒（401），批次挂起等信息科换令牌后重取',
};

/** 这个字符串是不是词表内的挂起原因。 */
export function isHoldReason(value: string): value is HoldReason {
  return (HOLD_REASONS as readonly string[]).includes(value);
}

/**
 * 错误码 → 挂起原因。
 *
 * 引擎在某步失败时用它决定「为什么挂」；不在词表内的错误码一律归
 * `step_failed`（未归类的失败就按普通失败处理，不硬套别的语义）。
 */
export function holdReasonForErrorCode(code: string | null): HoldReason {
  switch (code) {
    case 'owner_unauthorized':
    case 'credentials_expired':
      return 'authority_denied';
    case 'receipt_mismatch':
      return 'receipt_mismatch';
    case 'receipt_missing':
      return 'receipt_missing';
    case 'partial_accepted':
      return 'partial_accepted';
    case 'catalog_not_found':
      return 'catalog_unavailable';
    case 'platform_credentials_expired':
      return 'platform_credentials_expired';
    default:
      return 'step_failed';
  }
}

/* ------------------------------------------------------------------ *
 * 迁移判定
 * ------------------------------------------------------------------ */

/**
 * 这次迁移合不合法。
 *
 * `from` 为 null 表示「这个批次还没开始」：允许的落点是 `pending`
 * （登记）、`running`（直接起跑）与 `held`（登记时就发现待确认）。
 */
export function isLegalTransition(from: BatchState | null, to: BatchState): boolean {
  if (from === null) {
    return to === 'pending' || to === 'running' || to === 'held';
  }
  return BATCH_TRANSITIONS[from].includes(to);
}

/** 这个状态是不是终态。 */
export function isTerminalState(state: BatchState): boolean {
  return TERMINAL_BATCH_STATES.includes(state);
}

/**
 * 非法迁移 → 固定错误码 `illegal_state_transition`。
 *
 * 错误要**指名**：从哪个状态、到哪个状态、允许的去处是哪些。医保办看到
 * 一句「不能从 submitted 退回 held」比看到一句「状态错误」有用得多。
 */
export function illegalTransition(
  from: BatchState | null,
  to: BatchState,
  detail_zh?: string,
): WorkflowError {
  const allowed = from === null ? [] : BATCH_TRANSITIONS[from];
  const allowedText = allowed.length > 0 ? allowed.join('、') : '（无，已是终态）';
  return new WorkflowError(
    'illegal_state_transition',
    `批次状态不能从「${from === null ? '未开始' : describeBatchState(from)}」迁移到「${describeBatchState(to)}」` +
      `${detail_zh ? `：${detail_zh}` : ''}（当前状态允许的去处：${allowedText}）`,
    { from, to, allowed: [...allowed] },
  );
}

/**
 * 迁移合法性断言（非法即抛固定错误码，不静默改状态）。
 *
 * 迁移到 `held` 时**必须**带原因——挂起不说清为什么，医保办就不知道该
 * 找谁：待确认要人补签、授权被撤要找信息科、回执对不上要找区域平台。
 */
export function assertTransition(
  from: BatchState | null,
  to: BatchState,
  reason: HoldReason | null = null,
): void {
  if (!isLegalTransition(from, to)) {
    throw illegalTransition(from, to);
  }
  if (to !== 'held') return;
  assertHoldReason(reason);
}

/**
 * 挂起必须带原因。
 *
 * 没有原因的挂起等于「不知道为什么停了」——这种状态对医保办没有任何用处，
 * 所以直接拒绝。
 */
export function assertHoldReason(reason: HoldReason | null): asserts reason is HoldReason {
  if (reason === null) {
    throw new WorkflowError(
      'illegal_state_transition',
      '挂起批次必须写明原因（挂起原因不在固定词表内或未给出）',
      { reason },
    );
  }
}

/* ------------------------------------------------------------------ *
 * 双人确认
 * ------------------------------------------------------------------ */

/** 确认岗位词表（固定，不允许自由文本）。 */
export const CONFIRMATION_ROLES = ['医保办对账岗', '财务科结算岗'] as const;
export type ConfirmationRole = (typeof CONFIRMATION_ROLES)[number];

/** 岗位的院内说法。 */
export const CONFIRMATION_ROLE_LABELS: Record<ConfirmationRole, string> = {
  医保办对账岗: '医保办对账岗',
  财务科结算岗: '财务科结算岗',
};

/** 这个字符串是不是词表内的确认岗位。 */
export function isConfirmationRole(value: string): value is ConfirmationRole {
  return (CONFIRMATION_ROLES as readonly string[]).includes(value);
}

/**
 * 一条确认记录。
 *
 * - `case_id` 为 null 表示**批次级确认**（对本批全部待确认条目生效）；
 *   非 null 表示只确认这一条。
 * - `approver` 是确认人标识——**双人**就落在这里：两个岗位必须是两个人。
 * - `withdraws` 为 true 表示这条**不是确认，而是一次撤回**：作废此前的
 *   全部确认（留痕不删），此后的重新确认才生效。撤回与确认共用一条
 *   只增不改的台账，所以「谁撤的、什么时候撤的」永远查得到。
 */
export interface ConfirmationRecord {
  /** 条目标识；null = 本批全部待确认条目。 */
  case_id: string | null;
  /** 确认人所属岗位。 */
  role: ConfirmationRole;
  /** 确认人标识（不能为空——没署名的确认不成立）。 */
  approver: string;
  /** 是否确认通过。 */
  approved: boolean;
  /** 确认时间（ISO 8601）。 */
  at: string;
  /** 撤回标记：true = 这一条是「撤回」，作废此前的全部确认。 */
  withdraws?: boolean;
}

/**
 * 确认未成立的原因词表（固定）。
 *
 * 四种「没成立」各有各的处置：缺一方要找人补签、驳回要重核、同一人顶两岗
 * 要换人、记录不合法要退回重填。
 */
export const CONFIRMATION_DENIAL_REASONS = [
  /** 缺某一方（两个岗位没凑齐）。 */
  'role_missing',
  /** 两个岗位是同一个人。 */
  'same_approver',
  /** 有一方明确驳回。 */
  'not_approved',
  /** 确认记录本身不合法（岗位不在词表 / 确认人未署名）。 */
  'invalid_record',
] as const;

export type ConfirmationDenialReason = (typeof CONFIRMATION_DENIAL_REASONS)[number];

/** 未成立原因的中文说明。 */
export const CONFIRMATION_DENIAL_LABELS: Record<ConfirmationDenialReason, string> = {
  role_missing: '缺少一个岗位的确认',
  same_approver: '两个岗位是同一个人，不能算双人确认',
  not_approved: '有一方没有确认通过',
  invalid_record: '确认记录不合法',
};

/**
 * 确认记录合法性校验（不合法 → 固定错误码 `confirmation_incomplete`）。
 *
 * 校验三件事：岗位在词表内、确认人署名、时间非空。
 */
export function assertConfirmationRecord(record: ConfirmationRecord): void {
  const problems: string[] = [];
  if (!isConfirmationRole(record.role)) problems.push(`岗位「${record.role}」不在固定词表内`);
  if (typeof record.approver !== 'string' || record.approver.trim() === '') {
    problems.push('确认人未署名');
  }
  if (typeof record.at !== 'string' || record.at.trim() === '') {
    problems.push('确认时间未记录');
  }
  if (problems.length > 0) {
    throw new WorkflowError(
      'confirmation_incomplete',
      `确认记录不合法：${problems.join('；')}`,
      { role: record.role, case_id: record.case_id, problems },
    );
  }
}

/**
 * 把来源不一的确认记录归一成 `ConfirmationRecord`。
 *
 * 确认记录可能来自确认台账（正式登记路径 `recordConfirmation`），也可能
 * 来自运行上下文里塞进来的那一份；形状不统一时最容易出的错是 `case_id`
 * **缺失**（`undefined`）而不是 `null`——而「批次级确认」的判据是
 * `case_id === null`，两者混起来会让批次级确认**整条不生效**。这里统一
 * 收口：`case_id` 缺失一律当作批次级（null）。
 */
export function normalizeConfirmationRecords(raw: unknown): ConfirmationRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: ConfirmationRecord[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const record = item as Partial<ConfirmationRecord>;
    const normalized: ConfirmationRecord = {
      case_id: typeof record.case_id === 'string' ? record.case_id : null,
      role: record.role as ConfirmationRole,
      approver: typeof record.approver === 'string' ? record.approver : '',
      approved: record.approved === true,
      at: typeof record.at === 'string' ? record.at : '',
    };
    // 撤回标记只在为 true 时写上去：普通确认记录的形状不变，
    // 既有断言（逐字段相等）不受影响。
    if (record.withdraws === true) normalized.withdraws = true;
    out.push(normalized);
  }
  return out;
}

/**
 * 取出「最近一次撤回」之后的有效确认记录。
 *
 * 撤回的语义：**作废此前的全部确认，此后的重新确认才生效**。
 *
 * 为什么不是「删掉此前的记录」：确认台账与审计轨迹都是**只增不改**的
 * （append-only），删记录等于把「谁在什么时候签过字、后来为什么撤」这段
 * 历史抹掉——结算日扯皮时这段历史最要紧。撤回是**追加一条记录**，
 * 判定时以它为分界：分界之前的确认不再计入。
 *
 * @param {readonly ConfirmationRecord[]} records 相关记录（已按追加顺序）
 * @returns {readonly ConfirmationRecord[]} 有效记录（撤回之后的那一段）
 */
export function effectiveConfirmationRecords(
  records: readonly ConfirmationRecord[],
): readonly ConfirmationRecord[] {
  let cut = -1;
  for (let index = 0; index < records.length; index += 1) {
    if (records[index]?.withdraws === true) cut = index;
  }
  return cut < 0 ? records : records.slice(cut + 1);
}

/** 单条（一个条目）的确认判定结论。 */
export interface CaseConfirmationDecision {
  /** 条目标识（null = 批次级）。 */
  case_id: string | null;
  /** 是否成立。 */
  confirmed: boolean;
  /** 已确认的岗位。 */
  confirmed_roles: ConfirmationRole[];
  /** 还缺哪个岗位。 */
  missing_roles: ConfirmationRole[];
  /** 实际参与的确认人。 */
  approvers: string[];
  /** 没成立的原因（成立时为 null）。 */
  denial_reason: ConfirmationDenialReason | null;
  /** 给人看的一句话。 */
  reason_zh: string;
}

/**
 * 给每个岗位挑一个**互不相同**的确认人。
 *
 * 这是「双人」这条纪律的技术落点：两个岗位的确认人集合若只有交集而无
 * 互异代表（例如两边都只有张三），就不成立。做法是一个小规模二分图匹配
 * （岗位 → 确认人），岗位数很小，回溯足够。
 */
function assignDistinctApprovers(
  roles: readonly ConfirmationRole[],
  approversByRole: ReadonlyMap<ConfirmationRole, readonly string[]>,
): string[] | null {
  const picked: string[] = [];
  const used = new Set<string>();

  const walk = (index: number): boolean => {
    if (index >= roles.length) return true;
    const role = roles[index];
    for (const approver of approversByRole.get(role) ?? []) {
      if (used.has(approver)) continue;
      used.add(approver);
      picked.push(approver);
      if (walk(index + 1)) return true;
      picked.pop();
      used.delete(approver);
    }
    return false;
  };

  return walk(0) ? picked : null;
}

/**
 * 单条确认的纯判定函数（可逐条穷举测试）。
 *
 * 相关记录 = 「本条目的记录」+「批次级记录（`case_id` 为 null）」。
 */
export function decideCaseConfirmation(
  records: readonly ConfirmationRecord[],
  caseId: string | null,
  requiredRoles: readonly ConfirmationRole[] = CONFIRMATION_ROLES,
): CaseConfirmationDecision {
  const base = {
    case_id: caseId,
    confirmed_roles: [] as ConfirmationRole[],
    missing_roles: [] as ConfirmationRole[],
    approvers: [] as string[],
    denial_reason: null as ConfirmationDenialReason | null,
  };

  // ① 相关记录 = 「本条目的记录」+「批次级记录（`case_id` 为 null）」。
  const relevant = records.filter(
    (record) => record.case_id === caseId || record.case_id === null,
  );

  // ② 撤回：最近一次撤回之前的确认一律作废，留痕不删（见
  //    `effectiveConfirmationRecords`）。作废的记录不再参与后面的判定，
  //    也不再因为「写得不合法」把这一条拖成不成立。
  const effective = effectiveConfirmationRecords(relevant);

  // ③ 记录本身合不合法。
  for (const record of effective) {
    if (!isConfirmationRole(record.role)) {
      return {
        ...base,
        confirmed: false,
        denial_reason: 'invalid_record',
        reason_zh: `确认记录不合法：岗位「${record.role}」不在固定词表内（${caseId ?? '本批'}）`,
      };
    }
    if (typeof record.approver !== 'string' || record.approver.trim() === '') {
      return {
        ...base,
        confirmed: false,
        denial_reason: 'invalid_record',
        reason_zh: `确认记录不合法：确认人未署名（${caseId ?? '本批'}）`,
      };
    }
  }

  // ④ 有没有哪一方明确驳回。
  const rejected = effective.filter((record) => record.approved === false);
  if (rejected.length > 0) {
    const roles = [...new Set(rejected.map((record) => record.role))];
    return {
      ...base,
      confirmed: false,
      denial_reason: 'not_approved',
      reason_zh: `${roles.join('、')} 未确认通过（${caseId ?? '本批'}）`,
    };
  }

  const approved = effective.filter((record) => record.approved === true);

  // ③ 岗位齐不齐。
  const confirmedRoles: ConfirmationRole[] = [];
  const missingRoles: ConfirmationRole[] = [];
  const approversByRole = new Map<ConfirmationRole, string[]>();
  for (const role of requiredRoles) {
    const approvers = [
      ...new Set(
        approved.filter((record) => record.role === role).map((record) => record.approver),
      ),
    ];
    if (approvers.length === 0) {
      missingRoles.push(role);
    } else {
      confirmedRoles.push(role);
      approversByRole.set(role, approvers);
    }
  }
  if (missingRoles.length > 0) {
    return {
      ...base,
      confirmed: false,
      confirmed_roles: confirmedRoles,
      missing_roles: missingRoles,
      approvers: [...new Set(approved.map((record) => record.approver))],
      denial_reason: 'role_missing',
      reason_zh: `还缺 ${missingRoles.join('、')} 的确认（${caseId ?? '本批'}）`,
    };
  }

  // ④ 两个岗位必须是两个人。
  const assignment = assignDistinctApprovers(requiredRoles, approversByRole);
  if (assignment === null) {
    return {
      ...base,
      confirmed: false,
      confirmed_roles: confirmedRoles,
      missing_roles: [],
      approvers: [...new Set(approved.map((record) => record.approver))],
      denial_reason: 'same_approver',
      reason_zh: `${confirmedRoles.join('、')} 是同一个人，不能算双人确认（${caseId ?? '本批'}）`,
    };
  }

  return {
    ...base,
    confirmed: true,
    confirmed_roles: confirmedRoles,
    missing_roles: [],
    approvers: assignment,
    denial_reason: null,
    reason_zh: `${confirmedRoles.join(' + ')} 双人确认成立（${caseId ?? '本批'}）`,
  };
}

/* ------------------------------------------------------------------ *
 * 批次级确认状态（实时页读模型）
 * ------------------------------------------------------------------ */

/** 批次级确认状态（实时页与提交前置校验共用同一份口径）。 */
export interface BatchConfirmationStatus {
  batch_no: string;
  /** 本批需人工处置的条目（有差异 + 不可判定）。 */
  pending_case_ids: string[];
  /** 待确认条目总数。 */
  pending_count: number;
  /** 已完成双人确认的条目数。 */
  confirmed_count: number;
  /** 还没完成双人确认的条目（逐条可指认）。 */
  unconfirmed_case_ids: string[];
  /** 未确认条目数。 */
  unconfirmed_count: number;
  /** 本批整体是否放行。 */
  confirmed: boolean;
  /** 已确认的岗位。 */
  confirmed_roles: ConfirmationRole[];
  /** 还缺哪个岗位（各条目缺口的并集）。 */
  missing_roles: ConfirmationRole[];
  /**
   * 每个岗位各缺几条（实时工作台⑤ 的原因行要写「其中 3 条缺财务科结算岗
   * 确认」——只知道缺哪个岗位，不知道缺几条，医保办还是不知道要催谁催几条）。
   */
  missing_counts: Record<ConfirmationRole, number>;
  /** 没成立的原因（成立时为 null）。 */
  denial_reason: ConfirmationDenialReason | null;
  /** 为什么没放行（一句话，界面直接用）。 */
  reason_zh: string;
  /** 能不能提交结算（未确认不许提交）。 */
  can_submit: boolean;
}

/**
 * 各岗位「还缺几条」的空表（每个岗位先记 0）。
 *
 * 用固定词表的两个岗位初始化——**缺哪个岗位的计数也要是 0 而不是不存在**，
 * 否则界面上「缺 0 条的岗位」会被当成「没人缺」，把话说反。
 */
function emptyMissingCounts(
  requiredRoles: readonly ConfirmationRole[],
): Record<ConfirmationRole, number> {
  const counts = {} as Record<ConfirmationRole, number>;
  for (const role of requiredRoles) counts[role] = 0;
  return counts;
}

/**
 * 批次级确认判定（纯函数）。
 *
 * 逐条判定后归拢：本批**每一条**待确认条目都完成双人确认，才算放行。
 * 一条都没待确认时直接放行——没有差异项就不需要人签字，
 * 「让财务科给一个干净的批次签字」是白给工作量。
 */
export function decideBatchConfirmation(
  batchNo: string,
  records: readonly ConfirmationRecord[],
  pendingCaseIds: readonly string[],
  requiredRoles: readonly ConfirmationRole[] = CONFIRMATION_ROLES,
): BatchConfirmationStatus {
  const pending = [...pendingCaseIds];
  if (pending.length === 0) {
    return {
      batch_no: batchNo,
      pending_case_ids: [],
      pending_count: 0,
      confirmed_count: 0,
      unconfirmed_case_ids: [],
      unconfirmed_count: 0,
      confirmed: true,
      confirmed_roles: [...requiredRoles],
      missing_roles: [],
      missing_counts: emptyMissingCounts(requiredRoles),
      denial_reason: null,
      reason_zh: '本批无「有差异 / 不可判定」条目，无需人工确认',
      can_submit: true,
    };
  }

  const decisions = pending.map((caseId) => decideCaseConfirmation(records, caseId, requiredRoles));
  const unconfirmed = decisions.filter((decision) => !decision.confirmed);
  const missingRoles = [
    ...new Set(unconfirmed.flatMap((decision) => decision.missing_roles)),
  ];
  // 每个岗位各缺几条：一条未确认条目可能同时缺两个岗位，逐条累加。
  const missingCounts = emptyMissingCounts(requiredRoles);
  for (const decision of unconfirmed) {
    for (const role of decision.missing_roles) {
      missingCounts[role] = (missingCounts[role] ?? 0) + 1;
    }
  }
  const denialReasons = [
    ...new Set(unconfirmed.map((decision) => decision.denial_reason).filter((r) => r !== null)),
  ];
  const confirmedRoles = [
    ...new Set(decisions.flatMap((decision) => decision.confirmed_roles)),
  ];

  const unconfirmedCaseIds = pending.filter(
    (_, index) => !decisions[index].confirmed,
  );
  const confirmed = unconfirmed.length === 0;

  return {
    batch_no: batchNo,
    pending_case_ids: pending,
    pending_count: pending.length,
    confirmed_count: pending.length - unconfirmed.length,
    unconfirmed_case_ids: unconfirmedCaseIds,
    unconfirmed_count: unconfirmed.length,
    confirmed,
    confirmed_roles: confirmedRoles,
    missing_roles: missingRoles,
    missing_counts: missingCounts,
    denial_reason: (denialReasons[0] as ConfirmationDenialReason | undefined) ?? null,
    reason_zh: confirmed
      ? `${pending.length} 条待确认条目已全部完成双人确认`
      : `还有 ${unconfirmed.length} 条待确认条目未完成双人确认` +
        `${missingRoles.length > 0 ? `，缺 ${missingRoles.join('、')}` : ''}`,
    can_submit: confirmed,
  };
}

/**
 * 「未确认不得进入 submitted」的前置校验。
 *
 * 不通过 → 固定错误码 `confirmation_incomplete`，并把**未确认条目数**与
 * **缺哪个岗位**写进 details（实时页据此禁用提交按钮并写明原因）。
 */
export function assertSubmittable(status: BatchConfirmationStatus): void {
  if (status.can_submit) return;
  throw new WorkflowError(
    'confirmation_incomplete',
    `批次 ${status.batch_no} 还有 ${status.unconfirmed_count} 条未完成双人确认（未确认不得提交结算）` +
      `${status.missing_roles.length > 0 ? `，缺 ${status.missing_roles.join('、')}` : ''}`,
    {
      batch_no: status.batch_no,
      unconfirmed_count: status.unconfirmed_count,
      unconfirmed_case_ids: [...status.unconfirmed_case_ids],
      missing_roles: [...status.missing_roles],
      denial_reason: status.denial_reason,
    },
  );
}
