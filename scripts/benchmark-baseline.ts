#!/usr/bin/env node
/**
 * benchmark · 手工基线侧：复现「Excel 透视表手工对账（6 张表）」的口径。
 *
 * 这一侧**不调用产品的判定模块**。两侧共用同一份实现，对照就成了自己判自己，
 * 测不出任何东西——所以这里把六张表的每一条口径照着官方原文**独立写一遍**：
 *
 *   · 金额恒等式、目录比例复算、目录符合性、第十九条要件核验，
 *     全部在本文件里现算，不 import `src/rules/*`；
 *   · 唯一借来的两样东西是「读单元格」和「把金额文本读成分」——那是读表工具，
 *     不是口径判断；
 *   · 第十九条六情形的留痕要件另抄一份在 `scripts/lib/benchmark-core.ts`，
 *     与 `src/rules/refuse.ts` 的一致性由 `tests/benchmark/benchmark.test.mjs` 守着。
 *
 * **耗时是工时模型估算，不是实测**：本轮没有真人可测。模型按「建表固定动作
 * + 逐行扫表 + 命中行逐条回查」三段拆开，参数写在 `docs/baseline-workflow.md`，
 * 科室拿到本院真实结算日的耗时记录后换参数重跑即可。
 * **差异条数是逐行实算的**，不是估的。
 */
import { resolve } from 'node:path';
import {
  categorizeUndetermined,
  CODE_STATES,
  computeComparisons,
  evidenceComplete,
  loadMergedReport,
  MANUAL_TIME_PARAMS,
  parseArgs,
  PROJECT_ROOT,
  rawCents,
  readCatalogFile,
  readRawSheet,
  REFUSE_CODES_LOCAL,
  REPORT_JSON,
  REPORT_MD,
  writeMergedReport,
  type BaselineSection,
  type CatalogFile,
  type MergedReport,
  type RowStates,
  type SideState,
} from './lib/benchmark-core.ts';

const DEFAULT_INPUT = 'tests/stress/waiver_batch_1500_42.xlsx';
const DEFAULT_CATALOG = 'tests/stress/catalog-snapshot.json';

/** 金额比较容差（1 分）：差一分钱不报，差两分才报。 */
const TOLERANCE_CENTS = 1;

/** 一行的手工核对结论（手工侧自己的中间产物）。 */
interface ManualRow {
  row_no: number;
  /** 归集键（机构码 × 项目码）；缺键时用空串，聚合成「(空白)」组。 */
  institution_code: string;
  project_code: string;
  catalog_version: string;
  original_cents: number | null;
  waiver_cents: number | null;
  charged_cents: number | null;
  refuse_code: string;
  refuse_evidence: string;
  /** 命中的表号（可多张）。 */
  tables: string[];
  /** 手工侧写下的理由（中文，直接给医保办看）。 */
  reasons: string[];
  /** 结论（未归类时为 null）。 */
  state: SideState | null;
}

/** 金额求和：缺项不参与（手工透视表里空单元格不进求和），缺项单独记。 */
function sumKnown(values: (number | null)[]): number {
  let total = 0;
  for (const v of values) if (v !== null) total += v;
  return total;
}

/** 四舍五入到分（手工侧自带的取整，不借产品的钱工具）。 */
function roundCents(value: number): number {
  return Math.round(value);
}

/** 差额是否超过容差。 */
function beyondTolerance(diff: number): boolean {
  return Math.abs(diff) > TOLERANCE_CENTS;
}

function usage(): string {
  return [
    '用法：node scripts/benchmark-baseline.ts [参数]',
    '',
    '参数：',
    '  --input <文件>     批次文件路径（默认 ' + DEFAULT_INPUT + '）',
    '  --catalog <文件>   互认目录快照（默认 ' + DEFAULT_CATALOG + '）',
    '  --charges <文件>   院内侧 14 类费用导出（可选；不给则第 4 张表建不起来）',
    '  --payments <文件>  结算侧支付分项（可选；不给则第 5 张表建不起来）',
    '  --out <文件>       报告 JSON 落盘路径（默认 ' + REPORT_JSON + '）',
    '  --md <文件>        报告 Markdown 落盘路径（默认 ' + REPORT_MD + '）',
  ].join('\n');
}

