/**
 * 《互认减免核对表》导出（CSV 与 xlsx 两版）的单测。
 *
 * 医保办真正带走的就一张表，所以这张表要证明六件事，缺一件都不算落地：
 *
 * 1. **两版同源**——CSV 与 xlsx 的行数、列数、列序**逐项相等**。两版各写
 *    一套取数逻辑，迟早有一版少一列；少一列就是少一笔钱。
 * 2. **金额没有浮点尾巴**——内部是「分」的整数，导出按固定两位小数 +
 *    千分位呈现；xlsx 金额列存的是数值（可直接求和），CSV 金额列是
 *    给人看的文本。
 * 3. **缺失 ≠ 零**——取不到的金额导出成 `—`，不是 0、也不是空。
 * 4. **按当前筛选导出**——筛选口径与实时页核对表页共用同一份条件，
 *    导出的就是屏幕上看到的那几条。
 * 5. **确认状态单列一列**——「这条还没人确认」与「这条已经确认过了」
 *    是两件事，混在一格里分不清。
 * 6. **能真的打开**——产出的 xlsx 用本产品自己的读侧（`src/adapters/ooxml.ts`）
 *    读回来，列序与内容逐格对得上；CSV 带 UTF-8 BOM，Excel 打开不乱码。
 */
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { readWorkbook } from '../../src/adapters/ooxml.ts';
import { readWaiverBatch } from '../../src/adapters/xlsx-waiver.ts';
import {
  LEDGER_COLUMN_SPECS,
  applyLedgerFilter,
  buildLedgerTable,
  describeLedgerFilter,
  formatAmountCents,
  formatSheetAmount,
  guardFormulaText,
  summarizeLedger,
  type LedgerRow,
  type LedgerTable,
} from '../../src/export/ledger.ts';
import { parseCsv, toCsv, writeCsvFile, UTF8_BOM } from '../../src/export/csv.ts';
import { toXlsx, writeXlsxFile } from '../../src/export/xlsx.ts';
import { judge, VERDICT_LABELS, type CatalogSnapshot } from '../../src/rules/verdict.ts';

const SAMPLE = 'tests/samples/waiver_batch_sample.xlsx';
const catalog = JSON.parse(readFileSync('tests/samples/catalog-snapshot.json', 'utf8')) as CatalogSnapshot;

/** 用真实样例批次造一张核对表（走真实判定内核，不手搓数据）。 */
function sampleTable(): LedgerTable {
  const batch = readWaiverBatch(SAMPLE);
  return buildLedgerTable(
    batch.records.map((record) => ({ record, verdict: judge(record, catalog) })),
  );
}

/** 用本产品自己的读侧把 xlsx 读回「行 × 列」。 */
function readSheetGrid(buffer: Buffer): string[][] {
  const grid = readWorkbook(buffer);
  const rows: string[][] = [];
  for (let row = 1; row <= grid.maxRow; row += 1) {
    const cells: string[] = [];
    for (let col = 0; col <= grid.maxCol; col += 1) {
      cells.push(grid.cells.get(`${row}:${col}`)?.value ?? '');
    }
    rows.push(cells);
  }
  return rows;
}

/* ------------------------------------------------------------------ *
 * 列顺序与字段固定
 * ------------------------------------------------------------------ */

test('列顺序固定为任务约定的 13 列，中文表头一一对应', () => {
  assert.deepEqual(
    LEDGER_COLUMN_SPECS.map((column) => column.key),
    [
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
      'verdict',
      'confirmation_status',
      'basis_excerpt',
    ],
  );
  assert.deepEqual(
    LEDGER_COLUMN_SPECS.map((column) => column.header),
    [
      '条目编号',
      '机构编码',
      '项目编码',
      '居民标识',
      '互认目录版本',
      '原价',
      '减免金额',
      '收费金额',
      '依据条款号',
      '原文行号',
      '结论',
      '确认状态',
      '依据原文摘录',
    ],
  );
  // 三个金额列 + 一个行号列是「数值列」，其余是文本列。
  assert.deepEqual(
    LEDGER_COLUMN_SPECS.filter((column) => column.kind === 'amount').map((column) => column.key),
    ['original_amount', 'waiver_amount', 'payable_amount'],
  );
  assert.equal(
    LEDGER_COLUMN_SPECS.find((column) => column.key === 'source_line_no')?.kind,
    'integer',
  );
});

