/**
 * 判定内核⑥：14 类费用合计校验（R6）的单测。
 *
 * 本模块守五件事：
 *   1. **14 类求和 = 分类金额合计**（容差 0.01 元）—— 差 0.005 元在容差内（算平），
 *      差 0.02 元超容差（算不平）；容差用错会把「差一分钱」翻成「有差异」。
 *   2. **缺失 ≠ 零** —— 某一类没报，一律判「不可判定」并**指名缺哪一类**，绝不按 0
 *      补齐后判「平」。金标准 GOLD-0058 就是这一条：14 类里「检查」是空的，求和
 *      恰好等于合计，正确结论仍是「不可判定」。
 *   3. **金额为 0 与未报结论不同** —— 0 参与求和，null 不参与。
 *   4. **14 类之外的类目名要指名** —— 认不出的类目其金额没进求和，这时报「不平」
 *      是冤枉本院，报「平」是漏放，只能判「不可判定」并点出那个类目名。
 *   5. **类目名称与顺序取自单一真源** —— `charge-classes.ts` 一张表管到出站报文、
 *      导出表与判定内核三边，别处不再各写一份。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  CHARGE_CLASSES,
  CHARGE_CLASS_ALIASES,
  CHARGE_CLASS_LABELS,
  buildChargeClassIndex,
  formatChargeClassAmounts,
  isChargeClass,
  normalizeChargeClassKey,
  resolveChargeClassKey,
} from '../../src/rules/charge-classes.ts';
import { formatYuan } from '../../src/rules/money.ts';
import {
  AMOUNTS_BASIS_CLAUSES,
  AMOUNTS_BASIS_EXCERPT,
  AMOUNTS_BASIS_FIELD,
  AMOUNTS_BASIS_REQUIRED,
  AMOUNTS_ERROR_CODES,
  AMOUNTS_ERROR_CODE_VALUES,
  CHARGE_AMOUNTS_STATUSES,
  assessChargeAmounts,
  resolveChargeClasses,
  summarizeChargeAmounts,
  type ChargeAmountsInput,
} from '../../src/rules/reconcile.ts';

/** 构造一份 14 类金额表（单位：分）。默认只给「诊察」一笔，其余类目为 0。 */
function classes(patch: Record<string, number | null> = {}): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const cls of CHARGE_CLASSES) out[cls] = 0;
  out.诊察 = 2000;
  return { ...out, ...patch };
}

function amounts(patch: Partial<ChargeAmountsInput> = {}) {
  return assessChargeAmounts({ charge_classes: classes(), charge_total: 2000, ...patch });
}

/* ------------------------------------------------------------------ *
 * 任务书点名的五例
 * ------------------------------------------------------------------ */

test('14 类求和 = 分类金额合计 → 判「一致」', () => {
  const assessment = amounts();
  assert.equal(assessment.status, 'balanced');
  assert.equal(assessment.verdict, 'consistent');
  assert.equal(assessment.rule, null);
  assert.equal(assessment.error_code, null);
  assert.deepEqual(assessment.error_codes, []);
  assert.equal(assessment.sum_cents, 2000);
  assert.equal(assessment.total_cents, 2000);
  assert.equal(assessment.diff_cents, 0);
  assert.deepEqual(assessment.missing_classes, []);
  assert.deepEqual(assessment.basis_clauses, [...AMOUNTS_BASIS_CLAUSES]);
});

test('14 类求和 ≠ 分类金额合计 → 判「有差异」，指名差额', () => {
  // 14 类求和 2000 分，分类金额合计 4000 分 → 差 20.00 元
  const assessment = amounts({ charge_total: 4000 });
  assert.equal(assessment.status, 'unbalanced');
  assert.equal(assessment.verdict, 'difference');
  assert.equal(assessment.rule, 'R6');
  assert.deepEqual(assessment.error_codes, [AMOUNTS_ERROR_CODES.sumMismatch]);
  assert.match(assessment.reasons.join('；'), /14 类费用求和 20\.00/);
  assert.match(assessment.reasons.join('；'), /分类金额合计 40\.00/);
  assert.match(assessment.reasons.join('；'), /差 20\.00 元/);
  assert.equal(assessment.diff_cents, -2000);
});

