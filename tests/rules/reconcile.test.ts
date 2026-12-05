/**
 * 判定内核⑤：减免后个人负担勾稽恒等式（R5）的单测。
 *
 * 本模块守四件事：
 *   1. **两式各自独立成立才算通过** —— 式一（金额合计 = 三项基金支付 + 个人负担）与
 *      式二（个人负担 = 其他支付 + 个人支付）必须都平；只验第一式会漏掉
 *      「四项之和对了、但个人负担内部不平」这类单据。
 *   2. **不平要说清是哪一式不平、差多少** —— 差 0.01 元在容差内（算平），
 *      差 0.02 元超容差（算不平）；容差用错会把「差一分钱」翻成「有差异」。
 *   3. **缺失 ≠ 零** —— 分项整块没取到、某一项没报，一律判「不可判定」并指名，
 *      绝不按 0 补齐后判「平」；金额为 0 与为空的结论必须不同。
 *   4. **映射缺失 ≠ 金额未报** —— 入站列名映射不到恒等式项时，指名的说法要能让人
 *      分清「该补列名映射」还是「该催 HIS 补这一列」。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  assessReconcile,
  buildReconcileAliasIndex,
  describeBreakdown,
  findReconcileItem,
  normalizeReconcileKey,
  RECONCILE_BASIS,
  RECONCILE_BASIS_CLAUSES,
  RECONCILE_BASIS_EXCERPT,
  RECONCILE_BASIS_FIELD,
  RECONCILE_ERROR_CODES,
  RECONCILE_ERROR_CODE_VALUES,
  RECONCILE_ITEMS,
  RECONCILE_STATUSES,
  resolvePaymentBreakdown,
  summarizeReconcile,
  type ReconcileInput,
} from '../../src/rules/reconcile.ts';

/** 构造一份结算分项（单位：分）。默认是一张两式都平的干净单子。 */
function breakdown(patch: Record<string, number | null> = {}): Record<string, number | null> {
  return {
    金额合计: 10000,
    医保统筹基金支付: 6000,
    补充医疗保险支付: 0,
    医疗救助支付: 0,
    个人负担: 4000,
    其他支付: 0,
    个人支付: 4000,
    ...patch,
  };
}

function reconcile(patch: Partial<ReconcileInput> = {}) {
  return assessReconcile({ payment_breakdown: breakdown(), ...patch });
}

/* ------------------------------------------------------------------ *
 * 恒等式本身
 * ------------------------------------------------------------------ */

test('两式都平 → 判「一致」（勾稽通过）', () => {
  const assessment = reconcile();
  assert.equal(assessment.status, 'balanced');
  assert.equal(assessment.verdict, 'consistent');
  assert.equal(assessment.rule, null);
  assert.equal(assessment.error_code, null);
  assert.deepEqual(assessment.error_codes, []);
  assert.deepEqual(assessment.failed_identities, []);
  assert.equal(assessment.total_identity?.balanced, true);
  assert.equal(assessment.personal_identity?.balanced, true);
  assert.deepEqual(assessment.basis_clauses, [...RECONCILE_BASIS_CLAUSES]);
});

test('式一不平 → 判「有差异」，指名差多少', () => {
  // 金额合计 10000 ≠ 统筹 6000 + 个人负担 3000（差 10.00 元）
  const assessment = reconcile({
    payment_breakdown: breakdown({ 个人负担: 3000, 个人支付: 3000 }),
  });
  assert.equal(assessment.status, 'unbalanced');
  assert.equal(assessment.verdict, 'difference');
  assert.equal(assessment.rule, 'R5');
  assert.deepEqual(assessment.failed_identities, ['式一']);
  assert.deepEqual(assessment.error_codes, [RECONCILE_ERROR_CODES.totalMismatch]);
  assert.match(assessment.reasons.join('；'), /第一式不平/);
  assert.match(assessment.reasons.join('；'), /差 10\.00 元/);
});

test('式二不平 → 判「有差异」（金额合计对得上，但个人负担内部不平）', () => {
  // 金额合计 10000 = 统筹 6000 + 个人负担 4000 → 式一平；
  // 个人负担 4000 ≠ 其他支付 2000 + 个人支付 1000 → 式二不平
  const assessment = reconcile({
    payment_breakdown: breakdown({ 其他支付: 2000, 个人支付: 1000 }),
  });
  assert.equal(assessment.status, 'unbalanced');
  assert.equal(assessment.verdict, 'difference');
  assert.deepEqual(assessment.failed_identities, ['式二']);
  assert.deepEqual(assessment.error_codes, [RECONCILE_ERROR_CODES.personalBurdenMismatch]);
  assert.match(assessment.reasons.join('；'), /第二式不平/);
});

