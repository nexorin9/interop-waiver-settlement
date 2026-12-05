/**
 * 《互认减免核对表》：导出侧的内部结构、列顺序、金额口径与筛选口径。
 *
 * ## 为什么要有这一层
 *
 * 核对表有两版（CSV 贴进邮件与工单、xlsx 给财务科做账），两版**必须逐行
 * 逐列对齐**——屏幕上是一套、导出是另一套，医保办对照时对不上号，整张表就
 * 白做了。所以两版不各写一套取数逻辑：都从**同一份内部结构**（`LedgerRow[]`
 * + `LedgerColumnSpec[]`）出发，差别只在「怎么写进文件」。
 *
 * ## 三条纪律
 *
 *  1. **列顺序只有一处**：`LEDGER_COLUMNS` 派自字段字典
 *     （`src/adapters/column-map.ts`），实时页的表格与本导出共用它。
 *     导出表头用中文列名（`LEDGER_DERIVED_LABELS_ZH` + 字典里的 `label`），
 *     内部字段名留给机器读。
 *  2. **金额内部是「分」的整数**，导出时才转元并按固定两位小数 + 千分位
 *     呈现。医保办在表上看到 `12.300000000000001` 会以为系统算错了——
 *     虽然它没算错，但这一屏的信任就没了。
 *  3. **缺失 ≠ 零**：取不到的金额导出成 `—`，不是 0。目录外项目、缺列、
 *     没报这一类费用——这些是「没拿到」，按 0 参与勾稽等于把报缺当成合规。
 */
import {
  FIELD_LABELS_ZH,
  LEDGER_COLUMNS,
  LEDGER_DERIVED_LABELS_ZH,
  isAmountField,
} from '../adapters/column-map.ts';
import type { WaiverRecord } from '../adapters/waiver-record.ts';
import { VERDICT_LABELS, type Verdict, type VerdictResult } from '../rules/verdict.ts';
import { CONFIRMATION_STATUS_VOCABULARY } from '../store/schema.ts';
import {
  CONFIRMATION_ROLES,
  decideCaseConfirmation,
  type ConfirmationRecord,
  type ConfirmationRole,
} from '../workflow/state.ts';

/** 金额缺失时在核对表里显示的占位（**不是 0**）。 */
export const MISSING_AMOUNT_TEXT = '—';

/**
 * 确认状态（与批次表 `confirmation_status` 同一套固定词表）。
 *
 * 取自存储层的词表而不是另抄一份：批次表用 CHECK 锁着这四个值，
 * 导出侧若自己写一套「待确认 / 已确认」，两处迟早对不上号。
 */
export type ConfirmationStatus = (typeof CONFIRMATION_STATUS_VOCABULARY)[number];

/** 确认状态的中文说法（核对表那一列直接写这个）。 */
export const CONFIRMATION_STATUS_LABELS_ZH: Record<ConfirmationStatus, string> = {
  not_required: '无需确认',
  pending: '待确认',
  confirmed: '已确认',
  rejected: '已驳回',
};

/** 需要人工处置的结论（这两类才要双人确认）。 */
export const VERDICTS_REQUIRING_CONFIRMATION: readonly Verdict[] = ['difference', 'undetermined'];

/** 核对表的一行（导出前的内部结构；金额仍是「分」的整数）。 */
export interface LedgerRow {
  /** 条目编号。 */
  case_id: string;
  /** 机构 H 码。 */
  institution_code: string;
  /** 互认项目编码。 */
  project_code: string;
  /** 居民标识（脱敏）。 */
  patient_ref: string;
  /** 互认目录版本。 */
  catalog_version: string;
  /** 目录原价（分）；`null` = 没取到。 */
  original_amount: number | null;
  /** 本院减免金额（分）；`null` = 没取到。 */
  waiver_amount: number | null;
  /** 本院实收金额（分）；`null` = 没取到。 */
  payable_amount: number | null;
  /** 依据条款号（逐条保留，用「；」分隔）。 */
  basis_clause: string;
  /** 原文行号。 */
  source_line_no: number;
  /** 四态结论。 */
  verdict: Verdict;
  /** 确认状态。 */
  confirmation_status: ConfirmationStatus;
  /** 依据原文摘录。 */
  basis_excerpt: string;
}

