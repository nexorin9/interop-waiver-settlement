/**
 * 可观测性①：结构化日志（JSON 行）+ 日志落盘路径。
 *
 * ## 这一层为什么单独存在
 *
 * 结算日医保办与信息科交接批次时，口头依据是**一行数字**：这批多少条、
 * 四态各多少、跑了多久、错了几次。这行数字如果散落在各人的记忆里，
 * 争议时没人能拿出第二份。所以它必须**逐批落成一行**、可查、可抄。
 *
 * 三条纪律：
 *
 * 1. **一行一个 JSON 文档**——不是给人看的表格，是给 `jq` / `grep` 接的。
 *    结算日排障最怕的是「日志格式随人变」，机器能接住才叫日志。
 * 2. **凭据值一律不出现**——只记**凭据来源环境变量名**
 *    （`REGIONAL_PLATFORM_TOKEN` 这类）。日志是要被贴进工单、抄进交接单、
 *    塞进归档包的；把令牌抄进去等于把密钥发了一份出去。
 * 3. **级别与事件是固定词表**——不许自由文本。没有固定词表，
 *    「这批到底是超时了还是失败了」就得靠人读句子猜。
 *
 * 源产品对应实现：`github_ref/buzz/crates/buzz-db/src/runtime/connection_observability.rs`
 * ——`DbConnectionStep`(:15-51) 与 `DbConnectionOutcome`(:54-85) 两个**固定词表**
 * + `as_str()` 稳定标签（标签里**不放敏感值**、不放高基数字段，见其测试
 * `dropped_step_is_cancelled_exactly_once_without_sensitive_labels`:295-327 的
 * `assert!(!labels.contains_key("reason"))`）+ `classify_pool_outcome`(:265-271)
 * 把**超时与其它失败分开**。本产品保留这条纪律：日志里只有固定词表的
 * 级别与事件名，超时是独立的一类（`timeout`），不与其它失败混在一起；
 * 凭据**来源变量名**可以记（那是名字不是值），凭据**值**在写盘前一律抹掉。
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

import { WorkflowError } from '../workflow/errors.ts';
import { redactCredentialValues } from '../store/credentials.ts';

/* ------------------------------------------------------------------ *
 * 固定词表
 * ------------------------------------------------------------------ */

/**
 * 日志级别词表（固定，不允许自由文本）。
 *
 * 四档的划分与源产品「终态单独成一类」的纪律同源：`timeout` 不是
 * `failed` 的一种，日志级别同理——「这步超时了」与「这步失败了」
 * 是两件事，混在一档里就分不出来了。
 */
export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/**
 * 日志事件词表（固定，不允许自由文本）。
 *
 * 前九个与流程引擎的 `RUN_EVENT_KINDS` **同名同义**（引擎的事件流直接
 * 按原名落日志，不另造一套叫法——两处各写一份，改了一处忘了另一处，
 * 日志与轨迹就对不上了）。后四个是可观测性自己的事件。
 *
 * 引擎事件与日志事件的**包含关系**由 `tests/observability/log.test.ts`
 * 的对拍断言守住。
 */
export const LOG_EVENTS = [
  // —— 与流程引擎 RUN_EVENT_KINDS 一一对应 ——
  'run_started',
  'step_started',
  'step_finished',
  'trigger_deduplicated',
  'run_finished',
  'batch_state_changed',
  'confirmation_recorded',
  'his_side_unavailable',
  'operator_action',
  // —— 可观测性自己的事件 ——
  'service_started',
  'batch_summary',
  'batch_held',
  'credential_check',
  'log_write_failed',
  /** 引擎事件词表之外的引擎事件（兜底；原始 kind 记在 `engine_event_kind`）。 */
  'engine_event',
] as const;
export type LogEvent = (typeof LOG_EVENTS)[number];

/* ------------------------------------------------------------------ *
 * 日志记录
 * ------------------------------------------------------------------ */