test('第一式平但第二式不平 → 仍判「有差异」（只验第一式会漏掉这条）', () => {
  const assessment = reconcile({
    payment_breakdown: breakdown({
      医保统筹基金支付: 0,
      个人负担: 5000,
      其他支付: 2000,
      个人支付: 2000,
      金额合计: 5000,
    }),
  });
  // 前置断言：式一确实平。
  assert.equal(assessment.total_identity?.balanced, true);
  assert.equal(assessment.total_identity?.diff_cents, 0);
  // 但式二不平 → 整条判不平。
  assert.equal(assessment.status, 'unbalanced');
  assert.equal(assessment.verdict, 'difference');
  assert.deepEqual(assessment.failed_identities, ['式二']);
});

test('两式同时不平 → 逐式列出两个错误码与两个差额', () => {
  const assessment = reconcile({
    payment_breakdown: breakdown({
      金额合计: 10000,
      医保统筹基金支付: 5000,
      个人负担: 4000,
      其他支付: 1000,
      个人支付: 1000,
    }),
  });
  assert.equal(assessment.status, 'unbalanced');
  assert.deepEqual(assessment.failed_identities, ['式一', '式二']);
  assert.deepEqual(assessment.error_codes, [
    RECONCILE_ERROR_CODES.totalMismatch,
    RECONCILE_ERROR_CODES.personalBurdenMismatch,
  ]);
  assert.equal(assessment.error_code, RECONCILE_ERROR_CODES.totalMismatch);
  assert.equal(assessment.reasons.length, 2);
});

/* ------------------------------------------------------------------ *
 * 容差边界
 * ------------------------------------------------------------------ */

test('容差边界：差 0.01 元（1 分）在容差内 → 判平', () => {
  const assessment = reconcile({
    payment_breakdown: breakdown({
      金额合计: 10000,
      医保统筹基金支付: 6000,
      个人负担: 4001,
      个人支付: 4001,
    }),
  });
  assert.equal(assessment.total_identity?.diff_cents, -1);
  assert.equal(assessment.total_identity?.balanced, true);
  assert.equal(assessment.status, 'balanced');
});

test('容差边界：差 0.02 元（2 分）超容差 → 判不平', () => {
  const assessment = reconcile({
    payment_breakdown: breakdown({
      金额合计: 10000,
      医保统筹基金支付: 6000,
      个人负担: 3998,
      个人支付: 3998,
    }),
  });
  assert.equal(assessment.total_identity?.diff_cents, 2);
  assert.equal(assessment.status, 'unbalanced');
  assert.match(assessment.reasons.join('；'), /差 0\.02 元/);
});

test('容差边界：第二式差 0.02 元同样超容差 → 判不平', () => {
  const assessment = reconcile({
    payment_breakdown: breakdown({ 其他支付: 0, 个人支付: 3998 }),
  });
  assert.equal(assessment.personal_identity?.diff_cents, 2);
  assert.equal(assessment.status, 'unbalanced');
  assert.deepEqual(assessment.failed_identities, ['式二']);
});

/* ------------------------------------------------------------------ *
 * 缺失 ≠ 零
 * ------------------------------------------------------------------ */

test('结算分项整块未取到 → 判「不可判定」并指名，不按 0 算', () => {
  const assessment = reconcile({ payment_breakdown: null });
  assert.equal(assessment.status, 'undetermined');
  assert.equal(assessment.verdict, 'undetermined');
  assert.equal(assessment.rule, null);
  assert.equal(assessment.error_code, RECONCILE_ERROR_CODES.breakdownMissing);
  assert.match(assessment.reasons.join('；'), /结算分项未取到/);
});

test('某一项未报（值为空）→ 判「不可判定」并指名缺哪一项', () => {
  const assessment = reconcile({
    payment_breakdown: breakdown({ 医疗救助支付: null }),
  });
  assert.equal(assessment.status, 'undetermined');
  assert.equal(assessment.error_code, RECONCILE_ERROR_CODES.itemMissing);
  assert.match(assessment.reasons.join('；'), /医疗救助支付/);
  assert.match(assessment.reasons.join('；'), /缺失不等于 0/);
  assert.deepEqual(assessment.missing_items.map((m) => m.label), ['医疗救助支付']);
});

test('金额为 0 与为空的结论必须不同：0 参与勾稽、null 不参与', () => {
  const zero = reconcile({ payment_breakdown: breakdown({ 医疗救助支付: 0 }) });
  const absent = reconcile({ payment_breakdown: breakdown({ 医疗救助支付: null }) });
  assert.equal(zero.status, 'balanced');
  assert.equal(zero.verdict, 'consistent');
  assert.equal(absent.status, 'undetermined');
  assert.equal(absent.verdict, 'undetermined');
  assert.notEqual(zero.verdict, absent.verdict);
});

