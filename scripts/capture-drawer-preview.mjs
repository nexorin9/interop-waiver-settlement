#!/usr/bin/env node
/**
 * 条目详情抽屉的真实渲染截图（实时工作台④ 产出预览证据）。
 *
 * 起一个**真的工作台进程**（静态页 + REST + SSE + 投递目录监听），往投递
 * 目录投一份带结算支付分项的样例批次，让引擎跑完，再用本机 Chrome headless
 * 真渲染页面截图，落到 docs/drawer-preview/。
 *
 * ## 为什么要绕一圈「探针页」
 *
 * 抽屉是**点一行才打开**的，Chrome 的 `--screenshot` 只会打开一个 URL，
 * 不会替我们点那一行。所以另起一个同源的探针服务：它把工作台的静态资源
 * 与 API 原样转发出去，再加一个 `/__probe` 页面——页面用 iframe 装上真实
 * 页面，等核对表真数据到齐后**点中目标行**，再由 Chrome 截整页。
 *
 * 必须是**同源**：跨源的话 iframe 的 `contentDocument` 取不到，点不了那一行。
 *
 * 说明：这里是**本条任务的预览证据**，不是最终实测证据——最终六种必备状态
 * 的截图由收尾的截图任务（Task 14）按同一套脚本产出到 docs/screenshots/。
 * 两份不混放，避免把预览图当成成品证据。
 *
 * 用法：node scripts/capture-drawer-preview.mjs
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startWorkbench } from '../src/server/workbench.ts';
import {
  contentTypeFor,
  defaultStaticMounts,
  readStaticFile,
  resolveStaticFile,
} from '../src/server/static-files.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const OUT_DIR = join(ROOT, 'docs', 'drawer-preview');
/** 带结算支付分项的样例批次（生成命令见 tests/samples/README.md）。 */
const SAMPLE_XLSX = join(ROOT, 'tests', 'samples', 'waiver_batch_drawer.xlsx');
const SAMPLE_CATALOG = 'tests/samples/catalog-snapshot.json';
const SAMPLE_BATCH_NO = 'waiver_batch_drawer';

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!chromePath) {
  console.error('[capture-drawer-preview] 本机没有 Chrome/Chromium，跳过截图');
  process.exit(2);
}

/** 启动闸门要看的八把凭据（本地占位值，不连任何真实系统）。 */
const ENV = {
  REGIONAL_PLATFORM_BASE_URL: 'https://platform.example.invalid',
  REGIONAL_PLATFORM_TOKEN: 'preview-regional-token',
  HIS_DB_HOST: '127.0.0.1',
  HIS_DB_PORT: '1521',
  HIS_DB_USER: 'preview-reader',
  HIS_DB_PASSWORD: 'preview-password',
  HIS_BASE_URL: 'https://his.example.invalid',
  HIS_TOKEN: 'preview-his-token',
};

