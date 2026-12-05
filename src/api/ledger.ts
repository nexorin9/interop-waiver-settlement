/**
 * 《互认减免核对表》读侧（实时工作台③）。
 *
 * ## 这一层解决什么
 *
 * 核查类产品的主界面就是表格，而这张表有两个**必须一致**的两面：
 * 屏幕上那张，和导出的那份。医保办在屏幕上挑出 12 条有差异的条目，
 * 导出给财务科——两边的列序、字段、金额口径若对不上号，整张表就白做了。
 *
 * 所以本模块的口径**不另写一份**：
 *
 * - 列顺序取 `LEDGER_COLUMN_SPECS`（`src/export/ledger.ts`）；
 * - 每个单元格的呈现文本取 `ledgerCellText`（同一份函数，CSV 导出也在用）；
 * - 筛选口径取 `applyLedgerFilter`（同一份条件，导出与屏幕共用）。
 *
 * 屏幕上的文字与导出的文字因此**逐格同源**，不是「抄一遍对得上」，而是
 * 「本来就是同一个函数算出来的」。
 *
 * ## 为什么是「服务端筛选 + 服务端分页」
 *
 * 一批 1500–3000 行，全量塞进浏览器再筛再分页，看着省事，实则两个坏处：
 *
 * 1. 每次筛选都传 3000 行，结算日网络抖一下就白等；
 * 2. 导出的口径与屏幕的筛选口径会分家（前端一份判断、后端一份判断）。
 *
 * 所以筛选与分页都在服务端做，浏览器只拿**当前页**。分页参数是
 * `page`（第几页，1 起）+ `page_size`（每页 50 / 100 / 200）。
 *
 * ## 三个纪律
 *
 *  1. **缺失 ≠ 零**：金额取不到时单元格给 `—`（`ledgerCellText` 的口径），
 *     不给 0。「没取到」与「这一类是 0」在核对表上是两笔不同的账。
 *  2. **页大小只有三档**：50 / 100 / 200。超过 200 行才分页——结算日
 *     一屏看 200 行已经够眼睛累的了，再多就该缩小筛选条件。
 *  3. **参数不合法一律拒**：页码不是整数、页大小不在三档内、结论不在
 *     四态词表内，都报固定码 `invalid_pagination`，不猜也不静默纠正。
 */
import {
  LEDGER_COLUMN_SPECS,
  applyLedgerFilter,
  ledgerCellText,
  summarizeLedger,
  type LedgerFilter,
  type LedgerRow,
} from '../export/ledger.ts';
import { VERDICT_LABELS, type Verdict } from '../rules/verdict.ts';
import { CONFIRMATION_STATUS_LABELS_ZH, type ConfirmationStatus } from '../export/ledger.ts';
import { invalidPagination } from '../workflow/errors.ts';
import type { CaseDetail } from './case-detail.ts';

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

/** 页大小三档（超过 200 行才分页）。 */
export const LEDGER_PAGE_SIZES: readonly number[] = [50, 100, 200];

/** 默认页大小。 */
export const DEFAULT_LEDGER_PAGE_SIZE = 50;

/** 超过这个条数才需要分页（与 `LEDGER_PAGE_SIZES` 的上限同值）。 */
export const LEDGER_PAGINATION_THRESHOLD = 200;

/** 四态结论词表（筛选下拉的取值范围）。 */
export const LEDGER_VERDICTS: readonly Verdict[] = ['consistent', 'difference', 'undetermined', 'refuse'];

/** 确认状态词表（筛选下拉的取值范围）。 */
export const LEDGER_CONFIRMATION_STATUSES: readonly ConfirmationStatus[] = [
  'not_required',
  'pending',
  'confirmed',
  'rejected',
];

/* ------------------------------------------------------------------ *
 * 查询参数
 * ------------------------------------------------------------------ */

/** 校验过的核对表查询参数。 */
export interface LedgerQuery {
  /** 筛选条件（各条件之间是「与」）。 */
  filter: LedgerFilter;
  /** 页码（1 起）。 */
  page: number;
  /** 每页条数（三档之一）。 */
  page_size: number;
}

/**
 * 解析并校验核对表查询参数。
 *
 * 拒掉的情形（都是**调用方**的错）：
 *
 * - `page` 不是正整数；
 * - `page_size` 不在 50 / 100 / 200 三档内；
 * - `verdict` 不在四态词表内；
 * - `confirmation_status` 不在确认状态词表内。
 *
 * 空字符串按「不过滤」处理（`?verdict=` 与不带参数等价）——浏览器表单
 * 下拉框未选中时就会发空串，不该因此报 400。
 */