/** 核对表的一列（表头 + 呈现方式 + 列宽）。 */
export interface LedgerColumnSpec {
  /** 内部字段名（机器读）。 */
  key: string;
  /** 中文列名（表头；人读）。 */
  header: string;
  /** 呈现方式：金额列走千分位与固定两位小数，整数列不带分隔符。 */
  kind: 'text' | 'amount' | 'integer';
  /** xlsx 列宽（字符宽度单位）。 */
  width: number;
}

/** 各列的 xlsx 列宽（依据摘录与条款号给宽一点，别的够看就行）。 */
const LEDGER_COLUMN_WIDTHS: Record<string, number> = {
  case_id: 16,
  institution_code: 20,
  project_code: 18,
  patient_ref: 16,
  catalog_version: 16,
  original_amount: 14,
  waiver_amount: 14,
  payable_amount: 14,
  basis_clause: 42,
  source_line_no: 12,
  verdict: 12,
  confirmation_status: 14,
  basis_excerpt: 60,
};

/** 核对表的列定义（顺序 = `LEDGER_COLUMNS` 顺序 = 实时页表格顺序）。 */
export const LEDGER_COLUMN_SPECS: readonly LedgerColumnSpec[] = LEDGER_COLUMNS.map((key) => ({
  key,
  header: LEDGER_DERIVED_LABELS_ZH[key] ?? FIELD_LABELS_ZH[key] ?? key,
  kind: isAmountField(key) ? 'amount' : key === 'source_line_no' ? 'integer' : 'text',
  width: LEDGER_COLUMN_WIDTHS[key] ?? 18,
}));

/** 核对表的完整内容（两版导出共用这一份）。 */
export interface LedgerTable {
  /** 列定义（顺序即列序）。 */
  columns: readonly LedgerColumnSpec[];
  /** 数据行。 */
  rows: readonly LedgerRow[];
}

/* ------------------------------------------------------------------ *
 * 金额与文本格式化
 * ------------------------------------------------------------------ */

/** 千分位分隔（1234 → "1,234"）。 */
function groupThousands(digits: string): string {
  let out = '';
  for (let i = 0; i < digits.length; i += 1) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ',';
    out += digits[i];
  }
  return out;
}

/**
 * 「分」→ 两位小数的元，带千分位。
 *
 * 内部先 `Math.round` 到整分再拆元角，浮点尾巴（`12.300000000000001`）
 * 在这一步就被抹掉——金额列是要给财务科入账的，显示成那样没人敢用。
 * 缺失返回 `—`（不是 0）。
 */
export function formatAmountCents(cents: number | null | undefined): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) return MISSING_AMOUNT_TEXT;
  const rounded = Math.round(cents);
  const negative = rounded < 0;
  const abs = Math.abs(rounded);
  const yuan = Math.floor(abs / 100);
  const rest = String(abs % 100).padStart(2, '0');
  return `${negative ? '-' : ''}${groupThousands(String(yuan))}.${rest}`;
}

/**
 * xlsx 里金额单元格显示成什么样（测试与口径文档用同一套算法）。
 *
 * xlsx 金额列存的是**数值**（`cents / 100`），显示格式 `#,##0.00`
 * 让它在 Excel 里显示成「1,234.50」。本函数把这个显示结果算出来，
 * 用来和 CSV 版的文本逐格比对。
 *
 * 入参既接受数值，也接受读回来的单元格文本（读侧一律给字符串）——
 * 两种入口给出同一个显示结果，才谈得上「两版逐格相等」。
 */
export function formatSheetAmount(value: number | string): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return MISSING_AMOUNT_TEXT;
    return formatAmountCents(Math.round(value * 100));
  }
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === MISSING_AMOUNT_TEXT) return trimmed;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return trimmed;
  return formatAmountCents(Math.round(parsed * 100));
}

/**
 * 文本字段的公式注入防护。
 *
 * 以 `=` `+` `-` `@` 开头的文本，Excel 打开 CSV 时会当公式执行——
 * 平台交付文件里的内容不可信，核对表要能被财务科直接双击打开，就不能
 * 把这种值原样丢进去。前置一个单引号（Excel 的转义写法）后，
 * 该单元格按文本呈现，内容一个字符都不丢。
 *
 * 只作用于**文本**列：金额与行号是数值，不走这条。
 */
export function guardFormulaText(value: string): string {
  if (value.length === 0) return value;
  if (!'=+-@'.includes(value[0])) return value;
  return `'${value}`;
}

