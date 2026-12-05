/**
 * 可观测性：结构化日志 + 每批一行运行摘要。
 *
 * 两个文件各答一句话：
 *
 * - `log.ts` —— 「发生了什么」（一行一个 JSON 文档，级别与事件是固定词表，
 *   凭据值一律不出现）；
 * - `summary.ts` —— 「这一批算下来是什么」（每批一行：条目数 / 四态分布 /
 *   耗时 / 错误码计数 / 卡在谁那儿）。
 */
export {
  FileLogSink,
  LOG_DIR_ENV_VAR,
  LOG_EVENTS,
  LOG_FILE_PREFIX,
  LOG_FIXED_FIELDS,
  LOG_LEVELS,
  MemoryLogSink,
  PROJECT_ROOT,
  StructuredLogger,
  assertLogDirOutsideProject,
  logFileName,
  redactLogRecord,
  resolveLogDir,
  resolveLogFile,
  type LogEvent,
  type LogLevel,
  type LogRecord,
  type LogSink,
  type RedactionResult,
  type StructuredLoggerOptions,
} from './log.ts';

export {
  SummaryConsistencyError,
  VERDICT_TALLY_KEYS,
  assertSummaryConsistent,
  emptyVerdictTally,
  listLogFiles,
  readBatchSummaries,
  summaryFromLogRecord,
  summaryInvariants,
  summaryLineZh,
  summaryToLogFields,
  summarizeRun,
  type BatchRunSummary,
  type StepCounts,
  type SummarizeRunInput,
  type VerdictTally,
  type VerdictTallyKey,
} from './summary.ts';
