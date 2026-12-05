#!/usr/bin/env node
/**
 * 判定内核①（实体绑定 / R8）在人工标注金标准上的模块级报告。
 *
 * 这个脚本回答一个问题：**「实体绑不绑得上」这一层，在人手工标的样例上
 * 表现如何**。它不产出四数混淆矩阵（那由 scripts/gold-matrix.mjs 在判定内核
 * 全部落地后统一出），只出本模块自己的三个数：
 *
 *   命中条数   —— 三个实体键都绑上了，且「目录码 → 医保编码」映射查得到；
 *   孤儿条数   —— 键缺失（缺 H 码 / 缺项目码 / 缺目录版本），每条指名缺哪个键；
 *   不可判定条数 —— 键齐但映射缺失或同名多码歧义，每条指名缺哪条映射。
 *
 * 三条纪律：
 *   1. 只读 tests/gold/cases.jsonl（人工标注夹具），**不读** tests/stress/
 *      （生成器产物）——压力集不参与本报告，也不用于声称准确率。
 *   2. `conflict_flag=true` 的样例**不计入通过判定集**（复核前不算数），
 *      但仍单独列出，科室复核时用得上。
 *   3. 报告不写时间戳：同一份夹具跑两次必须逐字节一致，便于 diff。
 *
 * 用法：
 *   node scripts/gold-module-entity.mjs [--cases <路径>] [--catalog-dir <目录>] [--report-out <路径>]
 *
 * 退出码：0 正常；1 参数或输入错误。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { assessEntityBatch, ENTITY_BASIS } from '../src/rules/entity.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function parseArgs(argv) {
  const opts = {
    cases: 'tests/gold/cases.jsonl',
    catalogDir: 'tests/gold/catalog',
    reportOut: 'reports/gold-module-entity.json',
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

/** 目录快照按版本缓存（同一版本只读一次）。 */
const catalogCache = new Map();
function loadCatalog(version) {
  if (!version) return null;
  if (catalogCache.has(version)) return catalogCache.get(version);
  const file = join(catalogDir, `${version}.json`);
  const snapshot = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  catalogCache.set(version, snapshot);
  return snapshot;
}

/**
 * 金标准夹具里的 `input.record` 本身就是 WaiverRecord 形状，
 * 这里只补齐可能缺省的字段，避免 null 与 undefined 混着传。
 */
function toRecord(input) {
  const r = input.record ?? {};
  return {
    case_id: r.case_id ?? '',
    batch_no: r.batch_no ?? null,
    institution_code: r.institution_code ?? null,
    project_code: r.project_code ?? null,
    project_name: r.project_name ?? null,
    patient_ref: r.patient_ref ?? null,
    catalog_version: r.catalog_version ?? null,
    original_amount: r.original_amount ?? null,
    waiver_amount: r.waiver_amount ?? null,
    payable_amount: r.payable_amount ?? null,
    basis_clause: r.basis_clause ?? null,
    source_line_no: r.source_line_no ?? 0,
    source_encoding: r.source_encoding ?? 'ooxml',
    row_status: r.row_status ?? 'ok',
    held_reason: r.held_reason ?? null,
  };
}

const records = rows.map((row) => toRecord(row.input));
const catalogVersions = [...new Set(records.map((r) => r.catalog_version).filter(Boolean))];
// 夹具里的样例分属不同目录版本，逐条按其交付版本取快照。
const { assessments, duplicates } = (() => {
  const perVersion = new Map();
  for (let i = 0; i < records.length; i += 1) {
    const version = records[i].catalog_version;
    const bucket = perVersion.get(version) ?? [];
    bucket.push(records[i]);
    perVersion.set(version, bucket);
  }
  const all = [];
  for (const [version, bucket] of perVersion) {
    const { assessments: part } = assessEntityBatch(bucket, loadCatalog(version));
    all.push(...part);
  }
  // 批次内分版本评估后，多行分组按全部记录重跑一次。
  const dup = assessEntityBatch(records, null);
  for (let i = 0; i < all.length; i += 1) all[i].duplicate = dup.assessments[i].duplicate ?? null;
  return { assessments: all, duplicates: dup.duplicates };
})();

