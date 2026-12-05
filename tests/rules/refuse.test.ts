/**
 * 判定内核④：第十九条六种重新检查情形拒判（R3）的单测。
 *
 * 本模块守四件事：
 *   1. **六种情形逐条可穷举**——第十九条只有六种，情形码在枚举外必须被**拒绝**
 *      并报固定错误码，不得静默当作「未命中」放行（放行等于把一条没依据的
 *      收费放进结算）。
 *   2. **情形码 + 已留痕证据，缺一不可**——情形码在、证据没留痕，只能判
 *      「不可判定」并指名缺哪一项；不得直接命中。否则「有诊断说明」就是一张
 *      万能免单卡。
 *   3. **命中 ≠ 减免**——命中后应收 = **实际发生的医疗服务费用**（第二十八条
 *      （三）），不是目录原价，也不是原价 × (1 − 减免比例)；本院若仍申报
 *      互认减免，或实收与实际发生费用对不上，结论是「有差异」。
 *   4. **缺失 ≠ 零**——实际发生费用取不到（院内侧未取到 / 14 类缺类目），
 *      判「不可判定」并指名，不按 0 算。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

import type { WaiverRecord } from '../../src/adapters/waiver-record.ts';
import { emptyChargeClasses } from '../../src/rules/charge-classes.ts';
import {
  assessRefuse,
  findRefuseCase,
  matchEvidenceCase,
  missingEvidenceFor,
  REFUSE_BASIS,
  REFUSE_BASIS_CHARGE,
  REFUSE_BASIS_CLAUSES,
  REFUSE_CASES,
  REFUSE_CODES,
  REFUSE_ERROR_CODES,
  REFUSE_ERROR_CODE_VALUES,
  REFUSE_STATUSES,
  resolveActualFee,
  type RefuseAssessment,
  type RefuseSubject,
} from '../../src/rules/refuse.ts';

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
    waiver_amount: 0,
    payable_amount: 22000,
    basis_clause: null,
    source_line_no: 36,
    source_encoding: 'ooxml',
    row_status: 'ok',
    held_reason: null,
    ...patch,
  };
}

/** 构造判定输入。 */
function subject(patch: Partial<RefuseSubject> & { refuse?: RefuseSubject['refuse'] } = {}): RefuseSubject {
  const refuse = patch.refuse ?? { reason_code: null, evidence: [] };
  return {
    record: patch.record ?? record(),
    refuse,
    charges: patch.charges ?? [{ charge_class: '检查', amount: 22000, item: '常规胸部CT平扫（复查）' }],
    ...patch,
  };
}

/** 六情形各自的合法证据（直接取枚举里的要求项）。 */
function evidenceOf(code: string): string[] {
  const found = findRefuseCase(code);
  assert.ok(found, `${code} 应在枚举内`);
  return [...found.evidence_required];
}

/* ------------------------------------------------------------------ *
 * 枚举：第十九条只有六种情形
 * ------------------------------------------------------------------ */

test('枚举：第十九条只有六种情形，码固定为 R19-1 … R19-6', () => {
  assert.equal(REFUSE_CASES.length, 6);
  assert.deepEqual([...REFUSE_CODES], ['R19-1', 'R19-2', 'R19-3', 'R19-4', 'R19-5', 'R19-6']);
  for (const c of REFUSE_CASES) {
    assert.ok(c.label.trim().length > 0, `${c.code} 须有原文表述`);
    assert.ok(c.evidence_required.length > 0, `${c.code} 须有留痕要求`);
    assert.ok(c.item_no.startsWith('（'), `${c.code} 须有原文序号`);
  }
});

test('枚举：情形码在枚举外一律查不到（不猜一个最像的）', () => {
  assert.equal(findRefuseCase('R19-9'), null);
  assert.equal(findRefuseCase('R19-0'), null);
  assert.equal(findRefuseCase('R19-10'), null);
  assert.equal(findRefuseCase(''), null);
  assert.equal(findRefuseCase(null), null);
  assert.equal(findRefuseCase('R19-1')?.code, 'R19-1');
});

test('枚举：状态词表固定四个取值，没有自由文本', () => {
  assert.deepEqual([...REFUSE_STATUSES], ['hit', 'difference', 'undetermined', 'not_applicable']);
});

