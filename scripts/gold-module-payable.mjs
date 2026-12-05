#!/usr/bin/env node
/**
 * 判定内核③（第二十八条应收口径复算 / R1、R2，含子口径 R2b）在人工标注金标准上的模块级报告。
 *
 * 这个脚本回答一个问题：**「本院到底应该收多少、实际收了多少」这一层，在人手工标的
 * 样例上表现如何**。它只出本模块自己的数：
 *
 *   命中条数     —— 应收口径与实收相符；
 *   差异条数     —— 口径不符（重复收检查检验费 R1 / 实收与应收对不上 R2 / 申报减免与实收不自洽 R2b）；
 *   不可判定条数 —— 口径算不出来（缺字段 / 院内侧未取到 / 会诊费未声明 / 14 类缺类目）；
 *   前置未过条数 —— 实体键缺失、目录符合性不过、第十九条情形码存在、结算分项不平，
 *                   由别的模块先挂起，本模块不参与（不是本模块判的，不算本模块的功过）。
 *
 * 三条纪律：
 *   1. 只读 tests/gold/cases.jsonl（人工标注夹具），**不读** tests/stress/
 *      （生成器产物）——压力集不参与本报告，也不用于声称准确率。
 *   2. `conflict_flag=true` 的样例**不计入通过判定集**（复核前不算数），
 *      但仍单独列出，科室复核时用得上。
 *   3. 报告不写时间戳：同一份夹具跑两次必须逐字节一致，便于 diff。
 *
 * 用法：
 *   node scripts/gold-module-payable.mjs [--cases <路径>] [--catalog-dir <目录>] [--report-out <路径>]
 *
 * 退出码：0 正常；1 参数或输入错误。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { assessPayable, PAYABLE_BASIS, PAYABLE_BASIS_REPEAT } from '../src/rules/payable.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function parseArgs(argv) {
  const opts = {
    cases: 'tests/gold/cases.jsonl',
    catalogDir: 'tests/gold/catalog',
    reportOut: 'reports/gold-module-payable.json',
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
 * 依次排除：
 *   1. 第十九条情形码存在 → 归第十九条模块（R3 模块，判定内核④）；
 *   2. 实体键三件套不齐 → 归实体绑定模块（R8 模块，判定内核①）；
 *   3. 目录符合性不过（目录外 / 无 HR / 范围不覆盖 / 版本不在手）→ 归目录模块（R4 模块，判定内核②）；
 *   4. 必填金额缺失 → 归必填模块（R7 模块，判定内核⑦）；
 *   5. 结算分项两式不平 → 归勾稽模块（R5 模块，判定内核⑤；正式实现见该任务，
 *      此处只是判定归属用的探针，不冒充 R5 的实现）。
 *
 * 14 类汇总里缺类目**不**在此处排除：聚合是本模块自己的输入形状，缺类目时
 * 本模块直接判「不可判定」并指名缺哪一类（缺失 ≠ 零），这条由本模块负责。
 */
