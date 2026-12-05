/**
 * 判定内核⑦：必填非空与「缺失 ≠ 零」（R7）的单测。
 *
 * 本模块守五件事：
 *   1. **必填缺失一律判不可判定** —— 三类各一例（记录侧金额 / 14 类费用类目 /
 *      支付分项），且**逐项指名缺哪个字段**，不能只说「数据不完整」。
 *   2. **缺失 ≠ 零** —— 金额为 0 与金额为空的结论必须不同：0 是真实的 0，参与
 *      勾稽；null 是没报，不参与。按 0 补齐会让「报缺」伪装成「合规」。
 *   3. **「缺失 ≠ 零」是可复用的原语** —— 四态判定（missing / zero / present /
 *      invalid）把取值分清楚，全判定内核共用这一套语义。
 *   4. **接进 R5 勾稽入口** —— 结算清单必填项缺失时，勾稽整体判不可判定，
 *      **不得**输出「勾稽通过」。
 *   5. **两套字段表** —— 入站 xlsx 交付文件口径与出站结算清单必填口径分开，
 *      且入站口径与适配层的列名表逐项对得上。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { REQUIRED_INBOUND_FIELDS } from '../../src/adapters/column-map.ts';
import { CHARGE_CLASSES } from '../../src/rules/charge-classes.ts';
import {
  INBOUND_COLUMN_KEY_MAP,
  INBOUND_REQUIRED_FIELDS,
  OUTBOUND_REQUIRED_FIELDS,
  REQUIRED_BASIS,
  REQUIRED_BASIS_CLAUSES,
  REQUIRED_BASIS_EXCERPT,
  REQUIRED_BASIS_FIELD,
  REQUIRED_ERROR_CODES,
  REQUIRED_ERROR_CODE_VALUES,
  REQUIRED_STATUSES,
  assessRequired,
  checkRequiredFields,
  checkSettlementRequired,
  classifyAmount,
  classifyText,
  isMissingAmountValue,
  isUsableAmount,
  isZeroAmountValue,
  summarizeRequired,
  type RequiredInput,
} from '../../src/rules/required.ts';
import {
  RECONCILE_ERROR_CODES,
  assessReconcile,
} from '../../src/rules/reconcile.ts';

/** 一份齐全的入站记录。 */
function record(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    case_id: 'CASE-R7-0001',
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
    ...patch,
  };
}

/** 一份齐全的 14 类费用表（单位：分）。 */
function classes(patch: Record<string, number | null> = {}): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const cls of CHARGE_CLASSES) out[cls] = 0;
  out.诊察 = 2000;
  return { ...out, ...patch };
}

/** 一份齐全的支付分项（单位：分）。 */
function breakdown(patch: Record<string, number | null> = {}): Record<string, number | null> {
  return {
    金额合计: 2000,
    医保统筹基金支付: 0,
    补充医疗保险支付: 0,
    医疗救助支付: 0,
    个人负担: 2000,
    其他支付: 0,
    个人支付: 2000,
    ...patch,
  };
}

/** 一份齐全的校验输入。 */
function input(patch: Partial<RequiredInput> = {}): RequiredInput {
  return {
    record: record(),
    charge_classes: classes(),
    charge_total: 2000,
    payment_breakdown: breakdown(),
    ...patch,
  };
}

/* ------------------------------------------------------------------ *
 * 1) 必填缺失三类各一例
 * ------------------------------------------------------------------ */

test('必填缺失①：记录侧金额缺失 → 判「不可判定」并指名缺哪个字段', () => {
  const assessment = assessRequired(input({ record: record({ original_amount: null }) }));
  assert.equal(assessment.status, 'missing');
  assert.equal(assessment.verdict, 'undetermined');
  assert.equal(assessment.rule, 'R7');
  assert.equal(assessment.error_code, REQUIRED_ERROR_CODES.fieldMissing);

  const item = assessment.missing.find((m) => m.key === 'original_amount');
  assert.ok(item, '必须指名缺失的字段');
  assert.equal(item?.state, 'missing');
  assert.equal(item?.kind, 'amount');
  assert.match(assessment.reasons.join('；'), /目录原价/);
  assert.match(assessment.reasons.join('；'), /缺失不等于 0/);
  // 依据：记录侧只举填报硬规则 §3。
  assert.deepEqual(assessment.basis_clauses, [REQUIRED_BASIS]);
});