test('错误码：词表固定，码与中文诊断分离', () => {
  assert.equal(new Set(REFUSE_ERROR_CODE_VALUES).size, REFUSE_ERROR_CODE_VALUES.length, '错误码不得重复');
  assert.equal(REFUSE_ERROR_CODE_VALUES.length, 6);
  for (const code of REFUSE_ERROR_CODE_VALUES) {
    assert.match(code, /^refuse_[a-z_]+$/, '错误码须是固定词表，不得含自由文本');
  }
});

test('与金标准情形表一致（tests/gold/refuse-codes.json 与生产枚举逐项相等）', () => {
  const file = 'tests/gold/refuse-codes.json';
  assert.ok(existsSync(file), '先跑人工标注任务时落下的情形表');
  const ref = JSON.parse(readFileSync(file, 'utf8')) as {
    codes: { code: string; label: string; evidence_required: string[] }[];
  };
  assert.equal(ref.codes.length, REFUSE_CASES.length);
  for (const c of REFUSE_CASES) {
    const found = ref.codes.find((x) => x.code === c.code);
    assert.ok(found, `${c.code} 应在金标准情形表内`);
    assert.equal(found.label, c.label, `${c.code} 原文表述须逐字一致`);
    assert.deepEqual(found.evidence_required, c.evidence_required, `${c.code} 留痕要求须逐项一致`);
  }
});

/* ------------------------------------------------------------------ *
 * 命中：六情形逐条
 * ------------------------------------------------------------------ */

for (const refuseCase of REFUSE_CASES) {
  test(`命中：情形${refuseCase.item_no}（${refuseCase.code}）证据齐全 → 判「命中第十九条」`, () => {
    const assessment = assessRefuse(
      subject({
        refuse: { reason_code: refuseCase.code, evidence: evidenceOf(refuseCase.code) },
        record: record({ waiver_amount: 0, payable_amount: 22000 }),
      }),
    );
    assert.equal(assessment.status, 'hit');
    assert.equal(assessment.verdict, 'refuse');
    assert.equal(assessment.reason_code, refuseCase.code);
    assert.equal(assessment.reason_item_no, refuseCase.item_no);
    assert.deepEqual(assessment.basis_clauses, [REFUSE_BASIS, REFUSE_BASIS_CHARGE]);
    assert.deepEqual(assessment.missing_evidence, []);
    assert.equal(assessment.error_code, null);
    // 应收 = 实际发生的医疗服务费用，不是目录原价。
    assert.equal(assessment.expected_payable_cents, 22000);
    assert.equal(assessment.actual_payable_cents, 22000);
    assert.match(assessment.reasons.join('；'), /实际发生的医疗服务费用 220\.00/);
    assert.match(assessment.reasons.join('；'), /不判互认减免/);
  });
}

test('命中：留痕文本带括号说明也算留痕（入站写的是自由文本）', () => {
  const assessment = assessRefuse(
    subject({
      refuse: {
        reason_code: 'R19-4',
        evidence: ['急诊急救记录（2026-11-20 夜班）', '急诊医师签认（李医师）'],
      },
    }),
  );
  assert.equal(assessment.status, 'hit');
  assert.equal(assessment.verdict, 'refuse');
});

/* ------------------------------------------------------------------ *
 * 未留痕反例：不得直接命中
 * ------------------------------------------------------------------ */

for (const refuseCase of REFUSE_CASES) {
  test(`未留痕反例：情形${refuseCase.item_no}（${refuseCase.code}）证据为空 → 判「不可判定」并指名缺哪几项`, () => {
    const assessment = assessRefuse(
      subject({ refuse: { reason_code: refuseCase.code, evidence: [] } }),
    );
    assert.equal(assessment.status, 'undetermined', '证据未留痕不得命中');
    assert.equal(assessment.verdict, 'undetermined');
    assert.notEqual(assessment.verdict, 'refuse');
    assert.equal(assessment.error_code, REFUSE_ERROR_CODES.evidenceMissing);
    assert.deepEqual(assessment.missing_evidence, refuseCase.evidence_required);
    assert.match(assessment.reasons.join('；'), /证据未留痕/);
    assert.match(assessment.reasons.join('；'), new RegExp(refuseCase.evidence_required[0]));
    assert.deepEqual(assessment.basis_clauses, [REFUSE_BASIS], '不可判定只引第十九条');
  });
}

test('证据不齐：只留一半 → 判「不可判定」并指名缺哪一项', () => {
  const assessment = assessRefuse(
    subject({ refuse: { reason_code: 'R19-6', evidence: ['科主任意见'] } }),
  );
  assert.equal(assessment.status, 'undetermined');
  assert.equal(assessment.error_code, REFUSE_ERROR_CODES.evidenceIncomplete);
  assert.deepEqual(assessment.missing_evidence, ['经治医师签认']);
  assert.match(assessment.reasons.join('；'), /缺 经治医师签认/);
});

