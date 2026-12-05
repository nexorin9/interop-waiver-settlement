#!/usr/bin/env node
/**
 * 判定内核②（互认目录符合性 / HR 标志 / R4）在人工标注金标准上的模块级报告。
 *
 * 这个脚本回答一个问题：**「这一条到底算不算互认项目」这一层，在人手工标的
 * 样例上表现如何**。它只出本模块自己的数：
 *
 *   命中条数     —— 在互认项目清单内、带 HR 标志、互认范围覆盖本院；
 *   不可判定条数 —— 目录外 / 未标 HR / 范围不覆盖 / 版本缺失等，每条指名原因；
 *   前置未过条数 —— 实体键缺失（缺 H 码 / 项目码 / 目录版本），实体绑定模块
 *                   已先挂起，本模块不参与（不是本模块判的，不算本模块的功过）。
 *
 * 三条纪律：
 *   1. 只读 tests/gold/cases.jsonl（人工标注夹具），**不读** tests/stress/
 *      （生成器产物）——压力集不参与本报告，也不用于声称准确率。
 *   2. `conflict_flag=true` 的样例**不计入通过判定集**（复核前不算数），
 *      但仍单独列出，科室复核时用得上。
 *   3. 报告不写时间戳：同一份夹具跑两次必须逐字节一致，便于 diff。
 *
 * 用法：
 *   node scripts/gold-module-catalog.mjs [--cases <路径>] [--catalog-dir <目录>] [--report-out <路径>]
 *
 * 退出码：0 正常；1 参数或输入错误。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { assessCatalogConformity, CATALOG_BASIS, CATALOG_LIST_BASIS } from '../src/rules/catalog.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function parseArgs(argv) {
  const opts = {
    cases: 'tests/gold/cases.jsonl',
    catalogDir: 'tests/gold/catalog',
    reportOut: 'reports/gold-module-catalog.json',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--cases') opts.cases = argv[++i];
    else if (arg === '--catalog-dir') opts.catalogDir = argv[++i];
    else if (arg === '--report-out') opts.reportOut = argv[++i];
    else throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

function readJsonl(path) {
  const text = readFileSync(path, 'utf8');
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line, i) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new Error(`${path} 第 ${i + 1} 行不是合法 JSON：${err.message}`);
      }
    });
}

const opts = parseArgs(process.argv.slice(2));
const casesPath = resolve(ROOT, opts.cases);
const catalogDir = resolve(ROOT, opts.catalogDir);
const reportPath = resolve(ROOT, opts.reportOut);

if (!existsSync(casesPath)) {
  console.error(`金标准夹具不存在：${opts.cases}`);
  process.exit(1);
}

const rows = readJsonl(casesPath);

/** 目录快照按版本缓存（同一版本只读一次；取不到就是取不到，不回退）。 */
const catalogCache = new Map();
function loadCatalog(version) {
  if (!version) return null;
  if (catalogCache.has(version)) return catalogCache.get(version);
  const file = join(catalogDir, `${version}.json`);
  const snapshot = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  catalogCache.set(version, snapshot);
  return snapshot;
}

/** 实体键三件套是否齐（齐了才轮到本模块判）。 */
function entityKeyComplete(record) {
  return (
    typeof record.institution_code === 'string' &&
    record.institution_code.trim() !== '' &&
    typeof record.project_code === 'string' &&
    record.project_code.trim() !== '' &&
    typeof record.catalog_version === 'string' &&
    record.catalog_version.trim() !== ''
  );
}

const results = rows.map((row) => {
  const record = row.input.record ?? {};
  if (!entityKeyComplete(record)) {
    return {
      case_id: row.case_id,
      status: 'skipped',
      verdict: null,
      reasons: [],
      basis_clauses: [],
      gold_expected_verdict: row.expected_verdict ?? null,
      gold_expected_basis: row.expected_basis ?? null,
      basis_agrees_with_gold: null,
    };
  }
  const assessment = assessCatalogConformity(
    {
      institution_code: record.institution_code ?? null,
      project_code: record.project_code ?? null,
      catalog_version: record.catalog_version ?? null,
      project_name: record.project_name ?? null,
    },
    loadCatalog(record.catalog_version),
  );
  return {
    case_id: row.case_id,
    status: assessment.status,
    verdict: assessment.verdict,
    reasons: assessment.reasons,
    basis_clauses: assessment.basis_clauses,
    gold_expected_verdict: row.expected_verdict ?? null,
    gold_expected_basis: row.expected_basis ?? null,
    basis_agrees_with_gold: Array.isArray(row.expected_basis)
      ? [...row.expected_basis].sort().join('|') === [...assessment.basis_clauses].sort().join('|')
      : null,
  };
});

