/**
 * 判定内核②：互认目录符合性与 HR 标志（R4）的单测。
 *
 * 四类必答用例各一例：目录外项目 / 未标注 HR 标志 / 互认范围不覆盖本院 /
 * 缺互认目录版本——**四类都必须判「不可判定」并指名原因**。
 *
 * 另外守住本模块最要紧的一条：目录符合性**判不出「有差异」**。差异意味着
 * 本院多收了钱；目录外项目、无 HR 标志、范围不覆盖的项目，本院都没多收，
 * 判成差异等于凭空造一笔多收。
 *
 * 再守版本纪律：目录快照按版本冻结读取（取不到不回退到别的版本），
 * 映射表随版本冻结，版本升级只增不改、不覆盖历史行。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  assessCatalogConformity,
  CATALOG_BASIS,
  CATALOG_LIST_BASIS,
  CATALOG_VERDICTS,
  CatalogFrozenError,
  CatalogRegistry,
  CatalogStore,
  parseCatalogSnapshot,
  readCatalogSnapshot,
  resolveCatalogMapping,
  type CatalogSnapshot,
} from '../../src/rules/catalog.ts';

/** 本地目录快照：目录内带 HR、无 HR、范围只认指定机构三类各一。 */
const catalog: CatalogSnapshot = {
  version: '2026-Q1',
  effective_date: '2026-01-01',
  items: [
    { project_code: 'PRJ-CT-CHEST', name: '常规胸部CT平扫', hr_flag: true, scope: [], waiver_ratio: 1, mapped_insurance_code: '030101001' },
    { project_code: 'PRJ-CT-ENTRY', name: '增强CT扫描（未参加质量评价）', hr_flag: false, scope: [], waiver_ratio: 0, mapped_insurance_code: '030101002' },
    { project_code: 'PRJ-BMD', name: '骨密度检查', hr_flag: true, scope: ['H000000000000020'], waiver_ratio: 1, mapped_insurance_code: '030801001' },
    { project_code: 'PRJ-LAB-URATE', name: '尿常规检查', hr_flag: true, scope: [], waiver_ratio: 1, mapped_insurance_code: '' },
  ],
};

const subject = (patch: Partial<Parameters<typeof assessCatalogConformity>[0]> = {}) => ({
  institution_code: 'H000000000000010',
  project_code: 'PRJ-CT-CHEST',
  catalog_version: '2026-Q1',
  project_name: '常规胸部CT平扫',
  ...patch,
});

/* ------------------------------------------------------------------ *
 * 四类必答用例
 * ------------------------------------------------------------------ */

test('R4：目录外项目 → 不可判定，指名不在互认目录内，不得判成「有差异」', () => {
  const assessment = assessCatalogConformity(subject({ project_code: 'PRJ-EX-999' }), catalog);
  assert.equal(assessment.status, 'not_in_catalog');
  assert.equal(assessment.verdict, 'undetermined');
  assert.notEqual(assessment.verdict, 'difference');
  assert.match(assessment.reasons.join('；'), /PRJ-EX-999/);
  assert.match(assessment.reasons.join('；'), /不在互认目录/);
  assert.deepEqual(assessment.basis_clauses, [CATALOG_BASIS, CATALOG_LIST_BASIS]);
});

test('R4：目录内但未标注互认标志（HR）→ 不可判定，指名未标注 HR', () => {
  const assessment = assessCatalogConformity(subject({ project_code: 'PRJ-CT-ENTRY' }), catalog);
  assert.equal(assessment.status, 'no_hr_flag');
  assert.equal(assessment.verdict, 'undetermined');
  assert.notEqual(assessment.verdict, 'difference');
  assert.match(assessment.reasons.join('；'), /未标注互认标志（HR）/);
  assert.deepEqual(assessment.basis_clauses, [CATALOG_BASIS]);
});

test('R4：互认范围未覆盖本机构 → 不可判定，指名未覆盖哪个机构', () => {
  const assessment = assessCatalogConformity(subject({ project_code: 'PRJ-BMD' }), catalog);
  assert.equal(assessment.status, 'scope_not_covered');
  assert.equal(assessment.verdict, 'undetermined');
  assert.notEqual(assessment.verdict, 'difference');
  assert.match(assessment.reasons.join('；'), /互认范围未覆盖本机构 H000000000000010/);
  assert.deepEqual(assessment.basis_clauses, [CATALOG_LIST_BASIS]);
});