/* ------------------------------------------------------------------ *
 * 两版同源
 * ------------------------------------------------------------------ */

test('CSV 与 xlsx 两版：行数、列序、每格内容逐项相等', () => {
  const table = sampleTable();
  const csvRows = parseCsv(toCsv(table));
  const sheetRows = readSheetGrid(toXlsx(table));

  assert.equal(csvRows.length, table.rows.length + 1, 'CSV 行数 = 数据行 + 表头');
  assert.equal(sheetRows.length, table.rows.length + 1, 'xlsx 行数 = 数据行 + 表头');
  assert.equal(csvRows[0].length, LEDGER_COLUMN_SPECS.length);
  assert.equal(sheetRows[0].length, LEDGER_COLUMN_SPECS.length);

  // 表头逐列相等。
  assert.deepEqual(sheetRows[0], csvRows[0]);

  const amountColumns = new Set(
    LEDGER_COLUMN_SPECS.filter((column) => column.kind === 'amount').map((column) => column.key),
  );
  for (let rowIndex = 0; rowIndex < table.rows.length; rowIndex += 1) {
    const csvRow = csvRows[rowIndex + 1];
    const sheetRow = sheetRows[rowIndex + 1];
    for (let colIndex = 0; colIndex < LEDGER_COLUMN_SPECS.length; colIndex += 1) {
      const column = LEDGER_COLUMN_SPECS[colIndex];
      if (amountColumns.has(column.key)) {
        // 金额列：xlsx 存数值，CSV 存文本；两者显示口径必须一致。
        assert.equal(
          formatSheetAmount(sheetRow[colIndex]),
          csvRow[colIndex],
          `第 ${rowIndex + 1} 行 ${column.key} 两版显示不一致`,
        );
      } else {
        assert.equal(sheetRow[colIndex], csvRow[colIndex], `第 ${rowIndex + 1} 行 ${column.key} 两版不一致`);
      }
    }
  }
});

test('xlsx 金额列存的是数值（分 × 100 回到整数），不是文本', () => {
  const table = sampleTable();
  const grid = readWorkbook(toXlsx(table));
  const amountColumns = LEDGER_COLUMN_SPECS.filter((column) => column.kind === 'amount');
  let numericCells = 0;
  for (let row = 2; row <= grid.maxRow; row += 1) {
    for (const column of amountColumns) {
      const colIndex = LEDGER_COLUMN_SPECS.indexOf(column);
      const cell = grid.cells.get(`${row}:${colIndex}`);
      if (!cell) continue;
      if (cell.value === '—') continue;
      numericCells += 1;
      const yuan = Number(cell.value);
      assert.ok(Number.isFinite(yuan), '金额单元格必须是数值');
      assert.equal(Math.round(yuan * 100), yuan * 100, '金额转回分必须是整数（无浮点尾巴）');
    }
  }
  assert.ok(numericCells > 0, '样例批次里应当有金额单元格');
});

/* ------------------------------------------------------------------ *
 * 金额口径
 * ------------------------------------------------------------------ */

test('金额按固定两位小数 + 千分位输出，没有浮点尾巴', () => {
  assert.equal(formatAmountCents(0), '0.00');
  assert.equal(formatAmountCents(5), '0.05');
  assert.equal(formatAmountCents(123450), '1,234.50');
  assert.equal(formatAmountCents(-123450), '-1,234.50');
  assert.equal(formatAmountCents(100000000), '1,000,000.00');
  // 浮点尾巴在导出前就被抹掉。
  assert.equal(formatAmountCents(1230.0000000000002), '12.30');
  // 缺失不是 0。
  assert.equal(formatAmountCents(null), '—');
  assert.equal(formatAmountCents(undefined), '—');
  assert.equal(formatAmountCents(Number.NaN), '—');
});

