/**
 * 判定内核①：实体绑定与孤儿记录（R8）的单测。
 *
 * 覆盖三类缺键各一例（缺 H 码 / 缺项目码 / 缺目录版本），每例都要
 * **指名缺哪个键**；多行同键不合并、逐行保留并标「多行待确认」；
 * 跨机构同名不同码的歧义以目录版本映射表为准，映射缺失即不可判定
 * 并指名缺哪条映射。
 */
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { test } from 'node:test';
import {
  assessEntity,
  assessEntityBatch,
  bindEntity,
  describeOrphan,
  ENTITY_BASIS,
  ENTITY_FIELD_LABELS,
  resolveMapping,
  type CatalogSnapshot,
} from '../../src/rules/entity.ts';
import type { WaiverRecord } from '../../src/adapters/waiver-record.ts';

/** 造一条最小可用的记录：只填实体键与金额，其余留默认。 */
function makeRecord(patch: Partial<WaiverRecord> = {}): WaiverRecord {
  return {
    case_id: 'CASE-ENTITY-0001',
    batch_no: 'BATCH-EXAMPLE-ENTITY',
    institution_code: 'H000000000000010',
    project_code: 'PRJ-CT-CHEST',
    project_name: '常规胸部CT平扫',
    patient_ref: '脱敏居民-001',
    catalog_version: '2026-Q1',
    original_amount: 22000,
    waiver_amount: 20000,
    payable_amount: 2000,
    basis_clause: null,
    source_line_no: 10,
    source_encoding: 'ooxml',
    row_status: 'ok',
    held_reason: null,
    ...patch,
  };
}

/** 本地目录快照：PRJ-LAB-URATE 的映射留空（模拟未维护），另加同名不同码一例。 */
const catalog: CatalogSnapshot = {
  version: '2026-Q1',
  effective_date: '2026-01-01',
  items: [
    { project_code: 'PRJ-CT-CHEST', name: '常规胸部CT平扫', hr_flag: true, scope: [], waiver_ratio: 1, mapped_insurance_code: '030101001' },
    { project_code: 'PRJ-LAB-URATE', name: '尿常规检查', hr_flag: true, scope: [], waiver_ratio: 1, mapped_insurance_code: '' },
    { project_code: 'PRJ-CT-HEAD-A', name: '头颅CT平扫', hr_flag: true, scope: [], waiver_ratio: 1, mapped_insurance_code: '030201001' },
    { project_code: 'PRJ-CT-HEAD-B', name: '头颅CT平扫', hr_flag: true, scope: [], waiver_ratio: 1, mapped_insurance_code: '030202001' },
  ],
};

test('R8：键齐时绑定出实体键，三段键值与来源可查', () => {
  const assessment = assessEntity(makeRecord(), catalog);
  assert.equal(assessment.status, 'bound');
  assert.deepEqual(assessment.key, {
    institution_code: 'H000000000000010',
    project_code: 'PRJ-CT-CHEST',
    catalog_version: '2026-Q1',
  });
  assert.equal(assessment.fields.institution_code.source, 'cell');
});

test('R8：缺机构 H 码 → 一条孤儿记录，指名缺「机构编码」', () => {
  const assessment = assessEntity(makeRecord({ institution_code: null }), catalog);
  assert.equal(assessment.status, 'orphan');
  assert.equal(assessment.key, null);
  assert.deepEqual(assessment.missing, ['institution_code']);
  assert.match(assessment.reasons.join('；'), /机构编码/);
  assert.equal(assessment.reasons.join('；').includes('项目编码'), false);
});

test('R8：缺项目码 → 一条孤儿记录，指名缺「项目编码」', () => {
  const assessment = assessEntity(makeRecord({ project_code: null }), catalog);
  assert.equal(assessment.status, 'orphan');
  assert.deepEqual(assessment.missing, ['project_code']);
  assert.match(assessment.reasons.join('；'), /项目编码/);
  assert.equal(assessment.reasons.join('；').includes('机构编码'), false);
});

test('R8：缺互认目录版本 → 一条孤儿记录，指名缺「互认目录版本」', () => {
  const assessment = assessEntity(makeRecord({ catalog_version: null }), catalog);
  assert.equal(assessment.status, 'orphan');
  assert.deepEqual(assessment.missing, ['catalog_version']);
  assert.match(assessment.reasons.join('；'), /互认目录版本/);
});

test('R8：三个键全缺时一条孤儿记录列出三个缺键，不猜值', () => {
  const assessment = assessEntity(makeRecord({ institution_code: null, project_code: null, catalog_version: null }), catalog);
  assert.equal(assessment.status, 'orphan');
  assert.deepEqual(assessment.missing, ['institution_code', 'project_code', 'catalog_version']);
  for (const field of assessment.missing) {
    assert.match(assessment.reasons.join('；'), new RegExp(ENTITY_FIELD_LABELS[field as 'institution_code']));
  }
});