/**
 * 一行日志。
 *
 * 固定字段（`ts` / `level` / `event` / `batch_no` / `step_id` /
 * `error_code` / `message`）**每行都有**——固定字段缺一个，这行就没法
 * 被通用脚本接住。其余字段是这一行特有的结构化上下文。
 */
export interface LogRecord {
  /** ISO 时间戳（UTC）。 */
  ts: string;
  /** 级别（固定词表）。 */
  level: LogLevel;
  /** 事件名（固定词表）。 */
  event: LogEvent;
  /** 批次号；与批次无关的事件为 null。 */
  batch_no: string | null;
  /** 步骤 id；与步骤无关的事件为 null。 */
  step_id: string | null;
  /** 固定错误码；没有错误为 null。 */
  error_code: string | null;
  /** 一句中文说明（给人看的那部分）。 */
  message: string;
  /** 这一行特有的结构化上下文。 */
  [key: string]: unknown;
}

/** 固定字段的字段名（读模型与对拍断言按这张表取）。 */
export const LOG_FIXED_FIELDS = [
  'ts',
  'level',
  'event',
  'batch_no',
  'step_id',
  'error_code',
  'message',
] as const;

/* ------------------------------------------------------------------ *
 * 落盘位置
 * ------------------------------------------------------------------ */

/**
 * 项目根（本文件在 `src/observability/` 下，往上两级就是项目子目录）。
 *
 * 用 `import.meta.dirname` 而不是 `process.cwd()`：服务与运维命令的
 * 工作目录不一定相同（运维可能从任意目录敲 `node /opt/waiver/src/cli.ts`），
 * 按 cwd 解析会把日志写到不知哪里的相对路径下。
 */
export const PROJECT_ROOT = resolve(import.meta.dirname, '..', '..');

/** 环境变量名：日志目录可覆盖。 */
export const LOG_DIR_ENV_VAR = 'WAIVER_LOG_DIR';

/** 日志目录名（默认落在项目子目录的**外面**）。 */
export const DEFAULT_LOG_DIR_NAME = 'logs';

/** 日志文件名前缀（按日轮转：`waiver-2026-11-30.log`）。 */
export const LOG_FILE_PREFIX = 'waiver-';

/**
 * 解析日志目录。
 *
 * 默认落在**项目子目录的同级** `logs/` 目录——也就是本轮的 round 根
 * `logs/`。理由很实际：项目子目录是要**发布到 GitHub** 的，运行期日志
 * 留在里面就等于把结算日的批次数据混进了代码仓库；而且 `.gitignore`
 * 兜底总有一天会被人手改掉。
 *
 * 覆盖方式：环境变量 `WAIVER_LOG_DIR`（院内自建部署时用）。
 */
export function resolveLogDir(options: { env?: NodeJS.ProcessEnv; projectRoot?: string } = {}): string {
  const env = options.env ?? process.env;
  const projectRoot = options.projectRoot ?? PROJECT_ROOT;
  const override = env[LOG_DIR_ENV_VAR];
  if (typeof override === 'string' && override.trim() !== '') {
    return isAbsolute(override) ? override : resolve(projectRoot, override);
  }
  return resolve(projectRoot, '..', DEFAULT_LOG_DIR_NAME);
}

/**
 * 日志目录必须在项目子目录**外面**。
 *
 * 这是一条硬边界，不是建议：往项目子目录里写日志，会让发布到 GitHub
 * 的仓库里混进结算日的运行数据（批次号、条目数、错误码），而这些数据
 * 本来是留在院内网里的。
 */
export function assertLogDirOutsideProject(logDir: string, projectRoot: string = PROJECT_ROOT): string {
  const dir = resolve(logDir);
  const root = resolve(projectRoot);
  const inside =
    dir === root || dir.startsWith(`${root}/`) || dir.startsWith(`${root}${sep()}`);
  if (inside) {
    throw new WorkflowError(
      'log_dir_invalid',
      `日志目录落在项目子目录内（${dir}），运行期数据不得进发布目录；请改用 ${LOG_DIR_ENV_VAR} 指向项目子目录之外的位置`,
      { log_dir: dir, project_root: root, env_var: LOG_DIR_ENV_VAR },
    );
  }
  return dir;
}

