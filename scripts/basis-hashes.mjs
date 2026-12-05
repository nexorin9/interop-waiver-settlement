#!/usr/bin/env node
/**
 * 规则依据快照的哈希校验器（docs/basis/）。
 *
 * 两层校验，缺一不可：
 *   1. **文件级**：`SHA256SUMS.txt` 记录快照 / 摘录 / README 三个文件的 sha256，
 *      用来确认「摘录没被谁改过」。注意它锁的是**本地摘录文件**，
 *      不充当官方原件的哈希证明（官方原件在本环境不可下载，见 README.md）。
 *   2. **条款级**：每个条款摘录带一个 `本条原文 sha256`，锁的是这一条**字面内容**。
 *      用途是「你凭什么说这一条不可判定」时，能当场验证引的是哪一段原文，
 *      而不是只说「系统说是这样」。
 *
 * 用法：
 *   node scripts/basis-hashes.mjs            # 校验模式：不一致时退出码 1 并指名差异
 *   node scripts/basis-hashes.mjs --write    # 写入模式：回填条款级 sha256 并重算 SHA256SUMS.txt
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const BASIS_DIR = join(ROOT, 'docs', 'basis');

export const EXCERPTS_FILE = 'guoweiyifa-2022-6hao.excerpts.md';
export const SNAPSHOT_FILE = 'guoweiyifa-2022-6hao.snapshot.md';
export const README_FILE = 'README.md';
export const SUMS_FILE = 'SHA256SUMS.txt';

/** 受哈希保护的三个文件（顺序即 SHA256SUMS.txt 的行序）。 */
export const PROTECTED_FILES = [SNAPSHOT_FILE, EXCERPTS_FILE, README_FILE];

const CLAUSE_HEADING = /^## (第[一二三四五六七八九十百]+条)/;

/**
 * 拆出每个条款小节：条款号 → { heading, quoteLines, sha256, startLine }。
 * 条款正文 = 该小节内以 `> ` 开头的行去掉前缀后的文本，以 `\n` 连接（不含首尾空白）。
 */
export function parseExcerpts(text) {
  const lines = text.split('\n');
  const sections = [];
  let current = null;
  lines.forEach((line, i) => {
    const m = CLAUSE_HEADING.exec(line);
    if (m) {
      current = { clause: m[1], heading: line, startLine: i + 1, quoteLines: [] };
      sections.push(current);
      return;
    }
    if (current && line.startsWith('>')) {
      current.quoteLines.push(line.replace(/^>\s?/, ''));
    } else if (current && line.trim() !== '' && !line.startsWith('|')) {
      // 小节结束（下一个 ## 或普通正文）
      current = null;
    }
  });
  for (const s of sections) {
    s.body = s.quoteLines.join('\n').trim();
    s.sha256 = createHash('sha256').update(s.body, 'utf8').digest('hex');
  }
  return sections;
}

/** 从小节的元信息表里读出当前写着的 sha256（用于校验 / 回填）。 */
export function statedHash(text, section) {
  const lines = text.split('\n');
  const end = section.startLine + lines.length;
  for (let i = section.startLine; i < Math.min(end + 40, lines.length); i += 1) {
    const m = /^\|\s*本条原文 sha256\s*\|\s*`([^`]+)`\s*\|/.exec(lines[i]);
    if (m) return m[1];
  }
  return null;
}

export function fileHashes(dir = BASIS_DIR) {
  return PROTECTED_FILES.map((name) => ({
    name,
    sha256: createHash('sha256').update(readFileSync(join(dir, name)), 'utf8').digest('hex'),
  }));
}

/** 校验模式：条款级 + 文件级全部核对，返回差异清单。 */
export function verifyBasis(dir = BASIS_DIR) {
  const excerptsPath = join(dir, EXCERPTS_FILE);
  const text = readFileSync(excerptsPath, 'utf8');
  const sections = parseExcerpts(text);

  const clauseIssues = [];
  for (const s of sections) {
    const stated = statedHash(text, s);
    if (stated !== s.sha256) {
      clauseIssues.push({ clause: s.clause, stated, computed: s.sha256 });
    }
  }

  const sumsPath = join(dir, SUMS_FILE);
  const sums = new Map();
  if (readFileSync(sumsPath, 'utf8')) {
    for (const line of readFileSync(sumsPath, 'utf8').split('\n')) {
      const m = /^([0-9a-f]{64})\s+(\S+)$/.exec(line.trim());
      if (m) sums.set(m[2], m[1]);
    }
  }

  const fileIssues = [];
  for (const { name, sha256 } of fileHashes(dir)) {
    const statedFile = sums.get(name);
    if (statedFile !== sha256) fileIssues.push({ file: name, stated: statedFile, computed: sha256 });
  }

  return {
    clause_count: sections.length,
    clauses: sections.map((s) => ({ clause: s.clause, sha256: s.sha256 })),
    clause_issues: clauseIssues,
    file_issues: fileIssues,
    ok: clauseIssues.length === 0 && fileIssues.length === 0,
  };
}

/** 写入模式：回填条款级 sha256，再重算 SHA256SUMS.txt。 */
export function writeBasis(dir = BASIS_DIR) {
  const excerptsPath = join(dir, EXCERPTS_FILE);
  const text = readFileSync(excerptsPath, 'utf8');
  const sections = parseExcerpts(text);

  // 逐小节回填：按 startLine 从后往前替换，避免行号漂移
  const lines = text.split('\n');
  const offsets = [];
  for (const s of sections) {
    for (let i = s.startLine; i < lines.length; i += 1) {
      const m = /^\|\s*本条原文 sha256\s*\|\s*`([^`]+)`\s*\|/.exec(lines[i]);
      if (m) {
        offsets.push({ index: i, clause: s.clause, computed: s.sha256 });
        break;
      }
    }
  }
  for (const o of offsets.reverse()) {
    lines[o.index] = lines[o.index].replace(/`[^`]+`/, `\`${o.computed}\``);
  }
  writeFileSync(excerptsPath, lines.join('\n'), 'utf8');

  // 文件级：回填后再算（摘录文件刚被改过）
  const sums = fileHashes(dir)
    .map(({ name, sha256 }) => `${sha256}  ${name}`)
    .join('\n');
  writeFileSync(join(dir, SUMS_FILE), `${sums}\n`, 'utf8');
  return { clauses_updated: offsets.length, sums_file: join(dir, SUMS_FILE) };
}

function main(argv = process.argv.slice(2)) {
  const write = argv.includes('--write');
  if (write) {
    const res = writeBasis();
    process.stdout.write(`${JSON.stringify({ mode: 'write', ...res }, null, 2)}\n`);
    return;
  }
  const res = verifyBasis();
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  if (!res.ok) process.exitCode = 1;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 1;
  }
}