test('R4：本条缺互认目录版本 → 不可判定，指名缺目录版本', () => {
  const assessment = assessCatalogConformity(subject({ catalog_version: '' }), catalog);
  assert.equal(assessment.status, 'catalog_version_missing');
  assert.equal(assessment.verdict, 'undetermined');
  assert.notEqual(assessment.verdict, 'difference');
  assert.match(assessment.reasons.join('；'), /互认目录版本缺失/);
  assert.deepEqual(assessment.basis_clauses, [CATALOG_LIST_BASIS]);
});

/* ------------------------------------------------------------------ *
 * 判定词表与命中路径
 * ------------------------------------------------------------------ */

test('R4：结论词表里没有「有差异」——这一层结构上就表达不出本院多收了钱', () => {
  assert.deepEqual([...CATALOG_VERDICTS], ['consistent', 'undetermined']);
  assert.equal(CATALOG_VERDICTS.includes('difference' as never), false);
});

test('R4：目录内、带 HR、范围覆盖 → 判为符合互认目录，依据两条条款齐备', () => {
  const assessment = assessCatalogConformity(subject(), catalog);
  assert.equal(assessment.status, 'in_catalog');
  assert.equal(assessment.verdict, 'consistent');
  assert.deepEqual(assessment.basis_clauses, [CATALOG_BASIS, CATALOG_LIST_BASIS]);
  assert.equal(assessment.item?.project_code, 'PRJ-CT-CHEST');
  assert.equal(assessment.used_catalog_version, '2026-Q1');
});

test('R4：交付版本 ≠ 本地快照版本 → 不可判定，不用当前版本代算', () => {
  const assessment = assessCatalogConformity(subject({ catalog_version: '2025-Q4' }), catalog);
  assert.equal(assessment.status, 'catalog_version_not_found');
  assert.equal(assessment.verdict, 'undetermined');
  assert.match(assessment.reasons.join('；'), /不用当前版本代算/);
});

test('R4：未取到目录快照 → 不可判定，本批不判', () => {
  const assessment = assessCatalogConformity(subject(), null);
  assert.equal(assessment.status, 'catalog_unavailable');
  assert.equal(assessment.verdict, 'undetermined');
  assert.match(assessment.reasons.join('；'), /互认目录不可用/);
});

test('R4：机构编码缺失 → 不可判定，指名无法核对互认范围', () => {
  const assessment = assessCatalogConformity(subject({ institution_code: null }), catalog);
  assert.equal(assessment.status, 'institution_code_missing');
  assert.equal(assessment.verdict, 'undetermined');
  assert.match(assessment.reasons.join('；'), /机构编码缺失/);
});

test('R4：项目编码缺失 → 不可判定，指名无法核对是否在清单内', () => {
  const assessment = assessCatalogConformity(subject({ project_code: null }), catalog);
  assert.equal(assessment.status, 'project_code_missing');
  assert.equal(assessment.verdict, 'undetermined');
  assert.match(assessment.reasons.join('；'), /项目编码缺失/);
});

test('R4：范围为空数组表示全范围，本机构不必在名单里', () => {
  const assessment = assessCatalogConformity(subject({ institution_code: 'H000000000000999' }), catalog);
  assert.equal(assessment.status, 'in_catalog');
});

/* ------------------------------------------------------------------ *
 * 目录快照的读取：按版本冻结
 * ------------------------------------------------------------------ */

test('R4：readCatalogSnapshot 按版本冻结读取，取不到不回退到别的版本', () => {
  const dir = 'tests/gold/catalog';
  const found = readCatalogSnapshot('2026-Q1', dir);
  assert.ok(found, '本地有 2026-Q1 快照');
  assert.equal(found?.version, '2026-Q1');

  const missing = readCatalogSnapshot('2099-Q9', dir);
  assert.equal(missing, null, '本地没有的版本就是取不到，不得拿当前版本顶替');
});

test('R4：快照文件内版本与请求版本不符 → 判不可用，不按该版本采信', () => {
  const tmpDir = 'out/tmp-catalog-store';
  mkdirSync(tmpDir, { recursive: true });
  // 文件名叫 2026-Q1，里面写的是 2025-Q4：这种快照一律不采信。
  writeFileSync(
    `${tmpDir}/2026-Q1.json`,
    JSON.stringify({ version: '2025-Q4', effective_date: '2025-10-01', items: [] }),
    'utf8',
  );
  const store = new CatalogStore(tmpDir);
  assert.equal(store.read('2026-Q1'), null);
  const detailed = store.readDetailed('2026-Q1');
  assert.equal(detailed.status, 'version_mismatch');
  assert.equal(detailed.found_version, '2025-Q4');
  assert.match(detailed.error ?? '', /不用其它版本代算/);
});

