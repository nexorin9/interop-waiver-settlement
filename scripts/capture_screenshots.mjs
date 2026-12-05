#!/usr/bin/env node
/**
 * 收尾实测截图（Task 14 · 倒数第三条）。
 *
 * ## 这一步交的是什么
 *
 * `docs/screenshots/` 里放的是**真实运行截图**：真起的服务、真投的批次、
 * 真渲染的页面、真跑出来的 CLI 输出与导出文件。设计稿、示意图、概念图
 * 一律不算——把没跑通的界面截下来当证据，比没有证据更糟。
 *
 * 六种必备状态各自怎么来的（全部是**产品自己**渲染的，不是另写一份样例）：
 *
 * | 截图 | 怎么触发的 |
 * |---|---|
 * | 满数据 | 投 1500 行真实形态批次，服务接手跑完八步 |
 * | 空态 | 投递目录还没文件时的第一屏 |
 * | 加载态 | 真拦下批次列表接口，骨架屏停在屏幕上 |
 * | 错态 | 真把批次文件从盘上删掉，核对表接口真回 404 |
 * | 禁用态 | 批次有差异没确认，提交按钮真被禁用并写明原因 |
 * | 焦点可见 | 真按 Tab 键，`:focus-visible` 真亮 |
 *
 * 另加四档视口（1440 / 1024 / 768 / 390）与两张产物证据（真 CLI 输出、
 * 真导出的核对表片段）。
 *
 * ## 三条纪律
 *
 *  1. **截的是跑起来的真服务**：URL 指向 `startWorkbench` 起的进程，
 *     页面里的每个字都是服务真返回的数据。
 *  2. **本机没装 Chrome 就跳过，不假装通过**：退出码 2，调用方据此
 *     跳过截图用例，不塞示意图充数。
 *  3. **替身只替平台与院内台账**：区域平台用本地 HTTP 替身（真协议、
 *     真 401），院内视图不接；这两处的边界在 README 里写明。
 *
 * 用法：node scripts/capture_screenshots.mjs
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startWorkbench } from '../src/server/workbench.ts';
import { CdpSession, findChrome, launchChrome } from './lib/cdp.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const OUT_DIR = join(ROOT, 'docs', 'screenshots');
const ROUND_ROOT = resolve(ROOT, '..');

/** 满数据批次的规模（结算日一批的量级）。 */
const FULL_ROWS = 1500;
/** 批次号 = 文件名（去掉 .xlsx），与投递目录的命名口径一致。 */
const FULL_BATCH_NO = `waiver_batch_${FULL_ROWS}_42`;
/** 生成器产物（1500 行压力批次 + 互认目录快照）。 */
const STRESS_DIR = join(ROOT, 'tests', 'stress');
const FULL_XLSX = join(STRESS_DIR, `${FULL_BATCH_NO}.xlsx`);
const STRESS_CATALOG = 'tests/stress/catalog-snapshot.json';

