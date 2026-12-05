#!/usr/bin/env node
/**
 * 判定内核⑦（必填非空 / 「缺失 ≠ 零」/ R7）在人工标注金标准上的模块级报告。
 *
 * 这个脚本回答一个问题：**「必填项齐不齐」这一层，在人手工标的样例上表现如何**。
 * 它只出本模块自己的数：
 *
 *   齐全条数     —— 入站交付文件口径与出站结算清单必填口径都没有空项；
 *   缺失条数     —— 有必填项没填 / 取值非法，逐条指名缺哪个字段。
 *
 * 四条纪律：
 *   1. 只读 tests/gold/cases.jsonl（人工标注夹具），**不读** tests/stress/
 *      （生成器产物）——压力集不参与本报告，也不用于声称准确率。
 *   2. `conflict_flag=true` 的样例**不计入通过判定集**（复核前不算数），
 *      但仍单独列出，科室复核时用得上。
 *   3. 报告不写时间戳：同一份夹具跑两次必须逐字节一致，便于 diff。
 *   4. 顺带把 R7 接进 R5 勾稽入口的效果验一遍：结算清单侧有缺失时，
 *      勾稽**不得**输出「勾稽通过」。
 *
 * **本模块的结论是「必填口径齐不齐」这一层的子结论，不是整条记录的四态结论。**
 * 一条记录的最终结论由判定内核⑧（Task 8）汇流；本报告里的「齐全」只说明
 * 必填项没有空项，不代表这条减免最终就是「一致」。
 *
 * 用法：
 *   node scripts/gold-module-required.mjs [--cases <路径>] [--report-out <路径>]
 *
 * 退出码：0 正常；1 参数或输入错误；2 有自检未过（误报 / 漏报 / 三数不相加）。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  REQUIRED_BASIS_CLAUSES,
  REQUIRED_BASIS_EXCERPT,
  REQUIRED_BASIS_SOURCE_NOTE,
  assessRequired,
} from '../src/rules/required.ts';
import { assessReconcile } from '../src/rules/reconcile.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function parseArgs(argv) {
  const opts = {
    cases: 'tests/gold/cases.jsonl',
    reportOut: 'reports/gold-module-required.json',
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
  const input = {
    record: row.input.record ?? null,
    charge_classes: row.input.charge_classes ?? null,
    charge_total: row.input.charge_total ?? null,
    payment_breakdown: row.input.payment_breakdown ?? null,
  };
  const assessment = assessRequired(input);
  const goldBasis = Array.isArray(row.expected_basis) ? row.expected_basis : [];
  const moduleBasis = assessment.basis_clauses;

  // R7 接进 R5 勾稽入口的效果：结算清单侧有缺失时，勾稽不得输出「勾稽通过」。
  const reconcile = assessReconcile({
    payment_breakdown: row.input.payment_breakdown ?? null,
    charge_total: row.input.charge_total ?? null,
    charge_classes: row.input.charge_classes ?? null,
  });
  const settlementSideMissing = assessment.missing.filter(
    (m) => m.block !== 'record',
  );

  return {
    case_id: row.case_id,
    category: row.category,
    status: assessment.status,
    verdict: assessment.verdict,
    rule: assessment.rule,
    reasons: assessment.reasons,
    basis_clauses: moduleBasis,
    error_codes: assessment.error_codes,
    missing_fields: assessment.missing.map((m) => ({
      key: m.key,
      label: m.label,
      kind: m.kind,
      state: m.state,
      block: m.block,
    })),
    missing_blocks: [...new Set(assessment.missing.map((m) => m.block))],
    gold_expected_verdict: row.expected_verdict ?? null,
    gold_expected_basis: goldBasis,
    /** 人工标注是否点名了「必填缺失」这一类问题。 */
    gold_note_names_missing: /缺失|未填报|空/.test(row.note ?? ''),
    /** 模块依据是否**覆盖**人工标注援引的每一条依据（漏一条 = 举证不全）。 */
    basis_covers_gold: goldBasis.every((clause) => moduleBasis.includes(clause)),
    /** 勾稽侧：结算清单侧有缺失时，勾稽必须判不可判定。 */
    reconcile_status: reconcile.status,
    reconcile_gate_held:
      settlementSideMissing.length === 0 || reconcile.status === 'undetermined',
  };
});

const byCaseId = new Map(rows.map((row) => [row.case_id, row]));
const judgement = results.filter((r) => byCaseId.get(r.case_id)?.conflict_flag !== true);
const conflict = results.filter((r) => byCaseId.get(r.case_id)?.conflict_flag === true);

function summarise(list) {
  const counts = { complete: 0, missing: 0 };
  for (const r of list) {
    if (r.status === 'complete') counts.complete += 1;
    else counts.missing += 1;
  }
  return counts;
}

const counts = summarise(judgement);
const completeCases = judgement.filter((r) => r.status === 'complete');
const missingCases = judgement.filter((r) => r.status === 'missing');

/**
 * 误报：人工标注为「一致」，本模块却判必填不齐。
 *
 * 「一致」意味着整条记录没问题，必填口径必然齐全。这类分歧是 R7 自己的错。
 */
const falseAlarms = judgement
  .filter((r) => r.gold_expected_verdict === '一致')
  .filter((r) => r.status !== 'complete')
  .map((r) => ({
    case_id: r.case_id,
    category: r.category,
    module_verdict: r.verdict,
    gold_expected_verdict: r.gold_expected_verdict,
    reasons: r.reasons,
  }));

/**
 * 漏报：人工标注点名了「必填缺失」的样例，本模块却判齐全。
 *
 * 这类漏报最危险：缺报按 0 补齐后，模块会报「齐全」——报缺被当成合规。
 */