test('R4：坏掉的快照指名原因，不静默当成空目录', () => {
  const bad1 = parseCatalogSnapshot({ version: '2026-Q1', effective_date: '2026-01-01', items: '不是数组' });
  assert.equal(bad1.status, 'invalid');
  assert.match(bad1.error ?? '', /items 不是数组/);

  const bad2 = parseCatalogSnapshot({
    version: '2026-Q1',
    effective_date: '2026-01-01',
    items: [{ project_code: 'PRJ-X', name: 'x', scope: [], waiver_ratio: 1, mapped_insurance_code: '' }],
  });
  assert.equal(bad2.status, 'invalid');
  assert.match(bad2.error ?? '', /缺 hr_flag/);

  const bad3 = parseCatalogSnapshot({
    version: '2026-Q1',
    effective_date: '2026-01-01',
    items: [{ project_code: 'PRJ-X', name: 'x', hr_flag: true, scope: 'H0001', waiver_ratio: 1, mapped_insurance_code: '' }],
  });
  assert.equal(bad3.status, 'invalid');
  assert.match(bad3.error ?? '', /scope 不是字符串数组/);
});

/* ------------------------------------------------------------------ *
 * 映射表：三套编码，随版本冻结，升级只增不改
 * ------------------------------------------------------------------ */

function snapshotOf(version: string, effectiveDate: string, items: CatalogSnapshot['items']): CatalogSnapshot {
  return { version, effective_date: effectiveDate, items };
}

test('R4：映射表随版本冻结——版本升级新增映射行，不覆盖历史版本的行', () => {
  const registry = new CatalogRegistry();
  registry.register(
    snapshotOf('V-A', '2025-10-01', [
      { project_code: 'PRJ-X', name: '示例项目', hr_flag: true, scope: [], waiver_ratio: 1, mapped_insurance_code: 'INS-A' },
    ]),
  );
  registry.register(
    snapshotOf('V-B', '2026-01-01', [
      { project_code: 'PRJ-X', name: '示例项目', hr_flag: true, scope: [], waiver_ratio: 1, mapped_insurance_code: 'INS-B' },
      { project_code: 'PRJ-Y', name: '新增项目', hr_flag: true, scope: [], waiver_ratio: 1, mapped_insurance_code: 'INS-NEW' },
    ]),
  );

  assert.equal(registry.resolve('V-A', 'PRJ-X')?.list_insurance_code, 'INS-A', '历史版本的映射行不被覆盖');
  assert.equal(registry.resolve('V-B', 'PRJ-X')?.list_insurance_code, 'INS-B');
  assert.equal(registry.resolve('V-B', 'PRJ-Y')?.list_insurance_code, 'INS-NEW', '新版本新增的映射行在位');
  assert.deepEqual(registry.versions(), ['V-A', 'V-B']);
  assert.equal(registry.mappingRows().length, 3, '两版共三行，一行都没被覆盖掉');
});

test('R4：同一版本重复登记、内容一致 → 幂等；内容被改写 → 拒绝并报冻结错误', () => {
  const registry = new CatalogRegistry();
  const snap = snapshotOf('V-A', '2025-10-01', [
    { project_code: 'PRJ-X', name: '示例项目', hr_flag: true, scope: [], waiver_ratio: 1, mapped_insurance_code: 'INS-A' },
  ]);
  registry.register(snap);
  registry.register(snap);
  assert.equal(registry.mappingRows().length, 1, '重复登记同一份快照不产生第二行');

  const tampered = snapshotOf('V-A', '2025-10-01', [
    { project_code: 'PRJ-X', name: '示例项目', hr_flag: true, scope: [], waiver_ratio: 1, mapped_insurance_code: 'INS-CHANGED' },
  ]);
  assert.throws(
    () => registry.register(tampered),
    (err: unknown) => err instanceof CatalogFrozenError && err.code === 'catalog_version_frozen',
    '已冻结的版本不得被后来的目录改写',
  );
  assert.equal(registry.resolve('V-A', 'PRJ-X')?.list_insurance_code, 'INS-A', '拒绝之后原行未变');
});

test('R4：三套编码分行登记——平台目录码、清单医保编码、院内 HIS 医保编码', () => {
  const registry = new CatalogRegistry();
  registry.register(
    snapshotOf('V-B', '2026-01-01', [
      { project_code: 'PRJ-X', name: '示例项目', hr_flag: true, scope: [], waiver_ratio: 1, mapped_insurance_code: 'INS-LIST' },
    ]),
    { hisInsuranceCodes: { 'PRJ-X': 'INS-HIS' } },
  );
  const row = registry.resolve('V-B', 'PRJ-X');
  assert.equal(row?.catalog_project_code, 'PRJ-X');
  assert.equal(row?.list_insurance_code, 'INS-LIST');
  assert.equal(row?.his_insurance_code, 'INS-HIS');
  assert.equal(row?.catalog_version, 'V-B');

  const noHis = registry.resolve('V-B', 'PRJ-未维护');
  assert.equal(noHis, null, '本院没维护的目录码在映射表里就是查不到');
});