test('缺 3 类 → 判「不可判定」，逐类指名（不得按 0 补齐）', () => {
  const table = classes();
  delete table.检查;
  delete table.化验;
  delete table.西药;
  const assessment = assessChargeAmounts({ charge_classes: table, charge_total: 2000 });

  assert.equal(assessment.status, 'undetermined');
  assert.equal(assessment.verdict, 'undetermined');
  assert.equal(assessment.rule, null);
  assert.deepEqual(assessment.error_codes, [AMOUNTS_ERROR_CODES.classMissing]);
  assert.deepEqual(
    assessment.missing_classes.map((m) => m.key),
    ['检查', '化验', '西药'],
  );
  const text = assessment.reasons.join('；');
  assert.match(text, /未报/);
  assert.match(text, /检查/);
  assert.match(text, /化验/);
  assert.match(text, /西药/);
  // 关键：求和根本没算出来，不允许给出一个「看起来平了」的合计。
  assert.equal(assessment.sum_cents, null);
});

test('差 0.005 元在容差内 → 判「一致」', () => {
  // 求和 2000 分，合计 2000.5 分（差 0.5 分 = 0.005 元）→ 容差内，算平。
  const assessment = amounts({ charge_total: 2000.5 });
  assert.equal(assessment.status, 'balanced');
  assert.equal(assessment.verdict, 'consistent');
  assert.equal(assessment.error_code, null);
  assert.equal(Math.abs(assessment.diff_cents as number), 0.5);
});

test('差 0.02 元超容差 → 判「有差异」', () => {
  // 求和 2000 分，合计 2002 分（差 2 分 = 0.02 元）→ 超容差。
  const assessment = amounts({ charge_total: 2002 });
  assert.equal(assessment.status, 'unbalanced');
  assert.equal(assessment.verdict, 'difference');
  assert.equal(assessment.rule, 'R6');
  assert.match(assessment.reasons.join('；'), /差 0\.02 元/);
});

/* ------------------------------------------------------------------ *
 * 缺失 ≠ 零（本模块最要紧的一条）
 * ------------------------------------------------------------------ */

test('缺失类目即使求和恰好等于合计，也不得判一致', () => {
  // GOLD-0058 的形状：「检查」是空的，其余 13 类求和恰好等于分类金额合计。
  // 按 0 补齐会判「通过」——报缺被当成合规；正确结论是「不可判定」。
  const table = classes({ 检查: null });
  const assessment = assessChargeAmounts({ charge_classes: table, charge_total: 2000 });
  assert.equal(assessment.status, 'undetermined');
  assert.equal(assessment.verdict, 'undetermined');
  assert.deepEqual(assessment.error_codes, [AMOUNTS_ERROR_CODES.classMissing]);
  assert.deepEqual(
    assessment.missing_classes.map((m) => m.key),
    ['检查'],
  );
  assert.equal(assessment.sum_cents, null);
});

test('金额为 0 与未报，结论必须不同', () => {
  const zero = assessChargeAmounts({ charge_classes: classes({ 检查: 0 }), charge_total: 2000 });
  assert.equal(zero.status, 'balanced');
  assert.deepEqual(zero.missing_classes, []);

  const missing = assessChargeAmounts({ charge_classes: classes({ 检查: null }), charge_total: 2000 });
  assert.equal(missing.status, 'undetermined');
  assert.equal(missing.missing_classes.length, 1);
});

test('整块未取到 → 判「不可判定」（不得按全 0 求和后判平）', () => {
  for (const raw of [null, undefined, 'not-an-object' as unknown as Record<string, number>]) {
    const assessment = assessChargeAmounts({ charge_classes: raw, charge_total: 0 });
    assert.equal(assessment.status, 'undetermined');
    assert.deepEqual(assessment.error_codes, [AMOUNTS_ERROR_CODES.amountsMissing]);
    assert.equal(assessment.sum_cents, null);
  }
});

test('分类金额合计缺失 → 判「不可判定」并指名', () => {
  const assessment = assessChargeAmounts({ charge_classes: classes(), charge_total: null });
  assert.equal(assessment.status, 'undetermined');
  assert.deepEqual(assessment.error_codes, [AMOUNTS_ERROR_CODES.totalMissing]);
  assert.match(assessment.reasons.join('；'), /分类金额合计未取到/);
});

test('缺类目与缺合计同时出现 → 两个错误码都在，不压成一个', () => {
  const table = classes({ 检查: null });
  const assessment = assessChargeAmounts({ charge_classes: table, charge_total: null });
  assert.equal(assessment.status, 'undetermined');
  assert.deepEqual(assessment.error_codes, [
    AMOUNTS_ERROR_CODES.classMissing,
    AMOUNTS_ERROR_CODES.totalMissing,
  ]);
  assert.equal(assessment.error_code, AMOUNTS_ERROR_CODES.classMissing);
});