const byCaseId = new Map(rows.map((row, i) => [row.case_id, row]));
const judgement = results.filter((r) => byCaseId.get(r.case_id)?.conflict_flag !== true);
const conflict = results.filter((r) => byCaseId.get(r.case_id)?.conflict_flag === true);

function summarise(list) {
  const counts = { hit: 0, undetermined: 0, skipped: 0 };
  for (const r of list) {
    if (r.status === 'in_catalog') counts.hit += 1;
    else if (r.status === 'skipped') counts.skipped += 1;
    else counts.undetermined += 1;
  }
  return counts;
}

const counts = summarise(judgement);
const undeterminedCases = judgement.filter((r) => r.status !== 'in_catalog' && r.status !== 'skipped');
const skippedCases = judgement.filter((r) => r.status === 'skipped');

/** 四态分布（本模块只出两种结论，但整批仍按四态记，便于与金标准对照）。 */
const verdictTally = { 一致: 0, 有差异: 0, 不可判定: 0, 命中第十九条: 0 };
for (const r of judgement) {
  if (r.verdict === 'consistent') verdictTally.一致 += 1;
  else if (r.verdict === 'undetermined') verdictTally.不可判定 += 1;
  else if (r.verdict === 'skipped') verdictTally.不可判定 += 1;
}

const report = {
  module: 'catalog',
  rule: 'R4',
  rule_name: '互认项目范围与 HR 标志',
  rule_basis: [CATALOG_BASIS, CATALOG_LIST_BASIS],
  source: opts.cases,
  catalog_dir: opts.catalogDir,
  catalog_versions: [...new Set(rows.map((r) => (r.input.record ?? {}).catalog_version).filter(Boolean))].sort(),
  totals: {
    cases: rows.length,
    judgement_set: judgement.length,
    conflict_pending_review: conflict.length,
  },
  counts,
  counts_all_cases: summarise(results),
  verdict_tally: verdictTally,
  status_distribution: judgement.reduce((acc, r) => {
    acc[r.status] = (acc[r.status] ?? 0) + 1;
    return acc;
  }, {}),
  undetermined_cases: undeterminedCases,
  skipped_cases: skippedCases,
  conflict_cases: conflict,
  checks: {
    /** 目录符合性判不出「有差异」——差异意味着本院多收了钱。 */
    never_difference: judgement.every((r) => r.verdict !== 'difference'),
    /** 每条不可判定都要指名原因（医保办要知道去催平台补哪一列）。 */
    every_undetermined_names_reason: undeterminedCases.every((r) => r.reasons.length > 0),
    /** 依据条款号与人工标注逐条相等。 */
    basis_agrees_with_gold: undeterminedCases.every((r) => r.basis_agrees_with_gold === true),
    /** 三数相加等于通过判定集。 */
    counts_sum_to_judgement_set: counts.hit + counts.undetermined + counts.skipped === judgement.length,
  },
};

mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

console.log(
  [
    `目录符合性模块（R4）金标准报告已生成：${opts.reportOut}`,
    `样例 ${report.totals.cases} 条；通过判定集 ${report.totals.judgement_set} 条（复核中 ${report.totals.conflict_pending_review} 条不计入）`,
    `命中 ${counts.hit} / 不可判定 ${counts.undetermined} / 前置未过 ${counts.skipped}`,
    `不可判定分布：${Object.entries(report.status_distribution)
      .filter(([k]) => k !== 'in_catalog' && k !== 'skipped')
      .map(([k, v]) => `${k} ${v}`)
      .join('，')}`,
  ].join('\n'),
);

export { report };