test('R4：映射解析——映射未维护指名缺哪条；同名多码判歧义不替医保办选', () => {
  const missing = resolveCatalogMapping(
    { project_code: 'PRJ-LAB-URATE', project_name: '尿常规检查', catalog_version: '2026-Q1' },
    catalog,
  );
  assert.equal(missing.status, 'missing_mapping');
  assert.match(missing.missing_mapping ?? '', /PRJ-LAB-URATE → 医保编码/);

  const ambiguousCatalog: CatalogSnapshot = {
    ...catalog,
    items: [
      ...catalog.items,
      { project_code: 'PRJ-CT-HEAD-A', name: '头颅CT平扫', hr_flag: true, scope: [], waiver_ratio: 1, mapped_insurance_code: '030201001' },
      { project_code: 'PRJ-CT-HEAD-B', name: '头颅CT平扫', hr_flag: true, scope: [], waiver_ratio: 1, mapped_insurance_code: '030202001' },
    ],
  };
  const ambiguous = resolveCatalogMapping(
    { project_code: 'PRJ-CT-HEAD-X', project_name: '头颅CT平扫', catalog_version: '2026-Q1' },
    ambiguousCatalog,
  );
  assert.equal(ambiguous.status, 'ambiguous_name');
  assert.deepEqual(ambiguous.candidates, ['PRJ-CT-HEAD-A', 'PRJ-CT-HEAD-B']);
});

/* ------------------------------------------------------------------ *
 * 金标准上的模块级核对
 * ------------------------------------------------------------------ */

const MODULE_REPORT = 'reports/gold-module-catalog.json';

test('R4：模块报告已落盘且计数自洽（reports/gold-module-catalog.json）', () => {
  assert.ok(existsSync(MODULE_REPORT), '先跑 npm run gold:catalog 生成模块报告');
  const report = JSON.parse(readFileSync(MODULE_REPORT, 'utf8'));
  assert.equal(report.module, 'catalog');
  assert.equal(report.rule, 'R4');
  assert.equal(report.totals.judgement_set, 62);
  assert.deepEqual(report.counts, { hit: 53, undetermined: 6, skipped: 3 });
  assert.equal(
    report.counts.hit + report.counts.undetermined + report.counts.skipped,
    report.totals.judgement_set,
    '命中 + 不可判定 + 前置未过 = 通过判定集',
  );
  assert.ok(report.checks.never_difference, '目录符合性不得判出「有差异」');
  assert.ok(report.checks.every_undetermined_names_reason, '每条不可判定都要指名原因');
  assert.ok(report.checks.basis_agrees_with_gold, '依据条款号与人工标注逐条相等');
});

test('R4：金标准上的三类目录样例（目录外 / 无 HR / 范围不覆盖）各判不可判定', () => {
  const rows = readFileSync('tests/gold/cases.jsonl', 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l));
  const judgement = rows.filter((r) => r.conflict_flag !== true);

  const expectedStatus: Record<string, string> = {
    catalog_out_of_scope: 'not_in_catalog',
    no_hr_flag: 'no_hr_flag',
    scope_not_covered: 'scope_not_covered',
  };

  const seen = new Set<string>();
  for (const row of judgement) {
    const status = expectedStatus[row.category];
    if (!status) continue;
    const record = row.input.record;
    const version = record.catalog_version ?? '';
    const file = `tests/gold/catalog/${version}.json`;
    const snapshot = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as CatalogSnapshot) : null;
    const assessment = assessCatalogConformity(
      {
        institution_code: record.institution_code ?? null,
        project_code: record.project_code ?? null,
        catalog_version: record.catalog_version ?? null,
        project_name: record.project_name ?? null,
      },
      snapshot,
    );
    assert.equal(assessment.status, status, `${row.case_id}（${row.category}）状态不对`);
    assert.equal(assessment.verdict, 'undetermined');
    assert.notEqual(assessment.verdict, 'difference');
    assert.deepEqual(
      [...assessment.basis_clauses].sort(),
      [...row.expected_basis].sort(),
      `${row.case_id} 依据条款号应与人工标注一致`,
    );
    seen.add(row.category);
  }
  assert.equal(seen.size, 3, '三类目录样例都要走到');
});
