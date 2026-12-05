#!/usr/bin/env node
/**
 * 骨架期真实渲染截图（Task 3 产出预览证据）。
 *
 * 起一个本地静态服务，用本机 Chrome headless 真渲染 src/web/index.html，
 * 按 1440 / 1024 / 768 三档宽度出图，落到 docs/skeleton-preview/。
 *
 * 说明：这里是**骨架期预览**，不是最终实测证据——最终六种必备状态的截图
 * 由收尾的截图任务按同一套脚本产出到 docs/screenshots/。两份不混放，
 * 避免把骨架图当成成品证据。
 *
 * 用法：node scripts/capture-preview.mjs
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const OUT_DIR = join(ROOT, 'docs', 'skeleton-preview');

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!chromePath) {
  console.error('[capture-preview] 本机没有 Chrome/Chromium，跳过截图');
  process.exit(2);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.jpg': 'image/jpeg',
};

function startStaticServer() {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const rel = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
    const file = join(ROOT, rel);
    if (!file.startsWith(ROOT) || !existsSync(file)) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

function capture(url, outFile, width, height, userDataDir) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(
      chromePath,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--no-first-run',
        '--no-default-browser-check',
        '--hide-scrollbars',
        `--user-data-dir=${userDataDir}`,
        `--window-size=${width},${height}`,
        `--screenshot=${outFile}`,
        '--virtual-time-budget=5000',
        url,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let err = '';
    child.stderr.on('data', (c) => {
      err += c;
    });
    child.on('error', rejectRun);
    child.on('close', (code) => {
      if (code !== 0 || !existsSync(outFile)) {
        rejectRun(new Error(`chrome 退出码 ${code}：${err.slice(0, 300)}`));
        return;
      }
      resolveRun();
    });
  });
}

mkdirSync(OUT_DIR, { recursive: true });
const server = await startStaticServer();
const { port } = server.address();
const userDataDir = mkdtempSync(join(tmpdir(), 'waiver-shot-'));
const page = `http://127.0.0.1:${port}/src/web/index.html`;

const shots = [
  { name: 'skeleton-1440.png', width: 1440, height: 900 },
  { name: 'skeleton-1024.png', width: 1024, height: 900 },
  { name: 'skeleton-768.png', width: 768, height: 900 },
  { name: 'skeleton-full-1440.png', width: 1440, height: 2400 },
];

for (const shot of shots) {
  const out = join(OUT_DIR, shot.name);
  await capture(page, out, shot.width, shot.height, userDataDir);
  console.log(`[capture-preview] ${shot.name}  ${shot.width}×${shot.height}`);
}

await new Promise((r) => server.close(r));
