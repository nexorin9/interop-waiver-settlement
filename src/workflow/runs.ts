/**
 * 流程引擎⑩：运行态读模型（keyset 分页 + 状态投影）。
 *
 * ## 为什么必须是 keyset，不能是 offset
 *
 * 实时页每隔几秒就刷新一次批次列表，而批次是**持续新增**的：结算日一个上午
 * 就能进十几批。用 `OFFSET n` 分页时，第 2 页的起点会随新批次插入而整体
 * 后移——用户看着列表刷新，某一页会**重复出现上一批已经看过的行**，或者
 * **漏掉一行刚到的批次**。keyset 把游标钉在「上一页最后一行」上（时间戳 +
 * 行 id 两元组），翻页结果与新增批次**无关**：不重复、不漏行。
 *
 * 源产品对应实现：`<relay crate>/src/api/workflows.rs:26-27` 的
 * `DEFAULT_RUN_LIMIT = 20` / `MAX_RUN_LIMIT = 100`，`:131-207` 的运行历史
 * 处理器（keyset 一页 + `next` 游标 + 多取一行判断还有没有下一页），
 * `:254-267` 的行投影（status / current_step / execution_trace / error_code）。
 * 这里的形状与它一致：游标两元组必须成对、`limit` 有上下界、多取一行判断
 * `has_more`、下一页游标取本页最后一行。
 *
 * ## 三层分工
 *
 * - **本文件（读模型）**：分页参数怎么校验、游标怎么解释、一页怎么拼、
 *   投影成什么形状——**与存储无关**。
 * - **数据来源**（`RunReadSource` 的两个实现）：SQLite 一套（SQL 里做
 *   keyset）、内存一套（数组里做 keyset）。两者语义必须一致，由
 *   `tests/workflow/runs.test.ts` 的对拍测试守住。
 * - **接口层**（`src/api/`）：把读模型挂成 `GET /api/v1/batches` 与
 *   `GET /api/v1/batches/{batch_no}/runs`。
 *
 * ## 投影口径
 *
 * 一条运行对外只给四样最要紧的东西：**跑到哪一步了**（`status` +
 * `current_step`）、**每一步发生了什么**（`trace`）、**出错没有、出的是
 * 什么码**（`error_code`）。实时页靠这四样就能把「这批卡在哪、为什么卡」
 * 说清楚，不用去翻日志。
 */
import type { BatchState } from './batch-state.ts';
import { type ErrorCode, invalidPagination } from './errors.ts';
import type { RunStatus, RunStore, RunSummary, StepTrace } from './engine.ts';

/* ------------------------------------------------------------------ *
 * 常量（与源侧同值）
 * ------------------------------------------------------------------ */

/** 默认页大小。 */
export const DEFAULT_RUN_LIMIT = 20;

/** 页大小上限：一次最多要 100 条，再多就该缩小筛选条件而不是加大页。 */
export const MAX_RUN_LIMIT = 100;

/* ------------------------------------------------------------------ *
 * 查询与游标
 * ------------------------------------------------------------------ */

/** keyset 游标：时间戳 + 行 id 两元组（缺一不可）。 */
export interface KeysetCursor {
  /** 上一页最后一行的排序时间（ISO 时间戳）。 */
  before: string;
  /** 上一页最后一行的行 id（运行的 run_id / 批次的 batch_no）。 */
  before_id: string;
}

/** 校验过的分页参数。 */
export interface PageQuery {
  /** 游标；null 表示第一页。 */
  cursor: KeysetCursor | null;
  /** 页大小（1–100）。 */
  limit: number;
}

/**
 * 解析并校验分页参数。
 *
 * 拒掉的情形（都是**调用方**的错，不是服务的错）：
 *
 * - `limit` 不是整数或不在 1–100；
 * - `before` 与 `before_id` 只给了其一（游标必须成对）。
 *
 * 报错一律用固定码 `invalid_pagination`，`details.reason` 说明是哪一种。
 */