test('证据与情形不符：留的是另一种情形的证据 → 判「不可判定」并指名属哪种情形', () => {
  const assessment = assessRefuse(
    subject({ refuse: { reason_code: 'R19-1', evidence: evidenceOf('R19-2') } }),
  );
  assert.equal(assessment.status, 'undetermined');
  assert.equal(assessment.error_code, REFUSE_ERROR_CODES.evidenceMismatch);
  assert.equal(assessment.mismatched_case_code, 'R19-2');
  assert.match(assessment.reasons.join('；'), /留的却是情形（二）/);
});

/* ------------------------------------------------------------------ *
 * 非法情形码：拒绝并报固定错误码
 * ------------------------------------------------------------------ */

for (const illegal of ['R19-9', 'R19-0', 'R19-10']) {
  test(`非法情形码 ${illegal}：拒绝 + 报固定错误码，不得当作未命中放行`, () => {
    const assessment = assessRefuse(
      subject({ refuse: { reason_code: illegal, evidence: evidenceOf('R19-1') } }),
    );
    assert.equal(assessment.status, 'undetermined');
    assert.equal(assessment.verdict, 'undetermined');
    assert.notEqual(assessment.verdict, 'refuse');
    assert.equal(assessment.error_code, REFUSE_ERROR_CODES.reasonCodeInvalid);
    assert.match(assessment.reasons.join('；'), /情形码非法/);
    assert.match(assessment.reasons.join('；'), /R19-1、R19-2、R19-3、R19-4、R19-5、R19-6/);
  });
}

test('非法码的核验先于证据核验（码不合法时留了什么证据都无从谈起）', () => {
  const withEvidence = assessRefuse(
    subject({ refuse: { reason_code: 'R19-99', evidence: evidenceOf('R19-1') } }),
  );
  const withoutEvidence = assessRefuse(subject({ refuse: { reason_code: 'R19-99', evidence: [] } }));
  assert.equal(withEvidence.error_code, REFUSE_ERROR_CODES.reasonCodeInvalid);
  assert.equal(withoutEvidence.error_code, REFUSE_ERROR_CODES.reasonCodeInvalid);
});

/* ------------------------------------------------------------------ *
 * 命中 ≠ 减免：金额口径必须自洽
 * ------------------------------------------------------------------ */

test('命中情形下仍申报互认减免 → 判「有差异」（不判减免）', () => {
  const assessment = assessRefuse(
    subject({
      refuse: { reason_code: 'R19-1', evidence: evidenceOf('R19-1') },
      record: record({ waiver_amount: 5000, payable_amount: 22000 }),
    }),
  );
  assert.equal(assessment.status, 'difference');
  assert.equal(assessment.verdict, 'difference');
  assert.equal(assessment.error_code, null);
  assert.match(assessment.reasons.join('；'), /仍申报互认减免 50\.00/);
  assert.deepEqual(assessment.basis_clauses, [...REFUSE_BASIS_CLAUSES]);
});

test('命中情形下实收与实际发生费用对不上 → 判「有差异」', () => {
  const assessment = assessRefuse(
    subject({
      refuse: { reason_code: 'R19-1', evidence: evidenceOf('R19-1') },
      record: record({ waiver_amount: 0, payable_amount: 23000 }),
    }),
  );
  assert.equal(assessment.status, 'difference');
  assert.equal(assessment.verdict, 'difference');
  assert.equal(assessment.expected_payable_cents, 22000);
  assert.equal(assessment.diff_cents, 1000);
  assert.match(assessment.reasons.join('；'), /实收与实际发生费用不符/);
});

test('容差边界：实收与实际发生费用差 0.01 元（1 分）仍判命中', () => {
  const assessment = assessRefuse(
    subject({
      refuse: { reason_code: 'R19-1', evidence: evidenceOf('R19-1') },
      record: record({ waiver_amount: 0, payable_amount: 22001 }),
    }),
  );
  assert.equal(assessment.status, 'hit');
  assert.equal(assessment.diff_cents, 1);
});

