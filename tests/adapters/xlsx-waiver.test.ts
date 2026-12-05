/**
 * 取数适配层①：区域平台 xlsx 文件投递适配器的单测。
 *
 * 这条取数路的现实脏度最高——GB18030 生僻字、两行合并表头、合并单元格、
 * 空值脏行、缺列，全都在平台交付的这一个文件里出现。六类脏数据各一例：
 *
 *   1. GB18030 中文可读——扩展名写着 xlsx、内容其实是 GB18030 文本载荷；
 *   2. UTF-8 回退——同样的老式导出，但这次是 UTF-8；
 *   3. 多表头行号偏移——标题行 + 分组行 + 表头行，数据从第 4 行才开始；
 *   4. 合并单元格向下填充——居民标识一列合并着两行，来源行号不能丢；
 *   5. 缺列整批挂起并指名——批次口径不成立，指名缺哪一列；
 *   6. 单行脏行不中断同批——一行金额是汉字，其余行照跑。
 *
 * 另外守住两条纪律：内部结构一律归一到 WaiverRecord；字段映射只有一张表
 * （入站解析、出站报文、核对表导出都从这里取）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { buildWorkbook } from '../../scripts/lib/xlsx-writer.mjs';
import {
  FIELD_SPECS,
  LEDGER_COLUMNS,
  OUTBOUND_BATCH_FIELDS,
  OUTBOUND_ITEM_FIELDS,
  REQUIRED_INBOUND_FIELDS,
  fieldSpec,
} from '../../src/adapters/column-map.ts';
import { readWaiverBatch } from '../../src/adapters/xlsx-waiver.ts';
import { toRefuseEvidence, type WaiverRecord } from '../../src/adapters/waiver-record.ts';
import { judge, type CatalogSnapshot } from '../../src/rules/verdict.ts';

const tmpRoot = mkdtempSync(join(tmpdir(), 'waiver-xlsx-adapter-'));
after(() => rmSync(tmpRoot, { recursive: true, force: true }));

/** 平台交付表的列（顺序即文件里的列顺序）。 */
const COLUMNS = [
  '批次号',
  '项目编码',
  '项目名称',
  '机构编码',
  '互认目录版本',
  '居民标识',
  '原价',
  '本院减免金额',
  '本院实收金额',
  '重新检查情形码',
  '重新检查证据',
];

/** 一条干净的数据行（脱敏占位，不写真批次号 / 住院号）。 */
function dataRow(overrides: Record<number, string | null> = {}): (string | null)[] {
  const cells: (string | null)[] = [
    '示例批次丙',
    'PRJ-EX-001',
    '示例胸部CT平扫',
    'H-EXEMPLAR-01',
    'CAT-EX-A',
    '脱敏居民-001',
    '120.00',
    '120.00',
    '0.00',
    '',
    '',
  ];
  for (const [index, value] of Object.entries(overrides)) cells[Number(index)] = value;
  return cells;
}

/** 把一组行写成 xlsx（可带合并区间），返回文件路径。 */
function writeWorkbook(
  name: string,
  rows: { r: number; cells: (string | null)[] }[],
  merges: string[] = [],
): string {
  const path = join(tmpRoot, name);
  writeFileSync(path, buildWorkbook({ rows, merges, sheetName: '互认减免明细' }));
  return path;
}

/** 平台的老式导出：扩展名是 .xlsx，内容其实是制表符文本。 */
function writeTextPayload(name: string, lines: string[], encoding: 'utf-8' | 'gb18030'): string {
  const path = join(tmpRoot, name);
  const payload = lines.join('\n') + '\n';
  writeFileSync(path, Buffer.from(payload, encoding === 'utf-8' ? 'utf8' : 'binary'));
  return path;
}

const catalog = JSON.parse(
  readFileSync('tests/samples/catalog-snapshot.json', 'utf8'),
) as CatalogSnapshot;

/* ------------------------------------------------------------------ *
 * 1. GB18030 中文可读
 * ------------------------------------------------------------------ */

