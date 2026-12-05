/**
 * 可观测性②：每批一行运行摘要。
 *
 * ## 这一行是什么
 *
 * 一批（batch）跑完，留下一行 JSON：
 *
 * ```json
 * {"ts":"…","level":"info","event":"batch_summary","batch_no":"BATCH-EX-001",
 *  "record_count":8,"tally_total":8,
 *  "verdict_tally":{"consistent":2,"difference":1,"undetermined":5,"refuse":0},
 *  "step_counts":{"done":5,"skipped":3,"failed":0,"timeout":0},
 *  "error_counts":{},"duration_ms":68,"hold_reason":"awaiting_confirmation"}
 * ```
 *
 * 它回答的是交接时最常被问的一句话：**这批多少条、四态各多少、跑了多久、
 * 错了几次、现在卡在谁那儿。**
 *
 * ## 为什么要「每批一行」而不是「每步一行就够」
 *
 * 步骤轨迹（`step_traces`）有，但它是**执行事实**：八行轨迹要人自己
 * 归拢才知道这批判成了什么。摘要行是**派生产物**：一眼看完，抄进交接单
 * 不用再解释。两者分工与源产品一致——轨迹记「跑到哪一步」，摘要记
 * 「这一批算下来是什么」。
 *
 * ## 关键不变量
 *
 * **四态分布之和必须等于批内条目数。**
 *
 * 这条不变量是整个摘要的信用保证：医保办拿摘要与核对表对账时，
 * 「摘要说 8 条、一致 2 条」和「核对表里有 8 行」必须对得上。对不上
 * 意味着摘要在某个环节把条目丢了或重复计了——那种摘要比没有摘要更危险，
 * 因为它看起来是权威数字。因此摘要落盘前必须过一遍
 * `assertSummaryConsistent()`，不满足就**报错而不是照写**。
 *
 * ## 缺失 ≠ 零
 *
 * 差异分类步没跑到（前面某步就挂了）时，四态分布与条目数**都是 null**，
 * 不是 0。「这批没归拢出分布」与「这批一条都没问题」是两回事：写成 0
 * 会让摘要说出一句假话（「8 条全部一致」或「0 条」），而真相是
 * 「这批没核完」。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { WorkflowError } from '../workflow/errors.ts';
import { LOG_FILE_PREFIX, type LogRecord } from './log.ts';

/* ------------------------------------------------------------------ *
 * 固定词表
 * ------------------------------------------------------------------ */

/**
 * 四态结论的键（固定，与判定内核 `VERDICT_LABELS` 一致）。
 *
 * 顺序即展示顺序：一致 → 有差异 → 不可判定 → 命中第十九条。
 */
export const VERDICT_TALLY_KEYS = ['consistent', 'difference', 'undetermined', 'refuse'] as const;
export type VerdictTallyKey = (typeof VERDICT_TALLY_KEYS)[number];

/** 四态计数。 */
export type VerdictTally = Record<VerdictTallyKey, number>;

/** 空的四态计数（四项都是 0）。 */
export function emptyVerdictTally(): VerdictTally {
  return { consistent: 0, difference: 0, undetermined: 0, refuse: 0 };
}

/** 步骤状态的四项计数（与流程引擎的步骤状态词表一致）。 */
export interface StepCounts {
  done: number;
  skipped: number;
  failed: number;
  timeout: number;
}

/** 一批的运行摘要（一行）。 */
export interface BatchRunSummary {
  /** 批次号。 */
  batch_no: string;
  /** 运行号。 */
  run_id: string;
  /** 批内条目数；差异分类步没跑到时为 null（**不按 0 补齐**）。 */
  record_count: number | null;
  /** 四态分布；差异分类步没跑到时为 null。 */
  verdict_tally: VerdictTally | null;
  /** 四态之和（必须等于 `record_count`；分布未知时为 null）。 */
  tally_total: number | null;
  /** 步骤状态计数（四项之和 = 步数）。 */
  step_counts: StepCounts;
  /** 错误码 → 次数（只统计有错误码的步骤）。 */
  error_counts: Record<string, number>;
  /** 本轮耗时（毫秒）。 */
  duration_ms: number;
  /** 批次挂起原因（没挂起为 null）。 */
  hold_reason: string | null;
  /** 本批用的互认目录版本。 */
  catalog_version: string | null;
  /** 批次当前状态。 */
  batch_state: string | null;
}

/* ------------------------------------------------------------------ *
 * 归拢
 * ------------------------------------------------------------------ */

