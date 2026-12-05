/**
 * 判定内核⑨：混淆矩阵与四项门槛校验的落盘校验。
 *
 * 这个测试盯的是三件容易**假装做了**的事：
 *   1. **四数是真算出来的** —— 不是把门槛抄进报告就算达标：混淆矩阵的行列合计
 *      必须与通过判定集条数相等，precision / recall 的分子分母必须与矩阵格子对得上。
 *   2. **门禁真的会拦** —— 门槛抬高一点，脚本必须非零退出，并指名是哪一项、差多少；
 *      报告仍要落盘（不达标也要留证据），但退出码不能是 0。
 *   3. **门槛是单一真源** —— 门槛只写在 tests/gold/thresholds.json，脚本里不得
 *      再抄一份数字；改门槛必须同步改 spec.md，改了不漏。
 *
 * 另外守住数据集隔离：生成出来的压力集不得参与通过判定（脚本见到生成集直接拒绝运行），
 * 且报告不写时间戳——同一份夹具跑两次必须逐字节一致，否则没法 diff、没法复核。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  VERDICT_CLASSES,
  METRIC_LABELS,
  assertHumanLabelledSource,
  buildConfusionMatrix,
  computeMetrics,
  evaluateGate,
  loadThresholds,
  renderMarkdown,
} from '../../scripts/gold-matrix.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'gold-matrix.mjs');
const THRESHOLDS = join(HERE, 'thresholds.json');
const REPORT_JSON = join(ROOT, 'reports', 'gold-matrix.json');
const REPORT_MD = join(ROOT, 'reports', 'gold-matrix.md');
const SPEC_MD = join(ROOT, '..', 'spec.md');

/** 跑一次脚本，返回 { status, stdout, stderr }。 */
function runScript(args = []) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

const thresholds = loadThresholds(THRESHOLDS);
const report = JSON.parse(readFileSync(REPORT_JSON, 'utf8'));

/* ------------------------------------------------------------------ *
 * 1. 门槛是单一真源
 * ------------------------------------------------------------------ */

test('门槛写在 tests/gold/thresholds.json，四项齐全且方向合法', () => {
  for (const name of ['precision', 'recall', 'abstention_rate', 'false_accept_on_undetermined']) {
    assert.ok(thresholds.metrics[name], `门槛文件缺指标「${name}」`);
    assert.equal(typeof thresholds.metrics[name].threshold, 'number');
    assert.ok(['gte', 'lte'].includes(thresholds.metrics[name].direction));
    assert.ok(thresholds.metrics[name].definition, `指标「${name}」必须写清定义`);
    assert.ok(thresholds.metrics[name].rationale, `指标「${name}」必须写清为什么是这条线`);
  }
  assert.equal(thresholds.metrics.false_accept_on_undetermined.threshold, 0, '零容忍红线必须是 0');
});

test('脚本里不得另抄一份门槛数字（单一真源）', () => {
  const source = readFileSync(SCRIPT, 'utf8');
  for (const literal of ['0.85', '0.15', '0.9']) {
    assert.ok(!source.includes(literal), `脚本里出现了门槛字面量 ${literal}：门槛只允许写在 thresholds.json`);
  }
});

test('报告里的门槛值逐项等于 thresholds.json（报告不自己造门槛）', () => {
  for (const m of report.gate.metrics) {
    assert.equal(m.threshold, thresholds.metrics[m.metric].threshold, `指标「${m.metric}」门槛值对不上`);
    assert.equal(m.direction, thresholds.metrics[m.metric].direction);
  }
});

test('门槛与 spec.md 的「金标准与判定门槛」一节对得上', () => {
  if (!existsSync(SPEC_MD)) return; // 脱离 round 目录单独跑时跳过
  const spec = readFileSync(SPEC_MD, 'utf8');
  assert.match(spec, /precision ≥ 0\.90/, 'spec.md 缺 precision 门槛');
  assert.match(spec, /recall ≥ 0\.85/, 'spec.md 缺 recall 门槛');
  assert.match(spec, /拒判率 ≥ 0\.15/, 'spec.md 缺拒判率门槛');
  assert.match(spec, /false_accept_on_undetermined = 0/, 'spec.md 缺零容忍红线');
});

/* ------------------------------------------------------------------ *
 * 2. 四数是真算出来的
 * ------------------------------------------------------------------ */

