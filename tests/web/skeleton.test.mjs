/**
 * 主屏灰度骨架的验收测试（Task 3）。
 *
 * 验三件事：
 *   1. 七态齐备——按钮的默认/悬停/按下/焦点可见/禁用/加载，加空态与错态；
 *   2. 令牌先行——业务样式里没有裸色值、没有 px 字号，且引用的令牌都真实存在；
 *   3. 三档不塌——1440 / 1024 / 768 下页面不出现横向溢出（用本机 Chrome 实测，
 *      没装 Chrome 时这一条跳过而不是假装通过）。
 *
 * 只跑骨架相关的断言，不牵动判定内核的测试。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import { LEDGER_COLUMN_SPECS } from '../../src/export/ledger.ts';
import {
  LEDGER_OPTIONAL_COLUMNS,
  renderLedgerHead,
  renderLedgerRows,
} from '../../src/web/ledger.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');

const WEB_DIR = join(ROOT, 'src', 'web');
const INDEX_HTML = join(WEB_DIR, 'index.html');
const APP_CSS = join(WEB_DIR, 'styles', 'app.css');
const APP_JS = join(WEB_DIR, 'app.js');
const TOKENS_CSS = join(ROOT, 'design-system', 'default', 'tokens.css');
const SPRITE = join(WEB_DIR, 'icons', 'sprite.svg');

const read = (path) => readFileSync(path, 'utf8');

const html = read(INDEX_HTML);
const css = read(APP_CSS);
const js = read(APP_JS);
const tokens = read(TOKENS_CSS);
const sprite = read(SPRITE);

const HEX_RE = /#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g;
const PX_FONT_RE = /font-size\s*:\s*[^;]*?\d+px/g;
const EMOJI_RE =
  /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}]/gu;

describe('主屏骨架 · 文件与引用', () => {
  it('骨架三件套 + 令牌 + 图标 sprite 都在', () => {
    for (const path of [INDEX_HTML, APP_CSS, APP_JS, TOKENS_CSS, SPRITE]) {
      assert.ok(existsSync(path), `缺文件：${path}`);
    }
  });

  it('页面引用的是项目内的令牌文件，不是 CDN', () => {
    assert.match(html, /href="\.\.\/\.\.\/design-system\/default\/tokens\.css"/);
    assert.ok(!/https?:\/\//.test(html), '页面里出现外链，院内网离线部署会拿不到');
  });

  it('三段布局齐备：左批次列表 / 中轨迹条 / 右详情抽屉', () => {
    assert.match(html, /class="sidebar"/);
    assert.match(html, /class="workspace"/);
    assert.match(html, /class="drawer"/);
    assert.match(html, /class="card card--trace"/);
  });

  it('主屏主角是轨迹条：workspace 内第一块卡片就是它，且整页只有一个主按钮', () => {
    const workspace = html.slice(html.indexOf('class="workspace"'), html.indexOf('class="drawer"'));
    assert.match(workspace, /card--trace/);
    assert.ok(
      workspace.indexOf('card--trace') < workspace.indexOf('card--ledger'),
      '轨迹条必须排在核对表之前',
    );
    const primaryButtons = html.match(/btn--primary/g) ?? [];
    // 状态样板区允许摆一组演示按钮，但主屏区（app-header）只能有一个主按钮
    const header = html.slice(html.indexOf('<header'), html.indexOf('<div class="app-body">'));
    assert.equal((header.match(/btn--primary/g) ?? []).length, 1, '主屏只能有一个主按钮');
    assert.ok(primaryButtons.length > 1);
  });

  it('轨迹条 8 步，状态取自固定词表', () => {
    const main = html.slice(html.indexOf('class="trace"'), html.indexOf('card--ledger'));
    const steps = main.match(/data-state="([a-z]+)"/g) ?? [];
    assert.equal(steps.length, 8, '轨迹条必须是 8 步');
    for (const state of steps) {
      assert.match(state, /data-state="(done|running|skipped|failed|timeout|pending)"/);
    }
  });
});

describe('主屏骨架 · 七态齐备', () => {
  const sevenStates = [
    ['默认', /\.btn\s*\{/],
    ['悬停', /\.btn:hover/],
    ['按下', /\.btn:active/],
    ['焦点可见', /\.btn:focus-visible/],
    ['禁用', /\.btn:disabled/],
    ['加载', /\.btn\.is-loading/],
    ['空态', /\.empty-state\s*\{/],
    ['错态', /\.error-state\s*\{/],
  ];

  for (const [name, re] of sevenStates) {
    it(`样式里有「${name}」态的规则`, () => {
      assert.match(css, re);
    });
  }

  it('演示类与真伪类共用同一份声明（静态页也要能展示悬停/按下/焦点）', () => {
    assert.match(css, /\.btn:hover,\s*\n?\.btn\.is-hover/);
    assert.match(css, /\.btn:active,\s*\n?\.btn\.is-active/);
    assert.match(css, /\.btn:focus-visible,\s*\n?\.btn\.is-focus/);
  });

  it('七态在页面上都能被看到（不是只写了规则没摆样例）', () => {
    assert.match(html, /class="btn btn--primary is-hover"/);
    assert.match(html, /class="btn btn--primary is-active"/);
    assert.match(html, /class="btn btn--primary is-focus"/);
    assert.match(html, /class="btn btn--primary" type="button" disabled/);
    assert.match(html, /is-loading/);
    assert.match(html, /class="empty-state"/);
    assert.match(html, /class="error-state/);
  });

  it('禁用是业务态：提交按钮禁用时下方写明原因行', () => {
    assert.match(html, /btn--primary" type="button" disabled aria-disabled="true"/);
    assert.match(html, /class="reason-line"/);
    assert.match(html, /待确认/);
    assert.match(css, /\.reason-line\s*\{/);
  });

  it('每个可交互元素都有可见焦点环（没有 outline:none 了事）', () => {
    assert.ok(!/outline\s*:\s*none/.test(css), '禁止 outline:none');
    assert.match(css, /\.btn:focus-visible/);
    assert.match(css, /\.field:focus-visible/);
  });

  it('加载态降级：prefers-reduced-motion 下不再转、不再闪', () => {
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
    const block = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    assert.match(block, /animation:\s*none/);
    assert.match(tokens, /prefers-reduced-motion/);
  });
});

describe('主屏骨架 · 令牌先行', () => {
  it('业务样式与页面里没有裸色值', () => {
    const hits = [
      ...css.matchAll(HEX_RE),
      ...html.matchAll(HEX_RE),
      ...js.matchAll(HEX_RE),
    ];
    assert.equal(hits.length, 0, `检出裸色值 ${hits.length} 处`);
  });

  it('字号一律走令牌，不用 px 字号', () => {
    assert.equal((css.match(PX_FONT_RE) ?? []).length, 0, '样式里出现 px 字号');
    for (const m of css.matchAll(/font-size\s*:\s*([^;]+);/g)) {
      assert.match(m[1], /var\(--text-[a-z0-9-]+\)/, `字号未走令牌：${m[1].trim()}`);
    }
  });

  it('引用的每个令牌都在 tokens.css 里真实存在', () => {
    const defined = new Set([...tokens.matchAll(/^\s*(--[a-z0-9-]+)\s*:/gm)].map((m) => m[1]));
    const used = new Set([...css.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((m) => m[1]));
    assert.ok(used.size > 0, '样式里没有任何 var(--*) 引用');
    const missing = [...used].filter((name) => !defined.has(name));
    assert.deepEqual(missing, [], `引用了不存在的令牌：${missing.join(', ')}`);
  });

  it('间距 / 圆角 / 阴影 / 动效时长不写死，全部走令牌', () => {
    for (const prop of ['padding', 'margin', 'gap', 'border-radius', 'box-shadow', 'transition']) {
      for (const m of css.matchAll(new RegExp(`${prop}\\s*:\\s*([^;]+);`, 'g'))) {
        const value = m[1].trim();
        if (/^var\(/.test(value)) continue;
        if (/^0(px)?$/.test(value)) continue;
        if (/^1px\b/.test(value)) continue;
        assert.match(value, /var\(--/, `${prop} 写死了裸值：${value}`);
      }
    }
  });

  it('数值列用等宽数字并右对齐，表头粘性', () => {
    assert.match(css, /font-variant-numeric:\s*tabular-nums/);
    assert.match(css, /\.num\s*\{[^}]*text-align:\s*right/);
    assert.match(css, /\.ledger thead th\s*\{[^}]*position:\s*sticky/);
  });
});

describe('主屏骨架 · 图标', () => {
  it('图标来自本地 Lucide sprite，不引 CDN', () => {
    assert.match(sprite, /@license lucide-static/);
    assert.match(sprite, /<symbol id="icon-/);
  });

  it('页面里每个 <use> 都指向 sprite 里真实存在的 symbol', () => {
    const ids = new Set([...sprite.matchAll(/<symbol id="([^"]+)"/g)].map((m) => m[1]));
    const refs = [...html.matchAll(/<use href="icons\/sprite\.svg#([^"]+)"/g)].map((m) => m[1]);
    assert.ok(refs.length > 0, '页面没有引用任何图标');
    const missing = [...new Set(refs)].filter((id) => !ids.has(id));
    assert.deepEqual(missing, [], `引用了 sprite 里不存在的图标：${missing.join(', ')}`);
  });

  it('没有拿 emoji 当图标', () => {
    const hits = [...html.matchAll(EMOJI_RE)];
    assert.equal(hits.length, 0, `检出 ${hits.length} 处 emoji`);
  });
});

describe('主屏骨架 · 响应式', () => {
  it('三档断点齐备，且列数逐档收窄', () => {
    assert.match(css, /@media \(max-width: 1280px\)/);
    assert.match(css, /@media \(max-width: 1024px\)/);
    assert.match(css, /@media \(max-width: 768px\)/);
    assert.match(css, /\.trace\s*\{[^}]*repeat\(8,/);
    const at1024 = css.slice(css.indexOf('@media (max-width: 1024px)'));
    assert.match(at1024.slice(0, at1024.indexOf('@media (max-width: 768px)')), /repeat\(4,/);
    const at768 = css.slice(css.indexOf('@media (max-width: 768px)'));
    assert.match(at768, /repeat\(2,/);
  });

  it('窄屏不靠横向滚动撑破页面：次要列在 1024 及以下隐藏', () => {
    const at1024 = css.slice(css.indexOf('@media (max-width: 1024px)'));
    const block = at1024.slice(0, at1024.indexOf('@media (max-width: 768px)'));
    assert.match(block, /\.ledger \.col-optional\s*\{\s*display:\s*none/);
    // 次要列的标记从静态表格挪到了渲染器（实时工作台③ 起，核对表的数据驱动，
    // 列由后端给），所以这里查渲染器而不是查静态 HTML。
    assert.ok(
      LEDGER_OPTIONAL_COLUMNS.length > 0,
      '必须点名哪些列是次要列（否则窄屏没有可隐藏的列）',
    );
    const head = renderLedgerHead(
      LEDGER_COLUMN_SPECS.map((column) => ({
        key: column.key,
        header: column.header,
        kind: column.kind,
      })),
    );
    assert.match(head, /col-optional/, '渲染出的表头必须带次要列标记');
    // 每个次要列在表头与表体里都要带标记（只标表头会让表体多出一列空白）。
    const rows = renderLedgerRows(
      [
        {
          case_id: 'CASE-K0001',
          source_line_no: 3,
          verdict: 'consistent',
          cells: Object.fromEntries(
            LEDGER_COLUMN_SPECS.map((column) => [column.key, '—']),
          ),
        },
      ],
      LEDGER_COLUMN_SPECS.map((column) => ({
        key: column.key,
        header: column.header,
        kind: column.kind,
      })),
    );
    for (const key of LEDGER_OPTIONAL_COLUMNS) {
      assert.ok(head.includes(`col-optional" data-column="${key}"`), `表头缺次要列标记：${key}`);
      assert.ok(rows.includes(`col-optional" data-column="${key}"`), `表体缺次要列标记：${key}`);
    }
  });
});

// ---------------------------------------------------------------------------
// 三档不塌：用本机 Chrome 实测页面是否出现横向溢出。
// 没装 Chrome 的机器跳过这一条（而不是假装通过）。
// ---------------------------------------------------------------------------

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

function startStaticServer() {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/__probe') {
      const width = Number(url.searchParams.get('w') ?? '1440');
      const body = `<!doctype html><html lang="zh-CN"><body style="margin:0">
<iframe id="frame" src="/src/web/index.html" style="width:${width}px;height:1000px;border:0"></iframe>
<pre id="probe"></pre>
<script>
const frame = document.getElementById('frame');
frame.addEventListener('load', () => {
  const doc = frame.contentDocument;
  const root = doc.documentElement;
  const trace = doc.querySelector('.trace');
  const tableScroll = doc.querySelector('.table-scroll');
  document.getElementById('probe').textContent = JSON.stringify({
    docScrollWidth: root.scrollWidth,
    docClientWidth: root.clientWidth,
    bodyScrollWidth: doc.body.scrollWidth,
    traceScrollWidth: trace ? trace.scrollWidth : 0,
    traceClientWidth: trace ? trace.clientWidth : 0,
    tableScrollWidth: tableScroll ? tableScroll.scrollWidth : 0,
    tableClientWidth: tableScroll ? tableScroll.clientWidth : 0,
    mainSteps: doc.querySelectorAll('.card--trace .trace__step').length,
    iconUses: doc.querySelectorAll('svg.icon use').length
  });
});
</script></body></html>`;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(body);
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

function runChrome(url, userDataDir) {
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
        '--virtual-time-budget=5000',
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

describe('主屏骨架 · 三档不塌（真实浏览器实测）', () => {
  let server;
  let userDataDir;

  before(async () => {
    if (!chromePath) return;
    server = await startStaticServer();
    userDataDir = mkdtempSync(join(tmpdir(), 'waiver-chrome-'));
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
  });

  for (const width of [1440, 1024, 768]) {
    it(`${width}px 下页面无横向溢出，轨迹条按档收窄`, async (t) => {
      if (!chromePath) {
        t.skip('本机没有 Chrome/Chromium，跳过真实渲染校验');
        return;
      }
      const { port } = server.address();
      const dom = await runChrome(`http://127.0.0.1:${port}/__probe?w=${width}`, userDataDir);
      const match = dom.match(/<pre id="probe">([\s\S]*?)<\/pre>/);
      assert.ok(match, '探针没有回传测量结果');
      const metrics = JSON.parse(match[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));

      assert.equal(metrics.mainSteps, 8, '主屏轨迹条应为 8 步');
      assert.ok(metrics.iconUses > 0, '图标没有渲染出来');
      assert.ok(
        metrics.docScrollWidth <= metrics.docClientWidth + 1,
        `${width}px 下页面横向溢出：scrollWidth=${metrics.docScrollWidth} clientWidth=${metrics.docClientWidth}`,
      );
      assert.ok(
        metrics.traceScrollWidth <= metrics.traceClientWidth + 1,
        `${width}px 下轨迹条横向溢出：${metrics.traceScrollWidth} > ${metrics.traceClientWidth}`,
      );
      assert.ok(
        metrics.tableScrollWidth <= metrics.tableClientWidth + 1,
        `${width}px 下核对表横向溢出：${metrics.tableScrollWidth} > ${metrics.tableClientWidth}（列宽没排进容器）`,
      );
    });
  }
});
