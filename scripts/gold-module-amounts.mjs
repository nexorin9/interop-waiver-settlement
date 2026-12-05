#!/usr/bin/env node
/**
 * 判定内核⑥（14 类费用合计校验 / R6）在人工标注金标准上的模块级报告。
 *
 * 这个脚本回答一个问题：**「14 类费用求和与分类金额合计对不对得上」这一层，
 * 在人手工标的样例上表现如何**。它只出本模块自己的数：
 *
 *   相等条数     —— 14 类求和 = 分类金额合计（容差 0.01 元内）；
 *   不等条数     —— 超容差，逐条给出差额；
 *   不可判定条数 —— 整块未取到 / 某一类未报 / 合计未取到 / 出现 14 类之外的类目
 *                   （缺失 ≠ 零，绝不按 0 补齐）。
 *
 * 三条纪律：
 *   1. 只读 tests/gold/cases.jsonl（人工标注夹具），**不读** tests/stress/
 *      （生成器产物）——压力集不参与本报告，也不用于声称准确率。
 *   2. `conflict_flag=true` 的样例**不计入通过判定集**（复核前不算数），
 *      但仍单独列出，科室复核时用得上。
 *   3. 报告不写时间戳：同一份夹具跑两次必须逐字节一致，便于 diff。
 *
 * **本模块的结论是「14 类合计自洽性」这一层的子结论，不是整条记录的四态结论。**
 * 一条记录的最终结论由判定内核⑧（Task 8）汇流；本报告里的「相等」只说明
 * 14 类求和与合计对得上，不代表这条减免最终就是「一致」（它可能栽在目录符合性、
 * 应收口径或勾稽恒等式上）。
 *
 * 用法：
 *   node scripts/gold-module-amounts.mjs [--cases <路径>] [--report-out <路径>]
 *
 * 退出码：0 正常；1 参数或输入错误；2 有自检未过（误报 / 漏报 / 三数不相加）。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AMOUNTS_BASIS_CLAUSES,
  AMOUNTS_BASIS_EXCERPT,
  assessChargeAmounts,
} from '../src/rules/reconcile.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function parseArgs(argv) {
  const opts = {
    cases: 'tests/gold/cases.jsonl',
    reportOut: 'reports/gold-module-amounts.json',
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

const results = rows.map((row) => {
  const assessment = assessChargeAmounts({
    charge_classes: row.input.charge_classes,
    charge_total: row.input.charge_total,
  });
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
    missing_classes: assessment.missing_classes.map((m) => m.key),
    unrecognized_classes: assessment.unrecognized_classes,
    sum_cents: assessment.sum_cents,
    total_cents: assessment.total_cents,
    diff_cents: assessment.diff_cents,
    gold_expected_verdict: row.expected_verdict ?? null,
    gold_expected_basis: goldBasis,
    /** 人工标注的 note 是否点名了「14 类缺类目」这一类问题。 */
    gold_notes_missing_class: /14 类费用中|类目缺失/.test(row.note ?? ''),
    /** 模块依据是否**覆盖**人工标注援引的每一条依据（漏一条 = 举证不全）。 */
    basis_covers_gold: goldBasis.every((clause) => moduleBasis.includes(clause)),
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
const balancedCases = judgement.filter((r) => r.status === 'balanced');
const unbalancedCases = judgement.filter((r) => r.status === 'unbalanced');
const undeterminedCases = judgement.filter((r) => r.status === 'undetermined');

/**
 * 误报：人工标注为「一致」，本模块却判不等 / 不可判定。
 *
 * 这类分歧是 R6 自己的错——「一致」意味着整条记录没问题，14 类求和必然与合计相等。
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
 * 漏报：人工标注点名了「14 类缺类目」的样例，本模块却判成了「相等」。
 *
 * 这类漏报最危险：缺类目按 0 补齐后求和恰好等于合计，模块会报「通过」——
 * 报缺被当成合规。
 */
const missed = judgement
  .filter((r) => r.gold_notes_missing_class)
  .filter((r) => r.status !== 'undetermined')
  .map((r) => ({
    case_id: r.case_id,
    category: r.category,
    module_verdict: r.verdict,
    gold_expected_verdict: r.gold_expected_verdict,
    note: '人工标注点名了 14 类缺类目，本模块必须判不可判定',
  }));