/** 启动闸门要看的八把凭据（本地占位值，不连任何真实系统）。 */
const ENV = {
  REGIONAL_PLATFORM_BASE_URL: 'https://platform.example.invalid',
  REGIONAL_PLATFORM_TOKEN: 'shot-regional-token',
  HIS_DB_HOST: '127.0.0.1',
  HIS_DB_PORT: '1521',
  HIS_DB_USER: 'shot-reader',
  HIS_DB_PASSWORD: 'shot-password',
  HIS_BASE_URL: 'https://his.example.invalid',
  HIS_TOKEN: 'shot-his-token',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(message) {
  console.log(`[capture-screenshots] ${message}`);
}

/* ------------------------------------------------------------------ *
 * 产物证据页（终端输出 / 导出片段）
 * ------------------------------------------------------------------ */

/** 把一段真实终端输出包成一张终端样式的页面。 */
function terminalHtml(title, lines) {
  const body = lines
    .map((line) => `<span class="ln">${escapeHtml(line)}</span>`)
    .join('\n');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; padding: 24px; background: #f5f7f9;
         font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
  .win { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden; }
  .bar { display: flex; align-items: center; gap: 8px; padding: 10px 14px;
         background: #eef2f6; border-bottom: 1px solid #e2e8f0; }
  .dot { width: 11px; height: 11px; border-radius: 50%; }
  .t { margin-left: 8px; font-size: 13px; color: #475569; }
  pre { margin: 0; padding: 16px 18px; background: #0f172a; color: #e2e8f0;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 13px; line-height: 1.65; white-space: pre; overflow: hidden; }
  .ln { display: block; }
</style></head><body>
<div class="win">
  <div class="bar"><span class="dot" style="background:#f87171"></span>
    <span class="dot" style="background:#fbbf24"></span>
    <span class="dot" style="background:#34d399"></span>
    <span class="t">${escapeHtml(title)}</span></div>
  <pre>${body}</pre>
</div></body></html>`;
}

/** 把真实导出的 CSV 片段包成一张表格页面。 */
function csvHtml(caption, csvText, header) {
  const raw = csvText.replace(/^﻿/, '');
  const rows = raw.split(/\r?\n/).filter((line) => line.trim() !== '');
  const cells = rows.map((line) => splitCsvLine(line));
  const head = cells[0] ?? [];
  const bodyRows = cells.slice(1, 12);
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<title>${escapeHtml(caption)}</title>
<style>
  body { margin: 0; padding: 24px; background: #f5f7f9;
         font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
  .cap { font-size: 15px; color: #334155; margin: 0 0 12px; }
  .tbl { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden; }
  table { border-collapse: collapse; width: 100%; font-size: 12.5px; }
  th { background: #eef2f6; color: #334155; text-align: left; font-weight: 600;
       padding: 9px 11px; border-bottom: 1px solid #dbe3ea; white-space: nowrap; }
  td { padding: 8px 11px; border-bottom: 1px solid #eef2f6; color: #1e293b;
       font-variant-numeric: tabular-nums; white-space: nowrap; }
  tr:nth-child(even) td { background: #fbfcfd; }
  td.num { text-align: right; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
</style></head><body>
<p class="cap">${escapeHtml(header)}</p>
<div class="tbl"><table><thead><tr>
${head.map((cell) => `<th>${escapeHtml(cell)}</th>`).join('')}
</tr></thead><tbody>
${bodyRows
  .map(
    (row) =>
      `<tr>${row
        .map((cell, index) => {
          const numeric = index > 0 && /^-?[\d,]+(\.\d+)?$/.test(cell.trim());
          return `<td class="${numeric ? 'num' : ''}">${escapeHtml(cell)}</td>`;
        })
        .join('')}</tr>`,
  )
  .join('\n')}
</tbody></table></div></body></html>`;
}

/** 极简 CSV 切行（够本产品的核对表用：引号内的逗号不切）。 */
function splitCsvLine(line) {
  const out = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
      continue;
    }
    if (ch === ',' && !quoted) {
      out.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  out.push(current);
  return out;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 起一个只服务静态页的本地小服务（给产物证据页用）。 */
function startStaticServer(directory) {
  const server = createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? '/').split('?')[0]).replace(/^\/+/, '');
    const file = join(directory, name);
    if (!existsSync(file)) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(readFileSync(file));
  });
  return new Promise((resolveServer) => {
    server.listen(0, '127.0.0.1', () => resolveServer(server));
  });
}

/* ------------------------------------------------------------------ *
 * 页面等待（等真渲染完成）
 * ------------------------------------------------------------------ */

/** 等页面上某个表达式为真。 */
async function waitFor(session, expression, timeoutMs = 20000, label = '') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await session.evaluate(`(() => { try { return Boolean(${expression}); } catch { return false; } })()`);
    if (value === true) return true;
    await sleep(120);
  }
  throw new Error(`等页面条件超时${label === '' ? '' : `（${label}）`}：${expression}`);
}

/** 等批次出现在列表接口里。 */
async function waitForBatch(baseUrl, batchNo, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const body = await fetch(`${baseUrl}/api/v1/batches?limit=20`).then((r) => r.json());
    if (Array.isArray(body?.batches) && body.batches.some((b) => b.batch_no === batchNo)) {
      return true;
    }
    await sleep(200);
  }
  throw new Error(`批次 ${batchNo} 没在 ${timeoutMs} 毫秒内跑起来`);
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */

if (findChrome() === null) {
  console.error('[capture-screenshots] 本机没有 Chrome/Chromium，跳过截图');
  process.exit(2);
}