const missed = judgement
  .filter((r) => r.category === 'required_missing')
  .filter((r) => r.status !== 'missing')
  .map((r) => ({
    case_id: r.case_id,
    category: r.category,
    module_verdict: r.verdict,
    gold_expected_verdict: r.gold_expected_verdict,
    note: '人工标注点名了必填缺失，本模块必须判不可判定',
  }));

/**
 * 越界：本模块判缺失，但缺失的根因在别的规则上（实体键缺失 → R8 孤儿记录）。
 *
 * 这不算错——同一个空格里既缺必填项、也缺实体键，两条规则都会看到它。
 * 单独列出来，免得科室复核时以为 R7 抢了 R8 的活。
 */
const alsoCaughtElsewhere = judgement
  .filter((r) => r.status === 'missing')
  .filter((r) => r.category !== 'required_missing')
  .map((r) => ({
    case_id: r.case_id,
    category: r.category,
    missing_fields: r.missing_fields.map((m) => m.label),
    note: '缺失的根因在别的规则上（实体键缺失 → R8 孤儿记录），R7 同时命中必填口径',
  }));

/** 结算清单侧缺失时，勾稽必须判不可判定（不得输出「勾稽通过」）。 */
const reconcileGateViolations = judgement
  .filter((r) => !r.reconcile_gate_held)
  .map((r) => ({
    case_id: r.case_id,
    category: r.category,
    reconcile_status: r.reconcile_status,
    missing_fields: r.missing_fields.map((m) => m.label),
    note: '结算清单侧有缺失，勾稽却判了「平」——必填闸门没接住',
  }));

const report = {
  module: 'required-fields',
  rule: 'R7',
  rule_name: '必填非空与「缺失 ≠ 零」',
  rule_basis: [...REQUIRED_BASIS_CLAUSES],
  basis_excerpt: REQUIRED_BASIS_EXCERPT,
  basis_source_note: REQUIRED_BASIS_SOURCE_NOTE,
  source: opts.cases,
  totals: {
    cases: rows.length,
    judgement_set: judgement.length,
    conflict_pending_review: conflict.length,
  },
  scope_note:
    '本模块的结论是「必填口径齐不齐」这一层的子结论，不是整条记录的四态结论（整条汇流由判定内核⑧承担）。这里的「齐全」只说明必填项没有空项。',
  counts,
  counts_all_cases: summarise(results),
  error_code_distribution: judgement.reduce((acc, r) => {
    for (const code of r.error_codes) acc[code] = (acc[code] ?? 0) + 1;
    return acc;
  }, {}),
  missing_field_distribution: judgement.reduce((acc, r) => {
    for (const field of r.missing_fields) acc[field.label] = (acc[field.label] ?? 0) + 1;
    return acc;
  }, {}),
  cases: results,
  complete_cases: completeCases,
  missing_cases: missingCases,
  conflict_cases: conflict,
  false_alarms: falseAlarms,
  missed,
  also_caught_elsewhere: alsoCaughtElsewhere,
  reconcile_gate_violations: reconcileGateViolations,
  checks: {
    /** 两个数相加等于通过判定集。 */
    counts_sum_to_judgement_set: counts.complete + counts.missing === judgement.length,
    /** 两个数相加等于全部样例数。 */
    counts_sum_to_all_cases:
      summarise(results).complete + summarise(results).missing === rows.length,
    /** 每条缺失都要有中文诊断。 */
    every_missing_names_reason: missingCases.every((r) => r.reasons.length > 0),
    /** 每条缺失都要指名缺哪个字段。 */
    every_missing_names_missing_field: missingCases.every((r) => r.missing_fields.length > 0),
    /** 人工标注点名「必填缺失」的样例，本模块全部抓到（不得按 0 补齐后判齐）。 */
    gold_required_missing_cases_all_caught: missed.length === 0,
    /** 人工标注为「一致」的样例，本模块不得判缺失（误报为 0）。 */
    no_false_alarm_on_gold_consistent: falseAlarms.length === 0,
    /** 必填缺失类结论的依据覆盖人工标注援引的每一条。 */
    basis_covers_gold: judgement
      .filter((r) => r.category === 'required_missing')
      .every((r) => r.basis_covers_gold),
    /** 结算清单侧有缺失时，勾稽必须判不可判定（不得输出「勾稽通过」）。 */
    reconcile_gate_never_reports_balanced: reconcileGateViolations.length === 0,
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
    `必填非空模块（R7）金标准报告已生成：${opts.reportOut}`,
    `样例 ${report.totals.cases} 条；通过判定集 ${report.totals.judgement_set} 条（复核中 ${report.totals.conflict_pending_review} 条不计入）`,
    `齐全 ${counts.complete} / 缺失 ${counts.missing}（两数相加 = ${counts.complete + counts.missing}）`,
    `错误码分布：${Object.entries(report.error_code_distribution).map(([k, v]) => `${k} ${v}`).join('，') || '（无）'}`,
    `缺失字段分布：${Object.entries(report.missing_field_distribution).map(([k, v]) => `${k} ${v}`).join('，') || '（无）'}`,
    `误报 ${falseAlarms.length} 条；漏报 ${missed.length} 条；与其它规则重叠 ${alsoCaughtElsewhere.length} 条；勾稽闸门漏接 ${reconcileGateViolations.length} 条`,
    failedChecks.length > 0 ? `自检未过：${failedChecks.join('、')}` : '自检全过',
  ].join('\n'),
);

if (failedChecks.length > 0) process.exit(2);

export { report };
