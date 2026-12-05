/**
 * 手工基线对照 benchmark 的共享部件。
 *
 * 这一层只做四件事：
 *
 *  1. **读原始工作表**（`readRawSheet`）：手工基线那一侧要按「人在 Excel 里
 *     看到的东西」看文件——按**正式列名严格**认列，不做别名宽容匹配
 *     （人在 Excel 里就是照着表头一列列对，不会去猜平台这版换了个叫法）。
 *     列名清单取自产品的字段字典（`INBOUND_HEADERS`），不另抄一份：
 *     抄一份就得同步一次，同步一次就漏一次。
 *  2. **抄一份官方口径**（`REFUSE_EVIDENCE_LOCAL`）：手工那一侧必须**独立**
 *     按官方原文判，不能调用产品的判定模块——否则「手工 vs 产品」就成了
 *     自己判自己，测不出任何东西。抄错的风险由
 *     `tests/benchmark/benchmark.test.mjs` 守着（与 `src/rules/refuse.ts`
 *     逐字相等才算通过）。
 *  3. **算对照结论**（`computeComparisons`）：两侧差异条目按行号对齐逐条比，
 *     分歧行必须写出来，不许含糊过去。
 *  4. **出报告**（`renderBenchmarkMarkdown`）：两列并排，数字齐，缺口明说。
 *
 * 三条纪律：
 *
 *  - **口径差必须显式**。两侧口径不一致的行必须逐行列出来，写清分歧在哪
 *    几行、为什么、根在哪，不许含糊。（取数口径接入「重新检查情形码 /
 *    重新检查证据」两列后，两侧在这两列上已收敛；剩下的分歧是缺失 ≠ 零
 *    的盲区，属于产品该赢的地方，报告里照样写出来。）
 *  - **基线耗时是工时模型估算，不是实测**。真人手工做这批要多久，本轮没有
 *    真人可测；能测的是「同样口径下机器跑完要多久」。模型参数逐条写在
 *    `docs/baseline-workflow.md`，科室换掉参数重跑即可。
 *  - **差异条目数逐行实算**。耗时是估的，差异条数不是。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INBOUND_HEADERS } from '../../src/adapters/column-map.ts';
import { cellValue, readWorkbook, type SheetGrid } from '../../src/adapters/ooxml.ts';
import { parseAmountToCents } from '../../src/adapters/waiver-record.ts';

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/* ------------------------------------------------------------------ *
 * 原始工作表读取（只用于对照，不改产品取数口径）
 * ------------------------------------------------------------------ */

/**
 * 手工基线看文件时认的列（正式列名 → 内部字段名）。
 *
 * 取自产品的字段字典，不另抄一份：字段字典记的是「平台交付文件里这一列
 * 叫什么」，属于文件格式的事实，两边共用一份不会让对照失去意义——
 * 让对照失去意义的是**判定口径**共用一份（那才是自己判自己）。
 */
export const RAW_COLUMNS: Record<string, string> = { ...INBOUND_HEADERS };

/** 原始工作表的一行（按内部字段名取值，金额仍是元文本）。 */
export interface RawRow {
  /** 工作表行号（1 起始，用于回指原文行）。 */
  row_no: number;
  cells: Record<string, string>;
}

export interface RawSheet {
  header_row: number;
  rows: RawRow[];
  /** 认出的列（内部字段名 → 列号）。 */
  columns: Record<string, number>;
}

/**
 * 读原始工作表：定位表头行、按中文列名取列、逐行取值（合并单元格按左上角回落）。
 *
 * 与产品取数适配层的差别只有一处：**多认两列**（重新检查情形码 / 证据）。
 * 其余取值口径一致（合并回落、空行跳过、来源行号照实保留）。
 */
export function readRawSheet(filePath: string): RawSheet {
  const grid: SheetGrid = readWorkbook(readFileSync(filePath));
  const headerRow = locateRawHeader(grid);
  if (headerRow === 0) {
    throw new Error(`raw_sheet_header_missing: ${filePath} 里没找到表头行（认不出列名）`);
  }

  const columns: Record<string, number> = {};
  for (let col = 0; col <= grid.maxCol; col += 1) {
    const { value } = cellValue(grid, headerRow, col);
    const key = RAW_COLUMNS[value.trim()];
    if (key && !(key in columns)) columns[key] = col;
  }

  const rows: RawRow[] = [];
  for (let row = headerRow + 1; row <= grid.maxRow; row += 1) {
    const cells: Record<string, string> = {};
    let any = false;
    for (const [key, col] of Object.entries(columns)) {
      const { value } = cellValue(grid, row, col);
      cells[key] = value.trim();
      if (value.trim() !== '') any = true;
    }
    if (!any) continue; // 整行空白：平台导出里的空行，跳过
    rows.push({ row_no: row, cells });
  }

  return { header_row: headerRow, rows, columns };
}

