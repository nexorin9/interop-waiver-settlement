/**
 * Chrome DevTools Protocol 迷你客户端（收尾截图任务用）。
 *
 * ## 为什么需要 CDP，而不是只用 `--screenshot`
 *
 * `chrome --headless --screenshot=...` 只能截「页面加载完的那一帧」。
 * 但收尾要交的证据里有三种状态**截不到**：
 *
 * - **加载态**：骨架只存在���首帧到第一个接口返回之间，加载完就没了；
 * - **焦点可见**：`:focus-visible` 要真键盘交互才会亮，`--screenshot` 不发按键；
 * - **错态**：得先让��口真的失败，页面才会画错态块。
 *
 * 所以这里用 CDP（Chrome 自己的调试协议）驱动本机 Chrome：拦请求、
 * 发按键、跑表达式、截指定视口。**不引入 Playwright / Puppeteer**——
 * 截图是验收证据，不是产品能力，为它拖进几百兆浏览器依赖不划算，
 * 而且结算日那台机器上未必装得上。
 *
 * ## 三条纪律
 *
 *  1. **截的是真页面**：URL 指向跑起来的真服务，截图里的每个字都是服务
 *     真返回的数据。
 *  2. **本机没装 Chrome 就跳过，不假装通过**：调用方据此跳过截图用例，
 *     而不是塞一张示意图充数。
 *  3. **每次用独立 user-data-dir**：避免「上一个页面没关干净，截到旧画面」。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { findChrome } from './chrome-shot.mjs';

export { findChrome };

/**
 * 起一个带调试端口的 headless Chrome。
 *
 * @param {object} [options] 选项
 * @param {number} [options.width] 初始视口宽
 * @param {number} [options.height] 初始视口高
 * @returns {Promise<{port: number, close: () => Promise<void>}>}
 */
export async function launchChrome(options = {}) {
  const chromePath = findChrome();
  if (chromePath === null) {
    throw new Error('本机没有 Chrome/Chromium，截图跳过');
  }
  const { width = 1440, height = 900 } = options;
  const userDataDir = mkdtempSync(join(tmpdir(), 'waiver-cdp-'));
  const child = spawn(
    chromePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-scrollbars',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      `--window-size=${width},${height}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  const portFile = join(userDataDir, 'DevToolsActivePort');
  let port = 0;
  for (let attempt = 0; attempt < 100 && port === 0; attempt += 1) {
    await new Promise((r) => setTimeout(r, 100));
    if (existsSync(portFile)) {
      const text = readFileSync(portFile, 'utf8');
      const first = text.split('\n')[0]?.trim();
      if (first !== undefined && /^\d+$/.test(first)) port = Number.parseInt(first, 10);
    }
  }
  if (port === 0) {
    child.kill('SIGKILL');
    throw new Error(`Chrome 调试端口没起来：${stderr.slice(0, 300)}`);
  }

  return {
    port,
    close: async () => {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 200));
      if (child.exitCode === null) child.kill('SIGKILL');
    },
  };
}

/**
 * 一条 CDP 连接。
 *
 * 事件用 `waitFor` 订阅；`on` 注册常驻监听（例如拦请求）。
 */
export class CdpSession {
  /** @param {import('node:net').Socket} ws 已连上的 WebSocket */
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
    ws.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      if (typeof message.id === 'number') {
        const entry = this.pending.get(message.id);
        if (entry === undefined) return;
        this.pending.delete(message.id);
        if (message.error) {
          entry.reject(new Error(`${entry.method} 失败：${message.error.message}`));
        } else {
          entry.resolve(message.result);
        }
        return;
      }
      const handlers = this.listeners.get(message.method);
      if (handlers === undefined) return;
      for (const handler of [...handlers]) {
        try {
          handler(message.params ?? {});
        } catch {
          /* 监听器出错不该把整条连接带崩。 */
        }
      }
    });
    ws.addEventListener('close', () => {
      this.closed = true;
    });
  }

  /**
   * 连到某个页面 target。
   *
   * @param {number} port Chrome 调试端口
   * @returns {Promise<CdpSession>}
   */
  static async attach(port) {
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
    const page = targets.find((t) => t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string');
    if (page === undefined) throw new Error('Chrome 里没找到可接管的页面 target');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolveOpen, rejectOpen) => {
      ws.addEventListener('open', () => resolveOpen(undefined), { once: true });
      ws.addEventListener('error', () => rejectOpen(new Error('CDP WebSocket 连接失败')), {
        once: true,
      });
    });
    return new CdpSession(ws);
  }

  /**
   * 发一条 CDP 命令。
   *
   * @param {string} method 方法名
   * @param {object} [params] 参数
   * @returns {Promise<object>}
   */
  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('CDP 连接已关闭'));
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolveCall, rejectCall) => {
      this.pending.set(id, { resolve: resolveCall, reject: rejectCall, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * 注册事件监听。
   *
   * @param {string} event 事件名
   * @param {(params: object) => void} handler 监听器
   */
  on(event, handler) {
    const handlers = this.listeners.get(event) ?? [];
    handlers.push(handler);
    this.listeners.set(event, handlers);
  }

  /**
   * 等一个事件（一次性）。
   *
   * @param {string} event 事件名
   * @param {number} [timeoutMs] 超时
   * @returns {Promise<object>}
   */
  waitFor(event, timeoutMs = 15000) {
    return new Promise((resolveEvent, rejectEvent) => {
      const timer = setTimeout(() => {
        rejectEvent(new Error(`等事件 ${event} 超时（${timeoutMs} 毫秒）`));
      }, timeoutMs);
      this.on(event, (params) => {
        clearTimeout(timer);
        resolveEvent(params);
      });
    });
  }

  /**
   * 在页面里跑一段表达式（等 Promise 解析，取回可序列化结果）。
   *
   * @param {string} expression 表达式
   * @returns {Promise<unknown>}
   */
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      const text = result.exceptionDetails.exception?.description ?? '页面表达式抛错';
      throw new Error(text);
    }
    return result.result?.value;
  }

  /**
   * 设视口尺寸（真机尺寸，不是 CSS zoom）。
   *
   * @param {number} width 宽
   * @param {number} height 高
   */
  async setViewport(width, height) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  /**
   * 截一张图并落盘。
   *
   * @param {string} outFile 输出文件（绝对路径）
   */
  async screenshot(outFile) {
    const result = await this.send('Page.captureScreenshot', { format: 'png' });
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, Buffer.from(result.data, 'base64'));
    return outFile;
  }

  /**
   * 按一次 Tab（真键盘事件，` :focus-visible` 才会亮）。
   *
   * @param {number} [times] 按几次
   */
  async pressTab(times = 1) {
    for (let i = 0; i < times; i += 1) {
      await this.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'Tab',
        code: 'Tab',
        windowsVirtualKeyCode: 9,
        nativeVirtualKeyCode: 9,
      });
      await this.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Tab',
        code: 'Tab',
        windowsVirtualKeyCode: 9,
        nativeVirtualKeyCode: 9,
      });
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  /**
   * 关掉连接。
   */
  close() {
    try {
      this.ws.close();
    } catch {
      /* 已经断了就算了。 */
    }
  }
}
