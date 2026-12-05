/**
 * 金标准夹具的结构与组成校验。
 *
 * 这个测试不是「跑一下看看绿不绿」，它是**金标准本身的合同**：
 * 判定内核的 precision / recall / 拒判率 / false_accept_on_undetermined 全部以本目录的
 * cases.jsonl 为准，所以夹具一旦被稀释（负样本比例掉下来、样例被脚本生成器顶替、
 * 依据条款号对不上原文），这个测试必须立刻红掉，而不是等到某轮评估才发现数字好看但不可信。
 *
 * 三条硬纪律在这里被机器守住：
 *   1. 夹具**人工标注**（annotation_source=manual），不得由规则生成器产出；
 *   2. 负样本占比 ≥ 50%（全量与通过判定集分别计算）；
 *   3. tests/stress/（脚本生成）不得被任何参与通过判定的用例引用。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const CASES = join(HERE, 'cases.jsonl');
const CATALOG_DIR = join(HERE, 'catalog');
const REFUSE_CODES = join(HERE, 'refuse-codes.json');
const BASIS_EXCERPTS = join(ROOT, 'docs', 'basis', 'guoweiyifa-2022-6hao.excerpts.md');

/** 四态结论固定词表。 */
const VERDICTS = ['一致', '有差异', '不可判定', '命中第十九条'];

/** 依据词表：每一项都要在 docs/basis/ 或 domain/ 语料内有落点。 */
const ALLOWED_BASIS = new Set([
  '国卫医发〔2022〕6号 第十三条',
  '国卫医发〔2022〕6号 第十五条',
  '国卫医发〔2022〕6号 第十八条',
  '国卫医发〔2022〕6号 第十九条',
  '国卫医发〔2022〕6号 第二十八条',
  '国卫医发〔2022〕6号 第二十九条',
  '国卫医发〔2022〕6号 第三十二条',
  '国卫医发〔2022〕6号 第三十四条',
  '医保办发〔2021〕34号',
  '医保发〔2019〕55号 附件',
  '医保结算清单字段规范 §1',
  '医保结算清单字段规范 §3',
  '医保结算清单字段规范 §4',
]);

/** 14 类费用固定名称与顺序（与 spec.md R6 口径一致）。 */
const CHARGE_CLASSES = [
  '床位', '诊察', '检查', '化验', '治疗', '手术', '护理',
  '卫生材料', '西药', '中药饮片', '中成药', '一般诊疗', '挂号', '其他',
];

/** 组成下限：对应 Phase 3 任务描述里的负样本配额。 */
const CATEGORY_MINIMUMS = {
  consistent_clean: 24,
  refuse_hit: 6,
  catalog_out_of_scope: 2,
  no_hr_flag: 2,
  scope_not_covered: 2,
  refuse_unmarked: 6,
  refuse_invalid_code: 3,
  reconcile_unbalanced: 4,
  entity_key_missing: 3,
  required_missing: 2,
  payable_counter_example: 4,
};

const rawLines = readFileSync(CASES, 'utf8').split('\n').filter((l) => l.trim().length > 0);
const cases = rawLines.map((line, i) => {
  try {
    return JSON.parse(line);
  } catch (err) {
    throw new Error(`cases.jsonl 第 ${i + 1} 行不是合法 JSON：${err.message}`);
  }
});
const refuseCodeFile = JSON.parse(readFileSync(REFUSE_CODES, 'utf8'));
const refuseCodes = new Set(refuseCodeFile.codes.map((c) => c.code));
const basisText = readFileSync(BASIS_EXCERPTS, 'utf8');

test('夹具规模与字段结构', () => {
  assert.ok(rawLines.length >= 60, `夹具规模不足：${rawLines.length} 行 < 60 行`);
  const seen = new Set();
  for (const c of cases) {
    for (const key of ['case_id', 'category', 'input', 'expected_verdict', 'expected_basis', 'is_negative', 'annotator', 'conflict_flag']) {
      assert.ok(key in c, `${c.case_id} 缺少字段 ${key}`);
    }
    assert.ok(!seen.has(c.case_id), `case_id 重复：${c.case_id}`);
    seen.add(c.case_id);
    assert.ok(VERDICTS.includes(c.expected_verdict), `${c.case_id} 结论不在四态词表：${c.expected_verdict}`);
    assert.ok(Array.isArray(c.expected_basis) && c.expected_basis.length > 0, `${c.case_id} 缺依据条款号`);
    for (const b of c.expected_basis) {
      assert.ok(ALLOWED_BASIS.has(b), `${c.case_id} 依据不在词表内：${b}`);
    }
    assert.equal(typeof c.is_negative, 'boolean', `${c.case_id} is_negative 必须是布尔`);
    assert.equal(typeof c.conflict_flag, 'boolean', `${c.case_id} conflict_flag 必须是布尔`);
    assert.equal(c.annotation_source, 'manual', `${c.case_id} 标注来源必须是 manual（人工标注），不得由生成器产出`);
    assert.ok(typeof c.note === 'string' && c.note.length > 0, `${c.case_id} 缺 note（样例意图要能被人读懂）`);
  }
});