/** 表头行 = 前 10 行里认出列名最多的那一行。 */
function locateRawHeader(grid: SheetGrid): number {
  let best = 0;
  let bestCount = 0;
  const scanLimit = Math.min(grid.maxRow, 10);
  for (let row = 1; row <= scanLimit; row += 1) {
    const seen = new Set<string>();
    for (let col = 0; col <= grid.maxCol; col += 1) {
      const { value } = cellValue(grid, row, col);
      const key = RAW_COLUMNS[value.trim()];
      if (key) seen.add(key);
    }
    if (seen.size > bestCount) {
      bestCount = seen.size;
      best = row;
    }
  }
  return best;
}

/** 原始行的金额字段 → 分（缺失返回 null，与 0 严格分开）。 */
export function rawCents(row: RawRow, field: string): number | null {
  const raw = row.cells[field];
  if (raw === undefined || raw === '') return null;
  return parseAmountToCents(raw);
}

/* ------------------------------------------------------------------ *
 * 抄一份官方口径（手工侧独立判，不调用产品判定模块）
 * ------------------------------------------------------------------ */

/** 第十九条六种情形的合法情形码（照录原文，见 docs/basis/）。 */
export const REFUSE_CODES_LOCAL: readonly string[] = [
  'R19-1',
  'R19-2',
  'R19-3',
  'R19-4',
  'R19-5',
  'R19-6',
];

/**
 * 六种情形各自要求留痕的证据项（照录原文，与 `src/rules/refuse.ts` 同源）。
 *
 * 这里**独立抄一份**而不是引用产品模块：手工那一侧要是一份「照原文抄的
 * 口径」，否则两侧共用同一份实现，对照就成了自己判自己。抄错由
 * `tests/benchmark/benchmark.test.mjs` 守着（两侧必须逐字相等）。
 */
export const REFUSE_EVIDENCE_LOCAL: Record<string, readonly string[]> = {
  'R19-1': ['病情变化记录', '结果与临床表现、疾病诊断比对说明', '经治医师签认'],
  'R19-2': ['疾病演变过程记录', '前后两次结果对比记录', '经治医师签认'],
  'R19-3': ['重大医疗措施医嘱记录（如手术、输血）', '经治医师签认'],
  'R19-4': ['急诊急救记录', '急诊医师签认'],
  'R19-5': ['司法、伤残或病退鉴定相关文书或委托记录', '经治医师签认'],
  'R19-6': ['科主任意见', '经治医师签认'],
};

/** 证据件是否齐（措辞可不同，要件本身必须在）。 */
export function evidenceComplete(code: string, evidence: string): boolean {
  const required = REFUSE_EVIDENCE_LOCAL[code];
  if (!required) return false;
  return required.every((item) => evidence.includes(item));
}

/** 互认目录快照（手工侧自己读目录文件）。 */
export interface CatalogFile {
  version: string;
  effective_date: string;
  items: {
    project_code: string;
    name: string;
    hr_flag: boolean;
    scope: string[];
    waiver_ratio: number;
  }[];
}

/** 读互认目录快照文件。 */
export function readCatalogFile(path: string): CatalogFile {
  return JSON.parse(readFileSync(path, 'utf8')) as CatalogFile;
}

/* ------------------------------------------------------------------ *
 * 手工基线的工时模型参数（单一真源；说明见 docs/baseline-workflow.md）
 * ------------------------------------------------------------------ */

/**
 * 6 张透视表的人工工时参数（秒）。
 *
 * **这些是估算参数，不是实测值**：本轮没有真人可测，参数按「一次结算日的
 * 手工对账」拆成固定动作 + 逐行动作两部分估出来。科室拿到本院真实结算日的
 * 耗时记录后，改这张表重跑 `node scripts/benchmark-baseline.ts` 即可，
 * 基线数字会跟着变——口径与参数都写在 `docs/baseline-workflow.md`。
 *
 * 单位约定：
 *  - `setup_seconds`：建这张透视表本身要多久（拖字段、设口径、核对合计）；
 *  - `per_row_seconds`：每行扫一眼要多久（透视表自动求和的表为 0）；
 *  - `per_hit_seconds`：每个命中行要停下来核对多久（翻目录、找留痕、问同事）。
 *
 * 参数取值口径（逐条可复核，科室照着改）：
 *  - T1 建表 8 分钟：拖 3 个金额列进值区 + 按两层分组 + 核组合计；命中行 15 秒
 *    （钻进组里找空格、记行号）；不逐行看（透视表自动求和）。
 *  - T2 建表 5 分钟：贴目录清单 + 加 VLOOKUP + 核 HR 与范围两列；每行扫 2.5 秒
 *    （看匹配结果）；命中行 25 秒（翻目录原文、确认标志与范围、记行号）。
 *  - T3 建表 4 分钟：拉比例列 + 插计算列；每行扫 1.5 秒；命中行 90 秒
 *    （回查该项目的目录比例、逐笔核差额、问医保办）。
 *  - T4 建表 3 分钟 / T5 建表 2 分钟：两表都要院内 / 结算侧原始导出才建得起来，
 *    本批没有这两块数据，行数为 0，只付建表成本。
 *  - T6 建表 6 分钟（建筛选用表 + 贴六情形清单）；只筛情形码非空的行进这张表；
 *    命中行 40 秒（对要件、翻病历找留痕、标缺件）。
 */