test('非数值金额按未报处理（不当 0 用）', () => {
  const table = classes({ 检查: '120.00' as unknown as number });
  const assessment = assessChargeAmounts({ charge_classes: table, charge_total: 2000 });
  assert.equal(assessment.status, 'undetermined');
  assert.deepEqual(assessment.error_codes, [AMOUNTS_ERROR_CODES.classMissing]);
  assert.deepEqual(
    assessment.missing_classes.map((m) => m.key),
    ['检查'],
  );
});

/* ------------------------------------------------------------------ *
 * 14 类之外的类目名
 * ------------------------------------------------------------------ */

test('入站出现 14 类之外的类目 → 判「不可判定」并指名该类目名', () => {
  const table = classes({ 特殊检查: 500 } as Record<string, number>);
  const assessment = assessChargeAmounts({ charge_classes: table, charge_total: 2500 });
  assert.equal(assessment.status, 'undetermined');
  assert.deepEqual(assessment.error_codes, [AMOUNTS_ERROR_CODES.classUnrecognized]);
  assert.deepEqual(assessment.unrecognized_classes, ['特殊检查']);
  assert.match(assessment.reasons.join('；'), /特殊检查/);
  // 认不出的类目不进求和，因此不得报「不平」——那会冤枉本院。
  assert.notEqual(assessment.status, 'unbalanced');
});

/* ------------------------------------------------------------------ *
 * 入站列名解析
 * ------------------------------------------------------------------ */

test('入站列名别名映射到规范类目（检查费 / 检验费 / 诊查费）', () => {
  // 14 类全部用「结算清单列名 + 别名」写法给齐，只换名字不换语义。
  const assessment = assessChargeAmounts({
    charge_classes: {
      床位费: 0,
      诊查费: 2000,
      检查费: 0,
      检验费: 0,
      治疗费: 0,
      手术费: 0,
      护理费: 0,
      材料费: 0,
      西药费: 0,
      中药饮片费: 0,
      中成药费: 0,
      一般诊疗费: 0,
      挂号费: 0,
      其他费: 0,
    },
    charge_total: 2000,
  });
  assert.equal(assessment.status, 'balanced');
  assert.equal(assessment.classes.诊察, 2000);
  assert.equal(assessment.classes.化验, 0);
  assert.equal(assessment.classes.卫生材料, 0);
  assert.deepEqual(assessment.unrecognized_classes, []);
  assert.deepEqual(assessment.missing_classes, []);
});

test('规范类目名与结算清单列名解析到同一类', () => {
  assert.equal(resolveChargeClassKey('检查'), '检查');
  assert.equal(resolveChargeClassKey('检查费'), '检查');
  assert.equal(resolveChargeClassKey(' 检查费 '), '检查');
  assert.equal(resolveChargeClassKey('检验费'), '化验');
  assert.equal(resolveChargeClassKey('不存在'), null);
  assert.equal(normalizeChargeClassKey('　检查费 '), '检查费');
});

test('同一类出现多列 → 取第一列（入站顺序即优先级）', () => {
  const { values, missing } = resolveChargeClasses({ 诊察费: 2000, 诊察: 3000 });
  assert.equal(values.诊察, 2000);
  assert.equal(missing.length, 13); // 其余 13 类未报
});

test('类目索引覆盖全部 14 类及其列名', () => {
  const index = buildChargeClassIndex();
  for (const cls of CHARGE_CLASSES) {
    assert.equal(index.get(normalizeChargeClassKey(cls)), cls, `规范类目名失配：${cls}`);
    assert.equal(index.get(normalizeChargeClassKey(CHARGE_CLASS_LABELS[cls])), cls, `列名失配：${cls}`);
    for (const alias of CHARGE_CLASS_ALIASES[cls]) {
      assert.equal(index.get(normalizeChargeClassKey(alias)), cls, `别名失配：${alias}`);
    }
  }
});

/* ------------------------------------------------------------------ *
 * 单一真源与词表
 * ------------------------------------------------------------------ */

test('14 类名称与顺序取自单一真源（14 类、顺序固定）', () => {
  assert.equal(CHARGE_CLASSES.length, 14);
  assert.deepEqual(
    [...CHARGE_CLASSES],
    [
      '床位',
      '诊察',
      '检查',
      '化验',
      '治疗',
      '手术',
      '护理',
      '卫生材料',
      '西药',
      '中药饮片',
      '中成药',
      '一般诊疗',
      '挂号',
      '其他',
    ],
  );
  for (const cls of CHARGE_CLASSES) assert.ok(isChargeClass(cls));
  // 别名表必须覆盖 14 类，否则新增类目会被漏掉。
  assert.deepEqual(Object.keys(CHARGE_CLASS_ALIASES).sort(), [...CHARGE_CLASSES].sort());
});

