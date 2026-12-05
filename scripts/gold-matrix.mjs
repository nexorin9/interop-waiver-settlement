#!/usr/bin/env node
/**
 * 判定内核⑨：混淆矩阵与四项门槛校验。
 *
 * 这个脚本回答一个问题：**「判得对」这件事，能不能被证伪**。
 * 前八个判定内核各自能说清「这一层齐不齐、平不平」，但合起来到底判对了多少，
 * 只有拿人工标注的金标准逐例对拍才说得清；对拍之后必须落成**四个数**：
 *
 *   precision —— 被本产品判为「需人工处置」的样例里，人工标注也这么判的比例。
 *                衡量**不浪费医保办的时间**：误报太多，医保办会绕过工具回到 Excel 透视表。
 *   recall    —— 人工标注判为「需人工处置」的样例里，被本产品抓到的比例。
 *                衡量**不漏掉要追的钱**：漏掉一条「有差异」，就是本院多收的钱没人追。
 *   拒判率    —— 被本产品判为「不可判定」的样例占比。**下限**而非上限：产品必须
 *                认出「这批判不了」并挂起等人补；一路判到底等于把判不了的当没问题的提交。
 *   false_accept_on_undetermined —— 人工标注「不可判定」却被本产品判成「一致」的条数。
 *                **零容忍红线**：这是唯一会直接把一笔没人签过的减免提交上去的错误。
 *
 * **判定轴**（为什么是这个轴）：本产品最终只把批次分成两拨——一拨要人来看
 * （有差异 / 不可判定，须双人确认），一拨可以直接提交（一致 / 命中第十九条）。
 * 医保办真正要回答的问题是「这一条我能不能不看就提交」，所以正类取「需人工处置」。
 * 四态完整的 4×4 混淆矩阵与逐类 one-vs-rest 指标同时落进报告，不藏。
 *
 * 四条纪律：
 *   1. 只读 tests/gold/cases.jsonl（人工标注夹具）；**拒绝**读生成的压力集——
 *      自造数据参与准确率统计就是自证循环。脚本见到 stress 目录直接拒绝运行。
 *   2. 冲突样例（两位标注人结论或依据不一致）在科室复核前不计入通过判定集；
 *      口径复用 scripts/annotate-review.mjs 的独立推导结果，不另写一份。
 *   3. 门槛写在 tests/gold/thresholds.json（单一真源），报告里的门槛值从该文件读，
 *      代码里不另写一份——改门槛必须同步改 spec.md。
 *   4. 报告不写时间戳：同一份夹具跑两次必须逐字节一致，便于 diff 与复核。
 *
 * 用法：
 *   node scripts/gold-matrix.mjs [--cases <路径>] [--catalog-dir <目录>]
 *                                [--thresholds <路径>] [--known-disagreements <路径>]
 *                                [--report-out <路径>] [--markdown-out <路径>]
 *
 * 退出码：0 四数达门槛；1 参数或输入错误；2 有门槛未达标（报告已落盘，指名缺哪一项、差多少）。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { VERDICT_LABELS, judgeRecord } from '../src/rules/verdict.ts';
import { parseCases, reviewGoldAnnotations } from './annotate-review.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

/** 四态结论固定词表（顺序与 tests/gold/gold-schema.test.mjs 的 VERDICTS 一致）。 */
export const VERDICT_CLASSES = ['一致', '有差异', '不可判定', '命中第十九条'];

// 自检：词表与判定内核的中文名一一对应，不另立一套口径。
if (new Set(VERDICT_CLASSES).size !== VERDICT_CLASSES.length) {
  throw new Error('四态结论词表有重复项');
}
for (const cls of VERDICT_CLASSES) {
  if (!Object.values(VERDICT_LABELS).includes(cls)) {
    throw new Error(`四态结论词表「${cls}」在 src/rules/verdict.ts 的 VERDICT_LABELS 里没有对应项`);
  }
}
if (Object.keys(VERDICT_LABELS).length !== VERDICT_CLASSES.length) {
  throw new Error('四态结论词表与 VERDICT_LABELS 的条目数不一致');
}