export const MANUAL_TIME_PARAMS: Record<
  string,
  { setup_seconds: number; per_row_seconds: number; per_hit_seconds: number }
> = {
  T1: { setup_seconds: 480, per_row_seconds: 0, per_hit_seconds: 15 },
  T2: { setup_seconds: 300, per_row_seconds: 2.5, per_hit_seconds: 25 },
  T3: { setup_seconds: 240, per_row_seconds: 1.5, per_hit_seconds: 90 },
  T4: { setup_seconds: 180, per_row_seconds: 0, per_hit_seconds: 90 },
  T5: { setup_seconds: 120, per_row_seconds: 0, per_hit_seconds: 10 },
  T6: { setup_seconds: 360, per_row_seconds: 0, per_hit_seconds: 40 },
};

/**
 * 两侧同样要付的**人工尾段**（模型参数，单位秒）。
 *
 * 这段活自动化替代不掉：差异条目仍要医保办对账岗与财务科结算岗双人确认，
 * 挂起条目仍要人去平台 / 院内催补材料。把它从两侧的耗时里都算上，净倍数
 * 才是诚实的；只报「机器 0.3 秒 vs 手工 4.5 小时」会给人「省了 5 万倍」
 * 的错觉——实际省下的是「建表核对」那段，尾段还在。
 */
export const RESIDUAL_MODEL: Record<string, number> = {
  /** 每条差异：医保办对账岗确认 + 财务科结算岗复核（各 60 秒）。 */
  per_difference_review_seconds: 120,
  /** 每条挂起条目：在核对表上标记并归入待办清单（10 秒）。 */
  per_hang_mark_seconds: 10,
  /** 每个待办问题类别：找平台 / 院内核实并回填（15 分钟）。 */
  per_issue_category_seconds: 900,
};

/** 人工尾段耗时（秒）。 */
export function residualSeconds(
  differenceCount: number,
  hangCount: number,
  issueCategories: number,
): number {
  return (
    differenceCount * RESIDUAL_MODEL.per_difference_review_seconds +
    hangCount * RESIDUAL_MODEL.per_hang_mark_seconds +
    issueCategories * RESIDUAL_MODEL.per_issue_category_seconds
  );
}

/* ------------------------------------------------------------------ *
 * 挂起条目的问题类别（人工尾段按类别归并，不是逐条催）
 * ------------------------------------------------------------------ */

/**
 * 挂起条目按口径归并出的问题类别词表。
 *
 * 人工催补材料不是「一条一条催」——同一口径的问题（目录外项目、缺机构编码……）
 * 是**一次性找平台或院内要一批**。所以人工尾段按类别计时，不按条计时；
 * 类别词表两侧共用一套，中文标签由各自的判定理由映射过来。
 */
export const UNDETERMINED_CATEGORIES: readonly string[] = [
  '目录外项目',
  '目录内未标注互认标志',
  '互认范围未覆盖本机构',
  '互认目录版本缺失',
  '机构编码缺失',
  '项目编码缺失',
  '必填金额缺失',
  '重新检查留痕不齐',
  '重新检查情形码非法',
  '重新检查证据与情形不符',
  '重新检查实际费用未取到',
];

/**
 * 从判定理由里认出挂起条目属于哪一类问题。
 *
 * 靠关键词映射（不是解析结构化字段）——两侧的理由文本措辞不同，但指向的口径
 * 一致。匹配顺序即优先级：先看重新检查（第十九条）的三类，再看目录符合性的
 * 三类，最后看实体键与必填。
 */
