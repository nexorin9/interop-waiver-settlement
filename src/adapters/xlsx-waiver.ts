/**
 * 区域平台互认减免明细 —— 文件投递适配器（xlsx / GB18030 文本载荷）。
 *
 * 这是本产品最脏的一条取数路：区域平台把同一个明细表用不同方式发出来，
 * 有时是真 xlsx，有时是「扩展名写着 xlsx、内容其实是 GB18030 编码的
 * 制表符文本」的老式导出。两种都得能读，且**必须告诉用户实际用的是哪种
 * 编码**——医保办看到满屏乱码时，分不清是平台导出有问题还是本院读错了，
 * 排查就从对账吵架变成查文件。
 *
 * 三种脏数据的处置口径（这三条是本文件的立身之本）：
 *  - 单行脏行 → 只挂起这一条，同批其余条目照跑；
 *  - 缺列 → 整批口径不成立，整批挂起并**指名缺哪一列**；
 *  - 合并单元格 → 按合并区间回落到左上角，来源行号不丢。
 */
import { readFileSync } from 'node:fs';
import { cellValue, readWorkbook, type SheetGrid } from './ooxml.ts';
import { looksLikeZip } from './zip.ts';
import {
  buildAliasIndex,
  FIELD_LABELS_ZH,
  isAmountField,
  matchHeaderCell,
  REQUIRED_INBOUND_FIELDS,
} from './column-map.ts';
import {
  parseAmountToCents,
  splitEvidenceText,
  type WaiverRecord,
} from './waiver-record.ts';
import {
  buildReconcileAliasIndex,
  normalizeReconcileKey,
  type ReconcileItemKey,
} from '../rules/payment-items.ts';

export type SourceKind = 'ooxml' | 'text';

export interface BatchReadResult {
  /** 实际读取时使用的编码：ooxml / utf-8 / gb18030。 */
  encoding: string;
  source_kind: SourceKind;
  /** 表头所在行号（1 起始），找不到则为 null。 */
  header_row: number | null;
  /**
   * 数据起始行号（= 表头行号 + 1）；表头未识别时为 null。
   *
   * 「多表头」是这个字段存在的理由：平台的导出常带标题行与分组行，
   * 表头行可能落在第 3 行甚至更靠后。记录的 `source_line_no` 一律是
   * **文件里的绝对行号**——医保办拿着核对表回原始文件里翻，第几行就得
   * 是第几行，不能是「第几条数据」。
   */
  data_start_row: number | null;
  batch_no: string | null;
  records: WaiverRecord[];
  /** 整批级挂起原因（缺列等口径问题）；非 null 时 records 为空。 */
  batch_held: { reason: string } | null;
  notes: string[];
}

interface SourceGrid {
  get(row: number, col: number): { value: string; filled: boolean };
  maxRow: number;
  maxCol: number;
}

interface HeaderMapping {
  row: number;
  /** 列号 → 内部字段名。 */
  byColumn: Map<number, string>;
  /** 内部字段名 → 列号。 */
  byField: Map<string, number>;
  matchedFields: string[];
  missingFields: string[];
}

/** 读一个批次文件，返回归一后的条目与挂起信息。 */
export function readWaiverBatch(filePath: string): BatchReadResult {
  const bytes = readFileSync(filePath);
  const notes: string[] = [];

  if (looksLikeZip(bytes)) {
    const workbook = readWorkbook(bytes);
    const grid: SourceGrid = {
      get: (row, col) => cellValue(workbook, row, col),
      maxRow: workbook.maxRow,
      maxCol: workbook.maxCol,
    };
    return buildResult(grid, 'ooxml', notes);
  }

  // 不是 ZIP：老式平台导出把「制表符 / 逗号分隔的文本」直接命名成 .xlsx。
  const { text, encoding } = decodeTextPayload(bytes);
  notes.push(`文件不是 OOXML 容器，按文本载荷解析，实际编码 ${encoding}`);
  const grid = gridFromText(text);
  return buildResult(grid, 'text', notes, encoding);
}

/** UTF-8 严格解码失败则回退 GB18030；返回实际用上的编码。 */
export function decodeTextPayload(bytes: Buffer): { text: string; encoding: string } {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf-8' };
  } catch {
    return { text: new TextDecoder('gb18030').decode(bytes), encoding: 'gb18030' };
  }
}

