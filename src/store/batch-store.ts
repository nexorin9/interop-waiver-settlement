/**
 * 存储①：批次状态落库（`batches` 表）。
 *
 * ## 这张表记什么
 *
 * `step_traces` / `audit` 记的是**执行事实**（只增不改）；
 * `idempotency_claims` 记的是**资源占用**（可改）；
 * `batches` 记的是**批次当前状态**——「这批现在算什么、接下来该谁动手」。
 *
 * 结算日最常见的一句话是「这批到底卡在谁那儿」：医保办看到核对表有差异，
 * 财务科还没签；授权被撤了；平台只受理了一部分。批次状态与挂起原因就是
 * 回答这句话的地方，而且它必须落在**固定词表**里——否则「停住了」这三个
 * 字没法统计，也没法派单。
 *
 * ## 状态是投影，迁移是事实
 *
 * `batches.status` 可以随状态机推进而 UPDATE（它记的是「现在」），
 * 但每一次迁移都会往 `audit` 追加一条 `batch_state_changed`（记的是
 * 「怎么变成这样的」）。所以：状态可以被覆盖，**迁移过程不会被抹掉**。
 *
 * ## 为什么应用层也要校验词表
 *
 * 数据库层的 CHECK 约束是**最后一道保险**（绕过应用的一次脚本导入照样被
 * 拒）；应用层校验是为了**报错时说人话**——「status『已完事』不在词表内」
 * 比一句 `CHECK constraint failed` 有用得多。两条都留着：应用层给可读的
 * 报错与固定错误码，数据库层保证「谁都绕不过去」。
 */
import type { DatabaseSync } from 'node:sqlite';

import { WorkflowError } from '../workflow/errors.ts';
import type { BatchState, BatchStateRecord, BatchStateSink } from '../workflow/batch-state.ts';
import {
  BATCH_STATUS_VOCABULARY,
  CONFIRMATION_STATUS_VOCABULARY,
  HOLD_REASON_VOCABULARY,
  WRITEBACK_STATUS_VOCABULARY,
} from './schema.ts';

/** 落库上下文。 */
export interface BatchStoreContext {
  /** 经办人（落进 `operator`，留痕要知道是谁经手的）。 */
  operator: string;
  /** 时间源（测试可注入固定时钟）。 */
  now?: () => Date;
}

/** `batches` 表的一行。 */
export interface BatchStateRow {
  batch_no: string;
  status: BatchState;
  hold_reason: string | null;
  hold_reason_zh: string | null;
  writeback_status: string;
  confirmation_status: string;
  catalog_version: string | null;
  idempotency_key: string | null;
  receipt_no: string | null;
  source_file: string | null;
  last_run_id: string | null;
  operator: string;
  created_at: string;
  updated_at: string;
}

function toNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

/**
 * 批次状态落库（`batches` 表）。
 *
 * 写侧只有 `recordBatchState`（推进状态）与两个读模型；**没有**删除方法——
 * 批次记录随结算日累积保留，删了就没法回溯「这批当时为什么挂起」。
 */