export function categorizeUndetermined(reasons: string[]): string | null {
  const text = reasons.join('；');
  if (text.includes('证据与情形不符')) return '重新检查证据与情形不符';
  if (text.includes('证据未留痕') || text.includes('证据不齐')) return '重新检查留痕不齐';
  if (text.includes('实际发生费用')) return '重新检查实际费用未取到';
  if (text.includes('情形码非法')) return '重新检查情形码非法';
  if (text.includes('不在互认目录')) return '目录外项目';
  if (text.includes('未标注互认标志')) return '目录内未标注互认标志';
  if (text.includes('互认范围未覆盖')) return '互认范围未覆盖本机构';
  if (text.includes('机构编码')) return '机构编码缺失';
  if (text.includes('互认目录版本')) return '互认目录版本缺失';
  if (text.includes('项目编码')) return '项目编码缺失';
  if (text.includes('缺「') || text.includes('不是合法金额') || text.includes('数据不完整')) {
    return '必填金额缺失';
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 对照口径
 * ------------------------------------------------------------------ */

/** 两侧共用的结论词表（手工侧的「挂起」＝产品侧的「不可判定」）。 */
export type SideState = '一致' | '有差异' | '不可判定' | '命中第十九条';

export const CODE_STATES: SideState[] = ['一致', '有差异', '不可判定', '命中第十九条'];

/** 落盘的逐行结论：只留非「一致」的行（分歧必然落在非一致行上）。 */
export interface RowStates {
  /** 原文行号（升序）。 */
  rows: number[];
  /** 与 rows 一一对应的状态码（0 一致 / 1 有差异 / 2 不可判定 / 3 命中第十九条）。 */
  states: number[];
}

export interface ProductSection {
  measured: boolean;
  input: string;
  rows: number;
  catalog_version: string;
  stages: { name: string; ms: number }[];
  total_ms: number;
  cli_wall_ms: number | null;
  /** 出厂 CLI 路径（不读「重新检查」两列）的四态分布。 */
  distribution: Record<string, number>;
  /** 补读「重新检查」两列后（口径归一）的四态分布。 */
  normalized_distribution: Record<string, number>;
  difference_count: number;
  normalized_difference_count: number;
  need_manual_count: number;
  peak_rss_bytes: number;
  rss_delta_bytes: number;
  rule_coverage: Record<string, number>;
  /** 本批未参与判定的口径层（如结算侧支付分项未取到）。 */
  unevaluated_layers: string[];
  step_coverage: { step: string; covered: boolean; note: string }[];
  /** 口径归一后的逐行结论。 */
  row_states: RowStates;
  /** 出厂 CLI 路径的逐行结论。 */
  cli_row_states: RowStates;
  /** 手工基线的挂起条目按口径归并出的待办问题类别数。 */
  issue_categories: number;
  normalization_note: string;
}

export interface BaselineSection {
  measured: boolean;
  input: string;
  rows: number;
  catalog_version: string;
  tables: {
    id: string;
    name: string;
    scope: string;
    actions: string;
    rows_in: number;
    hits: number;
    seconds: number;
  }[];
  difference_count: number;
  hang_count: number;
  refuse_rows: number;
  refuse_hit: number;
  estimated_seconds: number;
  /** 建 6 张透视表本身的工时合计（秒）。 */
  setup_seconds: number;
  /** 逐行扫表工时合计（秒）。 */
  scan_seconds: number;
  /** 命中行逐条回查工时合计（秒）——通常是第二个工作日的活。 */
  hit_seconds: number;
  /** 「建表 + 逐行扫」合计（秒）：对应现场口述的「2 小时 6 表」那一段。 */
  build_window_seconds: number;
  issue_categories: number;
  params: Record<string, { setup_seconds: number; per_row_seconds: number; per_hit_seconds: number }>;
  row_states: RowStates;
  /** 逐表备注（哪张表本批跑不出结果、为什么）。 */
  notes: string[];
}

/** 一次对照（两侧各一份逐行结论，逐行比）。 */
export interface SideComparison {
  label: string;
  product_rows: number;
  baseline_rows: number;
  product_difference: number;
  baseline_difference: number;
  consistent: boolean;
  divergent_rows: { row_no: number; product: SideState; baseline: SideState; reason: string }[];
  divergence_reason: string;
}

/** 两侧对照的汇总。 */
export interface Comparison {
  /** 口径归一后（本产品补读「重新检查」两列 vs 手工基线）。 */
  normalized: SideComparison;
  /** 出厂 CLI 路径（本产品当前取数口径 vs 手工基线）。 */
  as_shipped: SideComparison;
  /** 机器级倍数：手工建 6 表的工时 ÷ 机器端到端耗时。 */
  speedup_machine: number | null;
  /** 净倍数：把两侧同样要付的人工尾段都算进去之后。 */
  speedup_net: number | null;
  /** 人工尾段（两侧同样要付的那部分）。 */
  residual: {
    product_seconds: number;
    baseline_seconds: number;
    issue_categories: number;
    model: Record<string, number>;
  };
}

/** 两份逐行结论逐行比对。 */
export function compareRows(label: string, product: RowStates, baseline: RowStates): SideComparison {
  const productMap = new Map<number, number>();
  product.rows.forEach((row, i) => productMap.set(row, product.states[i]));
  const baselineMap = new Map<number, number>();
  baseline.rows.forEach((row, i) => baselineMap.set(row, baseline.states[i]));

  const rowNos = [...productMap.keys()].filter((n) => baselineMap.has(n));
  const divergent: SideComparison['divergent_rows'] = [];
  let productDiff = 0;
  let baselineDiff = 0;

  for (const rowNo of rowNos) {
    const p = CODE_STATES[productMap.get(rowNo) as number];
    const b = CODE_STATES[baselineMap.get(rowNo) as number];
    if (p === '有差异') productDiff += 1;
    if (b === '有差异') baselineDiff += 1;
    if (p === b) continue;
    divergent.push({
      row_no: rowNo,
      product: p,
      baseline: b,
      reason:
        p === '有差异' && b === '不可判定'
          ? '本产品判「有差异」、手工基线挂起：该行带第十九条重新检查情形码，手工第 4 张表看得见它'
          : p === '不可判定' && b === '有差异'
            ? '本产品挂起、手工基线判「有差异」'
            : `两侧结论不同（本产品 ${p} / 手工基线 ${b}）`,
    });
  }

  // **只看交集是不够的**：一侧进待办清单、另一侧判「一致」的行，两边数量对不上，
  // 交集比对看不见。必须单独捞出来——漏掉它就等于把差异藏起来。
  for (const rowNo of [...productMap.keys()].filter((n) => !baselineMap.has(n))) {
    const p = CODE_STATES[productMap.get(rowNo) as number];
    divergent.push({
      row_no: rowNo,
      product: p,
      baseline: '一致',
      reason:
        p === '不可判定'
          ? '本产品挂起、手工基线判「一致」：该行有必填项缺失，而手工透视表把空单元格按 0 求和（缺失 ≠ 零），组合计照样对得平，看不出来'
          : `本产品判「${p}」、手工基线判「一致」（该行只在产品侧进了待办清单）`,
    });
  }
  for (const rowNo of [...baselineMap.keys()].filter((n) => !productMap.has(n))) {
    const b = CODE_STATES[baselineMap.get(rowNo) as number];
    divergent.push({
      row_no: rowNo,
      product: '一致',
      baseline: b,
      reason: `手工基线判「${b}」、本产品判「一致」（该行只在手工侧进了待办清单）`,
    });
  }

  divergent.sort((a, b) => a.row_no - b.row_no);

  return {
    label,
    product_rows: productMap.size,
    baseline_rows: baselineMap.size,
    product_difference: productDiff,
    baseline_difference: baselineDiff,
    consistent: divergent.length === 0,
    divergent_rows: divergent,
    divergence_reason: '',
  };
}

/** 分歧行按类型归并：一方进清单另一方判一致 / 两侧结论不同。 */
function describeDivergence(comparison: SideComparison): string {
  const onlyProduct = comparison.divergent_rows.filter((d) => d.baseline === '一致').length;
  const onlyBaseline = comparison.divergent_rows.filter((d) => d.product === '一致').length;
  const both = comparison.divergent_rows.length - onlyProduct - onlyBaseline;
  const parts: string[] = [];
  if (onlyProduct > 0) {
    parts.push(
      `${onlyProduct} 行是「本产品挂起 / 手工基线判一致」——根因不是算错，而是手工透视表把空单元格按 0 求和（缺失 ≠ 零），组合计照样对得平，看不出这一行缺项；产品的必填校验（R7）正是为这条设的`,
    );
  }
  if (onlyBaseline > 0) {
    parts.push(`${onlyBaseline} 行是「手工基线挂起 / 本产品判一致」，须逐条查回指的行`);
  }
  if (both > 0) {
    parts.push(`${both} 行两侧结论不同，须逐条查（见下表）`);
  }
  return `分歧 ${comparison.divergent_rows.length} 行：${parts.join('；')}。`;
}

/** 算出全部对照结论。 */
export function computeComparisons(
  product: ProductSection | null,
  baseline: BaselineSection | null,
): Comparison {
  const empty = (label: string): SideComparison => ({
    label,
    product_rows: 0,
    baseline_rows: 0,
    product_difference: 0,
    baseline_difference: 0,
    consistent: false,
    divergent_rows: [],
    divergence_reason: '（该侧尚未运行）',
  });

  if (!product || !baseline) {
    return {
      normalized: empty('口径归一后（本产品补读「重新检查」两列 vs 手工基线）'),
      as_shipped: empty('出厂 CLI 路径（本产品当前取数口径 vs 手工基线）'),
      speedup_machine: null,
      speedup_net: null,
      residual: { product_seconds: 0, baseline_seconds: 0, issue_categories: 0, model: { ...RESIDUAL_MODEL } },
    };
  }

  const normalized = compareRows(
    '口径归一后（本产品补读「重新检查」两列 vs 手工基线）',
    product.row_states,
    baseline.row_states,
  );
  normalized.divergence_reason = normalized.consistent
    ? '两侧逐行结论一致：差异条目逐行对得上，分歧行 0 条。'
    : describeDivergence(normalized);

  const asShipped = compareRows(
    '出厂 CLI 路径（本产品当前取数口径 vs 手工基线）',
    product.cli_row_states,
    baseline.row_states,
  );
  const refuseDivergences = asShipped.divergent_rows.filter((d) =>
    d.reason.includes('第十九条重新检查情形码'),
  ).length;
  asShipped.divergence_reason = asShipped.consistent
    ? '两侧逐行结论一致，无分歧行。'
    : `分歧 ${asShipped.divergent_rows.length} 行：其中 ${refuseDivergences} 行与「重新检查情形码」有关——取数口径已接上情形码与证据两列（src/adapters/column-map.ts），两侧在这一类上应当一致，这里不为 0 就说明映射漏了列；` +
      (asShipped.divergent_rows.length - refuseDivergences > 0
        ? `其余 ${asShipped.divergent_rows.length - refuseDivergences} 行是「本产品挂起 / 手工判一致」的缺失 ≠ 零 盲区（与「口径归一后」对照里的同一行同因）：手工透视表把空单元格按 0 求和，组合计照样对得平，看不出这一行缺项。`
        : '');

  const productResidual = residualSeconds(
    product.normalized_difference_count,
    product.need_manual_count - product.normalized_difference_count,
    product.issue_categories,
  );
  const baselineResidual = residualSeconds(
    baseline.difference_count,
    baseline.hang_count,
    baseline.issue_categories,
  );
  const machineSeconds = product.total_ms / 1000;

  return {
    normalized,
    as_shipped: asShipped,
    speedup_machine: machineSeconds > 0 ? baseline.estimated_seconds / machineSeconds : null,
    speedup_net:
      machineSeconds > 0
        ? (baseline.estimated_seconds + baselineResidual) / (machineSeconds + productResidual)
        : null,
    residual: {
      product_seconds: productResidual,
      baseline_seconds: baselineResidual,
      issue_categories: baseline.issue_categories,
      model: { ...RESIDUAL_MODEL },
    },
  };
}

/* ------------------------------------------------------------------ *
 * 报告
 * ------------------------------------------------------------------ */

export interface MergedReport {
  sample: { input: string; rows: number; catalog_version: string };
  product: ProductSection | null;
  baseline: BaselineSection | null;
  comparison: Comparison;
}

export const REPORT_JSON = 'reports/benchmark.json';
export const REPORT_MD = 'reports/benchmark.md';

/** 读已落盘的报告（两次运行合并成一份两列齐全的报告）。 */
export function loadMergedReport(path: string): MergedReport | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as MergedReport;
  } catch {
    return null;
  }
}

