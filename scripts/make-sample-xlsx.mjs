/**
 * 生成 Task 1 的样例批次文件（可重跑，产出逐字节一致）。
 *
 * 造两份**真实形态**的交付文件，覆盖医保平台下发的两种老毛病：
 *
 *  1. waiver_batch_sample.xlsx —— 真 OOXML 工作簿：两行合并表头、一列合并
 *     着两行的居民标识、整行空值、一行缺列、一行目录外项目。
 *  2. waiver_batch_sample.gb18030.xlsx —— **扩展名是 xlsx、内容其实是
 *     GB18030 编码的制表符文本**。平台侧的老导出就是这么干的，医保办
 *     拿到的是满屏乱码；本产品要能读，并且要说清楚实际用的是哪种编码。
 *
 * GB18030 编码由 scripts/gb18030_encode.py 完成（Node 的 TextEncoder 只出
 * UTF-8），这是**开发期造数据的辅助脚本**，不参与运行时。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWorkbook } from './lib/xlsx-writer.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const samplesDir = join(here, '..', 'tests', 'samples');

// ── 工作簿内容 ────────────────────────────────────────────────────────────
const HEADERS = ['批次号', '项目编码', '项目名称', '机构编码', '互认目录版本', '居民标识', '原价', '本院减免金额', '本院实收金额'];
const GROUP_ROW = ['结算批次与互认项目', null, '机构与互认目录', null, null, '参保人', '金额（元）', null, null];
const TITLE = '区域平台检查检验结果互认减免明细（脱敏样例）';

// 行号从 1 起；null 表示该单元格不落值；'' 表示落一个空单元格。
const ROWS = [
  { r: 1, cells: [TITLE] },
  { r: 2, cells: GROUP_ROW },
  { r: 3, cells: HEADERS },
  { r: 4, cells: ['示例批次甲', 'PRJ-EX-001', '示例胸部CT平扫', 'H-EXEMPLAR-01', 'CAT-EX-A', '脱敏居民-001', '120.00', '120.00', '0.00'] },
  { r: 5, cells: ['示例批次甲', 'PRJ-EX-002', '示例血常规五分类', 'H-EXEMPLAR-01', 'CAT-EX-A', '脱敏居民-002', '35.00', '35.00', '0.00'] },
  // 机构编码为空 → 实体键缺一个 → 孤儿记录
  { r: 6, cells: ['示例批次甲', 'PRJ-EX-001', '示例胸部CT平扫', '', 'CAT-EX-A', '脱敏居民-003', '120.00', '120.00', '0.00'] },
  // 互认目录版本为空 → 孤儿记录
  { r: 7, cells: ['示例批次甲', 'PRJ-EX-002', '示例血常规五分类', 'H-EXEMPLAR-01', '', '脱敏居民-004', '35.00', '35.00', '0.00'] },
  // 整行空值（平台导出常见空行）
  { r: 8, cells: [] },
  // 目录外项目
  { r: 9, cells: ['示例批次甲', 'PRJ-EX-999', '示例目录外项目', 'H-EXEMPLAR-01', 'CAT-EX-A', '脱敏居民-005', '88.00', '88.00', '0.00'] },
  // 金额不平：目录原价 120 − 减免 0 ≠ 实收 120
  { r: 10, cells: ['示例批次甲', 'PRJ-EX-001', '示例胸部CT平扫', 'H-EXEMPLAR-01', 'CAT-EX-A', '脱敏居民-006', '120.00', '0.00', '120.00'] },
  // 减免金额为空：缺失 ≠ 0
  { r: 11, cells: ['示例批次甲', 'PRJ-EX-001', '示例胸部CT平扫', 'H-EXEMPLAR-01', 'CAT-EX-A', '脱敏居民-007', '120.00', '', '0.00'] },
  // 末行少一列（无「本院实收金额」单元格），居民标识靠 F11:F12 合并回落
  { r: 12, cells: ['示例批次甲', 'PRJ-EX-002', '示例血常规五分类', 'H-EXEMPLAR-01', 'CAT-EX-A', '', '35.00', '35.00'] },
];

const MERGES = ['A1:I1', 'A2:B2', 'C2:E2', 'G2:I2', 'F11:F12'];

// ── GB18030 文本载荷 ──────────────────────────────────────────────────────
const TEXT_HEADER = HEADERS.join('\t');
const TEXT_ROWS = [
  ['示例批次乙', 'PRJ-EX-002', '示例血常规五分类', 'H-EXEMPLAR-01', 'CAT-EX-A', '脱敏居民-101', '35.00', '35.00', '0.00'],
  ['示例批次乙', 'PRJ-EX-999', '示例目录外项目', 'H-EXEMPLAR-01', 'CAT-EX-A', '脱敏居民-102', '88.00', '88.00', '0.00'],
];

function encodeGb18030(text) {
  const helper = join(here, 'gb18030_encode.py');
  try {
    return execFileSync('python3', [helper], { input: text, maxBuffer: 1 << 24 });
  } catch (err) {
    throw new Error(
      '生成 GB18030 样例失败：需要 python3（仅开发期造数据用，运行时不需要）。' + String(err.message ?? err),
    );
  }
}

// ── 落盘 ──────────────────────────────────────────────────────────────────
mkdirSync(samplesDir, { recursive: true });

const xlsxPath = join(samplesDir, 'waiver_batch_sample.xlsx');
writeFileSync(xlsxPath, buildWorkbook({ rows: ROWS, merges: MERGES, sheetName: '互认减免明细' }));

const textPayload = [TEXT_HEADER, ...TEXT_ROWS.map((r) => r.join('\t'))].join('\n') + '\n';
const gbPath = join(samplesDir, 'waiver_batch_sample.gb18030.xlsx');
writeFileSync(gbPath, encodeGb18030(textPayload));

process.stdout.write(`已生成 ${xlsxPath}\n已生成 ${gbPath}\n`);