function buildResult(
  grid: SourceGrid,
  sourceKind: SourceKind,
  notes: string[],
  encodingOverride?: string,
): BatchReadResult {
  const encoding = encodingOverride ?? (sourceKind === 'ooxml' ? 'ooxml' : 'utf-8');
  const header = locateHeader(grid);

  if (!header) {
    return {
      encoding,
      source_kind: sourceKind,
      header_row: null,
      data_start_row: null,
      batch_no: null,
      records: [],
      batch_held: { reason: '整批挂起：表头行未找到（未识别出互认减免明细的列名）' },
      notes,
    };
  }

  if (header.missingFields.length > 0) {
    const names = header.missingFields.map((f) => `「${FIELD_LABELS_ZH[f] ?? f}」`).join('、');
    return {
      encoding,
      source_kind: sourceKind,
      header_row: header.row,
      data_start_row: header.row + 1,
      batch_no: null,
      records: [],
      batch_held: { reason: `整批挂起：入站表缺列 ${names}（批次口径不成立，须向平台补齐后重投）` },
      notes,
    };
  }

  const records: WaiverRecord[] = [];
  let batchNo: string | null = null;

  // 结算清单的支付分项区（金额合计 / 医保统筹基金支付 / 补充医疗保险支付 /
  // 医疗救助支付 / 个人负担 / 其他支付 / 个人支付）：**文件里带了才取**。
  // 平台有的批次带这几列（那批的结算清单侧一并下发），有的不带——不带就是
  // 「整块未取到」，判定内核此时不表态（R5 勾稽不参与），而不是按 0 算一遍
  // 「平的」。
  const settlementColumns = locateSettlementColumns(grid, header.row, header.byColumn);

  for (let row = header.row + 1; row <= grid.maxRow; row += 1) {
    const record = buildRecord(grid, header, row, encoding, settlementColumns);
    if (!record) continue;
    if (!batchNo && record.batch_no) batchNo = record.batch_no;
    records.push(record);
  }

  return {
    encoding,
    source_kind: sourceKind,
    header_row: header.row,
    data_start_row: header.row + 1,
    batch_no: batchNo,
    records,
    batch_held: null,
    notes,
  };
}

/**
 * 表头行 = 前若干行里「认出的列名最多」的那一行。
 *
 * 平台导出的表头常不在第一行：上面可能有标题行（"区域平台检查检验结果互认
 * 减免明细"）与分组行（"结算批次与互认项目" / "金额（元）"）。认列最多的
 * 那一行才是表头——分组行里的字碰巧也能认出一两个列名，所以不能只看
 * 「认出的列全不全」，得看「认出的列多不多」。
 *
 * 扫描**不提前收手**：一份文件里若先出现一行只盖住必填列的表头、后面又出现
 * 一行盖住更多列的真表头（平台把两行表头拼着发是常事），提前收手会把后一行
 * 丢掉，「重新检查情形码 / 重新检查证据」这两列就认不出来。
 */
export function locateHeader(grid: { get: SourceGrid['get']; maxRow: number; maxCol: number }): HeaderMapping | null {
  const aliasIndex = buildAliasIndex();
  const scanLimit = Math.min(grid.maxRow, 10);
  let best: HeaderMapping | null = null;

  for (let row = 1; row <= scanLimit; row += 1) {
    const byColumn = new Map<number, string>();
    const byField = new Map<string, number>();
    for (let col = 0; col <= grid.maxCol; col += 1) {
      const { value } = grid.get(row, col);
      if (!value) continue;
      const field = matchHeaderCell(value, aliasIndex);
      if (!field || byField.has(field)) continue;
      byColumn.set(col, field);
      byField.set(field, col);
    }
    if (byField.size === 0) continue;
    if (!best || byField.size > best.matchedFields.length) {
      const missingFields = REQUIRED_INBOUND_FIELDS.filter((f) => !byField.has(f));
      best = { row, byColumn, byField, matchedFields: [...byField.keys()], missingFields };
    }
  }
  return best;
}

/**
 * 找出表头行里的「结算支付分项」列（列号 → 恒等式项内部键）。
 *
 * 认列用的是 `src/rules/payment-items.ts` 那张别名表（判定内核⑤与⑦
 * 共用的同一张）——平台这次叫「医保统筹基金支付」、下次叫「统筹基金支付」，
 * 到这里都归一成 `fund_payment`。**已入站字段占用的列不重复认**。
 *
 * 文件里一列都没有 → 返回空表 → 记录上的 `payment_breakdown` 留空
 * （整块未取到）。
 */
function locateSettlementColumns(
  grid: SourceGrid,
  headerRow: number,
  claimed: Map<number, string>,
): Map<ReconcileItemKey, number> {
  const index = buildReconcileAliasIndex();
  const found = new Map<ReconcileItemKey, number>();
  for (let col = 0; col <= grid.maxCol; col += 1) {
    if (claimed.has(col)) continue;
    const { value } = grid.get(headerRow, col);
    if (!value) continue;
    const key = index.get(normalizeReconcileKey(value));
    if (key === undefined) continue;
    if (found.has(key)) continue; // 同一项出现多列：取第一列（入站顺序即优先级）
    found.set(key, col);
  }
  return found;
}