/** 单条样例判定失败时的固定错误码（无自由文本）。 */
export const CASE_ERROR_CODE = 'gold_matrix_case_error';

/* ------------------------------------------------------------------ *
 * 参数与输入
 * ------------------------------------------------------------------ */

function parseArgs(argv) {
  const args = {
    cases: 'tests/gold/cases.jsonl',
    catalogDir: 'tests/gold/catalog',
    thresholds: 'tests/gold/thresholds.json',
    knownDisagreements: 'tests/gold/known-label-disagreements.json',
    reportOut: 'reports/gold-matrix.json',
    markdownOut: 'reports/gold-matrix.md',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--cases') args.cases = argv[++i];
    else if (a === '--catalog-dir') args.catalogDir = argv[++i];
    else if (a === '--thresholds') args.thresholds = argv[++i];
    else if (a === '--known-disagreements') args.knownDisagreements = argv[++i];
    else if (a === '--report-out') args.reportOut = argv[++i];
    else if (a === '--markdown-out') args.markdownOut = argv[++i];
    else throw new Error(`未知参数：${a}`);
  }
  return args;
}

/**
 * 数据集隔离守卫：生成出来的压力集不得参与通过判定。
 *
 * 挡在读文件之前而不是读完之后——压力集一旦被读进来，即使最后不计入统计，
 * 也已经让人怀疑这轮数字的来路。
 */
export function assertHumanLabelledSource(casesPath, root = ROOT) {
  const rel = relative(root, casesPath);
  const segments = rel.split(/[\\/]/);
  if (segments.includes('stress')) {
    throw new Error(
      `拒绝读取生成的压力集：${rel}。通过判定只认人工标注夹具（tests/gold/cases.jsonl），` +
        '生成数据参与准确率统计就是自证循环。',
    );
  }
  return rel;
}

/** 读取互认目录快照：按文件名（版本号）登记，同时按快照自身的 version 字段登记一份。 */
export function loadCatalogs(catalogDir) {
  if (!existsSync(catalogDir)) {
    throw new Error(`互认目录快照目录不存在：${catalogDir}`);
  }
  const catalogs = new Map();
  for (const name of readdirSync(catalogDir)) {
    if (!name.endsWith('.json')) continue;
    const snapshot = JSON.parse(readFileSync(join(catalogDir, name), 'utf8'));
    catalogs.set(name.replace(/\.json$/, ''), snapshot);
    if (snapshot?.version) catalogs.set(snapshot.version, snapshot);
  }
  return catalogs;
}

/** 读取门槛单一真源。 */
export function loadThresholds(path) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  for (const key of ['axis', 'metrics']) {
    if (!raw[key]) throw new Error(`门槛文件缺少「${key}」一节：${path}`);
  }
  for (const name of ['precision', 'recall', 'abstention_rate', 'false_accept_on_undetermined']) {
    const m = raw.metrics[name];
    if (!m) throw new Error(`门槛文件缺少指标「${name}」：${path}`);
    if (typeof m.threshold !== 'number') {
      throw new Error(`门槛「${name}」缺 threshold：${path}`);
    }
    if (m.direction !== 'gte' && m.direction !== 'lte') {
      throw new Error(`门槛「${name}」的 direction 只能是 gte / lte，实际：${m.direction}`);
    }
  }
  return raw;
}

/** 读取已登记的样例不自洽清单。 */
export function loadKnownDisagreements(path) {
  if (!existsSync(path)) return { entries: [] };
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return { entries: Array.isArray(raw.entries) ? raw.entries : [] };
}

/* ------------------------------------------------------------------ *
 * 逐例对拍
 * ------------------------------------------------------------------ */

/**
 * 把一条金标准样例送进判定内核，取回四态结论与依据条款号。
 *
 * 单条样例判不出来（引擎抛错）不中断整轮——但它**一定**算作错例并记固定
 * 错误码：让一轮报告因为一条脏样例整轮挂掉，等于把问题藏起来。
 */
