#!/usr/bin/env node
/**
 * 判定内核⑤（减免后个人负担勾稽恒等式 / R5）在人工标注金标准上的模块级报告。
 *
 * 这个脚本回答一个问题：**「减免结算单账做得平不平」这一层，在人手工标的样例上
 * 表现如何**。它只出本模块自己的数：
 *
 *   通过条数     —— 式一（总额式）与式二（负担分解）**各自都**成立；
 *   不平条数     —— 至少一式不平（逐式指名差多少）；
 *   不可判定条数 —— 结算分项整块没取到、或某一项没报/映射不到（缺失 ≠ 零）。
 *
 * 三条纪律：
 *   1. 只读 tests/gold/cases.jsonl（人工标注夹具），**不读** tests/stress/
 *      （生成器产物）——压力集不参与本报告，也不用于声称准确率。
 *   2. `conflict_flag=true` 的样例**不计入通过判定集**（复核前不算数），
 *      但仍单独列出，科室复核时用得上。
 *   3. 报告不写时间戳：同一份夹具跑两次必须逐字节一致，便于 diff。
 *
 * **本模块的结论是「勾稽自洽性」这一层的子结论，不是整条记录的四态结论。**
 * 一条记录的最终结论由判定内核⑧（Task 8）汇流；本报告里的「通过」只说明
 * 两式都平，不代表这条减免最终就是「一致」（它可能栽在目录符合性或应收口径上）。
 * 报告因此把「模块结论 vs 人工标注」按 R5 自己的口径拆开看：
 *   · 误报（false alarm）：人工标注为「一致」，本模块却判不平/不可判定 → 必须为 0；
 *   · 漏报（missed）：人工标注的 `reconcile_unbalanced` 样例，本模块却判平 → 必须为 0；
 *   · 越界（out of scope）：人工标注为「有差异」但本模块判平——那是别的规则的事，
 *     逐条列出类别，让看报告的人知道差在哪。
 *
 * 用法：
 *   node scripts/gold-module-reconcile.mjs [--cases <路径>] [--report-out <路径>]
 *
 * 退出码：0 正常；1 参数或输入错误；2 有自检未过（误报/漏报/三数不相加）。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assessReconcile,
  RECONCILE_BASIS,
  RECONCILE_BASIS_CLAUSES,
  RECONCILE_BASIS_EXCERPT,
  RECONCILE_BASIS_FIELD,
  RECONCILE_BASIS_SOURCE_NOTE,
} from '../src/rules/reconcile.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function parseArgs(argv) {
  const opts = {
    cases: 'tests/gold/cases.jsonl',
    reportOut: 'reports/gold-module-reconcile.json',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--cases') opts.cases = argv[++i];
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
const reportPath = resolve(ROOT, opts.reportOut);

if (!existsSync(casesPath)) {
  console.error(`金标准夹具不存在：${opts.cases}`);
  process.exit(1);
}

const rows = readJsonl(casesPath);

/** 人工标注的 note 开头写明了是哪一式不平（第一式 / 第二式）。 */
function notedIdentity(note) {
  const m = /^第([一二])式/.exec(note ?? '');
  if (!m) return null;
  return m[1] === '一' ? '式一' : '式二';
}

const results = rows.map((row) => {
  const assessment = assessReconcile({ payment_breakdown: row.input.payment_breakdown });
  const goldBasis = Array.isArray(row.expected_basis) ? row.expected_basis : [];
  const moduleBasis = assessment.basis_clauses;
  return {
    case_id: row.case_id,
    category: row.category,
    status: assessment.status,
    verdict: assessment.verdict,
    rule: assessment.rule,
    reasons: assessment.reasons,
    basis_clauses: moduleBasis,
    error_codes: assessment.error_codes,
    failed_identities: assessment.failed_identities,
    missing_items: assessment.missing_items.map((m) => m.label),
    unrecognized_columns: assessment.unrecognized_columns,
    total_diff_cents: assessment.total_identity ? assessment.total_identity.diff_cents : null,
    personal_diff_cents: assessment.personal_identity ? assessment.personal_identity.diff_cents : null,
    gold_expected_verdict: row.expected_verdict ?? null,
    gold_expected_basis: goldBasis,
    gold_noted_identity: notedIdentity(row.note),
    gold_category: row.category,
    /** 模块依据是否**覆盖**人工标注援引的每一条依据（漏一条 = 举证不全）。 */
    basis_covers_gold: goldBasis.every((clause) => moduleBasis.includes(clause)),
    /** 模块依据与人工标注是否**逐条相等**（口径完全一致）。 */
    basis_strict_equal:
      goldBasis.length === moduleBasis.length &&
      [...goldBasis].sort().join('|') === [...moduleBasis].sort().join('|'),
  };
});