/** 起一个同源探针服务：静态资源与 API 都转发到真工作台。 */
function startProbeServer(workbenchUrl) {
  const staticMounts = defaultStaticMounts(join(ROOT, 'src', 'web'), ROOT);
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/')) {
      // SSE 是长连接，转发过去会把截图进程吊着不退——探针只量版面。
      if (url.pathname.endsWith('/stream')) {
        res.writeHead(204);
        res.end();
        return;
      }
      fetch(`${workbenchUrl}${url.pathname}${url.search}`)
        .then(async (upstream) => {
          const body = Buffer.from(await upstream.arrayBuffer());
          res.writeHead(upstream.status, {
            'content-type': upstream.headers.get('content-type') ?? 'application/json',
          });
          res.end(body);
        })
        .catch(() => {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end('{}');
        });
      return;
    }
    if (url.pathname === '/__probe') {
      const width = Number(url.searchParams.get('w') ?? '1440');
      const caseId = url.searchParams.get('case') ?? 'CASE-L0005';
      const body = `<!doctype html><html lang="zh-CN"><body style="margin:0">
<iframe id="frame" src="/" style="width:${width}px;height:1300px;border:0"></iframe>
<script>
const frame = document.getElementById('frame');
const wanted = ${JSON.stringify(caseId)};
frame.addEventListener('load', () => {
  const doc = frame.contentDocument;
  let waited = 0;
  const tick = setInterval(() => {
    waited += 100;
    const row = doc.querySelector('.ledger__row[data-case-id="' + wanted + '"]');
    if (row !== null) {
      clearInterval(tick);
      row.click();
      // 进场动效（240ms）是一次性的过渡，截图要的是**稳态**。
      // headless 的动画时钟不跟着虚拟时间走，动效停在半路会拍成半透明，
      // 所以这里按稳态呈现（关掉过渡，内容与真实渲染完全一致）。
      const style = doc.createElement('style');
      style.textContent = '.drawer__body{animation:none !important;opacity:1 !important;transform:none !important}';
      doc.head.appendChild(style);
    } else if (waited > 10000) {
      clearInterval(tick);
    }
  }, 100);
});
</script></body></html>`;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(body);
      return;
    }
    const file = resolveStaticFile(staticMounts, url.pathname);
    if (file === null) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': contentTypeFor(file) });
    res.end(readStaticFile(file));
  });
  return new Promise((resolveServer) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolveServer({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((resolveClose) => {
            server.close(() => resolveClose());
            server.closeAllConnections();
          }),
      });
    });
  });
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
        '--virtual-time-budget=9000',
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
const inboxDir = mkdtempSync(join(tmpdir(), 'waiver-drawer-shot-'));
const userDataDir = mkdtempSync(join(tmpdir(), 'waiver-drawer-chrome-'));

const workbench = await startWorkbench({
  root: ROOT,
  port: 0,
  inboxOverride: inboxDir,
  env: ENV,
  catalogPath: SAMPLE_CATALOG,
  pollIntervalMs: 100,
  heartbeatMs: 500,
});

let probe = null;
try {
  copyFileSync(SAMPLE_XLSX, join(inboxDir, `${SAMPLE_BATCH_NO}.xlsx`));

  let ready = false;
  for (let i = 0; i < 150 && !ready; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    const response = await fetch(`${workbench.url}/api/v1/batches?limit=10`);
    const body = await response.json();
    ready = body.batches.some((batch) => batch.batch_no === SAMPLE_BATCH_NO);
  }
  if (!ready) {
    console.error('[capture-drawer-preview] 批次没跑起来，不截图');
    process.exitCode = 1;
  } else {
    probe = await startProbeServer(workbench.url);
    const shots = [
      // 勾稽不平的那条（有差异）：抽屉给出式一不平与差 5 元。
      { name: 'drawer-difference-1440.png', caseId: 'CASE-L0005', width: 1440, height: 1000 },
      // 孤儿记录那条：抽屉指名缺机构编码。
      { name: 'drawer-orphan-1440.png', caseId: 'CASE-L0006', width: 1440, height: 1000 },
      // 勾稽平的那条：四项齐全、两式都平。
      { name: 'drawer-balanced-1440.png', caseId: 'CASE-L0004', width: 1440, height: 1000 },
      // 窄屏：≤1280 时抽屉换到工作区下方整行摆（既有响应式规则），
      // 所以这一档要拍够高才看得到抽屉。
      { name: 'drawer-difference-1024.png', caseId: 'CASE-L0005', width: 1024, height: 1900 },
    ];
    for (const shot of shots) {
      const out = join(OUT_DIR, shot.name);
      const url = `${probe.url}/__probe?case=${encodeURIComponent(shot.caseId)}&w=${shot.width}`;
      await capture(url, out, shot.width, shot.height, userDataDir);
      console.log(`[capture-drawer-preview] ${shot.name}  ${shot.width}×${shot.height}`);
    }
  }
} finally {
  if (probe !== null) await probe.close();
  await workbench.close();
}