test('① GB18030：老式导出（.xlsx 里装着 GB18030 文本）读出中文，并标明实际编码', () => {
  const batch = readWaiverBatch('tests/samples/waiver_batch_sample.gb18030.xlsx');
  assert.equal(batch.source_kind, 'text');
  assert.equal(batch.encoding, 'gb18030');
  assert.equal(batch.batch_held, null);
  assert.equal(batch.records.length, 2);
  // 中文不能是乱码：项目名与居民标识都认得出来。
  assert.equal(batch.records[0].project_name, '示例血常规五分类');
  assert.equal(batch.records[0].patient_ref, '脱敏居民-101');
  assert.equal(batch.records[0].original_amount, 3500);
  // 实际用了哪种编码必须写在 notes 里，医保办看到乱码时才知道该找谁。
  assert.ok(batch.notes.some((note) => note.includes('gb18030')));
});

/* ------------------------------------------------------------------ *
 * 2. UTF-8 回退
 * ------------------------------------------------------------------ */

test('② UTF-8 回退：同样的老式导出换成 UTF-8，读法一致、编码标注不同', () => {
  const path = writeTextPayload(
    'utf8-payload.xlsx',
    [
      COLUMNS.join('\t'),
      dataRow({ 5: '脱敏居民-201' }).join('\t'),
    ],
    'utf-8',
  );
  const batch = readWaiverBatch(path);
  assert.equal(batch.source_kind, 'text');
  assert.equal(batch.encoding, 'utf-8');
  assert.equal(batch.records.length, 1);
  assert.equal(batch.records[0].patient_ref, '脱敏居民-201');
  assert.equal(batch.records[0].project_name, '示例胸部CT平扫');
  // UTF-8 是首选路径，不该被当成「回退」。
  assert.ok(!batch.notes.some((note) => note.includes('gb18030')));
});

/* ------------------------------------------------------------------ *
 * 3. 多表头行号偏移
 * ------------------------------------------------------------------ */

test('③ 多表头：标题行 + 分组行 + 表头行，表头落在第 3 行、来源行号是文件里的绝对行号', () => {
  const path = writeWorkbook('multi-header.xlsx', [
    { r: 1, cells: ['区域平台检查检验结果互认减免明细（脱敏样例）'] },
    { r: 2, cells: ['结算批次与互认项目', null, '机构与互认目录', null, null, '参保人', '金额（元）'] },
    { r: 3, cells: COLUMNS },
    { r: 4, cells: dataRow({ 5: '脱敏居民-301' }) },
    { r: 5, cells: dataRow({ 5: '脱敏居民-302' }) },
  ]);
  const batch = readWaiverBatch(path);
  assert.equal(batch.header_row, 3);
  // 数据起始行 = 表头行 + 1；行号偏移写明，不靠人记。
  assert.equal(batch.data_start_row, 4);
  assert.equal(batch.records.length, 2);
  // 来源行号是**文件里的绝对行号**（4、5），不是「第几条数据」（1、2）——
  // 医保办拿着核对表回原始文件里翻，行号必须对得上。
  assert.deepEqual(batch.records.map((r) => r.source_line_no), [4, 5]);
  assert.equal(batch.records[0].case_id, 'CASE-L0004');
});

/* ------------------------------------------------------------------ *
 * 4. 合并单元格向下填充且来源行号不丢
 * ------------------------------------------------------------------ */

test('④ 合并单元格：居民标识一列合并着两行，向下填充后来源行号不丢', () => {
  const path = writeWorkbook(
    'merged-cell.xlsx',
    [
      { r: 1, cells: COLUMNS },
      { r: 2, cells: dataRow({ 5: '脱敏居民-401' }) },
      { r: 3, cells: dataRow({ 5: '' }) },
    ],
    ['F2:F3'],
  );
  const batch = readWaiverBatch(path);
  assert.equal(batch.records.length, 2);
  // 合并回落：第 3 行在文件里是空的，靠区间左上角填上。
  assert.equal(batch.records[0].patient_ref, '脱敏居民-401');
  assert.equal(batch.records[1].patient_ref, '脱敏居民-401');
  // 回落不得把两条并成一条，也不得把行号带偏。
  assert.deepEqual(batch.records.map((r) => r.source_line_no), [2, 3]);
  assert.notEqual(batch.records[0].case_id, batch.records[1].case_id);
});