test('逐类明细按固定顺序输出，未报写「未报」而不是 0.00', () => {
  const table = classes({ 检查: null });
  const assessment = assessChargeAmounts({ charge_classes: table, charge_total: 2000 });
  assert.equal(assessment.class_breakdown.length, 14);
  assert.match(assessment.class_breakdown[2], /^检查费 未报$/);
  assert.match(assessment.class_breakdown[0], /^床位费 0\.00$/);
  // 格式化器与判定内核用的是同一个（出站报文 / 导出表 / 规则层三边一致）。
  assert.deepEqual(
    formatChargeClassAmounts(assessment.classes, formatYuan),
    assessment.class_breakdown,
  );
});

test('状态词表与错误码词表固定，无自由文本', () => {
  assert.deepEqual([...CHARGE_AMOUNTS_STATUSES], ['balanced', 'unbalanced', 'undetermined']);
  assert.deepEqual([...AMOUNTS_ERROR_CODE_VALUES].sort(), [
    'charge_amounts_missing',
    'charge_class_missing',
    'charge_class_sum_mismatch',
    'charge_class_unrecognized',
    'charge_total_missing',
  ]);
});

test('依据条款号固定（口径 §1 + 必填 §3），缺类目时两条都要举', () => {
  assert.equal(AMOUNTS_BASIS_FIELD, '医保结算清单字段规范 §1');
  assert.equal(AMOUNTS_BASIS_REQUIRED, '医保结算清单字段规范 §3');
  assert.deepEqual([...AMOUNTS_BASIS_CLAUSES], [AMOUNTS_BASIS_REQUIRED, AMOUNTS_BASIS_FIELD]);

  const missing = assessChargeAmounts({ charge_classes: classes({ 检查: null }), charge_total: 2000 });
  assert.deepEqual(missing.basis_clauses, [...AMOUNTS_BASIS_CLAUSES]);
  assert.match(missing.basis_excerpt, /14 类费用/);
  assert.match(missing.basis_excerpt, /有则必填，无则空项/);
});

test('调试摘要带错误码前缀', () => {
  const assessment = amounts({ charge_total: 4000 });
  assert.match(summarizeChargeAmounts(assessment), /^\[charge_class_sum_mismatch\]\[unbalanced\]/);
});

/* ------------------------------------------------------------------ *
 * 金标准对拍
 * ------------------------------------------------------------------ */

test('金标准 GOLD-0058（14 类缺「检查」）→ 不可判定并指名「检查」', () => {
  const rows = readFileSync('tests/gold/cases.jsonl', 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));

  const target = rows.find((row) => row.case_id === 'GOLD-0058');
  assert.ok(target, '金标准里应有 GOLD-0058');
  assert.equal(target.expected_verdict, '不可判定');

  const assessment = assessChargeAmounts({
    charge_classes: target.input.charge_classes,
    charge_total: target.input.charge_total,
  });
  assert.equal(assessment.verdict, 'undetermined');
  assert.deepEqual(
    assessment.missing_classes.map((m) => m.key),
    ['检查'],
  );
  // 人工标注援引的依据（§3 + §1）必须被本模块的依据覆盖。
  for (const clause of target.expected_basis) {
    assert.ok(assessment.basis_clauses.includes(clause), `依据未覆盖：${clause}`);
  }
});

test('金标准其余样例的 14 类求和与合计逐条相等', () => {
  const rows = readFileSync('tests/gold/cases.jsonl', 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));

  const judged = rows.filter((row) => row.conflict_flag !== true);
  const assessments = judged.map((row) =>
    assessChargeAmounts({
      charge_classes: row.input.charge_classes,
      charge_total: row.input.charge_total,
    }),
  );

  // 62 条通过判定集：61 条求和相等，1 条（GOLD-0058）缺类目不可判定。
  assert.equal(assessments.length, 62);
  const balanced = assessments.filter((a) => a.status === 'balanced');
  const undetermined = assessments.filter((a) => a.status === 'undetermined');
  const unbalanced = assessments.filter((a) => a.status === 'unbalanced');
  assert.equal(balanced.length, 61);
  assert.equal(undetermined.length, 1);
  assert.equal(unbalanced.length, 0);
  // 人工标注为「一致」的样例，本模块不得判不平（误报为 0）。
  const falseAlarms = judged.filter(
    (row, i) => row.expected_verdict === '一致' && assessments[i].status !== 'balanced',
  );
  assert.deepEqual(
    falseAlarms.map((row) => row.case_id),
    [],
  );
});