test('R8：空白串与缺值同义（不能靠一个空格把键凑齐）', () => {
  const assessment = assessEntity(makeRecord({ institution_code: '   ' }), catalog);
  assert.equal(assessment.status, 'orphan');
  assert.deepEqual(assessment.missing, ['institution_code']);
});

test('R8：孤儿记录的依据为目录清单条款 + 编码字典（主键字典）', () => {
  const assessment = assessEntity(makeRecord({ project_code: null }), catalog);
  assert.deepEqual(assessment.basis_clauses, [...ENTITY_BASIS]);
  assert.ok(assessment.basis_clauses.some((b) => b.includes('第十五条')));
  assert.ok(assessment.basis_clauses.some((b) => b.includes('医保发〔2019〕55号')));
});

test('R8：合并单元格回落时取值来源标 merged_fill，不当成直接单元格', () => {
  const binding = bindEntity(makeRecord(), { institution_code: 'merged_fill' });
  assert.equal(binding.key?.institution_code, 'H000000000000010');
  assert.equal(binding.fields.institution_code.source, 'merged_fill');
});

test('R8：同居民同项目同目录多行不合并，逐行保留并标「多行待确认」', () => {
  const records = [
    makeRecord({ case_id: 'CASE-DUP-001', source_line_no: 10 }),
    makeRecord({ case_id: 'CASE-DUP-002', source_line_no: 11 }),
    makeRecord({ case_id: 'CASE-DUP-003', source_line_no: 12, patient_ref: '脱敏居民-002' }),
  ];
  const { assessments, duplicates } = assessEntityBatch(records, catalog);

  assert.equal(assessments.length, 3, '三行都要留着，不许合并成两行');
  assert.equal(duplicates.length, 1);
  assert.deepEqual(duplicates[0].case_ids, ['CASE-DUP-001', 'CASE-DUP-002']);

  const first = assessments.find((a) => a.case_id === 'CASE-DUP-001');
  const second = assessments.find((a) => a.case_id === 'CASE-DUP-002');
  const other = assessments.find((a) => a.case_id === 'CASE-DUP-003');
  assert.ok(first?.duplicate);
  assert.deepEqual(first?.duplicate?.siblings, ['CASE-DUP-002']);
  assert.deepEqual(second?.duplicate?.siblings, ['CASE-DUP-001']);
  assert.match(first?.duplicate?.reason ?? '', /多行|待确认/);
  assert.equal(other?.duplicate, null, '不同居民不并入多行组');
  assert.deepEqual(
    assessments.map((a) => a.source_line_no),
    [10, 11, 12],
    '每行保留自己的来源行号',
  );
});

test('R8：跨机构同名不同码 → 以目录版本映射表为准，映射缺失即不可判定并指名缺哪条映射', () => {
  const assessment = assessEntity(
    makeRecord({ project_code: 'PRJ-CT-HEAD-X', project_name: '头颅CT平扫' }),
    catalog,
  );
  assert.equal(assessment.status, 'undetermined');
  assert.equal(assessment.mapping?.status, 'ambiguous_name');
  assert.deepEqual(assessment.mapping?.candidates, ['PRJ-CT-HEAD-A', 'PRJ-CT-HEAD-B']);
  assert.match(assessment.mapping?.missing_mapping ?? '', /PRJ-CT-HEAD-X → 医保编码/);
  assert.match(assessment.mapping?.missing_mapping ?? '', /2026-Q1/);
});

test('R8：目录码在版本内但映射未维护 → 不可判定并指名缺的那一条映射', () => {
  const assessment = assessEntity(
    makeRecord({ project_code: 'PRJ-LAB-URATE', project_name: '尿常规检查', original_amount: 2000, waiver_amount: 2000, payable_amount: 0 }),
    catalog,
  );
  assert.equal(assessment.status, 'undetermined');
  assert.equal(assessment.mapping?.status, 'missing_mapping');
  assert.match(assessment.mapping?.missing_mapping ?? '', /PRJ-LAB-URATE → 医保编码/);
  assert.match(assessment.mapping?.missing_mapping ?? '', /互认目录版本 2026-Q1/);
  assert.equal(assessment.mapping?.mapped_insurance_code, null);
});

test('R8：映射已维护 → 解析出医保编码，条目判为已绑定', () => {
  const mapping = resolveMapping(makeRecord(), catalog);
  assert.equal(mapping.status, 'resolved');
  assert.equal(mapping.mapped_insurance_code, '030101001');
});

test('R8：目录码不在本版本内 → 交给目录符合性模块判定，本模块不越界', () => {
  const mapping = resolveMapping(makeRecord({ project_code: 'PRJ-EX-999' }), catalog);
  assert.equal(mapping.status, 'project_not_in_catalog');
  assert.equal(mapping.mapped_insurance_code, null);
});