/**
 * 越界：人工标注为「有差异」但本模块判相等——差异出在别的规则上，不是 14 类合计。
 */
const outOfScope = judgement
  .filter((r) => r.gold_expected_verdict === '有差异')
  .filter((r) => r.status === 'balanced')
  .map((r) => ({
    case_id: r.case_id,
    category: r.category,
    module_verdict: r.verdict,
    gold_expected_verdict: r.gold_expected_verdict,
    note: '差异出在本模块之外（第二十八条应收口径 / 勾稽恒等式 / 目录符合性），14 类合计本身是平的',
  }));

const report = {
  module: 'charge-amounts',
  rule: 'R6',
  rule_name: '14 类费用合计校验（14 类求和 = 分类金额合计）',
  rule_basis: [...AMOUNTS_BASIS_CLAUSES],
  basis_excerpt: AMOUNTS_BASIS_EXCERPT,
  source: opts.cases,
  totals: {
    cases: rows.length,
    judgement_set: judgement.length,
    conflict_pending_review: conflict.length,
  },
  scope_note:
    '本模块的结论是「14 类合计自洽性」这一层的子结论，不是整条记录的四态结论（整条汇流由判定内核⑧承担）。这里的「相等」只说明 14 类求和与分类金额合计对得上。',
  counts,
  counts_all_cases: summarise(results),
  error_code_distribution: judgement.reduce((acc, r) => {
    for (const code of r.error_codes) acc[code] = (acc[code] ?? 0) + 1;
    return acc;
  }, {}),
  missing_class_distribution: judgement.reduce((acc, r) => {
    for (const cls of r.missing_classes) acc[cls] = (acc[cls] ?? 0) + 1;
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
  checks: {
    /** 三个数相加等于通过判定集。 */
    counts_sum_to_judgement_set:
      counts.balanced + counts.unbalanced + counts.undetermined === judgement.length,
    /** 三个数相加等于全部样例数。 */
    counts_sum_to_all_cases:
      summarise(results).balanced + summarise(results).unbalanced + summarise(results).undetermined ===
      rows.length,
    /** 每条不可判定都要指名原因。 */
    every_undetermined_names_reason: undeterminedCases.every((r) => r.reasons.length > 0),
    /** 每条不可判定都要指名缺哪一类（或认不出的类目名）。 */
    every_undetermined_names_missing_class: undeterminedCases.every(
      (r) => r.missing_classes.length > 0 || r.unrecognized_classes.length > 0,
    ),
    /** 每条不等都要带依据条款号。 */
    every_unbalanced_names_basis: unbalancedCases.every((r) => r.basis_clauses.length > 0),
    /** 人工标注点名「14 类缺类目」的样例，本模块全部抓到（不得按 0 补齐后判平）。 */
    gold_missing_class_cases_all_caught: missed.length === 0,
    /** 人工标注为「一致」的样例，本模块不得判不等（误报为 0）。 */
    no_false_alarm_on_gold_consistent: falseAlarms.length === 0,
    /** 缺类目类结论的依据覆盖人工标注援引的每一条。 */
    basis_covers_gold: undeterminedCases.every((r) => r.basis_covers_gold),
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
    `14 类费用合计模块（R6）金标准报告已生成：${opts.reportOut}`,
    `样例 ${report.totals.cases} 条；通过判定集 ${report.totals.judgement_set} 条（复核中 ${report.totals.conflict_pending_review} 条不计入）`,
    `相等 ${counts.balanced} / 不等 ${counts.unbalanced} / 不可判定 ${counts.undetermined}（三数相加 = ${counts.balanced + counts.unbalanced + counts.undetermined}）`,
    `错误码分布：${Object.entries(report.error_code_distribution).map(([k, v]) => `${k} ${v}`).join('，') || '（无）'}`,
    `缺类目分布：${Object.entries(report.missing_class_distribution).map(([k, v]) => `${k} ${v}`).join('，') || '（无）'}`,
    `误报 ${falseAlarms.length} 条；漏报 ${missed.length} 条；越界（差异出在本模块之外）${outOfScope.length} 条`,
    failedChecks.length > 0 ? `自检未过：${failedChecks.join('、')}` : '自检全过',
  ].join('\n'),
);

if (failedChecks.length > 0) process.exit(2);

export { report };