/** 原文行号的呈现（**不加千分位**：「第 1,200 行」读起来是另一回事）。 */
export function formatLineNo(lineNo: number): string {
  return String(lineNo);
}

/* ------------------------------------------------------------------ *
 * 确认状态
 * ------------------------------------------------------------------ */

/**
 * 逐条判定确认状态。
 *
 * - 一致 / 命中第十九条 → 无需确认（没有差异要人签字；让财务科给一个
 *   干净的批次签字是白给工作量）。
 * - 有差异 / 不可判定 → 看双人确认记录：成立即「已确认」，有一方明确
 *   驳回即「已驳回」，其余（缺一方 / 同一人顶两岗 / 记录不合法）都还是
 *   「待确认」——**没成立 ≠ 被否决**，两种情形要分开。
 */
export function deriveConfirmationStatus(
  verdict: Verdict,
  caseId: string,
  confirmations: readonly ConfirmationRecord[] = [],
  requiredRoles: readonly ConfirmationRole[] = CONFIRMATION_ROLES,
): ConfirmationStatus {
  if (!VERDICTS_REQUIRING_CONFIRMATION.includes(verdict)) return 'not_required';
  const decision = decideCaseConfirmation(confirmations, caseId, requiredRoles);
  if (decision.confirmed) return 'confirmed';
  if (decision.denial_reason === 'not_approved') return 'rejected';
  return 'pending';
}

/* ------------------------------------------------------------------ *
 * 行构造
 * ------------------------------------------------------------------ */

/** 构造核对表一行所需的输入。 */
export interface LedgerEntry {
  /** 内部统一记录。 */
  record: WaiverRecord;
  /** 判定内核给出的四态结论。 */
  verdict: VerdictResult;
}

/** 构造核对表的可选项。 */
export interface BuildLedgerOptions {
  /** 双人确认记录（本批的确认台账）。 */
  confirmations?: readonly ConfirmationRecord[];
  /** 需要的确认岗位（默认两个固定岗位）。 */
  requiredRoles?: readonly ConfirmationRole[];
}

/** 构造一行核对表。 */
export function buildLedgerRow(
  entry: LedgerEntry,
  options: BuildLedgerOptions = {},
): LedgerRow {
  const { record, verdict } = entry;
  const confirmations = options.confirmations ?? [];
  const requiredRoles = options.requiredRoles ?? CONFIRMATION_ROLES;
  return {
    case_id: record.case_id,
    institution_code: record.institution_code ?? '',
    project_code: record.project_code ?? '',
    patient_ref: record.patient_ref ?? '',
    catalog_version: record.catalog_version ?? '',
    original_amount: record.original_amount ?? null,
    waiver_amount: record.waiver_amount ?? null,
    payable_amount: record.payable_amount ?? null,
    // 依据条款号**逐条**写出（主导条款排第一）：判定内核⑧的纪律是依据不得
    // 只留一条，核对表是这份证据落到纸面的地方，不能在这里再砍掉。
    basis_clause: verdict.basis_clauses.join('；'),
    source_line_no: verdict.source_line_no || record.source_line_no,
    verdict: verdict.verdict,
    confirmation_status: deriveConfirmationStatus(
      verdict.verdict,
      record.case_id,
      confirmations,
      requiredRoles,
    ),
    basis_excerpt: verdict.basis_excerpt,
  };
}

/** 构造整张核对表（行序 = 输入序，即原文行号序）。 */
export function buildLedgerTable(
  entries: readonly LedgerEntry[],
  options: BuildLedgerOptions = {},
): LedgerTable {
  return {
    columns: LEDGER_COLUMN_SPECS,
    rows: entries.map((entry) => buildLedgerRow(entry, options)),
  };
}

/* ------------------------------------------------------------------ *
 * 筛选口径（导出与实时页共用）
 * ------------------------------------------------------------------ */

/**
 * 核对表的筛选条件。
 *
 * **实时页的核对表页与「按当前筛选导出」用的是同一份条件**——屏幕上看
 * 的是哪几条，导出的就是哪几条。筛选口径写在这里而不是各写一份，
 * 免得导出与屏幕对不上号。
 */
export interface LedgerFilter {
  /** 按四态结论筛。 */
  verdict?: Verdict | null;
  /** 按互认目录版本筛。 */
  catalog_version?: string | null;
  /** 按机构 H 码筛。 */
  institution_code?: string | null;
  /** 按确认状态筛。 */
  confirmation_status?: ConfirmationStatus | null;
}