test('混淆矩阵 16 个格子全在，行列合计等于通过判定集条数', () => {
  assert.deepEqual(report.confusion.classes, VERDICT_CLASSES);
  assert.equal(report.confusion.pairs.length, 16, '4×4 = 16 对混淆必须全部列出（含计数为 0 的）');
  for (let i = 0; i < 4; i += 1) {
    const rowSum = report.confusion.matrix[i].reduce((a, b) => a + b, 0);
    assert.equal(rowSum, report.confusion.row_totals[i]);
  }
  // 行合计是人工标注的边缘分布，列合计是本产品的边缘分布：两者各自求和都等于总数，
  // 但它们彼此不必相等（判出的一类与标出的一类可能不是同一类）。
  const rowGrand = report.confusion.row_totals.reduce((a, b) => a + b, 0);
  const colGrand = report.confusion.col_totals.reduce((a, b) => a + b, 0);
  assert.equal(rowGrand, report.totals.judgement_set, '行合计之和必须等于通过判定集条数');
  assert.equal(colGrand, report.totals.judgement_set, '列合计之和必须等于通过判定集条数');
});

test('四数与矩阵格子对得上：precision / recall 的分子分母取自矩阵', () => {
  const { matrix } = report.confusion;
  const idx = (cls) => VERDICT_CLASSES.indexOf(cls);
  const positive = thresholds.axis.positive_class.map(idx);
  const negative = thresholds.axis.negative_class.map(idx);
  // 行 = 人工标注，列 = 本产品。
  //   tp：人工与本产品都判为正类；fp：本产品判正类、人工判负类；fn：人工判正类、本产品判负类。
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (const i of positive) {
    for (const j of positive) tp += matrix[i][j];
    for (const j of negative) fn += matrix[i][j];
  }
  for (const i of negative) {
    for (const j of positive) fp += matrix[i][j];
  }
  assert.equal(report.metrics.precision.numerator, tp, 'precision 分子与矩阵对不上');
  assert.equal(report.metrics.precision.denominator, tp + fp, 'precision 分母与矩阵对不上');
  assert.equal(report.metrics.recall.numerator, tp, 'recall 分子与矩阵对不上');
  assert.equal(report.metrics.recall.denominator, tp + fn, 'recall 分母与矩阵对不上');
});

test('四数达门槛：precision ≥ 0.90 / recall ≥ 0.85 / 拒判率 ≥ 0.15 / false_accept_on_undetermined = 0', () => {
  assert.ok(report.metrics.precision.value >= 0.9, `precision ${report.metrics.precision.value} 未达 0.90`);
  assert.ok(report.metrics.recall.value >= 0.85, `recall ${report.metrics.recall.value} 未达 0.85`);
  assert.ok(report.metrics.abstention_rate.value >= 0.15, `拒判率 ${report.metrics.abstention_rate.value} 未达 0.15`);
  assert.equal(report.metrics.false_accept_on_undetermined.value, 0, '把「不可判定」判成「一致」是零容忍红线');
  assert.equal(report.gate.passed, true);
  assert.deepEqual(report.gate.failed_metrics, []);
});

test('产品必须认出判不了的样例：人工标「不可判定」的一条都不许被当成「一致」', () => {
  const falseAccept = report.confusion.matrix[VERDICT_CLASSES.indexOf('不可判定')][VERDICT_CLASSES.indexOf('一致')];
  assert.equal(falseAccept, 0);
  assert.equal(report.metrics.abstention_rate.numerator > 0, true, '拒判率分子不得为 0');
});

test('四数在报告里都以数值落盘（不是文字描述）', () => {
  for (const name of Object.keys(METRIC_LABELS)) {
    assert.equal(typeof report.metrics[name].value, 'number', `指标「${name}」的值必须是数字`);
    assert.ok(report.metrics[name].value >= 0);
  }
  assert.ok(report.metrics.false_accept_on_undetermined.value === 0);
});

/* ------------------------------------------------------------------ *
 * 3. 错例清单
 * ------------------------------------------------------------------ */

