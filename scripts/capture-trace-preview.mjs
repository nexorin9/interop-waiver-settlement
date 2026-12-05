#!/usr/bin/env node
/**
 * 步骤轨迹条的真实渲染截图（实时工作台② 产出预览证据）。
 *
 * 起一个**真的工作台进程**（静态页 + REST + SSE + 投递目录监听），往投递
 * 目录投一份真实形态的 xlsx，让引擎跑完八步，再用本机 Chrome headless
 * 真渲染页面截图，落到 docs/trace-preview/。
 *
 * 说明：这里是**本条任务的预览证据**，不是最终实测证据——最终六种必备状态
 * 的截图由收尾的截图任务（Task 14）按同一套脚本产出到 docs/screenshots/。
 * 两份不混放，避免把预览图当成成品证据。
 *
 * 用法：node scripts/capture-trace-preview.mjs
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startWorkbench } from '../src/server/workbench.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const OUT_DIR = join(ROOT, 'docs', 'trace-preview');
const SAMPLE_XLSX = join(ROOT, 'tests', 'samples', 'waiver_batch_sample.xlsx');

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!chromePath) {
  console.error('[capture-trace-preview] 本机没有 Chrome/Chromium，跳过截图');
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
        '--virtual-time-budget=8000',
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
const inboxDir = mkdtempSync(join(tmpdir(), 'waiver-trace-shot-'));
const userDataDir = mkdtempSync(join(tmpdir(), 'waiver-trace-chrome-'));

const workbench = await startWorkbench({
  root: ROOT,
  port: 0,
  inboxOverride: inboxDir,
  env: ENV,
  pollIntervalMs: 100,
  heartbeatMs: 500,
});

try {
  // 投一份真实形态的批次进去，等它跑完八步。
  const batchNo = '示例批次-轨迹预览';
  const batchDir = join(inboxDir, batchNo);
  mkdirSync(batchDir, { recursive: true });
  copyFileSync(SAMPLE_XLSX, join(batchDir, `${batchNo}.xlsx`));

  let ready = false;
  for (let i = 0; i < 100 && !ready; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    const response = await fetch(`${workbench.url}/api/v1/batches?limit=10`);
    const body = await response.json();
    ready = body.batches.some((batch) => batch.batch_no === batchNo);
  }
  if (!ready) {
    console.error('[capture-trace-preview] 批次没跑起来，不截图');
    process.exitCode = 1;
  } else {
    const shots = [
      { name: 'trace-1440.png', width: 1440, height: 900 },
      { name: 'trace-1440-full.png', width: 1440, height: 1600 },
      { name: 'trace-1024.png', width: 1024, height: 900 },
      { name: 'trace-768.png', width: 768, height: 1100 },
    ];
    for (const shot of shots) {
      const out = join(OUT_DIR, shot.name);
      await capture(`${workbench.url}/`, out, shot.width, shot.height, userDataDir);
      console.log(`[capture-trace-preview] ${shot.name}  ${shot.width}×${shot.height}`);
    }
  }
} finally {
  await workbench.close();
}
