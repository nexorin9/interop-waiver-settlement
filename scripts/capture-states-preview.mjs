#!/usr/bin/env node
/**
 * 三态与二次确认框的真实渲染预览（实时工作台⑥ 产出预览证据）。
 *
 * 起一个本地静态服务，用本机 Chrome headless 真渲染**产品代码本身**
 * （`src/web/states.js` 与 `src/web/dialog.js` 的渲染函数），出图落到
 * docs/states-preview/。
 *
 * 说明：这里是**预览证据**，不是最终实测截图——最终六种必备状态的截图由
 * 收尾的截图任务按同一套脚本产出到 docs/screenshots/。两份不混放，避免
 * 把预览图当成成品证据。
 *
 * 用法：node scripts/capture-states-preview.mjs
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const OUT_DIR = join(ROOT, 'docs', 'states-preview');

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!chromePath) {
  console.error('[capture-states-preview] 本机没有 Chrome/Chromium，跳过截图');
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

/** 预览页：直接调用产品代码里的渲染函数，不另写一份样例。 */
const PREVIEW_PAGE = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <title>三态与二次确认框 · 预览</title>
    <link rel="stylesheet" href="/design-system/default/tokens.css" />
    <link rel="stylesheet" href="/src/web/styles/app.css" />
  </head>
  <body>
    <div class="app-shell">
      <main class="workspace" style="padding:24px;display:flex;flex-direction:column;gap:16px">
        <section class="card">
          <div class="card__head"><div>
            <h2 class="card__title">加载态 · 空态</h2>
            <p class="card__desc">三态各有各的结构与下一步动作，不是一个盒子换文字</p>
          </div></div>
          <div id="states" style="display:flex;flex-direction:column;gap:16px"></div>
        </section>
        <section class="card">
          <div class="card__head"><div>
            <h2 class="card__title">三类错态</h2>
            <p class="card__desc">凭据失效 / 目录版本被平台清理 / 院内侧未取到 —— 处置动作各不相同</p>
          </div></div>
          <div id="errors" style="display:flex;flex-direction:column;gap:16px"></div>
        </section>
      </main>
    </div>
    <div class="dialog-root" id="dialog-root"></div>
    <script type="module">
      import {
        renderEmptyState,
        renderErrorState,
        renderLoadingState,
      } from '/src/web/states.js';
      import {
        describeDestructiveAction,
        renderConfirmDialog,
      } from '/src/web/dialog.js';

      document.getElementById('states').innerHTML = [
        renderLoadingState('正在取批次列表…'),
        renderEmptyState({
          title: '把区域平台下发的互认减免明细 xlsx 投进 ./inbox/waiver/，服务会自动接手',
          desc: '投递目录里还没有批次文件 · 服务会在文件落稳后自动接手并跑完八步',
          action: '下一步：把本批明细投进投递目录，不用重启服务',
        }),
      ].join('');

      document.getElementById('errors').innerHTML = [
        renderErrorState({ kind: 'credentials_expired', code: 'platform_credentials_expired' }),
        renderErrorState({ kind: 'catalog_version_missing', code: 'catalog_not_found' }),
        renderErrorState({ kind: 'source_unreachable', code: 'his_source_unreachable' }),
      ].join('');

      const root = document.getElementById('dialog-root');
      root.innerHTML = renderConfirmDialog(
        describeDestructiveAction('withdraw_confirmations', {
          batch_no: '占位批次己',
          confirmed_count: 12,
          unconfirmed_count: 3,
          pending_count: 15,
        }),
      );
      root.hidden = false;
      window.__previewReady = true;
    </script>
  </body>
</html>`;

function startStaticServer() {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/__states') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PREVIEW_PAGE);
      return;
    }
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
  return new Promise((resolveServer) => {
    server.listen(0, '127.0.0.1', () => resolveServer(server));
  });
}

function capture(url, outFile, width, height) {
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
        `--user-data-dir=${mkdtempSync(join(tmpdir(), 'waiver-states-shot-'))}`,
        `--window-size=${width},${height}`,
        '--virtual-time-budget=6000',
        `--screenshot=${outFile}`,
        url,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let err = '';
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('error', rejectRun);
    child.on('close', (code) => {
      if (code !== 0 && !existsSync(outFile)) {
        rejectRun(new Error(`chrome 退出码 ${code}：${err.slice(0, 400)}`));
        return;
      }
      resolveRun(outFile);
    });
  });
}

const server = await startStaticServer();
const { port } = server.address();
mkdirSync(OUT_DIR, { recursive: true });

const shots = [
  { file: 'states-1440.png', width: 1440, height: 1400 },
  { file: 'states-390.png', width: 390, height: 1500 },
];

for (const shot of shots) {
  const outFile = join(OUT_DIR, shot.file);
  await capture(`http://127.0.0.1:${port}/__states`, outFile, shot.width, shot.height);
  console.log(`[capture-states-preview] 已出图 ${outFile}`);
}

server.close();
