/**
 * 判定内核③：第二十八条应收口径复算（R1 / R2 / R3）的单测。
 *
 * 本模块守三件事：
 *   1. **互认后不得重复收检查检验费** —— 目录内带 HR 标志的项目，院内收费行里
 *      仍出现检查费或化验费，一律判「有差异」（依据第十八条 + 第二十八条）。
 *   2. **应收 = 原价 × (1 − 目录减免比例) + 诊查费 + 已声明的院内会诊费**，
 *      实收与之差超过 0.01 元容差判「有差异」；容差边界（0.005 元一致 /
 *      0.02 元有差异）必须逐条锁死——容差用错会把「差一分钱」翻成「有差异」。
 *   3. **缺失 ≠ 零**：金额缺失、目录减免比例缺失、院内侧未取到、会诊费未声明，
 *      一律判「不可判定」并指名原因，不按 0 参与复算。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

import type { WaiverRecord } from '../../src/adapters/waiver-record.ts';
import {
  aggregateChargeClasses,
  assessPayable,
  PAYABLE_BASIS,
  PAYABLE_BASIS_REPEAT,
  type HisChargeLine,
  type PayableInput,
} from '../../src/rules/payable.ts';
import {
  compareAmounts,
  formatYuan,
  formatYuanDiff,
  MONEY_TOLERANCE_CENTS,
  parseYuanToCents,
  sumCentsStrict,
} from '../../src/rules/money.ts';
import { CHARGE_CLASSES, emptyChargeClasses } from '../../src/rules/charge-classes.ts';

/** 构造一条减免记录（金额单位：分）。 */
function record(patch: Partial<WaiverRecord> = {}): WaiverRecord {
  return {
    case_id: 'CASE-EXAMPLE-1',
    batch_no: 'BATCH-EXAMPLE-A',
    institution_code: 'H000000000000010',
    project_code: 'PRJ-CT-CHEST',
    project_name: '常规胸部CT平扫',
    patient_ref: '脱敏居民-001',
    catalog_version: '2026-Q1',
    original_amount: 22000,
    waiver_amount: 20000,
    payable_amount: 2000,
    basis_clause: null,
    source_line_no: 12,
    source_encoding: 'ooxml',
    row_status: 'ok',
    held_reason: null,
    ...patch,
  };
}

/** 构造判定输入。 */
function payableInput(patch: Partial<PayableInput> & { record?: WaiverRecord } = {}): PayableInput {
  return {
    record: patch.record ?? record(),
    waiver_ratio: 1,
    ...patch,
  };
}

/* ------------------------------------------------------------------ *
 * R1：互认后不得重复收取检查检验费
 * ------------------------------------------------------------------ */

test('R1：目录内带 HR 的项目，院内收费行仍含检查费 → 判「有差异」，依据第十八条 + 第二十八条', () => {
  const assessment = assessPayable(
    payableInput({
      record: record({ original_amount: 22000, waiver_amount: 0, payable_amount: 22000 }),
      charges: [{ charge_class: '检查', amount: 22000, item: '常规胸部CT平扫' }],
    }),
  );
  assert.equal(assessment.status, 'mismatch');
  assert.equal(assessment.verdict, 'difference');
  assert.equal(assessment.rule, 'R1');
  assert.deepEqual(assessment.basis_clauses, [PAYABLE_BASIS_REPEAT, PAYABLE_BASIS]);
  assert.match(assessment.reasons.join('；'), /仍收取检查检验费/);
  assert.match(assessment.reasons.join('；'), /检查类 220\.00/);
});

test('R1：化验类同样算重复收取 → 判「有差异」（不是只有检查类才算）', () => {
  const assessment = assessPayable(
    payableInput({
      record: record({ project_code: 'PRJ-LAB-CBC', original_amount: 2500, waiver_amount: 0, payable_amount: 2500 }),
      charges: [{ charge_class: '化验', amount: 2500, item: '血常规检查' }],
    }),
  );
  assert.equal(assessment.status, 'mismatch');
  assert.equal(assessment.rule, 'R1');
  assert.match(assessment.reasons.join('；'), /化验类 25\.00/);
});

test('R1：检查类应收 > 0 一律不判减免——哪怕本院自己报了全额减免', () => {
  const assessment = assessPayable(
    payableInput({
      record: record({ original_amount: 22000, waiver_amount: 22000, payable_amount: 22000 }),
      charges: [{ charge_class: '检查', amount: 22000, item: '常规胸部CT平扫' }],
    }),
  );
  assert.equal(assessment.verdict, 'difference');
  assert.equal(assessment.rule, 'R1');
});

/* ------------------------------------------------------------------ *
 * R2：应收口径复算
 * ------------------------------------------------------------------ */

