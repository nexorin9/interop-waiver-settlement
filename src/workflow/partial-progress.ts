/**
 * 流程引擎④：PartialProgress（失败时保留已完成的部分结果）。
 *
 * 一句话：**某一步崩了或超时了，前面几步算出来的东西不许跟着一起丢**。
 *
 * 为什么这是硬要求：结算日一批 1500 行的减免明细，跑完「目录版本核对」
 * 要几十秒、跑完「三方绑定」要几秒、跑到「差异分类」时接口超时——
 * 如果失败就把整批重来，前面那几分钟白等，医保办只能盯着屏幕干瞪眼；
 * 更糟的是**算了一半的批次被当成没算过**，重投时又跑一遍，结论还可能
 * 与上次不一样。PartialProgress 就是把「算到哪儿、算出了什么」钉住。
 *
 * 源产品对应实现：`<工作流 crate>/src/error.rs:5-15` 的 `PartialProgress`：
 *
 * ```rust
 * /// Partial execution progress captured when a workflow step fails mid-run.
 * ///
 * /// This allows callers to persist whatever trace was accumulated before the
 * /// error, rather than losing it when the in-memory `Vec` is dropped.
 * pub struct PartialProgress {
 *     /// Index of the step that failed (0-based).
 *     pub step_index: usize,
 *     /// Trace entries for steps completed/skipped before the failure.
 *     pub trace: Vec<serde_json::Value>,
 * }
 * ```
 *
 * 保留的形状与语义：
 *
 * - **出错那一步的下标**（`step_index`，0 起始）——知道停在哪一步；
 * - **出错之前的轨迹**（`trace`）——源侧注释写得很准：「Trace entries for
 *   steps completed/skipped before the failure」，完成与跳过**并列**；
 * - **出错之前的中间结果不丢**——源侧是「persist whatever trace was
 *   accumulated before the error」，本侧对应到步骤产出（`state`）。
 *
 * 改写的地方：源侧 `PartialProgress` 与 `WorkflowError` 捆在一个返回值里
 * （`Result<ExecutionResult, (WorkflowError, PartialProgress)>`），本侧把
 * 它做成引擎的**读模型**：出错时引擎留一份快照，界面与运维通道随时可查
 * 「这批算到哪儿、前面那几步的结论是什么」。
 */
import type { ErrorCode } from './errors.ts';
import type { StepTrace } from './engine.ts';

/** 失败/超时时保留下来的部分结果。 */
export interface PartialProgress {
  run_id: string;
  batch_no: string;
  /**
   * 出错那一步在《流程定义》里的下标（0 起始）。
   * 取数阶段就失败（还没进第一步）时为 `-1`。
   */
  step_index: number;
  /** 出错那一步的 id；取数阶段失败时为 null。 */
  step_id: string | null;
  /** 出错前的步骤轨迹（只增不改；含出错那一步自己那一行）。 */
  trace: readonly StepTrace[];
  /**
   * 出错前**已完成步骤**的中间结果（批次上下文状态快照）。
   *
   * 只收已完成步骤的产出：出错那一步可能写了一半就崩了，
   * 把它写进去等于把半成品当成结论。
   */
  state: Readonly<Record<string, unknown>>;
  /** 出错的固定错误码。 */
  error_code: ErrorCode | null;
  /** 出错的诊断说明。 */
  error_message: string | null;
  /** 出错前已完成（done 或 skipped）的步骤数。 */
  completed_step_count: number;
}

export interface CapturePartialProgressInput {
  run_id: string;
  batch_no: string;
  step_index: number;
  step_id: string | null;
  trace: readonly StepTrace[];
  state: Record<string, unknown>;
  error_code: ErrorCode | null;
  error_message: string | null;
}

/** 采一份 PartialProgress 快照（深拷贝顶层，轨迹只读）。 */
export function capturePartialProgress(input: CapturePartialProgressInput): PartialProgress {
  const completed = input.trace.filter(
    (trace) => trace.status === 'done' || trace.status === 'skipped',
  );
  return Object.freeze({
    run_id: input.run_id,
    batch_no: input.batch_no,
    step_index: input.step_index,
    step_id: input.step_id,
    trace: Object.freeze([...input.trace]),
    state: Object.freeze({ ...input.state }),
    error_code: input.error_code,
    error_message: input.error_message,
    completed_step_count: completed.length,
  });
}

/**
 * PartialProgress 的一句话中文说明（给界面与运维通道显示）。
 *
 * 要说清三件事：停在哪一步、前面几步的结果还在、能不能原样重投。
 */
export function describePartialProgress(progress: PartialProgress): string {
  const where =
    progress.step_id === null
      ? '取数阶段（还没进第一步）'
      : `第 ${progress.step_index + 1} 步「${progress.step_id}」`;
  const retryable = progress.error_code === 'step_timeout' ? '可按同一批次原样重投' : '需先查清原因再重投';
  return (
    `运行停在${where}（错误码 ${progress.error_code ?? '未知'}）；` +
    `前面 ${progress.completed_step_count} 步的结论已保留可查，${retryable}`
  );
}