test('R8：交付目录版本 ≠ 本地快照版本 → 不用当前版本代算映射', () => {
  const mapping = resolveMapping(makeRecord({ catalog_version: '2025-Q4' }), catalog);
  assert.equal(mapping.status, 'catalog_version_mismatch');
  assert.equal(mapping.mapped_insurance_code, null);
});

test('R8：未取到目录快照 → 映射未核对，不猜医保编码', () => {
  const mapping = resolveMapping(makeRecord(), null);
  assert.equal(mapping.status, 'catalog_unavailable');
  assert.equal(mapping.mapped_insurance_code, null);
});

test('R8：孤儿记录的中文说明列出缺哪几个键', () => {
  const binding = bindEntity(makeRecord({ project_code: null, catalog_version: null }));
  assert.ok(binding.orphan);
  assert.match(describeOrphan(binding.orphan!), /项目编码/);
  assert.match(describeOrphan(binding.orphan!), /互认目录版本/);
});

/* ------------------------------------------------------------------ *
 * 金标准上的模块级核对（本模块自己的三个数，不冒充混淆矩阵）
 * ------------------------------------------------------------------ */

const GOLD_CASES = 'tests/gold/cases.jsonl';
const GOLD_CATALOG_DIR = 'tests/gold/catalog';
const MODULE_REPORT = 'reports/gold-module-entity.json';

function readGoldRows(): any[] {
  return readFileSync(GOLD_CASES, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l));
}

/** 按交付目录版本取本地快照；孤儿样例（无目录版本）拿不到快照。 */
function goldCatalog(version: string | null): CatalogSnapshot | null {
  if (!version) return null;
  const file = `${GOLD_CATALOG_DIR}/${version}.json`;
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as CatalogSnapshot) : null;
}

test('R8：在人工标注金标准上跑本模块 → 命中 58 / 孤儿 3 / 不可判定 1', () => {
  const rows = readGoldRows();
  const judgement = rows.filter((r) => r.conflict_flag !== true);

  const tally = { hit: 0, orphan: 0, undetermined: 0 };
  for (const row of judgement) {
    const record = row.input.record as WaiverRecord;
    const assessment = assessEntity(record, goldCatalog(record.catalog_version ?? null));
    if (assessment.status === 'bound') tally.hit += 1;
    else if (assessment.status === 'orphan') tally.orphan += 1;
    else tally.undetermined += 1;
  }

  assert.equal(judgement.length, 62);
  assert.deepEqual(tally, { hit: 58, orphan: 3, undetermined: 1 });
});

test('R8：金标准上的三类缺键样例各指名一个缺字段', () => {
  const rows = readGoldRows();
  const missingCases = rows.filter((r) => r.category === 'entity_key_missing');
  assert.equal(missingCases.length, 3);

  const seen = new Set<string>();
  for (const row of missingCases) {
    const assessment = assessEntity(row.input.record as WaiverRecord, goldCatalog('2026-Q1'));
    assert.equal(assessment.status, 'orphan');
    assert.equal(assessment.missing.length, 1, '每条只缺一个键');
    const field = assessment.missing[0];
    assert.ok(['institution_code', 'project_code', 'catalog_version'].includes(field));
    assert.match(assessment.reasons.join('；'), new RegExp(ENTITY_FIELD_LABELS[field as 'institution_code']));
    seen.add(field);
  }
  assert.equal(seen.size, 3, '三个键各被缺一次');
});

test('R8：孤儿与映射缺失样例的依据条款号与金标准 expected_basis 逐项相等', () => {
  const rows = readGoldRows();
  for (const row of rows) {
    if (!['entity_key_missing', 'mapping_missing'].includes(row.category)) continue;
    const assessment = assessEntity(row.input.record as WaiverRecord, goldCatalog(row.input.catalog_version ?? null));
    assert.deepEqual([...assessment.basis_clauses].sort(), [...row.expected_basis].sort());
  }
});

test('R8：模块报告已落盘且与实跑结果一致（reports/gold-module-entity.json）', () => {
  assert.ok(existsSync(MODULE_REPORT), '先跑 npm run gold:entity 生成模块报告');
  const report = JSON.parse(readFileSync(MODULE_REPORT, 'utf8'));
  assert.equal(report.module, 'entity');
  assert.equal(report.rule, 'R8');
  assert.deepEqual(report.totals.judgement_set, 62);
  assert.deepEqual(report.counts, { hit: 58, orphan: 3, undetermined: 1 });
  assert.equal(report.counts.hit + report.counts.orphan + report.counts.undetermined, report.totals.judgement_set);
  assert.ok(report.checks.every_orphan_names_missing_key);
  assert.ok(report.checks.every_undetermined_names_missing_mapping);
  assert.ok(report.checks.basis_agrees_with_gold);
  assert.equal(report.orphan_cases.length, 3);
  assert.equal(report.undetermined_cases.length, 1);
});