test('R2：应收 = 原价 × (1 − 目录减免比例) + 诊查费；实收与之不符 → 判「有差异」', () => {
  const assessment = assessPayable(
    payableInput({
      record: record({ original_amount: 8000, waiver_amount: 8000, payable_amount: 0 }),
      waiver_ratio: 0.5,
      charges: [],
    }),
  );
  assert.equal(assessment.status, 'mismatch');
  assert.equal(assessment.rule, 'R2');
  assert.equal(assessment.expected_payable_cents, 4000);
  assert.match(assessment.reasons.join('；'), /应由个人负担 40\.00/);
  assert.match(assessment.reasons.join('；'), /本院实收 0\.00/);
  assert.match(assessment.reasons.join('；'), /差 40\.00 元/);
});

test('R2：已声明的院内会诊费计入应收（第二十八条（二））', () => {
  const assessment = assessPayable(
    payableInput({
      record: record({ original_amount: 22000, waiver_amount: 19000, payable_amount: 3000 }),
      charges: [
        { charge_class: '诊察', amount: 2000, item: '影像诊断费' },
        { charge_class: '诊察', amount: 1000, item: '院内会诊费', consultation: true },
      ],
      declared_consultation_cents: 1000,
    }),
  );
  assert.equal(assessment.status, 'matched');
  assert.equal(assessment.consultation_fee_cents, 2000);
  assert.equal(assessment.declared_consultation_cents, 1000);
  assert.equal(assessment.expected_payable_cents, 3000, '应收 = 0 + 诊查费 2000 + 会诊费 1000');
  assert.match(assessment.reasons.join('；'), /院内会诊费 10\.00/);
});

test('R2：会诊费未声明 → 判「不可判定」并指名，不得默默算进应收', () => {
  const assessment = assessPayable(
    payableInput({
      record: record({ original_amount: 22000, waiver_amount: 19000, payable_amount: 3000 }),
      charges: [
        { charge_class: '诊察', amount: 2000, item: '影像诊断费' },
        { charge_class: '诊察', amount: 1000, item: '院内会诊费' },
      ],
    }),
  );
  assert.equal(assessment.status, 'undetermined');
  assert.equal(assessment.verdict, 'undetermined');
  assert.match(assessment.reasons.join('；'), /院内会诊费未声明/);
  assert.deepEqual(assessment.undeclared_consultation_items, ['院内会诊费 10.00']);
});

test('R2：声明的会诊费合计与收费行对不上 → 判「不可判定」并指名', () => {
  const assessment = assessPayable(
    payableInput({
      record: record({ original_amount: 22000, waiver_amount: 19000, payable_amount: 3000 }),
      charges: [
        { charge_class: '诊察', amount: 2000, item: '影像诊断费' },
        { charge_class: '诊察', amount: 1000, item: '院内会诊费', consultation: true },
      ],
      declared_consultation_cents: 500,
    }),
  );
  assert.equal(assessment.status, 'undetermined');
  assert.match(assessment.reasons.join('；'), /已声明的院内会诊费与收费行对不上/);
});

/* ------------------------------------------------------------------ *
 * 容差边界：差一分钱不翻结论
 * ------------------------------------------------------------------ */

test('容差边界：差 0.005 元（0.5 分）判一致 —— 容差用错会把「差一分钱」翻成有差异', () => {
  const assessment = assessPayable(
    payableInput({
      record: record({ original_amount: 22000, waiver_amount: 20000, payable_amount: 2000.5 }),
      charges: [{ charge_class: '诊察', amount: 2000, item: '影像诊断费' }],
    }),
  );
  assert.equal(assessment.status, 'matched');
  assert.equal(assessment.diff_cents, 0.5);
});

test('容差边界：差 0.01 元（1 分）仍判一致（容差含边界）', () => {
  const assessment = assessPayable(
    payableInput({
      record: record({ original_amount: 22000, waiver_amount: 20000, payable_amount: 2001 }),
      charges: [{ charge_class: '诊察', amount: 2000, item: '影像诊断费' }],
    }),
  );
  assert.equal(assessment.status, 'matched');
  assert.equal(assessment.diff_cents, 1);
});

test('容差边界：差 0.02 元（2 分）判有差异', () => {
  const assessment = assessPayable(
    payableInput({
      record: record({ original_amount: 22000, waiver_amount: 19998, payable_amount: 2002 }),
      charges: [{ charge_class: '诊察', amount: 2000, item: '影像诊断费' }],
    }),
  );
  assert.equal(assessment.status, 'mismatch');
  assert.equal(assessment.diff_cents, 2);
  assert.match(assessment.reasons.join('；'), /差 0\.02 元/);
});

