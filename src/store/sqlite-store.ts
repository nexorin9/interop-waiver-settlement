/**
 * 存储①（流程引擎⑤）：只增不改的 SQLite 落库实现。
 *
 * 这一层是「写入层」：引擎只管调用 `append*`，**没有 update / delete 可调**。
 * 这是应用层的第一道保险；数据库层的第二道保险在 `schema.ts`——四个
 * BEFORE UPDATE / BEFORE DELETE 触发器直接 RAISE(ABORT)。两道保险各管一件事：
 *
 * - 应用层挡住「产品代码自己改写轨迹」；
 * - 数据库层挡住「有人绕过产品代码直接改库」（运维脚本、手工 SQL、导错库）。
 *
 * 落库的每条轨迹与审计行都带三样东西：
 *
 * - **操作人**（`operator`）：谁跑的这次核对；
 * - **时间**（`recorded_at`）：什么时候追加的；
 * - **凭据来源变量名**（`credential_source`）：这一步用哪套凭据跑的
 *   （`REGIONAL_PLATFORM_TOKEN` 这样的**名字**，不含值）。
 */
import type { DatabaseSync } from 'node:sqlite';

import { credentialSourceFor, redactCredentialValues } from './credentials.ts';
import type { RunEvent, RunStart, RunStore, RunSummary, StepTrace } from '../workflow/engine.ts';

/** 落库上下文的可选项。 */
export interface StoreAuditContext {
  /** 操作人（经办人标识）。留痕必须知道是谁跑的。 */
  operator: string;
  /** 时间源（测试可注入固定时钟）。 */
  now?: () => Date;
  /** 凭据来源解析（默认按动作词表取环境变量名）。 */
  credentialSourceFor?: (actionKind: string) => string;
}

/** 落库后的步骤轨迹行（比内存轨迹多三个留痕字段）。 */
export interface StepTraceRow extends StepTrace {
  operator: string;
  credential_source: string;
  recorded_at: string;
}

/** 落库后的审计行（比内存事件多三个留痕字段）。 */
export interface AuditEventRow extends RunEvent {
  operator: string;
  credential_source: string;
  recorded_at: string;
}

function toNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function toBooleanOrNull(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  return Number(value) !== 0;
}

/**
 * 步骤轨迹行 → 结构化对象。
 *
 * 抽成模块级函数是为了让读模型（`run-read-source.ts`）与写入层**共用同一份
 * 映射**：轨迹行怎么解释只有一处，两边各写一份迟早会对不上。
 */
export function mapStepTraceRow(row: Record<string, unknown>): StepTraceRow {
  let output: unknown = null;
  const rawOutput = row.output;
  if (typeof rawOutput === 'string' && rawOutput.length > 0) {
    try {
      output = JSON.parse(rawOutput);
    } catch {
      output = null;
    }
  }
  return {
    seq: Number(row.seq),
    run_id: String(row.run_id),
    batch_no: String(row.batch_no),
    step_id: String(row.step_id),
    step_name: toNullableString(row.step_name),
    action_kind: String(row.action_kind) as StepTrace['action_kind'],
    status: String(row.status) as StepTrace['status'],
    condition_raw: toNullableString(row.condition_raw),
    condition_result: toBooleanOrNull(row.condition_result),
    condition_reason: toNullableString(row.condition_reason),
    started_at: String(row.started_at),
    finished_at: String(row.finished_at),
    duration_ms: Number(row.duration_ms),
    error_code: toNullableString(row.error_code) as StepTrace['error_code'],
    error_message: toNullableString(row.error_message),
    output,
    operator: String(row.operator),
    credential_source: String(row.credential_source ?? 'none'),
    recorded_at: String(row.recorded_at),
  };
}

/**
 * 审计行 → 结构化对象（与 `mapStepTraceRow` 同理由抽出来共用）。
 */
export function mapAuditRow(row: Record<string, unknown>): AuditEventRow {
  let payload: unknown = undefined;
  const rawPayload = row.payload;
  if (typeof rawPayload === 'string' && rawPayload.length > 0) {
    try {
      payload = JSON.parse(rawPayload);
    } catch {
      payload = undefined;
    }
  }
  return {
    seq: Number(row.seq),
    run_id: String(row.run_id ?? ''),
    batch_no: String(row.batch_no ?? ''),
    at: String(row.at),
    kind: String(row.kind) as AuditEventRow['kind'],
    step_id: toNullableString(row.step_id),
    status: toNullableString(row.status),
    error_code: toNullableString(row.error_code) as AuditEventRow['error_code'],
    message: toNullableString(row.message),
    operator: String(row.operator),
    credential_source: String(row.credential_source ?? 'none'),
    recorded_at: String(row.recorded_at),
    payload,
  };
}

/**
 * 只增不改的 SQLite 运行存储。
 *
 * 公开方法只有 `append*` 与若干 `list*` 读模型——**没有** update / delete /
 * remove 之类的方法可调（`tests/store/append-only.test.ts` 对方法名做穷举断言）。
 */
export class SqliteRunStore implements RunStore {
  private readonly db: DatabaseSync;
  private readonly operator: string;
  private readonly now: () => Date;
  private readonly credentialSource: (actionKind: string) => string;

  constructor(db: DatabaseSync, context: StoreAuditContext) {
    this.db = db;
    this.operator = context.operator;
    this.now = context.now ?? (() => new Date());
    this.credentialSource = context.credentialSourceFor ?? credentialSourceFor;
  }

