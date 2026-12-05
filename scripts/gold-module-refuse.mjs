#!/usr/bin/env node
/**
 * 判定内核④（第十九条六种重新检查情形拒判 / R3）在人工标注金标准上的模块级报告。
 *
 * 这个脚本回答一个问题：**「这一条能不能不判互认减免、改按实际发生费用收」这一层，
 * 在人手工标的样例上表现如何**。它只出本模块自己的数：
 *
 *   命中条数     —— 情形码合法 + 证据齐全 + 应收（实际发生费用）与实收自洽；
 *   差异条数     —— 命中情形成立，但本院申报了互认减免，或实收 ≠ 实际发生费用；
 *   不可判定条数 —— 情形码非法 / 证据未留痕 / 证据不齐 / 证据与情形不符 /
 *                   实际发生费用取不到；
 *   前置未过条数 —— 本条没带情形码（不属本模块），由别的模块判。
 *
 * 三条纪律：
 *   1. 只读 tests/gold/cases.jsonl（人工标注夹具），**不读** tests/stress/
 *      （生成器产物）——压力集不参与本报告，也不用于声称准确率。
 *   2. `conflict_flag=true` 的样例**不计入通过判定集**（复核前不算数），
 *      但仍单独列出，科室复核时用得上。
 *   3. 报告不写时间戳：同一份夹具跑两次必须逐字节一致，便于 diff。
 *
 * 用法：
 *   node scripts/gold-module-refuse.mjs [--cases <路径>] [--catalog-dir <目录>] [--report-out <路径>]
 *
 * 退出码：0 正常；1 参数或输入错误。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assessRefuse, REFUSE_BASIS, REFUSE_BASIS_CHARGE, REFUSE_CASES } from '../src/rules/refuse.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function parseArgs(argv) {
  const opts = {
    cases: 'tests/gold/cases.jsonl',
    catalogDir: 'tests/gold/catalog',
    reportOut: 'reports/gold-module-refuse.json',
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

/**
 * 归属判定用的探针：这一条该不该由本模块判。
 *
 * 本模块的判定范围最窄：**只有带了第十九条情形码的条目才归本模块**。
 * 情形码是「可以重新检查」的入口，没带情形码就与第十九条无关，交给上层
 * （实体绑定 / 目录符合性 / 必填 / 勾稽 / 应收口径）判。
 *
 * 注意：**情形码非法也算归本模块**——码不合法要由本模块拒绝并报固定错误码，
 * 交给别的模块等于把一条没依据的收费放过去。
 */
function ownership(record, input) {
  const code = (input.refuse?.reason_code ?? '').trim();
  if (code !== '') {
    return { owner: 'R3 第十九条模块', reason: '第十九条情形码存在（含需拒绝的非法码）' };
  }

  for (const field of ['institution_code', 'project_code', 'catalog_version']) {
    const value = record[field];
    if (typeof value !== 'string' || value.trim() === '') {
      return { owner: 'R8 实体绑定模块', reason: `实体键缺失：${field}` };
    }
  }

  const snapshot = loadCatalog(record.catalog_version);
  if (!snapshot || snapshot.version !== record.catalog_version) {
    return { owner: 'R4 目录模块', reason: '目录版本不在本地快照内' };
  }
  const item = snapshot.items.find((i) => i.project_code === record.project_code);
  if (!item) return { owner: 'R4 目录模块', reason: '项目不在互认目录内' };
  if (!item.hr_flag) return { owner: 'R4 目录模块', reason: '未标注互认标志（HR）' };
  if (item.scope.length > 0 && !item.scope.includes(record.institution_code)) {
    return { owner: 'R4 目录模块', reason: '互认范围未覆盖本机构' };
  }
  if (!(item.mapped_insurance_code ?? '').trim()) {
    return { owner: 'R8 实体绑定模块', reason: '「目录码 → 医保编码」映射未维护' };
  }

  for (const field of ['original_amount', 'waiver_amount', 'payable_amount']) {
    if (record[field] === null || record[field] === undefined) {
      return { owner: 'R7 必填模块', reason: `必填金额缺失：${field}` };
    }
  }

  const pb = input.payment_breakdown;
  if (pb) {
    const sum =
      (pb['医保统筹基金支付'] ?? 0) +
      (pb['补充医疗保险支付'] ?? 0) +
      (pb['医疗救助支付'] ?? 0) +
      (pb['个人负担'] ?? 0);
    const inner = (pb['个人负担'] ?? 0) - ((pb['其他支付'] ?? 0) + (pb['个人支付'] ?? 0));
    const total = (pb['金额合计'] ?? 0) - sum;
    if (Math.abs(inner) > 1 || Math.abs(total) > 1) {
      return { owner: 'R5 勾稽模块', reason: '结算分项两式不平' };
    }
  }

  return { owner: 'R1/R2 应收口径模块', reason: null };
}