/* ------------------------------------------------------------------ *
 * 取值映射
 * ------------------------------------------------------------------ */

test('别名映射：结算清单口径与英文键都能映射到同一项', () => {
  const resolution = resolvePaymentBreakdown({
    金额合计: 10000,
    统筹基金支付: 6000,
    补充医疗保险: 0,
    医疗救助: 0,
    个人负担: 4000,
    其他支付: 0,
    个人支付: 4000,
  });
  assert.equal(resolution.ok, true);
  assert.equal(resolution.values.fund_payment, 6000);
  assert.equal(resolution.values.supplementary_insurance, 0);
  assert.equal(resolution.values.medical_aid, 0);
  assert.deepEqual(resolution.missing, []);
});

test('英文键映射：厂商接口直吐英文字段名也能对上恒等式项', () => {
  const resolution = resolvePaymentBreakdown({
    total_amount: 10000,
    fund_payment: 6000,
    supplementary_insurance_payment: 0,
    medical_aid_payment: 0,
    personal_burden: 4000,
    other_payment: 0,
    personal_payment: 4000,
  });
  assert.equal(resolution.ok, true);
  assert.equal(resolution.values.total_amount, 10000);
  assert.equal(resolution.values.personal_burden, 4000);
});

test('映射缺失 → 判「不可判定」并点名「映射缺失」，同时列出认不出的列', () => {
  const assessment = reconcile({
    payment_breakdown: {
      金额合计: 10000,
      医保统筹基金支付: 6000,
      补充医疗保险支付: 0,
      // 医疗救助支付这一列没给（映射不到）
      个人负担: 4000,
      其他支付: 0,
      个人支付: 4000,
      医保个账支付: 1234, // 认不出的列
      结算方式: '职工医保',
    },
  });
  assert.equal(assessment.status, 'undetermined');
  assert.equal(assessment.error_code, RECONCILE_ERROR_CODES.itemMissing);
  assert.match(assessment.reasons.join('；'), /映射缺失/);
  assert.match(assessment.reasons.join('；'), /医疗救助支付/);
  assert.ok(assessment.unrecognized_columns.includes('结算方式'));
});

test('入站多带几列认不出的列，不影响勾稽结论', () => {
  const assessment = reconcile({
    payment_breakdown: {
      ...breakdown(),
      结算方式: '职工医保',
      备注: '脱敏样例',
    },
  });
  assert.equal(assessment.status, 'balanced');
  assert.deepEqual(assessment.unrecognized_columns.sort(), ['备注', '结算方式']);
});

test('别名表：归一化后不区分大小写、空白与全角空格', () => {
  const index = buildReconcileAliasIndex();
  assert.equal(index.get(normalizeReconcileKey('医保统筹基金支付')), 'fund_payment');
  assert.equal(index.get(normalizeReconcileKey(' 医保统筹基金支付 ')), 'fund_payment');
  assert.equal(index.get(normalizeReconcileKey('　医保统筹基金支付　')), 'fund_payment');
  assert.equal(index.get(normalizeReconcileKey('TOTAL_AMOUNT')), 'total_amount');
  // 不同的项不得撞成同一个键。
  assert.notEqual(index.get(normalizeReconcileKey('个人负担')), index.get(normalizeReconcileKey('个人支付')));
  assert.notEqual(index.get(normalizeReconcileKey('其他支付')), index.get(normalizeReconcileKey('个人支付')));
  assert.notEqual(index.get(normalizeReconcileKey('医保统筹基金支付')), index.get(normalizeReconcileKey('个人负担')));
});

test('映射缺失与「金额未报」要分得开：金额未报时不提映射缺失', () => {
  const resolution = resolvePaymentBreakdown(breakdown({ 个人负担: null }));
  assert.equal(resolution.ok, false);
  assert.match(resolution.reason as string, /未报/);
  assert.doesNotMatch(resolution.reason as string, /映射缺失/);
});

/* ------------------------------------------------------------------ *
 * 词表与依据
 * ------------------------------------------------------------------ */

test('状态词表固定，无自由文本', () => {
  assert.deepEqual([...RECONCILE_STATUSES], ['balanced', 'unbalanced', 'undetermined']);
});

test('错误码词表固定，四项齐全且互不重复', () => {
  assert.equal(RECONCILE_ERROR_CODE_VALUES.length, 4);
  assert.equal(new Set(RECONCILE_ERROR_CODE_VALUES).size, 4);
  for (const code of RECONCILE_ERROR_CODE_VALUES) {
    assert.match(code, /^reconcile_[a-z_]+$/);
  }
});