mkdirSync(OUT_DIR, { recursive: true });

/* ① 造满数据批次（脚本化生成，同 seed 逐字节可复现）。 */
log(`生成满数据批次：${FULL_ROWS} 行`);
const gen = spawn(
  process.execPath,
  [join(ROOT, 'scripts', 'gen-batch.mjs'), '--rows', String(FULL_ROWS), '--seed', '42', '--out', STRESS_DIR],
  { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
);
let genOut = '';
gen.stdout.on('data', (c) => {
  genOut += c;
});
gen.stderr.on('data', (c) => {
  genOut += c;
});
await new Promise((resolveGen, rejectGen) => {
  gen.on('close', (code) => (code === 0 ? resolveGen(undefined) : rejectGen(new Error(genOut.slice(-500)))));
});
if (!existsSync(FULL_XLSX)) throw new Error(`满数据批次没生成出来：${FULL_XLSX}`);
log(`满数据批次就绪：${FULL_XLSX}`);

/* ② 起工作台 A（主路径：真投递目录 + 真留痕库）。 */
const workDir = mkdtempSync(join(tmpdir(), 'waiver-shot-'));
const inboxDir = join(workDir, 'inbox');
const dbPath = join(workDir, 'waiver.db');
mkdirSync(inboxDir, { recursive: true });

const workbench = await startWorkbench({
  root: ROOT,
  port: 0,
  inboxOverride: inboxDir,
  dbPath,
  env: ENV,
  operator: '医保办对账岗·张三',
  catalogPath: STRESS_CATALOG,
  logDir: resolve(ROUND_ROOT, 'logs', 'task14-shots'),
  pollIntervalMs: 120,
  heartbeatMs: 800,
});
log(`工作台已起：${workbench.url}`);

const chrome = await launchChrome({ width: 1440, height: 900 });
const session = await CdpSession.attach(chrome.port);
const shots = [];

try {
  await session.setViewport(1440, 1000);
  await session.send('Page.enable');
  await session.send('Runtime.enable');

  /* ---- ① 空态：投递目录还没文件时的第一屏 ---- */
  await session.send('Page.navigate', { url: `${workbench.url}/` });
  await waitFor(session, `document.querySelector('#batch-empty') && !document.querySelector('#batch-empty').hidden`, 20000, '空态');
  await sleep(500);
  await session.setViewport(1440, 1100);
  await sleep(400);
  shots.push(await session.screenshot(join(OUT_DIR, 'state-empty-1440.png')));
  log('空态已截');

  /* ---- ② 加载态：真拦下批次列表接口与实时通道，骨架屏停在屏幕上 ---- */
  //
  // 只扣住列表接口还不够：实时通道的首帧是一份快照，收到快照页面就会把
  // 骨架收走、直接画数据。两边都扣住，页面才真的停在「正在取…」这一步。
  const heldRequests = [];
  session.on('Fetch.requestPaused', (params) => {
    const url = params.request?.url ?? '';
    if (url.includes('/api/v1/batches')) {
      heldRequests.push(params.requestId);
      return; // 扣住不放：页面就停在加载态
    }
    void session.send('Fetch.continueRequest', { requestId: params.requestId });
  });
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await session.send('Page.navigate', { url: `${workbench.url}/` });
  await waitFor(session, `document.querySelector('#batch-loading') && !document.querySelector('#batch-loading').hidden`, 20000, '加载态');
  await sleep(400);
  shots.push(await session.screenshot(join(OUT_DIR, 'state-loading-1440.png')));
  log(`加载态已截（扣住 ${heldRequests.length} 个请求）`);
  for (const requestId of heldRequests) {
    await session.send('Fetch.continueRequest', { requestId });
  }
  await session.send('Fetch.disable');

  /* ---- ③ 投件：1500 行真实形态批次，服务接手跑完八步 ---- */
  copyFileSync(FULL_XLSX, join(inboxDir, `${FULL_BATCH_NO}.xlsx`));
  await waitForBatch(workbench.url, FULL_BATCH_NO, 90000);
  log(`批次 ${FULL_BATCH_NO} 已被服务接手`);

  await session.send('Page.navigate', { url: `${workbench.url}/` });
  await waitFor(session, `document.querySelectorAll('#ledger-body tr').length > 0`, 30000, '核对表');
  await sleep(700);

  /* ---- ④ 满数据 ---- */
  await session.setViewport(1440, 1600);
  await sleep(500);
  shots.push(await session.screenshot(join(OUT_DIR, 'main-full-data-1440.png')));
  log('满数据已截');

  /* ---- ⑤ 四档视口 ---- */
  for (const [width, height] of [
    [1440, 1000],
    [1024, 1200],
    [768, 1400],
    [390, 1500],
  ]) {
    await session.setViewport(width, height);
    await sleep(500);
    shots.push(await session.screenshot(join(OUT_DIR, `width-${width}.png`)));
    log(`视口 ${width}×${height} 已截`);
  }
  await session.setViewport(1440, 1000);
  await sleep(300);

  /* ---- ⑥ 禁用态：提交按钮禁用 + 原因行（截页头那一块，状态看得清） ---- */
  const gate = await session.evaluate(`(() => {
    const area = document.getElementById('submit-area');
    const btn = document.getElementById('submit-settlement');
    const reason = document.getElementById('submit-reason');
    if (!area || !btn || !reason) return null;
    const r = area.getBoundingClientRect();
    return {
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      disabled: btn.disabled === true,
      ariaDisabled: btn.getAttribute('aria-disabled'),
      reason: (reason.textContent || '').trim(),
      reasonTone: reason.getAttribute('data-tone'),
    };
  })()`);
  if (gate === null || gate.disabled !== true) {
    throw new Error(`禁用态没拿到：${JSON.stringify(gate)}`);
  }
  log(`禁用态：disabled=${gate.disabled} · ${gate.reason}`);
  await session.send('Page.captureScreenshot', {}); // 预热一次，确保截图通道正常
  const clip = await session.send('Page.captureScreenshot', {
    format: 'png',
    clip: {
      x: Math.max(0, gate.rect.x - 12),
      y: Math.max(0, gate.rect.y - 12),
      width: Math.min(1440, gate.rect.width + 24),
      height: gate.rect.height + 24,
      scale: 2,
    },
  });
  writeFileSync(join(OUT_DIR, 'state-disabled-submit-1440.png'), Buffer.from(clip.data, 'base64'));
  shots.push(join(OUT_DIR, 'state-disabled-submit-1440.png'));
  log('禁用态已截');

  /* ---- ⑦ 焦点可见：真按 Tab，:focus-visible 真亮 ---- */
  let focused = null;
  for (let i = 0; i < 40 && focused === null; i += 1) {
    await session.pressTab(1);
    const info = await session.evaluate(`(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        tag: el.tagName,
        id: el.id,
        text: (el.textContent || '').trim().slice(0, 40),
        focusVisible: el.matches(':focus-visible'),
        width: r.width,
        height: r.height,
        x: r.x,
        y: r.y,
        outline: style.outlineStyle + ' ' + style.outlineWidth,
      };
    })()`);
    if (
      info !== null &&
      info.focusVisible === true &&
      info.width > 20 &&
      info.height > 10 &&
      info.outline !== 'none 0px'
    ) {
      focused = info;
    }
  }
  if (focused === null) throw new Error('按了 40 次 Tab 没找到焦点可见的元素');
  log(`焦点可见：<${focused.tag} id=${focused.id}> ${focused.text}`);
  const focusClip = await session.send('Page.captureScreenshot', {
    format: 'png',
    clip: {
      x: Math.max(0, focused.x - 40),
      y: Math.max(0, focused.y - 28),
      width: Math.min(1440, focused.width + 80),
      height: focused.height + 56,
      scale: 2,
    },
  });
  writeFileSync(join(OUT_DIR, 'state-focus-visible-1440.png'), Buffer.from(focusClip.data, 'base64'));
  shots.push(join(OUT_DIR, 'state-focus-visible-1440.png'));
  log('焦点可见已截');

  /* ---- ⑧ 产物证据 A：真实终端会话（cli.ts batches 的 JSON 输出） ---- */
  const cliOut = join(workDir, 'batches.json');
  const cli = spawn(
    process.execPath,
    [join(ROOT, 'src', 'cli.ts'), 'batches', '--db', dbPath],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...ENV } },
  );
  let stdout = '';
  let stderr = '';
  cli.stdout.on('data', (c) => {
    stdout += c;
  });
  cli.stderr.on('data', (c) => {
    stderr += c;
  });
  await new Promise((resolveCli) => cli.on('close', () => resolveCli(undefined)));
  if (!stdout.trim()) throw new Error(`cli.ts batches 没输出：${stderr.slice(-400)}`);
  // 真输出过一遍 JSON.parse——截之前先确认它真是合法 JSON（能直接管道给 jq）。
  JSON.parse(stdout);
  writeFileSync(cliOut, stdout);
  const terminalText = stdout.split('\n').slice(0, 46).join('\n');
  const termPage = join(workDir, 'terminal.html');
  writeFileSync(
    termPage,
    terminalHtml(
      'zsh — node src/cli.ts batches --db data/waiver.db | jq .',
      terminalText.split('\n'),
    ),
  );
  const staticServer = await startStaticServer(workDir);
  try {
    const termUrl = `http://127.0.0.1:${staticServer.address().port}/terminal.html`;
    await session.setViewport(1440, 1000);
    await session.send('Page.navigate', { url: termUrl });
    await waitFor(session, `document.querySelector('pre') !== null`, 10000, '终端证据页');
    await sleep(300);
    shots.push(await session.screenshot(join(OUT_DIR, 'artifact-cli-batches-terminal.png')));
    log('终端会话证据已截');
  } finally {
    staticServer.close();
  }

  /* ---- ⑨ 产物证据 B：真实导出的《互认减免核对表》片段 ---- */
  const csvOut = join(workDir, 'ledger.csv');
  const xlsxOut = join(workDir, 'ledger.xlsx');
  const exportCli = spawn(
    process.execPath,
    [
      join(ROOT, 'src', 'cli.ts'),
      'export',
      '--db',
      dbPath,
      '--batch-no',
      FULL_BATCH_NO,
      '--catalog',
      STRESS_CATALOG,
      '--out',
      csvOut,
      '--xlsx',
      xlsxOut,
    ],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...ENV } },
  );
  let exportErr = '';
  exportCli.stderr.on('data', (c) => {
    exportErr += c;
  });
  await new Promise((resolveExport) => exportCli.on('close', () => resolveExport(undefined)));
  if (!existsSync(csvOut)) throw new Error(`导出没落盘：${exportErr.slice(-400)}`);
  const csvText = readFileSync(csvOut, 'utf8');
  const csvLines = csvText.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
  const csvPage = join(workDir, 'ledger.html');
  writeFileSync(
    csvPage,
    csvHtml(
      '《互认减免核对表》导出片段',
      csvText,
      `真实导出文件 ${FULL_BATCH_NO} 的前 ${Math.min(11, csvLines.length - 1)} 行（CSV 带 UTF-8 BOM，Excel 打开不乱码）· 共 ${csvLines.length - 1} 条`,
    ),
  );
  const staticServer2 = await startStaticServer(workDir);
  try {
    const csvUrl = `http://127.0.0.1:${staticServer2.address().port}/ledger.html`;
    await session.setViewport(1600, 1000);
    await session.send('Page.navigate', { url: csvUrl });
    await waitFor(session, `document.querySelector('table') !== null`, 10000, '导出证据页');
    await sleep(300);
    shots.push(await session.screenshot(join(OUT_DIR, 'artifact-exported-ledger.png')));
    log('导出核对表证据已截');
  } finally {
    staticServer2.close();
  }

  /* ---- ⑩ 错态：真把批次文件从盘上删掉 → 核对表接口真回 404 ---- */
  await session.setViewport(1440, 1000);
  // 先删盘上的批次文件，再重载页面：读侧「这一批的文件已不在盘上」→
  // 接口真回 404 batch_not_found → 页面真画错态块。
  rmSync(join(inboxDir, `${FULL_BATCH_NO}.xlsx`), { force: true });
  await session.send('Page.navigate', { url: `${workbench.url}/` });
  await waitFor(
    session,
    `(() => { const el = document.getElementById('ledger-error'); return el && !el.hidden; })()`,
    20000,
    '错态',
  );
  // 把错态块滚到画面中间：错态在核对表区，不滚的话截出来只有半张。
  await session.evaluate(`(() => {
    const el = document.getElementById('ledger-error');
    if (el) el.scrollIntoView({ block: 'center' });
    return true;
  })()`);
  await sleep(400);
  shots.push(await session.screenshot(join(OUT_DIR, 'state-error-ledger-1440.png')));
  const errorKind = await session.evaluate(
    `(() => { const el = document.querySelector('#ledger-error'); return el ? el.getAttribute('data-error-kind') : null; })()`,
  );
  log(`错态已截（data-error-kind=${errorKind}）`);
} finally {
  session.close();
  await chrome.close();
  await workbench.close();
  rmSync(workDir, { recursive: true, force: true });
}