const results = rows.map((row) => {
  const record = row.input.record ?? {};
  const owner = ownership(record, row.input);
  if (owner.owner !== 'R3 第十九条模块') {
    return {
      case_id: row.case_id,
      category: row.category,
      status: 'skipped',
      verdict: null,
      reason_code: null,
      reason_item_no: null,
      reason_label: null,
      evidence: [],
      missing_evidence: [],
      mismatched_case_code: null,
      error_code: null,
      reasons: [owner.reason],
      basis_clauses: [],
      expected_payable_cents: null,
      actual_payable_cents: null,
      diff_cents: null,
      declared_waiver_cents: null,
      actual_fee_source: null,
      skipped_owner: owner.owner,
      gold_expected_verdict: row.expected_verdict ?? null,
      gold_expected_basis: row.expected_basis ?? null,
      basis_agrees_with_gold: null,
    };
  }

  const assessment = assessRefuse({
    record,
    refuse: row.input.refuse ?? null,
    charges: row.input.his_charges ?? null,
    charge_classes: row.input.charge_classes ?? null,
  });

  return {
    case_id: row.case_id,
    category: row.category,
    status: assessment.status,
    verdict: assessment.verdict,
    reason_code: assessment.reason_code,
    reason_item_no: assessment.reason_item_no,
    reason_label: assessment.reason_label,
    evidence: assessment.evidence,
    missing_evidence: assessment.missing_evidence,
    mismatched_case_code: assessment.mismatched_case_code,
    error_code: assessment.error_code,
    reasons: assessment.reasons,
    basis_clauses: assessment.basis_clauses,
    expected_payable_cents: assessment.expected_payable_cents,
    actual_payable_cents: assessment.actual_payable_cents,
    diff_cents: assessment.diff_cents,
    declared_waiver_cents: assessment.declared_waiver_cents,
    actual_fee_source: assessment.actual_fee_source,
    skipped_owner: null,
    gold_expected_verdict: row.expected_verdict ?? null,
    gold_expected_basis: row.expected_basis ?? null,
    basis_agrees_with_gold: Array.isArray(row.expected_basis)
      ? [...row.expected_basis].sort().join('|') === [...assessment.basis_clauses].sort().join('|')
      : null,
  };
});

const byCaseId = new Map(rows.map((row) => [row.case_id, row]));
const judgement = results.filter((r) => byCaseId.get(r.case_id)?.conflict_flag !== true);
const conflict = results.filter((r) => byCaseId.get(r.case_id)?.conflict_flag === true);
const owned = judgement.filter((r) => r.skipped_owner === null);

function summarise(list) {
  const counts = { hit: 0, difference: 0, undetermined: 0, skipped: 0 };
  for (const r of list) {
    if (r.status === 'hit') counts.hit += 1;
    else if (r.status === 'difference') counts.difference += 1;
    else if (r.status === 'undetermined') counts.undetermined += 1;
    else counts.skipped += 1;
  }
  return counts;
}

const counts = summarise(judgement);
const ownedCounts = summarise(owned);
const differenceCases = judgement.filter((r) => r.status === 'difference');
const undeterminedCases = judgement.filter((r) => r.status === 'undetermined');
const hitCases = judgement.filter((r) => r.status === 'hit');
const skippedCases = judgement.filter((r) => r.status === 'skipped');

/** 人工标注 → 本模块结论的映射（供对拍）。 */
const GOLD_TO_MODULE_VERDICT = {
  一致: 'consistent',
  有差异: 'difference',
  不可判定: 'undetermined',
  命中第十九条: 'refuse',
};

/**
 * 与人工标注不一致的样例，逐条列出。
 *
 * 这是**依据复核清单**，不是 bug 清单：差异逐条交出去给科室复核，
 * 本模块不为了对上标注去改判定逻辑。
 */
const labelDisagreements = owned
  .filter((r) => r.verdict !== null && r.gold_expected_verdict !== null)
  .filter((r) => r.verdict !== GOLD_TO_MODULE_VERDICT[r.gold_expected_verdict])
  .map((r) => ({
    case_id: r.case_id,
    category: r.category,
    module_verdict: r.verdict,
    module_status: r.status,
    module_error_code: r.error_code,
    gold_expected_verdict: r.gold_expected_verdict,
    reasons: r.reasons,
  }));

/** 四态分布（本模块负责的条目）。 */
const verdictTally = { 一致: 0, 有差异: 0, 不可判定: 0, 命中第十九条: 0 };
for (const r of owned) {
  if (r.verdict === 'refuse') verdictTally.命中第十九条 += 1;
  else if (r.verdict === 'difference') verdictTally.有差异 += 1;
  else verdictTally.不可判定 += 1;
}