export function evaluateCase(row, catalogs) {
  const input = row?.input ?? {};
  try {
    const result = judgeRecord({
      record: input.record ?? null,
      catalog: catalogs.get(input.catalog_version ?? '') ?? null,
      charges: input.his_charges ?? null,
      charge_classes: input.charge_classes ?? null,
      charge_total: input.charge_total ?? null,
      payment_breakdown: input.payment_breakdown ?? null,
      refuse: input.refuse ?? null,
    });
    const expectedBasis = Array.isArray(row.expected_basis) ? row.expected_basis : [];
    return {
      case_id: row.case_id,
      category: row.category ?? null,
      expected_verdict: row.expected_verdict ?? null,
      actual_verdict: VERDICT_LABELS[result.verdict],
      expected_basis: expectedBasis,
      actual_basis_clauses: [...result.basis_clauses],
      basis_missing: expectedBasis.filter((c) => !result.basis_clauses.includes(c)),
      source_line_no: result.source_line_no ?? null,
      catalog_version: result.catalog_version ?? null,
      rules: [...result.rules],
      error_codes: [...result.error_codes],
      reasons: [...result.reasons],
      is_negative: row.is_negative === true,
      note: row.note ?? null,
      eval_error: null,
    };
  } catch (err) {
    return {
      case_id: row.case_id,
      category: row.category ?? null,
      expected_verdict: row.expected_verdict ?? null,
      actual_verdict: null,
      expected_basis: Array.isArray(row.expected_basis) ? row.expected_basis : [],
      actual_basis_clauses: [],
      basis_missing: [],
      source_line_no: input.record?.source_line_no ?? null,
      catalog_version: input.catalog_version ?? null,
      rules: [],
      error_codes: [CASE_ERROR_CODE],
      reasons: [`判定内核抛错：${err.message}`],
      is_negative: row.is_negative === true,
      note: row.note ?? null,
      eval_error: err.message,
    };
  }
}

/* ------------------------------------------------------------------ *
 * 混淆矩阵与四数
 * ------------------------------------------------------------------ */

/**
 * 4×4 混淆矩阵（行 = 人工标注，列 = 本产品）。
 *
 * 16 个格子**全部**列出来，包括计数为 0 的——「某类混淆一次都没发生」本身
 * 就是要写进报告的事实，藏起来等于让人以为没查过。
 */
export function buildConfusionMatrix(rows, classes = VERDICT_CLASSES) {
  const index = new Map(classes.map((c, i) => [c, i]));
  const matrix = classes.map(() => classes.map(() => 0));
  const cellCases = classes.map(() => classes.map(() => []));
  for (const r of rows) {
    const ei = index.get(r.expected_verdict);
    const ai = index.get(r.actual_verdict);
    if (ei === undefined || ai === undefined) continue;
    matrix[ei][ai] += 1;
    cellCases[ei][ai].push(r.case_id);
  }
  const pairs = [];
  for (let i = 0; i < classes.length; i += 1) {
    for (let j = 0; j < classes.length; j += 1) {
      pairs.push({
        expected: classes[i],
        actual: classes[j],
        count: matrix[i][j],
        case_ids: [...cellCases[i][j]],
        kind: i === j ? 'match' : 'mismatch',
      });
    }
  }
  return {
    classes,
    matrix,
    pairs,
    row_totals: matrix.map((row) => row.reduce((a, b) => a + b, 0)),
    col_totals: classes.map((_, j) => matrix.reduce((sum, row) => sum + row[j], 0)),
  };
}

/**
 * 逐类 one-vs-rest 诊断指标。
 *
 * 这**不是**门禁指标（四数才是），但它把「哪一类判得差」摊开：四态里
 * 「有差异」漏判与「一致」误判，对医保办的后果完全不同。
 */
export function computePerClassMetrics(rows, classes = VERDICT_CLASSES) {
  const out = {};
  for (const cls of classes) {
    const support = rows.filter((r) => r.expected_verdict === cls).length;
    const predicted = rows.filter((r) => r.actual_verdict === cls).length;
    const tp = rows.filter((r) => r.expected_verdict === cls && r.actual_verdict === cls).length;
    const fp = rows.filter((r) => r.expected_verdict !== cls && r.actual_verdict === cls).length;
    const fn = rows.filter((r) => r.expected_verdict === cls && r.actual_verdict !== cls).length;
    const precision = tp + fp > 0 ? tp / (tp + fp) : null;
    const recall = tp + fn > 0 ? tp / (tp + fn) : null;
    const f1 =
      precision !== null && recall !== null && precision + recall > 0
        ? (2 * precision * recall) / (precision + recall)
        : null;
    out[cls] = {
      support,
      predicted,
      tp,
      fp,
      fn,
      precision: precision === null ? null : Number(precision.toFixed(4)),
      recall: recall === null ? null : Number(recall.toFixed(4)),
      f1: f1 === null ? null : Number(f1.toFixed(4)),
    };
  }
  return out;
}