export function parsePageQuery(raw: Record<string, string | undefined>): PageQuery {
  const rawLimit = raw['limit'];
  let limit = DEFAULT_RUN_LIMIT;
  if (rawLimit !== undefined && rawLimit !== '') {
    const text = rawLimit.trim();
    if (!/^\d+$/.test(text)) {
      throw invalidPagination(
        'limit_out_of_range',
        `limit 必须是 1–${MAX_RUN_LIMIT} 的整数，收到「${rawLimit}」`,
        { limit: rawLimit, min: 1, max: MAX_RUN_LIMIT },
      );
    }
    limit = Number.parseInt(text, 10);
    if (limit < 1 || limit > MAX_RUN_LIMIT) {
      throw invalidPagination(
        'limit_out_of_range',
        `limit 必须是 1–${MAX_RUN_LIMIT} 的整数，收到 ${limit}`,
        { limit, min: 1, max: MAX_RUN_LIMIT },
      );
    }
  }

  const before = (raw['before'] ?? '').trim();
  const beforeId = (raw['before_id'] ?? '').trim();
  const hasBefore = before !== '';
  const hasBeforeId = beforeId !== '';
  if (hasBefore !== hasBeforeId) {
    throw invalidPagination(
      'cursor_not_paired',
      'before 与 before_id 必须成对出现（只给其一就会指错位置，漏行或重行）',
      { before: hasBefore ? before : null, before_id: hasBeforeId ? beforeId : null },
    );
  }
  if (!hasBefore) return { cursor: null, limit };

  const parsed = Date.parse(before);
  if (!Number.isFinite(parsed)) {
    throw invalidPagination('cursor_unparsable', `before 不是可解析的时间戳：「${before}」`, {
      before,
    });
  }
  // 归一化成毫秒精度的 ISO 串：库里存的就是这个格式，字符串比较才对得上。
  return {
    cursor: { before: new Date(parsed).toISOString(), before_id: beforeId },
    limit,
  };
}

/* ------------------------------------------------------------------ *
 * 数据来源
 * ------------------------------------------------------------------ */

/** 一次运行的原始行（来源侧给什么就是什么，投影在读模型里做）。 */
export interface RunRow {
  run_id: string;
  batch_no: string;
  file_path: string;
  started_at: string;
  finished_at: string | null;
  status: RunStatus;
  error_code: ErrorCode | null;
  steps: StepTrace[];
}

/** 一个批次的原始行。 */
export interface BatchRow {
  batch_no: string;
  /** 排序时间：该批最近一次运行开始的时间。 */
  last_activity_at: string;
  /** 该批一共跑过几轮。 */
  run_count: number;
  /**
   * 批次状态机的最新状态（来自 `batch_state_changed` 审计事件）。
   * 没有这一类事件时为 null，由读模型按运行状态兜底。
   */
  batch_state: BatchState | null;
  /** 该批最新一轮运行。 */
  latest_run: RunRow;
}

/**
 * 读模型的数据来源。
 *
 * 两个实现（SQLite / 内存）必须给出**同样的行**——对拍测试在
 * `tests/workflow/runs.test.ts` 里逐字段比对。
 */
export interface RunReadSource {
  /**
   * keyset 一页运行行（按 `(started_at, run_id)` 倒序，不多于 limit 条）。
   *
   * `batch_no` 给了就只取这一批的运行——**过滤必须在分页之前做**，
   * 否则会出现「取满一页再筛」把页掏空、翻页漏行的问题。
   */
  listRunRows(cursor: KeysetCursor | null, limit: number, batch_no?: string | null): RunRow[];
  /** keyset 一页批次行（按 `(last_activity_at, batch_no)` 倒序）。 */
  listBatchRows(cursor: KeysetCursor | null, limit: number): BatchRow[];
  /** 批次号存不存在（404 判定用）。 */
  hasBatch(batch_no: string): boolean;
  /**
   * 单轮运行（详情抽屉用）。
   *
   * 不走分页——详情页要的是**这一轮**的完整轨迹，找不到就返回 null，
   * 由接口层转成 404 + 固定码，不猜也不报错。
   */
  getRunRow(run_id: string): RunRow | null;
}

