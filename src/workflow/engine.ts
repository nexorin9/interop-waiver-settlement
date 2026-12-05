/**
 * 流程引擎②：事件触发（投递目录监听）+ 顺序执行器。
 *
 * 这一层只回答两个问题：
 *
 * 1. **什么时候跑**——区域平台把互认减免明细投进 `inbox/waiver/<批次号>/`，
 *    文件大小稳住（落地完成）即触发一次运行。触发只负责**认事件**，
 *    不负责把业务跑完；同一批次重复投递由幂等层拦截，**不在这里拦**，
 *    但这里必须保证「同批不并行跑两个」。
 * 2. **按什么顺序跑**——按《流程定义》里的步骤顺序推进，上一步没走完
 *    不进下一步。结算批次的步骤有先后依赖：先核目录版本（目录不对，
 *    后面的依据就是错的），再绑实体、复算、分类，最后才到人工确认与
 *    对外提交。
 *
 * 源产品对应实现：`<工作流 crate>/src/lib.rs:320` 的 `on_event`
 * （触发匹配与执行分离；`:379` 触发匹配；`:387` 触发前的授权复核；
 * `:432` 触发后 spawn 执行）+ `:56/110` 的 `max_concurrent` 信号量。
 * 保留的形状：
 *
 * - **触发与执行分离**：触发只产生一次「运行」，执行由运行自己推进；
 * - **一次事件一次运行**：同一批次在已有未完成运行时不再启动第二个，
 *   重复投递记为 `deduplicated` 事件留痕——「触发次数」与「执行次数」
 *   因此可区分（结算日重投一次 xlsx 是家常便饭，两次数混在一起就查不清）；
 * - **并发上限**：超出上限按固定错误码 `capacity_exceeded` 拒绝，不排队硬塞。
 *
 * 改写的地方：源侧的「频道消息事件」换成「投递目录里落稳的批次文件」；
 * 源侧执行在 tokio 里 spawn，本侧是单进程 Node，顺序执行器直接 await。
 *
 * 本条（流程引擎②）只落引擎层；条件求值在流程引擎③ 叠加（见
 * `condition.ts`）：顺序执行器现在会**先读** `step.if`，条件为假的那一步
 * 标 `skipped`——不是 `failed`，也不阻断后续步骤。
 *
 * 流程引擎④ 已叠加（见 `timeout.ts` 与 `partial-progress.ts`）：每一步
 * 按《流程定义》里的 `timeout_secs` 计时，到点记 `timeout` + 固定错误码
 * `step_timeout`（**不记 `failed`**）；某步失败或超时时，已完成步骤的
 * 轨迹与中间结果以 `PartialProgress` 保留下来，随时可查。
 *
 * 流程引擎⑥ 已叠加（见 `authority.ts`）：**运行前 fail-closed 授权闸门**。
 * 提交区域平台前重查经办人此刻在院内医保结算系统中的授权位——查不到、
 * 查询报错、令牌过期、缺外发权限位，一律拒绝：不落库、不发送、零外发调用，
 * 批次挂在 `held`。源侧对应 `check_owner_authority`（SEC-006）与两处调用点。
 *
 * 流程引擎⑦ 已叠加（见 `idempotency.ts`）：**幂等 claim**——提交前先落
 * `(批次号, 互认目录版本)` claim，命中既有 claim 即短路（已提交过就复用
 * 回执号、正在提交就不并发外发）。
 *
 * 流程引擎⑧ 已叠加（见 `receipt.ts`）：**回执核对 + 部分成功按条落库**。
 *
 * 流程引擎⑨ 已叠加（见 `state.ts`）：**批次状态机与「挂起待人工确认」**——
 * 批次状态由状态机推进（非法迁移直接拒绝并报固定错误码），「双人确认」
 * 的口径是**两个岗位各一人且是不同的人**，未确认不得进入 `submitted`
 * （提交步前置校验 + 状态机兜底两道），确认记录与状态迁移写审计表。
 *
 * 仍按任务分工留给后续任务、不在本文件猜实现的：运行态读模型（流程引擎⑩）。
 */
import { resolve as resolvePath } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readWaiverBatch } from '../adapters/xlsx-waiver.ts';
import type { HisChargeSource } from '../adapters/his-db.ts';
import type { AuditSink } from '../store/audit-store.ts';
import {
  AuthorityGate,
  BASE_AUTHORITY_BIT,
  ELEVATED_AUTHORITY_BITS,
  type AuthorityBit,
  type AuthorityDecision,
} from './authority.ts';
import {
  AUTHORITY_DENIED_BATCH_STATE,
  canMoveToHeld,
  type BatchState,
  type BatchStateSink,
} from './batch-state.ts';
import { buildConditionContext, evaluateStepCondition } from './condition.ts';
import {
  assertConfirmationRecord,
  assertHoldReason,
  assertSubmittable,
  assertTransition,
  decideBatchConfirmation,
  holdReasonForErrorCode,
  isHoldReason,
  normalizeConfirmationRecords,
  HOLD_REASON_LABELS,
  type BatchConfirmationStatus,
  type ConfirmationRecord,
  type ConfirmationRole,
  type HoldReason,
} from './state.ts';
import {
  DEFAULT_TIMEOUT_SECS,
  requiresElevatedAuthority,
  type ActionKind,
  type WorkflowDefinition,
  type StepDefinition,
} from './definition.ts';
import { WorkflowError, type ErrorCode } from './errors.ts';
import { InboxScanner, type InboxCandidate } from './inbox.ts';
import type { StepContext, StepHandlerRegistry } from './handlers.ts';
import {
  capturePartialProgress,
  type PartialProgress,
} from './partial-progress.ts';
import { resolveStepTimeoutMs, runWithTimeout } from './timeout.ts';
import {
  HIS_WRITEBACK_STATUSES,
  type HisWritebackStatus,
} from '../outbound/his-writeback.ts';

export type { InboxCandidate } from './inbox.ts';

/* ------------------------------------------------------------------ *
 * 固定词表
 * ------------------------------------------------------------------ */

/** 步骤状态词表（固定，不允许自由文本）。 */
export const STEP_STATUSES = ['done', 'skipped', 'failed', 'timeout'] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

/**
 * 运行状态词表。
 *
 * `completed` 的含义是「本轮运行走完了」，**不等于**「批次已提交」——
 * 批次状态机（pending / running / held / submitted / receipted / archived）
 * 是独立的一层，不在这里混用。
 */