/** 路径分隔符（跨平台：Windows 是 `\`，其余是 `/`）。 */
function sep(): string {
  return process.platform === 'win32' ? '\\' : '/';
}

/** 日志文件名（按日轮转）。 */
export function logFileName(at: Date = new Date()): string {
  const y = at.getUTCFullYear();
  const m = String(at.getUTCMonth() + 1).padStart(2, '0');
  const d = String(at.getUTCDate()).padStart(2, '0');
  return `${LOG_FILE_PREFIX}${y}-${m}-${d}.log`;
}

/** 今天的日志文件全路径。 */
export function resolveLogFile(options: { env?: NodeJS.ProcessEnv; projectRoot?: string; at?: Date } = {}): string {
  const dir = resolveLogDir(options);
  return resolve(dir, logFileName(options.at ?? new Date()));
}

/* ------------------------------------------------------------------ *
 * 落盘口
 * ------------------------------------------------------------------ */

/** 日志落盘口（一行一行地写）。 */
export interface LogSink {
  /** 写一行（**不含**换行符，落盘口自己补）。 */
  write(line: string): void;
  /** 收尾（关文件等）。 */
  close?(): void;
}

/** 内存落盘口（测试与读模型用）。 */
export class MemoryLogSink implements LogSink {
  readonly lines: string[] = [];

  write(line: string): void {
    this.lines.push(line);
  }

  /** 解析成记录（每行都必须能 JSON.parse——这本身就是一条断言）。 */
  records(): LogRecord[] {
    return this.lines.map((line) => JSON.parse(line) as LogRecord);
  }
}

/**
 * 文件落盘口（追加模式，一行一个 JSON 文档）。
 *
 * 用同步写而不是流：结算日的日志量是「一天几十行」，同步写换来的是
 * **写完就落盘**——服务被 kill 时最后几行不会丢在缓冲区里。异步流在
 * 这种量级上带来的吞吐优势用不上，丢日志的风险却实实在在。
 */
export class FileLogSink implements LogSink {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
  }

  write(line: string): void {
    appendFileSync(this.path, `${line}\n`, 'utf8');
  }

  close(): void {
    /* 同步写没有需要 flush 的缓冲。 */
  }
}

/* ------------------------------------------------------------------ *
 * 凭据抹除
 * ------------------------------------------------------------------ */

/** 一次抹除的结果。 */
export interface RedactionResult {
  record: Record<string, unknown>;
  /** 被抹过的字段路径（空数组 = 这一行没有凭据值）。 */
  redacted_fields: string[];
}

/**
 * 抹掉一条记录里所有**凭据值**。
 *
 * 遍历所有字符串值（含数组与嵌套对象），把恰好等于某个凭据值的片段
 * 换成 `***`——与审计落库前用的是**同一道闸**（`redactCredentialValues`），
 * 两边口径不一致就会出现「审计里没有、日志里有」。
 *
 * **凭据来源变量名不受影响**：`credential_source: 'REGIONAL_PLATFORM_TOKEN'`
 * 是名字不是值，抹掉它反而让日志失去意义（事后说不清这批用的哪套凭据）。
 */
export function redactLogRecord(
  record: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): RedactionResult {
  const redacted_fields: string[] = [];

  const walk = (value: unknown, path: string): unknown => {
    if (typeof value === 'string') {
      const scrubbed = redactCredentialValues(value, env);
      if (scrubbed !== value) redacted_fields.push(path);
      return scrubbed;
    }
    if (Array.isArray(value)) {
      return value.map((item, index) => walk(item, `${path}[${index}]`));
    }
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        out[key] = walk(item, path === '' ? key : `${path}.${key}`);
      }
      return out;
    }
    return value;
  };

  const scrubbed = walk(record, '') as Record<string, unknown>;
  return { record: scrubbed, redacted_fields };
}

