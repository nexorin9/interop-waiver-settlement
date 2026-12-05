/**
 * 本机 Chrome headless 截图助手（实时工作台⑦ 抽出，收尾截图任务复用）。
 *
 * ## 为什么不用 Playwright / Puppeteer
 *
 * 截图是**验收证据**，不是产品能力。为了截一张图给项目引入几百兆的浏览器
 * 依赖不划算——而且结算日那台机器上未必装得上。Chrome 的
 * `--headless=new --screenshot` 够用：真渲染、真排版、真执行 JS。
 *
 * ## 三条纪律
 *
 *  1. **截的是真页面**：URL 指向**跑起来的真服务**（不是另写一份静态
 *     样例页）。截图里看到的数据就是服务真的返回的数据。
 *  2. **本机没装 Chrome 就跳过，不假装通过**：返回 null，调用方据此
 *     跳过截图用例（`skip: true`），而不是塞一张示意图充数。
 *  3. **每次用独立 user-data-dir**：并发截图时不共用 profile，避免
 *     「上一个页面没关干净导致下一个截到旧画面」。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';

/** 本机可能的 Chrome / Chromium 位置。 */
export const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

/** 找本机的 Chrome；找不到返回 null。 */
export function findChrome() {
  return CHROME_CANDIDATES.find((candidate) => existsSync(candidate)) ?? null;
}

/**
 * 截一张图。
 *
 * @param {object} options 选项
 * @param {string} options.url 要打开的地址
 * @param {string} options.outFile 输出文件（绝对路径）
 * @param {number} [options.width] 视口宽
 * @param {number} [options.height] 视口高
 * @param {number} [options.virtualTimeBudget] 虚拟时间预算（毫秒）
 * @returns {Promise<string|null>} 截图路径；本机没有 Chrome 时返回 null
 */
export async function capturePage(options) {
  const chromePath = findChrome();
  if (chromePath === null) return null;

  const {
    url,
    outFile,
    width = 1440,
    height = 900,
    virtualTimeBudget = 6000,
  } = options;

  mkdirSync(dirname(outFile), { recursive: true });
  const userDataDir = mkdtempSync(`${tmpdir()}/waiver-shot-`);

  await new Promise((resolveRun, rejectRun) => {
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
        `--virtual-time-budget=${virtualTimeBudget}`,
        url,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', rejectRun);
    child.on('close', (code) => {
      if (code !== 0 || !existsSync(outFile)) {
        rejectRun(new Error(`chrome 退出码 ${code}：${stderr.slice(0, 300)}`));
        return;
      }
      resolveRun();
    });
  });

  return outFile;
}
