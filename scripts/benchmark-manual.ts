#!/usr/bin/env node
/**
 * benchmark · 本产品侧：跑主路径、记实测耗时与内存。
 *
 * 跑的是**出厂 CLI 走的那条路**（取数 → 判定内核 → 核对表），不是另写一套
 * 「为了 benchmark 而优化的快路径」——量出来的耗时必须是医保办实际会等到的
 * 那个数。耗时取墙钟（`performance.now()`），内存取 RSS 峰值。
 *
 * 两条取数口径都跑：
 *
 *   · **出厂 CLI 路径** —— `src/adapters/column-map.ts` 当前映射的入站列
 *     （不含「重新检查情形码 / 重新检查证据」两列）。这是本产品今天的行为。
 *   · **口径归一后** —— 同一份文件，补读那两列后重判。这是「取数适配层
 *     把这两列接上之后」的行为（见 Task 11）。
 *
 * 两侧都要跑，是因为**口径差必须显式**：手工那一侧的 6 张表看得见情形码与
 * 证据两列，出厂口径看不见。差在哪几行、为什么，报告里逐行写出来，不含糊。
 *
 * 手工基线侧在 `scripts/benchmark-baseline.ts`；两边跑完，
 * `reports/benchmark.md` 就是两列并排的对照报告。
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readWaiverBatch } from '../src/adapters/xlsx-waiver.ts';
import { LEDGER_COLUMNS } from '../src/adapters/column-map.ts';
import { centsToYuan } from '../src/adapters/waiver-record.ts';
import {
  judge,
  judgeRecord,
  VERDICT_LABELS,
  type CatalogSnapshot,
  type Verdict,
  type VerdictResult,
} from '../src/rules/verdict.ts';
import {
  categorizeUndetermined,
  CODE_STATES,
  computeComparisons,
  loadMergedReport,
  parseArgs,
  PROJECT_ROOT,
  readRawSheet,
  REPORT_JSON,
  REPORT_MD,
  writeMergedReport,
  type MergedReport,
  type ProductSection,
  type RowStates,
} from './lib/benchmark-core.ts';

const DEFAULT_INPUT = 'tests/stress/waiver_batch_1500_42.xlsx';
const DEFAULT_CATALOG = 'tests/stress/catalog-snapshot.json';

/** 结论 → 逐行状态码（与 `CODE_STATES` 的顺序严格一致）。 */
const VERDICT_CODE: Record<Verdict, number> = {
  consistent: 0,
  difference: 1,
  undetermined: 2,
  refuse: 3,
};

/**
 * 8 步《互认减免核对流程定义》在本轮的实现覆盖情况。
 *
 * 流程引擎（声明式定义 / 顺序执行 / 幂等 claim / 回执核对）尚未落地，
 * 因此后四步**不计时**——这里如实标出来，不把没跑的步骤算进耗时里。
 */
const STEP_COVERAGE: { step: string; covered: boolean; note: string }[] = [
  {
    step: '1 目录版本核对',
    covered: true,
    note: '已落地：读互认目录快照并按版本冻结取用（目录版本缺失即判不可判定，不回退当前版本代算）',
  },
  {
    step: '2 三方绑定',
    covered: true,
    note: '已落地：实体键 = 机构 H 码 × 项目编码 × 目录版本，缺键产出孤儿记录并指名缺哪个键',
  },
  {
    step: '3 减免复算',
    covered: true,
    note: '已落地：第二十八条应收口径复算 + 第十九条六情形拒判 + 勾稽恒等式 + 14 类费用合计',
  },
  {
    step: '4 差异分类',
    covered: true,
    note: '已落地：四态结论汇流，依据条款号逐条保留，来源行号必带',
  },
  {
    step: '5 挂起确认',
    covered: false,
    note: '未落地：双人逐条确认属流程引擎任务，本轮只产出「有差异 / 不可判定」两类待确认清单',
  },
  {
    step: '6 幂等提交',
    covered: false,
    note: '未落地：出站写与幂等 claim 属后续任务，本轮不产生任何外发调用',
  },
  {
    step: '7 回执核对',
    covered: false,
    note: '未落地：回执号核对与部分成功按条落库属后续任务',
  },
  {
    step: '8 归档',
    covered: false,
    note: '未落地：SQLite 落库、审计只增不改与批次归档属后续任务',
  },
];