function ownership(record, input, catalog) {
  if (input.refuse && input.refuse.reason_code) return { owner: 'R3 第十九条模块', reason: '第十九条情形码存在' };

  for (const field of ['institution_code', 'project_code', 'catalog_version']) {
    const value = record[field];
    if (typeof value !== 'string' || value.trim() === '') {
      return { owner: 'R8 实体绑定模块', reason: `实体键缺失：${field}` };
    }
  }

  const snapshot = catalog;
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
  const catalog = loadCatalog(record.catalog_version);
  const owner = ownership(record, row.input, catalog);
  if (owner.owner !== 'R1/R2 应收口径模块') {
    return {
      case_id: row.case_id,
      category: row.category,
      status: 'skipped',
      verdict: null,
      rule: null,
      reasons: [owner.reason],
      basis_clauses: [],
      expected_payable_cents: null,
      actual_payable_cents: null,
      diff_cents: null,
      skipped_owner: owner.owner,
      gold_expected_verdict: row.expected_verdict ?? null,
      gold_expected_basis: row.expected_basis ?? null,
      basis_agrees_with_gold: null,
    };
  }

  const item = catalog.items.find((i) => i.project_code === record.project_code);
  const assessment = assessPayable({
    record,
    waiver_ratio: item.waiver_ratio,
    charges: row.input.his_charges ?? null,
    charge_classes: row.input.charge_classes ?? null,
    declared_consultation_cents: null,
  });

  return {
    case_id: row.case_id,
    category: row.category,
    status: assessment.status,
    verdict: assessment.verdict,
    rule: assessment.rule,
    reasons: assessment.reasons,
    basis_clauses: assessment.basis_clauses,
    expected_payable_cents: assessment.expected_payable_cents,
    actual_payable_cents: assessment.actual_payable_cents,
    diff_cents: assessment.diff_cents,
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

function summarise(list) {
  const counts = { hit: 0, difference: 0, undetermined: 0, skipped: 0 };
  for (const r of list) {
    if (r.status === 'matched') counts.hit += 1;
    else if (r.status === 'mismatch') counts.difference += 1;
    else if (r.status === 'undetermined') counts.undetermined += 1;
    else counts.skipped += 1;
  }
  return counts;
}

const counts = summarise(judgement);
const differenceCases = judgement.filter((r) => r.status === 'mismatch');
const undeterminedCases = judgement.filter((r) => r.status === 'undetermined');
const skippedCases = judgement.filter((r) => r.status === 'skipped');

/**
 * 与人工标注不一致的样例，逐条列出。
 *
 * 这不是 bug 清单，是**依据复核清单**：夹具里 GOLD-0019 与 GOLD-0061 形状完全相同
 * （申报减免额与「原价 − 实收」都差 20.00 元），却分别标注为「一致」与「有差异」——
 * 单条规则无法同时满足这两条。本模块按 GOLD-0061 / GOLD-0062 的读法判
 * （申报减免额须等于原价 − 实收），不一致的点在这里显式交出去给科室复核。
 */
const labelDisagreements = judgement
  .filter((r) => r.verdict !== null && r.gold_expected_verdict !== null)
  .filter((r) => {
    const expected = r.gold_expected_verdict === '有差异' ? 'difference' : r.gold_expected_verdict === '一致' ? 'consistent' : 'undetermined';
    return r.verdict !== expected;
  })
  .map((r) => ({
    case_id: r.case_id,
    category: r.category,
    module_verdict: r.verdict,
    module_rule: r.rule,
    gold_expected_verdict: r.gold_expected_verdict,
    reasons: r.reasons,
    note: '夹具内 GOLD-0019 与 GOLD-0061 形状相同（申报减免额与「原价 − 实收」均差 20.00 元）却分别标注「一致」与「有差异」，单条规则无法同时满足；本模块按 GOLD-0061 / GOLD-0062 的读法判，差异点留科室复核',
  }));

/** 四态分布（整批仍按四态记，便于与金标准对照）。 */
const verdictTally = { 一致: 0, 有差异: 0, 不可判定: 0, 命中第十九条: 0 };
for (const r of judgement) {
  if (r.verdict === 'consistent') verdictTally.一致 += 1;
  else if (r.verdict === 'difference') verdictTally.有差异 += 1;
  else verdictTally.不可判定 += 1;
}

const report = {
  module: 'payable',
  rule: 'R1/R2',
  rule_name: '第二十八条应收口径复算（含子口径 R2b：申报减免额与实收自洽）',
  rule_basis: [PAYABLE_BASIS_REPEAT, PAYABLE_BASIS],
  source: opts.cases,
  catalog_dir: opts.catalogDir,
  catalog_versions: [...new Set(rows.map((r) => (r.input.record ?? {}).catalog_version).filter(Boolean))].sort(),
  totals: {
    cases: rows.length,
    judgement_set: judgement.length,
    conflict_pending_review: conflict.length,
  },
  ownership_note:
    '「前置未过」= 本条由别的判定模块先挂起（第十九条 / 实体绑定与映射 / 目录符合性 / 必填 / 勾稽），本模块不参与，不是本模块的功过；14 类汇总缺类目不在此列——聚合是本模块自己的输入形状，缺类目时本模块直接判「不可判定」并指名缺哪一类。',
  counts,
  counts_all_cases: summarise(results),
  verdict_tally: verdictTally,
  rule_distribution: judgement.reduce((acc, r) => {
    if (!r.rule) return acc;
    acc[r.rule] = (acc[r.rule] ?? 0) + 1;
    return acc;
  }, {}),
  status_distribution: judgement.reduce((acc, r) => {
    acc[r.status] = (acc[r.status] ?? 0) + 1;
    return acc;
  }, {}),
  /** 全部样例逐条结果（含被判与前置未过的），便于逐条回指。 */
  cases: results,
  difference_cases: differenceCases,
  undetermined_cases: undeterminedCases,
  skipped_cases: skippedCases,
  conflict_cases: conflict,
  label_disagreements: labelDisagreements,
  checks: {
    /** 四个数相加等于通过判定集。 */
    counts_sum_to_judgement_set:
      counts.hit + counts.difference + counts.undetermined + counts.skipped === judgement.length,
    /** 每条不可判定都要指名原因（医保办要知道去催 HIS 补哪一列）。 */
    every_undetermined_names_reason: undeterminedCases.every((r) => r.reasons.length > 0),
    /** 每条差异都要带依据条款号。 */
    every_difference_names_basis: differenceCases.every((r) => r.basis_clauses.length > 0),
    /** 差异类结论的依据条款号与人工标注逐条相等。 */
    basis_agrees_with_gold: differenceCases.every((r) => r.basis_agrees_with_gold === true),
    /** 本模块负责的样例与人工标注的一致数。 */
    label_agreement: judgement.filter((r) => r.verdict !== null).length - labelDisagreements.length,
    label_disagreement_count: labelDisagreements.length,
  },
};

mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

console.log(
  [
    `应收口径模块（R1/R2，含子口径 R2b）金标准报告已生成：${opts.reportOut}`,
    `样例 ${report.totals.cases} 条；通过判定集 ${report.totals.judgement_set} 条（复核中 ${report.totals.conflict_pending_review} 条不计入）`,
    `命中 ${counts.hit} / 差异 ${counts.difference} / 不可判定 ${counts.undetermined} / 前置未过 ${counts.skipped}`,
    `规则分布：${Object.entries(report.rule_distribution).map(([k, v]) => `${k} ${v}`).join('，') || '（无）'}`,
    `与人工标注不一致 ${labelDisagreements.length} 条：${labelDisagreements.map((d) => d.case_id).join('、') || '（无）'}`,
  ].join('\n'),
);

export { report };