test('容差边界：实收与实际发生费用差 0.02 元（2 分）判有差异', () => {
  const assessment = assessRefuse(
    subject({
      refuse: { reason_code: 'R19-1', evidence: evidenceOf('R19-1') },
      record: record({ waiver_amount: 0, payable_amount: 22002 }),
    }),
  );
  assert.equal(assessment.status, 'difference');
  assert.equal(assessment.diff_cents, 2);
});

/* ------------------------------------------------------------------ *
 * 缺失 ≠ 零
 * ------------------------------------------------------------------ */

test('缺失 ≠ 零：院内侧未取到 → 判「不可判定」（不是「实际发生费用为 0」）', () => {
  const assessment = assessRefuse(
    subject({
      refuse: { reason_code: 'R19-1', evidence: evidenceOf('R19-1') },
      his_side_available: false,
    }),
  );
  assert.equal(assessment.status, 'undetermined');
  assert.equal(assessment.verdict, 'undetermined');
  assert.equal(assessment.error_code, REFUSE_ERROR_CODES.actualFeeUnavailable);
  assert.equal(assessment.expected_payable_cents, null, '算不出实际发生费用时不给数字');
  assert.match(assessment.reasons.join('；'), /院内收费行未取到/);
});

test('缺失 ≠ 零：14 类汇总缺类目 → 判「不可判定」并指名缺哪一类', () => {
  const classes = emptyChargeClasses();
  delete (classes as Record<string, number | undefined>)['检查'];
  const assessment = assessRefuse(
    subject({
      refuse: { reason_code: 'R19-1', evidence: evidenceOf('R19-1') },
      charges: [],
      charge_classes: classes,
    }),
  );
  assert.equal(assessment.status, 'undetermined');
  assert.equal(assessment.error_code, REFUSE_ERROR_CODES.actualFeeUnavailable);
  assert.match(assessment.reasons.join('；'), /未报：检查/);
});

test('缺失 ≠ 零：申报减免额未取到 → 判「不可判定」（没法判断是否误判减免）', () => {
  const assessment = assessRefuse(
    subject({
      refuse: { reason_code: 'R19-1', evidence: evidenceOf('R19-1') },
      record: record({ waiver_amount: null, payable_amount: 22000 }),
    }),
  );
  assert.equal(assessment.status, 'undetermined');
  assert.equal(assessment.error_code, REFUSE_ERROR_CODES.declaredWaiverMissing);
});

/* ------------------------------------------------------------------ *
 * 实际发生费用的取数
 * ------------------------------------------------------------------ */

test('实际发生费用：明细行优先，退回 14 类汇总', () => {
  const withLines = resolveActualFee({
    record: record(),
    charges: [{ charge_class: '检查', amount: 22000, item: '复查' }],
    charge_classes: { ...emptyChargeClasses(), 检查: 9999 },
  });
  assert.equal(withLines.cents, 22000);
  assert.equal(withLines.source, 'charge_lines');

  const onlySummary = resolveActualFee({
    record: record(),
    charges: [],
    charge_classes: { ...emptyChargeClasses(), 检查: 22000 },
  });
  assert.equal(onlySummary.cents, 22000);
  assert.equal(onlySummary.source, 'charge_classes');
});

test('实际发生费用：收费行金额缺失 → 不可得（缺失不等于 0）', () => {
  const result = resolveActualFee({
    record: record(),
    charges: [{ charge_class: '检查', amount: null as unknown as number, item: '复查' }],
  });
  assert.equal(result.cents, null);
  assert.match(String(result.reason), /缺失不等于 0/);
});

/* ------------------------------------------------------------------ *
 * 本条不带情形码
 * ------------------------------------------------------------------ */

test('本条未带情形码 → 不属本模块（结论交回上层，不是「未命中」）', () => {
  const assessment = assessRefuse(subject({ refuse: { reason_code: null, evidence: [] } }));
  assert.equal(assessment.status, 'not_applicable');
  assert.equal(assessment.verdict, null);
  assert.equal(assessment.error_code, null);
  assert.deepEqual(assessment.basis_clauses, []);
});

/* ------------------------------------------------------------------ *
 * 证据核验原语
 * ------------------------------------------------------------------ */

test('证据核验：缺哪几项、属哪种情形，都指名', () => {
  const r1 = findRefuseCase('R19-1') as NonNullable<ReturnType<typeof findRefuseCase>>;
  assert.deepEqual(missingEvidenceFor(r1, evidenceOf('R19-1')), []);
  assert.deepEqual(missingEvidenceFor(r1, ['经治医师签认']), [
    '病情变化记录',
    '结果与临床表现、疾病诊断比对说明',
  ]);
  assert.equal(matchEvidenceCase(evidenceOf('R19-2'), 'R19-1')?.code, 'R19-2');
  assert.equal(matchEvidenceCase(evidenceOf('R19-1'), 'R19-1'), null, '自身不算「属另一种情形」');
  assert.equal(matchEvidenceCase([], 'R19-1'), null);
});