/* ------------------------------------------------------------------ *
 * 投影
 * ------------------------------------------------------------------ */

/** 步骤轨迹投影（界面直接可用，不带内部字段）。 */
export interface StepProjection {
  seq: number;
  step_id: string;
  name: string | null;
  action: string;
  status: string;
  condition: string | null;
  condition_result: boolean | null;
  error_code: ErrorCode | null;
  message: string | null;
  started_at: string;
  finished_at: string;
  duration_ms: number;
}

/** 一次运行的对外投影。 */
export interface RunProjection {
  run_id: string;
  batch_no: string;
  /** 运行状态：running / completed / failed。 */
  status: RunStatus;
  /** 当前走到哪一步（最近一条轨迹的步骤 id）。 */
  current_step: string | null;
  /** 步骤轨迹（只增不改的执行事实）。 */
  trace: StepProjection[];
  /** 出错时的固定错误码；没出错为 null。 */
  error_code: ErrorCode | null;
  started_at: string;
  finished_at: string | null;
}

/** 一个批次的对外投影。 */
export interface BatchProjection {
  batch_no: string;
  /** 批次状态（pending / running / held / submitted / receipted / archived / failed）。 */
  status: BatchState;
  /**
   * 批次状态的来源：`batch_state_event` = 状态机迁移事件；
   * `run_status_fallback` = 没有迁移事件，按运行状态兜底。
   */
  state_source: 'batch_state_event' | 'run_status_fallback';
  /** 最新一轮运行的运行状态。 */
  run_status: RunStatus;
  /** 当前走到哪一步。 */
  current_step: string | null;
  /** 最新一轮运行的步骤轨迹。 */
  trace: StepProjection[];
  error_code: ErrorCode | null;
  last_activity_at: string;
  run_count: number;
}

/** 一页：条目 + 下一页游标（null 表示到底了）。 */
export interface ReadPage<T> {
  items: T[];
  next: KeysetCursor | null;
}

/** 步骤轨迹 → 投影。 */
export function projectStep(trace: StepTrace): StepProjection {
  return {
    seq: trace.seq,
    step_id: trace.step_id,
    name: trace.step_name,
    action: trace.action_kind,
    status: trace.status,
    condition: trace.condition_raw,
    condition_result: trace.condition_result,
    error_code: trace.error_code,
    message: trace.error_message,
    started_at: trace.started_at,
    finished_at: trace.finished_at,
    duration_ms: trace.duration_ms,
  };
}

/**
 * 当前步：最近一条轨迹的步骤 id。
 *
 * 轨迹是**步骤跑完才追加**的，所以「最后一条轨迹」= 「刚跑完的那一步」。
 * 一轮运行还没有任何轨迹时为 null（还没开始跑）。
 */
export function currentStepOf(steps: readonly StepTrace[]): string | null {
  if (steps.length === 0) return null;
  return steps[steps.length - 1].step_id;
}

/** 运行行 → 投影。 */
export function projectRun(row: RunRow): RunProjection {
  return {
    run_id: row.run_id,
    batch_no: row.batch_no,
    status: row.status,
    current_step: currentStepOf(row.steps),
    trace: row.steps.map(projectStep),
    error_code: row.error_code,
    started_at: row.started_at,
    finished_at: row.finished_at,
  };
}

/**
 * 批次状态兜底：没有状态机迁移事件时，按运行状态推。
 *
 * - `running` → 还在核对中；
 * - `failed` → 跑不下去；
 * - `completed` → 这一批走完了（归档）。
 *
 * 兜底出来的状态会带 `state_source: 'run_status_fallback'`，界面能看出
 * 「这个状态是推出来的，不是状态机说的」——不拿推断冒充事实。
 */