/* ------------------------------------------------------------------ *
 * R3：申报减免额与实收自洽
 * ------------------------------------------------------------------ */

test('R2b：本院申报减免额与实收对不上 → 判「有差异」，依据第二十八条', () => {
  const assessment = assessPayable(
    payableInput({
      record: record({ original_amount: 22000, waiver_amount: 22000, payable_amount: 2000 }),
      charges: [{ charge_class: '诊察', amount: 2000, item: '影像诊断费' }],
    }),
  );
  assert.equal(assessment.status, 'mismatch');
  assert.equal(assessment.rule, 'R2b');
  assert.deepEqual(assessment.basis_clauses, [PAYABLE_BASIS]);
  assert.match(assessment.reasons.join('；'), /申报减免额与实收不符/);
});

test('R2b：申报减免额 = 原价 − 实收 时判一致', () => {
  const assessment = assessPayable(
    payableInput({
      record: record({ original_amount: 22000, waiver_amount: 20000, payable_amount: 2000 }),
      charges: [{ charge_class: '诊察', amount: 2000, item: '影像诊断费' }],
    }),
  );
  assert.equal(assessment.status, 'matched');
  assert.equal(assessment.rule, null);
});

/* ------------------------------------------------------------------ *
 * 缺失 ≠ 零
 * ------------------------------------------------------------------ */

test('缺失 ≠ 零：金额缺失一律判「不可判定」并指名缺哪一项', () => {
  for (const [field, label] of [
    ['original_amount', '原价'],
    ['waiver_amount', '减免金额'],
    ['payable_amount', '实收金额'],
  ] as const) {
    const assessment = assessPayable(payableInput({ record: record({ [field]: null }) }));
    assert.equal(assessment.status, 'undetermined', `${field} 缺失应判不可判定`);
    assert.match(assessment.reasons.join('；'), new RegExp(label));
    assert.match(assessment.reasons.join('；'), /缺失不等于 0/);
    assert.equal(assessment.expected_payable_cents, null, '算不出应收口径时不给出数字');
  }
});

test('缺失 ≠ 零：金额为 0 与金额为空结论不同（0 参与复算，null 不参与）', () => {
  const zero = assessPayable(
    payableInput({ record: record({ original_amount: 22000, waiver_amount: 22000, payable_amount: 0 }) }),
  );
  const missing = assessPayable(payableInput({ record: record({ original_amount: 22000, waiver_amount: 22000, payable_amount: null }) }));
  assert.equal(zero.status, 'matched');
  assert.equal(missing.status, 'undetermined');
});

test('目录减免比例缺失 → 判「不可判定」并指名', () => {
  const assessment = assessPayable(payableInput({ waiver_ratio: null }));
  assert.equal(assessment.status, 'undetermined');
  assert.match(assessment.reasons.join('；'), /目录减免比例缺失/);
});

test('院内侧未取到 → 判「不可判定」（降级，不是「算出来是 0」）', () => {
  const assessment = assessPayable(payableInput({ his_side_available: false }));
  assert.equal(assessment.status, 'undetermined');
  assert.match(assessment.reasons.join('；'), /院内侧收费行未取到/);
});

test('14 类汇总里缺类目 → 判「不可判定」并指名缺哪一类（不按 0 补齐）', () => {
  const classes = emptyChargeClasses();
  delete (classes as Record<string, number | undefined>)['检查'];
  const assessment = assessPayable(payableInput({ charge_classes: classes }));
  assert.equal(assessment.status, 'undetermined');
  assert.match(assessment.reasons.join('；'), /未报：检查/);
});

/* ------------------------------------------------------------------ *
 * 聚合：明细行优先于 14 类汇总表
 * ------------------------------------------------------------------ */

test('聚合：明细行优先于 14 类汇总表；明细行缺省时退回汇总表', () => {
  const withLines = aggregateChargeClasses({
    record: record(),
    waiver_ratio: 1,
    charges: [{ charge_class: '诊察', amount: 2000, item: '影像诊断费' }],
    charge_classes: { ...emptyChargeClasses(), 诊察: 9999 },
  });
  assert.equal(withLines.aggregated['诊察'], 2000, '明细行优先');
  assert.deepEqual(withLines.missing_classes, []);

  const onlySummary = aggregateChargeClasses({
    record: record(),
    waiver_ratio: 1,
    charge_classes: { ...emptyChargeClasses(), 诊察: 2000 },
  });
  assert.equal(onlySummary.aggregated['诊察'], 2000);
  assert.deepEqual(onlySummary.missing_classes, []);
});

test('聚合：14 类常量表是单一真源，顺序固定', () => {
  assert.equal(CHARGE_CLASSES.length, 14);
  assert.equal(CHARGE_CLASSES[0], '床位');
  assert.equal(CHARGE_CLASSES[13], '其他');
});

