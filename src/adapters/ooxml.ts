/**
 * OOXML 工作簿读取：把 xlsx 还原成「行 × 列」的网格与合并单元格区间。
 *
 * 医保平台下发的减免明细是真正的 xlsx（OOXML）：工作表在
 * xl/worksheets/sheetN.xml，字符串在 xl/sharedStrings.xml，合并单元格在
 * <mergeCells> 里。医保办最烦的两件事——表头分两行、机构编码一列合并着几行——
 * 都要靠这里的行号与合并区间还原，不能靠猜。
 */
import { readZipEntries } from './zip.ts';
import { child, children, parseXml, textContent, type XmlNode } from './xml.ts';

export interface SheetCell {
  row: number;
  col: number;
  value: string;
}

export interface MergeRange {
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

export interface SheetGrid {
  cells: Map<string, SheetCell>;
  merges: MergeRange[];
  maxRow: number;
  maxCol: number;
  sheetName: string;
}

export class WorkbookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkbookError';
  }
}

/** 列字母 → 0 起始列号（A=0，Z=25，AA=26）。 */
export function columnToIndex(letters: string): number {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** 0 起始列号 → 列字母。 */
export function indexToColumn(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** 单元格引用（A1）→ { row, col }。 */
export function parseCellRef(ref: string): { row: number; col: number } {
  const m = /^([A-Za-z]+)(\d+)$/.exec(ref);
  if (!m) throw new WorkbookError(`bad_cell_ref: 无法解析单元格引用 ${ref}`);
  return { row: Number.parseInt(m[2], 10), col: columnToIndex(m[1].toUpperCase()) };
}

export function cellKey(row: number, col: number): string {
  return `${row}:${col}`;
}

export function readWorkbook(buf: Buffer): SheetGrid {
  const entries = readZipEntries(buf);
  const sheetPath = pickSheetPath(entries);
  if (!sheetPath) throw new WorkbookError('workbook_has_no_sheet: 工作簿里没有工作表');
  const sheetXml = entries.get(sheetPath);
  if (!sheetXml) throw new WorkbookError(`workbook_sheet_missing: ${sheetPath}`);

  const sharedStrings = readSharedStrings(entries.get('xl/sharedStrings.xml'));
  const sheet = rootElement(parseXml(sheetXml.toString('utf8')), 'worksheet');
  const sheetData = child(sheet, 'sheetData');
  if (!sheetData) throw new WorkbookError('workbook_sheet_has_no_data: 工作表没有 sheetData');

  const cells = new Map<string, SheetCell>();
  let maxRow = 0;
  let maxCol = 0;
  let rowCursor = 0;

  for (const rowNode of children(sheetData, 'row')) {
    const rowNumber = rowNode.attrs.r ? Number.parseInt(rowNode.attrs.r, 10) : rowCursor + 1;
    rowCursor = rowNumber;
    for (const c of children(rowNode, 'c')) {
      const ref = c.attrs.r;
      if (!ref) continue;
      const { row, col } = parseCellRef(ref);
      const value = readCellValue(c, sharedStrings);
      if (value === '') continue;
      cells.set(cellKey(row, col), { row, col, value });
      if (row > maxRow) maxRow = row;
      if (col > maxCol) maxCol = col;
    }
  }

  const merges = readMerges(sheet);
  for (const m of merges) {
    if (m.r2 > maxRow) maxRow = m.r2;
    if (m.c2 > maxCol) maxCol = m.c2;
  }

  return { cells, merges, maxRow, maxCol, sheetName: sheetPath };
}

function pickSheetPath(entries: Map<string, Buffer>): string | undefined {
  if (entries.has('xl/worksheets/sheet1.xml')) return 'xl/worksheets/sheet1.xml';
  const candidates = [...entries.keys()]
    .filter((k) => k.startsWith('xl/worksheets/') && k.endsWith('.xml'))
    .sort();
  return candidates[0];
}

function readSharedStrings(buf: Buffer | undefined): string[] {
  if (!buf) return [];
  const sst = rootElement(parseXml(buf.toString('utf8')), 'sst');
  return children(sst, 'si').map((si) => textContent(si));
}

/** 取文档里的根元素（XML 声明与注释不构成元素）。 */
function rootElement(doc: XmlNode, name: string): XmlNode {
  if (doc.name === name) return doc;
  for (const c of doc.children) {
    if (c.name === name) return c;
  }
  throw new WorkbookError(`workbook_part_missing: 找不到 ${name} 元素`);
}

function readCellValue(cellNode: XmlNode, sharedStrings: string[]): string {
  const type = cellNode.attrs.t ?? 'n';
  if (type === 'inlineStr') {
    const inline = child(cellNode, 'is');
    return inline ? textContent(inline).trim() : '';
  }
  const v = child(cellNode, 'v');
  const raw = v ? textContent(v) : '';
  if (type === 's') {
    const idx = Number.parseInt(raw, 10);
    return Number.isFinite(idx) ? (sharedStrings[idx] ?? '') : '';
  }
  if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
  return raw.trim();
}

function readMerges(sheet: XmlNode): MergeRange[] {
  const mergeCells = child(sheet, 'mergeCells');
  if (!mergeCells) return [];
  return children(mergeCells, 'mergeCell')
    .map((m) => m.attrs.ref ?? '')
    .filter((ref) => ref.includes(':'))
    .map((ref) => {
      const [a, b] = ref.split(':');
      const start = parseCellRef(a);
      const end = parseCellRef(b);
      return { r1: start.row, c1: start.col, r2: end.row, c2: end.col };
    });
}

/**
 * 取单元格值；空值时按合并区间回落到左上角的值。
 * 机构编码一列合并着好几行时，下面的行在文件里是空的——不回落就等于
 * 把「没填」当成「真没有」，这正是孤儿记录要避免的误判。
 */
export function cellValue(grid: SheetGrid, row: number, col: number): { value: string; filled: boolean } {
  const direct = grid.cells.get(cellKey(row, col));
  if (direct) return { value: direct.value, filled: false };
  for (const m of grid.merges) {
    if (row >= m.r1 && row <= m.r2 && col >= m.c1 && col <= m.c2) {
      const anchor = grid.cells.get(cellKey(m.r1, m.c1));
      if (anchor) return { value: anchor.value, filled: true };
    }
  }
  return { value: '', filled: false };
}
