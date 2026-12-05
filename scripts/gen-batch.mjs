#!/usr/bin/env node
/**
 * 合成互认减免批次生成器（压力集 / 规模验收用）。
 *
 * 真实院内减免明细与真实区域平台实例在本轮拿不到，必须有一条脚本化的
 * 数据生产路径，否则「1500–3000 行规模」只能靠手写小样例凑，耗时与内存
 * 的规模基线也就无从谈起。
 *
 * 三条纪律，代码里逐条守着：
 *
 *  1. **同 seed 两次运行逐字节一致**。金额等随机量来自 seed 派生的伪随机
 *     流（每行一个独立子流，改一行不会牵动整批）；ZIP 条目不写修改时间戳；
 *     目录快照的获取时间是钉死的常量；生成时刻**不**写进任何产物——
 *     写进去的那一刻，「可重跑」就只剩一句口号。
 *  2. **只写 tests/stress/ 与 tests/samples/**。目标是 tests/gold/ 时直接
 *     报错退出：金标准只由人工标注产出，生成器往里写就是自证循环。
 *  3. **完全不联网**。互认目录快照随脚本落本地，不去区域平台拉——断网时
 *     照样能把整批压力数据造出来。
 *
 * 默认规模：**2000 行**互认减免明细（目标区间 1500–3000，`--rows` 可调）。
 *
 * 用法：
 *   node scripts/gen-batch.mjs [--rows N] [--seed S] [--out DIR]
 *   npm run gen:batch -- --rows 2000 --seed 42 --out tests/stress
 *
 * 产物（全部落在 --out 目录内）：
 *   waiver_batch_<rows>_<seed>.xlsx          真 OOXML 工作簿（两行合并表头）
 *   waiver_batch_<rows>_<seed>.gb18030.xlsx   GB18030 编码的制表符文本载荷
 *   catalog-snapshot.json                      互认目录快照（离线副本）
 *   perturbations_<rows>_<seed>.json           扰动清单（逐条行号与扰动类型）
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWorkbook } from './lib/xlsx-writer.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');

/** 默认规模与目标区间。 */
const DEFAULT_ROWS = 2000;
const DEFAULT_SEED = 42;
const DEFAULT_OUT = 'tests/stress';
const TARGET_ROWS_MIN = 1500;
const TARGET_ROWS_MAX = 3000;

/** 批次号一律用脱敏占位，不写可能被误认为真实的批次号。 */
const BATCH_NO = '示例批次丙';
const INSTITUTIONS = ['H-EXEMPLAR-01', 'H-EXEMPLAR-02'];

/**
 * 互认目录快照（离线副本，生成器不联网）。
 *
 * 获取时间写成常量而不是 `new Date()`：同一 seed 两次生成必须逐字节一致，
 * 时间戳一变哈希就对不上。快照本身只用于压力批次对拍，不作任何口径依据。
 */
const CATALOG = {
  version: 'CAT-EX-A',
  effective_date: '2026-01-01',
  fetched_at: '2026-01-01T00:00:00+08:00',
  source: '区域平台互认目录快照（合成批次的离线副本；生成器不联网，内容随脚本写死）',
  items: [
    {
      project_code: 'PRJ-EX-001',
      name: '示例胸部CT平扫',
      hr_flag: true,
      scope: ['H-EXEMPLAR-01', 'H-EXEMPLAR-02'],
      waiver_ratio: 1,
      mapped_insurance_code: 'EX-INS-001',
    },
    {
      project_code: 'PRJ-EX-002',
      name: '示例血常规五分类',
      hr_flag: true,
      scope: ['H-EXEMPLAR-01', 'H-EXEMPLAR-02'],
      waiver_ratio: 1,
      mapped_insurance_code: 'EX-INS-002',
    },
    {
      project_code: 'PRJ-EX-003',
      name: '示例未参加质量评价项目',
      hr_flag: false,
      scope: ['H-EXEMPLAR-01', 'H-EXEMPLAR-02'],
      waiver_ratio: 1,
      mapped_insurance_code: 'EX-INS-003',
    },
    {
      project_code: 'PRJ-EX-004',
      name: '示例腹部超声',
      hr_flag: true,
      scope: ['H-EXEMPLAR-01', 'H-EXEMPLAR-02'],
      waiver_ratio: 0.5,
      mapped_insurance_code: 'EX-INS-004',
    },
  ],
};