function usage(): string {
  return [
    '用法：node scripts/benchmark-manual.ts [参数]',
    '',
    '参数：',
    '  --input <文件>     批次文件路径（默认 ' + DEFAULT_INPUT + '）',
    '  --catalog <文件>   互认目录快照（默认 ' + DEFAULT_CATALOG + '）',
    '  --out <文件>       报告 JSON 落盘路径（默认 ' + REPORT_JSON + '）',
    '  --md <文件>        报告 Markdown 落盘路径（默认 ' + REPORT_MD + '）',
  ].join('\n');
}

/** 测一次 CLI 子进程的真实墙钟（含 Node 启动与文件读盘）。 */
function measureCliWall(input: string, catalog: string): number | null {
  const outPath = join(tmpdir(), `waiver-bench-${process.pid}.csv`);
  const started = performance.now();
  const proc = spawnSync(
    process.execPath,
    [
      resolve(PROJECT_ROOT, 'src/cli.ts'),
      'verify',
      '--input',
      resolve(PROJECT_ROOT, input),
      '--catalog',
      resolve(PROJECT_ROOT, catalog),
      '--out',
      outPath,
    ],
    { cwd: PROJECT_ROOT, stdio: 'ignore' },
  );
  const elapsed = performance.now() - started;
  rmSync(outPath, { force: true });
  if (proc.status !== 0) return null;
  return elapsed;
}

/** 逐行结论 → 逐行状态码（只留非「一致」的行：分歧必然落在非一致行上）。 */
function toRowStates(results: { row: number; code: number }[]): RowStates {
  const rows: number[] = [];
  const states: number[] = [];
  for (const r of results) {
    if (r.code === 0) continue;
    rows.push(r.row);
    states.push(r.code);
  }
  return { rows, states };
}

function emptyDistribution(): Record<string, number> {
  const dist: Record<string, number> = {};
  for (const state of CODE_STATES) dist[state] = 0;
  return dist;
}