/* ------------------------------------------------------------------ *
 * 5. 缺列整批挂起并指名
 * ------------------------------------------------------------------ */

test('⑤ 缺列：整批口径不成立 → 整批挂起并指名缺哪一列，一条都不往下判', () => {
  const path = writeWorkbook('missing-column.xlsx', [
    { r: 1, cells: COLUMNS.filter((c) => c !== '本院实收金额') },
    { r: 2, cells: dataRow().slice(0, 8) },
  ]);
  const batch = readWaiverBatch(path);
  assert.ok(batch.batch_held, '缺列必须整批挂起');
  // 指名缺哪一列：医保办拿着这句话去催平台重发，不用自己再对一遍表头。
  assert.match(batch.batch_held.reason, /整批挂起/);
  assert.match(batch.batch_held.reason, /收费金额/);
  assert.equal(batch.records.length, 0, '整批挂起时不产出任何条目');
  assert.equal(batch.batch_no, null);
});

/* ------------------------------------------------------------------ *
 * 6. 单行脏行不中断同批
 * ------------------------------------------------------------------ */

test('⑥ 单行脏行：金额是汉字的那一条挂起，其余行照跑，同批不中断', () => {
  const path = writeWorkbook('dirty-row.xlsx', [
    { r: 1, cells: COLUMNS },
    { r: 2, cells: dataRow({ 5: '脱敏居民-501' }) },
    { r: 3, cells: dataRow({ 5: '脱敏居民-502', 6: '一百二十元' }) },
    { r: 4, cells: dataRow({ 5: '脱敏居民-503' }) },
  ]);
  const batch = readWaiverBatch(path);
  assert.equal(batch.batch_held, null, '单行脏行不得整批挂起');
  assert.equal(batch.records.length, 3, '同批其余条目照跑');
  const dirty = batch.records.find((r) => r.source_line_no === 3);
  const clean = batch.records.find((r) => r.source_line_no === 2);
  assert.ok(dirty && clean);
  assert.equal(dirty.row_status, 'held');
  assert.match(dirty.held_reason ?? '', /不是合法金额/);
  assert.equal(clean.row_status, 'ok');
  assert.equal(clean.held_reason, null);
});

/* ------------------------------------------------------------------ *
 * 统一内部结构
 * ------------------------------------------------------------------ */

test('内部结构：一律归一到 WaiverRecord，十个口径字段一个不少', () => {
  const path = writeWorkbook('unified-record.xlsx', [
    { r: 1, cells: COLUMNS },
    { r: 2, cells: dataRow() },
  ]);
  const batch = readWaiverBatch(path);
  const record = batch.records[0] as WaiverRecord;
  for (const field of [
    'case_id',
    'institution_code',
    'project_code',
    'patient_ref',
    'catalog_version',
    'original_amount',
    'waiver_amount',
    'payable_amount',
    'basis_clause',
    'source_line_no',
  ]) {
    assert.ok(field in record, `WaiverRecord 缺字段 ${field}`);
  }
  // 金额一律「分」，不是元。
  assert.equal(record.original_amount, 12000);
  assert.equal(record.waiver_amount, 12000);
  assert.equal(record.payable_amount, 0);
  assert.equal(record.source_line_no, 2);
});

/* ------------------------------------------------------------------ *
 * 第十九条两列：接进来，判定层才认得
 * ------------------------------------------------------------------ */

