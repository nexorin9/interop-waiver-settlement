/**
 * 合成批次生成器（scripts/gen-batch.mjs）的合同测试。
 *
 * 这个文件测的不是「跑一下绿不绿」，是生成器**自己的三条纪律**：
 *  1. 同 seed 两次运行逐字节一致 —— 「可重跑」是规模验收的前提；
 *  2. 只写 tests/stress/ 与 tests/samples/ —— 写进 tests/gold/ 就是自证循环；
 *  3. 完全不联网 —— 断网时也要能把整批压力数据造出来。
 *
 * 另外守住生成器造出来的东西**确实是脏的**：空行被跳过但同批不中断、
 * 合并单元格靠回落填上、GB18030 孪生文件按 GB18030 读得出。
 *
 * 本文件住在 tests/stress/ 下：生成数据不参与通过判定，因此
 * gold-schema.test.mjs 的隔离扫描不覆盖本目录——它也不该覆盖。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readWaiverBatch } from '../../src/adapters/xlsx-waiver.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const WORK = join(ROOT, 'tests', 'stress', 'tmp-verify');
const GENERATOR = join(ROOT, 'scripts', 'gen-batch.mjs');

const ROWS = 2000;
const SEED = 42;
const STEM = `waiver_batch_${ROWS}_${SEED}`;

function runGenerator(args) {
  return execFileSync('node', [GENERATOR, ...args], { cwd: ROOT, encoding: 'utf8' });
}

/** 生成器被拒绝时，捕获退出码与 stderr。 */
function runGeneratorExpectingFailure(args) {
  try {
    runGenerator(args);
  } catch (err) {
    return { status: err.status ?? 1, stderr: String(err.stderr ?? '') };
  }
  throw new Error(`生成器本该拒绝这些参数，却成功了：${args.join(' ')}`);
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

before(() => {
  rmSync(WORK, { recursive: true, force: true });
  runGenerator(['--rows', String(ROWS), '--seed', String(SEED), '--out', WORK]);
});

after(() => {
  rmSync(WORK, { recursive: true, force: true });
});

test('落盘位置守卫：写 tests/gold/ 被拒，写其它目录也被拒', () => {
  const gold = runGeneratorExpectingFailure(['--rows', '20', '--seed', '1', '--out', join(ROOT, 'tests', 'gold')]);
  assert.notEqual(gold.status, 0, '写金标准目录必须非零退出');
  assert.match(gold.stderr, /金标准|gold/, '拒绝时必须指名是金标准目录');
  assert.equal(existsSync(join(ROOT, 'tests', 'gold', `waiver_batch_20_1.xlsx`)), false, '不得在金标准目录留下任何文件');

  const other = runGeneratorExpectingFailure(['--rows', '20', '--seed', '1', '--out', join(ROOT, 'out', 'nope')]);
  assert.notEqual(other.status, 0, '写非压力集目录必须非零退出');
  assert.match(other.stderr, /tests\/stress|tests\/samples/, '拒绝时必须指明允许的目录');
});

test('同 seed 两次运行逐字节一致', () => {
  const files = [
    join(WORK, `${STEM}.xlsx`),
    join(WORK, `${STEM}.gb18030.xlsx`),
    join(WORK, 'catalog-snapshot.json'),
    join(WORK, `perturbations_${ROWS}_${SEED}.json`),
  ];
  const first = files.map(sha256);

  rmSync(WORK, { recursive: true, force: true });
  runGenerator(['--rows', String(ROWS), '--seed', String(SEED), '--out', WORK]);
  const second = files.map(sha256);

  assert.deepEqual(second, first, '同 seed 两次运行必须逐字节一致（文件里不得出现生成时刻）');
});

test('默认规模 2000 行，清单与实际条目数对得上', () => {
  const manifest = JSON.parse(readFileSync(join(WORK, `perturbations_${ROWS}_${SEED}.json`), 'utf8'));
  assert.equal(manifest.rows, ROWS);
  assert.equal(manifest.seed, SEED);
  assert.equal(manifest.data_rows, ROWS);

  const batch = readWaiverBatch(join(WORK, `${STEM}.xlsx`));
  assert.equal(batch.batch_held, null, '入站列齐备，整批不得挂起');
  assert.equal(batch.header_row, 3, '两行合并表头之下才是列名行');
  assert.equal(batch.records.length, ROWS, `条目数应为 ${ROWS}`);
});

test('十一类扰动全部落到位（每类至少一条）', () => {
  const manifest = JSON.parse(readFileSync(join(WORK, `perturbations_${ROWS}_${SEED}.json`), 'utf8'));
  const required = [
    'catalog_out_of_scope',
    'no_hr_flag',
    'missing_catalog_version',
    'missing_institution_code',
    'amount_mismatch',
    'missing_required',
    'refuse_hit',
    'blank_row',
    'merged_cell',
    'merged_header',
    'gb18030_twin',
  ];
  for (const kind of required) {
    assert.ok((manifest.counts[kind] ?? 0) > 0, `扰动「${kind}」一条都没有落到位`);
  }
  // 第十九条六情形各至少一次，否则 R19-2/R19-3 这类分支永远测不到
  const codes = new Set(
    manifest.entries.filter((e) => e.kind === 'refuse_hit').map((e) => e.detail.refuse_code),
  );
  assert.equal(codes.size, 6, `第十九条情形码只覆盖了 ${[...codes].join('、')}`);
});

test('脏行只挂起单条、不中断同批：空行被跳过，其余条目照常读出', () => {
  const batch = readWaiverBatch(join(WORK, `${STEM}.xlsx`));
  const manifest = JSON.parse(readFileSync(join(WORK, `perturbations_${ROWS}_${SEED}.json`), 'utf8'));
  const blankRows = manifest.entries.filter((e) => e.kind === 'blank_row').map((e) => e.sheet_row);

  assert.ok(blankRows.length > 0, '本批次应当含空值脏行');
  for (const row of blankRows) {
    assert.equal(
      batch.records.some((r) => r.source_line_no === row),
      false,
      `空行 ${row} 不应产出记录`,
    );
  }
  assert.equal(batch.records.length, ROWS, '空行跳过后，其余条目一条不少');
});

test('合并单元格：居民标识靠合并区间回落，来源行号不丢', () => {
  const manifest = JSON.parse(readFileSync(join(WORK, `perturbations_${ROWS}_${SEED}.json`), 'utf8'));
  const merge = manifest.entries.find((e) => e.kind === 'merged_cell');
  assert.ok(merge, '本批次应当含合并单元格');

  const batch = readWaiverBatch(join(WORK, `${STEM}.xlsx`));
  const anchor = batch.records.find((r) => r.source_line_no === merge.sheet_row);
  const tail = batch.records.find((r) => r.source_line_no === merge.sheet_row + 1);
  assert.ok(anchor && tail, '合并区间的两行都应产出记录');
  assert.ok(anchor.patient_ref, '锚点行的居民标识不得为空');
  assert.equal(tail.patient_ref, anchor.patient_ref, '合并回落行应拿到锚点行的居民标识');
  assert.equal(tail.source_line_no, merge.sheet_row + 1, '来源行号不得丢');
});

test('GB18030 孪生文件按 GB18030 读出，条目数与主批次一致', () => {
  const batch = readWaiverBatch(join(WORK, `${STEM}.gb18030.xlsx`));
  assert.equal(batch.source_kind, 'text');
  assert.equal(batch.encoding, 'gb18030');
  assert.equal(batch.records.length, ROWS);
});

test('断网降级：目录快照随脚本落本地，生成器不发起任何网络调用', () => {
  const catalog = JSON.parse(readFileSync(join(WORK, 'catalog-snapshot.json'), 'utf8'));
  assert.ok(catalog.version, '目录快照必须带版本号');
  assert.ok(catalog.fetched_at, '目录快照必须带获取时间');
  assert.ok(Array.isArray(catalog.items) && catalog.items.length > 0);

  const source = readFileSync(GENERATOR, 'utf8');
  assert.equal(/https?:\/\//.test(source), false, '生成器不得出现 http(s) 地址');
  assert.equal(/\bfetch\s*\(/.test(source), false, '生成器不得调用 fetch');
  assert.equal(source.includes('node:http'), false, '生成器不得引入 node:http');
});