/**
 * 四数。
 *
 * 判定轴来自门槛文件（单一真源）：正类 = 需人工处置（有差异 / 不可判定），
 * 负类 = 可直接提交（一致 / 命中第十九条）。
 *
 * 分母为 0 时指标记 null（**不是** 0 也不是 1）：分母为 0 说明这条指标在
 * 当前夹具上无法评估，门槛必须判不通过并说明「无样本」，不能悄悄按 0 或 1 放行。
 */
export function computeMetrics(rows, axis) {
  const positive = new Set(axis.positive_class);
  const negative = new Set(axis.negative_class);
  const n = rows.length;

  const tp = rows.filter((r) => positive.has(r.actual_verdict) && positive.has(r.expected_verdict)).length;
  const fp = rows.filter((r) => positive.has(r.actual_verdict) && !positive.has(r.expected_verdict)).length;
  const fn = rows.filter((r) => !positive.has(r.actual_verdict) && positive.has(r.expected_verdict)).length;
  const tn = rows.filter((r) => !positive.has(r.actual_verdict) && !positive.has(r.expected_verdict)).length;

  const abstained = rows.filter((r) => r.actual_verdict === '不可判定').length;
  const falseAccept = rows.filter(
    (r) => r.expected_verdict === '不可判定' && r.actual_verdict === '一致',
  ).length;

  const precision = tp + fp > 0 ? Number((tp / (tp + fp)).toFixed(4)) : null;
  const recall = tp + fn > 0 ? Number((tp / (tp + fn)).toFixed(4)) : null;
  const abstentionRate = n > 0 ? Number((abstained / n).toFixed(4)) : null;

  return {
    judgement_set_size: n,
    confusion_cells: { tp, fp, fn, tn },
    precision: {
      value: precision,
      numerator: tp,
      denominator: tp + fp,
      undefined_reason: precision === null ? '本产品没有把任何样例判为需人工处置，分母为 0' : null,
    },
    recall: {
      value: recall,
      numerator: tp,
      denominator: tp + fn,
      undefined_reason: recall === null ? '金标准集里没有需人工处置的样例，分母为 0' : null,
    },
    abstention_rate: {
      value: abstentionRate,
      numerator: abstained,
      denominator: n,
      undefined_reason: abstentionRate === null ? '通过判定集为空' : null,
    },
    false_accept_on_undetermined: {
      value: falseAccept,
      numerator: falseAccept,
      denominator: rows.filter((r) => r.expected_verdict === '不可判定').length,
      undefined_reason: null,
    },
  };
}

/** 诊断指标：只报告，不作门槛。 */
export function computeDiagnostics(rows) {
  return {
    false_clear_on_difference: rows.filter(
      (r) => r.expected_verdict === '有差异' && r.actual_verdict === '一致',
    ).length,
    false_clear_on_refuse: rows.filter(
      (r) => r.expected_verdict === '命中第十九条' && r.actual_verdict === '一致',
    ).length,
    case_eval_errors: rows.filter((r) => r.eval_error !== null).length,
    basis_clause_coverage: rows.filter((r) => r.basis_missing.length === 0).length,
  };
}

/**
 * 门槛校验：四数任一不达标即失败，并指名**是哪一项、差多少**。
 *
 * 差多少的口径：gte 取「还差多少才够」，lte 取「超了多少」。
 */