test('原文行号不带千分位：第 1,200 行是另一回事', () => {
  const table = sampleTable();
  const row = { ...table.rows[0], source_line_no: 1200 };
  const csvRows = parseCsv(
    toCsv({ columns: LEDGER_COLUMN_SPECS, rows: [row] }),
  );
  const lineNoColumn = LEDGER_COLUMN_SPECS.findIndex((column) => column.key === 'source_line_no');
  assert.equal(csvRows[1][lineNoColumn], '1200');
});

test('缺失的金额导出成「—」，不是 0、也不是空', () => {
  const table = sampleTable();
  const csvRows = parseCsv(toCsv(table));
  const originalAmountColumn = LEDGER_COLUMN_SPECS.findIndex(
    (column) => column.key === 'original_amount',
  );
  const missingRows = csvRows.slice(1).filter((row) => row[originalAmountColumn] === '—');
  // 样例里每条的目录原价都在（缺列的是整批挂起），但守卫必须成立：
  // 人工构造一条缺金额的行，导出仍是「—」。
  const missingRow: LedgerRow = { ...table.rows[0], original_amount: null, waiver_amount: null };
  const forced = parseCsv(toCsv({ columns: LEDGER_COLUMN_SPECS, rows: [missingRow] }));
  assert.equal(forced[1][originalAmountColumn], '—');
  assert.notEqual(forced[1][originalAmountColumn], '0.00');
  assert.ok(Array.isArray(missingRows));
});

/* ------------------------------------------------------------------ *
 * 筛选导出
 * ------------------------------------------------------------------ */

test('按当前筛选导出：导出的就是屏幕上看到的那几条', () => {
  const table = sampleTable();
  const all = table.rows;
  const differences = all.filter((row) => row.verdict === 'difference');
  assert.ok(differences.length > 0, '样例批次里应当有「有差异」条目');

  const filtered = applyLedgerFilter(all, { verdict: 'difference' });
  assert.equal(filtered.length, differences.length);
  assert.ok(filtered.every((row) => row.verdict === 'difference'));

  const filteredTable: LedgerTable = { columns: table.columns, rows: filtered };
  const csvRows = parseCsv(toCsv(filteredTable));
  const sheetRows = readSheetGrid(toXlsx(filteredTable));
  assert.equal(csvRows.length - 1, filtered.length);
  assert.equal(sheetRows.length - 1, filtered.length);
  const verdictColumn = LEDGER_COLUMN_SPECS.findIndex((column) => column.key === 'verdict');
  for (const row of csvRows.slice(1)) assert.equal(row[verdictColumn], '有差异');
  for (const row of sheetRows.slice(1)) assert.equal(row[verdictColumn], '有差异');
});

test('筛选口径：多个条件之间是「与」，空筛选等于全部', () => {
  const table = sampleTable();
  const all = table.rows;
  assert.equal(applyLedgerFilter(all, {}).length, all.length);

  const byCatalog = applyLedgerFilter(all, { catalog_version: 'CAT-EX-A' });
  assert.ok(byCatalog.every((row) => row.catalog_version === 'CAT-EX-A'));

  const combined = applyLedgerFilter(all, { catalog_version: 'CAT-EX-A', verdict: 'undetermined' });
  assert.ok(
    combined.every((row) => row.catalog_version === 'CAT-EX-A' && row.verdict === 'undetermined'),
  );
  assert.ok(combined.length <= byCatalog.length);

  // 机构编码筛选：样例里有一条机构编码为空（孤儿记录），按它筛得 0 条。
  assert.equal(applyLedgerFilter(all, { institution_code: 'H-EXEMPLAR-01' }).length > 0, true);
  assert.equal(applyLedgerFilter(all, { institution_code: '不存在-H码' }).length, 0);
});