test('必填缺失②：14 类费用里缺一类 → 判「不可判定」并指名缺哪一类', () => {
  const assessment = assessRequired(input({ charge_classes: classes({ 检查: null }) }));
  assert.equal(assessment.status, 'missing');
  assert.equal(assessment.verdict, 'undetermined');

  const item = assessment.missing.find((m) => m.key === '检查');
  assert.ok(item, '必须指名缺失的类目');
  assert.match(assessment.reasons.join('；'), /检查/);
  // 收费信息侧：§3（必填）+ §1（14 类与金额合计的字段口径）两条都要举。
  assert.deepEqual(assessment.basis_clauses, [REQUIRED_BASIS, REQUIRED_BASIS_FIELD]);
});

test('必填缺失③：支付分项缺一项 → 判「不可判定」并指名缺哪一项', () => {
  const assessment = assessRequired(
    input({ payment_breakdown: breakdown({ 个人负担: null }) }),
  );
  assert.equal(assessment.status, 'missing');
  assert.equal(assessment.verdict, 'undetermined');

  const item = assessment.missing.find((m) => m.key === 'personal_burden');
  assert.ok(item, '必须指名缺失的支付分项');
  assert.match(assessment.reasons.join('；'), /个人负担/);
});

test('必填齐全 → 判「一致」（子结论：必填口径完整，不等于整条一致）', () => {
  const assessment = assessRequired(input());
  assert.equal(assessment.status, 'complete');
  assert.equal(assessment.verdict, 'consistent');
  assert.equal(assessment.rule, null);
  assert.equal(assessment.error_code, null);
  assert.deepEqual(assessment.error_codes, []);
  assert.deepEqual(assessment.missing, []);
});

/* ------------------------------------------------------------------ *
 * 2) 缺失 ≠ 零
 * ------------------------------------------------------------------ */

test('金额为 0 与金额为空的结论必须不同：0 参与勾稽、null 不参与', () => {
  const zero = assessRequired(input({ record: record({ original_amount: 0 }) }));
  const missing = assessRequired(input({ record: record({ original_amount: null }) }));

  assert.equal(zero.status, 'complete', '0 是真实的 0，必填口径算齐全');
  assert.equal(zero.verdict, 'consistent');
  assert.equal(missing.status, 'missing', 'null 是没报，必填口径不算齐全');
  assert.equal(missing.verdict, 'undetermined');
  assert.notEqual(zero.verdict, missing.verdict);
});

test('金额为 0 与金额为空的结论必须不同：0 参与勾稽、null 不参与勾稽', () => {
  const withZero = assessReconcile({
    payment_breakdown: breakdown({ 金额合计: 0, 个人负担: 0, 个人支付: 0 }),
  });
  assert.equal(withZero.status, 'balanced', '0 参与勾稽，两式照样平');

  const withNull = assessReconcile({ payment_breakdown: breakdown({ 个人负担: null }) });
  assert.equal(withNull.status, 'undetermined', 'null 不参与勾稽，不得按 0 补齐');
  assert.equal(withNull.verdict, 'undetermined');
  assert.equal(withNull.error_code, RECONCILE_ERROR_CODES.itemMissing);
});