/* ------------------------------------------------------------------ *
 * 金标准上的模块级核对
 * ------------------------------------------------------------------ */

const MODULE_REPORT = 'reports/gold-module-refuse.json';

test('第十九条模块报告已落盘且计数自洽（reports/gold-module-refuse.json）', () => {
  assert.ok(existsSync(MODULE_REPORT), '先跑 npm run gold:refuse 生成模块报告');
  const report = JSON.parse(readFileSync(MODULE_REPORT, 'utf8'));
  assert.equal(report.module, 'refuse');
  assert.equal(report.rule, 'R3');
  assert.equal(report.totals.judgement_set, 62);

  // 三个数相加 = 本模块负责的样例数。
  const owned = report.owned_counts;
  assert.equal(owned.hit + owned.difference + owned.undetermined, report.totals.owned_by_this_module);
  // 四个数相加 = 通过判定集。
  const c = report.counts;
  assert.equal(c.hit + c.difference + c.undetermined + c.skipped, report.totals.judgement_set);

  assert.ok(report.checks.counts_sum_to_judgement_set);
  assert.ok(report.checks.owned_counts_sum_to_owned_total);
  assert.ok(report.checks.every_undetermined_names_reason);
  assert.ok(report.checks.every_undetermined_has_error_code);
  assert.ok(report.checks.every_hit_has_full_evidence);
  assert.ok(report.checks.every_hit_has_expected_payable);
  assert.ok(report.checks.no_illegal_code_hit);
  assert.ok(report.checks.illegal_code_rejected);
});

test('金标准：六条命中样例全部判「命中第十九条」，且依据条款号与人工标注一致', () => {
  const report = JSON.parse(readFileSync(MODULE_REPORT, 'utf8')) as {
    cases: {
      case_id: string;
      category: string;
      status: string;
      verdict: string | null;
      basis_clauses: string[];
      basis_agrees_with_gold: boolean | null;
      gold_expected_verdict: string;
    }[];
  };
  const hits = report.cases.filter((c) => c.category === 'refuse_hit');
  assert.equal(hits.length, 6);
  for (const c of hits) {
    assert.equal(c.status, 'hit', `${c.case_id} 应判命中`);
    assert.equal(c.verdict, 'refuse');
    assert.equal(c.gold_expected_verdict, '命中第十九条');
    assert.equal(c.basis_agrees_with_gold, true, `${c.case_id} 依据条款号应与人工标注相等`);
  }
});

test('金标准：未留痕 / 非法码 / 证据不符 / 证据不齐共 12 条负样本全部判「不可判定」', () => {
  const report = JSON.parse(readFileSync(MODULE_REPORT, 'utf8')) as {
    cases: {
      case_id: string;
      category: string;
      status: string;
      verdict: string | null;
      error_code: string | null;
      gold_expected_verdict: string;
    }[];
  };
  const negatives = report.cases.filter((c) =>
    ['refuse_unmarked', 'refuse_invalid_code', 'refuse_evidence_mismatch', 'refuse_evidence_incomplete'].includes(
      c.category,
    ),
  );
  assert.equal(negatives.length, 12);
  for (const c of negatives) {
    assert.equal(c.status, 'undetermined', `${c.case_id} 应判不可判定`);
    assert.equal(c.verdict, 'undetermined');
    assert.equal(c.gold_expected_verdict, '不可判定');
    assert.ok(c.error_code && c.error_code.startsWith('refuse_'), `${c.case_id} 应带固定错误码`);
  }
});

test('金标准：本模块负责的 18 条与人工标注逐条一致（无不一致）', () => {
  const report = JSON.parse(readFileSync(MODULE_REPORT, 'utf8')) as {
    label_disagreements: { case_id: string }[];
    checks: { label_agreement: number; label_disagreement_count: number };
    totals: { owned_by_this_module: number };
  };
  assert.equal(report.totals.owned_by_this_module, 18);
  assert.equal(report.checks.label_disagreement_count, 0);
  assert.deepEqual(report.label_disagreements, []);
  assert.equal(report.checks.label_agreement, 18);
});