const byCaseId = new Map(rows.map((row, i) => [row.case_id, { row, assessment: assessments[i] }]));

function summarise(list) {
  const counts = { hit: 0, orphan: 0, undetermined: 0 };
  for (const a of list) {
    if (a.status === 'bound') counts.hit += 1;
    else if (a.status === 'orphan') counts.orphan += 1;
    else counts.undetermined += 1;
  }
  return counts;
}

const judgement = assessments.filter((a) => byCaseId.get(a.case_id)?.row.conflict_flag !== true);
const conflict = assessments.filter((a) => byCaseId.get(a.case_id)?.row.conflict_flag === true);

const detail = (a) => {
  const row = byCaseId.get(a.case_id)?.row;
  return {
    case_id: a.case_id,
    source_line_no: a.source_line_no,
    status: a.status,
    missing_keys: a.missing,
    mapping_status: a.mapping?.status ?? null,
    missing_mapping: a.mapping?.missing_mapping ?? null,
    mapping_candidates: a.mapping?.candidates ?? [],
    reason: a.reasons.join('；'),
    basis_clauses: a.basis_clauses,
    gold_expected_verdict: row?.expected_verdict ?? null,
    gold_expected_basis: row?.expected_basis ?? null,
    basis_agrees_with_gold:
      Array.isArray(row?.expected_basis) && a.basis_clauses.length > 0
        ? [...row.expected_basis].sort().join('|') === [...a.basis_clauses].sort().join('|')
        : null,
  };
};

const orphanCases = judgement.filter((a) => a.status === 'orphan').map(detail);
const undeterminedCases = judgement.filter((a) => a.status === 'undetermined').map(detail);

const report = {
  module: 'entity',
  rule: 'R8',
  rule_name: '机构实体绑定（主键字典）',
  rule_basis: [...ENTITY_BASIS],
  source: opts.cases,
  catalog_dir: opts.catalogDir,
  catalog_versions: catalogVersions,
  totals: {
    cases: rows.length,
    judgement_set: judgement.length,
    conflict_pending_review: conflict.length,
  },
  counts: summarise(judgement),
  counts_all_cases: summarise(assessments),
  orphan_cases: orphanCases,
  undetermined_cases: undeterminedCases,
  conflict_cases: conflict.map(detail),
  duplicate_groups: duplicates,
  checks: {
    every_orphan_names_missing_key: orphanCases.every((c) => c.missing_keys.length > 0),
    every_undetermined_names_missing_mapping: undeterminedCases.every(
      (c) => typeof c.missing_mapping === 'string' && c.missing_mapping.length > 0,
    ),
    basis_agrees_with_gold: orphanCases.concat(undeterminedCases).every((c) => c.basis_agrees_with_gold === true),
    counts_sum_to_judgement_set:
      summarise(judgement).hit + summarise(judgement).orphan + summarise(judgement).undetermined ===
      judgement.length,
  },
};

mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

console.log(
  [
    `实体绑定模块（R8）金标准报告已生成：${opts.reportOut}`,
    `样例 ${report.totals.cases} 条；通过判定集 ${report.totals.judgement_set} 条（复核中 ${report.totals.conflict_pending_review} 条不计入）`,
    `命中 ${report.counts.hit} / 孤儿 ${report.counts.orphan} / 不可判定 ${report.counts.undetermined}`,
    `孤儿样例：${orphanCases.map((c) => `${c.case_id}(缺 ${c.missing_keys.join('、')})`).join('，') || '无'}`,
    `不可判定样例：${undeterminedCases.map((c) => `${c.case_id}(${c.mapping_status})`).join('，') || '无'}`,
  ].join('\n'),
);

export { report };