export function deriveBatchStatus(row: BatchRow): {
  status: BatchState;
  state_source: 'batch_state_event' | 'run_status_fallback';
} {
  if (row.batch_state !== null) {
    return { status: row.batch_state, state_source: 'batch_state_event' };
  }
  const runStatus = row.latest_run.status;
  if (runStatus === 'running') return { status: 'running', state_source: 'run_status_fallback' };
  if (runStatus === 'failed') return { status: 'failed', state_source: 'run_status_fallback' };
  return { status: 'archived', state_source: 'run_status_fallback' };
}

/** 批次行 → 投影。 */
export function projectBatch(row: BatchRow): BatchProjection {
  const { status, state_source } = deriveBatchStatus(row);
  return {
    batch_no: row.batch_no,
    status,
    state_source,
    run_status: row.latest_run.status,
    current_step: currentStepOf(row.latest_run.steps),
    trace: row.latest_run.steps.map(projectStep),
    error_code: row.latest_run.error_code,
    last_activity_at: row.last_activity_at,
    run_count: row.run_count,
  };
}

/* ------------------------------------------------------------------ *
 * 取页
 * ------------------------------------------------------------------ */

/**
 * 取一页运行。
 *
 * 多取一行判断还有没有下一页（源侧同做法）：拿到 `limit + 1` 行说明后面
 * 还有，多出来的**不返回**，只用来决定 `next` 游标给不给。
 */
export function listRunPage(
  source: RunReadSource,
  query: PageQuery,
  batch_no?: string | null,
): ReadPage<RunProjection> {
  const rows = source.listRunRows(query.cursor, query.limit + 1, batch_no ?? null);
  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  const last = page[page.length - 1];
  const next =
    hasMore && last !== undefined
      ? { before: last.started_at, before_id: last.run_id }
      : null;
  return { items: page.map(projectRun), next };
}

/** 取一页批次（排序键换成批次的最近活动时间 + 批次号）。 */
export function listBatchPage(
  source: RunReadSource,
  query: PageQuery,
): ReadPage<BatchProjection> {
  const rows = source.listBatchRows(query.cursor, query.limit + 1);
  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  const last = page[page.length - 1];
  const next =
    hasMore && last !== undefined
      ? { before: last.last_activity_at, before_id: last.batch_no }
      : null;
  return { items: page.map(projectBatch), next };
}

/* ------------------------------------------------------------------ *
 * 单轮运行
 * ------------------------------------------------------------------ */

/**
 * 取单轮运行的投影（详情抽屉用）。
 *
 * 找不到就返回 null——**不报错**：详情抽屉是用户顺手点开的动作，
 * 一条运行刚被清理掉不该把整页打断。接口层把 null 转成 404 + 固定码。
 */
export function getRunProjection(
  source: RunReadSource,
  run_id: string,
): RunProjection | null {
  const row = source.getRunRow(run_id);
  if (row === null) return null;
  return projectRun(row);
}

/* ------------------------------------------------------------------ *
 * 内存来源（无库时用；也是 SQLite 实现的对照基准）
 * ------------------------------------------------------------------ */

/**
 * 基于运行存储的内存来源。
 *
 * 只读、不写：它从 `RunStore` 已有的读接口（`listRuns` / `listStepTraces` /
 * `listEvents`）里把行拼出来，**不新增任何写入路径**——轨迹与审计仍然
 * 只增不改这条纪律不受影响。
 */
export class RunStoreReadSource implements RunReadSource {
  private readonly store: RunStore;

  constructor(store: RunStore) {
    this.store = store;
  }

  listRunRows(
    cursor: KeysetCursor | null,
    limit: number,
    batch_no?: string | null,
  ): RunRow[] {
    const rows = this.store
      .listRuns()
      .filter((summary) => batch_no === undefined || batch_no === null || summary.batch_no === batch_no)
      .map((summary) => this.toRunRow(summary))
      .sort((a, b) => compareKeyset(a.started_at, a.run_id, b.started_at, b.run_id));
    return applyCursor(rows, cursor, limit, (row) => [row.started_at, row.run_id]);
  }

