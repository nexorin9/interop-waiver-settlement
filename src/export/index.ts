/**
 * 导出层对外出口：《互认减免核对表》CSV 与 xlsx 两版。
 *
 * 三块：
 *   · `ledger.ts` —— 内部结构、列顺序、金额口径、确认状态、筛选口径；
 *   · `csv.ts` / `xlsx.ts` —— 两版写入器（**同一份内部结构**出发）；
 *   · `zip-writer.ts` / `xlsx-writer.ts` —— 零依赖的容器与工作簿写入。
 *
 * 实时页的核对表页与「按当前筛选导出」共用 `applyLedgerFilter`：
 * 屏幕上是哪几条，导出的就是哪几条。
 */
export {
  CONFIRMATION_STATUS_LABELS_ZH,
  EMPTY_LEDGER_FILTER,
  LEDGER_COLUMN_SPECS,
  MISSING_AMOUNT_TEXT,
  VERDICTS_REQUIRING_CONFIRMATION,
  applyLedgerFilter,
  buildLedgerRow,
  buildLedgerTable,
  deriveConfirmationStatus,
  describeLedgerFilter,
  formatAmountCents,
  formatLineNo,
  formatSheetAmount,
  guardFormulaText,
  ledgerCellText,
  ledgerCellValue,
  ledgerRawText,
  summarizeLedger,
  type BuildLedgerOptions,
  type ConfirmationStatus,
  type LedgerColumnSpec,
  type LedgerEntry,
  type LedgerFilter,
  type LedgerRow,
  type LedgerTable,
} from './ledger.ts';

export { UTF8_BOM, csvCell, parseCsv, toCsv, writeCsvFile } from './csv.ts';

export { LEDGER_SHEET_NAME, toXlsx, writeXlsxFile } from './xlsx.ts';

export { crc32, zip, type ZipEntry } from './zip-writer.ts';

export { buildWorkbook, indexToColumn, type CellValue, type ColumnKind, type SheetColumnSpec, type WorkbookSheetSpec } from './xlsx-writer.ts';