/** 归拢摘要时要的最小输入（不依赖引擎的具体类型，便于单测）。 */
export interface SummarizeRunInput {
  batch_no: string;
  run_id: string;
  /** 批内条目数；取不到时为 null（**不按 0 补齐**——缺失 ≠ 零）。 */
  record_count?: number | null;
  /** 四态分布；差异分类步没跑到时为 null。 */
  verdict_tally?: VerdictTally | null;
  /** 步骤的终态与错误码（逐步一行）。 */
  steps: Array<{ status: string; error_code: string | null }>;
  /** 本轮耗时（毫秒）；不给就算。 */
  duration_ms?: number;
  /** 运行的开始与结束时间（给 `duration_ms` 兜底）。 */
  started_at?: string | null;
  finished_at?: string | null;
  hold_reason?: string | null;
  catalog_version?: string | null;
  batch_state?: string | null;
}

/**
 * 归拢一批的运行摘要。
 *
 * 条目数与四态分布**同生共死**：有分布就有条目数（分布是对全部条目
 * 归拢出来的，和 = 条目数）；没分布就两样都没有。绝不用 0 冒充未知。
 */
export function summarizeRun(input: SummarizeRunInput): BatchRunSummary {
  const stepCounts: StepCounts = { done: 0, skipped: 0, failed: 0, timeout: 0 };
  const errorCounts: Record<string, number> = {};
  for (const step of input.steps) {
    if (step.status === 'done') stepCounts.done += 1;
    else if (step.status === 'skipped') stepCounts.skipped += 1;
    else if (step.status === 'failed') stepCounts.failed += 1;
    else if (step.status === 'timeout') stepCounts.timeout += 1;
    if (step.error_code !== null && step.error_code !== '') {
      errorCounts[step.error_code] = (errorCounts[step.error_code] ?? 0) + 1;
    }
  }

  const tally = input.verdict_tally ?? null;
  const tallyTotal =
    tally === null
      ? null
      : VERDICT_TALLY_KEYS.reduce((sum, key) => sum + (tally[key] ?? 0), 0);
  const recordCount = input.record_count ?? tallyTotal;

  return {
    batch_no: input.batch_no,
    run_id: input.run_id,
    record_count: recordCount,
    verdict_tally: tally === null ? null : { ...tally },
    tally_total: tallyTotal,
    step_counts: stepCounts,
    error_counts: errorCounts,
    duration_ms: input.duration_ms ?? computeDurationMs(input.started_at, input.finished_at),
    hold_reason: input.hold_reason ?? null,
    catalog_version: input.catalog_version ?? null,
    batch_state: input.batch_state ?? null,
  };
}

/** 用开始/结束时间算耗时（毫秒）；算不出来返回 0。 */
function computeDurationMs(started_at?: string | null, finished_at?: string | null): number {
  if (!started_at || !finished_at) return 0;
  const start = Date.parse(started_at);
  const end = Date.parse(finished_at);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.max(0, end - start);
}

/* ------------------------------------------------------------------ *
 * 不变量
 * ------------------------------------------------------------------ */

/**
 * 摘要里被违反的不变量（空数组 = 全部通过）。
 *
 * 三条：
 *
 * 1. 四态之和等于批内条目数（两者都有值时才判）；
 * 2. `step_counts` 四项之和等于步数——步骤计数没漏；
 * 3. `error_counts` 各项之和不超过步骤总数——错误计数没多算。
 */
export function summaryInvariants(summary: BatchRunSummary, stepCount?: number): string[] {
  const problems: string[] = [];
  if (
    summary.record_count !== null &&
    summary.tally_total !== null &&
    summary.tally_total !== summary.record_count
  ) {
    problems.push(
      `四态分布之和 ${summary.tally_total} 与批内条目数 ${summary.record_count} 不相等`,
    );
  }
  const stepSum =
    summary.step_counts.done +
    summary.step_counts.skipped +
    summary.step_counts.failed +
    summary.step_counts.timeout;
  if (stepCount !== undefined && stepSum !== stepCount) {
    problems.push(`步骤状态计数之和 ${stepSum} 与步数 ${stepCount} 不相等`);
  }
  const errorSum = Object.values(summary.error_counts).reduce((sum, n) => sum + n, 0);
  if (errorSum > stepSum) {
    problems.push(`错误码计数之和 ${errorSum} 大于步骤总数 ${stepSum}`);
  }
  return problems;
}

/**
 * 摘要自检：不满足不变量就**报错**（不把一份对不上的摘要写出去）。
 *
 * 报错带固定错误码 `batch_summary_inconsistent`——这属于「完整性期」：
 * 摘要对不上说明归拢环节漏了或重复计了条目，必须查，不是照写。
 */
export function assertSummaryConsistent(summary: BatchRunSummary, stepCount?: number): void {
  const problems = summaryInvariants(summary, stepCount);
  if (problems.length === 0) return;
  throw new WorkflowError(
    'batch_summary_inconsistent',
    `运行摘要对不上：${problems.join('；')}`,
    {
      batch_no: summary.batch_no,
      run_id: summary.run_id,
      problems,
      record_count: summary.record_count,
      tally_total: summary.tally_total,
    },
  );
}

