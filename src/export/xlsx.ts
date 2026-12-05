/**
 * 《互认减免核对表》xlsx 版。
 *
 * 这一版的定位是**给财务科做账**：金额列存的是数值（不是文本），显示格式
 * `#,##0.00` 让它在 Excel 里显示成「1,234.50」，表头加粗、首行冻结、
 * 表头行自带筛选——财务科打开就能按结论或目录版本筛，不用问信息科。
 *
 * 与 CSV 版**同源**：两版都从 `LedgerTable` 出发，列序、列数、行序完全
 * 一致，差别只在「写进文件的方式」。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { ledgerCellValue, type LedgerTable } from './ledger.ts';
import { buildWorkbook, type SheetColumnSpec } from './xlsx-writer.ts';

/** 核对表的工作表名。 */
export const LEDGER_SHEET_NAME = '互认减免核对表';

/** 列定义 → 写入器要的列规格。 */
function toSheetColumns(
  columns: readonly { header: string; width: number; kind?: 'text' | 'amount' | 'integer' }[],
): SheetColumnSpec[] {
  return columns.map((column) => ({
    header: column.header,
    width: column.width,
    kind: column.kind ?? 'text',
  }));
}

/**
 * 把核对表渲染成 xlsx（返回 ZIP 字节）。
 *
 * 同一份表格内容 → 同一串字节（工作簿不写修改时间），所以两版导出可以
 * 靠哈希互相印证。
 */
export function toXlsx(table: LedgerTable, options: { sheetName?: string } = {}): Buffer {
  const rows = table.rows.map((row) =>
    table.columns.map((column) => ledgerCellValue(row, column)),
  );
  return buildWorkbook({
    name: options.sheetName ?? LEDGER_SHEET_NAME,
    columns: toSheetColumns(table.columns),
    rows,
    freezeHeader: true,
    autoFilter: true,
  });
}

/** 把核对表写成 xlsx 文件。 */
export function writeXlsxFile(
  path: string,
  table: LedgerTable,
  options: { sheetName?: string } = {},
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, toXlsx(table, options));
}
