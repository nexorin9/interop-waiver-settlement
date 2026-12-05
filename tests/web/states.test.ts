/**
 * 三态文案 / toast / 破坏性操作二次确认 / 四档响应式（实时工作台⑥）。
 *
 * 验四件事：
 *   1. **三态各有独立选择器**——加载 / 空 / 错不是同一个盒子换文字；
 *   2. **三类错态文案各自不同**——凭据失效、目录版本被平台清理、院内侧
 *      未取到，处置动作完全不同，写成同一句等于把排查成本退给使用者；
 *   3. **toast 的失败不自动消失**——失败一闪而过，人还没看清就被顶走；
 *   4. **四档视口不塌**——1440 / 1024 / 768 / 390 用本机 Chrome 实测，
 *      没装 Chrome 时这一条跳过而不是假装通过。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import {
  DESTRUCTIVE_ACTIONS,
  describeDestructiveAction,
  renderConfirmDialog,
} from '../../src/web/dialog.js';
import {
  EMPTY_STATE_SELECTOR,
  ERROR_KINDS,
  ERROR_STATE_SELECTOR,
  LOADING_STATE_SELECTOR,
  classifyError,
  describeErrorState,
  renderEmptyState,
  renderErrorState,
  renderLoadingState,
} from '../../src/web/states.js';
import {
  TOAST_AUTO_DISMISS_MS,
  TOAST_TONES,
  createToastHost,
  renderToast,
  toastAutoDismissMs,
} from '../../src/web/toast.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');

const WEB_DIR = join(ROOT, 'src', 'web');
const INDEX_HTML = join(WEB_DIR, 'index.html');
const APP_CSS = join(WEB_DIR, 'styles', 'app.css');
const APP_JS = join(WEB_DIR, 'app.js');
const TOKENS_CSS = join(ROOT, 'design-system', 'default', 'tokens.css');

const read = (path: string) => readFileSync(path, 'utf8');

const html = read(INDEX_HTML);
const css = read(APP_CSS);
const js = read(APP_JS);
const tokens = read(TOKENS_CSS);

/* ------------------------------------------------------------------ *
 * ① 三态各有独立选择器
 * ------------------------------------------------------------------ */

