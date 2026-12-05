/**
 * 批次状态词表与投影（最小子集）。
 *
 * 完整的状态机（pending → running → held → submitted → receipted → archived，
 * 另有 failed）在**流程引擎⑨**落地；本文件先把它用得到的部分钉死，避免
 * 「闸门说批次停在 held」与「状态机说批次是 running」各写一套说法——
 * 词表只有一处，两边都从这里取。
 *
 * ## 本条（流程引擎⑥ · 授权闸门）只落两个迁移
 *
 * - `running → held`：授权闸门拒绝时——查不到授权位、查询报错、令牌过期、
 *   缺外发权限位，一律把批次挂在 `held`（挂起，等有授权的人来处理）；
 * - `held ≠ submitted`：闸门拒绝的批次**绝不会**进入 `submitted`。
 *   这是本条的核心断言——钱往外走的那个状态，只能由真正放行的提交产生。
 *
 * 状态是**读模型**（引擎内存里的投影），不是落库的批次行：`batches` 表与
 * 批次状态的持久化在流程引擎⑨ / 存储①（Task 12）落地。闸门拒绝时
 * 「不落库」这条纪律因此成立——拒绝不会往库里写任何业务状态。
 */

/** 批次状态词表（固定，不允许自由文本）。 */
export const BATCH_STATES = [
  'pending',
  'running',
  'held',
  'submitted',
  'receipted',
  'archived',
  'failed',
] as const;

export type BatchState = (typeof BATCH_STATES)[number];

/** 批次状态的中文说法（界面与核对表直接用）。 */
export const BATCH_STATE_LABELS: Record<BatchState, string> = {
  pending: '待处理',
  running: '核对中',
  held: '已挂起（待授权或待人工确认）',
  submitted: '已提交结算',
  receipted: '已回执核对',
  archived: '已归档',
  failed: '已失败',
};

/**
 * 批次状态的**短说法**（徽标用）。
 *
 * `BATCH_STATE_LABELS` 里 `held` 那句是完整解释（「已挂起（待授权或待人工
 * 确认）」），塞进批次列表的徽标里会把整行撑开；短说法只回答「现在处于
 * 哪一档」，完整解释留给详情。
 *
 * 短说法也是**唯一**一份：前端拿后端给的 `status_label` 字段渲染徽标，
 * 不在自己那儿另写一套中文——两处各写一份，改了一处忘了另一处，页面与
 * 核对表就会对不上号。
 */
export const BATCH_STATE_SHORT_LABELS: Record<BatchState, string> = {
  pending: '待处理',
  running: '核对中',
  held: '待确认',
  submitted: '已提交',
  receipted: '已回执',
  archived: '已归档',
  failed: '已失败',
};

/** 这个字符串是不是词表内的批次状态。 */
export function isBatchState(value: string): value is BatchState {
  return (BATCH_STATES as readonly string[]).includes(value);
}

/** 批次状态的中文说明。 */
export function describeBatchState(state: BatchState): string {
  return BATCH_STATE_LABELS[state];
}

/**
 * 授权闸门拒绝后批次必须停在的状态。
 *
 * 单独抽成常量，是为了让「闸门拒绝 → held」这条纪律可以被测试直接断言，
 * 而不是散落在引擎里的字面量 `'held'`。
 */
export const AUTHORITY_DENIED_BATCH_STATE: BatchState = 'held';

/**
 * 这个状态能不能被挂起（`held`）。
 *
 * 口径：**已归档的批次不能直接挂起**——挂起必须发生在一轮**正在跑的**
 * 运行里（那时状态是 `running`），否则「这批为什么停了」就说不清了。
 *
 * 钱已经动过但还没归档的批次（`submitted` / `receipted`）**可以**挂起：
 * 回执对不上批次、没取到回执、平台只受理了一部分——这三种正是要人工去
 * 平台侧核对的场景（见 `state.ts` 的 `HOLD_REASONS`）。
 */
export function canMoveToHeld(current: BatchState | null): boolean {
  return current !== 'archived';
}

/* ------------------------------------------------------------------ *
 * 落库契约
 * ------------------------------------------------------------------ */

/**
 * 一次批次状态落库要带的东西。
 *
 * 引擎只管「批次现在算什么」，**怎么落库**（写哪张表、记不记凭据来源）
 * 由存储层决定——所以这里只定契约，不定实现。存储层拿到的是「当前状态
 * 投影」，不是「执行事实」：执行事实归 `step_traces` / `audit`（只增不改），
 * 这里是可以随状态机推进而更新的。
 */
export interface BatchStateRecord {
  /** 批次号（主键）。 */
  batch_no: string;
  /** 批次当前状态（固定词表内）。 */
  status: BatchState;
  /** 挂起原因（固定词表内）；没挂起为 null。 */
  hold_reason: string | null;
  /** 挂起原因的中文说法（给人看）。 */
  hold_reason_zh: string | null;
  /** 院内台账回写状态；没回写过为 null（由存储层按词表默认值落）。 */
  writeback_status: string | null;
  /** 批次级双人确认状态；本批无待确认条目为 null。 */
  confirmation_status: string | null;
  /** 最近一次运行号（用来把批次和它的轨迹对上）。 */
  last_run_id: string | null;
  /** 互认目录版本（这批是按哪个版本核对的）。 */
  catalog_version: string | null;
  /** 批次文件路径（来源留痕）。 */
  source_file: string | null;
}

/**
 * 批次状态落库口。
 *
 * 引擎每推进一步就调一次；实现方负责把状态写进 `batches` 表，并把
 * **词表外的值拒掉**（数据库层 CHECK 约束是最后一道保险）。
 */
export interface BatchStateSink {
  recordBatchState(record: BatchStateRecord): void;
}