const byCaseId = new Map(rows.map((row) => [row.case_id, row]));
const judgement = results.filter((r) => byCaseId.get(r.case_id)?.conflict_flag !== true);
const conflict = results.filter((r) => byCaseId.get(r.case_id)?.conflict_flag === true);

function summarise(list) {
  const counts = { balanced: 0, unbalanced: 0, undetermined: 0 };
  for (const r of list) {
    if (r.status === 'balanced') counts.balanced += 1;
    else if (r.status === 'unbalanced') counts.unbalanced += 1;
    else counts.undetermined += 1;
  }
  return counts;
}

const counts = summarise(judgement);
const unbalancedCases = judgement.filter((r) => r.status === 'unbalanced');
const undeterminedCases = judgement.filter((r) => r.status === 'undetermined');
const balancedCases = judgement.filter((r) => r.status === 'balanced');

/**
 * 误报：人工标注为「一致」，本模块却判不平/不可判定。
 *
 * 这类分歧是 R5 自己的错——「一致」意味着整条记录没问题，勾稽必然平。
 */
const falseAlarms = judgement
  .filter((r) => r.gold_expected_verdict === '一致')
  .filter((r) => r.status !== 'balanced')
  .map((r) => ({
    case_id: r.case_id,
    category: r.category,
    module_verdict: r.verdict,
    gold_expected_verdict: r.gold_expected_verdict,
    reasons: r.reasons,
  }));

/**
 * 漏报：人工标注的 `reconcile_unbalanced` 样例，本模块却判平。
 */
const missed = judgement
  .filter((r) => r.category === 'reconcile_unbalanced')
  .filter((r) => r.status !== 'unbalanced')
  .map((r) => ({
    case_id: r.case_id,
    category: r.category,
    module_verdict: r.verdict,
    gold_expected_verdict: r.gold_expected_verdict,
    reasons: r.reasons,
  }));

/**
 * 越界：人工标注为「有差异」但本模块判平——差异出在别的规则上，不是勾稽。
 * 逐条列出类别，说明差在哪。
 */
const outOfScope = judgement
  .filter((r) => r.gold_expected_verdict === '有差异')
  .filter((r) => r.status === 'balanced')
  .map((r) => ({
    case_id: r.case_id,
    category: r.category,
    module_verdict: r.verdict,
    gold_expected_verdict: r.gold_expected_verdict,
    note: '差异出在本模块之外（第二十八条应收口径 / 目录符合性 / 第十九条），勾稽本身是平的',
  }));

/** 人工标注援引的依据与模块依据口径不一致的样例（逐条列出，便于科室复核）。 */
const basisMismatches = judgement
  .filter((r) => r.status === 'unbalanced')
  .filter((r) => !r.basis_strict_equal)
  .map((r) => ({
    case_id: r.case_id,
    gold_expected_basis: r.gold_expected_basis,
    module_basis_clauses: r.basis_clauses,
    basis_covers_gold: r.basis_covers_gold,
    note: '夹具内同一规则的依据援引宽度不一致（部分样例只援引「医保办发〔2021〕34号」，部分另加「医保结算清单字段规范 §1」）；模块按覆盖口径判定，不漏举证',
  }));

/** 模块指名的式号与人工标注 note 写明的式号不一致的样例。 */
const identityMismatches = judgement
  .filter((r) => r.status === 'unbalanced')
  .filter((r) => r.gold_noted_identity !== null && r.failed_identities[0] !== r.gold_noted_identity)
  .map((r) => ({
    case_id: r.case_id,
    module_failed_identities: r.failed_identities,
    gold_noted_identity: r.gold_noted_identity,
  }));