/** 目录内、带 HR 标志的项目（干净行从这几个里取）。 */
const CLEAN_PROJECTS = CATALOG.items.filter((i) => i.hr_flag);

/** 入站列：前 9 列是入站必需口径，后 2 列承载第十九条情形码与证据。 */
const COLUMNS = [
  { key: 'batch_no', label: '批次号' },
  { key: 'project_code', label: '项目编码' },
  { key: 'project_name', label: '项目名称' },
  { key: 'institution_code', label: '机构编码' },
  { key: 'catalog_version', label: '互认目录版本' },
  { key: 'patient_ref', label: '居民标识' },
  { key: 'original_amount', label: '原价' },
  { key: 'waiver_amount', label: '本院减免金额' },
  { key: 'charged_amount', label: '本院实收金额' },
  { key: 'refuse_code', label: '重新检查情形码' },
  { key: 'refuse_evidence', label: '重新检查证据' },
];

const TITLE = '区域平台检查检验结果互认减免明细（合成压力批次 · 脱敏占位）';
const GROUP_ROW = [
  '结算批次与互认项目',
  null,
  '机构与互认目录',
  null,
  null,
  '参保人',
  '金额（元）',
  null,
  null,
  '重新检查（第十九条）',
  null,
];

/**
 * 扰动计划：每类占多少比例的条目。
 *
 * 顺序即优先级：先落位的类别占住槽位，后面的类别在剩下的槽位里铺开，
 * 同一行不会被两种扰动同时命中——一行同时缺机构码又缺目录版本，测出来的
 * 是「缺哪个键」，不是「缺几个键」。
 */
const PERTURBATION_RATIOS = {
  missing_catalog_version: 0.012,
  missing_institution_code: 0.012,
  missing_required: 0.012,
  amount_mismatch: 0.02,
  refuse_hit: 0.03,
  no_hr_flag: 0.015,
  catalog_out_of_scope: 0.02,
};

/** 空值脏行：每多少条插一行整行空白。 */
const BLANK_ROW_EVERY = 97;
/** 合并单元格：每多少条干净行起一次「居民标识」纵向合并。 */
const MERGE_EVERY = 11;

// ── 伪随机（seed 派生，每行一个独立子流） ────────────────────────────────

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rowRandom(seed, index) {
  return mulberry32((Math.imul(seed, 0x9e3779b1) + Math.imul(index + 1, 0x85ebca6b)) >>> 0);
}

/** 分（整数）→ 两位小数的元文本；不经浮点，避免 12.300000000000001。 */
function yuan(cents) {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

// ── 参数与落盘位置守卫 ────────────────────────────────────────────────────

function parseArgs(argv) {
  const flags = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags.set(key, 'true');
    else {
      flags.set(key, next);
      i += 1;
    }
  }
  return flags;
}

function usage() {
  return [
    '用法：node scripts/gen-batch.mjs [--rows N] [--seed S] [--out DIR]',
    '',
    `  --rows N    数据行数（默认 ${DEFAULT_ROWS}，压力集目标区间 ${TARGET_ROWS_MIN}–${TARGET_ROWS_MAX}）`,
    '  --seed S    随机种子（默认 42）；同 seed 两次运行逐字节一致',
    `  --out DIR   输出目录（默认 ${DEFAULT_OUT}）；只允许 tests/stress/ 与 tests/samples/`,
    '',
    '示例：',
    '  node scripts/gen-batch.mjs --rows 2000 --seed 42 --out tests/stress',
  ].join('\n');
}

/**
 * 输出目录守卫：生成器只允许写压力集与样例目录。
 *
 * 目标是 tests/gold/ 时直接报错退出——金标准只由人工标注产出，生成器往
 * 里写就是自证循环：按规则造数，再用同一套规则去判，当然全过。
 */
function assertWritableTarget(outDir) {
  const rel = relative(PROJECT_ROOT, outDir);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`输出目录必须在本项目内：${outDir}`);
  }
  const segments = rel.split(sep);
  if (segments.includes('gold')) {
    throw new Error(
      '金标准目录只由人工标注产出，生成器禁止写入 tests/gold/（自证循环）。请改用 tests/stress/ 或 tests/samples/',
    );
  }
  if (!segments.includes('stress') && !segments.includes('samples')) {
    throw new Error(`生成器只允许写 tests/stress/ 与 tests/samples/，收到：${rel}`);
  }
}