/* ------------------------------------------------------------------ *
 * 第 1 张表：机构 H 码 × 项目编码 —— 金额归集表
 * ------------------------------------------------------------------ */

interface GroupBalance {
  key: string;
  original: number;
  waiver: number;
  charged: number;
  rows: ManualRow[];
}

/**
 * 表 1：按「机构 H 码 × 项目编码」建透视，值区放原价 / 减免 / 实收三列，
 * 核每组的「原价 = 减免 + 实收」。
 *
 * 手工做法与工具做法一致的地方：透视表自动求和，人只看**组**；组不平就钻进去
 * 找是哪一行。空键行（机构码或项目码为空）落在「(空白)」组里，一眼就能看见。
 */
function table1Amounts(rows: ManualRow[]): { hits: number[]; reasons: Map<number, string> } {
  const groups = new Map<string, GroupBalance>();
  for (const row of rows) {
    const key = `${row.institution_code}||${row.project_code}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, original: 0, waiver: 0, charged: 0, rows: [] };
      groups.set(key, group);
    }
    group.original += row.original_cents ?? 0;
    group.waiver += row.waiver_cents ?? 0;
    group.charged += row.charged_cents ?? 0;
    group.rows.push(row);
  }

  const hits: number[] = [];
  const reasons = new Map<number, string>();
  const addHit = (row: ManualRow, reason: string) => {
    if (!hits.includes(row.row_no)) hits.push(row.row_no);
    if (!reasons.has(row.row_no)) reasons.set(row.row_no, reason);
    if (!row.tables.includes('T1')) row.tables.push('T1');
  };

  for (const group of groups.values()) {
    // 组不平 → 钻进去找是哪一行。
    if (beyondTolerance(group.original - (group.waiver + group.charged))) {
      for (const row of group.rows) {
        if (row.original_cents === null || row.waiver_cents === null || row.charged_cents === null) {
          const missing = [
            row.original_cents === null ? '原价' : null,
            row.waiver_cents === null ? '减免金额' : null,
            row.charged_cents === null ? '收费金额' : null,
          ]
            .filter((x): x is string => x !== null)
            .join('、');
          addHit(row, `缺「${missing}」（透视表里这一格是空的，组合计对不平；缺失不等于 0）`);
          continue;
        }
        const diff = row.original_cents - (row.waiver_cents + row.charged_cents);
        if (beyondTolerance(diff)) {
          addHit(
            row,
            `金额恒等式不平：原价 ${row.original_cents} 分 ≠ 减免 ${row.waiver_cents} 分 + 实收 ${row.charged_cents} 分（差 ${diff} 分）`,
          );
        }
      }
    }
    // 空键行：落在「(空白)」组里，没法归集到机构 / 项目。
    for (const row of group.rows) {
      if (row.institution_code === '') {
        addHit(row, '实体键缺失：机构编码（本条挂起，不参与结算）');
      }
      if (row.project_code === '') {
        addHit(row, '实体键缺失：项目编码（本条挂起，不参与结算）');
      }
    }
  }

  return { hits, reasons };
}

/* ------------------------------------------------------------------ *
 * 第 2 张表：互认目录版本 × 项目编码 —— 符合性对照表
 * ------------------------------------------------------------------ */

/**
 * 表 2：把互认目录清单贴进第二张表，按「目录版本 + 项目编码」VLOOKUP，
 * 核三件事：项目在不在目录里、有没有 HR 互认标志、互认范围含不含本机构。
 */
function table2Catalog(
  rows: ManualRow[],
  catalog: CatalogFile,
): { hits: number[]; reasons: Map<number, string> } {
  const hits: number[] = [];
  const reasons = new Map<number, string>();
  const addHit = (row: ManualRow, reason: string) => {
    if (!hits.includes(row.row_no)) hits.push(row.row_no);
    if (!reasons.has(row.row_no)) reasons.set(row.row_no, reason);
    if (!row.tables.includes('T2')) row.tables.push('T2');
  };

  for (const row of rows) {
    if (row.catalog_version === '') {
      addHit(row, '实体键缺失：互认目录版本（本条挂起，不参与结算）');
      continue;
    }
    if (row.catalog_version !== catalog.version) {
      // 目录版本对不上：手工侧查不到对应版本的清单，挂起（不回退到当前版本代算）。
      addHit(
        row,
        `互认目录版本缺失：清单里没有版本 ${row.catalog_version} 的目录（查不到即挂起，不用当前版本代算）`,
      );
      continue;
    }
    const item = catalog.items.find((i) => i.project_code === row.project_code);
    if (!item) {
      addHit(
        row,
        `项目 ${row.project_code} 不在互认目录 ${catalog.version} 内（目录外项目不判减免，也不判本院多收）`,
      );
      continue;
    }
    if (!item.hr_flag) {
      addHit(row, `项目 ${row.project_code} 未标注互认标志（HR），不得按互认减免`);
      continue;
    }
    if (row.institution_code !== '' && !item.scope.includes(row.institution_code)) {
      addHit(row, `项目 ${row.project_code} 的互认范围未覆盖本机构 ${row.institution_code}`);
    }
  }

  return { hits, reasons };
}

/* ------------------------------------------------------------------ *
 * 第 3 张表：项目 × 目录减免比例 —— 减免额复算表
 * ------------------------------------------------------------------ */

/**
 * 表 3：从目录清单拉比例列进透视，插计算列「原价 × 比例」= 应减免，
 * 与本院申报减免比对；再核「实收 = 原价 − 申报减免」。
 */
function table3Waiver(
  rows: ManualRow[],
  catalog: CatalogFile,
): { hits: number[]; reasons: Map<number, string> } {
  const hits: number[] = [];
  const reasons = new Map<number, string>();
  const addHit = (row: ManualRow, reason: string) => {
    if (!hits.includes(row.row_no)) hits.push(row.row_no);
    if (!reasons.has(row.row_no)) reasons.set(row.row_no, reason);
    if (!row.tables.includes('T3')) row.tables.push('T3');
  };

  for (const row of rows) {
    if (row.original_cents === null || row.waiver_cents === null || row.charged_cents === null) {
      continue; // 值缺了算不了，等表 1 归到「缺项」里
    }
    const item = catalog.items.find((i) => i.project_code === row.project_code);
    if (!item) continue; // 目录外项目没有比例，等表 2 归到「目录外」里
    const expectedWaiver = roundCents(row.original_cents * item.waiver_ratio);
    if (beyondTolerance(expectedWaiver - row.waiver_cents)) {
      addHit(
        row,
        `申报减免额与目录比例不符：原价 ${row.original_cents} 分 × 比例 ${item.waiver_ratio} = 应减免 ${expectedWaiver} 分，本院申报 ${row.waiver_cents} 分`,
      );
      continue;
    }
    const expectedCharged = row.original_cents - row.waiver_cents;
    if (beyondTolerance(expectedCharged - row.charged_cents)) {
      addHit(
        row,
        `实收与申报减免不自洽：原价 ${row.original_cents} 分 − 申报减免 ${row.waiver_cents} 分 = ${expectedCharged} 分，本院实收 ${row.charged_cents} 分`,
      );
    }
  }

  return { hits, reasons };
}

/* ------------------------------------------------------------------ *
 * 第 4 / 第 5 张表：院内侧 14 类费用、结算侧支付分项
 * ------------------------------------------------------------------ */

/**
 * 表 4：医疗收费信息 14 类费用求和 = 分类金额合计。
 * 表 5：金额合计 = 医保统筹 + 补充医疗 + 医疗救助 + 个人负担；个人负担 = 其他支付 + 个人支付。
 *
 * 两张表都要**院内 / 结算侧的原始导出**才建得起来。区域平台下发的减免明细里
 * 没有这两块数据，所以本批这两张表是空的——这不是脚本偷懒，是本批真没有：
 * 产品侧把这两层标成「本批未参与判定」，手工侧则要等院内导出到位才动得了。
 */
function table4And5Unavailable(
  chargesPath: string | null,
  paymentsPath: string | null,
): { rowsIn: number; hits: number; note: string } {
  if (chargesPath === null && paymentsPath === null) {
    return {
      rowsIn: 0,
      hits: 0,
      note: '第 4 / 第 5 张表本批建不起来：区域平台下发的减免明细里没有院内侧 14 类费用，也没有结算侧支付分项；产品侧对应地把 R5 / R6 标为「本批未参与判定」，两侧口径一致。',
    };
  }
  return {
    rowsIn: 0,
    hits: 0,
    note: '第 4 / 第 5 张表需要院内 / 结算侧原始导出，本轮未接入（见 docs/baseline-workflow.md 的「本批未覆盖的两张表」）。',
  };
}

/* ------------------------------------------------------------------ *
 * 第 6 张表：重新检查（第十九条）情形与留痕登记表
 * ------------------------------------------------------------------ */

/**
 * 表 6：筛出情形码非空的行，逐条对第十九条六情形清单核：
 * 码在不在枚举内、该情形的留痕要件齐不齐。
 *
 * 第十九条给的是「**可以**重新检查」的权限，不是「本院说了就算」——
 * 情形码在、留痕不齐，只能挂起，不能直接按实际发生费用结算。
 */
function table6Refuse(rows: ManualRow[]): {
  hits: number[];
  reasons: Map<number, string>;
  hitRows: number[];
} {
  const hits: number[] = [];
  const reasons = new Map<number, string>();
  const hitRows: number[] = [];
  const addHit = (row: ManualRow, reason: string) => {
    if (!hits.includes(row.row_no)) hits.push(row.row_no);
    if (!reasons.has(row.row_no)) reasons.set(row.row_no, reason);
    if (!row.tables.includes('T6')) row.tables.push('T6');
  };

  for (const row of rows) {
    if (row.refuse_code === '') continue;
    if (!REFUSE_CODES_LOCAL.includes(row.refuse_code)) {
      addHit(
        row,
        `第十九条情形码非法：${row.refuse_code} 不在第十九条六种情形的枚举内（不得当作未命中放行）`,
      );
      continue;
    }
    if (!evidenceComplete(row.refuse_code, row.refuse_evidence)) {
      addHit(
        row,
        `第十九条情形 ${row.refuse_code} 证据不齐：留痕未齐（情形码在、证据不在，不得直接命中第十九条）`,
      );
      continue;
    }
    // 留痕齐了，还要核「实际发生的医疗服务费用」——本批没有院内收费行，核不了。
    addHit(
      row,
      `第十九条情形 ${row.refuse_code} 证据齐全，但院内收费行未取到：实际发生费用算不出来，待院内恢复后重取`,
    );
  }

  return { hits, reasons };
}

/* ------------------------------------------------------------------ *
 * 汇总
 * ------------------------------------------------------------------ */

function main(): number {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.get('help') === 'true') {
    process.stdout.write(usage() + '\n');
    return 0;
  }
  const input = flags.get('input') ?? DEFAULT_INPUT;
  const catalogPath = flags.get('catalog') ?? DEFAULT_CATALOG;
  const chargesPath = flags.get('charges') ?? null;
  const paymentsPath = flags.get('payments') ?? null;
  const jsonPath = flags.get('out') ?? REPORT_JSON;
  const mdPath = flags.get('md') ?? REPORT_MD;

  const sheet = readRawSheet(resolve(PROJECT_ROOT, input));
  const catalog = readCatalogFile(resolve(PROJECT_ROOT, catalogPath));

  const rows: ManualRow[] = sheet.rows.map((r) => ({
    row_no: r.row_no,
    institution_code: r.cells.institution_code ?? '',
    project_code: r.cells.project_code ?? '',
    catalog_version: r.cells.catalog_version ?? '',
    original_cents: rawCents(r, 'original_amount'),
    waiver_cents: rawCents(r, 'waiver_amount'),
    charged_cents: rawCents(r, 'payable_amount'),
    refuse_code: r.cells.refuse_reason_code ?? '',
    refuse_evidence: r.cells.refuse_evidence ?? '',
    tables: [],
    reasons: [],
    state: null,
  }));
  const byRow = new Map(rows.map((r) => [r.row_no, r]));

  const t1 = table1Amounts(rows);
  const t2 = table2Catalog(rows, catalog);
  const t3 = table3Waiver(rows, catalog);
  const t45 = table4And5Unavailable(chargesPath, paymentsPath);
  const t6 = table6Refuse(rows);

  // 六张表各自的命中与理由汇总到行上。
  for (const [hits, reasons, tableId] of [
    [t1.hits, t1.reasons, 'T1'],
    [t2.hits, t2.reasons, 'T2'],
    [t3.hits, t3.reasons, 'T3'],
    [t6.hits, t6.reasons, 'T6'],
  ] as const) {
    for (const rowNo of hits) {
      const row = byRow.get(rowNo);
      if (!row) continue;
      const reason = reasons.get(rowNo);
      if (reason && !row.reasons.includes(reason)) row.reasons.push(reason);
      if (!row.tables.includes(tableId)) row.tables.push(tableId);
    }
  }

  // 逐行归类：与产品同样的优先级——实体键 → 目录符合性 → 必填 → 第十九条 → 差异。
  let differenceCount = 0;
  let hangCount = 0;
  let refuseRows = 0;
  let refuseHit = 0;
  const rowStates: { row: number; code: number }[] = [];
  const categories = new Set<string>();

  for (const row of rows) {
    const text = row.reasons.join('；');
    let state: SideState;

    if (text.includes('实体键缺失')) {
      state = '不可判定';
    } else if (text.includes('不在互认目录') || text.includes('未标注互认标志') || text.includes('互认范围未覆盖') || text.includes('互认目录版本缺失')) {
      state = '不可判定';
    } else if (text.includes('缺「')) {
      state = '不可判定';
    } else if (row.refuse_code !== '') {
      refuseRows += 1;
      state = '不可判定';
    } else if (text.includes('申报减免额与目录比例不符') || text.includes('实收与申报减免不自洽')) {
      state = '有差异';
    } else {
      state = '一致';
    }

    // 留痕齐全且能核到实际发生费用的，才算命中第十九条；本批核不到 → 挂起。
    if (row.refuse_code !== '' && REFUSE_CODES_LOCAL.includes(row.refuse_code)) {
      const evidenceOk = evidenceComplete(row.refuse_code, row.refuse_evidence);
      if (evidenceOk && chargesPath !== null) {
        state = '命中第十九条';
        refuseHit += 1;
      }
    }

    row.state = state;
    if (state === '有差异') differenceCount += 1;
    if (state === '不可判定') {
      hangCount += 1;
      const category = categorizeUndetermined(row.reasons);
      if (category) categories.add(category);
    }
    if (state !== '一致') {
      rowStates.push({ row: row.row_no, code: CODE_STATES.indexOf(state) });
    }
  }

  // 工时模型：建表 + 逐行扫 + 命中行回查，三段分开。
  const tableDefs = [
    {
      id: 'T1',
      name: '机构 H 码 × 项目编码 金额归集表',
      scope: '原价 = 减免 + 实收；空键行归到「(空白)」组',
      actions: '三个金额列拖进透视值区；按机构码、项目码两层分组；核每组恒等式；组不平就钻进去找是哪一行',
      rows_in: rows.length,
      hits: t1.hits.length,
    },
    {
      id: 'T2',
      name: '互认目录版本 × 项目编码 符合性对照表',
      scope: '项目在目录内 + 带 HR 标志 + 互认范围覆盖本机构',
      actions: '把目录清单贴进第二张表；按「版本 + 项目码」VLOOKUP；核 HR 标志列与范围列；查不到的归「目录外」',
      rows_in: rows.length,
      hits: t2.hits.length,
    },
    {
      id: 'T3',
      name: '项目 × 目录减免比例 减免额复算表',
      scope: '原价 × 目录比例 = 应减免；实收 = 原价 − 申报减免',
      actions: '拉比例列进透视；插计算列；与减免列逐组比对；差额行回查原始行',
      rows_in: rows.length,
      hits: t3.hits.length,
    },
    {
      id: 'T4',
      name: '医疗收费信息 14 类费用分项合计表',
      scope: '14 类费用求和 = 分类金额合计',
      actions: '从院内收费行导出 14 类；按项目汇总；与分类金额合计核',
      rows_in: t45.rowsIn,
      hits: t45.hits,
    },
    {
      id: 'T5',
      name: '结算支付分项勾稽表',
      scope: '金额合计 = 医保统筹 + 补充医疗 + 医疗救助 + 个人负担；个人负担 = 其他支付 + 个人支付',
      actions: '从结算清单拉支付分项；两式各算一遍；不平的行标出来',
      rows_in: t45.rowsIn,
      hits: t45.hits,
    },
    {
      id: 'T6',
      name: '重新检查（第十九条）情形与留痕登记表',
      scope: '情形码在六情形枚举内 + 该情形的留痕要件齐全',
      actions: '筛出情形码非空的行；对照六情形清单逐条核；要件缺的挂起待补',
      rows_in: rows.filter((r) => r.refuse_code !== '').length,
      hits: t6.hits.length,
    },
  ];

  let setupSeconds = 0;
  let scanSeconds = 0;
  let hitSeconds = 0;
  const tables = tableDefs.map((t) => {
    const params = MANUAL_TIME_PARAMS[t.id];
    const seconds =
      params.setup_seconds + params.per_row_seconds * t.rows_in + params.per_hit_seconds * t.hits;
    setupSeconds += params.setup_seconds;
    scanSeconds += params.per_row_seconds * t.rows_in;
    hitSeconds += params.per_hit_seconds * t.hits;
    return { ...t, seconds };
  });
  const estimatedSeconds = setupSeconds + scanSeconds + hitSeconds;

  const baseline: BaselineSection = {
    measured: true,
    input,
    rows: rows.length,
    catalog_version: catalog.version,
    tables,
    difference_count: differenceCount,
    hang_count: hangCount,
    refuse_rows: refuseRows,
    refuse_hit: refuseHit,
    estimated_seconds: estimatedSeconds,
    setup_seconds: setupSeconds,
    scan_seconds: scanSeconds,
    hit_seconds: hitSeconds,
    build_window_seconds: setupSeconds + scanSeconds,
    issue_categories: categories.size,
    params: MANUAL_TIME_PARAMS,
    row_states: { rows: rowStates.map((r) => r.row), states: rowStates.map((r) => r.code) },
    notes: [
      t45.note,
      '第 6 张表里带情形码的行共 ' +
        rows.filter((r) => r.refuse_code !== '').length +
        ' 条，其中留痕要件齐全、可直接按实际发生费用结算的 ' +
        refuseHit +
        ' 条；本批无院内收费行，留痕齐全的行也要挂起等院内取数。',
      '工时是**模型估算**（参数见 docs/baseline-workflow.md），差异条数是逐行实算的。',
    ],
  };

  const existing = loadMergedReport(resolve(PROJECT_ROOT, jsonPath));
  const merged: MergedReport = {
    sample: {
      input,
      rows: rows.length,
      catalog_version: catalog.version,
    },
    product: existing?.product ?? null,
    baseline,
    comparison: computeComparisons(existing?.product ?? null, baseline),
  };
  writeMergedReport(merged, resolve(PROJECT_ROOT, jsonPath), resolve(PROJECT_ROOT, mdPath));

  process.stdout.write(
    [
      `批次文件：${input}`,
      `条目数：${rows.length}`,
      `互认目录版本：${catalog.version}`,
      '',
      '手工基线结论：' +
        CODE_STATES.map((s) => `${s} ${s === '有差异' ? differenceCount : s === '不可判定' ? hangCount : s === '命中第十九条' ? refuseHit : rows.length - differenceCount - hangCount - refuseHit}`).join(' · '),
      `差异条数：${differenceCount}；挂起条数：${hangCount}；待办问题类别：${categories.size} 类`,
      '',
      '工时模型估算：',
      `  建 6 张透视表        ${setupSeconds} 秒`,
      `  逐行扫表            ${scanSeconds} 秒`,
      `  命中行逐条回查      ${hitSeconds} 秒`,
      `  合计                ${estimatedSeconds} 秒（${(estimatedSeconds / 3600).toFixed(2)} 小时）`,
      `  其中「建表 + 逐行扫」${baseline.build_window_seconds} 秒（${(baseline.build_window_seconds / 3600).toFixed(2)} 小时）`,
      '',
      `报告：${jsonPath} / ${mdPath}`,
      '',
    ].join('\n'),
  );
  return 0;
}

process.exitCode = main();
