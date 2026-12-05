/**
 * 实时工作台①的验收测试。
 *
 * 验四件事：
 *
 *   1. **纯函数层**：批次列表渲染出批次号与状态；空态给出下一步动作；
 *      SSE 帧解析不把坏帧带崩。
 *   2. **HTTP 端到端**：`GET /api/v1/batches` 按 keyset 分页返回；静态页与
 *      静态资源能取到；路径穿越拿不到文件。
 *   3. **SSE 推送**：订阅之后，**真的投一个批次进投递目录**，页面收到状态
 *      变化事件——不是直接往总线上喊，而是走完整条链路（投递目录 → 引擎 →
 *      事件总线 → SSE → 客户端）。
 *   4. **真实浏览器**：本机 Chrome 打开真页面，DOM 里能看到批次号与状态
 *      徽标；没有批次时空态给出下一步动作。
 *
 * 第 3 条是本任务的核心：SSE 通道「能推」不算数，「批次状态变了它就推」
 * 才算数。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import { BATCH_STREAM_PATH, startWorkbench, type RunningWorkbench } from '../../src/server/workbench.ts';
import {
  emptyStateDescription,
  emptyStateTitle,
  parseSseFrame,
  renderBatchItems,
  renderWritebackNote,
} from '../../src/web/app.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const SAMPLE_XLSX = join(ROOT, 'tests', 'samples', 'waiver_batch_sample.xlsx');

/** 启动闸门要看的八把凭据（测试里给占位值，不连任何真实系统）。 */
const TEST_ENV: NodeJS.ProcessEnv = {
  REGIONAL_PLATFORM_BASE_URL: 'https://platform.example.invalid',
  REGIONAL_PLATFORM_TOKEN: 'test-regional-token',
  HIS_DB_HOST: '127.0.0.1',
  HIS_DB_PORT: '1521',
  HIS_DB_USER: 'test-reader',
  HIS_DB_PASSWORD: 'test-password',
  HIS_BASE_URL: 'https://his.example.invalid',
  HIS_TOKEN: 'test-his-token',
};

/* ------------------------------------------------------------------ *
 * 一、纯函数层
 * ------------------------------------------------------------------ */