/** 证据单元格 → 证据件数组（多个要件用「；、」分隔）。 */
function splitEvidence(text: string): string[] {
  return text
    .split(/[；;、]/)
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

async function main(): Promise<number> {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.get('help') === 'true') {
    process.stdout.write(usage() + '\n');
    return 0;
  }
  const input = flags.get('input') ?? DEFAULT_INPUT;
  const catalogPath = flags.get('catalog') ?? DEFAULT_CATALOG;
  const jsonPath = flags.get('out') ?? REPORT_JSON;
  const mdPath = flags.get('md') ?? REPORT_MD;

  const rssStart = process.memoryUsage().rss;
  let rssPeak = rssStart;
  const sampleRss = () => {
    const rss = process.memoryUsage().rss;
    if (rss > rssPeak) rssPeak = rss;
  };

  // ── 阶段 1：取数 ──────────────────────────────────────────────────────
  const t0 = performance.now();
  const batch = readWaiverBatch(resolve(PROJECT_ROOT, input));
  const t1 = performance.now();
  sampleRss();

  if (batch.batch_held) {
    process.stderr.write(`整批挂起，不做对照：${batch.batch_held.reason}\n`);
    return 2;
  }

  // ── 阶段 2：目录版本核对 ─────────────────────────────────────────────
  const catalog = JSON.parse(
    readFileSync(resolve(PROJECT_ROOT, catalogPath), 'utf8'),
  ) as CatalogSnapshot;
  const t2 = performance.now();
  sampleRss();

  // ── 阶段 3：判定内核逐条判定（出厂口径 + 口径归一） ───────────────────
  const raw = readRawSheet(resolve(PROJECT_ROOT, input));
  const rawByRow = new Map<number, (typeof raw.rows)[number]>();
  for (const row of raw.rows) rawByRow.set(row.row_no, row);

  const distribution = emptyDistribution();
  const normalizedDistribution = emptyDistribution();
  const cliStates: { row: number; code: number }[] = [];
  const normalizedStates: { row: number; code: number }[] = [];
  const ruleCoverage: Record<string, number> = {};
  const unevaluated = new Set<string>();
  const undeterminedReasons: string[] = [];
  const ledgerRows: string[][] = [];

  for (const record of batch.records) {
    // 出厂 CLI 路径：走产品当前取数映射（含「重新检查情形码 / 重新检查证据」
    // 两列）与出厂判定入口。
    const asShipped = judge(record, catalog);
    distribution[VERDICT_LABELS[asShipped.verdict]] += 1;
    cliStates.push({ row: asShipped.source_line_no, code: VERDICT_CODE[asShipped.verdict] });
    for (const layer of asShipped.unevaluated_layers) unevaluated.add(layer);
    for (const rule of asShipped.rules) ruleCoverage[rule] = (ruleCoverage[rule] ?? 0) + 1;

    // 口径归一后：绕过适配层，从原始工作表直接补读那两列重判。
    // 这一路留着，是为了让「适配层有没有把那两列读进来」这件事可核对：
    // 两路结论一致，说明适配层接对了；不一致，差异就落在适配层上。
    const rawRow = rawByRow.get(record.source_line_no);
    const refuse = rawRow
      ? {
          reason_code: rawRow.cells.refuse_reason_code ?? '',
          evidence: splitEvidence(rawRow.cells.refuse_evidence ?? ''),
        }
      : null;
    const normalized = judgeRecord({ record, catalog, refuse });
    normalizedDistribution[VERDICT_LABELS[normalized.verdict]] += 1;
    normalizedStates.push({
      row: normalized.source_line_no,
      code: VERDICT_CODE[normalized.verdict],
    });
    if (normalized.verdict === 'undetermined') undeterminedReasons.push(...normalized.reasons);

    ledgerRows.push(ledgerRow(record, normalized));
  }
  const t3 = performance.now();
  sampleRss();

  // ── 阶段 4：核对表落盘 ───────────────────────────────────────────────
  const ledgerPath = resolve(PROJECT_ROOT, 'out/benchmark-verdicts.csv');
  const csv = ledgerRows
    .map((row) => row.map((cell) => (/[",\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell)).join(','))
    .join('\n');
  mkdirSync(resolve(PROJECT_ROOT, 'out'), { recursive: true });
  writeFileSync(ledgerPath, [LEDGER_COLUMNS.join(','), csv].join('\n') + '\n', 'utf8');
  const t4 = performance.now();
  sampleRss();

  const cliWall = measureCliWall(input, catalogPath);

  const stages = [
    { name: '取数：读批次文件（xlsx → 归一记录）', ms: t1 - t0 },
    { name: '目录版本核对：读目录快照并按版本取用', ms: t2 - t1 },
    { name: '判定内核：逐条判定（出厂口径 + 口径归一各一遍）', ms: t3 - t2 },
    { name: '核对表落盘：写 out/benchmark-verdicts.csv', ms: t4 - t3 },
  ];
  const totalMs = t4 - t0;

  const categories = new Set<string>();
  for (const reasons of undeterminedReasons) {
    const category = categorizeUndetermined([reasons]);
    if (category) categories.add(category);
  }

  const product: ProductSection = {
    measured: true,
    input,
    rows: batch.records.length,
    catalog_version: catalog.version,
    stages,
    total_ms: totalMs,
    cli_wall_ms: cliWall,
    distribution,
    normalized_distribution: normalizedDistribution,
    difference_count: distribution['有差异'] ?? 0,
    normalized_difference_count: normalizedDistribution['有差异'] ?? 0,
    need_manual_count:
      (normalizedDistribution['有差异'] ?? 0) +
      (normalizedDistribution['不可判定'] ?? 0) +
      (normalizedDistribution['命中第十九条'] ?? 0),
    peak_rss_bytes: rssPeak,
    rss_delta_bytes: rssPeak - rssStart,
    rule_coverage: ruleCoverage,
    unevaluated_layers: [...unevaluated],
    step_coverage: STEP_COVERAGE,
    row_states: toRowStates(normalizedStates),
    cli_row_states: toRowStates(cliStates),
    issue_categories: categories.size,
    normalization_note:
      '口径归一 = 同一份文件补读「重新检查情形码 / 重新检查证据」两列后重判；' +
      '出厂 CLI 路径的取数映射（src/adapters/column-map.ts）当前不含这两列。',
  };

  // 合并已落盘的手工基线侧（若已跑过），两列齐全后写报告。
  const existing = loadMergedReport(resolve(PROJECT_ROOT, jsonPath));
  const baseline = existing?.baseline ?? null;
  const merged: MergedReport = {
    sample: {
      input,
      rows: batch.records.length,
      catalog_version: catalog.version,
    },
    product,
    baseline,
    comparison: computeComparisons(product, baseline),
  };

  writeMergedReport(merged, resolve(PROJECT_ROOT, jsonPath), resolve(PROJECT_ROOT, mdPath));

  process.stdout.write(
    [
      `批次文件：${input}（${batch.source_kind}，实际编码 ${batch.encoding}）`,
      `条目数：${batch.records.length}`,
      `互认目录版本：${catalog.version}`,
      '',
      '出厂 CLI 口径：' +
        CODE_STATES.map((s) => `${s} ${distribution[s] ?? 0}`).join(' · '),
      '口径归一后　：' +
        CODE_STATES.map((s) => `${s} ${normalizedDistribution[s] ?? 0}`).join(' · '),
      '',
      `主路径实测耗时：${totalMs.toFixed(1)} ms（含 CLI 进程启动：${
        cliWall === null ? '未测到' : cliWall.toFixed(0) + ' ms'
      }）`,
      `峰值常驻内存：${(rssPeak / 1024 / 1024).toFixed(1)} MB（较启动时 +${(
        (rssPeak - rssStart) /
        1024 /
        1024
      ).toFixed(1)} MB）`,
      `待办问题类别：${categories.size} 类（${[...categories].join('、')}）`,
      `8 步流程定义：本轮已落地并计时 ${product.step_coverage.filter((s) => s.covered).length} 步`,
      '',
      `核对表：out/benchmark-verdicts.csv`,
      `报告：${jsonPath} / ${mdPath}`,
      '',
    ].join('\n'),
  );
  return 0;
}

/** 核对表的一行（与 `src/cli.ts` 的导出字段顺序一致）。 */
function ledgerRow(record: import('../src/adapters/waiver-record.ts').WaiverRecord, verdict: VerdictResult): string[] {
  const values: Record<string, string> = {
    case_id: record.case_id,
    institution_code: record.institution_code ?? '',
    project_code: record.project_code ?? '',
    patient_ref: record.patient_ref ?? '',
    catalog_version: record.catalog_version ?? '',
    original_amount: centsToYuan(record.original_amount),
    waiver_amount: centsToYuan(record.waiver_amount),
    payable_amount: centsToYuan(record.payable_amount),
    basis_clause: verdict.basis_clauses.join('；'),
    source_line_no: String(record.source_line_no),
    verdict: VERDICT_LABELS[verdict.verdict],
    basis_excerpt: verdict.basis_excerpt,
  };
  return LEDGER_COLUMNS.map((col) => values[col] ?? '');
}

process.exitCode = await main();