// ── 扰动分配 ──────────────────────────────────────────────────────────────

/** 把各类扰动均匀铺到行号上，同一行只归一类。 */
function assignKinds(n, ratios) {
  const owner = new Array(n).fill(null);
  const counts = {};
  for (const [kind, ratio] of Object.entries(ratios)) {
    const want = Math.min(n, Math.max(1, Math.round(n * ratio)));
    let placed = 0;
    let guard = 0;
    while (placed < want && guard < n * 4) {
      guard += 1;
      const base = Math.min(n - 1, Math.floor(((placed + 0.5) * n) / want));
      let pos = base;
      let hop = 0;
      while (owner[pos] !== null && hop < n) {
        pos = (pos + 1) % n;
        hop += 1;
      }
      if (owner[pos] !== null) break;
      owner[pos] = kind;
      placed += 1;
    }
    counts[kind] = placed;
  }
  return { owner, counts };
}

// ── 条目构造 ──────────────────────────────────────────────────────────────

/** 构造一行的单元格（长度等于列数；短行少几个尾巴列）。 */
function buildCells(kind, index, rng) {
  const cleanProject = CLEAN_PROJECTS[Math.floor(rng() * CLEAN_PROJECTS.length) % CLEAN_PROJECTS.length];
  const project = cleanProject;
  const institution = INSTITUTIONS[rng() < 0.7 ? 0 : 1];
  const patient = `脱敏居民-${String(index + 1).padStart(6, '0')}`;
  const original = 3000 + Math.floor(rng() * 90000);
  const expectedPayable = Math.round(original * (1 - project.waiver_ratio));

  let cells = [
    BATCH_NO,
    project.project_code,
    project.name,
    institution,
    CATALOG.version,
    patient,
    yuan(original),
    yuan(original - expectedPayable),
    yuan(expectedPayable),
    '',
    '',
  ];
  let detail = {};

  switch (kind) {
    case 'catalog_out_of_scope':
      cells[1] = 'PRJ-EX-999';
      cells[2] = '示例目录外项目';
      detail = { project_code: 'PRJ-EX-999' };
      break;
    case 'no_hr_flag':
      cells[1] = 'PRJ-EX-003';
      cells[2] = '示例未参加质量评价项目';
      detail = { project_code: 'PRJ-EX-003', hr_flag: false };
      break;
    case 'missing_catalog_version':
      cells[4] = '';
      detail = { missing_field: 'catalog_version' };
      break;
    case 'missing_institution_code':
      cells[3] = '';
      detail = { missing_field: 'institution_code' };
      break;
    case 'amount_mismatch':
      // 本院没按互认目录减免，照收了全款 → 应收口径不符。
      cells[7] = '0.00';
      cells[8] = yuan(original);
      detail = { original: yuan(original), charged: yuan(original) };
      break;
    case 'missing_required':
      if (index % 2 === 0) {
        // 空单元格：缺失 ≠ 0
        cells[7] = '';
        detail = { missing_field: 'waiver_amount', variant: 'empty_cell' };
      } else {
        // 结构短行：末尾几列根本没落单元格。
        cells = cells.slice(0, 8);
        detail = { missing_field: 'charged_amount', variant: 'short_row' };
      }
      break;
    case 'refuse_hit':
      // 第十九条情形：按实际发生费用收取，不判互认减免。
      cells[7] = '0.00';
      cells[8] = yuan(original);
      cells[9] = `R19-${(index % 6) + 1}`;
      cells[10] = index % 2 === 0 ? '已留痕（脱敏样例）' : '';
      detail = { refuse_code: cells[9], evidence: cells[10] === '' ? 'none' : 'present' };
      break;
    default:
      break;
  }

  return { cells, detail };
}

/** 该扰动对应的期望结论（供回归对拍；压力集不参与准确率统计）。 */
const EXPECTED_VERDICT = {
  clean: '一致',
  catalog_out_of_scope: '不可判定',
  no_hr_flag: '不可判定',
  missing_catalog_version: '不可判定',
  missing_institution_code: '不可判定',
  amount_mismatch: '有差异',
  missing_required: '不可判定',
  refuse_hit: '命中第十九条',
  blank_row: '跳过',
};

// ── 主流程 ────────────────────────────────────────────────────────────────