test('「缺失 ≠ 零」原语：四态判定把 missing / zero / present / invalid 分开', () => {
  assert.equal(classifyAmount(null), 'missing');
  assert.equal(classifyAmount(undefined), 'missing');
  assert.equal(classifyAmount(''), 'missing');
  assert.equal(classifyAmount('  '), 'missing');
  assert.equal(classifyAmount(0), 'zero');
  assert.equal(classifyAmount(2000), 'present');
  assert.equal(classifyAmount(Number.NaN), 'invalid');
  assert.equal(classifyAmount('0'), 'invalid', '文本金额未解析，不得当成 0');
  assert.equal(classifyAmount('abc'), 'invalid');

  assert.equal(isMissingAmountValue(0), false, '0 不是缺失');
  assert.equal(isMissingAmountValue(null), true);
  assert.equal(isZeroAmountValue(0), true);
  assert.equal(isZeroAmountValue(null), false, 'null 不是 0');
  assert.equal(isUsableAmount(0), true);
  assert.equal(isUsableAmount(null), false);
  assert.equal(isUsableAmount('0'), false);
});

test('文本判定：空串算缺失，非空算已填报', () => {
  assert.equal(classifyText(null), 'missing');
  assert.equal(classifyText(''), 'missing');
  assert.equal(classifyText('   '), 'missing');
  assert.equal(classifyText('H000000000000010'), 'present');
});

/* ------------------------------------------------------------------ *
 * 3) 接进 R5 勾稽入口
 * ------------------------------------------------------------------ */

test('接进 R5 勾稽入口：必填项缺失 → 勾稽整体判不可判定，不得输出「勾稽通过」', () => {
  const ok = assessReconcile({ payment_breakdown: breakdown() });
  assert.equal(ok.status, 'balanced', '必填齐全时两式自平');

  const gated = assessReconcile({ payment_breakdown: breakdown(), charge_total: null });
  assert.equal(gated.status, 'undetermined');
  assert.equal(gated.verdict, 'undetermined');
  assert.equal(gated.error_code, REQUIRED_ERROR_CODES.fieldMissing);
  assert.match(gated.reasons.join('；'), /金额合计/);
  assert.match(gated.reasons.join('；'), /缺失不等于 0/);
  assert.doesNotMatch(gated.reasons.join('；'), /自洽/, '不得输出「勾稽通过」');
  assert.doesNotMatch(gated.reasons.join('；'), /亦平/);
});

test('接进 R5 勾稽入口：14 类整块未取到 → 勾稽整体判不可判定', () => {
  const nulled: Record<string, number | null> = {};
  for (const cls of CHARGE_CLASSES) nulled[cls] = null;

  const gated = assessReconcile({
    payment_breakdown: breakdown(),
    charge_total: null,
    charge_classes: nulled,
  });
  assert.equal(gated.status, 'undetermined');
  assert.equal(gated.error_code, REQUIRED_ERROR_CODES.blockMissing);
  assert.doesNotMatch(gated.reasons.join('；'), /自洽/);
});

test('接进 R5 勾稽入口：未提供的块不重复报缺失（院内侧未取到由应收口径模块降级）', () => {
  const assessment = assessReconcile({ payment_breakdown: breakdown() });
  assert.equal(assessment.status, 'balanced');
  assert.deepEqual(assessment.required_missing, []);
});

test('结算清单侧校验：只查纳入本次校验的块', () => {
  const check = checkSettlementRequired({ payment_breakdown: breakdown() });
  assert.equal(check.ok, true);
  assert.equal(check.table, 'outbound');

  const missing = checkSettlementRequired({ payment_breakdown: breakdown({ 个人支付: null }) });
  assert.equal(missing.ok, false);
  assert.equal(missing.missing.length, 1);
  assert.equal(missing.missing[0].key, 'personal_payment');
  assert.equal(missing.missing[0].block, 'payment_breakdown');
});

/* ------------------------------------------------------------------ *
 * 4) 两套字段表
 * ------------------------------------------------------------------ */