test('负样本占比 ≥ 50%（全量与通过判定集分别计算）', () => {
  const negAll = cases.filter((c) => c.is_negative).length;
  assert.ok(negAll / cases.length >= 0.5, `全量负样本占比 ${(negAll / cases.length * 100).toFixed(1)}% < 50%`);
  const passing = cases.filter((c) => !c.conflict_flag);
  assert.ok(passing.length >= 60, `通过判定集只有 ${passing.length} 条 < 60 条`);
  const negPassing = passing.filter((c) => c.is_negative).length;
  assert.ok(
    negPassing / passing.length >= 0.5,
    `通过判定集负样本占比 ${(negPassing / passing.length * 100).toFixed(1)}% < 50%`,
  );
});

test('双人独立标注：冲突样例已标记且不计入通过判定集', () => {
  const roles = new Set(['医保办对账岗', '财务科结算岗']);
  for (const c of cases) {
    const a = c.annotator;
    assert.ok(roles.has(a.primary) && roles.has(a.secondary), `${c.case_id} 标注人角色不对`);
    assert.notEqual(a.primary, a.secondary, `${c.case_id} 双人标注必须来自两个不同岗位`);
    assert.ok(VERDICTS.includes(a.primary_verdict), `${c.case_id} primary_verdict 不在四态词表`);
    assert.ok(VERDICTS.includes(a.secondary_verdict), `${c.case_id} secondary_verdict 不在四态词表`);
    assert.equal(
      a.agreement,
      a.primary_verdict === a.secondary_verdict,
      `${c.case_id} agreement 与两人的结论是否一致对不上`,
    );
    assert.equal(a.agreement, !c.conflict_flag, `${c.case_id} agreement 与 conflict_flag 对不上`);
  }
  const conflicts = cases.filter((c) => c.conflict_flag);
  assert.ok(conflicts.length > 0, '夹具里必须留出双人标注冲突样例，否则「双人标注」只是一句口号');
  for (const c of conflicts) {
    assert.ok(c.note.includes('复核'), `${c.case_id} 冲突样例必须写明复核结论与去向`);
  }
});

test('组成：每个负样本类别都达到配额', () => {
  const counts = {};
  for (const c of cases) counts[c.category] = (counts[c.category] ?? 0) + 1;
  for (const [category, min] of Object.entries(CATEGORY_MINIMUMS)) {
    assert.ok(
      (counts[category] ?? 0) >= min,
      `类别 ${category} 只有 ${counts[category] ?? 0} 条，少于配额 ${min}`,
    );
  }
});

test('组成：第十九条六情形各至少 2 次，且枚举以官方原文为准', () => {
  const hits = new Map();
  for (const c of cases) {
    const code = c.input.refuse.reason_code;
    if (code === null) continue;
    hits.set(code, (hits.get(code) ?? 0) + 1);
  }
  for (const code of refuseCodes) {
    assert.ok((hits.get(code) ?? 0) >= 2, `第十九条情形 ${code} 只出现 ${hits.get(code) ?? 0} 次，至少 2 次`);
  }
  // 非法情形码只允许出现在 refuse_invalid_code 类别里，且必须判不可判定
  for (const c of cases) {
    const code = c.input.refuse.reason_code;
    if (code === null || refuseCodes.has(code)) continue;
    assert.equal(c.category, 'refuse_invalid_code', `${c.case_id} 非法情形码 ${code} 必须在 refuse_invalid_code 类别`);
    assert.equal(c.expected_verdict, '不可判定', `${c.case_id} 非法情形码必须判不可判定，不得放行`);
  }
  // 命中第十九条的样例必须留痕；未留痕的样例不得命中
  for (const c of cases) {
    const evidence = c.input.refuse.evidence;
    if (c.expected_verdict === '命中第十九条') {
      assert.ok(evidence.length > 0, `${c.case_id} 判命中第十九条却没有任何留痕证据`);
    }
    if (c.category === 'refuse_unmarked') {
      assert.equal(evidence.length, 0, `${c.case_id} 标为未留痕却带了证据`);
      assert.notEqual(c.expected_verdict, '命中第十九条', `${c.case_id} 未留痕不得命中第十九条`);
    }
  }
});

