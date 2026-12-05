/**
 * 可观测性③：把引擎事件与运行摘要接到结构化日志上。
 *
 * 这一层是**接线**，不是新口径：
 *
 * - 日志行由**引擎事件**派生（同一份事件对象，不另打一遍）；
 * - 运行摘要由引擎的**读模型**归拢（步骤轨迹 + 四态分布 + 批次状态），
 *   归拢口径在 `summary.ts`。
 *
 * 引擎事件与日志事件的对应关系写死在这里（`logEventForEngineEvent`），
 * 因为「引擎叫什么、日志叫什么」这件事一旦两处各写一份，改了一处忘了
 * 另一处，日志与轨迹就对不上了——而对不上的时候没人知道是哪边错了。
 *
 * 源产品对应实现：`github_ref/buzz/crates/buzz-db/src/runtime/connection_observability.rs`
 * ——固定词表（`DbConnectionStep` / `DbConnectionOutcome`）+ `as_str()` 稳定标签
 * + 超时单独成一类（`classify_pool_outcome`:265-271）+ 标签里不放敏感值
 * （其测试 `:295-327` 断言 `!labels.contains_key("reason")`）。本侧保留：
 * 级别与事件都是固定词表；`timeout` 不与 `failed` 混；日志里只有凭据
 * **来源变量名**，没有凭据值。
 */
import type { RunEvent, WorkflowEngine } from '../workflow/engine.ts';

import {
  LOG_EVENTS,
  StructuredLogger,
  type LogEvent,
  type LogLevel,
} from './log.ts';
import {
  VERDICT_TALLY_KEYS,
  assertSummaryConsistent,
  emptyVerdictTally,
  summarizeRun,
  summaryLineZh,
  summaryToLogFields,
  type BatchRunSummary,
  type VerdictTally,
} from './summary.ts';

/**
 * 引擎事件 kind → 日志事件名。
 *
 * 词表内的**同名**（不改叫法）；词表外的落到 `engine_event`，原始 kind
 * 记在 `engine_event_kind` 字段里——信息不丢，但也进不了固定词表。
 */
export function logEventForEngineEvent(kind: string): LogEvent {
  return (LOG_EVENTS as readonly string[]).includes(kind) ? (kind as LogEvent) : 'engine_event';
}

/**
 * 引擎事件 kind → 日志级别。
 *
 * 级别划分与「终态单独成一类」同源：跳过的步是 `warn`（这批本来就不适用），
 * 失败的步是 `error`（这批出了问题），超时的步是 `error` 且带
 * `step_timeout` 固定码——**不与其它失败混在一句话里**。
 */
export function logLevelForEngineEvent(event: RunEvent): LogLevel {
  switch (event.kind) {
    case 'step_started':
      return 'debug';
    case 'step_finished':
      if (event.status === 'failed' || event.status === 'timeout') return 'error';
      if (event.status === 'skipped') return 'warn';
      return 'debug';
    case 'run_finished':
      return event.status === 'failed' ? 'error' : 'info';
    case 'trigger_deduplicated':
    case 'his_side_unavailable':
      return 'warn';
    default:
      return 'info';
  }
}

/**
 * 造一个引擎事件的观察者（给 `WorkflowEngine` 的 `observer` 口）。
 *
 * 观察者不抛错：日志写失败不该让一整批结算停摆（引擎侧也会兜住，这里
 * 再兜一层是双保险）。
 */
export function createRunObserver(
  logger: StructuredLogger,
): (event: RunEvent) => void {
  return (event: RunEvent) => {
    try {
      const fields: Record<string, unknown> = {
        batch_no: event.batch_no,
        step_id: event.step_id,
        error_code: event.error_code,
        message: event.message ?? '',
        run_id: event.run_id,
        seq: event.seq,
        at: event.at,
        engine_event_kind: event.kind,
      };
      if (event.action_kind !== undefined) fields['action_kind'] = event.action_kind;
      if (event.status !== null && event.status !== undefined) fields['status'] = event.status;
      if (event.payload !== undefined) fields['payload'] = event.payload;
      logger.log(logLevelForEngineEvent(event), logEventForEngineEvent(event.kind), fields);
    } catch {
      /* 观察者自己的问题不牵连业务运行。 */
    }
  };
}

/**
 * 归拢一批的运行摘要并写进日志（每批一行）。
 *
 * 归拢口径：
 *
 * - **条目数与四态分布**取自引擎的批次判定分布（差异分类步跑完才有）；
 * - **步骤计数与错误码计数**取自该轮的步骤轨迹；
 * - **耗时**取运行开始与结束时间；
 * - **挂起原因与批次状态**取批次状态机。
 *
 * 写盘前过一遍 `assertSummaryConsistent()`——四态之和与条目数对不上就
 * **报错不写**，因为一份对不上的摘要比没有摘要更危险。
 */
export function writeRunSummary(
  logger: StructuredLogger,
  engine: WorkflowEngine,
  runId: string,
): BatchRunSummary {
  const run = engine.listRuns().find((item) => item.run_id === runId);
  if (run === undefined) {
    throw new Error(`运行 ${runId} 的摘要找不到`);
  }
  const traces = engine.listStepTraces(runId);
  const tallies = engine.batchVerdictTally(run.batch_no);

  let tally: VerdictTally | null = null;
  if (tallies !== null) {
    tally = emptyVerdictTally();
    for (const key of VERDICT_TALLY_KEYS) {
      const value = tallies.tally[key];
      if (typeof value === 'number' && Number.isFinite(value)) tally[key] = value;
    }
  }

  const summary = summarizeRun({
    batch_no: run.batch_no,
    run_id: run.run_id,
    record_count: tallies?.record_count ?? null,
    verdict_tally: tally,
    steps: traces.map((trace) => ({
      status: trace.status,
      error_code: trace.error_code,
    })),
    started_at: run.started_at,
    finished_at: run.finished_at,
    hold_reason: engine.batchHoldReason(run.batch_no),
    batch_state: engine.batchState(run.batch_no),
  });

  assertSummaryConsistent(summary, traces.length);

  logger.info('batch_summary', {
    batch_no: summary.batch_no,
    step_id: null,
    error_code: null,
    message: summaryLineZh(summary),
    ...summaryToLogFields(summary),
  });
  return summary;
}
