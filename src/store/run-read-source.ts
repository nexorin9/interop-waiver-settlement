/**
 * 存储读侧：SQLite 上的 keyset 分页数据来源（流程引擎⑩）。
 *
 * ## 为什么 keyset 要下推到 SQL
 *
 * `OFFSET n` 在实时页上是错的（批次持续新增，翻页会重复或漏行），
 * 而且 `OFFSET 10000` 还得先把前面一万行扫一遍。用 keyset 谓词下推到
 * SQL，索引可以直接从游标处开始扫：
 *
 * ```sql
 * WHERE started_at < :before
 *    OR (started_at = :before AND run_id < :before_id)
 * ORDER BY started_at DESC, run_id DESC
 * LIMIT :limit
 * ```
 *
 * 时间戳相同时用 `run_id` 兜底——脚本批量投递时同一毫秒落两批很常见，
 * 只按时间戳切页会在那一刻重行或漏行。
 *
 * ## 与内存来源的分工
 *
 * 同一份样例数据分别走 SQLite 与内存两套来源，页内容必须**逐字段相等**
 * （`tests/workflow/runs.test.ts` 的对拍测试）。这两套实现一旦分叉，
 * 就会出现「换台机器跑，列表就少一行」这种事——核对表上少一行就是少一笔。
 */
import type { DatabaseSync } from 'node:sqlite';

import type { BatchState } from '../workflow/batch-state.ts';
import type { ErrorCode } from '../workflow/errors.ts';
import type { RunStatus, StepTrace } from '../workflow/engine.ts';
import type { BatchRow, KeysetCursor, RunReadSource, RunRow } from '../workflow/runs.ts';

import { mapStepTraceRow } from './sqlite-store.ts';

/** 运行行（库里那一行的原始字段）。 */
interface RunRecordRow {
  run_id: string;
  batch_no: string;
  file_path: string;
  started_at: string;
}

/** `run_finished` 事件行（运行状态与结束时间从这里来）。 */
interface FinishedRow {
  run_id: string;
  status: string | null;
  error_code: string | null;
  at: string;
}

/** 批次聚合行。 */
interface BatchAggregateRow {
  batch_no: string;
  last_activity_at: string;
  run_count: number;
}

/**
 * SQLite 上的运行态读来源。
 *
 * **只读**：这个类不提供任何写入方法，轨迹与审计「只增不改」的纪律
 * 在这里不受影响（读模型永远不改数据）。
 */