const report = {
  module: 'reconcile',
  rule: 'R5',
  rule_name: '减免后个人负担勾稽恒等式（式一 总额式 + 式二 负担分解）',
  rule_basis: [...RECONCILE_BASIS_CLAUSES],
  basis_excerpt: RECONCILE_BASIS_EXCERPT,
  basis_source_note: RECONCILE_BASIS_SOURCE_NOTE,
  source: opts.cases,
  totals: {
    cases: rows.length,
    judgement_set: judgement.length,
    conflict_pending_review: conflict.length,
  },
  scope_note:
    '本模块的结论是「勾稽自洽性」这一层的子结论，不是整条记录的四态结论（整条汇流由判定内核⑧承担）。这里的「通过」只说明两式都平。',
  counts,
  counts_all_cases: summarise(results),
  error_code_distribution: judgement.reduce((acc, r) => {
    for (const code of r.error_codes) acc[code] = (acc[code] ?? 0) + 1;
    return acc;
  }, {}),
  identity_distribution: judgement.reduce((acc, r) => {
    for (const id of r.failed_identities) acc[id] = (acc[id] ?? 0) + 1;
    return acc;
  }, {}),
  cases: results,
  balanced_cases: balancedCases,
  unbalanced_cases: unbalancedCases,
  undetermined_cases: undeterminedCases,
  conflict_cases: conflict,
  false_alarms: falseAlarms,
  missed: missed,
  out_of_scope: outOfScope,
  basis_mismatches: basisMismatches,
  identity_mismatches: identityMismatches,
  checks: {
    /** 三个数相加等于通过判定集。 */
    counts_sum_to_judgement_set:
      counts.balanced + counts.unbalanced + counts.undetermined === judgement.length,
    /** 三个数相加等于全部样例数。 */
    counts_sum_to_all_cases:
      summarise(results).balanced + summarise(results).unbalanced + summarise(results).undetermined === rows.length,
    /** 每条不可判定都要指名原因。 */
    every_undetermined_names_reason: undeterminedCases.every((r) => r.reasons.length > 0),
    /** 每条不平都要指名差在哪一式。 */
    every_unbalanced_names_identity: unbalancedCases.every((r) => r.failed_identities.length > 0),
    /** 每条不平都要带依据条款号。 */
    every_unbalanced_names_basis: unbalancedCases.every((r) => r.basis_clauses.length > 0),
    /** 人工标注的 4 条勾稽不平负样本全部被本模块抓到。 */
    gold_reconcile_cases_all_caught: missed.length === 0,
    /** 人工标注为「一致」的样例，本模块不得判不平（误报为 0）。 */
    no_false_alarm_on_gold_consistent: falseAlarms.length === 0,
    /** 模块指名的式号与人工标注 note 逐条一致。 */
    identity_matches_gold_note: identityMismatches.length === 0,
    /** 不平类结论的依据覆盖人工标注援引的每一条。 */
    basis_covers_gold: unbalancedCases.every((r) => r.basis_covers_gold),
    /** 冲突样例逐条 conflict_flag=true 且不计入通过判定集。 */
    conflict_excluded: conflict.every(
      (r) => byCaseId.get(r.case_id)?.conflict_flag === true && !judgement.some((j) => j.case_id === r.case_id),
    ),
  },
};

mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

const failedChecks = Object.entries(report.checks).filter(([, ok]) => ok !== true).map(([k]) => k);

console.log(
  [
    `勾稽模块（R5 减免后个人负担勾稽）金标准报告已生成：${opts.reportOut}`,
    `样例 ${report.totals.cases} 条；通过判定集 ${report.totals.judgement_set} 条（复核中 ${report.totals.conflict_pending_review} 条不计入）`,
    `通过 ${counts.balanced} / 不平 ${counts.unbalanced} / 不可判定 ${counts.undetermined}（三数相加 = ${counts.balanced + counts.unbalanced + counts.undetermined}）`,
    `不平式号分布：${Object.entries(report.identity_distribution).map(([k, v]) => `${k} ${v}`).join('，') || '（无）'}`,
    `误报 ${falseAlarms.length} 条；漏报 ${missed.length} 条；越界（差异出在本模块之外）${outOfScope.length} 条`,
    failedChecks.length > 0 ? `自检未过：${failedChecks.join('、')}` : '自检全过',
  ].join('\n'),
);

if (failedChecks.length > 0) process.exit(2);

export { report };