/** 空筛选（全部条目）。 */
export const EMPTY_LEDGER_FILTER: LedgerFilter = {};

/** 按筛选条件过滤核对表行（各条件之间是「与」）。 */
export function applyLedgerFilter(
  rows: readonly LedgerRow[],
  filter: LedgerFilter = EMPTY_LEDGER_FILTER,
): LedgerRow[] {
  return rows.filter((row) => {
    if (filter.verdict && row.verdict !== filter.verdict) return false;
    if (filter.catalog_version && row.catalog_version !== filter.catalog_version) return false;
    if (filter.institution_code && row.institution_code !== filter.institution_code) return false;
    if (filter.confirmation_status && row.confirmation_status !== filter.confirmation_status) {
      return false;
    }
    return true;
  });
}

/** 筛选条件的中文描述（导出摘要与文件名用）。 */
export function describeLedgerFilter(filter: LedgerFilter = EMPTY_LEDGER_FILTER): string {
  const parts: string[] = [];
  if (filter.verdict) parts.push(`结论=${VERDICT_LABELS[filter.verdict]}`);
  if (filter.catalog_version) parts.push(`目录版本=${filter.catalog_version}`);
  if (filter.institution_code) parts.push(`机构编码=${filter.institution_code}`);
  if (filter.confirmation_status) {
    parts.push(`确认状态=${CONFIRMATION_STATUS_LABELS_ZH[filter.confirmation_status]}`);
  }
  return parts.length === 0 ? '全部条目' : parts.join('；');
}

/** 核对表的结论分布（四态计数，导出摘要与实时页表头共用）。 */
export function summarizeLedger(rows: readonly LedgerRow[]): Record<Verdict, number> {
  const tally: Record<Verdict, number> = { consistent: 0, difference: 0, undetermined: 0, refuse: 0 };
  for (const row of rows) tally[row.verdict] += 1;
  return tally;
}

/** 核对表的一行在某列上的**文本**呈现（CSV 版与 xlsx 显示口径一致）。 */
export function ledgerCellText(row: LedgerRow, column: LedgerColumnSpec): string {
  switch (column.kind) {
    case 'amount': {
      const value =
        column.key === 'original_amount'
          ? row.original_amount
          : column.key === 'waiver_amount'
            ? row.waiver_amount
            : row.payable_amount;
      return formatAmountCents(value);
    }
    case 'integer':
      return formatLineNo(row.source_line_no);
    default:
      return guardFormulaText(ledgerRawText(row, column.key));
  }
}

/** 核对表的一行在某列上的**原始**文本（未做公式注入防护）。 */
export function ledgerRawText(row: LedgerRow, key: string): string {
  switch (key) {
    case 'case_id':
      return row.case_id;
    case 'institution_code':
      return row.institution_code;
    case 'project_code':
      return row.project_code;
    case 'patient_ref':
      return row.patient_ref;
    case 'catalog_version':
      return row.catalog_version;
    case 'basis_clause':
      return row.basis_clause;
    case 'source_line_no':
      return formatLineNo(row.source_line_no);
    case 'verdict':
      return VERDICT_LABELS[row.verdict];
    case 'confirmation_status':
      return CONFIRMATION_STATUS_LABELS_ZH[row.confirmation_status];
    case 'basis_excerpt':
      return row.basis_excerpt;
    default:
      return '';
  }
}

/**
 * 核对表的一行在某列上的**单元格值**（xlsx 版用）。
 *
 * 金额列给数值（分 → 元）、整数列给数值、文本列给文本；金额缺失时给
 * `—` 文本——**不能给 0**，也不能留空（留空在表上看不出是没填还是零）。
 */
export function ledgerCellValue(row: LedgerRow, column: LedgerColumnSpec): string | number {
  if (column.kind === 'amount') {
    const value =
      column.key === 'original_amount'
        ? row.original_amount
        : column.key === 'waiver_amount'
          ? row.waiver_amount
          : row.payable_amount;
    if (value === null || value === undefined || !Number.isFinite(value)) return MISSING_AMOUNT_TEXT;
    return value / 100;
  }
  if (column.kind === 'integer') return row.source_line_no;
  return ledgerRawText(row, column.key);
}