test('依据条款号固定为 医保办发〔2021〕34号 + 医保结算清单字段规范 §1', () => {
  assert.equal(RECONCILE_BASIS, '医保办发〔2021〕34号');
  assert.equal(RECONCILE_BASIS_FIELD, '医保结算清单字段规范 §1');
  assert.deepEqual([...RECONCILE_BASIS_CLAUSES], [RECONCILE_BASIS, RECONCILE_BASIS_FIELD]);
  assert.match(RECONCILE_BASIS_EXCERPT, /金额合计=医保统筹基金支付\+补充医疗保险支付\+医疗救助支付\+个人负担/);
  assert.match(RECONCILE_BASIS_EXCERPT, /个人负担=其他支付\+个人支付/);
});

test('分项映射表：七项齐全，每项都参与至少一式，「个人负担」参与两式', () => {
  assert.equal(RECONCILE_ITEMS.length, 7);
  for (const item of RECONCILE_ITEMS) {
    assert.ok(item.identities.length > 0);
    assert.ok(item.aliases.length > 0);
    assert.ok(findReconcileItem(item.key) !== null);
  }
  const burden = findReconcileItem('personal_burden');
  assert.deepEqual([...(burden?.identities ?? [])], ['total', 'personal']);
});

test('恒等式全文用「＝」与「≠」分别表示平与不平（读起来不能像等式）', () => {
  const balanced = reconcile();
  assert.match(balanced.total_identity?.expression as string, /金额合计 100\.00 = 医保统筹基金支付/);
  assert.match(balanced.personal_identity?.expression as string, /个人负担 40\.00 = 其他支付 0\.00 \+ 个人支付 40\.00/);

  const unbalanced = reconcile({
    payment_breakdown: breakdown({ 医保统筹基金支付: 6000, 个人负担: 3000, 个人支付: 3000 }),
  });
  assert.match(unbalanced.total_identity?.expression as string, /金额合计 100\.00 ≠ 医保统筹基金支付/);
  assert.match(unbalanced.personal_identity?.expression as string, /个人负担 30\.00 = 其他支付 0\.00 \+ 个人支付 30\.00/);
});

test('调试摘要与七项说明可读', () => {
  const assessment = reconcile();
  assert.match(summarizeReconcile(assessment), /\[balanced\]/);
  const text = describeBreakdown(assessment.values);
  assert.match(text, /金额合计 100\.00/);
  assert.match(text, /医保统筹基金支付 60\.00/);
});

test('未取到的分项在说明里写「未取到」而不是 0', () => {
  const resolution = resolvePaymentBreakdown(breakdown({ 医疗救助支付: null }));
  const text = describeBreakdown(resolution.values);
  assert.match(text, /医疗救助支付 未取到/);
  assert.doesNotMatch(text, /医疗救助支付 0\.00/);
});

/* ------------------------------------------------------------------ *
 * 金标准对拍（人工标注夹具，只读）
 * ------------------------------------------------------------------ */

test('金标准：勾稽不平的 4 条负样本全部判「有差异」，且指名是哪一式不平', () => {
  const lines = readFileSync('tests/gold/cases.jsonl', 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  const rows = lines.map((l) => JSON.parse(l));
  const unbalanced = rows.filter((r) => r.category === 'reconcile_unbalanced');
  assert.equal(unbalanced.length, 4);

  for (const row of unbalanced) {
    const assessment = assessReconcile({ payment_breakdown: row.input.payment_breakdown });
    assert.equal(assessment.verdict, 'difference', `${row.case_id} 判差异`);
    assert.equal(assessment.status, 'unbalanced', `${row.case_id} 状态`);
    assert.equal(assessment.failed_identities.length, 1, `${row.case_id} 只应有一式不平`);
    // 人工标注的 note 开头写明了是哪一式不平，模块结论要跟它一致。
    const note: string = row.note ?? '';
    const m = /^第([一二])式/.exec(note);
    assert.ok(m, `${row.case_id} 的 note 开头写明式号：${note}`);
    const expectedIdentity = m[1] === '一' ? '式一' : '式二';
    assert.equal(assessment.failed_identities[0], expectedIdentity, `${row.case_id} 指名的式号与人工标注一致`);
    assert.equal(row.expected_verdict, '有差异');
  }
});

test('金标准：人工标注为「一致」的样例，勾稽都平（无误报）', () => {
  const lines = readFileSync('tests/gold/cases.jsonl', 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  const rows = lines.map((l) => JSON.parse(l));
  const consistent = rows.filter((r) => r.expected_verdict === '一致' && r.conflict_flag !== true);
  assert.ok(consistent.length > 0);
  for (const row of consistent) {
    const assessment = assessReconcile({ payment_breakdown: row.input.payment_breakdown });
    assert.equal(assessment.status, 'balanced', `${row.case_id} 勾稽应平`);
  }
});
