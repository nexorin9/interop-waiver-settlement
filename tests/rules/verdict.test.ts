/**
 * 判定内核⑧：四态结论汇流（结论 + 依据条款号 + 来源行号 + 目录版本）的单测。
 *
 * 本模块守六件事：
 *   1. **四态是契约** —— 一致 / 有差异 / 不可判定 / 命中第十九条，固定词表，
 *      无自由文本；每条判定输出都带非空的 `source_line_no` 与 `basis_clause`。
 *   2. **R1–R12 各有一例** —— 每条规则都要能被点名：期望结论是什么、
 *      依据是哪一条条款，说得出才算数。
 *   3. **不可判定不得降级** —— 孤儿记录、目录缺失、第十九条判不了的样例，
 *      总装之后结论仍必须是「不可判定」，不得变成「一致」或「有差异」。
 *   4. **依据逐条保留** —— 多层同时命中时取最严重的结论，但每一条依据
 *      条款号都要留着（不得只留一条）。
 *   5. **守护项保守失败** —— 禁列语义（R9）、发现项缺依据（R11）、
 *      来源行号缺失（R12）一律降为「不可判定」并记固定错误码。
 *   6. **金标准对拍** —— 在人工标注夹具上逐例比对，人工标的「不可判定」
 *      一次都不许被本产品判成「一致」。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { CHARGE_CLASSES, type ChargeClass } from '../../src/rules/charge-classes.ts';
import type { CatalogSnapshot } from '../../src/rules/catalog.ts';
import type { WaiverRecord } from '../../src/adapters/waiver-record.ts';
import {
  FORBIDDEN_SETTLEMENT_TERMS,
  VERDICT_ERROR_CODES,
  VERDICT_LABELS,
  VERDICT_PRIORITY,
  VERDICT_RULES,
  VERDICT_SEVERITY,
  assembleVerdict,
  judge,
  judgeRecord,
  type Verdict,
  type VerdictFinding,
} from '../../src/rules/verdict.ts';

const CATALOG: CatalogSnapshot = JSON.parse(
  readFileSync(new URL('../../tests/gold/catalog/2026-Q1.json', import.meta.url), 'utf8'),
);

/** 一条齐全的减免记录（单位：分）。 */
function record(patch: Partial<WaiverRecord> = {}): WaiverRecord {
  return {
    case_id: 'CASE-V8-0001',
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

/** 一份齐全的 14 类费用表（单位：分）。 */
function classes(patch: Partial<Record<ChargeClass, number | null>> = {}): Record<ChargeClass, number> {
  const out = {} as Record<ChargeClass, number>;
  for (const cls of CHARGE_CLASSES) out[cls] = 0;
  out.诊察 = 2000;
  return { ...out, ...patch };
}

/** 一份齐全的支付分项（单位：分）。 */
function breakdown(patch: Partial<Record<string, number | null>> = {}): Record<string, number | null> {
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

/** 一份齐全的输入（三源齐、结算侧齐）。 */
function input(patch: Record<string, unknown> = {}) {
  return {
    record: record(),
    catalog: CATALOG,
    charges: [{ charge_class: '诊察', amount: 2000, item: '影像诊断费' }],
    charge_classes: classes(),
    charge_total: 2000,
    payment_breakdown: breakdown(),
    refuse: null,
    ...patch,
  } as Parameters<typeof judgeRecord>[0];
}

/* ------------------------------------------------------------------ *
 * 1. 四态是契约
 * ------------------------------------------------------------------ */

test('四态结论固定词表：四个状态、四个中文名、严重度从重到轻', () => {
  assert.deepEqual(VERDICT_PRIORITY, ['undetermined', 'difference', 'refuse', 'consistent']);
  assert.deepEqual(Object.keys(VERDICT_LABELS).sort(), [
    'consistent',
    'difference',
    'refuse',
    'undetermined',
  ]);
  assert.equal(VERDICT_LABELS.consistent, '一致');
  assert.equal(VERDICT_LABELS.difference, '有差异');
  assert.equal(VERDICT_LABELS.undetermined, '不可判定');
  assert.equal(VERDICT_LABELS.refuse, '命中第十九条');
  // 严重度严格递减：不可判定 > 有差异 > 命中第十九条 > 一致
  assert.ok(VERDICT_SEVERITY.undetermined > VERDICT_SEVERITY.difference);
  assert.ok(VERDICT_SEVERITY.difference > VERDICT_SEVERITY.refuse);
  assert.ok(VERDICT_SEVERITY.refuse > VERDICT_SEVERITY.consistent);
});

test('每条判定输出都带非空的来源行号与依据条款号', () => {
  const result = judgeRecord(input());
  assert.equal(result.source_line_no, 12);
  assert.ok(result.basis_clause.length > 0, '依据条款号不得为空');
  assert.ok(result.basis_clauses.length > 0, '依据条款号清单不得为空');
  assert.ok(result.reasons.length > 0, '每条判定都要有中文理由');
  assert.equal(result.catalog_version, '2026-Q1', '判定必须带互认目录版本');
  // 依据清单不得出现重复项
  assert.equal(new Set(result.basis_clauses).size, result.basis_clauses.length);
});

/* ------------------------------------------------------------------ *
 * 2. R1–R12 各命中一例
 * ------------------------------------------------------------------ */

test('R1：互认后仍收检查检验费 → 有差异，依据第十八条与第二十八条', () => {
  const result = judgeRecord(
    input({
      charges: [
        { charge_class: '诊察', amount: 2000, item: '影像诊断费' },
        { charge_class: '检查', amount: 22000, item: 'CT检查费' },
      ],
      charge_classes: classes({ 检查: 22000 }),
      charge_total: 24000,
      payment_breakdown: breakdown({ 金额合计: 24000, 个人负担: 24000, 个人支付: 24000 }),
    }),
  );
  assert.equal(result.verdict, 'difference');
  assert.ok(result.basis_clauses.includes('国卫医发〔2022〕6号 第十八条'));
  assert.ok(result.basis_clauses.includes('国卫医发〔2022〕6号 第二十八条'));
  assert.ok(result.rules.includes('R1'));
});

test('R2：实收与应收口径对不上 → 有差异，依据第二十八条', () => {
  const result = judgeRecord(
    input({
      record: record({ original_amount: 22000, waiver_amount: 20000, payable_amount: 5000 }),
      charge_classes: classes({ 诊察: 2000 }),
      charge_total: 2000,
      payment_breakdown: breakdown(),
    }),
  );
  assert.equal(result.verdict, 'difference');
  assert.ok(result.basis_clauses.includes('国卫医发〔2022〕6号 第二十八条'));
  assert.ok(result.rules.includes('R2'));
});

test('R2b：申报减免额与实收不自洽 → 有差异，依据第二十八条', () => {
  const result = judgeRecord(
    input({
      record: record({ original_amount: 22000, waiver_amount: 22000, payable_amount: 2000 }),
    }),
  );
  assert.equal(result.verdict, 'difference');
  assert.ok(result.basis_clauses.includes('国卫医发〔2022〕6号 第二十八条'));
  assert.ok(result.rules.includes('R2b'));
  assert.match(result.reasons.join('；'), /申报减免额/);
});

test('R3：命中第十九条 → 命中第十九条，依据第十九条与第二十八条', () => {
  const result = judgeRecord(
    input({
      record: record({ original_amount: 22000, waiver_amount: 0, payable_amount: 22000 }),
      charges: [{ charge_class: '检查', amount: 22000, item: '复查CT检查费' }],
      charge_classes: classes({ 诊察: 0, 检查: 22000 }),
      charge_total: 22000,
      payment_breakdown: breakdown({ 金额合计: 22000, 个人负担: 22000, 个人支付: 22000 }),
      refuse: {
        reason_code: 'R19-1',
        evidence: ['病情变化记录', '结果与临床表现、疾病诊断比对说明', '经治医师签认'],
      },
    }),
  );
  assert.equal(result.verdict, 'refuse');
  assert.equal(VERDICT_LABELS[result.verdict], '命中第十九条');
  assert.ok(result.basis_clauses.includes('国卫医发〔2022〕6号 第十九条'));
  assert.ok(result.basis_clauses.includes('国卫医发〔2022〕6号 第二十八条'));
  // 命中第十九条时不得再用「重复收取检查费」去判它多收了
  assert.ok(
    result.unevaluated_layers.some((t) => t.includes('第十九条')),
    '第十九条命中时应收口径层须标为不适用',
  );
  assert.ok(!result.reasons.join('；').includes('互认后仍收取检查检验费'));
});

test('R4：目录外项目 → 不可判定，依据第十三条与第十五条', () => {
  const result = judgeRecord(
    input({ record: record({ project_code: 'PRJ-EX-999', project_name: '目录外项目' }) }),
  );
  assert.equal(result.verdict, 'undetermined');
  assert.ok(result.basis_clauses.includes('国卫医发〔2022〕6号 第十三条'));
  assert.ok(result.basis_clauses.includes('国卫医医发〔2022〕6号 第十五条') === false);
  assert.ok(result.basis_clauses.includes('国卫医发〔2022〕6号 第十五条'));
  assert.ok(result.rules.includes('R4'));
});

test('R4：未标 HR 标志的项目 → 不可判定，依据第十三条', () => {
  const result = judgeRecord(
    input({
      record: record({ project_code: 'PRJ-CT-ENTRY', project_name: '增强CT扫描（未参加质量评价）' }),
    }),
  );
  assert.equal(result.verdict, 'undetermined');
  assert.ok(result.basis_clauses.includes('国卫医发〔2022〕6号 第十三条'));
  assert.match(result.reasons.join('；'), /HR/);
});

test('R5：勾稽恒等式不平 → 有差异，依据医保办发〔2021〕34号', () => {
  const result = judgeRecord(
    input({
      payment_breakdown: breakdown({ 金额合计: 2000, 个人负担: 3000, 个人支付: 3000 }),
    }),
  );
  assert.equal(result.verdict, 'difference');
  assert.ok(result.basis_clauses.includes('医保办发〔2021〕34号'));
  assert.ok(result.rules.includes('R5'));
});

test('R6：14 类费用合计与分类金额合计对不上 → 有差异，依据结算清单字段规范 §1', () => {
  const result = judgeRecord(
    input({
      charge_classes: classes({ 诊察: 2000 }),
      charge_total: 3000,
      payment_breakdown: breakdown({ 金额合计: 3000, 个人负担: 3000, 个人支付: 3000 }),
    }),
  );
  assert.equal(result.verdict, 'difference');
  assert.ok(result.basis_clauses.includes('医保结算清单字段规范 §1'));
  assert.ok(result.rules.includes('R6'));
});

test('R7：必填缺失 → 不可判定并指名缺哪个字段，依据结算清单字段规范 §3', () => {
  const result = judgeRecord(input({ record: record({ original_amount: null }) }));
  assert.equal(result.verdict, 'undetermined');
  assert.ok(result.basis_clauses.includes('医保结算清单字段规范 §3'));
  assert.ok(result.rules.includes('R7'));
  assert.match(result.reasons.join('；'), /目录原价/);
});

test('R8：缺机构编码 → 不可判定并指名缺哪个键', () => {
  const result = judgeRecord(input({ record: record({ institution_code: null }) }));
  assert.equal(result.verdict, 'undetermined');
  assert.ok(result.rules.includes('R8'));
  assert.match(result.reasons.join('；'), /机构编码/);
});

test('R9：出现「拒付 / 核减」一类禁列语义 → 守护项拦下并判不可判定', () => {
  const finding: VerdictFinding = {
    rule: 'R5',
    verdict: 'difference',
    basis_clauses: ['医保办发〔2021〕34号'],
    reasons: ['本院申报的减免将被医保核减'],
    error_codes: [],
  };
  const result = assembleVerdict({ record: record(), findings: [finding] });
  assert.equal(result.verdict, 'undetermined');
  assert.ok(result.error_codes.includes(VERDICT_ERROR_CODES.forbiddenSemantics));
  assert.match(result.reasons.join('；'), /禁列语义/);
  // 守护项本身不得引入禁列词
  for (const term of FORBIDDEN_SETTLEMENT_TERMS) {
    assert.ok(!result.reasons.join('；').includes(term), `守护理由不得出现禁列词「${term}」`);
  }
});

test('R10：记录里带了诊断字段 → 结论与依据不受影响，只登记不据此判定', () => {
  const base = judgeRecord(input());
  const withDiagnosis = judgeRecord(
    input({
      record: record({
        // 病案首页主诊断：本产品只按结算清单与收费行口径判定，不得据此校验
        ...({ 主诊断: '胸部CT检查所见' } as Record<string, unknown>),
      } as Partial<WaiverRecord>),
    }),
  );
  assert.equal(withDiagnosis.verdict, base.verdict);
  assert.deepEqual(withDiagnosis.basis_clauses, base.basis_clauses);
  assert.ok(withDiagnosis.rules.includes('R10'));
  assert.ok(base.rules.includes('R10') === false, '不带诊断字段时不应登记 R10');
});

test('R11：发现项缺依据或缺理由 → 不做抹平，降为不可判定', () => {
  const noBasis: VerdictFinding = {
    rule: 'R5',
    verdict: 'difference',
    basis_clauses: [],
    reasons: ['勾稽不平'],
    error_codes: [],
  };
  const result = assembleVerdict({ record: record(), findings: [noBasis] });
  assert.equal(result.verdict, 'undetermined');
  assert.ok(result.error_codes.includes(VERDICT_ERROR_CODES.findingIncomplete));
  assert.match(result.reasons.join('；'), /显式呈现/);
});

test('R12：来源行号缺失 → 无法举证，判不可判定并记固定错误码', () => {
  const result = judgeRecord(input({ record: record({ source_line_no: 0 }) }));
  assert.equal(result.verdict, 'undetermined');
  assert.ok(result.error_codes.includes(VERDICT_ERROR_CODES.sourceLineMissing));
});

/* ------------------------------------------------------------------ *
 * 3. 不可判定不得降级
 * ------------------------------------------------------------------ */

test('不可判定不得降级：孤儿记录与目录缺失样例总装后仍是不可判定', () => {
  const orphan = judgeRecord(input({ record: record({ institution_code: null }) }));
  assert.equal(orphan.verdict, 'undetermined');
  assert.notEqual(orphan.verdict, 'consistent');
  assert.notEqual(orphan.verdict, 'difference');

  const catalogMissing = judgeRecord(
    input({ record: record({ project_code: 'PRJ-EX-999', project_name: '目录外项目' }) }),
  );
  assert.equal(catalogMissing.verdict, 'undetermined');
  assert.notEqual(catalogMissing.verdict, 'consistent');
  assert.notEqual(catalogMissing.verdict, 'difference');

  // 第十九条判不了（情形码在、证据不齐）时，也不得降成「一致」或「有差异」
  const refuseUndetermined = judgeRecord(
    input({
      charges: [
        { charge_class: '诊察', amount: 2000, item: '影像诊断费' },
        { charge_class: '检查', amount: 22000, item: 'CT检查费' },
      ],
      charge_classes: classes({ 检查: 22000 }),
      charge_total: 24000,
      refuse: { reason_code: 'R19-1', evidence: [] },
    }),
  );
  assert.equal(refuseUndetermined.verdict, 'undetermined');
  assert.notEqual(refuseUndetermined.verdict, 'consistent');
  assert.notEqual(refuseUndetermined.verdict, 'difference');
});

test('不可判定不得降级：任一层判不了，整体就不是「一致」', () => {
  const findings: VerdictFinding[] = [
    { rule: 'R4', verdict: 'consistent', basis_clauses: ['国卫医发〔2022〕6号 第十三条'], reasons: ['目录符合性通过'], error_codes: [] },
    { rule: 'R7', verdict: 'consistent', basis_clauses: [], reasons: ['必填齐全'], error_codes: [] },
    { rule: 'R5', verdict: 'undetermined', basis_clauses: ['医保办发〔2021〕34号'], reasons: ['支付分项未取全'], error_codes: [] },
  ];
  const result = assembleVerdict({ record: record(), findings });
  assert.equal(result.verdict, 'undetermined');
});

/* ------------------------------------------------------------------ *
 * 4. 依据逐条保留
 * ------------------------------------------------------------------ */

test('依据聚合：多层同时命中时取最严重结论，依据条款号逐条保留', () => {
  const findings: VerdictFinding[] = [
    { rule: 'R4', verdict: 'consistent', basis_clauses: ['国卫医发〔2022〕6号 第十三条'], reasons: ['目录符合性通过'], error_codes: [] },
    { rule: 'R2', verdict: 'difference', basis_clauses: ['国卫医发〔2022〕6号 第十八条', '国卫医发〔2022〕6号 第二十八条'], reasons: ['应收口径不符'], error_codes: [] },
    { rule: 'R5', verdict: 'difference', basis_clauses: ['医保办发〔2021〕34号'], reasons: ['勾稽不平'], error_codes: [] },
  ];
  const result = assembleVerdict({ record: record(), findings });
  assert.equal(result.verdict, 'difference');
  assert.ok(result.basis_clauses.length >= 3, '依据条款号必须逐条保留，不得只留一条');
  for (const clause of [
    '国卫医发〔2022〕6号 第十三条',
    '国卫医发〔2022〕6号 第十八条',
    '国卫医发〔2022〕6号 第二十八条',
    '医保办发〔2021〕34号',
  ]) {
    assert.ok(result.basis_clauses.includes(clause), `依据条款号缺「${clause}」`);
  }
  // 主导发现是层级最高的那条（差异），主依据取它的第一条
  assert.equal(result.basis_clause, '国卫医发〔2022〕6号 第十八条');
});

test('汇流后规则号可追溯：findings 与 rules 一一对应', () => {
  const result = judgeRecord(input());
  assert.ok(result.findings.length >= 3, '汇流结果必须留下逐层发现');
  assert.deepEqual(result.rules, [...new Set(result.findings.map((f) => f.rule))]);
  for (const rule of result.rules) {
    assert.ok(VERDICT_RULES.includes(rule), `规则号「${rule}」不在固定词表内`);
  }
});

test('结算侧未取到时标注「本层未核」，不得当成「勾稽通过」', () => {
  const result = judgeRecord({
    record: record(),
    catalog: CATALOG,
  });
  assert.ok(
    result.unevaluated_layers.some((t) => t.includes('R5')),
    '勾稽恒等式未取数时必须标为未核',
  );
  assert.ok(
    result.unevaluated_layers.some((t) => t.includes('R6')),
    '14 类合计未取数时必须标为未核',
  );
});

/* ------------------------------------------------------------------ *
 * 5. 金标准对拍
 * ------------------------------------------------------------------ */

/**
 * 夹具内**已登记**的人工标注分歧：GOLD-0019 人工标「一致」，但它的申报
 * 减免额与实收差 20 元，按 R2b 判「有差异」；同形状的 GOLD-0061 人工标的是
 * 「有差异」。判定内核③ 的模块报告已把它记进 label_disagreements 留科室复核，
 * 这里显式登记，**出现新分歧即视为回归**。
 */
const KNOWN_LABEL_DISAGREEMENTS = new Set(['GOLD-0019']);

test('金标准对拍：逐例比对结论与依据，人工标的「不可判定」一次都不许被当成「一致」', () => {
  const casesPath = new URL('../../tests/gold/cases.jsonl', import.meta.url);
  const rows = readFileSync(casesPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));

  assert.ok(rows.length >= 60, '金标准夹具不得少于 60 例');

  const catalogs = new Map<string, CatalogSnapshot>();
  for (const version of ['2026-Q1', '2025-Q4']) {
    catalogs.set(
      version,
      JSON.parse(
        readFileSync(new URL(`../../tests/gold/catalog/${version}.json`, import.meta.url), 'utf8'),
      ),
    );
  }

  const disagreements: string[] = [];
  const basisMisses: string[] = [];
  let falseAccept = 0;

  for (const row of rows) {
    const i = row.input;
    const result = judgeRecord({
      record: i.record,
      catalog: catalogs.get(i.catalog_version ?? '') ?? null,
      charges: i.his_charges ?? null,
      charge_classes: i.charge_classes ?? null,
      charge_total: i.charge_total ?? null,
      payment_breakdown: i.payment_breakdown ?? null,
      refuse: i.refuse ?? null,
    });

    const got = VERDICT_LABELS[result.verdict];
    if (got !== row.expected_verdict) disagreements.push(row.case_id);

    // 依据覆盖：人工标注援引的每一条条款，本产品的依据清单里都要有
    const goldBasis: string[] = Array.isArray(row.expected_basis) ? row.expected_basis : [];
    if (!goldBasis.every((clause) => result.basis_clauses.includes(clause))) {
      basisMisses.push(row.case_id);
    }

    // 零容忍红线：人工标的「不可判定」不得被本产品判成「一致」
    if (row.expected_verdict === '不可判定' && result.verdict === 'consistent') {
      falseAccept += 1;
    }
  }

  assert.equal(falseAccept, 0, '把「不可判定」判成「一致」是不可接受的（false_accept_on_undetermined）');
  assert.deepEqual(basisMisses, [], '依据条款号必须覆盖人工标注援引的每一条');
  assert.deepEqual(
    [...disagreements].filter((id) => !KNOWN_LABEL_DISAGREEMENTS.has(id)),
    [],
    '出现金标准之外的新分歧（已登记的 GOLD-0019 除外）',
  );
  assert.ok(disagreements.length <= KNOWN_LABEL_DISAGREEMENTS.size);
});

test('金标准对拍：不可判定样例的理由必须指名原因，不得只说「判不了」', () => {
  const rows = readFileSync(new URL('../../tests/gold/cases.jsonl', import.meta.url), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));

  const catalogs = new Map<string, CatalogSnapshot>();
  for (const version of ['2026-Q1', '2025-Q4']) {
    catalogs.set(
      version,
      JSON.parse(
        readFileSync(new URL(`../../tests/gold/catalog/${version}.json`, import.meta.url), 'utf8'),
      ),
    );
  }

  let checked = 0;
  for (const row of rows) {
    if (row.expected_verdict !== '不可判定') continue;
    const i = row.input;
    const result = judgeRecord({
      record: i.record,
      catalog: catalogs.get(i.catalog_version ?? '') ?? null,
      charges: i.his_charges ?? null,
      charge_classes: i.charge_classes ?? null,
      charge_total: i.charge_total ?? null,
      payment_breakdown: i.payment_breakdown ?? null,
      refuse: i.refuse ?? null,
    });
    assert.equal(result.verdict, 'undetermined', `${row.case_id} 结论应为不可判定`);
    const text = result.reasons.join('；');
    assert.ok(text.length > 0, `${row.case_id} 必须有中文理由`);
    // 理由里必须点名某个具体对象（键 / 字段 / 类目 / 条款 / 情形），不能只说「判不了」
    assert.match(
      text,
      /编码|版本|金额|字段|类目|目录|情形|证据|清单|支付|映射|标识|项目/,
      `${row.case_id} 的不可判定理由必须指名具体对象`,
    );
    checked += 1;
  }
  assert.ok(checked >= 20, `不可判定样例数量偏少（${checked}）`);
});

/* ------------------------------------------------------------------ *
 * 6. 便捷入口
 * ------------------------------------------------------------------ */

test('便捷入口 judge(record, catalog) 与 judgeRecord 等价', () => {
  const rec = record();
  const a = judge(rec, CATALOG);
  const b = judgeRecord({ record: rec, catalog: CATALOG });
  assert.equal(a.verdict, b.verdict);
  assert.deepEqual(a.basis_clauses, b.basis_clauses);
  assert.equal(a.source_line_no, b.source_line_no);
});
