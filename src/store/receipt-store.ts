/**
 * 存储·回执：回执信封与逐条受理状态的 SQLite 落库实现（流程引擎⑧）。
 *
 * 这两张表与 `step_traces` / `audit` 的性质**不同**：
 *
 * - `step_traces` / `audit` 是**举证链**，只增不改（数据库层触发器直接拒绝
 *   改与删）；
 * - `settlement_receipts` / `settlement_receipt_items` 是**结算事实的当前状态**：
 *   同一条明细的受理结论可以被同一份回执的重放覆盖，但**永不删除**——
 *   「已受理条不回滚」这条纪律落到存储层，就是这个表没有 delete 口子、
 *   也没有任何路径会抹掉一条 `accepted` 的行。
 *
 * 「已受理不回滚」还有一层更硬的保证：`accepted` 的行**只能被同一份回执的
 * 重放覆盖成同一个值**——因为覆盖用的还是平台给的 `rejected[]`，平台没把
 * 这条列进驳回明细，它就一直是 `accepted`。本院没有任何代码路径能自己把
 * 一条已受理的明细改成驳回。
 */
import type { DatabaseSync } from 'node:sqlite';

import {
  type ReceiptContext,
  type ReceiptItemStatus,
  type ReceiptRecord,
  type ReceiptVerification,
  type SettlementReceiptEnvelope,
  type SettlementReceiptStore,
} from '../workflow/receipt.ts';
import type { ErrorCode } from '../workflow/errors.ts';

function toNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

/**
 * 回执与逐条受理状态的 SQLite 存储。
 *
 * 与内存实现的判定口径完全一致；差别只有一处——**落库**：常驻服务重启、
 * 运维 CLI 另起进程、结算日换机器，回执与逐条状态都还在。
 */