  listBatchRows(cursor: KeysetCursor | null, limit: number): BatchRow[] {
    const rows = this.store.listRuns();
    const byBatch = new Map<string, typeof rows>();
    for (const summary of rows) {
      const bucket = byBatch.get(summary.batch_no) ?? [];
      bucket.push(summary);
      byBatch.set(summary.batch_no, bucket);
    }
    const batchRows: BatchRow[] = [];
    for (const [batchNo, summaries] of byBatch) {
      const sorted = [...summaries].sort((a, b) =>
        compareKeyset(a.started_at, a.run_id, b.started_at, b.run_id),
      );
      const latest = sorted[0];
      const latestRow = this.toRunRow(latest);
      const lastActivity = sorted
        .map((summary) => summary.started_at)
        .sort()
        .at(-1) as string;
      batchRows.push({
        batch_no: batchNo,
        last_activity_at: lastActivity,
        run_count: summaries.length,
        batch_state: this.latestBatchState(batchNo, summaries),
        latest_run: latestRow,
      });
    }
    batchRows.sort((a, b) =>
      compareKeyset(a.last_activity_at, a.batch_no, b.last_activity_at, b.batch_no),
    );
    return applyCursor(batchRows, cursor, limit, (row) => [
      row.last_activity_at,
      row.batch_no,
    ]);
  }

  hasBatch(batch_no: string): boolean {
    return this.store.listRuns().some((summary) => summary.batch_no === batch_no);
  }

  getRunRow(run_id: string): RunRow | null {
    const summary = this.store.listRuns().find((item) => item.run_id === run_id);
    if (summary === undefined) return null;
    return this.toRunRow(summary);
  }

  /** 运行摘要 → 原始运行行（补上步骤轨迹）。 */
  private toRunRow(summary: RunSummary): RunRow {
    return {
      run_id: summary.run_id,
      batch_no: summary.batch_no,
      file_path: summary.file_path,
      started_at: summary.started_at,
      finished_at: summary.finished_at,
      status: summary.status,
      error_code: summary.error_code,
      steps: this.store.listStepTraces(summary.run_id),
    };
  }

  /**
   * 批次状态机的最新状态。
   *
   * 状态迁移事件挂在**运行**上（`batch_state_changed`），所以要把该批
   * 所有运行的事件合起来看，取时间最晚的那一条。
   */
  private latestBatchState(
    batchNo: string,
    summaries: ReadonlyArray<{ run_id: string }>,
  ): BatchState | null {
    let latest: { at: string; status: string } | null = null;
    for (const summary of summaries) {
      for (const event of this.store.listEvents(summary.run_id)) {
        if (event.kind !== 'batch_state_changed') continue;
        if (event.status === null) continue;
        if (latest === null || event.at >= latest.at) {
          latest = { at: event.at, status: event.status };
        }
      }
    }
    if (latest === null) return null;
    return latest.status as BatchState;
  }
}

/* ------------------------------------------------------------------ *
 * keyset 小工具
 * ------------------------------------------------------------------ */

/**
 * keyset 比较：按 (时间戳, 行 id) 倒序比较。
 *
 * 时间戳相同时用行 id 兜底——同一毫秒里落两批（脚本批量投递时很常见）
 * 也不会漏行或重行。
 */
export function compareKeyset(
  timeA: string,
  idA: string,
  timeB: string,
  idB: string,
): number {
  if (timeA !== timeB) return timeA < timeB ? 1 : -1;
  if (idA === idB) return 0;
  return idA < idB ? 1 : -1;
}

/**
 * 按游标切页（内存侧用；SQL 侧在 SQL 里做同样的事）。
 *
 * 游标语义：**严格早于**游标的那一行。等于游标的那一行已经在上一页里，
 * 不能再给一次。
 */
export function applyCursor<T>(
  rows: readonly T[],
  cursor: KeysetCursor | null,
  limit: number,
  keyOf: (row: T) => [string, string],
): T[] {
  const filtered =
    cursor === null
      ? rows
      : rows.filter((row) => {
          const [time, id] = keyOf(row);
          return compareKeyset(time, id, cursor.before, cursor.before_id) > 0;
        });
  return filtered.slice(0, limit);
}
