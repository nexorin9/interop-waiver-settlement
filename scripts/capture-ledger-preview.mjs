#!/usr/bin/env node
/**
 * 《互认减免核对表》页的真实渲染截图（实时工作台③ 产出预览证据）。
 *
 * 起一个**真的工作台进程**（静态页 + REST + SSE + 投递目录监听），往投递
 * 目录投一份 2000 行的真实形态批次，让引擎跑完，再用本机 Chrome headless
 * 真渲染页面截图，落到 docs/ledger-preview/。
 *
 * 之所以要真截图：粘性表头、数值列右对齐、筛选与分页条这三样，**只有真
 * 渲染出来才看得出来**。单测能证明选择器与类名对，证明不了「滚下去表头
 * 还在」「金额列小数点对齐」。
 *
 * 说明：这里是**本条任务的预览证据**，不是最终实测证据——最终六种必备状态
 * 的截图由收尾的截图任务（Task 14）按同一套脚本产出到 docs/screenshots/。
 * 两份不混放，避免把预览图当成成品证据。
 *
 * 用法：node scripts/capture-ledger-preview.mjs
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startWorkbench } from '../src/server/workbench.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const OUT_DIR = join(ROOT, 'docs', 'ledger-preview');
/** 样例批次（250 行，够翻 5 页；生成命令见 tests/samples/README.md）。 */
const SAMPLE_XLSX = join(ROOT, 'tests', 'samples', 'waiver_batch_250_42.xlsx');
const SAMPLE_CATALOG = 'tests/samples/catalog-snapshot.json';
const SAMPLE_BATCH_NO = 'waiver_batch_250_42';

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!chromePath) {
  console.error('[capture-ledger-preview] 本机没有 Chrome/Chromium，跳过截图');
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
const inboxDir = mkdtempSync(join(tmpdir(), 'waiver-ledger-shot-'));
const userDataDir = mkdtempSync(join(tmpdir(), 'waiver-ledger-chrome-'));

const workbench = await startWorkbench({
  root: ROOT,
  port: 0,
  inboxOverride: inboxDir,
  env: ENV,
  catalogPath: SAMPLE_CATALOG,
  pollIntervalMs: 100,
  heartbeatMs: 500,
});

try {
  // 投一份 250 行的真实形态样例批次（够翻页：>200 行才分页）。
  const batchNo = SAMPLE_BATCH_NO;
  copyFileSync(SAMPLE_XLSX, join(inboxDir, `${batchNo}.xlsx`));

  let ready = false;
  for (let i = 0; i < 150 && !ready; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    const response = await fetch(`${workbench.url}/api/v1/batches?limit=10`);
    const body = await response.json();
    ready = body.batches.some((batch) => batch.batch_no === batchNo);
  }
  if (!ready) {
    console.error('[capture-ledger-preview] 批次没跑起来，不截图');
    process.exitCode = 1;
  } else {
    const shots = [
      { name: 'ledger-1440.png', width: 1440, height: 900 },
      { name: 'ledger-1440-full.png', width: 1440, height: 1600 },
      { name: 'ledger-1024.png', width: 1024, height: 900 },
      { name: 'ledger-768.png', width: 768, height: 1100 },
    ];
    for (const shot of shots) {
      const out = join(OUT_DIR, shot.name);
      await capture(`${workbench.url}/`, out, shot.width, shot.height, userDataDir);
      console.log(`[capture-ledger-preview] ${shot.name}  ${shot.width}×${shot.height}`);
    }
  }
} finally {
  await workbench.close();
}