/* ------------------------------------------------------------------ *
 * 日志器
 * ------------------------------------------------------------------ */

/** 日志器配置。 */
export interface StructuredLoggerOptions {
  /** 落盘口。 */
  sink: LogSink;
  /** 时间源（测试可注入固定时钟）。 */
  now?: () => Date;
  /** 环境变量（凭据抹除按这里面的值来）。 */
  env?: NodeJS.ProcessEnv;
  /** 常驻字段（每行都带，例如 `operator` / `service`）。 */
  context?: Record<string, unknown>;
}

/**
 * 结构化日志器。
 *
 * 写一行 = 拼一条 `LogRecord` → 抹凭据值 → 序列化成一行 JSON → 落盘。
 * 抹在**序列化之前**：写出去的行里不可能含凭据值，不是「写出去再擦」。
 */
export class StructuredLogger {
  private readonly sink: LogSink;
  private readonly now: () => Date;
  private readonly env: NodeJS.ProcessEnv;
  private readonly context: Record<string, unknown>;
  private readonly buffer: LogRecord[] = [];

  constructor(options: StructuredLoggerOptions) {
    this.sink = options.sink;
    this.now = options.now ?? (() => new Date());
    this.env = options.env ?? process.env;
    this.context = options.context ?? {};
  }

  /** 写一条（级别与事件名必须在固定词表内，否则报错不静默改写）。 */
  log(level: LogLevel, event: LogEvent, fields: Record<string, unknown> = {}): LogRecord {
    if (!(LOG_LEVELS as readonly string[]).includes(level)) {
      throw new WorkflowError(
        'log_level_unknown',
        `日志级别「${level}」不在固定词表内（${LOG_LEVELS.join(' / ')}）`,
        { level, vocabulary: [...LOG_LEVELS] },
      );
    }
    if (!(LOG_EVENTS as readonly string[]).includes(event)) {
      throw new WorkflowError(
        'log_event_unknown',
        `日志事件「${event}」不在固定词表内（${LOG_EVENTS.join(' / ')}）`,
        { event, vocabulary: [...LOG_EVENTS] },
      );
    }

    const base: Record<string, unknown> = {
      ts: this.now().toISOString(),
      level,
      event,
      batch_no: null,
      step_id: null,
      error_code: null,
      message: '',
      ...this.context,
      ...fields,
    };
    // 固定字段的位置不能被 fields 顶掉：读模型按名字取，缺了就得容错。
    base.ts = this.now().toISOString();
    base.level = level;
    base.event = event;
    if (base.batch_no === undefined) base.batch_no = null;
    if (base.step_id === undefined) base.step_id = null;
    if (base.error_code === undefined) base.error_code = null;
    if (typeof base.message !== 'string') base.message = String(base.message ?? '');

    const { record, redacted_fields } = redactLogRecord(base, this.env);
    if (redacted_fields.length > 0) record['redacted_fields'] = redacted_fields;

    const typed = record as unknown as LogRecord;
    this.buffer.push(typed);
    this.sink.write(JSON.stringify(typed));
    return typed;
  }

  info(event: LogEvent, fields: Record<string, unknown> = {}): LogRecord {
    return this.log('info', event, fields);
  }

  warn(event: LogEvent, fields: Record<string, unknown> = {}): LogRecord {
    return this.log('warn', event, fields);
  }

  error(event: LogEvent, fields: Record<string, unknown> = {}): LogRecord {
    return this.log('error', event, fields);
  }

  debug(event: LogEvent, fields: Record<string, unknown> = {}): LogRecord {
    return this.log('debug', event, fields);
  }

  /** 已经写出去的记录（内存副本）。 */
  records(): LogRecord[] {
    return [...this.buffer];
  }

  /** 收尾。 */
  close(): void {
    this.sink.close?.();
  }
}