function main(argv) {
  const flags = parseArgs(argv);
  if (flags.has('help')) {
    process.stdout.write(usage() + '\n');
    return 0;
  }

  const rows = Number.parseInt(flags.get('rows') ?? String(DEFAULT_ROWS), 10);
  const seed = Number.parseInt(flags.get('seed') ?? String(DEFAULT_SEED), 10);
  const outDir = resolve(PROJECT_ROOT, flags.get('out') ?? DEFAULT_OUT);

  if (!Number.isFinite(rows) || rows < 1) throw new Error(`--rows 必须是正整数，收到：${flags.get('rows')}`);
  if (!Number.isFinite(seed)) throw new Error(`--seed 必须是整数，收到：${flags.get('seed')}`);
  assertWritableTarget(outDir);

  if (rows < TARGET_ROWS_MIN || rows > TARGET_ROWS_MAX) {
    process.stderr.write(
      `提示：${rows} 行不在压力集目标区间 ${TARGET_ROWS_MIN}–${TARGET_ROWS_MAX} 内，仍按请求值生成。\n`,
    );
  }

  // 1) 扰动分配
  const { owner, counts } = assignKinds(rows, PERTURBATION_RATIOS);

  // 2) 条目内容
  const specs = [];
  for (let i = 0; i < rows; i += 1) {
    const kind = owner[i];
    const rng = rowRandom(seed, i);
    const { cells, detail } = buildCells(kind, i, rng);
    specs.push({ index: i, kind, cells, detail });
  }

  // 3) 行号编排：标题 1 行 + 两行合并表头 2 行 + 数据行 + 空值脏行
  //    （xlsx 与 GB18030 文本载荷共用同一份版面，避免两份产物对不上号）
  const HEADER_ROWS = 3;
  const sheetRowOf = new Array(rows);
  const layout = [];
  let sheetRow = HEADER_ROWS;
  for (let i = 0; i < rows; i += 1) {
    sheetRow += 1;
    sheetRowOf[i] = sheetRow;
    layout.push({ r: sheetRow, type: 'data', dataIndex: i });
    if ((i + 1) % BLANK_ROW_EVERY === 0 && i + 1 < rows) {
      sheetRow += 1;
      layout.push({ r: sheetRow, type: 'blank', dataIndex: null });
    }
  }
  const sheetRows = sheetRow;
  const blankSheetRows = layout.filter((l) => l.type === 'blank').map((l) => l.r);

  // 4) 合并单元格：干净行两两合并「居民标识」（只在上两行相邻时合）
  const mergeAnchor = new Set();
  const mergeTail = new Set();
  for (let i = 0; i + 1 < rows; i += 1) {
    if (owner[i] !== null || owner[i + 1] !== null) continue;
    if (i % MERGE_EVERY !== 0) continue;
    if (sheetRowOf[i + 1] !== sheetRowOf[i] + 1) continue;
    mergeAnchor.add(i);
    mergeTail.add(i + 1);
  }

  // 5) 落工作表
  const merges = ['A1:K1', 'A2:B2', 'C2:E2', 'G2:I2', 'J2:K2'];
  const sheetRowsXml = [
    { r: 1, cells: [TITLE] },
    { r: 2, cells: GROUP_ROW },
    { r: 3, cells: COLUMNS.map((c) => c.label) },
  ];
  const textLines = [TITLE, GROUP_ROW.map((v) => (v === null ? '' : v)).join('\t'), COLUMNS.map((c) => c.label).join('\t')];

  for (const item of layout) {
    if (item.type === 'blank') {
      // 空值脏行：整行空白，平台导出里最常见的垃圾行。
      sheetRowsXml.push({ r: item.r, cells: [] });
      textLines.push('');
      continue;
    }
    const i = item.dataIndex;
    const spec = specs[i];
    const rowNumber = item.r;
    const cells = spec.cells.slice();

    if (mergeTail.has(i)) {
      // xlsx：居民标识不落单元格，靠合并区间回落；文本载荷不支持合并，
      // 平台导出只能把值重复一遍，所以文本行里补回该值。
      cells[5] = null;
    }
    if (mergeAnchor.has(i)) {
      merges.push(`F${rowNumber}:F${rowNumber + 1}`);
    }

    sheetRowsXml.push({ r: rowNumber, cells });
    const textCells = cells.map((v) => (v === null || v === undefined ? '' : v));
    if (mergeTail.has(i)) textCells[5] = specs[i - 1].cells[5];
    textLines.push(textCells.join('\t'));
  }

  // 6) 扰动清单（逐条行号 + 扰动类型）
  const entries = [];
  for (let i = 0; i < rows; i += 1) {
    const spec = specs[i];
    if (!spec.kind) continue;
    entries.push({
      data_index: i,
      sheet_row: sheetRowOf[i],
      kind: spec.kind,
      expected_verdict: EXPECTED_VERDICT[spec.kind],
      detail: spec.detail,
    });
  }
  for (const blankRow of blankSheetRows) {
    entries.push({ data_index: null, sheet_row: blankRow, kind: 'blank_row', expected_verdict: EXPECTED_VERDICT.blank_row, detail: {} });
  }
  for (const i of mergeAnchor) {
    entries.push({
      data_index: i,
      sheet_row: sheetRowOf[i],
      kind: 'merged_cell',
      expected_verdict: EXPECTED_VERDICT.clean,
      detail: { merge: `F${sheetRowOf[i]}:F${sheetRowOf[i] + 1}`, field: 'patient_ref' },
    });
  }

  // 7) 落盘
  mkdirSync(outDir, { recursive: true });
  const stem = `waiver_batch_${rows}_${seed}`;
  const xlsxPath = resolve(outDir, `${stem}.xlsx`);
  const gbPath = resolve(outDir, `${stem}.gb18030.xlsx`);
  const catalogPath = resolve(outDir, 'catalog-snapshot.json');
  const manifestPath = resolve(outDir, `perturbations_${rows}_${seed}.json`);

  writeFileSync(xlsxPath, buildWorkbook({ rows: sheetRowsXml, merges, sheetName: '互认减免明细' }));

  // GB18030 文本载荷：Node 的 TextEncoder 只出 UTF-8，编码借 scripts/gb18030_encode.py。
  // python3 不可用时降级跳过这一份，不影响主批次（并在清单里如实标注）。
  let gbWritten = false;
  try {
    const payload = textLines.join('\n') + '\n';
    const encoded = execFileSync('python3', [resolve(HERE, 'gb18030_encode.py')], {
      input: payload,
      maxBuffer: 1 << 26,
    });
    writeFileSync(gbPath, encoded);
    gbWritten = true;
  } catch (err) {
    process.stderr.write(`提示：GB18030 文本载荷未生成（需要 python3，仅开发期造数用）：${String(err.message ?? err)}\n`);
  }

  writeFileSync(catalogPath, JSON.stringify(CATALOG, null, 2) + '\n', 'utf8');

  const countsAll = {
    ...counts,
    clean: rows - Object.values(counts).reduce((a, b) => a + b, 0),
    blank_row: blankSheetRows.length,
    merged_cell: mergeAnchor.size,
    merged_header: 1,
    gb18030_twin: gbWritten ? 1 : 0,
  };

  const manifest = {
    generator: 'scripts/gen-batch.mjs',
    rows,
    seed,
    batch_no: BATCH_NO,
    catalog_version: CATALOG.version,
    data_rows: rows,
    sheet_rows: sheetRows,
    header_rows: HEADER_ROWS,
    files: {
      batch_xlsx: xlsxPath,
      batch_gb18030: gbWritten ? gbPath : null,
      catalog_snapshot: catalogPath,
    },
    counts: countsAll,
    entries,
    notes: [
      '本目录为脚本生成的合成数据，不参与通过判定，不得用于声称准确率。',
      '同一 seed 两次运行逐字节一致：文件里不写生成时刻，目录快照的获取时间是钉死的常量。',
      'expected_verdict 是判定内核接齐第十九条模块后的期望结论，仅供回归对拍。',
      '居民标识、机构编码、项目编码均为脱敏占位。',
    ],
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  process.stdout.write(`已生成 ${rows} 行互认减免明细（seed ${seed}）\n`);
  process.stdout.write(`  批次文件：${xlsxPath}\n`);
  process.stdout.write(`  GB18030 ：${gbWritten ? gbPath : '未生成（缺 python3）'}\n`);
  process.stdout.write(`  目录快照：${catalogPath}\n`);
  process.stdout.write(`  扰动清单：${manifestPath}\n`);
  process.stdout.write(
    `扰动分布：${Object.entries(countsAll)
      .map(([k, v]) => `${k} ${v}`)
      .join(' · ')}\n`,
  );
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`生成失败：${String(err.message ?? err)}\n`);
  process.exitCode = 2;
}