export class SqliteBatchStore implements BatchStateSink {
  private readonly db: DatabaseSync;
  private readonly operator: string;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, context: BatchStoreContext) {
    this.db = db;
    this.operator = context.operator;
    this.now = context.now ?? (() => new Date());
  }

  /** 底层库句柄（只给只读查询与测试用）。 */
  get rawDatabase(): DatabaseSync {
    return this.db;
  }

  /**
   * 记一次批次状态（新增或推进）。
   *
   * 同一批次重复写是**正常的**——状态机每推进一步写一次。要紧的是：
   * 写入的值必须落在固定词表内，词表外的值在这里就被拒掉（并报固定错误码
   * `invalid_batch_state`），数据库层的 CHECK 约束再兜一道。
   */
  recordBatchState(record: BatchStateRecord): void {
    this.assertVocabulary(record);
    const at = this.timestamp();
    this.db
      .prepare(
        `INSERT INTO batches (
           batch_no, status, hold_reason, hold_reason_zh,
           writeback_status, confirmation_status,
           catalog_version, source_file, last_run_id,
           operator, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(batch_no) DO UPDATE SET
           status              = excluded.status,
           hold_reason         = excluded.hold_reason,
           hold_reason_zh      = excluded.hold_reason_zh,
           writeback_status    = excluded.writeback_status,
           confirmation_status = excluded.confirmation_status,
           catalog_version     = COALESCE(excluded.catalog_version, batches.catalog_version),
           source_file         = COALESCE(excluded.source_file, batches.source_file),
           last_run_id         = COALESCE(excluded.last_run_id, batches.last_run_id),
           operator            = excluded.operator,
           updated_at          = excluded.updated_at`,
      )
      .run(
        record.batch_no,
        record.status,
        record.hold_reason,
        record.hold_reason_zh,
        record.writeback_status ?? 'not_started',
        record.confirmation_status ?? 'not_required',
        record.catalog_version,
        record.source_file,
        record.last_run_id,
        this.operator,
        at,
        at,
      );
  }

  /** 某个批次的当前状态（没有这批返回 null）。 */
  getBatch(batch_no: string): BatchStateRow | null {
    const row = this.db
      .prepare('SELECT * FROM batches WHERE batch_no = ?')
      .get(batch_no) as Record<string, unknown> | undefined;
    return row === undefined ? null : mapBatchRow(row);
  }

  /** 全部批次（按最近更新排序）。 */
  listBatches(): BatchStateRow[] {
    const rows = this.db
      .prepare('SELECT * FROM batches ORDER BY updated_at DESC, batch_no')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => mapBatchRow(row));
  }

  /** 某个状态下的批次（实时工作台的批次列表按状态筛选用）。 */
  listBatchesByStatus(status: BatchState): BatchStateRow[] {
    const rows = this.db
      .prepare('SELECT * FROM batches WHERE status = ? ORDER BY updated_at DESC, batch_no')
      .all(status) as Array<Record<string, unknown>>;
    return rows.map((row) => mapBatchRow(row));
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

  /**
   * 词表校验：把「哪个字段的值不合法」逐条列出来。
   *
   * 报错要指名到**字段 + 值 + 合法取值范围**——信息科看到这句就知道是
   * 哪一段代码写错了状态，而不是「数据库出错了」。
   */
  private assertVocabulary(record: BatchStateRecord): void {
    const problems: string[] = [];
    if (!(BATCH_STATUS_VOCABULARY as readonly string[]).includes(record.status)) {
      problems.push(`status「${record.status}」不在批次状态词表内`);
    }
    if (record.hold_reason !== null && !(HOLD_REASON_VOCABULARY as readonly string[]).includes(record.hold_reason)) {
      problems.push(`hold_reason「${record.hold_reason}」不在挂起原因词表内`);
    }
    if (
      record.writeback_status !== null &&
      !(WRITEBACK_STATUS_VOCABULARY as readonly string[]).includes(record.writeback_status)
    ) {
      problems.push(`writeback_status「${record.writeback_status}」不在回写状态词表内`);
    }
    if (
      record.confirmation_status !== null &&
      !(CONFIRMATION_STATUS_VOCABULARY as readonly string[]).includes(record.confirmation_status)
    ) {
      problems.push(`confirmation_status「${record.confirmation_status}」不在确认状态词表内`);
    }
    if (problems.length === 0) return;
    throw new WorkflowError(
      'invalid_batch_state',
      `批次状态拒绝写入：${problems.join('；')}`,
      {
        batch_no: record.batch_no,
        problems,
        batch_status_vocabulary: [...BATCH_STATUS_VOCABULARY],
        hold_reason_vocabulary: [...HOLD_REASON_VOCABULARY],
        writeback_status_vocabulary: [...WRITEBACK_STATUS_VOCABULARY],
        confirmation_status_vocabulary: [...CONFIRMATION_STATUS_VOCABULARY],
      },
    );
  }
}

/**
 * `batches` 行 → 结构化对象。
 *
 * 与 `sqlite-store.ts` 的行映射同一个写法：映射只有一处，读模型与写入层
 * 不会各解释一次。
 */
export function mapBatchRow(row: Record<string, unknown>): BatchStateRow {
  return {
    batch_no: String(row.batch_no),
    status: String(row.status) as BatchState,
    hold_reason: toNullableString(row.hold_reason),
    hold_reason_zh: toNullableString(row.hold_reason_zh),
    writeback_status: String(row.writeback_status),
    confirmation_status: String(row.confirmation_status),
    catalog_version: toNullableString(row.catalog_version),
    idempotency_key: toNullableString(row.idempotency_key),
    receipt_no: toNullableString(row.receipt_no),
    source_file: toNullableString(row.source_file),
    last_run_id: toNullableString(row.last_run_id),
    operator: String(row.operator),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}