export const RUN_STATUSES = ['running', 'completed', 'failed'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/**
 * 运行事件词表（审计轨迹的 `kind`）。
 *
 * 前八个是**执行事实**（程序跑到哪一步、状态怎么变的）；最后一个
 * `operator_action` 是**操作事实**（谁以什么岗位做了什么操作、用哪套凭据），
 * 由存储层的审计写入口（`src/store/audit-store.ts`）落库，具体动作在
 * `action` 列上（固定词表：提交 / 确认 / 回写）。
 *
 * 两侧词表的一致性由 `tests/store/audit.test.ts` 的对拍断言守住——两处各
 * 写一份，忘了同步，审计就会分不出「引擎事件」与「人的操作」。
 */
export const RUN_EVENT_KINDS = [
  'run_started',
  'step_started',
  'step_finished',
  'trigger_deduplicated',
  'run_finished',
  'batch_state_changed',
  'confirmation_recorded',
  'his_side_unavailable',
  'operator_action',
] as const;
export type RunEventKind = (typeof RUN_EVENT_KINDS)[number];

/* ------------------------------------------------------------------ *
 * 轨迹与事件
 * ------------------------------------------------------------------ */

/** 一步的执行轨迹（每步一行，只增不改）。 */
export interface StepTrace {
  /** 步序（1 起始，与《流程定义》里的顺序一致）。 */
  seq: number;
  run_id: string;
  batch_no: string;
  step_id: string;
  step_name: string | null;
  action_kind: ActionKind;
  status: StepStatus;
  /** 步骤声明的条件原文（无条件步骤为 null）。 */
  condition_raw: string | null;
  /** 条件求值结果（无条件步骤为 null；条件为假即 skipped）。 */
  condition_result: boolean | null;
  /** 条件求值的中文说明（成立 / 不成立各写清楚为什么）。 */
  condition_reason: string | null;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  error_code: ErrorCode | null;
  error_message: string | null;
  output: unknown;
}

/** 运行事件（审计轨迹，只增不改）。 */
export interface RunEvent {
  seq: number;
  run_id: string;
  batch_no: string;
  at: string;
  kind: RunEventKind;
  step_id: string | null;
  /** 步骤事件带动作类型（审计要能说清这一步用的是哪套凭据）。 */
  action_kind?: string | null;
  status: string | null;
  error_code: ErrorCode | null;
  message: string | null;
  /**
   * 结构化载荷（流程引擎⑨ 起）。
   *
   * 批次状态迁移与双人确认记录都靠它落库：只有一句中文说明的话，事后
   * 没法按「哪个条目、哪个岗位、谁签的」查——那正是审计要回答的问题。
   */
  payload?: unknown;
}

/** 一次运行的摘要（由只增不改的事件流派生，不单独改写）。 */
export interface RunSummary {
  run_id: string;
  batch_no: string;
  file_path: string;
  status: RunStatus;
  started_at: string;
  finished_at: string | null;
  step_count: number;
  failed_step_id: string | null;
  /** 超时的那一步 id（`timeout` 是独立结局，不记进 failed_step_id）。 */
  timeout_step_id: string | null;
  /** 运行停在哪一步（失败或超时）。 */
  error_step_id: string | null;
  error_code: ErrorCode | null;
  /** 走完的步骤数（`done`）。 */
  done_count: number;
  /** 被条件跳过的步骤数（`skipped`）——**不计入失败**。 */
  skipped_count: number;
  /** 被跳过的步骤 id（逐条可指认）。 */
  skipped_step_ids: string[];
}

/** 一次运行的开头记录（只追加）。 */
export interface RunStart {
  run_id: string;
  batch_no: string;
  file_path: string;
  started_at: string;
}

/**
 * 运行存储接口。
 *
 * 接口**只有追加方法**，没有 update / delete——轨迹与事件只增不改。
 * 本条给的是内存实现；存储任务接上后由 SQLite 实现接管，写入层仍然
 * 只暴露 append。
 */
export interface RunStore {
  appendRunStart(record: RunStart): void;
  appendStepTrace(trace: StepTrace): void;
  appendEvent(event: RunEvent): void;
  listRuns(): RunSummary[];
  listStepTraces(run_id: string): StepTrace[];
  listEvents(run_id: string): RunEvent[];
}

/** 内存实现（只增不改：没有 update / delete 方法可调）。 */
export class InMemoryRunStore implements RunStore {
  private readonly starts: RunStart[] = [];
  private readonly traces: StepTrace[] = [];
  private readonly events: RunEvent[] = [];

  appendRunStart(record: RunStart): void {
    this.starts.push(Object.freeze({ ...record }));
  }

  appendStepTrace(trace: StepTrace): void {
    this.traces.push(Object.freeze({ ...trace }));
  }

  appendEvent(event: RunEvent): void {
    this.events.push(Object.freeze({ ...event }));
  }

  listRuns(): RunSummary[] {
    return this.starts.map((start) => {
      const traces = this.traces.filter((trace) => trace.run_id === start.run_id);
      const events = this.events.filter((event) => event.run_id === start.run_id);
      const finished = [...events].reverse().find((event) => event.kind === 'run_finished');
      const failedTrace = traces.find((trace) => trace.status === 'failed');
      const timeoutTrace = traces.find((trace) => trace.status === 'timeout');
      const skipped = traces.filter((trace) => trace.status === 'skipped');
      return {
        run_id: start.run_id,
        batch_no: start.batch_no,
        file_path: start.file_path,
        status: (finished?.status as RunStatus | undefined) ?? 'running',
        started_at: start.started_at,
        finished_at: finished?.at ?? null,
        step_count: traces.length,
        failed_step_id: failedTrace?.step_id ?? null,
        timeout_step_id: timeoutTrace?.step_id ?? null,
        error_step_id: failedTrace?.step_id ?? timeoutTrace?.step_id ?? null,
        error_code: finished?.error_code ?? failedTrace?.error_code ?? timeoutTrace?.error_code ?? null,
        done_count: traces.filter((trace) => trace.status === 'done').length,
        skipped_count: skipped.length,
        skipped_step_ids: skipped.map((trace) => trace.step_id),
      };
    });
  }

  listStepTraces(run_id: string): StepTrace[] {
    return this.traces.filter((trace) => trace.run_id === run_id);
  }

  listEvents(run_id: string): RunEvent[] {
    return this.events.filter((event) => event.run_id === run_id);
  }
}

/* ------------------------------------------------------------------ *
 * 引擎
 * ------------------------------------------------------------------ */

export interface EngineOptions {
  definition: WorkflowDefinition;
  handlers: StepHandlerRegistry;
  store?: RunStore;
  /** 时间源（测试可注入固定时钟）。 */
  now?: () => Date;
  /** 运行号生成器（测试可注入）。 */
  idFactory?: (index: number) => string;
  /** 同时运行的批次数上限（源侧 `max_concurrent`，默认 100）。 */
  max_concurrent_runs?: number;
  /**
   * 步骤没声明 `timeout_secs` 时的兜底上限（秒）。
   * 源侧同名字段默认 300（`lib.rs:62`）。
   */
  default_timeout_secs?: number;
  /**
   * 时间压缩倍数（**仅供测试**）：把《流程定义》里的秒换算成毫秒时乘的系数。
   * 生产恒为 1；测试用小数把等待压到几十毫秒。
   */
  timeout_scale?: number;
  /**
   * 运行前授权闸门（流程引擎⑥）。
   *
   * 给了就启用**两道查**：
   *
   * 1. **运行前预检**——创建运行之前查一次经办人此刻的授权位，缺位就不启动
   *    这次运行（源侧 SEC-006 的位置：触发 → 查授权 → 才建运行）；
   * 2. **提交步前的硬闸**——真正要把钱提交出去之前**再查一次**
   *    （批次从入队到提交可能隔一整个结算日，跑的过程中授权位可能已被撤掉）。
   *
   * 没给（未接入院内授权查询通道）时：预检跳过，但**提交步那道硬闸照常
   * 拒绝**——钱往外走的那一步不认「没查」。
   */
  authority?: AuthorityGate | null;
  /** 经办人（授权位按人查；也进留痕）。 */
  operator?: string;
  /**
   * 院内 HIS 只读视图取数通道（取数适配层②）。
   *
   * 给了就启用院内侧取数：批次进来时先取一次 `v_waiver_charge`，
   * 取到的收费行进 `his_charge_lines`（`field_exists:his_charge_lines`
   * 条件随之成立，「减免复算」步真的跑起来）。
   *
   * **取不到不整批报废**：只把依赖院内侧的口径降级为「不可判定」，
   * 批次挂起等院内恢复后重取（挂起原因固定为 `source_unavailable`）。
   *
   * 没给 = 本轮不接院内侧（复算步按条件跳过，既有行为不变）。
   */
  his?: HisChargeSource | null;
  /**
   * 批次状态落库口（存储①）。
   *
   * 给了就把「批次当前状态」写进 `batches` 表——实时工作台的批次列表、
   * 运维通道的 `batches` 子命令都读这张表。没给（默认）批次状态只留在
   * 内存里，进程一退就没了。
   *
   * 落的是**当前状态投影**（可被下一次迁移覆盖），不是执行事实：执行事实在
   * `step_traces` / `audit` 里，只增不改。落库口由存储层实现，引擎不碰 SQL。
   */
  batch_sink?: BatchStateSink | null;
  /**
   * 审计写入口（存储②）。
   *
   * 给了就启用**操作事实**的留痕：双人确认这条记录除了落引擎事件，还写一
   * 行带「谁 · 哪个岗位 · 哪一条 · 同意还是驳回」的审计行，事后能按批次、
   * 按操作人、按时间窗筛出来。
   *
   * 没给（默认）= 只落引擎事件，既有行为不变。
   */
  audit?: AuditSink | null;
  /**
   * 运行观察口（可观测性①）。
   *
   * 每写一条引擎事件就回调一次。给的是**同一份事件对象**——观察者
   * 拿到的与落进 `step_traces` / `audit` 的是同一件事的同一份内容，
   * 不另造一套口径（两处各写一份，改了一处忘了另一处，日志与轨迹就
   * 对不上了）。
   *
   * 给它是给结构化日志用的：日志行由事件派生，不在引擎里另打一遍。
   * 没给（默认）= 不回调，既有行为不变。
   */
  observer?: RunObserver | null;
}

/**
 * 运行观察口：引擎每写一条事件就回调一次。
 *
 * 观察者**不抛错**也不改事件——它只读。抛错会打断运行（一条日志写失败
 * 不该让一整批结算停摆），因此观察者自己负责兜住异常。
 */
export type RunObserver = (event: RunEvent) => void;

/** 一次触发的结果。 */
export interface TriggerOutcome {
  batch_no: string;
  file_path: string;
  outcome: 'executed' | 'deduplicated' | 'not_ready' | 'rejected';
  run_id: string | null;
  run_status: RunStatus | null;
  error_code: ErrorCode | null;
  message: string;
}

export interface EngineStats {
  /** 触发次数（含被去重与未落稳的）。 */
  trigger_count: number;
  /** 实际启动的运行次数。 */
  execution_count: number;
  /** 因同批已有未完成运行而被去重的次数。 */
  deduplicated_count: number;
  /** 因并发上限被拒的次数。 */
  rejected_count: number;
  /** 当前仍在运行的批次数。 */
  active_batches: number;
  /** 走完的步骤数。 */
  done_count: number;
  /** 被条件跳过的步骤数——**不计入错误统计**。 */
  skipped_count: number;
  /** 失败的步骤数。 */
  failed_count: number;
  /** 超时的步骤数（`timeout` 是独立结局，不计入 failed_count）。 */
  timeout_count: number;
  /** 出错的步骤数（`failed` / `timeout`）；跳过的步骤不计入。 */
  error_count: number;
}

const DEFAULT_MAX_CONCURRENT_RUNS = 100;

/**
 * 候选文件的签名（大小 + 修改时间）。
 *
 * 返回 null 表示**这份文件没有可比对的签名**（手工构造的候选，例如运维的
 * `rerun` 命令）——那种情况一律当作「没跑过」，因为那一刻是**人**点名
 * 要重跑，不该被「文件没变就跳过」挡住。
 */
function fileSignature(candidate: InboxCandidate): string | null {
  if (typeof candidate.mtime_ms !== 'number' || !Number.isFinite(candidate.mtime_ms)) {
    return null;
  }
  return `${candidate.size_bytes}:${candidate.mtime_ms}`;
}

/** 没说经办人时的占位（留痕必须知道是谁跑的，不知道也要写明「不知道」）。 */
export const DEFAULT_OPERATOR = '未署名经办人';

/**
 * 进程级运行号前缀。
 *
 * 运行号必须在**跨进程**唯一：同一批次结算日可能被投第二次（第二次由另一个
 * CLI 进程跑），两个进程都从 `run-0001` 开始编号的话，第二次的步骤轨迹会
 * 撞上第一次的 `(run_id, step_id)`——数据库层的唯一索引会把它拒掉，
 * 「同一批重投」就变成了「跑不动」。
 *
 * 前缀 = 进程号 + 进程启动时生成的随机短码，进程内自增序号跟在后面。
 * 同一进程内仍然稳定可预期（`run-<前缀>-0001`、`run-<前缀>-0002`…）。
 */
const RUN_ID_PREFIX = `run-${process.pid}-${randomBytes(3).toString('hex')}`;

/**
 * 批次级双人确认状态 → 落库用的四态词表（存储①）。
 *
 * - `not_required`：本批没有需要人工处置的条目（无差异、无不可判定）；
 * - `pending`：有差异 / 不可判定条目，双人确认还没成立；
 * - `confirmed`：双人确认成立；
 * - `rejected`：有一方明确驳回。
 *
 * 与批次状态**分列**：批次是 `submitted` 不等于双人确认走过——确认成立是
 * 提交的前置条件，不是提交的结果。
 */
function confirmationStatusLabel(status: BatchConfirmationStatus): string {
  if (status.pending_count === 0) return 'not_required';
  if (status.denial_reason === 'not_approved') return 'rejected';
  if (status.confirmed) return 'confirmed';
  return 'pending';
}

/**
 * 这一步的产出是不是说明「这批在之前已经结算过」。
 *
 * 两种形态都算：持久 claim 命中（`claim_outcome = duplicate_submitted`）
 * 与外发端口自带 claim 的兜底路径（`claim_taken = false` 且带幂等键）。
 * 「本轮没再发一次」不等于「这批没提交」——结算日重投同一批是常事。
 */
function alreadySettled(output: unknown): boolean {
  if (output === null || typeof output !== 'object' || Array.isArray(output)) return false;
  const record = output as {
    claim_outcome?: unknown;
    claim_taken?: unknown;
    idempotency_key?: unknown;
  };
  if (record.claim_outcome === 'duplicate_submitted') return true;
  return (
    record.claim_taken === false &&
    typeof record.idempotency_key === 'string' &&
    record.idempotency_key !== ''
  );
}

/**
 * 从步骤产出里读院内回写状态（出站写②）。
 *
 * 词表外的值一律当 null（不认）——回写状态进的是批次读模型，脏值会一路
 * 显示到实时页上。
 */
function readWritebackStatus(output: unknown): HisWritebackStatus | null {
  if (output === null || typeof output !== 'object' || Array.isArray(output)) return null;
  const status = (output as { writeback_status?: unknown }).writeback_status;
  if (typeof status !== 'string') return null;
  return (HIS_WRITEBACK_STATUSES as readonly string[]).includes(status)
    ? (status as HisWritebackStatus)
    : null;
}

/**
 * 确认记录的去重键（条目 + 岗位 + 确认人 + 时间 + 结论）。
 *
 * 同一批确认在运行上下文里可能被反复塞进来；去重保证「同一条确认只落
 * 一次审计」，也保证补签（另一个人、另一段时间）会被当成**新记录**追加，
 * 而不是覆盖旧的。
 */
function confirmationKey(record: ConfirmationRecord): string {
  return [
    record.case_id ?? '*',
    record.role,
    record.approver,
    record.at,
    record.approved ? '1' : '0',
    // 撤回记录与驳回记录分开算：同一时刻同一人的一次驳回与一次撤回
    // 是两件事，不能被去重键合并成一条。
    record.withdraws === true ? 'w' : 'a',
  ].join('|');
}

/**
 * 提交类步骤（外发动作）要求的授权位。
 *
 * 判定口径与源侧 `requires_elevated_authority` 同一条：动作本身就是外发，
 * 就必须持有外发权限位——不看定义里有没有别的步骤。
 */
export function stepRequiresElevatedAuthority(step: StepDefinition): boolean {
  return (
    step.action.kind === 'submit_settlement' ||
    step.action.params['require_elevated_authority'] === true
  );
}

/**
 * 把授权判定结论并进步骤产出。
 *
 * 产出是对象就并一个 `authority` 键；不是对象就包一层——**不覆盖**处理器
 * 自己的产出，闸门的证据与动作的结果都要留在轨迹里。
 */
function withAuthorityDecision(output: unknown, decision: AuthorityDecision): unknown {
  if (output !== null && typeof output === 'object' && !Array.isArray(output)) {
    return { ...(output as Record<string, unknown>), authority: decision };
  }
  return { result: output ?? null, authority: decision };
}

export class WorkflowEngine {
  readonly definition: WorkflowDefinition;

  private readonly handlers: StepHandlerRegistry;
  private readonly store: RunStore;
  private readonly now: () => Date;
  private readonly idFactory: (index: number) => string;
  private readonly maxConcurrentRuns: number;
  private readonly defaultTimeoutSecs: number;
  private readonly timeoutScale: number;
  /** 授权闸门（流程引擎⑥）。没接查询通道时提交步一律拒绝。 */
  private readonly authority: AuthorityGate;
  /** 是否真的接了院内授权查询通道（决定运行前预检启不启）。 */
  private readonly authorityConfigured: boolean;
  /** 经办人（授权位按人查）。 */
  private readonly operator: string;
  /** 院内 HIS 只读视图取数通道（取数适配层②）；没接 = 本轮不取院内侧。 */
  private readonly his: HisChargeSource | null;
  /** 批次状态落库口（存储①）；没接 = 批次状态只留在内存里。 */
  private readonly batchSink: BatchStateSink | null;
  /** 审计写入口（存储②）；没接 = 只落引擎事件。 */
  private readonly auditSink: AuditSink | null;
  /** 运行观察口（可观测性①）；没接 = 不回调。 */
  private readonly observer: RunObserver | null;

  /** 批次号 → 正在运行的 run_id（同批不并行）。 */
  private readonly activeRuns = new Map<string, string>();
  private readonly scanners = new Map<string, InboxScanner>();
  /** run_id → 失败/超时时的部分结果（PartialProgress，可查）。 */
  private readonly partialProgress = new Map<string, PartialProgress>();
  /** 批次号 → 批次状态投影（流程引擎⑨ 落库前的读模型）。 */
  private readonly batchStates = new Map<string, BatchState>();
  /** 批次号 → 挂起原因（固定词表；没有原因的挂起一律拒绝）。 */
  private readonly batchHoldReasons = new Map<string, HoldReason>();
  /** 批次号 → 本批用到的互认目录版本（落库时回指「这批按哪个版本核对的」）。 */
  private readonly batchCatalogVersions = new Map<string, string>();
  /** 批次号 → 批次文件路径（落库时留来源）。 */
  private readonly batchSourceFiles = new Map<string, string>();
  /**
   * 批次号 → 院内回写状态（出站写②）。
   *
   * 与批次状态**分开**记：批次状态回答「这笔结算算不算数」，回写状态回答
   * 「院内台账写上没」。两者分开，是因为回写失败**不回滚**主提交——批次仍
   * 停在 `submitted`（钱在区域平台那边已经动了），只是台账还欠一条。
   */
  private readonly batchWritebackStatuses = new Map<string, HisWritebackStatus>();
  /** 批次号 → 双人确认记录（只增不改；append-only 审计事实）。 */
  private readonly confirmationLedger = new Map<string, ConfirmationRecord[]>();

  /**
   * 已经跑过的批次文件签名（批次号 → `大小:修改时间`）。
   *
   * 投递目录监听靠它判断「这份文件是不是已经跑过」——**文件变了才重跑**
   * （见 `pollInbox`）。留着是为了不让常驻进程把同一批反复重算。
   */
  private readonly processedFiles = new Map<string, string>();
  /** 批次号 → 需人工处置的条目（有差异 + 不可判定），来自差异分类步。 */
  private readonly pendingCaseIds = new Map<string, string[]>();
  /**
   * 批次号 → 四态分布与批内条目数（可观测性①）。
   *
   * 差异分类步跑完后才有；没跑到就**没有这一条**（不按 0 补齐——「这批
   * 没归拢出分布」与「这批全判一致」是两回事）。
   */
  private readonly batchVerdictTallies = new Map<
    string,
    { record_count: number; tally: Record<string, number> }
  >();
  /** 批次号 → 最近一次运行号（批次级审计事件挂在这个运行下）。 */
  private readonly batchRunIds = new Map<string, string>();

  private runningCount = 0;
  private seq = 0;
  private runIndex = 0;
  private triggerCount = 0;
  private executionCount = 0;
  private deduplicatedCount = 0;
  private rejectedCount = 0;
  private doneCount = 0;
  private skippedCount = 0;
  private failedCount = 0;
  private timeoutCount = 0;
  private errorCount = 0;

  constructor(options: EngineOptions) {
    this.definition = options.definition;
    this.handlers = options.handlers;
    this.store = options.store ?? new InMemoryRunStore();
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? ((index) => `${RUN_ID_PREFIX}-${String(index).padStart(4, '0')}`);
    this.maxConcurrentRuns = options.max_concurrent_runs ?? DEFAULT_MAX_CONCURRENT_RUNS;
    this.defaultTimeoutSecs = options.default_timeout_secs ?? DEFAULT_TIMEOUT_SECS;
    this.timeoutScale = options.timeout_scale ?? 1;
    this.authority = options.authority ?? new AuthorityGate({ now: this.now });
    this.authorityConfigured = options.authority !== undefined && options.authority !== null;
    this.operator = options.operator ?? DEFAULT_OPERATOR;
    this.his = options.his ?? null;
    this.batchSink = options.batch_sink ?? null;
    this.auditSink = options.audit ?? null;
    this.observer = options.observer ?? null;
  }

  /* ---------------------------------------------------------------- *
   * 触发匹配
   * ---------------------------------------------------------------- */

  /**
   * 从《流程定义》里取出触发规则。
   *
   * 只有 `inbox_file` 触发才谈得上投递目录监听；定时与手工触发返回 null。
   */
  matchTrigger(root: string): { inbox_dir: string; pattern: string } | null {
    const trigger = this.definition.trigger;
    if (trigger.on !== 'inbox_file') return null;
    const inbox = trigger.inbox ?? 'inbox/waiver';
    const pattern = trigger.match ?? '*.xlsx';
    return { inbox_dir: resolvePath(root, inbox), pattern };
  }

  /**
   * 扫一遍投递目录，把落稳的批次逐个触发。
   *
   * 落稳的判定在扫描器里（连续两次大小未变）；本方法只负责把
   * 「落稳的候选」送去触发。
   *
   * ## 同一份文件不重复触发（实时工作台⑤ 收紧）
   *
   * 只有**文件变了**才重跑：
   *
   * - 第一次投递 → 跑一次；
   * - 文件重新落地（大小或修改时间变了）→ 再跑一次（这就是「再投一次」）；
   * - 文件没变 → **不跑**。
   *
   * 为什么必须有这条：常驻进程每隔几百毫秒扫一次投递目录，若每扫都重跑，
   * 一批会在结算日被反复重算（留痕表与审计表跟着膨胀），而且更要命的是——
   * **双人确认一旦签齐，下一次扫描就会把提交步跑掉，钱在没人按「提交」的
   * 情况下就出去了**。提交是人按按钮才发生的动作（见实时工作台⑤）。
   *
   * 已经在跑的那一批不受这条限制：它走原有的「同批不并行」去重路径，
   * 留痕照旧（`trigger_deduplicated`）。
   */
  async pollInbox(root: string): Promise<TriggerOutcome[]> {
    const match = this.matchTrigger(root);
    if (!match) return [];

    let scanner = this.scanners.get(match.inbox_dir);
    if (!scanner) {
      scanner = new InboxScanner(match.inbox_dir, match.pattern);
      this.scanners.set(match.inbox_dir, scanner);
    }

    const outcomes: TriggerOutcome[] = [];
    for (const candidate of scanner.scan()) {
      if (!candidate.stable) {
        outcomes.push({
          batch_no: candidate.batch_no,
          file_path: candidate.file_path,
          outcome: 'not_ready',
          run_id: null,
          run_status: null,
          error_code: null,
          message: '文件仍在落地中（大小未稳定），本轮不触发',
        });
        continue;
      }
      // 同一份文件已经跑过、且当前没有运行在进行 → 不再自动重跑。
      if (this.alreadyProcessed(candidate) && !this.activeRuns.has(candidate.batch_no)) {
        continue;
      }
      outcomes.push(await this.trigger(candidate));
    }
    return outcomes;
  }

  /**
   * 这一份文件是不是已经跑过（大小与修改时间都没变）。
   *
   * 记的是**文件签名**而不是「这个批次跑过」——同一个批次号重新投一份
   * 更正过的文件，改动时间会变，签名就不同，于是会再跑一次。
   */
  private alreadyProcessed(candidate: InboxCandidate): boolean {
    const signature = fileSignature(candidate);
    if (signature === null) return false;
    return this.processedFiles.get(candidate.batch_no) === signature;
  }

  /**
   * 触发一次运行。
   *
   * 同批已有未完成运行 → 记 `trigger_deduplicated` 事件留痕，**不启动第二个**；
   * 并发上限已满 → 按固定错误码 `capacity_exceeded` 拒绝。
   */
  async trigger(candidate: InboxCandidate): Promise<TriggerOutcome> {
    this.triggerCount += 1;
    const active = this.activeRuns.get(candidate.batch_no);
    if (active) {
      this.deduplicatedCount += 1;
      const message = `批次 ${candidate.batch_no} 已有未完成的运行 ${active}，本次投递不再启动第二个运行`;
      this.emit({
        seq: this.nextSeq(),
        run_id: active,
        batch_no: candidate.batch_no,
        at: this.timestamp(),
        kind: 'trigger_deduplicated',
        step_id: null,
        status: null,
        error_code: null,
        message,
      });
      return {
        batch_no: candidate.batch_no,
        file_path: candidate.file_path,
        outcome: 'deduplicated',
        run_id: active,
        run_status: null,
        error_code: null,
        message,
      };
    }

    if (this.runningCount >= this.maxConcurrentRuns) {
      this.rejectedCount += 1;
      const message = `并发上限 ${this.maxConcurrentRuns} 已满，本批不启动`;
      return {
        batch_no: candidate.batch_no,
        file_path: candidate.file_path,
        outcome: 'rejected',
        run_id: null,
        run_status: null,
        error_code: 'capacity_exceeded',
        message,
      };
    }

    // 运行前 fail-closed 授权闸门（源侧 SEC-006：触发 → 查授权 → 才建运行）。
    // 没接院内授权查询通道时，这道**预检**跳过（提交步那道硬闸照常拒绝）；
    // 拒绝时**什么都不落库**——没有运行、没有轨迹、没有任何外发调用，
    // 批次挂在 held，等有授权的人来接手。
    if (this.authorityConfigured) {
      const decision = await this.authority.check({
        operator: this.operator,
        required_bits: this.requiredRunAuthorityBits(),
      });
      if (!decision.allowed) {
        this.rejectedCount += 1;
        const held = this.holdBatch(candidate.batch_no, 'authority_denied');
        const message =
          `授权闸门拒绝本批：${decision.message_zh}` +
          '（未产生运行记录、未产生任何外发调用，' +
          (held
            ? '批次挂在 held 等有授权的人处理'
            : '批次此前已结算归档，不做状态改动（钱已经动过，不能退回待处理）') +
          '）';
        return {
          batch_no: candidate.batch_no,
          file_path: candidate.file_path,
          outcome: 'rejected',
          run_id: null,
          run_status: null,
          error_code: decision.error_code,
          message,
        };
      }
    }

    const runId = this.nextRunId();
    this.activeRuns.set(candidate.batch_no, runId);
    this.runningCount += 1;
    this.executionCount += 1;
    // 记下这份文件的签名：投递目录监听靠它判断「是不是已经跑过」
    // （文件没变就不重跑，见 `pollInbox`）。
    const signature = fileSignature(candidate);
    if (signature !== null) this.processedFiles.set(candidate.batch_no, signature);
    try {
      const summary = await this.executeRun(runId, candidate);
      return {
        batch_no: candidate.batch_no,
        file_path: candidate.file_path,
        outcome: 'executed',
        run_id: runId,
        run_status: summary.status,
        error_code: summary.error_code,
        message:
          summary.status === 'completed'
            ? `批次 ${candidate.batch_no} 本轮跑完，共 ${summary.step_count} 步`
            : `批次 ${candidate.batch_no} 本轮失败于步骤 ${summary.error_step_id ?? '（取数阶段）'}`,
      };
    } finally {
      this.runningCount -= 1;
      this.activeRuns.delete(candidate.batch_no);
    }
  }

  /* ---------------------------------------------------------------- *
   * 顺序执行器
   * ---------------------------------------------------------------- */

  /**
   * 按《流程定义》的顺序推进八步。
   *
   * - 每步**开始与结束各写一条事件**，另写一行步骤轨迹；
   * - 上一步没走完不进下一步（顺序 await，不并发）；
   * - 某步失败即停：失败的步记 `failed` + 固定错误码，后续步不执行，
   *   **已完成的步的轨迹一条不丢**（保留已算出的结论）；
   * - **条件为假的步记 `skipped`**：不调用处理器、不计入失败数、
   *   不阻断后续步骤（源侧 `Step.if_expr` 的注释原话：跳过的步不算失败）。
   */
  private async executeRun(runId: string, candidate: InboxCandidate): Promise<RunSummary> {
    const startedAt = this.timestamp();
    this.batchRunIds.set(candidate.batch_no, runId);
    // 批次文件路径留痕（存储①）：落库时回指「这批是从哪个文件来的」。
    this.batchSourceFiles.set(candidate.batch_no, candidate.file_path);
    this.store.appendRunStart({
      run_id: runId,
      batch_no: candidate.batch_no,
      file_path: candidate.file_path,
      started_at: startedAt,
    });

    let ctx: StepContext;
    try {
      const batch = readWaiverBatch(candidate.file_path);
      if (batch.batch_held) {
        throw new WorkflowError(
          'source_unreachable',
          `批次文件口径不成立：${batch.batch_held.reason}`,
          { batch_no: candidate.batch_no },
        );
      }
      ctx = {
        run_id: runId,
        batch_no: candidate.batch_no,
        file_path: candidate.file_path,
        batch_no_in_file: batch.batch_no,
        encoding: batch.encoding,
        records: batch.records,
        state: {},
      };
    } catch (err) {
      const code: ErrorCode = err instanceof WorkflowError ? err.code : 'source_unreachable';
      const message = err instanceof Error ? err.message : String(err);
      // 取数阶段就失败：一步都没跑，PartialProgress 仍然留一份（空轨迹），
      // 让「这批为什么没结果」在读模型里查得到，而不是只有一个错误码。
      this.partialProgress.set(
        runId,
        capturePartialProgress({
          run_id: runId,
          batch_no: candidate.batch_no,
          step_index: -1,
          step_id: null,
          trace: this.store.listStepTraces(runId),
          state: {},
          error_code: code,
          error_message: message,
        }),
      );
      this.emit({
        seq: this.nextSeq(),
        run_id: runId,
        batch_no: candidate.batch_no,
        at: this.timestamp(),
        kind: 'run_finished',
        step_id: null,
        status: 'failed',
        error_code: code,
        message,
      });
      // 取数就失败：批次跑不下去，挂起（原因写在固定词表里）。
      this.holdBatch(candidate.batch_no, 'step_failed');
      return this.summaryOf(runId);
    }

    const mismatch =
      ctx.batch_no_in_file !== null && ctx.batch_no_in_file !== ctx.batch_no
        ? `投递目录名 ${ctx.batch_no} 与文件内批次号 ${ctx.batch_no_in_file} 不一致，以投递目录名为准并留痕`
        : null;
    this.emit({
      seq: this.nextSeq(),
      run_id: runId,
      batch_no: candidate.batch_no,
      at: startedAt,
      kind: 'run_started',
      step_id: null,
      status: 'running',
      error_code: null,
      message: mismatch,
    });
    // 批次进入「核对中」——状态由状态机推进（流程引擎⑨），不在这里直接赋值。
    // 放在 run_started 之后：先有「这次运行开始了」，再有「批次状态变成核对中」。
    this.transitionBatch(candidate.batch_no, 'running');

    // 院内侧取数（取数适配层②）：与平台侧的文件投递**并列**的第二条取数路。
    // 取数失败的处置是**降级**，不是整批报废——见 `loadHisSide` 的说明。
    await this.loadHisSide(ctx);

    let failedCode: ErrorCode | null = null;
    let failedStepIndex = -1;
    let failedStepId: string | null = null;
    let failedMessage: string | null = null;
    /** 已完成步骤的中间结果快照（PartialProgress 用）。 */
    let completedState: Record<string, unknown> = {};
    for (const [index, step] of this.definition.steps.entries()) {
      const stepStartedAt = this.timestamp();
      this.emit({
        seq: this.nextSeq(),
        run_id: runId,
        batch_no: candidate.batch_no,
        at: stepStartedAt,
        kind: 'step_started',
        step_id: step.id,
        status: null,
        error_code: null,
        message: null,
      });

      const handler = this.handlers.get(step.action.kind);
      let status: StepStatus | null = null;
      let output: unknown = null;
      let errorCode: ErrorCode | null = null;
      let errorMessage: string | null = null;
      let conditionResult: boolean | null = null;
      let conditionReason: string | null = null;
      /** 本步的授权判定结论（只有外发步骤会查）。 */
      let authorityDecision: AuthorityDecision | null = null;

      // ① 条件求值：条件为假 → 这一步跳过（不是失败），处理器不调用。
      if (step.if) {
        try {
          const evaluation = evaluateStepCondition(step.if, buildConditionContext(ctx));
          conditionResult = evaluation.result;
          conditionReason = evaluation.reason_zh;
          if (!evaluation.result) {
            status = 'skipped';
            errorMessage = evaluation.reason_zh;
            output = {
              skipped_by_condition: true,
              condition_raw: evaluation.raw,
              condition_result: false,
              condition_terms: evaluation.terms,
            };
          }
        } catch (err) {
          // 求值失败**不是**「条件为假」：那会把「条件写错了」藏起来。
          status = 'failed';
          errorCode = 'condition_evaluation_failed';
          errorMessage = err instanceof Error ? err.message : String(err);
        }
      }

      // ② 条件成立（或本步无条件）→ 走处理器，并受该步超时上限约束。
      if (status === null) {
        // ②a 「未确认不得进入 submitted」的**前置校验**（流程引擎⑨）。
        //     提交步之前再查一次双人确认：条件（`confirm_ok`）与处理器闸门
        //     都可能被改写或旁路，状态机这一层是最后一道——没确认就不许
        //     把批次推进到 `submitted`，也不许发出一次外发调用。
        if (step.action.kind === 'submit_settlement') {
          const confirmation = this.batchConfirmationStatus(ctx.batch_no);
          if (!confirmation.can_submit) {
            status = 'failed';
            errorCode = 'confirmation_incomplete';
            errorMessage =
              `未确认不得提交结算：还有 ${confirmation.unconfirmed_count} 条未完成双人确认` +
              `${confirmation.missing_roles.length > 0 ? `，缺 ${confirmation.missing_roles.join('、')}` : ''}`;
            output = {
              can_submit: false,
              unconfirmed_count: confirmation.unconfirmed_count,
              unconfirmed_case_ids: confirmation.unconfirmed_case_ids,
              missing_roles: confirmation.missing_roles,
              outbound_calls: 0,
              idempotency_key: null,
              claim_taken: false,
            };
            this.holdBatch(ctx.batch_no, 'awaiting_confirmation');
          }
        }
        if (status === null && !handler) {
          status = 'failed';
          errorCode = 'action_not_implemented';
          errorMessage = `动作「${step.action.kind}」本轮没有接入处理器`;
        } else if (status === null) {
          const timeoutMs = resolveStepTimeoutMs(step, {
            default_timeout_secs: this.defaultTimeoutSecs,
            scale: this.timeoutScale,
          });

          // ③ 外发步骤前的**硬闸**（流程引擎⑥）：重查经办人此刻的授权位。
          //    批次从入队到提交可能隔一整个结算日，跑的过程中授权位可能已经被
          //    撤掉——所以钱往外走之前再查一次，不拿入队时的那份授权当通行证。
          //    拒绝时**处理器不执行**：既不落幂等 claim，也不产生外发调用。
          if (stepRequiresElevatedAuthority(step)) {
            const gateOutcome = await runWithTimeout(
              () =>
                this.authority.check({
                  operator: this.operator,
                  required_bits: ELEVATED_AUTHORITY_BITS,
                }),
              { timeout_ms: timeoutMs },
            );
            if (gateOutcome.kind === 'timeout') {
              status = 'timeout';
              errorCode = 'step_timeout';
              errorMessage =
                `步骤「${step.id}」的授权复核超过超时上限 ${step.timeout_secs} 秒仍未返回，` +
                '本步按超时结束（不是失败），本批未产生任何外发调用';
              output = {
                timed_out: true,
                step_id: step.id,
                phase: 'authority_check',
                timeout_secs: step.timeout_secs,
                timeout_ms: timeoutMs,
                elapsed_ms: gateOutcome.elapsed_ms,
                outbound_calls: 0,
              };
            } else {
              authorityDecision = gateOutcome.value;
              if (!gateOutcome.value.allowed) {
                status = 'failed';
                errorCode = gateOutcome.value.error_code ?? 'owner_unauthorized';
                errorMessage = gateOutcome.value.message_zh;
                // 批次挂在 held：还没提交，钱没动，等有授权的人来处理。
                this.holdBatch(candidate.batch_no, 'authority_denied');
                output = {
                  authority_denied: true,
                  denial_reason: gateOutcome.value.denial_reason,
                  missing_bits: gateOutcome.value.missing_bits,
                  required_bits: gateOutcome.value.required_bits,
                  outbound_calls: 0,
                  idempotency_key: null,
                  claim_taken: false,
                };
              }
            }
          }

          // ④ 闸门放行 → 才轮到处理器执行。
          if (status === null) {
            try {
              const outcome = await runWithTimeout(() => handler(ctx, step), { timeout_ms: timeoutMs });
              if (outcome.kind === 'timeout') {
                // 超时是**独立结局**：不记 failed，带固定错误码 step_timeout。
                // 迟到的动作结果一律丢弃——已经判定的结局不因慢一步的回调而改写。
                status = 'timeout';
                errorCode = 'step_timeout';
                errorMessage =
                  `步骤「${step.id}」超过超时上限 ${step.timeout_secs} 秒仍未结束，` +
                  `本步按超时结束（不是失败），前面已完成的步骤结果保留`;
                output = {
                  timed_out: true,
                  step_id: step.id,
                  timeout_secs: step.timeout_secs,
                  timeout_ms: timeoutMs,
                  elapsed_ms: outcome.elapsed_ms,
                };
              } else {
                status = outcome.value.status;
                output = outcome.value.output ?? null;
                if (status === 'skipped') errorMessage = outcome.value.reason ?? null;
              }
            } catch (err) {
              status = 'failed';
              if (err instanceof WorkflowError) {
                errorCode = err.code;
                errorMessage = err.message;
              } else {
                errorCode = 'step_failed';
                errorMessage = err instanceof Error ? err.message : String(err);
              }
            }
          }
        }
      }

      const finishedAt = this.timestamp();
      // 授权判定的结论一并写进步骤轨迹：事后要能回指「这一步是谁、凭什么
      // 放的行（或为什么没放行）」，而不是只剩一句「失败了」。
      if (authorityDecision) {
        output = withAuthorityDecision(output, authorityDecision);
      }
      // 步骤可以在 state 里写 `batch_hold_reason` 请求把批次挂起——这是
      // **批次级**结论，不影响步骤自身的状态：比如回执对不上（钱动了但
      // 这批还没了结）、平台部分受理（有的条受理了、有的被驳回）。挂起后
      // 批次停在 `held`，等人来处理；引擎不替它决定「算不算完成」。
      const holdReason = ctx.state['batch_hold_reason'];
      if (typeof holdReason === 'string' && holdReason !== '') {
        // 挂起原因有**两个**字段：`batch_hold_reason` 是给人看的中文说明，
        // `batch_hold_reason_code` 是固定词表里的那一条（医保办看到的是
        // 一句能照着做的处置）。只有中文没有码的话，原因就退化成自由文本，
        // 事后没人能统计「这批为什么挂的」。
        const holdReasonCode = ctx.state['batch_hold_reason_code'];
        this.holdBatch(
          candidate.batch_no,
          typeof holdReasonCode === 'string' && isHoldReason(holdReasonCode)
            ? holdReasonCode
            : holdReasonForErrorCode(errorCode),
        );
        output =
          output !== null && typeof output === 'object' && !Array.isArray(output)
            ? { ...(output as Record<string, unknown>), batch_hold_reason: holdReason }
            : { result: output ?? null, batch_hold_reason: holdReason };
      }
      this.store.appendStepTrace({
        seq: index + 1,
        run_id: runId,
        batch_no: candidate.batch_no,
        step_id: step.id,
        step_name: step.name ?? null,
        action_kind: step.action.kind,
        status,
        condition_raw: step.if?.raw ?? null,
        condition_result: conditionResult,
        condition_reason: conditionReason,
        started_at: stepStartedAt,
        finished_at: finishedAt,
        duration_ms: Math.max(0, Date.now() - new Date(stepStartedAt).getTime()),
        error_code: errorCode,
        error_message: errorMessage,
        output,
      });
      this.emit({
        seq: this.nextSeq(),
        run_id: runId,
        batch_no: candidate.batch_no,
        at: finishedAt,
        kind: 'step_finished',
        step_id: step.id,
        action_kind: step.action.kind,
        status,
        error_code: errorCode,
        message: errorMessage,
      });

      // 步骤状态计数：跳过的步**不计入错误统计**；超时的步单独计数，
      // 不算进 failed_count（超时 ≠ 失败）。
      if (status === 'done') {
        this.doneCount += 1;
        completedState = { ...ctx.state };
      } else if (status === 'skipped') {
        this.skippedCount += 1;
        completedState = { ...ctx.state };
      } else if (status === 'timeout') {
        this.timeoutCount += 1;
        this.errorCount += 1;
      } else {
        this.failedCount += 1;
        this.errorCount += 1;
      }

      // 批次状态机（流程引擎⑨）：确认账本与批次属性在这里归拢，
      // 批次状态由状态机推进——处理器自己不碰批次状态。
      this.publishConfirmationAttrs(ctx);
      // 互认目录版本（存储①）：落库时回指「这批按哪个目录版本核对的」。
      // 目录核对步跑完后才有版本，取不到就不写（空着比写错好）。
      const snapshots = ctx.state['catalog_snapshots'];
      if (snapshots !== null && typeof snapshots === 'object' && !Array.isArray(snapshots)) {
        const versions = Object.keys(snapshots as Record<string, unknown>);
        if (versions.length > 0) this.batchCatalogVersions.set(ctx.batch_no, versions.join(','));
      }
      this.applyBatchStateForStep(ctx, step, status, errorCode, output);

      if (status === 'failed' || status === 'timeout') {
        failedCode = errorCode;
        failedStepIndex = index;
        failedStepId = step.id;
        failedMessage = errorMessage;
        break;
      }
    }

    // PartialProgress：失败/超时也要把前面算出来的东西留住。
    // 没有它，一次网络抖动就会让前面几分钟算好的目录核对与实体绑定全部作废。
    if (failedCode !== null) {
      this.partialProgress.set(
        runId,
        capturePartialProgress({
          run_id: runId,
          batch_no: candidate.batch_no,
          step_index: failedStepIndex,
          step_id: failedStepId,
          trace: this.store.listStepTraces(runId),
          state: completedState,
          error_code: failedCode,
          error_message: failedMessage,
        }),
      );
    }

    this.emit({
      seq: this.nextSeq(),
      run_id: runId,
      batch_no: candidate.batch_no,
      at: this.timestamp(),
      kind: 'run_finished',
      step_id: null,
      status: failedCode ? 'failed' : 'completed',
      error_code: failedCode,
      message: failedCode
        ? failedStepId === null
          ? `运行失败，错误码 ${failedCode}`
          : `运行停在步骤 ${failedStepId}，错误码 ${failedCode}`
        : '本轮运行走完',
    });

    return this.summaryOf(runId);
  }

  /* ---------------------------------------------------------------- *
   * 院内侧取数（取数适配层②）
   * ---------------------------------------------------------------- */

  /**
   * 取院内 HIS 收费行，并把结果放进批次上下文。
   *
   * **取不到不是整批报废**：院里 HIS 视图连不上、账号没权限、列改名了，
   * 这三种都不该让一整个结算日白跑——平台侧能判的照判（互认目录符合性、
   * 必填非空），只有依赖院内侧的口径降级为「不可判定」，批次挂起等
   * 院内恢复后重取。
   *
   * 降级的落地方式是**不写** `his_charge_lines` 这个键：流程定义里
   * `waiver_recompute` 步的条件正是 `field_exists:his_charge_lines`，
   * 键不在 → 该步按条件跳过（跳过 ≠ 失败），轨迹里写明为什么跳过；
   * 键在 → 该步真的跑第二十八条应收口径复算。
   */
  private async loadHisSide(ctx: StepContext): Promise<void> {
    if (!this.his) return; // 本轮未接院内侧：既有行为不变（复算步按条件跳过）

    const result = await this.his.fetch({
      batch_no: ctx.batch_no,
      records: ctx.records.map((record) => ({
        patient_ref: record.patient_ref,
        project_code: record.project_code,
      })),
    });

    if (result.ok) {
      ctx.state['his_charge_lines'] = result.groups;
      ctx.state['his_side_available'] = true;
      ctx.state['his_charset'] = result.charset;
      ctx.state['his_fetch_notes'] = result.notes;
      return;
    }

    // 取不到：只标「院内侧未取到」，批次挂起（原因固定为 source_unavailable），
    // **不**把整批判失败——平台侧的口径照跑。
    ctx.state['his_side_available'] = false;
    ctx.state['his_failure'] = {
      error_code: result.error_code,
      reason_zh: result.reason_zh,
      retryable: result.retryable,
      attempts: result.attempts,
    };
    ctx.state['batch_hold_reason'] =
      `院内侧未取到（${result.error_code ?? 'his_source_unreachable'}）：${result.reason_zh ?? ''}`;
    ctx.state['batch_hold_reason_code'] = 'source_unavailable';
    this.emit({
      seq: this.nextSeq(),
      run_id: ctx.run_id,
      batch_no: ctx.batch_no,
      at: this.timestamp(),
      kind: 'his_side_unavailable',
      step_id: null,
      status: null,
      error_code: null,
      message: ctx.state['batch_hold_reason'] as string,
      payload: {
        error_code: result.error_code,
        retryable: result.retryable,
        attempts: result.attempts,
      },
    });
  }

  /* ---------------------------------------------------------------- *
   * 读模型
   * ---------------------------------------------------------------- */

  /** 全部运行摘要。 */
  listRuns(): RunSummary[] {
    return this.store.listRuns();
  }

  /** 某个运行的步骤轨迹（按步序）。 */
  listStepTraces(runId: string): StepTrace[] {
    return this.store.listStepTraces(runId);
  }

  /** 某个运行的事件流。 */
  listEvents(runId: string): RunEvent[] {
    return this.store.listEvents(runId);
  }

  /**
   * 某个运行的 PartialProgress（失败/超时时的部分结果）。
   *
   * 跑成功的运行返回 null——没有「部分」，全都有。
   */
  getPartialProgress(runId: string): PartialProgress | null {
    return this.partialProgress.get(runId) ?? null;
  }

  /* ---------------------------------------------------------------- *
   * 授权闸门与批次状态
   * ---------------------------------------------------------------- */

  /**
   * 运行前预检要求的授权位。
   *
   * 定义里含外发动作（`submit_settlement`）时，要求**基础位 + 外发位**
   * ——与源侧 `requires_elevated_authority` 同口径：这条流程能把钱提交出去，
   * 那经办人就得同时具备核对权与提交权。
   */
  private requiredRunAuthorityBits(): AuthorityBit[] {
    return requiresElevatedAuthority(this.definition)
      ? [...ELEVATED_AUTHORITY_BITS]
      : [BASE_AUTHORITY_BIT];
  }

  /**
   * 把批次挂到 `held`（流程引擎⑨）。
   *
   * 挂起**必须带原因**：原因落在固定词表里，医保办看到的是一句能照着做的
   * 处置（找人补签 / 找信息科 / 找区域平台），不是一句「停住了」。
   *
   * 已经提交过的批次（`submitted` / `receipted`）不再退回——钱已经动过，
   * 这时要处理的是回执与台账，不是「要不要提交」。
   */
  private holdBatch(batchNo: string, reason: HoldReason): boolean {
    const current = this.batchStates.get(batchNo) ?? null;
    if (!canMoveToHeld(current)) return false;
    // 已经挂起了就不重复迁移：挂起原因保留**第一次**那一条（更接近根因），
    // 不让后来的失败把原因改写掉。
    if (current === AUTHORITY_DENIED_BATCH_STATE) return true;
    assertHoldReason(reason);
    this.transitionBatch(batchNo, AUTHORITY_DENIED_BATCH_STATE, reason);
    return true;
  }

  /**
   * 迁移批次状态（流程引擎⑨）。
   *
   * 合法性由状态机的迁移表判定，非法迁移直接抛固定错误码
   * `illegal_state_transition`——不静默改状态。每次迁移写一条审计事件
   * （`batch_state_changed`），事后能回指「这批什么时候、因为什么停住」。
   */
  private transitionBatch(batchNo: string, to: BatchState, reason: HoldReason | null = null): BatchState {
    const from = this.batchStates.get(batchNo) ?? null;
    // 状态没变就**不是一次迁移**（例如两个并发运行都推进到「已提交」）：
    // 不改状态、不写迁移事件，也不改挂起原因。
    // 但**投影**仍然刷新一次：投影记的是「现在什么样」，与「有没有发生一次
    // 迁移」是两回事（回写状态变了、确认状态变了，投影都得跟着变）。
    if (from === to) {
      this.persistBatchState(batchNo, to);
      return from;
    }
    assertTransition(from, to, reason);
    // 进入 `submitted` 的前置校验：双人确认必须成立（未确认不得提交）。
    if (to === 'submitted') {
      assertSubmittable(this.batchConfirmationStatus(batchNo));
    }
    this.batchStates.set(batchNo, to);
    if (reason !== null) this.batchHoldReasons.set(batchNo, reason);
    // 运行前被闸门拒绝的批次**不落库**（没有运行就没有运行内审计行）：
    // 批次状态留在内存里等人接手，库里一行都不写。
    if (this.batchRunIds.has(batchNo)) {
      this.emit({
        seq: this.nextSeq(),
        run_id: this.batchRunIds.get(batchNo),
        batch_no: batchNo,
        at: this.timestamp(),
        kind: 'batch_state_changed',
        step_id: null,
        status: to,
        error_code: null,
        message:
          `批次状态 ${from === null ? '未开始' : from} → ${to}` +
          `${reason === null ? '' : `（${HOLD_REASON_LABELS[reason]}）`}`,
        payload: { from, to, reason },
      });
    }
    // 批次当前状态投影落库（存储①）：`batches` 表记「现在算什么」，
    // 上面那条审计记「怎么变成这样的」。两者分开，状态可覆盖、迁移不可抹。
    this.persistBatchState(batchNo, to);
    return to;
  }

  /**
   * 把批次当前状态投影落库（存储①）。
   *
   * 只在**有运行**的批次上写：运行前被授权闸门拒绝的批次按纪律「库里一行
   * 都不写」，这里跟那条纪律保持一致。
   *
   * 落库的是**投影**（可被下一次状态迁移覆盖），不是执行事实——执行事实在
   * `step_traces` / `audit` 里，只增不改。
   */
  private persistBatchState(batchNo: string, status: BatchState): void {
    if (this.batchSink === null) return;
    // 运行前被闸门拒绝的批次：没有运行就没有运行内记录，库里一行都不写。
    if (!this.batchRunIds.has(batchNo)) return;
    const holdReason = this.batchHoldReasons.get(batchNo) ?? null;
    const confirmation = this.batchConfirmationStatus(batchNo);
    this.batchSink.recordBatchState({
      batch_no: batchNo,
      status,
      hold_reason: holdReason,
      hold_reason_zh: holdReason === null ? null : HOLD_REASON_LABELS[holdReason],
      writeback_status: this.batchWritebackStatus(batchNo),
      confirmation_status: confirmationStatusLabel(confirmation),
      last_run_id: this.batchRunIds.get(batchNo) ?? null,
      catalog_version: this.batchCatalogVersions.get(batchNo) ?? null,
      source_file: this.batchSourceFiles.get(batchNo) ?? null,
    });
  }

  /**
   * 记录一条双人确认（流程引擎⑨）。
   *
   * 确认记录是**只增不改**的审计事实：写进审计表（`confirmation_recorded`
   * 事件，带结构化载荷），写完不改、不删。同一批次可以多次追加确认
   * （补签、驳回后重签），但历史不会被抹掉。
   */
  recordConfirmation(batchNo: string, record: ConfirmationRecord): void {
    assertConfirmationRecord(record);
    this.appendConfirmation(batchNo, record);
  }

  /**
   * 撤回本批已记的双人确认（实时工作台⑥ · 破坏性操作）。
   *
   * **撤回是追加，不是删除**：确认台账只增不改，撤回写成一条带
   * `withdraws` 标记的记录，判定时以最近一次撤回为分界——此前的确认
   * 不再计入，此后的重新确认才生效。这样「谁在什么时候签过字、后来为什
   * 么撤」永远查得到。
   *
   * 返回被作废的确认条数（撤回前已完成双确认的条目数），供界面写清楚
   * 「作废了几条」。
   */
  withdrawConfirmations(
    batchNo: string,
    input: { role: ConfirmationRole; approver: string },
  ): number {
    const status = this.batchConfirmationStatus(batchNo);
    const withdrawnCount = status.confirmed_count;
    const record: ConfirmationRecord = {
      case_id: null,
      role: input.role,
      approver: input.approver,
      // 撤回不是「通过」，也不是「驳回」——它是作废此前的全部确认。
      approved: false,
      at: this.timestamp(),
      withdraws: true,
    };
    assertConfirmationRecord(record);
    this.appendConfirmation(batchNo, record);
    this.auditSink?.recordConfirmationWithdrawal({
      batch_no: batchNo,
      operator: record.approver,
      role: record.role,
      withdrawn_count: withdrawnCount,
      run_id: this.batchRunIds.get(batchNo) ?? null,
      at: record.at,
    });
    return withdrawnCount;
  }

  /**
   * 把一条确认并入批次账本并写审计（只增不改）。
   *
   * 同一条记录只并一次——键是「条目 + 岗位 + 确认人 + 时间 + 结论」，
   * 因此运行上下文里被反复塞进来的同一批确认不会重复落审计。
   */
  private appendConfirmation(batchNo: string, record: ConfirmationRecord): void {
    const list = this.confirmationLedger.get(batchNo) ?? [];
    const key = confirmationKey(record);
    if (list.some((existing) => confirmationKey(existing) === key)) return;
    list.push(Object.freeze({ ...record }));
    this.confirmationLedger.set(batchNo, list);
    const runId = this.batchRunIds.get(batchNo) ?? '';
    const at = record.at || this.timestamp();
    const isWithdrawal = record.withdraws === true;
    this.emit({
      seq: this.nextSeq(),
      run_id: runId,
      batch_no: batchNo,
      at,
      kind: 'confirmation_recorded',
      step_id: null,
      status: isWithdrawal ? 'withdrawn' : record.approved ? 'approved' : 'rejected',
      error_code: null,
      message: isWithdrawal
        ? `${record.role} · ${record.approver} 撤回本批已记的双人确认（此前的确认不再计入）`
        : `${record.role} · ${record.approver} ${record.approved ? '确认通过' : '驳回'}` +
          `${record.case_id === null ? '（本批全部待确认条目）' : `（条目 ${record.case_id}）`}`,
      payload: { ...record },
    });
    // 存储②：再写一行**操作事实**——引擎事件回答「引擎记录了这次确认」，
    // 审计行回答「谁 · 哪个岗位 · 哪一条 · 同意还是驳回」，并带凭据来源
    // 变量名。两行追加时机不同、都只增不改；接了审计口才写第二行。
    //
    // 撤回不走这一行：撤回有自己的一类审计动作（`confirmation_withdrawn`），
    // 写成「驳回」会把「作废此前的确认」误读成「有一方没通过」。
    if (!isWithdrawal) {
      this.auditSink?.recordConfirmation({
        batch_no: batchNo,
        operator: record.approver,
        role: record.role,
        case_id: record.case_id,
        approved: record.approved,
        run_id: runId,
        at,
      });
    }
  }

  /** 某批次的全部确认记录（只增不改，按追加顺序）。 */
  listConfirmations(batchNo: string): readonly ConfirmationRecord[] {
    return this.confirmationLedger.get(batchNo) ?? [];
  }

  /**
   * 某批次的四态分布与批内条目数（可观测性①）。
   *
   * 差异分类步没跑到（前面某步就挂了）时返回 null——**不是**返回一份
   * 全 0 的分布：「这批没归拢出分布」与「这批一条都没问题」是两回事，
   * 写成 0 会让摘要说出一句假话。
   */
  batchVerdictTally(
    batchNo: string,
  ): { record_count: number; tally: Record<string, number> } | null {
    return this.batchVerdictTallies.get(batchNo) ?? null;
  }

  /**
   * 某批次的双人确认状态（实时页读模型）。
   *
   * 返回**未确认条目数**与**原因**——实时页据此把提交按钮禁用并写明
   * 「还差谁签的字」，而不是只显示一个「不可提交」。
   */
  batchConfirmationStatus(batchNo: string): BatchConfirmationStatus {
    return decideBatchConfirmation(
      batchNo,
      this.listConfirmations(batchNo),
      this.pendingCaseIds.get(batchNo) ?? [],
    );
  }

  /**
   * 把确认结论**发布成批次属性**（流程与步骤之间唯一的交接面）。
   *
   * 步骤条件 `batch_attr_eq:confirm_ok:true` 读的就是这里发布的值；
   * 提交步自己的第二道闸读的是同一份判定口径。两边不各写一份。
   */
  private publishConfirmationAttrs(ctx: StepContext): void {
    // 运行上下文里带进来的确认（确认台账的正式登记路径是
    // `recordConfirmation`；上下文这条是给「确认已在别处录好」的场合留的
    // 入口）并入批次账本，并写审计——同一批记录只并一次。
    for (const record of normalizeConfirmationRecords(ctx.state['confirmations'])) {
      this.appendConfirmation(ctx.batch_no, record);
    }

    const classification = ctx.state['classification'];
    // 四态分布与批内条目数（可观测性①）：差异分类步跑完就发布，
    // 供运行摘要归拢。发布的是**这一批自己的**分布与条目数。
    if (classification !== undefined && classification !== null) {
      const tally = (classification as { tally?: unknown }).tally;
      if (tally !== null && typeof tally === 'object' && !Array.isArray(tally)) {
        const counts: Record<string, number> = {};
        for (const [key, value] of Object.entries(tally as Record<string, unknown>)) {
          if (typeof value === 'number' && Number.isFinite(value)) counts[key] = value;
        }
        this.batchVerdictTallies.set(ctx.batch_no, {
          record_count: ctx.records.length,
          tally: counts,
        });
      }
    }
    if (classification === undefined || classification === null) return;
    const pending = Array.isArray((classification as { pending?: unknown[] }).pending)
      ? ((classification as { pending: Array<{ case_id?: unknown }> }).pending)
      : [];
    const pendingCaseIds = pending
      .map((entry) => (typeof entry?.case_id === 'string' ? entry.case_id : null))
      .filter((value): value is string => value !== null);
    this.pendingCaseIds.set(ctx.batch_no, pendingCaseIds);

    const status = decideBatchConfirmation(
      ctx.batch_no,
      this.listConfirmations(ctx.batch_no),
      pendingCaseIds,
    );
    const attrs = (
      typeof ctx.state['batch_attrs'] === 'object' && ctx.state['batch_attrs'] !== null
        ? ctx.state['batch_attrs']
        : {}
    ) as Record<string, string | number | boolean>;
    attrs['confirm_ok'] = status.can_submit;
    attrs['confirmed_count'] = status.confirmed_count;
    attrs['pending_count'] = status.pending_count;
    attrs['unconfirmed_count'] = status.unconfirmed_count;
    ctx.state['batch_attrs'] = attrs;
    ctx.state['confirmation_status'] = status;
  }

  /**
   * 按本步的结局推进批次状态（流程引擎⑨）。
   *
   * 状态由**状态机**推进，处理器自己不碰——处理器只管把自己那一步的结论
   * 算出来，「这批现在算什么」由这一层统一回答：
   *
   * - 某步失败 → 挂起（原因由错误码映射到固定词表）；
   * - 某步超时 → 挂起（`step_timeout`）；
   * - 挂起确认步跑完但双人确认没成立 → 挂起（`awaiting_confirmation`）；
   * - 提交步跑完 → `submitted`（**未确认不得进入**：前置校验已挡住）；
   * - 回执核对步跑完 → `receipted`；
   * - 归档步跑完 → `archived`（仅从 `receipted` 归档；挂起的批次不归档）。
   */
  private applyBatchStateForStep(
    ctx: StepContext,
    step: StepDefinition,
    status: StepStatus,
    errorCode: ErrorCode | null,
    output: unknown,
  ): void {
    const batchNo = ctx.batch_no;
    if (status === 'failed') {
      this.holdBatch(batchNo, holdReasonForErrorCode(errorCode));
      return;
    }
    if (status === 'timeout') {
      this.holdBatch(batchNo, 'step_timeout');
      return;
    }
    const current = this.batchState(batchNo);
    switch (step.action.kind) {
      case 'await_confirmation': {
        const confirmation = this.batchConfirmationStatus(batchNo);
        if (!confirmation.can_submit && confirmation.pending_count > 0) {
          this.holdBatch(batchNo, 'awaiting_confirmation');
        }
        return;
      }
      case 'submit_settlement': {
        if (status === 'done') {
          // 未确认不得进入 submitted：这里再兜一次（前置校验是第一道）。
          assertSubmittable(this.batchConfirmationStatus(batchNo));
          this.transitionBatch(batchNo, 'submitted');
          return;
        }
        if (status === 'skipped' && alreadySettled(output)) {
          // 命中既有提交（幂等 claim 已有这批的结算）：本轮**没有**再发一次，
          // 但这批在之前**已经结算过**——状态如实记「已提交」，
          // 不能因为「这轮没发」就当成「这批没提交」。
          this.transitionBatch(batchNo, 'submitted');
        }
        return;
      }
      case 'verify_receipt': {
        if (status !== 'done') return;
        // 院内回写状态（出站写②）：从步骤产出里取，记进批次读模型。
        // **不影响批次状态**——回写失败不回滚主提交。
        const writebackStatus = readWritebackStatus(output);
        if (writebackStatus !== null) this.batchWritebackStatuses.set(batchNo, writebackStatus);
        this.transitionBatch(batchNo, 'receipted');
        return;
      }
      case 'archive_batch': {
        if (status !== 'done') return;
        // 只有走到「已回执核对」的批次才归档；挂起 / 未提交的批次留在原地。
        if (current === 'receipted') this.transitionBatch(batchNo, 'archived');
        return;
      }
      default:
        return;
    }
  }

  /** 某个批次当前的状态（未出现过返回 null）。 */
  batchState(batchNo: string): BatchState | null {
    return this.batchStates.get(batchNo) ?? null;
  }

  /** 某个批次当前挂起的原因（没挂起返回 null）。 */
  batchHoldReason(batchNo: string): HoldReason | null {
    return this.batchHoldReasons.get(batchNo) ?? null;
  }

  /**
   * 某个批次当前的院内回写状态（出站写②）。
   *
   * 没回写过返回 `not_started`。实时页的「等谁确认」栏据此显示
   * 「待回写院内台账」——**不**显示成失败：主提交已经生效，回写欠一条
   * 台账记录而已。
   */
  batchWritebackStatus(batchNo: string): HisWritebackStatus {
    return this.batchWritebackStatuses.get(batchNo) ?? 'not_started';
  }

  /** 全部批次的状态投影（流程引擎⑨ 的读模型）。 */
  listBatchStates(): {
    batch_no: string;
    state: BatchState;
    hold_reason: HoldReason | null;
    writeback_status: HisWritebackStatus;
    confirmation: BatchConfirmationStatus;
  }[] {
    return [...this.batchStates.entries()].map(([batch_no, state]) => ({
      batch_no,
      state,
      hold_reason: this.batchHoldReasons.get(batch_no) ?? null,
      writeback_status: this.batchWritebackStatus(batch_no),
      confirmation: this.batchConfirmationStatus(batch_no),
    }));
  }

  /** 授权闸门的统计（查了几次 / 放行几次 / 拒绝几次）。 */
  authorityStats(): { checked: number; granted: number; denied: number } {
    return this.authority.stats();
  }

  /** 全部失败/超时的运行留下的部分结果。 */
  listPartialProgress(): PartialProgress[] {
    return [...this.partialProgress.values()];
  }

  /** 触发次数与执行次数（两者可区分）。 */
  stats(): EngineStats {
    return {
      trigger_count: this.triggerCount,
      execution_count: this.executionCount,
      deduplicated_count: this.deduplicatedCount,
      rejected_count: this.rejectedCount,
      active_batches: this.activeRuns.size,
      done_count: this.doneCount,
      skipped_count: this.skippedCount,
      failed_count: this.failedCount,
      timeout_count: this.timeoutCount,
      error_count: this.errorCount,
    };
  }

  private summaryOf(runId: string): RunSummary {
    const summary = this.store.listRuns().find((run) => run.run_id === runId);
    if (!summary) {
      throw new WorkflowError('database_error', `运行 ${runId} 的摘要找不到`, { run_id: runId });
    }
    return summary;
  }

  private nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  /**
   * 写一条运行事件（落存储 + 通知观察者）。
   *
   * 观察口与存储口走的是**同一条路径**：日志行由这里派生的同一份事件
   * 生成，不在别处另打一遍。观察者抛错被吞掉并记一笔——一条日志写失败
   * 不该让一整批结算停摆。
   */
  private emit(event: RunEvent): void {
    this.store.appendEvent(event);
    if (this.observer === null) return;
    try {
      this.observer(event);
    } catch {
      /* 观察者自己的问题不牵连业务运行。 */
    }
  }

  private nextRunId(): string {
    this.runIndex += 1;
    return this.idFactory(this.runIndex);
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}