export class SqliteRunReadSource implements RunReadSource {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  listRunRows(
    cursor: KeysetCursor | null,
    limit: number,
    batch_no?: string | null,
  ): RunRow[] {
    const params: unknown[] = [];
    const conditions: string[] = [];
    if (cursor !== null) {
      conditions.push('(started_at < ?) OR (started_at = ? AND run_id < ?)');
      params.push(cursor.before, cursor.before, cursor.before_id);
    }
    // 批次过滤下推到 SQL：先筛再分页，不能取满一页再筛（会把页掏空）。
    if (batch_no !== undefined && batch_no !== null) {
      conditions.push('batch_no = ?');
      params.push(batch_no);
    }
    const predicate = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT run_id, batch_no, file_path, started_at
           FROM runs
           ${predicate}
          ORDER BY started_at DESC, run_id DESC
          LIMIT ?`,
      )
      .all(...params) as RunRecordRow[];
    if (rows.length === 0) return [];

    const runIds = rows.map((row) => row.run_id);
    const steps = this.loadSteps(runIds);
    const finished = this.loadFinished(runIds);

    return rows.map((row) => {
      const finish = finished.get(row.run_id);
      const rowSteps = steps.get(row.run_id) ?? [];
      // 错误码口径与内存来源一致：先看运行结束事件，没有再看失败/超时那一步。
      const failedTrace = rowSteps.find((trace) => trace.status === 'failed');
      const timeoutTrace = rowSteps.find((trace) => trace.status === 'timeout');
      const status = (finish?.status as RunStatus | undefined) ?? 'running';
      const errorCode =
        (finish?.error_code as ErrorCode | undefined) ??
        failedTrace?.error_code ??
        timeoutTrace?.error_code ??
        null;
      return {
        run_id: row.run_id,
        batch_no: row.batch_no,
        file_path: row.file_path,
        started_at: row.started_at,
        finished_at: finish?.at ?? null,
        status,
        error_code: errorCode,
        steps: rowSteps,
      };
    });
  }

  listBatchRows(cursor: KeysetCursor | null, limit: number): BatchRow[] {
    const params: unknown[] = [];
    let predicate = '';
    if (cursor !== null) {
      predicate = 'WHERE (last_activity_at < ?) OR (last_activity_at = ? AND batch_no < ?)';
      params.push(cursor.before, cursor.before, cursor.before_id);
    }
    params.push(limit);

    // 先按批次号聚合出「最近活动时间 + 轮次」，再在聚合结果上做 keyset。
    // 聚合在子查询里做，谓词才能作用在聚合键上。
    const aggregates = this.db
      .prepare(
        `SELECT batch_no, last_activity_at, run_count FROM (
           SELECT batch_no,
                  MAX(started_at) AS last_activity_at,
                  COUNT(*)        AS run_count
             FROM runs
            GROUP BY batch_no
         ) AS aggregated
         ${predicate}
         ORDER BY last_activity_at DESC, batch_no DESC
         LIMIT ?`,
      )
      .all(...params) as BatchAggregateRow[];
    if (aggregates.length === 0) return [];

    const batchNos = aggregates.map((row) => row.batch_no);
    const latestRuns = this.loadLatestRuns(batchNos);
    const states = this.loadLatestBatchStates(batchNos);

    return aggregates.map((aggregate) => {
      const latest = latestRuns.get(aggregate.batch_no);
      if (!latest) {
        // 聚合行来自 runs 表，最新一轮一定存在；不存在说明库被并发改坏了。
        throw new Error(`批次 ${aggregate.batch_no} 的运行行查不到（聚合与明细不一致）`);
      }
      return {
        batch_no: aggregate.batch_no,
        last_activity_at: aggregate.last_activity_at,
        run_count: Number(aggregate.run_count),
        batch_state: (states.get(aggregate.batch_no) as BatchState | undefined) ?? null,
        latest_run: latest,
      };
    });
  }

  hasBatch(batch_no: string): boolean {
    const row = this.db.prepare('SELECT 1 AS hit FROM runs WHERE batch_no = ? LIMIT 1').get(batch_no);
    return row !== undefined;
  }

  getRunRow(run_id: string): RunRow | null {
    const row = this.db
      .prepare('SELECT run_id, batch_no, file_path, started_at FROM runs WHERE run_id = ?')
      .get(run_id) as RunRecordRow | undefined;
    if (row === undefined) return null;

    const steps = this.loadSteps([run_id]).get(run_id) ?? [];
    const finish = this.loadFinished([run_id]).get(run_id);
    const failedTrace = steps.find((trace) => trace.status === 'failed');
    const timeoutTrace = steps.find((trace) => trace.status === 'timeout');
    return {
      run_id: row.run_id,
      batch_no: row.batch_no,
      file_path: row.file_path,
      started_at: row.started_at,
      finished_at: finish?.at ?? null,
      status: (finish?.status as RunStatus | undefined) ?? 'running',
      error_code:
        (finish?.error_code as ErrorCode | undefined) ??
        failedTrace?.error_code ??
        timeoutTrace?.error_code ??
        null,
      steps,
    };
  }

  /* ---------------------------------------------------------------- *
   * 内部
   * ---------------------------------------------------------------- */

  /** 一次取回一批运行的步骤轨迹（避免逐行查库）。 */
  private loadSteps(runIds: readonly string[]): Map<string, StepTrace[]> {
    const grouped = new Map<string, StepTrace[]>();
    if (runIds.length === 0) return grouped;
    const placeholders = runIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT * FROM step_traces
          WHERE run_id IN (${placeholders})
          ORDER BY run_id, seq`,
      )
      .all(...runIds) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const trace = mapStepTraceRow(row);
      const bucket = grouped.get(trace.run_id) ?? [];
      bucket.push(trace);
      grouped.set(trace.run_id, bucket);
    }
    return grouped;
  }

  /** 一次取回一批运行的结束事件（运行状态与结束时间）。 */
  private loadFinished(runIds: readonly string[]): Map<string, FinishedRow> {
    const finished = new Map<string, FinishedRow>();
    if (runIds.length === 0) return finished;
    const placeholders = runIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT run_id, status, error_code, at
           FROM audit
          WHERE kind = 'run_finished' AND run_id IN (${placeholders})
          ORDER BY id`,
      )
      .all(...runIds) as FinishedRow[];
    for (const row of rows) finished.set(row.run_id, row);
    return finished;
  }

  /** 一批批次各自最新一轮运行（同一毫秒落两批时按 run_id 兜底）。 */
  private loadLatestRuns(batchNos: readonly string[]): Map<string, RunRow> {
    const latest = new Map<string, RunRow>();
    if (batchNos.length === 0) return latest;
    const placeholders = batchNos.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT run_id, batch_no, file_path, started_at FROM (
           SELECT run_id, batch_no, file_path, started_at,
                  ROW_NUMBER() OVER (
                    PARTITION BY batch_no
                    ORDER BY started_at DESC, run_id DESC
                  ) AS rn
             FROM runs
            WHERE batch_no IN (${placeholders})
         ) WHERE rn = 1`,
      )
      .all(...batchNos) as RunRecordRow[];

    const runIds = rows.map((row) => row.run_id);
    const steps = this.loadSteps(runIds);
    const finished = this.loadFinished(runIds);
    for (const row of rows) {
      const finish = finished.get(row.run_id);
      const rowSteps = steps.get(row.run_id) ?? [];
      const failedTrace = rowSteps.find((trace) => trace.status === 'failed');
      const timeoutTrace = rowSteps.find((trace) => trace.status === 'timeout');
      latest.set(row.batch_no, {
        run_id: row.run_id,
        batch_no: row.batch_no,
        file_path: row.file_path,
        started_at: row.started_at,
        finished_at: finish?.at ?? null,
        status: (finish?.status as RunStatus | undefined) ?? 'running',
        error_code:
          (finish?.error_code as ErrorCode | undefined) ??
          failedTrace?.error_code ??
          timeoutTrace?.error_code ??
          null,
        steps: rowSteps,
      });
    }
    return latest;
  }

  /**
   * 一批批次各自的最新状态机迁移。
   *
   * 状态迁移事件挂在运行上（`batch_state_changed`），所以要先按批次号捞
   * 出来，再按追加顺序取最后一条。
   */
  private loadLatestBatchStates(batchNos: readonly string[]): Map<string, BatchState> {
    const states = new Map<string, BatchState>();
    if (batchNos.length === 0) return states;
    const placeholders = batchNos.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT batch_no, status FROM audit
          WHERE kind = 'batch_state_changed' AND batch_no IN (${placeholders})
          ORDER BY id`,
      )
      .all(...batchNos) as Array<{ batch_no: string; status: string | null }>;
    for (const row of rows) {
      if (row.status === null) continue;
      states.set(row.batch_no, row.status as BatchState);
    }
    return states;
  }
}