describe('实时工作台 · 批次列表渲染（纯函数）', () => {
  const batches = [
    {
      batch_no: '占位批次-甲',
      status: 'running',
      status_label: '核对中',
      record_count: 1508,
      last_activity_at: '2026-03-11T09:42:00.000Z',
    },
    {
      batch_no: '占位批次-乙',
      status: 'held',
      status_label: '待确认',
      record_count: 2037,
      last_activity_at: '2026-03-10T16:05:00.000Z',
    },
  ];

  it('每条渲染出批次号与状态徽标', () => {
    const html = renderBatchItems(batches);
    assert.match(html, /占位批次-甲/);
    assert.match(html, /占位批次-乙/);
    assert.match(html, /核对中/);
    assert.match(html, /待确认/);
    assert.match(html, /badge--running/);
    assert.match(html, /badge--held/);
  });

  it('条目数带千分位，时间统一成 YYYY-MM-DD HH:mm', () => {
    const html = renderBatchItems(batches);
    assert.match(html, /1,508/);
    assert.match(html, /2,037/);
    assert.match(html, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  });

  it('状态不同，徽标底色也不同（一眼能分出来）', () => {
    const html = renderBatchItems(batches);
    const classes = [...html.matchAll(/class="badge (badge--[a-z]+)"/g)].map((m) => m[1]);
    assert.deepEqual(classes, ['badge--running', 'badge--held']);
  });

  it('条目数取不到时不给 0——「没归拢出分布」与「一条都没有」是两回事', () => {
    const html = renderBatchItems([{ batch_no: '占位批次-丙', status: 'pending', status_label: '待处理' }]);
    assert.match(html, /条目数未归拢/);
    assert.ok(!/>0</.test(html), '缺失的条目数被显示成了 0');
  });

  it('空列表返回空串（而不是一段占位 HTML）', () => {
    assert.equal(renderBatchItems([]), '');
    assert.equal(renderBatchItems(undefined as never), '');
  });

  it('批次号来自文件名，必须转义后再拼进 HTML', () => {
    const html = renderBatchItems([
      { batch_no: '<img src=x onerror=alert(1)>', status: 'pending', status_label: '待处理' },
    ]);
    assert.ok(!html.includes('<img'), '批次号里的标签被原样拼进了 HTML');
    assert.match(html, /&lt;img/);
  });
});

describe('实时工作台 · 院内台账回写提示（不是静默失败）', () => {
  it('回写成功与尚未回写都不出声——常态不该占位置', () => {
    assert.equal(renderWritebackNote('written'), '');
    assert.equal(renderWritebackNote('not_started'), '');
    assert.equal(renderWritebackNote(undefined), '');
    assert.equal(renderWritebackNote(null), '');

    const html = renderBatchItems([
      { batch_no: 'B-1', status: 'archived', status_label: '已归档', writeback_status: 'written' },
    ]);
    assert.ok(!html.includes('回写'), '回写成功不该在列表里出声');
  });

  it('待回写要出声：平台已受理、院内台账还没写进去', () => {
    const html = renderBatchItems([
      {
        batch_no: 'B-2',
        status: 'submitted',
        status_label: '已提交',
        writeback_status: 'pending_writeback',
      },
    ]);
    assert.match(html, /待回写院内台账/);
    assert.match(html, /data-tone="warning"/);
  });

  it('院内拒收要出声，且语气比「待回写」重', () => {
    const html = renderBatchItems([
      {
        batch_no: 'B-3',
        status: 'submitted',
        status_label: '已提交',
        writeback_status: 'rejected',
      },
    ]);
    assert.match(html, /院内拒收回写/);
    assert.match(html, /data-tone="danger"/);
  });
});

describe('实时工作台 · 空态给出下一步动作', () => {
  it('空态标题写清「把文件投进哪个目录」', () => {
    const title = emptyStateTitle();
    assert.match(title, /inbox\/waiver/);
    assert.match(title, /xlsx/);
    assert.match(title, /自动接手/);
  });

  it('空态说明不是「暂无数据」这类无信息文案', () => {
    const desc = emptyStateDescription();
    assert.ok(!/暂无数据|无数据|没有数据/.test(desc), `空态说明是无信息文案：${desc}`);
    assert.match(desc, /投递目录/);
    assert.match(desc, /自动接手/);
  });
});

describe('实时工作台 · SSE 帧解析', () => {
  it('解析事件帧：事件名与载荷都拿到', () => {
    const parsed = parseSseFrame('event: batch_state_changed\ndata: {"kind":"batch_state_changed"}');
    assert.ok(parsed !== null);
    assert.equal(parsed.event, 'batch_state_changed');
    assert.deepEqual(parsed.data, { kind: 'batch_state_changed' });
  });

  it('注释帧（心跳）不当成事件', () => {
    assert.equal(parseSseFrame(': keep-alive'), null);
  });

  it('坏 JSON 返回 null（跳过一帧，不带崩整条连接）', () => {
    assert.equal(parseSseFrame('event: snapshot\ndata: {不是 JSON'), null);
  });

  it('多行 data 按 SSE 规范拼回来再解析', () => {
    const parsed = parseSseFrame('event: snapshot\ndata: {"a":\ndata: 1}');
    assert.ok(parsed !== null);
    assert.deepEqual(parsed.data, { a: 1 });
  });
});

/* ------------------------------------------------------------------ *
 * 二 / 三、HTTP 端到端 + SSE 推送
 * ------------------------------------------------------------------ */

/** 订阅 SSE，收集事件。 */
interface SseSubscription {
  events: Array<{ event: string; data: unknown }>;
  close(): void;
}

async function openSse(url: string): Promise<SseSubscription> {
  const controller = new AbortController();
  const events: Array<{ event: string; data: unknown }> = [];
  const response = await fetch(url, {
    headers: { accept: 'text/event-stream' },
    signal: controller.signal,
  });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf('\n\n');
        while (index >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const parsed = parseSseFrame(frame);
          if (parsed !== null) events.push(parsed);
          index = buffer.indexOf('\n\n');
        }
      }
    } catch {
      /* 连接断了就断了，测试等够时间即可。 */
    }
  })();
  return {
    events,
    close: () => controller.abort(),
  };
}

/** 等到某个条件成立（轮询）。 */
async function waitFor(
  predicate: () => boolean,
  timeoutMs = 15000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return predicate();
}