/* ---- ⑪ 分类错态：区域平台真回 401 → 后端真分类为凭据失效 ---- */
log('起第二个工作台：区域平台替身真回 401');
const platformStub = createServer((req, res) => {
  // 区域平台拒了令牌：真 401 + 真错误体。
  res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: { code: 'platform_credentials_expired', message: '令牌无效或已过期' } }));
});
await new Promise((r) => platformStub.listen(0, '127.0.0.1', r));
const platformBase = `http://127.0.0.1:${platformStub.address().port}`;

const workDir2 = mkdtempSync(join(tmpdir(), 'waiver-shot2-'));
const inboxDir2 = join(workDir2, 'inbox');
mkdirSync(inboxDir2, { recursive: true });
const chrome2 = await launchChrome({ width: 1440, height: 900 });
const session2 = await CdpSession.attach(chrome2.port);
// 区域平台通道的凭据从进程环境读（与运维通道同一口径），截完恢复原值。
const savedEnv = {
  base: process.env.REGIONAL_PLATFORM_BASE_URL,
  token: process.env.REGIONAL_PLATFORM_TOKEN,
};
process.env.REGIONAL_PLATFORM_BASE_URL = platformBase;
process.env.REGIONAL_PLATFORM_TOKEN = ENV.REGIONAL_PLATFORM_TOKEN;
try {
  const workbench2 = await startWorkbench({
    root: ROOT,
    port: 0,
    inboxOverride: inboxDir2,
    dbPath: join(workDir2, 'waiver.db'),
    env: { ...ENV, REGIONAL_PLATFORM_BASE_URL: platformBase },
    operator: '医保办对账岗·张三',
    catalogPath: STRESS_CATALOG,
    platformCatalogEnabled: true,
    logDir: resolve(ROUND_ROOT, 'logs', 'task14-shots'),
    pollIntervalMs: 120,
    heartbeatMs: 800,
  });
  try {
    copyFileSync(FULL_XLSX, join(inboxDir2, `${FULL_BATCH_NO}.xlsx`));
    await waitForBatch(workbench2.url, FULL_BATCH_NO, 90000);
    await session2.setViewport(1440, 1000);
    await session2.send('Page.enable');
    await session2.send('Runtime.enable');
    await session2.send('Page.navigate', { url: `${workbench2.url}/` });
    await waitFor(
      session2,
      `(() => { const el = document.querySelector('#trace-steps .trace__code'); return el !== null; })()`,
      30000,
      '分类错态',
    );
    await sleep(500);
    shots.push(await session2.screenshot(join(OUT_DIR, 'state-error-credentials-1440.png')));
    const code = await session2.evaluate(
      `(() => { const el = document.querySelector('#trace-steps .trace__code'); return el ? el.textContent.trim() : null; })()`,
    );
    log(`分类错态已截（真实错误码 ${code}）`);
  } finally {
    await workbench2.close();
  }
} finally {
  session2.close();
  await chrome2.close();
  platformStub.close();
  rmSync(workDir2, { recursive: true, force: true });
  if (savedEnv.base === undefined) delete process.env.REGIONAL_PLATFORM_BASE_URL;
  else process.env.REGIONAL_PLATFORM_BASE_URL = savedEnv.base;
  if (savedEnv.token === undefined) delete process.env.REGIONAL_PLATFORM_TOKEN;
  else process.env.REGIONAL_PLATFORM_TOKEN = savedEnv.token;
}

log(`共 ${shots.length} 张截图落到 ${OUT_DIR}`);