function buildRecord(
  grid: { get: SourceGrid['get'] },
  header: HeaderMapping,
  row: number,
  encoding: string,
  settlementColumns: Map<ReconcileItemKey, number>,
): WaiverRecord | null {
  const values = new Map<string, string>();
  let anyValue = false;
  for (const [col, field] of header.byColumn) {
    const { value, filled } = grid.get(row, col);
    values.set(field, value);
    if (value) anyValue = true;
    if (filled) values.set(`${field}__filled`, '1');
  }
  if (!anyValue) return null; // 整行空白：平台导出里常见的空行，直接跳过

  const record: WaiverRecord = {
    case_id: `CASE-L${String(row).padStart(4, '0')}`,
    batch_no: text(values.get('batch_no')),
    institution_code: text(values.get('institution_code')),
    project_code: text(values.get('project_code')),
    project_name: text(values.get('project_name')),
    patient_ref: text(values.get('patient_ref')),
    catalog_version: text(values.get('catalog_version')),
    original_amount: null,
    waiver_amount: null,
    payable_amount: null,
    basis_clause: null,
    source_line_no: row,
    source_encoding: encoding,
    // 来源形态：这一行是从区域平台交付文件里读出来的。
    // 归一之后仍留着它——事后看核对表上的差异，才知道该去问平台还是问院内。
    source_shape: 'xlsx_file_drop',
    row_status: 'ok',
    held_reason: null,
    // 第十九条情形码与留痕证据：平台交付里自带这两列，一并归一进记录。
    // 不接这两列的后果很具体——带情形码的行会被当成普通互认减免继续按
    // 第二十八条复算，把合法的重新检查收费判成「本院多收了钱」。
    refuse_reason_code: text(values.get('refuse_reason_code')),
    refuse_evidence: splitEvidenceText(values.get('refuse_evidence')),
    // 结算支付分项：文件里带了这几列才填；没带就是「整块未取到」（缺省 undefined）。
    payment_breakdown: readPaymentBreakdown(grid, row, settlementColumns),
  };

  const held: string[] = [];
  for (const field of REQUIRED_INBOUND_FIELDS) {
    const label = FIELD_LABELS_ZH[field] ?? field;
    const raw = values.get(field);
    if (raw === undefined || raw === null || raw.trim() === '') {
      held.push(`缺「${label}」`);
      continue;
    }
    if (isAmountField(field)) {
      const cents = parseAmountToCents(raw);
      if (cents === null) {
        held.push(`「${label}」不是合法金额（${raw}）`);
        continue;
      }
      if (field === 'original_amount') record.original_amount = cents;
      else if (field === 'waiver_amount') record.waiver_amount = cents;
      else if (field === 'payable_amount') record.payable_amount = cents;
    }
  }

  if (held.length > 0) {
    record.row_status = 'held';
    record.held_reason = held.join('；');
  }
  return record;
}

function text(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * 读一行的结算支付分项（内部键 → 分）。
 *
 * **三种状态分得很清**（与 `WaiverRecord.payment_breakdown` 的约定一致）：
 *
 *   · 文件里没有支付分项列 → 返回 `undefined`（整块未取到，判定内核不表态）；
 *   · 列在、格子空或不是合法金额 → 该项记 `null`（**未报**，不是 0）；
 *   · 列在、格子有值 → 该项记「分」。
 *
 * 一格空就把整条记成 0，是勾稽里最贵的一类错：恒等式两边看起来刚好相等，
 * 「勾稽通过」——报缺被当成合规，一笔不平的单子就这么过了系统。
 */
function readPaymentBreakdown(
  grid: { get: SourceGrid['get'] },
  row: number,
  settlementColumns: Map<ReconcileItemKey, number>,
): Record<string, number | null> | undefined {
  if (settlementColumns.size === 0) return undefined;
  const breakdown: Record<string, number | null> = {};
  for (const [key, col] of settlementColumns) {
    const { value } = grid.get(row, col);
    breakdown[key] = parseAmountToCents(value);
  }
  return breakdown;
}

/** 文本载荷 → 网格（无合并单元格，按制表符或逗号分隔）。 */
function gridFromText(text: string): SourceGrid {
  const lines = text.split(/\r\n|\n|\r/);
  const rows: string[][] = [];
  let delimiter = '\t';
  for (const line of lines) {
    if (line.trim() === '') {
      rows.push([]);
      continue;
    }
    const cells = line.split(delimiter);
    // 表头行多半是第一行非空行：先按制表符切，若只切出 1 段再试逗号。
    if (cells.length === 1) {
      const byComma = line.split(',');
      if (byComma.length > 1) {
        delimiter = ',';
        rows.push(byComma);
        continue;
      }
    }
    rows.push(cells);
  }
  let maxRow = 0;
  let maxCol = 0;
  rows.forEach((cells, index) => {
    if (cells.length > 0) maxRow = index + 1;
    if (cells.length - 1 > maxCol) maxCol = cells.length - 1;
  });
  return {
    get(row, col) {
      const cells = rows[row - 1];
      if (!cells) return { value: '', filled: false };
      return { value: cells[col] ?? '', filled: false };
    },
    maxRow,
    maxCol,
  };
}