const report = {
  module: 'refuse',
  rule: 'R3',
  rule_name: '第十九条六种重新检查情形拒判（命中则应收 = 实际发生的医疗服务费用，不判减免）',
  rule_basis: [REFUSE_BASIS, REFUSE_BASIS_CHARGE],
  source: opts.cases,
  catalog_dir: opts.catalogDir,
  cases_enumeration: REFUSE_CASES.map((c) => ({
    code: c.code,
    item_no: c.item_no,
    label: c.label,
    evidence_required: c.evidence_required,
  })),
  totals: {
    cases: rows.length,
    judgement_set: judgement.length,
    conflict_pending_review: conflict.length,
    owned_by_this_module: owned.length,
  },
  ownership_note:
    '「前置未过」= 本条没带第十九条情形码，不属本模块（由实体绑定 / 目录符合性 / 必填 / 勾稽 / 应收口径模块判）。情形码**非法**的条目仍归本模块——码不合法要由本模块拒绝并报固定错误码。',
  counts,
  counts_all_cases: summarise(results),
  owned_counts: ownedCounts,
  verdict_tally: verdictTally,
  status_distribution: judgement.reduce((acc, r) => {
    acc[r.status] = (acc[r.status] ?? 0) + 1;
    return acc;
  }, {}),
  error_code_distribution: judgement.reduce((acc, r) => {
    const key = r.error_code ?? '(无)';
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {}),
  /** 全部样例逐条结果（含被判与前置未过的），便于逐条回指。 */
  cases: results,
  hit_cases: hitCases,
  difference_cases: differenceCases,
  undetermined_cases: undeterminedCases,
  skipped_cases: skippedCases,
  conflict_cases: conflict,
  label_disagreements: labelDisagreements,
  checks: {
    /** 四个数相加等于通过判定集。 */
    counts_sum_to_judgement_set: counts.hit + counts.difference + counts.undetermined + counts.skipped === judgement.length,
    /** 本模块范围内的三个数相加等于本模块负责的样例数。 */
    owned_counts_sum_to_owned_total: ownedCounts.hit + ownedCounts.difference + ownedCounts.undetermined === owned.length,
    /** 每条不可判定都要指名原因（医保办要知道去补哪一项材料）。 */
    every_undetermined_names_reason: undeterminedCases.every((r) => r.reasons.length > 0),
    /** 每条不可判定都要有固定错误码。 */
    every_undetermined_has_error_code: undeterminedCases.every((r) => typeof r.error_code === 'string' && r.error_code !== ''),
    /** 每条差异都要带依据条款号。 */
    every_difference_names_basis: differenceCases.every((r) => r.basis_clauses.length > 0),
    /** 命中与差异类结论的依据条款号与人工标注逐条相等。 */
    basis_agrees_with_gold: [...hitCases, ...differenceCases].every((r) => r.basis_agrees_with_gold === true),
    /** 命中必须证据齐全：一条命中样例都不能缺证据项。 */
    every_hit_has_full_evidence: hitCases.every((r) => r.missing_evidence.length === 0),
    /** 命中必须算出应收（实际发生费用）：算不出就不能判命中。 */
    every_hit_has_expected_payable: hitCases.every((r) => typeof r.expected_payable_cents === 'number'),
    /** 非法情形码一律不得命中。 */
    no_illegal_code_hit: owned
      .filter((r) => r.error_code === 'refuse_reason_code_invalid')
      .every((r) => r.status !== 'hit'),
    /** 情形码非法时必须报固定错误码。 */
    illegal_code_rejected: owned
      .filter((r) => r.error_code === 'refuse_reason_code_invalid')
      .every((r) => r.status === 'undetermined'),
    /** 与人工标注的一致数与不一致条数。 */
    label_agreement: owned.filter((r) => r.verdict !== null).length - labelDisagreements.length,
    label_disagreement_count: labelDisagreements.length,
  },
};

mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

console.log(
  [
    `第十九条六情形模块（R3）金标准报告已生成：${opts.reportOut}`,
    `样例 ${report.totals.cases} 条；通过判定集 ${report.totals.judgement_set} 条（复核中 ${report.totals.conflict_pending_review} 条不计入）`,
    `本模块负责 ${report.totals.owned_by_this_module} 条 → 命中 ${ownedCounts.hit} / 差异 ${ownedCounts.difference} / 不可判定 ${ownedCounts.undetermined}（相加 = ${owned.length}）`,
    `前置未过 ${counts.skipped} 条（四数合计 = ${counts.hit + counts.difference + counts.undetermined + counts.skipped} = 通过判定集）`,
    `与人工标注不一致 ${labelDisagreements.length} 条：${labelDisagreements.map((d) => d.case_id).join('、') || '（无）'}`,
  ].join('\n'),
);

export { report };
