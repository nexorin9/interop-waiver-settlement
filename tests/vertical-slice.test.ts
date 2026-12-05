/**
 * 端到端竖切的回归测试。
 *
 * 覆盖的是「真实形态交付文件 → 逐条判定 → 可核对产物」这条主路径上
 * 最容易出错的几处：合并表头定位、合并单元格回落、缺列行、目录外项目、
 * 以及**缺失 ≠ 零**。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readWaiverBatch } from '../src/adapters/xlsx-waiver.ts';
import { judge, VERDICT_LABELS, type CatalogSnapshot } from '../src/rules/verdict.ts';

const SAMPLE = 'tests/samples/waiver_batch_sample.xlsx';
const SAMPLE_GB18030 = 'tests/samples/waiver_batch_sample.gb18030.xlsx';
const catalog = JSON.parse(readFileSync('tests/samples/catalog-snapshot.json', 'utf8')) as CatalogSnapshot;

test('xlsx 样例：表头定位在第 3 行，两行合并表头不影响列名识别', () => {
  const batch = readWaiverBatch(SAMPLE);
  assert.equal(batch.source_kind, 'ooxml');
  assert.equal(batch.header_row, 3);
  assert.equal(batch.batch_held, null);
});

test('xlsx 样例：8 条记录，四态分布为 2 一致 / 1 有差异 / 5 不可判定', () => {
  const batch = readWaiverBatch(SAMPLE);
  const verdicts = batch.records.map((r) => judge(r, catalog));
  const tally: Record<string, number> = { 一致: 0, 有差异: 0, 不可判定: 0, 命中第十九条: 0 };
  for (const v of verdicts) tally[VERDICT_LABELS[v.verdict]] += 1;
  assert.equal(batch.records.length, 8);
  assert.deepEqual(tally, { 一致: 2, 有差异: 1, 不可判定: 5, 命中第十九条: 0 });
});

test('xlsx 样例：每条判定都带原文行号与依据条款号', () => {
  const batch = readWaiverBatch(SAMPLE);
  for (const record of batch.records) {
    const verdict = judge(record, catalog);
    assert.ok(verdict.source_line_no >= 4, '来源行号必须落在数据区');
    assert.ok(verdict.basis_clause.length > 0, '依据条款号不得为空');
    assert.ok(verdict.reasons.length > 0, '每条判定都要有中文理由');
  }
});

test('xlsx 样例：缺机构编码 → 孤儿记录并指名缺哪个键', () => {
  const batch = readWaiverBatch(SAMPLE);
  const record = batch.records.find((r) => r.source_line_no === 6);
  assert.ok(record);
  const verdict = judge(record, catalog);
  assert.equal(verdict.verdict, 'undetermined');
  assert.match(verdict.reasons.join('；'), /机构编码/);
});

test('xlsx 样例：目录外项目判「不可判定」而不是「有差异」', () => {
  const batch = readWaiverBatch(SAMPLE);
  const record = batch.records.find((r) => r.source_line_no === 9);
  assert.ok(record);
  const verdict = judge(record, catalog);
  assert.equal(verdict.verdict, 'undetermined');
  assert.notEqual(verdict.verdict, 'difference');
  assert.match(verdict.basis_clause, /第十三条/);
});

test('xlsx 样例：金额不平判「有差异」并给出应收口径说明', () => {
  const batch = readWaiverBatch(SAMPLE);
  const record = batch.records.find((r) => r.source_line_no === 10);
  assert.ok(record);
  const verdict = judge(record, catalog);
  assert.equal(verdict.verdict, 'difference');
  assert.match(verdict.reasons.join('；'), /应收口径不符/);
});

test('xlsx 样例：减免金额为空判「不可判定」（缺失 ≠ 零），不得按 0 参与勾稽', () => {
  const batch = readWaiverBatch(SAMPLE);
  const record = batch.records.find((r) => r.source_line_no === 11);
  assert.ok(record);
  assert.equal(record.waiver_amount, null);
  const verdict = judge(record, catalog);
  assert.equal(verdict.verdict, 'undetermined');
  assert.match(verdict.reasons.join('；'), /减免金额/);
});

test('xlsx 样例：合并单元格向下填充，来源行号不丢', () => {
  const batch = readWaiverBatch(SAMPLE);
  const record = batch.records.find((r) => r.source_line_no === 12);
  assert.ok(record);
  // F11:F12 合并，居民标识在第 12 行是空的，靠回落填上
  assert.equal(record.patient_ref, '脱敏居民-007');
  assert.equal(record.source_line_no, 12);
});

test('xlsx 样例：整行空值跳过，不产生记录', () => {
  const batch = readWaiverBatch(SAMPLE);
  assert.equal(batch.records.some((r) => r.source_line_no === 8), false);
});

test('GB18030 文本载荷：按 GB18030 读出并标注实际编码', () => {
  const batch = readWaiverBatch(SAMPLE_GB18030);
  assert.equal(batch.source_kind, 'text');
  assert.equal(batch.encoding, 'gb18030');
  assert.equal(batch.records.length, 2);
  assert.equal(batch.records[0].patient_ref, '脱敏居民-101');
});