test('入站字段表与适配层的必填列口径逐项对得上', () => {
  const adapterFields = new Set(REQUIRED_INBOUND_FIELDS);
  const mapped = new Set(
    REQUIRED_INBOUND_FIELDS.map((field) => INBOUND_COLUMN_KEY_MAP[field] ?? field),
  );
  const ruleFields = new Set(INBOUND_REQUIRED_FIELDS.map((f) => f.key));
  assert.deepEqual([...mapped].sort(), [...ruleFields].sort());
  assert.equal(adapterFields.size, ruleFields.size, '两表项数必须一致，不多不少');
});

test('出站字段表覆盖结算清单必填口径：记录侧 + 金额合计 + 14 类 + 七项支付分项', () => {
  const keys = new Set(OUTBOUND_REQUIRED_FIELDS.map((f) => f.key));
  for (const key of [
    'case_id',
    'batch_no',
    'institution_code',
    'project_code',
    'patient_ref',
    'catalog_version',
    'original_amount',
    'waiver_amount',
    'payable_amount',
    'charge_total',
    'total_amount',
    'fund_payment',
    'supplementary_insurance',
    'medical_aid',
    'personal_burden',
    'other_payment',
    'personal_payment',
  ]) {
    assert.ok(keys.has(key), `出站必填口径缺 ${key}`);
  }
  for (const cls of CHARGE_CLASSES) {
    assert.ok(keys.has(cls), `出站必填口径缺 14 类之一 ${cls}`);
  }
  assert.equal(OUTBOUND_REQUIRED_FIELDS.filter((f) => f.block === 'charge_amounts').length, 15);
  assert.equal(OUTBOUND_REQUIRED_FIELDS.filter((f) => f.block === 'payment_breakdown').length, 7);
});

test('依据条款号不是入站必填项（它是判定内核⑧回填的产物）', () => {
  const keys = new Set([
    ...INBOUND_REQUIRED_FIELDS.map((f) => f.key),
    ...OUTBOUND_REQUIRED_FIELDS.map((f) => f.key),
  ]);
  assert.equal(keys.has('basis_clause'), false);
});

test('字段表与判定内核的取值口径一致（两表都在的字段只报一条缺失）', () => {
  const assessment = assessRequired(input({ record: record({ institution_code: null }) }));
  const items = assessment.missing.filter((m) => m.key === 'institution_code');
  assert.equal(items.length, 1, '同一字段在两表都缺，只报一条');
  assert.deepEqual(items[0].tables.sort(), ['inbound', 'outbound']);
  assert.equal(items[0].label, '医疗机构代码', '出站（报送口径）的中文叫法优先');
});

/* ------------------------------------------------------------------ *
 * 5) 词表与依据
 * ------------------------------------------------------------------ */

test('状态词表固定，无自由文本', () => {
  assert.deepEqual([...REQUIRED_STATUSES], ['complete', 'missing']);
});

test('错误码词表固定，三项齐全且互不重复', () => {
  assert.equal(REQUIRED_ERROR_CODE_VALUES.length, 3);
  assert.equal(new Set(REQUIRED_ERROR_CODE_VALUES).size, 3);
  assert.ok(REQUIRED_ERROR_CODE_VALUES.includes('required_block_missing'));
  assert.ok(REQUIRED_ERROR_CODE_VALUES.includes('required_field_missing'));
  assert.ok(REQUIRED_ERROR_CODE_VALUES.includes('required_value_invalid'));
});

test('依据条款号固定为 医保结算清单字段规范 §3（必填）与 §1（字段口径）', () => {
  assert.deepEqual([...REQUIRED_BASIS_CLAUSES], [
    '医保结算清单字段规范 §3',
    '医保结算清单字段规范 §1',
  ]);
  assert.match(REQUIRED_BASIS_EXCERPT, /有则必填/);
  const assessment = assessRequired(input({ record: record({ original_amount: null }) }));
  assert.deepEqual(assessment.basis_clauses, [REQUIRED_BASIS]);
});