export function parseLedgerQuery(raw: Record<string, string | undefined>): LedgerQuery {
  const filter: LedgerFilter = {};

  const verdict = (raw['verdict'] ?? '').trim();
  if (verdict !== '') {
    if (!LEDGER_VERDICTS.includes(verdict as Verdict)) {
      throw invalidPagination(
        'filter_value_unknown',
        `结论筛选只能是 ${LEDGER_VERDICTS.join(' / ')} 之一，收到「${verdict}」`,
        { field: 'verdict', value: verdict, allowed: [...LEDGER_VERDICTS] },
      );
    }
    filter.verdict = verdict as Verdict;
  }

  const confirmation = (raw['confirmation_status'] ?? '').trim();
  if (confirmation !== '') {
    if (!LEDGER_CONFIRMATION_STATUSES.includes(confirmation as ConfirmationStatus)) {
      throw invalidPagination(
        'filter_value_unknown',
        `确认状态筛选只能是 ${LEDGER_CONFIRMATION_STATUSES.join(' / ')} 之一，收到「${confirmation}」`,
        { field: 'confirmation_status', value: confirmation, allowed: [...LEDGER_CONFIRMATION_STATUSES] },
      );
    }
    filter.confirmation_status = confirmation as ConfirmationStatus;
  }

  const catalogVersion = (raw['catalog_version'] ?? '').trim();
  if (catalogVersion !== '') filter.catalog_version = catalogVersion;

  const institutionCode = (raw['institution_code'] ?? '').trim();
  if (institutionCode !== '') filter.institution_code = institutionCode;

  const rawPage = (raw['page'] ?? '').trim();
  let page = 1;
  if (rawPage !== '') {
    if (!/^\d+$/.test(rawPage) || Number.parseInt(rawPage, 10) < 1) {
      throw invalidPagination('page_out_of_range', `page 必须是正整数，收到「${rawPage}」`, {
        page: rawPage,
      });
    }
    page = Number.parseInt(rawPage, 10);
  }

  const rawPageSize = (raw['page_size'] ?? '').trim();
  let pageSize = DEFAULT_LEDGER_PAGE_SIZE;
  if (rawPageSize !== '') {
    if (!/^\d+$/.test(rawPageSize)) {
      throw invalidPagination(
        'page_size_not_allowed',
        `page_size 只能是 ${LEDGER_PAGE_SIZES.join(' / ')} 之一，收到「${rawPageSize}」`,
        { page_size: rawPageSize, allowed: [...LEDGER_PAGE_SIZES] },
      );
    }
    pageSize = Number.parseInt(rawPageSize, 10);
    if (!LEDGER_PAGE_SIZES.includes(pageSize)) {
      throw invalidPagination(
        'page_size_not_allowed',
        `page_size 只能是 ${LEDGER_PAGE_SIZES.join(' / ')} 之一，收到 ${pageSize}`,
        { page_size: pageSize, allowed: [...LEDGER_PAGE_SIZES] },
      );
    }
  }

  return { filter, page, page_size: pageSize };
}

/* ------------------------------------------------------------------ *
 * 分页
 * ------------------------------------------------------------------ */

/** 一页核对表（筛完之后再分页）。 */
export interface LedgerPage {
  /** 本页的行。 */
  rows: readonly LedgerRow[];
  /**
   * 筛完的**全体**行（不分页）。
   *
   * 表头那行「共 N 条 · 一致 X · 差异 Y」的四态分布必须按**筛完的全体**
   * 算，不是按当前页——按当前页算的话，翻到第 2 页分布就变了，医保办会
   * 以为「差异突然变少了」。
   */
  filtered: readonly LedgerRow[];
  /** 筛选后的总条数（分页前）。 */
  total: number;
  /** 本批的总条数（筛选前）——界面显示「筛选 N 条 / 共 M 条」要用它。 */
  batch_total: number;
  /** 页码（1 起）。 */
  page: number;
  /** 每页条数。 */
  page_size: number;
  /** 总页数（筛选后）。 */
  page_count: number;
}

/**
 * 先筛选、再分页。
 *
 * 顺序不能反：先分页后筛会让某一页被筛空，翻页时看着像「这批只有几条」。
 * 筛选在前，分页在后，翻页条数始终等于「筛选结果条数」。
 */
export function paginateLedgerRows(
  rows: readonly LedgerRow[],
  filter: LedgerFilter = {},
  page = 1,
  pageSize = DEFAULT_LEDGER_PAGE_SIZE,
): LedgerPage {
  const filtered = applyLedgerFilter(rows, filter);
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  // 页码越界时**夹到最后一页**，不报错：筛选条件变了以后旧页码可能失效，
  // 报错会让界面弹一个红框，而正确做法是把人带回有内容的那一页。
  const currentPage = Math.min(Math.max(1, page), pageCount);
  const start = (currentPage - 1) * pageSize;
  return {
    rows: filtered.slice(start, start + pageSize),
    filtered,
    total: filtered.length,
    batch_total: rows.length,
    page: currentPage,
    page_size: pageSize,
    page_count: pageCount,
  };
}

/* ------------------------------------------------------------------ *
 * 呈现（屏幕与导出同源）
 * ------------------------------------------------------------------ */