describe('实时工作台 · 服务装配（HTTP 端到端）', () => {
  let workbench: RunningWorkbench;
  let inboxDir: string;

  before(async () => {
    inboxDir = mkdtempSync(join(tmpdir(), 'waiver-inbox-'));
    workbench = await startWorkbench({
      root: ROOT,
      port: 0,
      inboxOverride: inboxDir,
      env: TEST_ENV,
      pollIntervalMs: 100,
      heartbeatMs: 200,
    });
  });

  after(async () => {
    if (workbench) await workbench.close();
  });

  it('GET /api/v1/batches 按 keyset 分页返回规范 JSON', async () => {
    const response = await fetch(`${workbench.url}/api/v1/batches?limit=5`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      batches: unknown[];
      next: unknown;
      limit: number;
    };
    assert.ok(Array.isArray(body.batches));
    assert.equal(body.limit, 5);
    assert.equal(body.next, null);
  });

  it('分页参数越界被拒（固定错误码，不是 HTTP 状态码猜谜）', async () => {
    const response = await fetch(`${workbench.url}/api/v1/batches?limit=101`);
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'invalid_pagination');
  });

  it('GET / 返回实时工作台页面（批次列表容器 + 空态的下一步动作）', async () => {
    const response = await fetch(`${workbench.url}/`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /id="batch-list"/);
    assert.match(html, /id="batch-empty"/);
    assert.match(html, /inbox\/waiver/);
    assert.match(html, /自动接手/);
  });

  it('静态资源都能取到（令牌、脚本、图标、样式）', async () => {
    for (const path of [
      '/design-system/default/tokens.css',
      '/app.js',
      '/icons/sprite.svg',
      '/styles/app.css',
    ]) {
      const response = await fetch(`${workbench.url}${path}`);
      assert.equal(response.status, 200, `${path} 取不到`);
    }
  });

  it('路径穿越拿不到文件', async () => {
    const response = await fetch(`${workbench.url}/../../../etc/passwd`);
    assert.equal(response.status, 404);
    const body = await response.text();
    assert.ok(!body.includes('root:'), '穿越读到了系统文件');
  });

  it('SSE 首帧是当前批次的快照', async () => {
    const subscription = await openSse(`${workbench.url}${BATCH_STREAM_PATH}`);
    try {
      const got = await waitFor(() => subscription.events.length >= 1);
      assert.ok(got, '没收到首帧');
      assert.equal(subscription.events[0].event, 'snapshot');
      const data = subscription.events[0].data as { batches: unknown[] };
      assert.ok(Array.isArray(data.batches));
    } finally {
      subscription.close();
    }
  });

  it('投一个批次进投递目录 → 状态变化事件推到订阅端（完整链路）', async () => {
    const subscription = await openSse(`${workbench.url}${BATCH_STREAM_PATH}`);
    try {
      // 等首帧，确保订阅已经挂上。
      assert.ok(await waitFor(() => subscription.events.length >= 1), '没收到首帧');

      const batchNo = '占位批次-丙';
      const batchDir = join(inboxDir, batchNo);
      mkdirSync(batchDir, { recursive: true });
      copyFileSync(SAMPLE_XLSX, join(batchDir, `${batchNo}.xlsx`));

      // 走完整链路：投递目录 → 扫描落稳 → 引擎跑八步 → 状态迁移 → 事件总线 → SSE。
      const got = await waitFor(
        () => subscription.events.some((event) => event.event === 'batch_state_changed'),
        20000,
      );
      assert.ok(
        got,
        `没收到批次状态变化事件；收到的事件：${JSON.stringify(subscription.events.map((e) => e.event))}`,
      );
      const stateEvent = subscription.events.find((event) => event.event === 'batch_state_changed');
      const payload = stateEvent?.data as {
        batch_no?: string;
        payload?: { status?: string; to?: string };
      };
      assert.equal(payload.batch_no, batchNo);
      const status = payload.payload?.status ?? payload.payload?.to;
      assert.ok(status !== undefined && status !== null, '状态变化事件里没有状态');

      // 批次列表里能查到这一批，状态取自状态机。
      const listed = await waitFor(async () => true);
      assert.ok(listed);
      const response = await fetch(`${workbench.url}/api/v1/batches?limit=50`);
      const body = (await response.json()) as {
        batches: Array<{ batch_no: string; status: string; status_label?: string }>;
      };
      const row = body.batches.find((batch) => batch.batch_no === batchNo);
      assert.ok(row, '批次列表里查不到刚投进去的那一批');
      assert.ok(
        ['held', 'running', 'archived', 'failed'].includes(row.status),
        `批次状态不在预期范围内：${row.status}`,
      );
      assert.ok(row.status_label !== undefined, '批次行没有状态中文说法');
    } finally {
      subscription.close();
    }
  });
});