describe('三态 · 各自有独立选择器', () => {
  it('三个选择器互不相同，且各自带 data-state 标记', () => {
    const selectors = [LOADING_STATE_SELECTOR, EMPTY_STATE_SELECTOR, ERROR_STATE_SELECTOR];
    assert.equal(new Set(selectors).size, 3, '三态必须各有各的选择器');
    assert.deepEqual(
      selectors.map((selector) => /data-state="([a-z]+)"/.exec(selector)?.[1]),
      ['loading', 'empty', 'error'],
    );
  });

  it('页面上三态各有一处，且用的是同一份 data-state 标记', () => {
    assert.match(html, /id="batch-loading"[^>]*data-state="loading"/);
    assert.match(html, /id="batch-empty"[^>]*data-state="empty"/);
    assert.match(html, /id="batch-error"[^>]*data-state="error"/);
    assert.match(html, /id="ledger-loading"[^>]*data-state="loading"/);
    assert.match(html, /id="ledger-empty"[^>]*data-state="empty"/);
    assert.match(html, /id="ledger-error"[^>]*data-state="error"/);
  });

  it('三个渲染函数产出的片段各带自己的 data-state 与自己的类', () => {
    const loading = renderLoadingState();
    const empty = renderEmptyState({ title: '还没有条目', desc: '换个筛选再看' });
    const error = renderErrorState({ kind: 'source_unreachable' });
    assert.match(loading, /data-state="loading"/);
    assert.match(empty, /data-state="empty"/);
    assert.match(error, /data-state="error"/);
    // 结构也不同：空态与错态各有自己的类，不是同一个盒子换文字。
    assert.match(loading, /class="skeleton-group state-block"/);
    assert.match(empty, /class="empty-state state-block"/);
    assert.match(error, /class="error-state state-block"/);
  });

  it('加载态 / 空态 / 错态各有自己的样式规则（不是共用一条）', () => {
    assert.match(css, /\.skeleton-group\s*\{/);
    assert.match(css, /\.empty-state\s*\{/);
    assert.match(css, /\.error-state\s*\{/);
    assert.match(css, /\.state-block\s*\{/);
  });

  it('空态与错态都必须给出下一步动作', () => {
    const empty = renderEmptyState({ title: '还没有条目', desc: '换个筛选再看', action: '把结论筛选改成「全部结论」' });
    assert.match(empty, /empty-state__action/);
    assert.match(empty, /全部结论/);
    const error = renderErrorState({ kind: 'source_unreachable' });
    assert.match(error, /error-state__action/);
  });
});

/* ------------------------------------------------------------------ *
 * ② 三类错态文案各自不同
 * ------------------------------------------------------------------ */

describe('错态 · 三类错的处置动作不同', () => {
  const THREE = ['credentials_expired', 'catalog_version_missing', 'source_unreachable'] as const;

  it('词表里三类都在，且各带标题 / 说明 / 下一步', () => {
    for (const kind of THREE) {
      assert.ok(ERROR_KINDS.includes(kind), `词表缺 ${kind}`);
      const text = describeErrorState(kind);
      assert.ok(text.title.length > 0, `${kind} 缺标题`);
      assert.ok(text.desc.length > 0, `${kind} 缺说明`);
      assert.ok(text.action.length > 0, `${kind} 缺下一步动作`);
    }
  });

  it('三类错的三段文案两两不同（不许都写成「读不到数据」）', () => {
    const texts = THREE.map((kind) => describeErrorState(kind));
    for (let i = 0; i < texts.length; i += 1) {
      for (let j = i + 1; j < texts.length; j += 1) {
        assert.notEqual(texts[i].title, texts[j].title, '两类错的标题撞了');
        assert.notEqual(texts[i].desc, texts[j].desc, '两类错的说明撞了');
        assert.notEqual(texts[i].action, texts[j].action, '两类错的下一步动作撞了');
      }
    }
  });

  it('三类的下一步动作各指向不同的人 / 事', () => {
    const credential = describeErrorState('credentials_expired');
    const catalog = describeErrorState('catalog_version_missing');
    const source = describeErrorState('source_unreachable');
    // 找信息科换令牌
    assert.match(credential.action, /信息科/);
    assert.match(credential.action, /令牌/);
    // 向区域平台索取目录版本
    assert.match(catalog.action, /区域平台/);
    assert.match(catalog.action, /目录版本/);
    // 等院内视图恢复
    assert.match(source.action, /院内/);
    assert.match(source.action, /重跑/);
  });

  it('分类按后端固定错误码走（前端不替后端编原因）', () => {
    assert.equal(classifyError({ code: 'platform_credentials_expired' }), 'credentials_expired');
    assert.equal(classifyError({ code: 'credentials_expired' }), 'credentials_expired');
    assert.equal(classifyError({ code: 'catalog_not_found' }), 'catalog_version_missing');
    assert.equal(classifyError({ code: 'regional_catalog_version_not_found' }), 'catalog_version_missing');
    assert.equal(classifyError({ code: 'source_unreachable' }), 'source_unreachable');
    assert.equal(classifyError({ code: 'his_source_unreachable' }), 'source_unreachable');
    // 认不出的码落到兜底类，不硬塞进三类里的任何一类。
    assert.equal(classifyError({ code: 'some_other_code' }), 'unknown');
    assert.equal(classifyError({}), 'unknown');
  });

  it('码比状态码准：同样的 404，「目录版本不存在」与「这一批不存在」分开', () => {
    assert.equal(classifyError({ status: 404, code: 'catalog_not_found' }), 'catalog_version_missing');
    assert.equal(classifyError({ status: 404, code: 'batch_not_found' }), 'unknown');
  });

  it('没有码时按状态码兜底：401/403 → 凭据失效；502/503/504 → 取数来源不可达', () => {
    assert.equal(classifyError({ status: 401 }), 'credentials_expired');
    assert.equal(classifyError({ status: 403 }), 'credentials_expired');
    assert.equal(classifyError({ status: 503 }), 'source_unreachable');
    assert.equal(classifyError({ status: 502 }), 'source_unreachable');
  });

  it('兜底类把后端原话带出来（不替后端编原因，也不把原因吃掉）', () => {
    const text = describeErrorState('unknown', { status: 500, message: '结算清单读接口 500' });
    assert.match(text.desc, /HTTP 500/);
    assert.match(text.desc, /结算清单读接口 500/);
  });

  it('渲染出的错态带 data-error-kind，三类错在 DOM 上可区分', () => {
    for (const kind of THREE) {
      const markup = renderErrorState({ kind });
      assert.match(markup, new RegExp(`data-error-kind="${kind}"`));
    }
  });

  it('渲染路径不把后端原话与 HTTP 状态码吃掉（上层算好的文案直接沿用）', () => {
    // 上层已经算好的文案带着后端原话与 HTTP 状态码；渲染时若拿 kind
    // 重算一遍，这两样就被扔了——模块的约定是「不替后端编原因，也不把
    // 原因吃掉」，所以渲染路径必须原样带出。
    const computed = describeErrorState('unknown', {
      status: 404,
      code: 'batch_not_found',
      message: '这一批还没跑完或批次文件已不在盘上',
    });
    const markup = renderErrorState(computed);
    assert.match(markup, /HTTP 404/);
    assert.match(markup, /这一批还没跑完或批次文件已不在盘上/);
    assert.match(markup, /batch_not_found/);
  });

  it('只给 kind 的裸分类仍然渲染得出来（三类错的文案不丢）', () => {
    const markup = renderErrorState({ kind: 'credentials_expired' });
    assert.match(markup, /对接令牌失效/);
    assert.match(markup, /REGIONAL_PLATFORM_TOKEN/);
  });

  it('三类错的语气色不同（危险 / 警告），但文字自带全部信息', () => {
    assert.equal(describeErrorState('credentials_expired').tone, 'danger');
    assert.equal(describeErrorState('catalog_version_missing').tone, 'warning');
    assert.equal(describeErrorState('source_unreachable').tone, 'warning');
    assert.match(css, /\.error-state\[data-tone='warning'\]/);
    assert.match(css, /\.error-state\[data-tone='danger'\]/);
  });
});

/* ------------------------------------------------------------------ *
 * ③ toast：失败不自动消失
 * ------------------------------------------------------------------ */

describe('toast · 失败不自动消失', () => {
  it('语气词表固定三条', () => {
    assert.deepEqual([...TOAST_TONES], ['success', 'error', 'info']);
  });

  it('成功与提示会自动消失，失败不会（null = 不自动消失）', () => {
    assert.equal(toastAutoDismissMs('success'), TOAST_AUTO_DISMISS_MS.success);
    assert.ok(Number.isFinite(toastAutoDismissMs('success') as number));
    assert.equal(toastAutoDismissMs('error'), null);
    assert.equal(toastAutoDismissMs('info'), TOAST_AUTO_DISMISS_MS.info);
  });

  it('失败那条在 DOM 上标出来（persistent）', () => {
    const error = renderToast({ id: 't1', tone: 'error', title: '提交没成', message: '未确认不得提交结算' });
    assert.match(error, /data-persistent="true"/);
    assert.match(error, /data-tone="error"/);
    const success = renderToast({ id: 't2', tone: 'success', title: '提交已受理' });
    assert.ok(!success.includes('data-persistent'), '成功 toast 不该标 persistent');
  });

  it('失败 toast 不排自动消失的计时器，成功 toast 排', () => {
    const scheduled: number[] = [];
    const cleared: number[] = [];
    let handle = 0;
    const items: unknown[] = [];
    // 最小假 DOM：toast 宿主只需要「能插东西、能数东西、能挂监听」。
    const fakeHost = {
      items,
      innerHTML: '',
      appendChild(node: unknown) {
        items.push(node);
        return node;
      },
      querySelector: () => null,
      querySelectorAll: () => items,
      addEventListener: () => {},
    };
    const fakeDoc = {
      getElementById: () => fakeHost,
      createElement: () => ({ className: '', innerHTML: '', remove: () => {} }),
    } as unknown as Document;
    const host = createToastHost({
      doc: fakeDoc,
      timers: {
        setTimeout: ((fn: () => void, ms: number) => {
          scheduled.push(ms);
          handle += 1;
          return handle;
        }) as unknown as typeof setTimeout,
        clearTimeout: ((h: number) => {
          cleared.push(h);
        }) as unknown as typeof clearTimeout,
      },
    });
    host.show({ tone: 'success', title: '好了' });
    host.show({ tone: 'error', title: '没成' });
    assert.equal(scheduled.length, 1, '只有成功那条排了自动消失');
    assert.equal(scheduled[0], TOAST_AUTO_DISMISS_MS.success);
    assert.equal(cleared.length, 0);
    // 失败那条留在屏幕上（不自动消失），成功那条还挂着（等计时器收）。
    assert.equal(host.count(), 2);
  });

  it('toast 走图标库，不用 emoji', () => {
    const markup = renderToast({ id: 't3', tone: 'success', title: '好了' });
    assert.match(markup, /sprite\.svg#icon-circle-check-big/);
    assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(markup), 'toast 里出现 emoji');
  });
});

/* ------------------------------------------------------------------ *
 * ④ 破坏性操作的二次确认
 * ------------------------------------------------------------------ */

describe('破坏性操作 · 二次确认', () => {
  it('两个动作都在固定词表内', () => {
    assert.deepEqual([...DESTRUCTIVE_ACTIONS], ['withdraw_confirmations', 'rerun_batch']);
  });

  it('撤回确认：框里写清作废几条、留痕不删、不发请求', () => {
    const spec = describeDestructiveAction('withdraw_confirmations', {
      batch_no: 'BATCH-A',
      confirmed_count: 12,
      unconfirmed_count: 3,
      pending_count: 15,
    });
    assert.match(spec.title, /BATCH-A/);
    assert.ok(spec.consequences.length >= 3, '后果清单至少三条');
    const joined = spec.consequences.join(' ');
    assert.match(joined, /12 条已完成的确认作废/);
    assert.match(joined, /留痕不删/);
    assert.match(joined, /不会向区域平台发出任何请求/);
  });

  it('重跑批次：确认齐了要写明「会向区域平台发出结算请求」', () => {
    const ready = describeDestructiveAction('rerun_batch', {
      batch_no: 'BATCH-B',
      can_submit: true,
      unconfirmed_count: 0,
    });
    assert.match(ready.consequences.join(' '), /会向区域平台发出结算请求/);
    const notReady = describeDestructiveAction('rerun_batch', {
      batch_no: 'BATCH-B',
      can_submit: false,
      unconfirmed_count: 4,
    });
    assert.match(notReady.consequences.join(' '), /不会走到提交步/);
    assert.match(notReady.consequences.join(' '), /4 条待确认/);
  });

  it('确认框是模态：有 role=dialog / aria-modal，且默认焦点落在「取消」', () => {
    const markup = renderConfirmDialog(describeDestructiveAction('rerun_batch', { batch_no: 'BATCH-C' }));
    assert.match(markup, /role="dialog"/);
    assert.match(markup, /aria-modal="true"/);
    assert.match(markup, /data-dialog-cancel/);
    assert.match(markup, /data-dialog-confirm/);
    assert.match(markup, /data-action="rerun_batch"/);
  });

  it('两个按钮都写清楚是哪一个动作（确认 / 取消的文案不同）', () => {
    const spec = describeDestructiveAction('withdraw_confirmations', { batch_no: 'BATCH-D' });
    const markup = renderConfirmDialog(spec);
    assert.match(markup, /撤回本批确认/);
    assert.match(markup, /不撤回/);
  });

  it('页面上两个破坏性按钮都在，且事件由 app.js 接上', () => {
    assert.match(html, /id="batch-withdraw"/);
    assert.match(html, /id="batch-rerun"/);
    assert.match(js, /batch-withdraw/);
    assert.match(js, /batch-rerun/);
    assert.match(js, /confirmDialog\.ask/);
  });

  it('撤回必须署名才发请求（没署名不发）', () => {
    assert.match(js, /撤回要署名/);
    assert.match(js, /approver/);
  });

  it('危险按钮用语义色，不用浏览器默认样式', () => {
    assert.match(css, /\.btn--danger\s*\{/);
    assert.match(css, /\.btn--danger:disabled/);
  });
});

/* ------------------------------------------------------------------ *
 * ⑤ 打磨与响应式
 * ------------------------------------------------------------------ */

describe('打磨 · 动效三处与降级', () => {
  it('行悬停 180ms、按钮按下 120ms、视图切换 320ms，三处不多', () => {
    assert.match(tokens, /--dur-1:\s*120ms/);
    assert.match(tokens, /--dur-2:\s*180ms/);
    assert.match(tokens, /--dur-4:\s*320ms/);
    // 行悬停走 180ms
    assert.match(css, /\.ledger tbody tr\s*\{[^}]*transition:\s*background var\(--dur-2\)/);
    // 按钮按下走 120ms
    assert.match(css, /\.btn\s*\{[^}]*transform var\(--dur-1\)/);
    // 视图切换走 320ms
    assert.match(css, /\.workspace\.is-switching \.card\s*\{[^}]*var\(--dur-4\)/);
  });

  it('焦点可见：没有 outline:none 了事', () => {
    assert.ok(!/outline\s*:\s*none/.test(css), '禁止 outline:none');
    assert.match(css, /\.btn:focus-visible/);
    assert.match(css, /\.toast__close:focus-visible/);
  });

  it('减少动效偏好下，三处一次性动效全关', () => {
    const block = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    assert.match(block, /\.toast,\s*\n\s*\.dialog/);
    assert.match(block, /animation:\s*none/);
  });

  it('四档断点齐备，390 档抽屉改全屏', () => {
    assert.match(css, /@media \(max-width: 1280px\)/);
    assert.match(css, /@media \(max-width: 1024px\)/);
    assert.match(css, /@media \(max-width: 768px\)/);
    assert.match(css, /@media \(max-width: 480px\)/);
    const narrow = css.slice(css.indexOf('@media (max-width: 480px)'));
    assert.match(narrow, /\.drawer\s*\{[^}]*position:\s*fixed/);
    assert.match(narrow, /\.drawer\s*\{[^}]*inset:\s*0/);
  });

  it('业务样式与页面里没有裸色值、没有 px 字号（令牌先行）', () => {
    const HEX_RE = /#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g;
    const PX_FONT_RE = /font-size\s*:\s*[^;]*?\d+px/g;
    const hits = [...css.matchAll(HEX_RE), ...html.matchAll(HEX_RE), ...js.matchAll(HEX_RE)];
    assert.equal(hits.length, 0, `检出裸色值 ${hits.length} 处`);
    assert.equal((css.match(PX_FONT_RE) ?? []).length, 0, '样式里出现 px 字号');
  });

  it('引用的每个令牌都在 tokens.css 里真实存在', () => {
    const defined = new Set([...tokens.matchAll(/^\s*(--[a-z0-9-]+)\s*:/gm)].map((m) => m[1]));
    const used = new Set([...css.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((m) => m[1]));
    const missing = [...used].filter((name) => !defined.has(name));
    assert.deepEqual(missing, [], `引用了不存在的令牌：${missing.join(', ')}`);
  });

  it('页面里每个 <use> 都指向 sprite 里真实存在的图标', () => {
    const sprite = read(join(WEB_DIR, 'icons', 'sprite.svg'));
    const ids = new Set([...sprite.matchAll(/<symbol id="([^"]+)"/g)].map((m) => m[1]));
    const refs = [...html.matchAll(/<use href="icons\/sprite\.svg#([^"]+)"/g)].map((m) => m[1]);
    const missing = [...new Set(refs)].filter((id) => !ids.has(id));
    assert.deepEqual(missing, [], `引用了不存在的图标：${missing.join(', ')}`);
  });
});

// ---------------------------------------------------------------------------
// 四档不塌：用本机 Chrome 实测页面是否出现横向溢出。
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

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

function startStaticServer() {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/__probe') {
      const width = Number(url.searchParams.get('w') ?? '1440');
      const body = `<!doctype html><html lang="zh-CN"><body style="margin:0">
<iframe id="frame" src="/src/web/index.html" style="width:${width}px;height:1200px;border:0"></iframe>
<pre id="probe"></pre>
<script>
const frame = document.getElementById('frame');
frame.addEventListener('load', () => {
  const doc = frame.contentDocument;
  const root = doc.documentElement;
  const trace = doc.querySelector('.trace');
  const tableScroll = doc.querySelector('.table-scroll');
  const drawer = doc.querySelector('.drawer');
  document.getElementById('probe').textContent = JSON.stringify({
    docScrollWidth: root.scrollWidth,
    docClientWidth: root.clientWidth,
    traceScrollWidth: trace ? trace.scrollWidth : 0,
    traceClientWidth: trace ? trace.clientWidth : 0,
    tableScrollWidth: tableScroll ? tableScroll.scrollWidth : 0,
    tableClientWidth: tableScroll ? tableScroll.clientWidth : 0,
    drawerPosition: drawer ? getComputedStyle(drawer).position : '',
    drawerWidth: drawer ? drawer.getBoundingClientRect().width : 0,
    frameWidth: frame.getBoundingClientRect().width,
    stateBlocks: doc.querySelectorAll('[data-state]').length,
    toastHost: doc.querySelectorAll('#toast-host').length,
    dialogRoot: doc.querySelectorAll('#dialog-root').length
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

function runChrome(url: string, userDataDir: string) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(
      chromePath as string,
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

describe('响应式 · 四档不塌（真实浏览器实测）', () => {
  let server: ReturnType<typeof createServer> | undefined;
  let userDataDir: string | undefined;

  before(async () => {
    if (!chromePath) return;
    server = await startStaticServer();
    userDataDir = mkdtempSync(join(tmpdir(), 'waiver-states-chrome-'));
  });

  after(async () => {
    if (server) await new Promise((r) => server?.close(r));
  });

  for (const width of [1440, 1024, 768, 390]) {
    it(`${width}px 下页面无横向溢出`, async (t) => {
      if (!chromePath) {
        t.skip('本机没有 Chrome/Chromium，跳过真实渲染校验');
        return;
      }
      const { port } = server!.address() as { port: number };
      const dom = await runChrome(`http://127.0.0.1:${port}/__probe?w=${width}`, userDataDir as string);
      const match = dom.match(/<pre id="probe">([\s\S]*?)<\/pre>/);
      assert.ok(match, '探针没有回传测量结果');
      const metrics = JSON.parse(match[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));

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
        `${width}px 下核对表横向溢出：${metrics.tableScrollWidth} > ${metrics.tableClientWidth}`,
      );
      // 三态、toast 宿主与对话框宿主都得在页面上（真跑起来了才验得了）。
      assert.ok(metrics.stateBlocks >= 6, '三态块没有都渲染出来');
      assert.equal(metrics.toastHost, 1, 'toast 宿主缺失');
      assert.equal(metrics.dialogRoot, 1, '对话框宿主缺失');
      // 390 档抽屉改全屏：宽度不窄于视口。
      if (width === 390) {
        assert.equal(metrics.drawerPosition, 'fixed', '390 档抽屉应改为固定定位（全屏）');
        assert.ok(
          metrics.drawerWidth >= metrics.frameWidth - 1,
          `390 档抽屉没收成全屏：${metrics.drawerWidth} < ${metrics.frameWidth}`,
        );
      }
    });
  }
});