export class SqliteSettlementReceiptStore implements SettlementReceiptStore {
  private readonly db: DatabaseSync;
  private readonly operator: string | null;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, options: { operator?: string | null; now?: () => Date } = {}) {
    this.db = db;
    this.operator = options.operator ?? null;
    this.now = options.now ?? (() => new Date());
  }

  /** 底层库句柄（只给测试做只读核对用）。 */
  get rawDatabase(): DatabaseSync {
    return this.db;
  }

  async recordReceipt(
    envelope: SettlementReceiptEnvelope,
    verification: ReceiptVerification,
    context: ReceiptContext = {},
  ): Promise<ReceiptRecord> {
    const receiptNo = envelope.receipt_no.trim();
    const recordedAt = this.now().toISOString();
    const catalogVersion = context.catalog_version ?? '';

    this.db
      .prepare(
        `INSERT INTO settlement_receipts (
           batch_no, catalog_version, idempotency_key, receipt_no, verdict, error_code,
           submitted_count, accepted_count, rejected_count, operator, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (idempotency_key, receipt_no) DO UPDATE SET
           verdict = excluded.verdict,
           error_code = excluded.error_code,
           submitted_count = excluded.submitted_count,
           accepted_count = excluded.accepted_count,
           rejected_count = excluded.rejected_count`,
      )
      .run(
        verification.batch_no,
        catalogVersion,
        verification.idempotency_key,
        receiptNo,
        verification.verdict,
        verification.error_code,
        verification.submitted_count,
        verification.accepted_count,
        verification.rejected_count,
        context.operator ?? this.operator,
        recordedAt,
      );

    const upsertItem = this.db.prepare(
      `INSERT INTO settlement_receipt_items (
         batch_no, catalog_version, idempotency_key, receipt_no, case_id,
         status, reason_code, reason_zh, reason_code_raw, source_line_no, recorded_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (idempotency_key, receipt_no, case_id) DO UPDATE SET
         status = excluded.status,
         reason_code = excluded.reason_code,
         reason_zh = excluded.reason_zh,
         reason_code_raw = excluded.reason_code_raw,
         source_line_no = excluded.source_line_no`,
    );
    for (const item of verification.items) {
      upsertItem.run(
        verification.batch_no,
        catalogVersion,
        verification.idempotency_key,
        receiptNo,
        item.case_id,
        item.status,
        item.reason_code,
        item.reason_zh,
        item.reason_code_raw,
        item.source_line_no,
        recordedAt,
      );
    }

    return {
      batch_no: verification.batch_no,
      catalog_version: catalogVersion,
      idempotency_key: verification.idempotency_key,
      receipt_no: receiptNo,
      verdict: verification.verdict,
      error_code: verification.error_code,
      submitted_count: verification.submitted_count,
      accepted_count: verification.accepted_count,
      rejected_count: verification.rejected_count,
      items: verification.items.map((item) => ({ ...item })),
      operator: context.operator ?? this.operator,
      recorded_at: recordedAt,
    };
  }

  async findByKey(idempotency_key: string): Promise<ReceiptRecord | null> {
    const row = this.db
      .prepare(
        `SELECT batch_no, catalog_version, idempotency_key, receipt_no, verdict, error_code,
                submitted_count, accepted_count, rejected_count, operator, recorded_at
           FROM settlement_receipts
          WHERE idempotency_key = ?
          ORDER BY recorded_at DESC, id DESC
          LIMIT 1`,
      )
      .get(idempotency_key) as Record<string, unknown> | undefined;
    if (!row) return null;
    const record = this.toRecord(row);
    record.items = await this.listItemsByReceipt(record.idempotency_key, record.receipt_no);
    return record;
  }

  async listByBatch(batch_no: string): Promise<ReceiptRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT batch_no, catalog_version, idempotency_key, receipt_no, verdict, error_code,
                submitted_count, accepted_count, rejected_count, operator, recorded_at
           FROM settlement_receipts
          WHERE batch_no = ?
          ORDER BY recorded_at, id`,
      )
      .all(batch_no) as Array<Record<string, unknown>>;
    const records: ReceiptRecord[] = [];
    for (const row of rows) {
      const record = this.toRecord(row);
      record.items = await this.listItemsByReceipt(record.idempotency_key, record.receipt_no);
      records.push(record);
    }
    return records;
  }

  async listItems(batch_no: string): Promise<ReceiptItemStatus[]> {
    const rows = this.db
      .prepare(
        `SELECT case_id, status, reason_code, reason_zh, reason_code_raw, source_line_no
           FROM settlement_receipt_items
          WHERE batch_no = ?
          ORDER BY id`,
      )
      .all(batch_no) as Array<Record<string, unknown>>;
    return rows.map((row) => this.toItem(row));
  }

  /** 某一份回执下的逐条状态。 */
  async listItemsByReceipt(
    idempotency_key: string,
    receipt_no: string,
  ): Promise<ReceiptItemStatus[]> {
    const rows = this.db
      .prepare(
        `SELECT case_id, status, reason_code, reason_zh, reason_code_raw, source_line_no
           FROM settlement_receipt_items
          WHERE idempotency_key = ? AND receipt_no = ?
          ORDER BY id`,
      )
      .all(idempotency_key, receipt_no) as Array<Record<string, unknown>>;
    return rows.map((row) => this.toItem(row));
  }

  private toRecord(row: Record<string, unknown>): ReceiptRecord {
    return {
      batch_no: String(row.batch_no),
      catalog_version: String(row.catalog_version ?? ''),
      idempotency_key: String(row.idempotency_key),
      receipt_no: String(row.receipt_no),
      verdict: String(row.verdict) as ReceiptRecord['verdict'],
      error_code: toNullableString(row.error_code) as ErrorCode | null,
      submitted_count: Number(row.submitted_count),
      accepted_count: Number(row.accepted_count),
      rejected_count: Number(row.rejected_count),
      items: [],
      operator: toNullableString(row.operator),
      recorded_at: String(row.recorded_at),
    };
  }

  private toItem(row: Record<string, unknown>): ReceiptItemStatus {
    return {
      case_id: String(row.case_id),
      status: String(row.status) as ReceiptItemStatus['status'],
      reason_code: toNullableString(row.reason_code) as ReceiptItemStatus['reason_code'],
      reason_zh: toNullableString(row.reason_zh),
      reason_code_raw: toNullableString(row.reason_code_raw),
      source_line_no:
        row.source_line_no === null || row.source_line_no === undefined
          ? null
          : Number(row.source_line_no),
    };
  }
}