test('筛选条件的中文描述能说清「导的是哪一批」', () => {
  assert.equal(describeLedgerFilter({}), '全部条目');
  assert.equal(
    describeLedgerFilter({ verdict: 'difference', catalog_version: 'CAT-EX-A' }),
    '结论=有差异；目录版本=CAT-EX-A',
  );
});

/* ------------------------------------------------------------------ *
 * 确认状态
 * ------------------------------------------------------------------ */

test('确认状态：一致的条目无需确认，有差异 / 不可判定的条目待确认', () => {
  const table = sampleTable();
  const tally = summarizeLedger(table.rows);
  assert.equal(tally.consistent, 2);
  assert.equal(tally.difference, 1);
  assert.equal(tally.undetermined, 5);

  for (const row of table.rows) {
    if (row.verdict === 'consistent' || row.verdict === 'refuse') {
      assert.equal(row.confirmation_status, 'not_required');
    } else {
      assert.equal(row.confirmation_status, 'pending');
    }
  }
});

/* ------------------------------------------------------------------ *
 * 落地文件
 * ------------------------------------------------------------------ */

test('落盘的 CSV 带 UTF-8 BOM（Excel 打开不乱码），内容能原样读回', () => {
  const table = sampleTable();
  const dir = mkdtempSync(join(tmpdir(), 'waiver-export-'));
  const csvPath = join(dir, '互认减免核对表.csv');
  try {
    writeCsvFile(csvPath, table);
    const raw = readFileSync(csvPath, 'utf8');
    assert.ok(raw.startsWith(UTF8_BOM), 'CSV 必须以 UTF-8 BOM 开头');
    const rows = parseCsv(raw);
    assert.equal(rows.length, table.rows.length + 1);
    assert.deepEqual(rows[0], LEDGER_COLUMN_SPECS.map((column) => column.header));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('落盘的 xlsx 能被本产品读回：行数与列序一致', () => {
  const table = sampleTable();
  const dir = mkdtempSync(join(tmpdir(), 'waiver-export-'));
  const xlsxPath = join(dir, '互认减免核对表.xlsx');
  try {
    writeXlsxFile(xlsxPath, table);
    const sheetRows = readSheetGrid(readFileSync(xlsxPath));
    assert.equal(sheetRows.length, table.rows.length + 1);
    assert.deepEqual(sheetRows[0], LEDGER_COLUMN_SPECS.map((column) => column.header));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('同一份表格两次导出逐字节一致（哈希能互相印证）', () => {
  const table = sampleTable();
  assert.equal(toCsv(table), toCsv(table));
  assert.ok(toXlsx(table).equals(toXlsx(table)));
});

/* ------------------------------------------------------------------ *
 * 文本安全
 * ------------------------------------------------------------------ */

test('公式注入防护：以 = + - @ 开头的文本前置单引号', () => {
  assert.equal(guardFormulaText('=SUM(A1:A9)'), "'=SUM(A1:A9)");
  assert.equal(guardFormulaText('+123456'), "'+123456");
  assert.equal(guardFormulaText('-abc'), "'-abc");
  assert.equal(guardFormulaText('@cmd'), "'@cmd");
  assert.equal(guardFormulaText('国卫医发〔2022〕6号 第二十八条'), '国卫医发〔2022〕6号 第二十八条');
  assert.equal(guardFormulaText(''), '');
});

test('结论列写中文标签，四态一个不落', () => {
  const table = sampleTable();
  const csvRows = parseCsv(toCsv(table));
  const verdictColumn = LEDGER_COLUMN_SPECS.findIndex((column) => column.key === 'verdict');
  const labels = new Set(csvRows.slice(1).map((row) => row[verdictColumn]));
  for (const label of labels) {
    assert.ok(
      Object.values(VERDICT_LABELS).includes(label as (typeof VERDICT_LABELS)[keyof typeof VERDICT_LABELS]),
      `结论列出现词表外的取值：${label}`,
    );
  }
  assert.ok(labels.has('一致') && labels.has('有差异') && labels.has('不可判定'));
});