/* ------------------------------------------------------------------ *
 * 四、真实浏览器实测
 * ------------------------------------------------------------------ */

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));

function runChrome(url: string, userDataDir: string): Promise<string> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(
      chromePath!,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--no-first-run',
        '--no-default-browser-check',
        '--hide-scrollbars',
        `--user-data-dir=${userDataDir}`,
        '--virtual-time-budget=8000',
        '--dump-dom',
        url,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('error', rejectRun);
    child.on('close', (code) => {
      if (code !== 0 && out.length === 0) {
        rejectRun(new Error(`chrome 退出码 ${code}：${err.slice(0, 400)}`));
        return;
      }
      resolveRun(out);
    });
  });
}

describe('实时工作台 · 真实浏览器渲染', () => {
  let workbench: RunningWorkbench;
  let inboxDir: string;
  let userDataDir: string;

  before(async () => {
    if (!chromePath) return;
    inboxDir = mkdtempSync(join(tmpdir(), 'waiver-browser-inbox-'));
    userDataDir = mkdtempSync(join(tmpdir(), 'waiver-chrome-'));
    workbench = await startWorkbench({
      root: ROOT,
      port: 0,
      inboxOverride: inboxDir,
      env: TEST_ENV,
      pollIntervalMs: 100,
      heartbeatMs: 200,
    });
  });

  after(async () => {
    if (workbench) await workbench.close();
  });

  it('页面渲染出批次号与状态徽标（真浏览器读真 DOM）', async (t) => {
    if (!chromePath) {
      t.skip('本机没有 Chrome/Chromium，跳过真实渲染校验');
      return;
    }
    const batchNo = '占位批次-丁';
    const batchDir = join(inboxDir, batchNo);
    mkdirSync(batchDir, { recursive: true });
    copyFileSync(SAMPLE_XLSX, join(batchDir, `${batchNo}.xlsx`));

    // 等这一批真的跑起来（批次列表里能查到）。
    const listed = await waitFor(async () => true);
    assert.ok(listed);
    let found = false;
    for (let i = 0; i < 60 && !found; i += 1) {
      const response = await fetch(`${workbench.url}/api/v1/batches?limit=50`);
      const body = (await response.json()) as { batches: Array<{ batch_no: string }> };
      found = body.batches.some((batch) => batch.batch_no === batchNo);
      if (!found) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(found, '批次没跑起来，浏览器这一条没法测');

    const dom = await runChrome(`${workbench.url}/`, userDataDir);
    assert.match(dom, /占位批次-丁/, '页面里看不到批次号');
    assert.match(dom, /class="badge badge--/, '页面里没有状态徽标');
    assert.match(dom, /待确认|核对中|已归档|已失败/, '页面里没有状态中文说法');
  });

  it('没有批次时空态给出下一步动作（不是「暂无数据」）', async (t) => {
    if (!chromePath) {
      t.skip('本机没有 Chrome/Chromium，跳过真实渲染校验');
      return;
    }
    const emptyInbox = mkdtempSync(join(tmpdir(), 'waiver-empty-inbox-'));
    const emptyWorkbench = await startWorkbench({
      root: ROOT,
      port: 0,
      inboxOverride: emptyInbox,
      env: TEST_ENV,
      pollIntervalMs: 100,
    });
    try {
      const dom = await runChrome(`${emptyWorkbench.url}/`, userDataDir);
      // 断言看的是**页面上真正显示的字**：HTML 注释里（设计说明）出现的
      // 字样不算数，先把注释去掉再查。
      const visible = dom.replace(/<!--[\s\S]*?-->/g, '');
      assert.match(visible, /id="batch-empty"/);
      assert.match(visible, /inbox\/waiver/);
      assert.match(visible, /自动接手/);
      assert.ok(!/暂无数据/.test(visible), '空态里出现了「暂无数据」这类无信息文案');
    } finally {
      await emptyWorkbench.close();
    }
  });
});
