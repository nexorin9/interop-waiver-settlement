#!/usr/bin/env node
/**
 * 双人确认与提交按钮禁用态的真实渲染截图（实时工作台⑤ 产出预览证据）。
 *
 * 起一个真工作台 + 一个同源探针服务，用本机 Chrome headless 真渲染
 * `src/web/index.html`，按四张图出片，落到 `docs/confirm-preview/`：
 *
 * 1. `confirm-blocked-1440.png`——三条差异都没签：提交按钮是**禁用态**，
 *    原因行写「3 条差异待确认，其中 3 条缺医保办对账岗确认、3 条缺财务科结算岗确认」；
 * 2. `confirm-panel-1440.png`——点开一条差异，抽屉底部是双人确认面板
 *    （岗位选择 / 确认人署名 / 确认通过 / 驳回）；
 * 3. `confirm-signed-1440.png`——签了一条之后：面板挂「医保办对账岗已确认」徽标，
 *    原因行改成「还缺 财务科结算岗 的确认」；
 * 4. `confirm-ready-1440.png`——三条都签齐之后：提交按钮解除禁用，
 *    原因行写「已全部完成双人确认，可以提交区域平台」。
 *
 * 说明：这里是**功能预览**，不是最终实测证据——最终六种必备状态的截图由收尾的
 * 截图任务按同一套脚本产出到 `docs/screenshots/`。两份不混放。
 *
 * 用法：node scripts/capture-confirm-preview.mjs
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startWorkbench } from '../src/server/workbench.ts';
import { defaultStaticMounts, resolveStaticFile, contentTypeFor, readStaticFile } from '../src/server/static-files.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const OUT_DIR = join(ROOT, 'docs', 'confirm-preview');
const SAMPLE_XLSX = join(ROOT, 'tests', 'samples', 'waiver_batch_drawer.xlsx');
const SAMPLE_CATALOG = 'tests/samples/catalog-snapshot.json';
const SAMPLE_BATCH_NO = 'waiver_batch_drawer';

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!chromePath) {
  console.error('[capture-confirm-preview] 本机没有 Chrome/Chromium，跳过截图');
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

/**
 * 起一个同源探针服务：静态资源与 API 都转发到真工作台。
 *
 * API 转发**保留方法与请求体**——确认面板要点「确认通过」，那是一次 POST，
 * 探针只转 GET 就点不动。
 */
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
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        fetch(`${workbenchUrl}${url.pathname}${url.search}`, {
          method: req.method,
          headers: { 'content-type': req.headers['content-type'] ?? 'application/json' },
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
        })
          .then(async (upstream) => {
            const payload = Buffer.from(await upstream.arrayBuffer());
            res.writeHead(upstream.status, {
              'content-type': upstream.headers.get('content-type') ?? 'application/json',
            });
            res.end(payload);
          })
          .catch(() => {
            res.writeHead(502, { 'content-type': 'application/json' });
            res.end('{}');
          });
      });
      return;
    }

    /**
     * 探针页：在 iframe 里驱动真实页面。
     *
     * `case`——点开哪一条；`role` / `approver`——替谁签（不签就只拍禁用态）；
     * `drawer`——是否把抽屉打开。
     */
    if (url.pathname === '/__probe') {
      const width = Number(url.searchParams.get('w') ?? '1440');
      const caseId = url.searchParams.get('case') ?? 'CASE-L0005';
      const role = url.searchParams.get('role') ?? '';
      const approver = url.searchParams.get('approver') ?? '';
      const openDrawer = url.searchParams.get('drawer') === '1';
      // iframe 高度 = 视口高度：抽屉是 sticky 且 max-height = 100vh - 40px，
      // iframe 比视口矮就会把抽屉底部（确认面板）裁掉。
      const height = Number(url.searchParams.get('h') ?? '1400');
      const html = `<!doctype html><html lang="zh-CN"><body style="margin:0">
<iframe id="frame" src="/" style="width:${width}px;height:${height}px;border:0"></iframe>
<script>
const frame = document.getElementById('frame');
const wanted = ${JSON.stringify(caseId)};
const role = ${JSON.stringify(role)};
const approver = ${JSON.stringify(approver)};
const openDrawer = ${JSON.stringify(openDrawer)};
frame.addEventListener('load', () => {
  const doc = frame.contentDocument;
  let waited = 0;
  const settle = () => {
    // 进场动效（240ms）是一次性的过渡，截图要的是**稳态**。
    const style = doc.createElement('style');
    style.textContent = '.drawer__body{animation:none !important;opacity:1 !important;transform:none !important}';
    doc.head.appendChild(style);
    // 抽屉内容长，确认面板在**最下面**——滚到底再拍，否则拍到的只是举证四件套。
    // 滚动的是 .drawer 本身（它 overflow-y: auto），不是 .drawer__body。
    const drawer = doc.querySelector('.drawer');
    if (drawer !== null) drawer.scrollTop = drawer.scrollHeight;
    const body = doc.querySelector('.drawer__body');
    if (body !== null) body.scrollTop = body.scrollHeight;
  };
  const tick = setInterval(() => {
    waited += 100;
    const rows = doc.querySelectorAll('.ledger__row');
    if (rows.length === 0) {
      if (waited > 10000) clearInterval(tick);
      return;
    }
    const row = doc.querySelector('.ledger__row[data-case-id="' + wanted + '"]');
    if (row === null) {
      if (waited > 10000) clearInterval(tick);
      return;
    }
    if (openDrawer) {
      row.click();
      setTimeout(() => {
        settle();
        if (role === '') return;
        const panel = doc.querySelector('.confirm');
        if (panel === null) return;
        const select = panel.querySelector('[data-confirm-role]');
        const input = panel.querySelector('[data-confirm-approver]');
        if (select !== null) select.value = role;
        if (input !== null) input.value = approver;
        const approve = panel.querySelector('[data-confirm-action="approve"]');
        if (approve !== null) approve.click();
      }, 600);
    }
    if (openDrawer) return;
    if (role !== '') {
      // 不开抽屉：直接把确认打给后端（页面随后自己刷新）。
      fetch('/api/v1/batches/waiver_batch_drawer/confirmations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ case_id: wanted, role: role, approver: approver, approved: true }),
      });
    }
    clearInterval(tick);
  }, 100);
});
</script></body></html>`;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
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
const inboxDir = mkdtempSync(join(tmpdir(), 'waiver-confirm-shot-'));
const userDataDir = mkdtempSync(join(tmpdir(), 'waiver-confirm-chrome-'));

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
    console.error('[capture-confirm-preview] 批次没跑起来，不截图');
    process.exitCode = 1;
  } else {
    probe = await startProbeServer(workbench.url);

    // ① 三条都没签：按钮禁用 + 原因行写清还差谁。
    await capture(
      `${probe.url}/__probe?w=1440`,
      join(OUT_DIR, 'confirm-blocked-1440.png'),
      1440,
      1000,
      userDataDir,
    );
    console.log('[capture-confirm-preview] confirm-blocked-1440.png');

    // ② 点开一条差异：抽屉里的双人确认面板。
    await capture(
      `${probe.url}/__probe?case=CASE-L0005&drawer=1&w=1440&h=1800`,
      join(OUT_DIR, 'confirm-panel-1440.png'),
      1440,
      1800,
      userDataDir,
    );
    console.log('[capture-confirm-preview] confirm-panel-1440.png');

    // ③ 签了一条：面板挂「已确认」徽标，缺的那个岗位写在原因行上。
    await fetch(`${workbench.url}/api/v1/batches/${SAMPLE_BATCH_NO}/confirmations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        case_id: 'CASE-L0005',
        role: '医保办对账岗',
        approver: '张三',
        approved: true,
      }),
    });
    await capture(
      `${probe.url}/__probe?case=CASE-L0005&drawer=1&w=1440&h=1800`,
      join(OUT_DIR, 'confirm-signed-1440.png'),
      1440,
      1800,
      userDataDir,
    );
    console.log('[capture-confirm-preview] confirm-signed-1440.png');

    // ④ 三条都签齐：按钮解除禁用，原因行写「可以提交区域平台」。
    for (const caseId of ['CASE-L0005', 'CASE-L0006', 'CASE-L0007']) {
      for (const [role, approver] of [
        ['医保办对账岗', '张三'],
        ['财务科结算岗', '李四'],
      ]) {
        await fetch(`${workbench.url}/api/v1/batches/${SAMPLE_BATCH_NO}/confirmations`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ case_id: caseId, role, approver, approved: true }),
        });
      }
    }
    await capture(
      `${probe.url}/__probe?w=1440`,
      join(OUT_DIR, 'confirm-ready-1440.png'),
      1440,
      1000,
      userDataDir,
    );
    console.log('[capture-confirm-preview] confirm-ready-1440.png');
  }
} finally {
  if (probe !== null) await probe.close();
  await workbench.close();
}