test('取值非法与未填报要分得开：未解析为数值不得按 0 参与勾稽', () => {
  const assessment = assessRequired(input({ record: record({ original_amount: '100.00' }) }));
  assert.equal(assessment.status, 'missing');
  const item = assessment.missing.find((m) => m.key === 'original_amount');
  assert.equal(item?.state, 'invalid');
  assert.equal(assessment.error_code, REQUIRED_ERROR_CODES.valueInvalid);
  assert.match(assessment.reasons.join('；'), /取值非法/);
});

test('整块未取到：报块级缺失，不把十几项逐条列出来', () => {
  const assessment = assessRequired(
    input({ payment_breakdown: null, charge_classes: null, charge_total: null }),
  );
  assert.equal(assessment.status, 'missing');
  assert.equal(assessment.error_code, REQUIRED_ERROR_CODES.blockMissing);
  assert.match(assessment.reasons.join('；'), /整块未取到/);
  assert.match(assessment.reasons.join('；'), /不得按 0 补齐/);
});

test('校验器：字段表可以单独取用，返回缺哪个字段', () => {
  const check = checkRequiredFields(INBOUND_REQUIRED_FIELDS, {
    record: record({ project_code: null }),
  });
  assert.equal(check.ok, false);
  assert.equal(check.table, 'inbound');
  assert.equal(check.missing.length, 1);
  assert.equal(check.missing[0].key, 'project_code');
  assert.equal(check.missing[0].block, 'record');
  assert.ok(check.present.includes('batch_no'));
});

test('调试摘要可读', () => {
  const assessment = assessRequired(input({ record: record({ original_amount: null }) }));
  const text = summarizeRequired(assessment);
  assert.match(text, /required_field_missing/);
  assert.match(text, /目录原价/);
});

/* ------------------------------------------------------------------ *
 * 6) 金标准：人工标注的必填缺失样例必须抓到
 * ------------------------------------------------------------------ */

const GOLD_CASES = readFileSync('tests/gold/cases.jsonl', 'utf8')
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line !== '')
  .map((line) => JSON.parse(line));

function assessGold(row: (typeof GOLD_CASES)[number]) {
  return assessRequired({
    record: row.input.record ?? null,
    charge_classes: row.input.charge_classes ?? null,
    charge_total: row.input.charge_total ?? null,
    payment_breakdown: row.input.payment_breakdown ?? null,
  });
}

test('金标准：人工标注点名「必填缺失」的两条负样本都被抓到', () => {
  const rows = GOLD_CASES.filter((r) => r.category === 'required_missing');
  assert.equal(rows.length, 2, '夹具里必填缺失类负样本应为 2 条');

  for (const row of rows) {
    const assessment = assessGold(row);
    assert.equal(assessment.status, 'missing', `${row.case_id} 必须判缺失`);
    assert.equal(assessment.verdict, 'undetermined');
    assert.ok(assessment.missing.length > 0, `${row.case_id} 必须指名缺哪个字段`);
  }

  // GOLD-0057：原价为空（≠ 0），必须指名「目录原价」；依据只举填报硬规则 §3。
  const g57 = assessGold(rows.find((r) => r.case_id === 'GOLD-0057'));
  assert.ok(g57.missing.some((m) => m.key === 'original_amount'));
  assert.deepEqual(g57.basis_clauses, [REQUIRED_BASIS]);

  // GOLD-0058：14 类里「检查」为空，必须指名「检查」；依据 §3 + §1。
  const g58 = assessGold(rows.find((r) => r.case_id === 'GOLD-0058'));
  assert.ok(g58.missing.some((m) => m.key === '检查'));
  assert.deepEqual(g58.basis_clauses, [REQUIRED_BASIS, REQUIRED_BASIS_FIELD]);
});

test('金标准：人工标注为「一致」的样例，必填口径一律齐全（无误报）', () => {
  const rows = GOLD_CASES.filter((r) => r.expected_verdict === '一致');
  assert.ok(rows.length > 0);
  for (const row of rows) {
    const assessment = assessGold(row);
    assert.equal(assessment.status, 'complete', `${row.case_id} 不该被判必填缺失`);
  }
});
