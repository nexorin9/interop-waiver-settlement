/**
 * 《互认减免核对表》CSV 版。
 *
 * CSV 这一版的定位是**贴进邮件与工单**：医保办查完一条差异，要把它连同
 * 依据条款号、原文行号一起发给平台或本院科室，粘贴出去不能串行、不能
 * 乱码、不能被 Excel 当成公式执行。
 *
 * 三条纪律：
 *
 *  1. **带 UTF-8 BOM**。Windows 上的 Excel 打开无 BOM 的 UTF-8 CSV 会按
 *     本地编码（GBK）猜，中文列名全变乱码——这是院内最常见的「导出完
 *     打开是乱码」。BOM 是 Excel 认 UTF-8 的信号。
 *  2. **含逗号 / 引号 / 换行的值一律加引号并把 `"` 转义成 `""`**。金额列
 *     带千分位（"1,234.50"）本身含逗号，不转义就会多切出一列。
 *  3. **公式注入防护**（见 `guardFormulaText`）：以 `=` `+` `-` `@` 开头的
 *     文本前置单引号，Excel 打开时按文本呈现而不是执行。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { ledgerCellText, type LedgerTable } from './ledger.ts';

/** UTF-8 BOM（Excel 认 UTF-8 的信号）。 */
export const UTF8_BOM = '\uFEFF';

/** 单个单元格的 CSV 转义。 */
export function csvCell(value: string): string {
  if (/[",\n\r]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/**
 * 把核对表渲染成 CSV 文本（**不含 BOM**）。
 *
 * 行序 = 表的行序；列序 = 表的列序；表头是中文列名。
 */
export function toCsv(table: LedgerTable): string {
  const lines: string[] = [];
  lines.push(table.columns.map((column) => csvCell(column.header)).join(','));
  for (const row of table.rows) {
    lines.push(table.columns.map((column) => csvCell(ledgerCellText(row, column))).join(','));
  }
  return lines.join('\n') + '\n';
}

/**
 * 把核对表写成 CSV 文件（默认带 BOM）。
 *
 * 带 BOM 时先写 BOM 再写内容；不写 BOM 时文件是纯 UTF-8。
 */
export function writeCsvFile(
  path: string,
  table: LedgerTable,
  options: { bom?: boolean } = {},
): void {
  const bom = options.bom === false ? '' : UTF8_BOM;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bom + toCsv(table), 'utf8');
}

/**
 * 解析 CSV 文本（回读用）。
 *
 * 自己写解析器而不是引第三方库：核对表的列里有引号内的逗号与换行，
 * `split(',')` 那种一行切法会把一条记录切成好几列——**表里少一列就是
 * 少一笔钱**，这种解析错误必须自己扛住。
 */
export function parseCsv(text: string): string[][] {
  const source = text.startsWith(UTF8_BOM) ? text.slice(UTF8_BOM.length) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      cell += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === ',') {
      row.push(cell);
      cell = '';
      i += 1;
      continue;
    }
    if (ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i += 1;
      continue;
    }
    cell += ch;
    i += 1;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}