test('错例清单逐条给出 case_id / 期望 / 实得 / 依据条款号', () => {
  for (const e of report.errors) {
    assert.ok(e.case_id, '错例必须有 case_id');
    assert.ok(e.expected_verdict, `错例 ${e.case_id} 缺期望结论`);
    assert.ok(e.actual_verdict, `错例 ${e.case_id} 缺实得结论`);
    assert.ok(Array.isArray(e.expected_basis), `错例 ${e.case_id} 缺人工标注依据条款号`);
    assert.ok(Array.isArray(e.actual_basis_clauses), `错例 ${e.case_id} 缺本产品依据条款号`);
  }
  const md = readFileSync(REPORT_MD, 'utf8');
  assert.match(md, /## 逐条错例清单/, 'Markdown 报告缺错例清单小节');
  for (const e of report.errors) {
    assert.ok(md.includes(e.case_id), `Markdown 报告未列出错例 ${e.case_id}`);
  }
});

test('没有未登记的新分歧：出现即视为回归，须回规则层定位', () => {
  assert.equal(report.diagnostics.new_disagreement_count, 0);
  assert.equal(report.diagnostics.false_clear_on_difference, 0, '漏掉一条「有差异」就是漏掉的钱');
});

test('已登记的样例不自洽仍计入统计（不因产品判了不同就剔除）', () => {
  assert.ok(report.totals.registered_label_inconsistencies >= 1);
  assert.equal(report.errors.length, report.totals.registered_label_inconsistencies);
  for (const e of report.errors) assert.equal(e.registered, true, `错例 ${e.case_id} 未标为已登记`);
  // 统计口径没有被「剔除」：通过判定集 = 全部样例 − 冲突样例
  assert.equal(
    report.totals.judgement_set,
    report.totals.cases - report.totals.conflict_pending_review,
    '通过判定集口径只能是「减去冲突样例」',
  );
});

/* ------------------------------------------------------------------ *
 * 4. 门禁真的会拦
 * ------------------------------------------------------------------ */

test('脚本跑通时退出码为 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gm-ok-'));
  try {
    const run = runScript(['--report-out', join(dir, 'r.json'), '--markdown-out', join(dir, 'r.md')]);
    assert.equal(run.status, 0, `退出码应为 0，实际 ${run.status}：${run.stderr}`);
    assert.match(run.stdout, /precision/);
    assert.match(run.stdout, /false_accept_on_undetermined/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('门槛不达标时非零退出，并指名是哪一项、差多少；报告仍落盘', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gm-fail-'));
  try {
    const strict = JSON.parse(JSON.stringify(thresholds));
    strict.metrics.precision.threshold = 0.999;
    strict.metrics.recall.threshold = 1.01; // 高于实测上限 1.0，必然不达标
    const strictPath = join(dir, 'thresholds.json');
    writeFileSync(strictPath, `${JSON.stringify(strict, null, 2)}\n`, 'utf8');

    const reportOut = join(dir, 'gold-matrix.json');
    const mdOut = join(dir, 'gold-matrix.md');
    const run = runScript([
      '--thresholds', strictPath,
      '--report-out', reportOut,
      '--markdown-out', mdOut,
    ]);

    assert.equal(run.status, 2, `门槛未达标时退出码应为 2，实际 ${run.status}`);
    assert.match(run.stderr, /precision/, '失败信息必须指名是哪一项');
    assert.match(run.stderr, /recall/, '失败信息必须指名是哪一项');
    assert.match(run.stderr, /差/, '失败信息必须说清差多少');
    assert.ok(existsSync(reportOut), '不达标也要落盘报告（不达标本身就是证据）');
    assert.ok(existsSync(mdOut), '不达标也要落盘 Markdown 报告');

    const failed = JSON.parse(readFileSync(reportOut, 'utf8'));
    assert.equal(failed.gate.passed, false);
    assert.ok(failed.gate.failed_metrics.includes('precision'));
    assert.ok(failed.gate.failed_metrics.includes('recall'));
    const pm = failed.gate.metrics.find((m) => m.metric === 'precision');
    assert.ok(pm.shortfall > 0, '必须算出差多少');
    assert.equal(pm.passed, false);
    // 未受影响的门槛仍应判达标
    assert.equal(failed.gate.metrics.find((m) => m.metric === 'abstention_rate').passed, true);
    // Markdown 报告同样要写明未达标与差额
    const md = readFileSync(mdOut, 'utf8');
    assert.match(md, /未达标/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('门槛文件缺指标时直接拒绝运行（不静默按默认值放行）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gm-bad-'));
  try {
    const broken = JSON.parse(JSON.stringify(thresholds));
    delete broken.metrics.recall;
    const brokenPath = join(dir, 'thresholds.json');
    writeFileSync(brokenPath, `${JSON.stringify(broken, null, 2)}\n`, 'utf8');
    const run = runScript(['--thresholds', brokenPath]);
    assert.equal(run.status, 1, '门槛文件不完整时退出码应为 1');
    assert.match(run.stderr, /recall/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 5. 数据集隔离与可复现
 * ------------------------------------------------------------------ */

test('脚本拒绝读取生成的压力集（自证循环的防线）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gm-gen-'));
  try {
    const generated = join(dir, 'stress', 'cases.jsonl');
    assert.throws(
      () => assertHumanLabelledSource(generated, dir),
      /拒绝读取生成的压力集/,
      '生成集必须被拒绝',
    );
    // 人工标注夹具必须放行
    assert.doesNotThrow(() => assertHumanLabelledSource(join(HERE, 'cases.jsonl'), ROOT));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('报告不写时间戳：同一份夹具跑两次逐字节一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gm-repro-'));
  try {
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    const run1 = runScript(['--report-out', a, '--markdown-out', join(dir, 'a.md')]);
    const run2 = runScript(['--report-out', b, '--markdown-out', join(dir, 'b.md')]);
    assert.equal(run1.status, 0);
    assert.equal(run2.status, 0);
    const hash = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
    assert.equal(hash(a), hash(b), '两次运行的 JSON 报告必须逐字节一致');
    assert.equal(hash(join(dir, 'a.md')), hash(join(dir, 'b.md')), '两次运行的 Markdown 报告必须逐字节一致');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Markdown 报告含四数、混淆矩阵与错例清单三块内容', () => {
  const md = readFileSync(REPORT_MD, 'utf8');
  assert.match(md, /## 四数门禁/);
  assert.match(md, /## 混淆矩阵/);
  assert.match(md, /## 每类混淆对/);
  assert.match(md, /## 逐条错例清单/);
  assert.match(md, /## 数据集隔离与可复现/);
  assert.match(md, /false_accept_on_undetermined/);
});

/* ------------------------------------------------------------------ *
 * 6. 纯函数口径自检
 * ------------------------------------------------------------------ */

test('指标分母为 0 时记 null（无法评估），不得悄悄按 0 或 1 放行', () => {
  const empty = computeMetrics([], thresholds.axis);
  assert.equal(empty.precision.value, null);
  assert.equal(empty.recall.value, null);
  const gate = evaluateGate(empty, thresholds);
  assert.equal(gate.passed, false, '无样本时门禁必须判不通过');
  assert.ok(gate.failed_metrics.length >= 1);
});

test('computeMetrics 与 evaluateGate 在手工构造的样例上给出可预期的数', () => {
  const rows = [
    { expected_verdict: '有差异', actual_verdict: '有差异', is_negative: true },
    { expected_verdict: '有差异', actual_verdict: '不可判定', is_negative: true },
    { expected_verdict: '一致', actual_verdict: '有差异', is_negative: false },
    { expected_verdict: '一致', actual_verdict: '一致', is_negative: false },
    { expected_verdict: '不可判定', actual_verdict: '不可判定', is_negative: true },
  ];
  const m = computeMetrics(rows, thresholds.axis);
  // 正类 = 有差异 / 不可判定
  assert.equal(m.confusion_cells.tp, 3, '三条真阳性（有差异→有差异、有差异→不可判定、不可判定→不可判定）');
  assert.equal(m.confusion_cells.fp, 1, '一条误报（一致→有差异）');
  assert.equal(m.confusion_cells.fn, 0);
  assert.equal(m.precision.value, 0.75);
  assert.equal(m.recall.value, 1);
  assert.equal(m.abstention_rate.value, 0.4);
  assert.equal(m.false_accept_on_undetermined.value, 0);
});

test('buildConfusionMatrix 对计数为 0 的格子也给出条目（每类混淆对都在）', () => {
  const m = buildConfusionMatrix([
    { case_id: 'X-1', expected_verdict: '一致', actual_verdict: '一致' },
  ]);
  assert.equal(m.pairs.length, 16);
  assert.equal(m.pairs.find((p) => p.expected === '一致' && p.actual === '有差异').count, 0);
  assert.equal(m.pairs.find((p) => p.expected === '一致' && p.actual === '一致').count, 1);
  assert.equal(m.row_totals.reduce((a, b) => a + b, 0), 1);
});

test('renderMarkdown 对不达标的门禁指名差多少', () => {
  const fake = JSON.parse(JSON.stringify(report));
  fake.gate.passed = false;
  fake.gate.metrics[0].passed = false;
  fake.gate.metrics[0].shortfall = 0.0303;
  const md = renderMarkdown(fake);
  assert.match(md, /未达标/);
  assert.match(md, /差 0\.0303/);
});