  /**
   * 底层库句柄。
   *
   * 只给**只读查询**与测试用（测试要亲自发一条 UPDATE / DELETE 来证明数据库
   * 层真的会拒绝）。业务写入请走 `append*` 方法。
   */
  get rawDatabase(): DatabaseSync {
    return this.db;
  }

  /* ---------------------------------------------------------------- *
   * 写（只有追加）
   * ---------------------------------------------------------------- */

  appendRunStart(record: RunStart): void {
    const at = this.timestamp();
    this.db
      .prepare(
        `INSERT INTO runs (run_id, batch_no, file_path, started_at, operator, credential_source, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.run_id,
        record.batch_no,
        record.file_path,
        record.started_at,
        this.clean(this.operator),
        this.clean(this.credentialSource('run')),
        at,
      );
  }

  appendStepTrace(trace: StepTrace): void {
    const at = this.timestamp();
    this.db
      .prepare(
        `INSERT INTO step_traces (
           seq, run_id, batch_no, step_id, step_name, action_kind, status,
           condition_raw, condition_result, condition_reason,
           started_at, finished_at, duration_ms, error_code, error_message, output,
           operator, credential_source, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        trace.seq,
        trace.run_id,
        trace.batch_no,
        trace.step_id,
        toNullableString(trace.step_name),
        trace.action_kind,
        trace.status,
        toNullableString(trace.condition_raw),
        trace.condition_result === null || trace.condition_result === undefined
          ? null
          : trace.condition_result
            ? 1
            : 0,
        toNullableString(trace.condition_reason),
        trace.started_at,
        trace.finished_at,
        trace.duration_ms,
        toNullableString(trace.error_code),
        this.clean(toNullableString(trace.error_message)),
        trace.output === null || trace.output === undefined ? null : JSON.stringify(trace.output),
        this.clean(this.operator),
        this.clean(this.credentialSource(trace.action_kind)),
        at,
      );
  }

  appendEvent(event: RunEvent): void {
    const at = this.timestamp();
    // 步骤事件带动作类型：审计要能说清「这一步用的是哪套凭据」。
    // 运行级事件（run_started / run_finished）本身不碰凭据，记 none。
    const actionKind = toNullableString(event.action_kind);
    this.db
      .prepare(
        `INSERT INTO audit (
           seq, run_id, batch_no, at, kind, action, action_kind, step_id, status, error_code, message,
           operator, credential_source, recorded_at, payload
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.seq,
        event.run_id,
        event.batch_no,
        event.at,
        event.kind,
        null,
        actionKind,
        toNullableString(event.step_id),
        toNullableString(event.status),
        toNullableString(event.error_code),
        this.clean(toNullableString(event.message)),
        this.clean(this.operator),
        this.clean(this.credentialSource(actionKind ?? event.kind)),
        at,
        // 结构化载荷（批次状态迁移 / 双人确认记录）：事后要能按字段查，
        // 不能只剩一句中文说明。
        event.payload === undefined || event.payload === null
          ? null
          : this.clean(JSON.stringify(event.payload)),
      );
  }

  /* ---------------------------------------------------------------- *
   * 读模型
   * ---------------------------------------------------------------- */

  listRuns(): RunSummary[] {
    const runRows = this.db
      .prepare('SELECT run_id, batch_no, file_path, started_at FROM runs ORDER BY started_at, run_id')
      .all() as Array<{
      run_id: string;
      batch_no: string;
      file_path: string;
      started_at: string;
    }>;

    return runRows.map((row) => {
      const traces = this.listStepTraces(row.run_id);
      const events = this.listEvents(row.run_id);
      const finished = [...events].reverse().find((event) => event.kind === 'run_finished');
      const failedTrace = traces.find((trace) => trace.status === 'failed');
      const timeoutTrace = traces.find((trace) => trace.status === 'timeout');
      const skipped = traces.filter((trace) => trace.status === 'skipped');
      return {
        run_id: row.run_id,
        batch_no: row.batch_no,
        file_path: row.file_path,
        status: (finished?.status as RunSummary['status'] | undefined) ?? 'running',
        started_at: row.started_at,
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

  listStepTraces(run_id: string): StepTraceRow[] {
    const rows = this.db
      .prepare('SELECT * FROM step_traces WHERE run_id = ? ORDER BY id')
      .all(run_id) as Array<Record<string, unknown>>;
    return rows.map((row) => this.toStepTraceRow(row));
  }

  listEvents(run_id: string): AuditEventRow[] {
    const rows = this.db
      .prepare('SELECT * FROM audit WHERE run_id = ? ORDER BY id')
      .all(run_id) as Array<Record<string, unknown>>;
    return rows.map((row) => this.toAuditRow(row));
  }

  /** 关库（服务退出或运维命令收尾时调用）。 */
  close(): void {
    this.db.close();
  }

  /* ---------------------------------------------------------------- *
   * 内部
   * ---------------------------------------------------------------- */

  private timestamp(): string {
    return this.now().toISOString();
  }

  /** 落库前的兜底：凭据值不进库。 */
  private clean(text: string | null): string | null {
    if (text === null) return null;
    return redactCredentialValues(text);
  }

  private toStepTraceRow(row: Record<string, unknown>): StepTraceRow {
    return mapStepTraceRow(row);
  }

  private toAuditRow(row: Record<string, unknown>): AuditEventRow {
    return mapAuditRow(row);
  }
}