test('第十九条两列：情形码与留痕证据归一进记录，判定层据此改判，不再按第二十八条算差异', () => {
  const path = writeWorkbook('refuse-columns.xlsx', [
    { r: 1, cells: COLUMNS },
    {
      r: 2,
      cells: dataRow({
        7: '0.00',
        8: '220.00',
        9: 'R19-4',
        10: '急诊急救记录；急诊医师签认',
      }),
    },
  ]);
  const batch = readWaiverBatch(path);
  const record = batch.records[0];
  assert.equal(record.refuse_reason_code, 'R19-4');
  assert.deepEqual(record.refuse_evidence, ['急诊急救记录', '急诊医师签认']);
  assert.deepEqual(toRefuseEvidence(record), {
    reason_code: 'R19-4',
    evidence: ['急诊急救记录', '急诊医师签认'],
  });

  // 没接这两列之前，这条会被按第二十八条判成「有差异」（本院多收了检查费）；
  // 接上之后，第十九条接管这一行：留痕齐了，但院内收费行没取到 → 不可判定，
  // 依据是第十九条 / 第二十八条（三），不是「重复收取检查费」。
  const verdict = judge(record, catalog);
  assert.notEqual(verdict.verdict, 'difference');
  assert.ok(
    verdict.basis_clauses.some((clause) => clause.includes('第十九条')),
    `依据里必须有第十九条，实际：${verdict.basis_clauses.join('；')}`,
  );
});

test('第十九条两列：情形码在、证据没留痕 → 判不可判定并指名缺件，不得直接命中', () => {
  const path = writeWorkbook('refuse-no-evidence.xlsx', [
    { r: 1, cells: COLUMNS },
    { r: 2, cells: dataRow({ 7: '0.00', 8: '220.00', 9: 'R19-4', 10: '' }) },
  ]);
  const batch = readWaiverBatch(path);
  const record = batch.records[0];
  assert.equal(record.refuse_reason_code, 'R19-4');
  assert.deepEqual(record.refuse_evidence, []);
  const verdict = judge(record, catalog);
  assert.equal(verdict.verdict, 'undetermined');
  assert.match(verdict.reasons.join('；'), /证据未留痕|证据不齐/);
});

/* ------------------------------------------------------------------ *
 * 字段映射只有一张表
 * ------------------------------------------------------------------ */

test('字段映射：入站必填、核对表列、出站报文键都从同一张字段字典派生', () => {
  // 必填口径来自字典里 required 的那些入站列。
  const requiredFromSpecs = FIELD_SPECS.filter(
    (spec) => spec.required && spec.inbound_aliases.length > 0,
  ).map((spec) => spec.field);
  assert.deepEqual([...REQUIRED_INBOUND_FIELDS].sort(), [...requiredFromSpecs].sort());

  // 核对表的列 = 字典里 ledger 的字段 + 三列判定派生列（结论 / 确认状态 / 依据原文摘录）。
  const ledgerFromSpecs = FIELD_SPECS.filter((spec) => spec.ledger).map((spec) => spec.field);
  assert.deepEqual(
    [...LEDGER_COLUMNS],
    [...ledgerFromSpecs, 'verdict', 'confirmation_status', 'basis_excerpt'],
  );

  // 出站报文：批次级与条目级分开，键都出自字典。
  assert.deepEqual([...OUTBOUND_BATCH_FIELDS], ['batch_no', 'catalog_version']);
  assert.deepEqual(
    [...OUTBOUND_ITEM_FIELDS],
    [
      'case_id',
      'institution_code',
      'project_code',
      'patient_ref',
      'original_amount',
      'waiver_amount',
      'payable_amount',
      'basis_clause',
    ],
  );
  for (const key of [...OUTBOUND_BATCH_FIELDS, ...OUTBOUND_ITEM_FIELDS]) {
    assert.ok(
      FIELD_SPECS.some((spec) => spec.outbound_key === key),
      `出站键 ${key} 不在字段字典里`,
    );
  }
});

test('字段映射：入站列名认得平台的多种叫法，且「本院实收金额」归一到 payable_amount', () => {
  const spec = fieldSpec('payable_amount');
  assert.ok(spec);
  assert.ok(spec.inbound_aliases.includes('本院实收金额'));
  assert.ok(spec.inbound_aliases.includes('charged_amount'));
  assert.equal(spec.amount, true);
  assert.equal(spec.required, true);
  // 内部字段名一律用结算侧口径，不跟着平台叫法走。
  assert.equal(fieldSpec('charged_amount'), undefined);
});