export function evaluateGate(metrics, thresholds) {
  const results = [];
  for (const [name, spec] of Object.entries(thresholds.metrics)) {
    const measured = metrics[name];
    const value = measured?.value ?? null;
    const threshold = spec.threshold;
    let passed;
    let shortfall = 0;
    let note = null;
    if (value === null || value === undefined) {
      passed = false;
      note = measured?.undefined_reason ?? '该指标在当前夹具上无法评估';
    } else if (spec.direction === 'gte') {
      passed = value >= threshold;
      shortfall = passed ? 0 : Number((threshold - value).toFixed(4));
    } else {
      passed = value <= threshold;
      shortfall = passed ? 0 : Number((value - threshold).toFixed(4));
    }
    results.push({
      metric: name,
      label: METRIC_LABELS[name] ?? name,
      value,
      threshold,
      direction: spec.direction,
      comparison: spec.direction === 'gte' ? '≥' : '≤',
      passed,
      shortfall,
      note,
      definition: spec.definition ?? null,
      rationale: spec.rationale ?? null,
    });
  }
  const failed = results.filter((r) => !r.passed);
  return { passed: failed.length === 0, metrics: results, failed_metrics: failed.map((f) => f.metric) };
}

/** 四数的中文名（报告与控制台输出用）。 */
export const METRIC_LABELS = {
  precision: 'precision（需人工处置的判准率）',
  recall: 'recall（需人工处置的查全率）',
  abstention_rate: '拒判率（判不可判定的占比）',
  false_accept_on_undetermined: 'false_accept_on_undetermined（不可判定被当成一致）',
};

/* ------------------------------------------------------------------ *
 * 错例清单
 * ------------------------------------------------------------------ */

/**
 * 逐条错例清单：case_id / 期望 / 实得 / 依据条款号。
 *
 * 依据条款号两侧都列：人工标注援引了哪几条、本产品判的时候援引了哪几条，
 * 差在哪一条一眼能看出来——这是「回到规则层定位」的入口。
 */
export function buildErrorList(rows, knownEntries) {
  const known = new Map(knownEntries.map((e) => [e.case_id, e]));
  const errors = [];
  for (const r of rows) {
    if (r.expected_verdict === r.actual_verdict && r.eval_error === null) continue;
    const entry = known.get(r.case_id) ?? null;
    errors.push({
      case_id: r.case_id,
      category: r.category,
      expected_verdict: r.expected_verdict,
      actual_verdict: r.actual_verdict,
      expected_basis: r.expected_basis,
      actual_basis_clauses: r.actual_basis_clauses,
      basis_missing: r.basis_missing,
      source_line_no: r.source_line_no,
      catalog_version: r.catalog_version,
      rules: r.rules,
      error_codes: r.error_codes,
      reasons: r.reasons,
      is_negative: r.is_negative,
      registered: entry !== null,
      registration: entry
        ? { kind: entry.kind, status: entry.status ?? null, evidence: entry.evidence ?? null }
        : null,
      note: r.note,
    });
  }
  return errors;
}

/* ------------------------------------------------------------------ *
 * Markdown 报告
 * ------------------------------------------------------------------ */

function fmt(value) {
  if (value === null || value === undefined) return '—';
  return String(value);
}

function pct(value) {
  if (value === null || value === undefined) return '—';
  return `${(value * 100).toFixed(2)}%`;
}