/** 一行核对表（读侧给浏览器的形状）。 */
export interface LedgerWireRow {
  /** 条目编号（点行开详情抽屉要用）。 */
  case_id: string;
  /** 原文行号（详情抽屉要回指原文）。 */
  source_line_no: number;
  /** 四态结论（徽标用；取值 = 四态词表）。 */
  verdict: Verdict;
  /** 各列的呈现文本（键 = 列的内部字段名）。 */
  cells: Record<string, string>;
}

/** 核对表的一页（读侧给浏览器的形状）。 */
export interface LedgerWirePage {
  /** 列定义（顺序 = 导出核对表的列序）。 */
  columns: ReadonlyArray<{ key: string; header: string; kind: string }>;
  /** 本页的行。 */
  rows: LedgerWireRow[];
  /** 筛选后的条数。 */
  total: number;
  /** 本批总条数。 */
  batch_total: number;
  /** 页码。 */
  page: number;
  /** 每页条数。 */
  page_size: number;
  /** 总页数。 */
  page_count: number;
  /** 四态分布（筛完之后）。 */
  tally: Record<Verdict, number>;
  /** 可选的筛选值（目录下拉用：本批出现过的目录版本与机构编码）。 */
  facets: {
    catalog_versions: string[];
    institution_codes: string[];
  };
}

/**
 * 核对表行 → 读侧形状。
 *
 * 每个单元格的文本用 `ledgerCellText` 算——**与 CSV / xlsx 导出同一份
 * 函数**，所以屏幕上的「1,234.50」与导出文件里的「1,234.50」必然一致。
 */
export function toWireRow(row: LedgerRow): LedgerWireRow {
  const cells: Record<string, string> = {};
  for (const column of LEDGER_COLUMN_SPECS) {
    cells[column.key] = ledgerCellText(row, column);
  }
  return {
    case_id: row.case_id,
    source_line_no: row.source_line_no,
    verdict: row.verdict,
    cells,
  };
}

/** 核对表的一页 → 读侧形状。 */
export function toWirePage(page: LedgerPage, allRows: readonly LedgerRow[]): LedgerWirePage {
  const versions = new Set<string>();
  const institutions = new Set<string>();
  for (const row of allRows) {
    if (row.catalog_version !== '') versions.add(row.catalog_version);
    if (row.institution_code !== '') institutions.add(row.institution_code);
  }
  return {
    columns: LEDGER_COLUMN_SPECS.map((column) => ({
      key: column.key,
      header: column.header,
      kind: column.kind,
    })),
    rows: page.rows.map(toWireRow),
    total: page.total,
    batch_total: page.batch_total,
    page: page.page,
    page_size: page.page_size,
    page_count: page.page_count,
    // 四态分布按**筛完的全体**算（不是当前页）——翻页时分布不变。
    tally: summarizeLedger(page.filtered),
    facets: {
      catalog_versions: [...versions].sort(),
      institution_codes: [...institutions].sort(),
    },
  };
}

/* ------------------------------------------------------------------ *
 * 数据来源
 * ------------------------------------------------------------------ */

/**
 * 条目详情的查找结果。
 *
 * **「批次没有」与「这一条没有」是两回事**：前者是 404 `batch_not_found`
 * （批次没跑过 / 文件已不在盘上），后者是 404 `case_not_found`（批次在，
 * 但里面没有这一条）。混成一个码，排查时得先猜是哪一种。
 */
export type CaseDetailLookup =
  | { found: true; detail: CaseDetail }
  | { found: false; reason: 'batch_not_found' | 'case_not_found' };

/**
 * 核对表数据来源（接口层与存储层之间的缝）。
 *
 * 只给一个动作：**某一批的核对表行**。取不到（批次没跑过 / 批次文件
 * 已经不在盘上）返回 null，由接口层转成 404 + 固定码，不猜。
 */
export interface LedgerSource {
  /** 某一批的全部核对表行（未筛选）；取不到时返回 null。 */
  listLedgerRows(batchNo: string): readonly LedgerRow[] | null;
  /**
   * 某一批里某一条的详情（实时工作台④ 的详情抽屉）。
   *
   * 不给这个方法就不开详情端点（返回 `route_not_found`）：没有详情来源
   * 就拼一份空详情，比没有更糟——空详情会让医保办以为这条没有依据。
   */
  getCaseDetail?(batchNo: string, caseId: string): CaseDetailLookup;
}

/** 筛选条件的中文描述（表头「当前筛选」那一行用）。 */
export function describeFilterZh(filter: LedgerFilter): string {
  const parts: string[] = [];
  if (filter.verdict) parts.push(`结论=${VERDICT_LABELS[filter.verdict]}`);
  if (filter.confirmation_status) {
    parts.push(`确认状态=${CONFIRMATION_STATUS_LABELS_ZH[filter.confirmation_status]}`);
  }
  if (filter.catalog_version) parts.push(`目录版本=${filter.catalog_version}`);
  if (filter.institution_code) parts.push(`机构编码=${filter.institution_code}`);
  return parts.length === 0 ? '全部条目' : parts.join('；');
}