test('样例输入：实体键、金额单位与 14 类费用', () => {
  for (const c of cases) {
    const rec = c.input.record;
    assert.ok(rec, `${c.case_id} 缺 input.record`);
    assert.ok(Number.isInteger(rec.source_line_no) && rec.source_line_no > 0, `${c.case_id} source_line_no 必须是正整数`);
    for (const field of ['original_amount', 'waiver_amount', 'payable_amount']) {
      const v = rec[field];
      assert.ok(v === null || Number.isInteger(v), `${c.case_id} ${field} 必须是整数「分」或 null（缺失），收到 ${v}`);
    }
    const classes = c.input.charge_classes;
    assert.ok(classes, `${c.case_id} 缺 input.charge_classes`);
    assert.deepEqual(Object.keys(classes).sort(), [...CHARGE_CLASSES].sort(), `${c.case_id} 14 类费用名称或顺序不对`);
    for (const [name, v] of Object.entries(classes)) {
      assert.ok(v === null || Number.isInteger(v), `${c.case_id} 类目 ${name} 必须是整数「分」或 null，收到 ${v}`);
    }
    const pb = c.input.payment_breakdown;
    for (const key of ['医保统筹基金支付', '补充医疗保险支付', '医疗救助支付', '个人负担', '其他支付', '个人支付', '金额合计']) {
      assert.ok(key in pb, `${c.case_id} 缺结算分项 ${key}`);
    }
    if (rec.catalog_version !== null) {
      assert.ok(
        statSync(join(CATALOG_DIR, `${rec.catalog_version}.json`)).isFile(),
        `${c.case_id} 引用的互认目录版本 ${rec.catalog_version} 没有快照`,
      );
    }
  }
});

test('依据条款号在 docs/basis/ 有逐条摘录', () => {
  const cited = new Set();
  for (const c of cases) for (const b of c.expected_basis) cited.add(b);
  for (const b of cited) {
    if (!b.startsWith('国卫医发〔2022〕6号')) continue;
    const clause = b.replace('国卫医发〔2022〕6号 ', '');
    assert.ok(basisText.includes(clause), `依据 ${b} 在 docs/basis/ 摘录里找不到对应条款原文`);
  }
  // 本项目依赖的 8 个条款必须都有摘录
  for (const clause of ['第十三条', '第十五条', '第十八条', '第十九条', '第二十八条', '第二十九条', '第三十二条', '第三十四条']) {
    assert.ok(basisText.includes(clause), `docs/basis/ 缺 ${clause} 的原文摘录`);
  }
});

test('数据集隔离：tests/stress/ 不参与通过判定', () => {
  // 1) 任何参与通过判定的用例都不得引用 stress 目录
  const testFiles = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === 'stress') continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.test\.(mjs|cjs|js|ts)$/.test(entry)) testFiles.push(full);
    }
  };
  walk(join(ROOT, 'tests'));
  for (const file of testFiles) {
    if (file === fileURLToPath(import.meta.url)) continue; // 本文件自身含 'stress' 字样
    const text = readFileSync(file, 'utf8');
    assert.ok(
      !/tests\/stress|["'`]\.\/stress|["'`]\.\.\/stress/.test(text),
      `${relative(ROOT, file)} 引用了 tests/stress/：生成数据不得参与通过判定`,
    );
  }
  // 2) 金标准样例本身不得引用 stress 里的文件
  for (const line of rawLines) {
    assert.ok(!/stress/.test(line), '金标准样例不得引用 tests/stress/ 下的文件');
  }
  // 3) stress 目录必须存在且写明隔离纪律
  const stressReadme = readFileSync(join(ROOT, 'tests', 'stress', 'README.md'), 'utf8');
  assert.ok(stressReadme.includes('不参与通过判定'), 'tests/stress/README.md 必须写明「不参与通过判定」');
});