/* ------------------------------------------------------------------ *
 * 金额工具：浮点误差不得翻转结论
 * ------------------------------------------------------------------ */

test('金额工具：浮点噪声不得把「正好相等」判成「差了一点」', () => {
  const cmp = compareAmounts(0.1 + 0.2, 0.3);
  assert.equal(cmp.within_tolerance, true);
  assert.equal(cmp.diff, 0);
});

test('金额工具：金额输出没有浮点尾巴', () => {
  assert.equal(formatYuan(1230), '12.30');
  assert.equal(formatYuan(0), '0.00');
  assert.equal(formatYuan(null), '—');
  assert.equal(formatYuanDiff(0.5), '0.005');
  assert.equal(formatYuanDiff(200), '2.00');
});

test('金额工具：文本金额解析，空值与非法值都算缺失', () => {
  assert.equal(parseYuanToCents('12.30'), 1230);
  assert.equal(parseYuanToCents('¥1,200.00'), 120000);
  assert.equal(parseYuanToCents(''), null);
  assert.equal(parseYuanToCents('十二元'), null);
});

test('金额工具：求和遇缺失返回 null（不按 0 补齐）', () => {
  assert.equal(sumCentsStrict([100, 200, 300]), 600);
  assert.equal(sumCentsStrict([100, null, 300]), null);
  assert.equal(MONEY_TOLERANCE_CENTS, 1);
});

/* ------------------------------------------------------------------ *
 * 金标准上的模块级核对
 * ------------------------------------------------------------------ */

const MODULE_REPORT = 'reports/gold-module-payable.json';

test('应收口径模块报告已落盘且计数自洽（reports/gold-module-payable.json）', () => {
  assert.ok(existsSync(MODULE_REPORT), '先跑 npm run gold:payable 生成模块报告');
  const report = JSON.parse(readFileSync(MODULE_REPORT, 'utf8'));
  assert.equal(report.module, 'payable');
  assert.equal(report.rule, 'R1/R2');
  assert.equal(report.totals.judgement_set, 62);
  const c = report.counts;
  assert.equal(c.hit + c.difference + c.undetermined + c.skipped, report.totals.judgement_set, '四个数相加 = 通过判定集');
  assert.ok(report.checks.counts_sum_to_judgement_set);
  assert.ok(report.checks.every_undetermined_names_reason);
  assert.ok(report.checks.every_difference_names_basis);
});

test('金标准：24 条「一致」样例与 4 条应收口径反例在本模块上表现符合人工标注', () => {
  const rows = readFileSync('tests/gold/cases.jsonl', 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, never>);
  const judgement = rows.filter((r) => (r as never as { conflict_flag?: boolean }).conflict_flag !== true);
  const owned = judgement.filter(
    (r) => (r as never as { category: string }).category === 'consistent_clean' || (r as never as { category: string }).category === 'payable_counter_example',
  );
  assert.equal(owned.length, 28, '本模块负责 24 条一致 + 4 条应收口径反例');

  const report = JSON.parse(readFileSync(MODULE_REPORT, 'utf8'));
  const byCase = new Map<string, { status: string; verdict: string; rule: string | null }>(
    report.cases.map((c: { case_id: string; status: string; verdict: string; rule: string | null }) => [
      c.case_id,
      { status: c.status, verdict: c.verdict, rule: c.rule },
    ]),
  );

  let matched = 0;
  const disagreements: string[] = [];
  for (const row of owned) {
    const r = row as never as { case_id: string; expected_verdict: string };
    const got = byCase.get(r.case_id);
    assert.ok(got, `${r.case_id} 应出现在模块报告里`);
    const expectedModuleVerdict = r.expected_verdict === '有差异' ? 'difference' : 'consistent';
    if (got.verdict === expectedModuleVerdict) matched += 1;
    else disagreements.push(`${r.case_id}（人工标注 ${r.expected_verdict}，本模块 ${got.verdict}）`);
  }

  assert.ok(
    matched >= 27,
    `本模块与人工标注应至少对上 27/28 条，实际 ${matched} 条；不一致：${disagreements.join('；')}`,
  );
});

test('金标准：应收口径反例四条全部判「有差异」，且各自指名命中的规则', () => {
  const report = JSON.parse(readFileSync(MODULE_REPORT, 'utf8'));
  const counters = report.cases.filter((c: { category: string }) => c.category === 'payable_counter_example');
  assert.equal(counters.length, 4);
  for (const c of counters) {
    assert.equal(c.verdict, 'difference', `${c.case_id} 应判有差异`);
    assert.ok(['R1', 'R2', 'R2b'].includes(c.rule), `${c.case_id} 须指明命中的规则`);
  }
});