/** 落盘合并后的报告（JSON + Markdown）。 */
export function writeMergedReport(merged: MergedReport, jsonPath: string, mdPath: string): void {
  writeFileSync(jsonPath, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  writeFileSync(mdPath, renderBenchmarkMarkdown(merged), 'utf8');
}

function fmtSeconds(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return '—';
  if (seconds < 90) return `${seconds.toFixed(1)} 秒`;
  const minutes = seconds / 60;
  if (minutes < 90) return `${minutes.toFixed(0)} 分钟`;
  return `${(minutes / 60).toFixed(2)} 小时`;
}

function fmtSpeedup(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  if (value >= 100) return `${value.toFixed(0)}×`;
  return `${value.toFixed(1)}×`;
}

/** 两列并排的对照报告。 */
export function renderBenchmarkMarkdown(merged: MergedReport): string {
  const { product, baseline, comparison, sample } = merged;
  const lines: string[] = [];

  lines.push('# 《互认减免核对表》手工基线对照 benchmark');
  lines.push('');
  lines.push(
    `> 同一批 ${sample.rows} 行互认减免明细上，把「Excel 透视表手工对账（6 张表）」与「本产品」并排跑一遍：` +
      '差异条目能不能逐行对上，人工建表要多久，机器跑完要多久。',
  );
  lines.push('');
  lines.push(
    '**诚实标注**：手工一侧的耗时是**工时模型估算**（真人本轮不可测，参数与口径见 ' +
      '`docs/baseline-workflow.md`，科室可替换参数重跑）；本产品一侧是**实测墙钟**。' +
      '两侧的差异条目数则是**逐行实算**，不是估的。',
  );
  lines.push('');

  lines.push('## 样本');
  lines.push('');
  lines.push('| 项 | 值 |');
  lines.push('|---|---|');
  lines.push(`| 批次文件 | \`${sample.input}\` |`);
  lines.push(`| 条目数 | ${sample.rows} |`);
  lines.push(`| 互认目录版本 | ${sample.catalog_version} |`);
  lines.push('');

  lines.push('## 两列并排');
  lines.push('');
  lines.push('| 指标 | 手工透视基线（6 张表） | 本产品 |');
  lines.push('|---|---|---|');
  lines.push(`| 条目数 | ${baseline ? baseline.rows : '—'} | ${product ? product.rows : '—'} |`);
  lines.push(
    `| 差异条数（口径归一后） | ${baseline ? baseline.difference_count : '—'} | ${
      product ? product.normalized_difference_count : '—'
    } |`,
  );
  lines.push(
    `| 差异条数（出厂 CLI 路径） | ${baseline ? baseline.difference_count : '—'} | ${
      product ? product.difference_count : '—'
    } |`,
  );
  lines.push(
    `| 逐行结论是否一致 | — | 口径归一后 ${
      comparison.normalized.consistent ? '**一致**（分歧 0 行）' : `**不一致**（${comparison.normalized.divergent_rows.length} 行分歧）`
    }；出厂 CLI 路径 ${
      comparison.as_shipped.consistent
        ? '一致'
        : `**不一致**（${comparison.as_shipped.divergent_rows.length} 行分歧）`
    } |`,
  );
  lines.push(
    `| 需人工处理条数（差异 + 挂起） | ${baseline ? baseline.difference_count + baseline.hang_count : '—'} | ${
      product ? product.need_manual_count : '—'
    } |`,
  );
  lines.push(
    `| 建表 / 判定作业耗时 | ${baseline ? fmtSeconds(baseline.estimated_seconds) : '—'}（工时模型估算） | ${
      product ? `${product.total_ms.toFixed(0)} ms（实测）` : '—'
    } |`,
  );
  lines.push(
    `| 　├ 建 6 张透视表 + 逐行扫表 | ${
      baseline ? fmtSeconds(baseline.build_window_seconds) : '—'
    }（对应现场口述的「2 小时 6 表」那一段） | ${
      product ? `${product.total_ms.toFixed(0)} ms（取数 → 判定 → 核对表，8 步里已落地的 4 步）` : '—'
    } |`,
  );
  lines.push(
    `| 　└ 命中行逐条回查（第二个工作日） | ${
      baseline ? fmtSeconds(baseline.hit_seconds) : '—'
    }（翻目录、找留痕、问医保办） | —（本产品只产出结论与依据，回查仍要人做） |`,
  );
  lines.push(
    `| 端到端耗时（含 CLI 进程启动） | — | ${
      product && product.cli_wall_ms !== null ? `${product.cli_wall_ms.toFixed(0)} ms` : '—'
    } |`,
  );
  lines.push(
    `| 峰值常驻内存 | — | ${product ? `${(product.peak_rss_bytes / 1024 / 1024).toFixed(1)} MB` : '—'} |`,
  );
  lines.push(
    `| 耗时倍数（机器级：手工建表 ÷ 机器跑完） | — | ${fmtSpeedup(comparison.speedup_machine)} |`,
  );
  lines.push(
    `| 耗时倍数（净：两侧同样要付的人工尾段都计入后） | — | ${fmtSpeedup(comparison.speedup_net)} |`,
  );
  lines.push('');

  if (product) {
    lines.push('### 本产品四态分布');
    lines.push('');
    lines.push('| 结论 | 出厂 CLI 路径 | 口径归一后 |');
    lines.push('|---|---|---|');
    const keys = Object.keys(product.normalized_distribution);
    for (const k of keys) {
      lines.push(
        `| ${k} | ${product.distribution[k] ?? 0} | ${product.normalized_distribution[k] ?? 0} |`,
      );
    }
    lines.push('');
    lines.push('### 本产品分步耗时');
    lines.push('');
    lines.push('| 步骤 | 耗时 (ms) |');
    lines.push('|---|---|');
    for (const s of product.stages) lines.push(`| ${s.name} | ${s.ms.toFixed(1)} |`);
    lines.push(`| **合计** | **${product.total_ms.toFixed(1)}** |`);
    lines.push('');
    lines.push('### 8 步流程定义的覆盖情况');
    lines.push('');
    lines.push('| 步骤 | 本轮是否计时 | 说明 |');
    lines.push('|---|---|---|');
    for (const s of product.step_coverage) {
      lines.push(`| ${s.step} | ${s.covered ? '是' : '否'} | ${s.note} |`);
    }
    lines.push('');
    if (product.unevaluated_layers.length > 0) {
      lines.push(
        `本批样例只含区域平台减免明细，**未含**院内收费行与结算侧支付分项，因此下列口径层本批未参与判定：` +
          `${product.unevaluated_layers.join('；')}。`,
      );
      lines.push('');
    }
  }

  if (baseline) {
    lines.push('### 手工基线的 6 张透视表');
    lines.push('');
    lines.push('| 表 | 口径 | 行数 | 命中 | 估算耗时 |');
    lines.push('|---|---|---|---|---|');
    for (const t of baseline.tables) {
      lines.push(`| ${t.id} ${t.name} | ${t.scope} | ${t.rows_in} | ${t.hits} | ${fmtSeconds(t.seconds)} |`);
    }
    lines.push('');
    lines.push(
      `手工基线差异条数 **${baseline.difference_count}** 条；挂起（需人工补材料）**${baseline.hang_count}** 条；` +
        `其中带重新检查情形码的行 ${baseline.refuse_rows} 条、留痕齐全可直接按实收结算的 ${baseline.refuse_hit} 条；` +
        `挂起条目按口径归并出 **${baseline.issue_categories}** 个待办问题类别。`,
    );
    lines.push('');
    if (baseline.notes.length > 0) {
      lines.push('逐表备注：');
      lines.push('');
      for (const note of baseline.notes) lines.push(`- ${note}`);
      lines.push('');
    }
  }

  lines.push('## 差异条数是否一致');
  lines.push('');
  lines.push('### 口径归一后（本产品补读「重新检查」两列）');
  lines.push('');
  lines.push(comparison.normalized.divergence_reason);
  lines.push('');
  if (comparison.normalized.divergent_rows.length > 0) {
    lines.push('| 原文行号 | 本产品 | 手工基线 | 说明 |');
    lines.push('|---|---|---|---|');
    for (const d of comparison.normalized.divergent_rows.slice(0, 20)) {
      lines.push(`| ${d.row_no} | ${d.product} | ${d.baseline} | ${d.reason} |`);
    }
    lines.push('');
  }
  lines.push('### 出厂 CLI 路径（本产品当前取数口径）');
  lines.push('');
  lines.push(comparison.as_shipped.divergence_reason);
  lines.push('');
  if (comparison.as_shipped.divergent_rows.length > 0) {
    lines.push('| 原文行号 | 本产品 | 手工基线 | 说明 |');
    lines.push('|---|---|---|---|');
    for (const d of comparison.as_shipped.divergent_rows.slice(0, 20)) {
      lines.push(`| ${d.row_no} | ${d.product} | ${d.baseline} | ${d.reason} |`);
    }
    if (comparison.as_shipped.divergent_rows.length > 20) {
      lines.push(
        `| … | | | 其余 ${comparison.as_shipped.divergent_rows.length - 20} 行同因，逐行清单见 \`reports/benchmark.json\` |`,
      );
    }
    lines.push('');
  }

  lines.push('## 耗时倍数怎么来的');
  lines.push('');
  lines.push(
    `- **机器级倍数** = 手工 6 张表的工时估算 ÷ 本产品端到端实测。这条数字只说明「建表核对」那段被替代掉了。`,
  );
  lines.push(
    `- **净倍数** = （手工 6 张表 + 人工尾段）÷（本产品实测 + 同样的人工尾段）。人工尾段（差异条目双人确认、` +
      '挂起条目催补材料）自动化替代不掉，两侧都得付，所以净倍数才是可对外承诺的那个数。',
  );
  lines.push(
    `- 本产品侧人工尾段估算 ${fmtSeconds(comparison.residual.product_seconds)}、手工侧 ${fmtSeconds(
      comparison.residual.baseline_seconds,
    )}，挂起条目按口径归并出 ${comparison.residual.issue_categories} 个待办问题类别。`,
  );
  lines.push('');

  lines.push('## 怎么复现');
  lines.push('');
  lines.push('```bash');
  lines.push('node scripts/gen-batch.mjs --rows 1500 --seed 42 --out tests/stress   # 造同一批样例');
  lines.push('node scripts/benchmark-manual.ts        # 本产品侧：跑全流程、记实测耗时与内存');
  lines.push('node scripts/benchmark-baseline.ts     # 手工基线侧：复现 6 张表口径、记工时估算');
  lines.push('```');
  lines.push('');
  lines.push(
    '两列数字都出自上面两条命令；`reports/benchmark.md` 由它们写出，' +
      '`reports/benchmark.json` 是同一份数据的机器可读版（规模基线）。',
  );
  lines.push('');

  return lines.join('\n');
}

/** 解析命令行参数（--key value / --key）。 */
export function parseArgs(argv: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags.set(key, 'true');
    } else {
      flags.set(key, next);
      i += 1;
    }
  }
  return flags;
}