/* ------------------------------------------------------------------ *
 * 落进日志
 * ------------------------------------------------------------------ */

/** 摘要的中文一句话（交接时直接念的那句）。 */
export function summaryLineZh(summary: BatchRunSummary): string {
  const tally = summary.verdict_tally;
  const distribution =
    tally === null
      ? '差异分类未跑到，四态分布未知'
      : `一致 ${tally.consistent} · 有差异 ${tally.difference} · 不可判定 ${tally.undetermined} · 命中第十九条 ${tally.refuse}`;
  const count = summary.record_count === null ? '条目数未知' : `${summary.record_count} 条`;
  return (
    `批次 ${summary.batch_no}：${count}，${distribution}；耗时 ${summary.duration_ms} 毫秒` +
    (summary.hold_reason === null ? '' : `；挂在 ${summary.hold_reason}`)
  );
}

/** 摘要落进日志行的字段（固定字段之外的部分）。 */
export function summaryToLogFields(summary: BatchRunSummary): Record<string, unknown> {
  return {
    run_id: summary.run_id,
    record_count: summary.record_count,
    tally_total: summary.tally_total,
    verdict_tally: summary.verdict_tally,
    step_counts: summary.step_counts,
    error_counts: summary.error_counts,
    duration_ms: summary.duration_ms,
    hold_reason: summary.hold_reason,
    catalog_version: summary.catalog_version,
    batch_state: summary.batch_state,
  };
}

/* ------------------------------------------------------------------ *
 * 读回来
 * ------------------------------------------------------------------ */

/** 从一条日志记录里还原摘要（不是摘要行则返回 null）。 */
export function summaryFromLogRecord(record: LogRecord): BatchRunSummary | null {
  if (record.event !== 'batch_summary') return null;
  const tallyRaw = record.verdict_tally;
  let tally: VerdictTally | null = null;
  if (tallyRaw !== null && typeof tallyRaw === 'object' && !Array.isArray(tallyRaw)) {
    tally = emptyVerdictTally();
    for (const key of VERDICT_TALLY_KEYS) {
      const value = (tallyRaw as Partial<VerdictTally>)[key];
      if (typeof value === 'number' && Number.isFinite(value)) tally[key] = value;
    }
  }
  const stepRaw = (record.step_counts ?? {}) as Partial<StepCounts>;
  const stepCounts: StepCounts = {
    done: typeof stepRaw.done === 'number' ? stepRaw.done : 0,
    skipped: typeof stepRaw.skipped === 'number' ? stepRaw.skipped : 0,
    failed: typeof stepRaw.failed === 'number' ? stepRaw.failed : 0,
    timeout: typeof stepRaw.timeout === 'number' ? stepRaw.timeout : 0,
  };
  const errorRaw = (record.error_counts ?? {}) as Record<string, unknown>;
  const errorCounts: Record<string, number> = {};
  for (const [code, count] of Object.entries(errorRaw)) {
    if (typeof count === 'number' && Number.isFinite(count)) errorCounts[code] = count;
  }
  const numberOrNull = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  return {
    batch_no: String(record.batch_no ?? ''),
    run_id: typeof record.run_id === 'string' ? record.run_id : '',
    record_count: numberOrNull(record.record_count),
    verdict_tally: tally,
    tally_total: numberOrNull(record.tally_total),
    step_counts: stepCounts,
    error_counts: errorCounts,
    duration_ms: numberOrNull(record.duration_ms) ?? 0,
    hold_reason: typeof record.hold_reason === 'string' ? record.hold_reason : null,
    catalog_version: typeof record.catalog_version === 'string' ? record.catalog_version : null,
    batch_state: typeof record.batch_state === 'string' ? record.batch_state : null,
  };
}

/**
 * 从日志目录里读回每批的摘要。
 *
 * 读 `waiver-*.log` 全部文件（按文件名排序 = 按日期排序），逐行解析，
 * 只认 `event === 'batch_summary'` 的行；**同一批次取最后一条**
 * （重跑会再写一行，最后一行才是最新那轮的结论）。
 *
 * 坏行跳过而不是整份报错：日志是排障材料，一行坏了不该让整份不可读。
 */
export function readBatchSummaries(logDir: string): BatchRunSummary[] {
  const latest = new Map<string, BatchRunSummary>();
  for (const file of listLogFiles(logDir)) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      let record: LogRecord;
      try {
        record = JSON.parse(trimmed) as LogRecord;
      } catch {
        continue;
      }
      const summary = summaryFromLogRecord(record);
      if (summary === null) continue;
      latest.set(summary.batch_no, summary);
    }
  }
  return [...latest.values()];
}

/** 日志目录里的日志文件（按文件名排序）。 */
export function listLogFiles(logDir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(logDir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.startsWith(LOG_FILE_PREFIX) && name.endsWith('.log'))
    .sort()
    .map((name) => join(logDir, name));
}