/** 渲染 Markdown 报告。 */
export function renderMarkdown(report) {
  const lines = [];
  const { gate, metrics, confusion, errors, axis, totals } = report;

  lines.push('# 判定内核⑨ 混淆矩阵与四项门槛报告');
  lines.push('');
  lines.push(
    `> 在人工标注金标准（${totals.cases} 例，通过判定集 ${totals.judgement_set} 例）上逐例对拍。` +
      `门禁结论：**${gate.passed ? '四项门槛全部达标' : '未达标'}**。` +
      `precision ${pct(metrics.precision.value)} / recall ${pct(metrics.recall.value)} / ` +
      `拒判率 ${pct(metrics.abstention_rate.value)} / ` +
      `false_accept_on_undetermined ${fmt(metrics.false_accept_on_undetermined.value)}。`,
  );
  lines.push('');
  lines.push(
    `判定轴：正类 = ${axis.positive_class.join(' / ')}（${axis.positive_class_label}）；` +
      `负类 = ${axis.negative_class.join(' / ')}（${axis.negative_class_label}）。`,
  );
  lines.push('');
  lines.push(
    `门槛来源：\`${report.thresholds_file}\`（单一真源，版本 ${report.thresholds_version}）。` +
      '改门槛必须同步改 spec.md 的「金标准与判定门槛」一节。',
  );
  lines.push('');

  lines.push('## 四数门禁');
  lines.push('');
  lines.push('| 指标 | 门槛 | 实测 | 差多少 | 结论 |');
  lines.push('|------|------|------|--------|------|');
  for (const m of gate.metrics) {
    const value = m.metric === 'false_accept_on_undetermined' ? fmt(m.value) : pct(m.value);
    const threshold = m.metric === 'false_accept_on_undetermined' ? fmt(m.threshold) : pct(m.threshold);
    const diff = m.passed ? '—' : `差 ${fmt(m.shortfall)}`;
    lines.push(`| ${m.label} | ${threshold} | ${value} | ${diff} | ${m.passed ? '达标' : '**未达标**'} |`);
  }
  lines.push('');
  for (const m of gate.metrics) {
    if (m.passed) continue;
    lines.push(
      `- **${m.label} 未达标**：实测 ${fmt(m.value)}，门槛 ${m.comparison} ${fmt(m.threshold)}，` +
        `差 ${fmt(m.shortfall)}${m.note ? `（${m.note}）` : ''}。`,
    );
  }
  if (gate.passed) lines.push('- 四项门槛全部达标：门禁通过，退出码 0。');
  lines.push('');

  lines.push('## 混淆矩阵（行 = 人工标注，列 = 本产品）');
  lines.push('');
  lines.push(`| 人工标注 \\ 本产品 | ${confusion.classes.join(' | ')} | 行合计 |`);
  lines.push(`|---|${confusion.classes.map(() => '---').join('|')}|---|`);
  for (let i = 0; i < confusion.classes.length; i += 1) {
    lines.push(
      `| ${confusion.classes[i]} | ${confusion.matrix[i].join(' | ')} | ${confusion.row_totals[i]} |`,
    );
  }
  lines.push(`| **列合计** | ${confusion.col_totals.join(' | ')} | ${totals.judgement_set} |`);
  lines.push('');

  lines.push('## 每类混淆对（16 对，计数为 0 的也列出）');
  lines.push('');
  lines.push('| 人工标注 | 本产品 | 条数 | 样例 |');
  lines.push('|------|------|------|------|');
  for (const p of confusion.pairs) {
    const shown = p.case_ids.slice(0, 8);
    const ids = p.case_ids.length
      ? `${shown.join('、')}${p.case_ids.length > shown.length ? `……共 ${p.count} 例` : ''}`
      : '—';
    lines.push(`| ${p.expected} | ${p.actual} | ${p.count} | ${ids} |`);
  }
  lines.push('');

  lines.push('## 逐类 one-vs-rest 诊断指标（非门禁）');
  lines.push('');
  lines.push('| 结论 | 人工标注条数 | 本产品判出条数 | TP | FP | FN | precision | recall | F1 |');
  lines.push('|------|------|------|------|------|------|------|------|------|');
  for (const [cls, m] of Object.entries(report.per_class)) {
    lines.push(
      `| ${cls} | ${m.support} | ${m.predicted} | ${m.tp} | ${m.fp} | ${m.fn} | ` +
        `${pct(m.precision)} | ${pct(m.recall)} | ${fmt(m.f1)} |`,
    );
  }
  lines.push('');

  lines.push('## 逐条错例清单');
  lines.push('');
  if (errors.length === 0) {
    lines.push('本轮无错例：逐例结论与人工标注完全一致。');
  } else {
    lines.push('| case_id | 类别 | 期望 | 实得 | 人工标注依据条款号 | 本产品依据条款号 | 已登记 | 原文行号 |');
    lines.push('|------|------|------|------|------|------|------|------|');
    for (const e of errors) {
      lines.push(
        `| ${e.case_id} | ${fmt(e.category)} | ${fmt(e.expected_verdict)} | ${fmt(e.actual_verdict)} | ` +
          `${e.expected_basis.join('；') || '—'} | ${e.actual_basis_clauses.join('；') || '—'} | ` +
          `${e.registered ? '是' : '**否**'} | ${fmt(e.source_line_no)} |`,
      );
    }
    lines.push('');
    for (const e of errors) {
      lines.push(`### ${e.case_id}`);
      lines.push('');
      lines.push(`- 人工标注：**${fmt(e.expected_verdict)}**；本产品：**${fmt(e.actual_verdict)}**`);
      lines.push(`- 命中规则：${e.rules.length ? e.rules.join('、') : '—'}；固定错误码：${e.error_codes.join('、') || '—'}`);
      lines.push(`- 人工标注援引条款：${e.expected_basis.join('；') || '—'}`);
      lines.push(`- 本产品援引条款：${e.actual_basis_clauses.join('；') || '—'}`);
      if (e.basis_missing.length) {
        lines.push(`- **人工标注援引、本产品未援引的条款**：${e.basis_missing.join('；')}`);
      }
      lines.push(`- 原文行号：${fmt(e.source_line_no)}；互认目录版本：${fmt(e.catalog_version)}`);
      if (e.note) lines.push(`- 人工标注备注：${e.note}`);
      if (e.registration) {
        lines.push(`- **已登记**（${e.registration.kind}，状态 ${fmt(e.registration.status)}）：${e.registration.evidence}`);
      }
      lines.push(`- 本产品理由：${e.reasons.join('；') || '—'}`);
      lines.push('');
    }
  }
  lines.push('');

  lines.push('## 诊断指标（非门禁）');
  lines.push('');
  lines.push('| 指标 | 值 | 说明 |');
  lines.push('|------|------|------|');
  lines.push(
    `| false_clear_on_difference | ${report.diagnostics.false_clear_on_difference} | 人工标注「有差异」却被判成「一致」——漏掉的钱 |`,
  );
  lines.push(
    `| false_clear_on_refuse | ${report.diagnostics.false_clear_on_refuse} | 人工标注「命中第十九条」却被判成「一致」 |`,
  );
  lines.push(`| case_eval_errors | ${report.diagnostics.case_eval_errors} | 判定内核抛错的样例条数 |`);
  lines.push(
    `| basis_clause_coverage | ${report.diagnostics.basis_clause_coverage} / ${totals.judgement_set} | 依据条款号覆盖人工标注全部援引条款的样例数 |`,
  );
  lines.push(
    `| new_disagreement_count | ${report.diagnostics.new_disagreement_count} | 未登记的新分歧条数——出现即视为回归，须回规则层定位 |`,
  );
  lines.push('');

  lines.push('## 数据集隔离与可复现');
  lines.push('');
  lines.push(
    `- 统计样本：\`${report.cases}\`（人工标注夹具，sha256 \`${report.cases_sha256.slice(0, 16)}…\`），` +
      '生成的压力集不参与本报告，也不用于声称准确率。',
  );
  lines.push(
    `- 通过判定集 ${totals.judgement_set} 例 = 全部 ${totals.cases} 例减去 ${totals.conflict_pending_review} 例双人标注冲突样例` +
      '（冲突口径复用 scripts/annotate-review.mjs 的独立推导结果）。',
  );
  lines.push(
    `- 已登记的样例不自洽 ${totals.registered_label_inconsistencies} 例**仍计入**统计，只在错例清单里标注，不因产品判了不同就把样例剔除。`,
  );
  lines.push('- 报告不写时间戳：同一份夹具跑两次逐字节一致，便于 diff 与复核。');
  lines.push('');
  lines.push(`门禁退出码：${gate.passed ? 0 : 2}（0 = 四项达标；2 = 有门槛未达标，报告已落盘并指名差哪一项）。`);
  lines.push('');

  return `${lines.join('\n')}\n`;
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */

export function buildReport({ rows, judgments, thresholds, knownDisagreements, casesPath, thresholdsPath }) {
  const confusion = buildConfusionMatrix(judgments);
  const metrics = computeMetrics(judgments, thresholds.axis);
  const gate = evaluateGate(metrics, thresholds);
  const errors = buildErrorList(judgments, knownDisagreements.entries ?? []);
  const perClass = computePerClassMetrics(judgments);
  const diagnostics = computeDiagnostics(judgments);

  const newDisagreements = errors.filter((e) => !e.registered && e.actual_verdict !== null);

  return {
    module: 'gold-matrix',
    rules: 'R1–R12（全判定内核汇流）',
    generated_from: relative(ROOT, casesPath),
    cases: relative(ROOT, casesPath),
    cases_sha256: createHash('sha256').update(readFileSync(casesPath)).digest('hex'),
    thresholds_file: relative(ROOT, thresholdsPath),
    thresholds_version: thresholds.version,
    axis: thresholds.axis,
    totals: {
      cases: rows.length,
      judgement_set: judgments.length,
      conflict_pending_review: rows.length - judgments.length,
      registered_label_inconsistencies: knownDisagreements.entries?.length ?? 0,
      negative_ratio: Number(
        (judgments.filter((r) => r.is_negative).length / Math.max(judgments.length, 1)).toFixed(4),
      ),
    },
    metrics: {
      precision: metrics.precision,
      recall: metrics.recall,
      abstention_rate: metrics.abstention_rate,
      false_accept_on_undetermined: metrics.false_accept_on_undetermined,
    },
    confusion,
    per_class: perClass,
    gate,
    errors,
    diagnostics: { ...diagnostics, new_disagreement_count: newDisagreements.length },
  };
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const casesPath = resolve(ROOT, args.cases);
  const catalogDir = resolve(ROOT, args.catalogDir);
  const thresholdsPath = resolve(ROOT, args.thresholds);
  const knownPath = resolve(ROOT, args.knownDisagreements);
  const reportPath = resolve(ROOT, args.reportOut);
  const markdownPath = resolve(ROOT, args.markdownOut);

  assertHumanLabelledSource(casesPath);
  if (!existsSync(casesPath)) throw new Error(`金标准夹具不存在：${args.cases}`);
  if (!existsSync(thresholdsPath)) throw new Error(`门槛文件不存在：${args.thresholds}`);

  const rows = parseCases(readFileSync(casesPath, 'utf8'));
  const thresholds = loadThresholds(thresholdsPath);
  const knownDisagreements = loadKnownDisagreements(knownPath);
  const catalogs = loadCatalogs(catalogDir);

  // 冲突样例的剔除口径复用 annotate-review 的推导结果（不另写一份）。
  const review = reviewGoldAnnotations(rows);
  const judgementIds = new Set(review.judgementSet.map((r) => r.case_id));
  const judgments = rows
    .filter((r) => judgementIds.has(r.case_id))
    .map((r) => evaluateCase(r, catalogs));

  const report = buildReport({
    rows,
    judgments,
    thresholds,
    knownDisagreements,
    casesPath,
    thresholdsPath,
  });

  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  mkdirSync(dirname(markdownPath), { recursive: true });
  writeFileSync(markdownPath, renderMarkdown(report), 'utf8');

  const lines = [
    `判定内核⑨ 混淆矩阵报告已生成：${args.reportOut} / ${args.markdownOut}`,
    `样例 ${report.totals.cases} 条；通过判定集 ${report.totals.judgement_set} 条（复核中 ${report.totals.conflict_pending_review} 条不计入）`,
    ...report.gate.metrics.map(
      (m) =>
        `${m.passed ? '达标' : '**未达标**'}　${m.metric} = ${fmt(m.value)}（门槛 ${m.comparison} ${fmt(m.threshold)}）` +
        (m.passed ? '' : `　差 ${fmt(m.shortfall)}`),
    ),
    `错例 ${report.errors.length} 条${report.diagnostics.new_disagreement_count > 0 ? `，其中未登记新分歧 ${report.diagnostics.new_disagreement_count} 条` : ''}`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);

  if (!report.gate.passed) {
    const failed = report.gate.metrics
      .filter((m) => !m.passed)
      .map((m) => `${m.metric}（实测 ${fmt(m.value)}，门槛 ${m.comparison} ${fmt(m.threshold)}，差 ${fmt(m.shortfall)}）`)
      .join('；');
    process.stderr.write(`四项门槛未达标：${failed}\n`);
    process.exitCode = 2;
  }
  return report;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 1;
  }
}
