/**
 * 《互认减免核对表》页的验收测试（实时工作台③ · 核查类产品的主界面）。
 *
 * 验六件事：
 *
 *   1. **粘性表头**：表头吸顶（滚动时列名不丢），选择器齐备。
 *   2. **数值列**：右对齐 + 等宽数字（`tabular-nums`），金额列上下对齐
 *      才看得出差值。
 *   3. **筛选 + 分页组合**：筛选与分页叠加时，每页条数与总条数都对得上；
 *      页大小三档可切（50 / 100 / 200）。
 *   4. **列序与导出一致**：屏幕上的列序 = 导出的《互认减免核对表》列序。
 *   5. **按当前筛选导出**：导出的 CSV 与屏幕同列序、只含筛出来的条目。
 *   6. **边界**：筛选值不合法、页码越界一律 400 + 固定错误码。
 *
 * 第 4、5 条是本条的核心：医保办在屏幕上挑出 12 条差异，导出给财务科，
 * 两边对不上号，这张表就白做了。所以这里不是「看起来一致」，而是
 * **逐格相等**（列序逐项相等 + 单元格文本逐格相等）。
 *
 * ## 这份测试拿什么数据跑
 *
 * 用 `tests/samples/waiver_batch_250_42.xlsx`——**脚本生成的样例**
 * （`node scripts/gen-batch.mjs --rows 250 --seed 42 --out tests/samples`，
 * 同 seed 可重跑、逐字节一致），**不是**金标准、**也不是**压力集。
 *
 * 为什么不用压力集目录（`stress/`）下的批次：按数据集隔离纪律，
 * 压力集的生成数据**不参与通过判定**，任何测试文件都不得引用
 * 它（`tests/gold/gold-schema.test.mjs` 会扫全量测试文件）。核对表页要验
 * 的是**分页与筛选机制**，需要超过一页的条目数——250 行正好够翻 5 页。
 * 样例目录是生成器允许写入的第二个目标（见 `tests/samples/README.md`）。
 *
 * 本文件只用这份样例验**翻页、筛选与导出口径**，**不据此声称任何准确率**；
 * 准确率只认 `tests/gold/` 上的人工标注金标准。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import { startWorkbench, type RunningWorkbench } from '../../src/server/workbench.ts';
import {
  contentTypeFor,
  defaultStaticMounts,
  readStaticFile,
  resolveStaticFile,
} from '../../src/server/static-files.ts';
import {
  DEFAULT_LEDGER_PAGE_SIZE,
  LEDGER_PAGE_SIZES,
  LEDGER_PAGINATION_THRESHOLD,
  LEDGER_VERDICTS,
  paginateLedgerRows,
  parseLedgerQuery,
  toWirePage,
  type LedgerPage,
} from '../../src/api/ledger.ts';
import { LEDGER_COLUMN_SPECS, type LedgerRow } from '../../src/export/ledger.ts';
import { parseCsv } from '../../src/export/csv.ts';
import {
  DEFAULT_LEDGER_PAGE_SIZE as WEB_DEFAULT_PAGE_SIZE,
  LEDGER_PAGE_SIZES as WEB_PAGE_SIZES,
  buildLedgerQuery,
  describeFilterZh,
  renderFacetOptions,
  renderLedgerHead,
  renderLedgerPagination,
  renderLedgerRows,
  renderVerdictOptions,
} from '../../src/web/ledger.js';

/**
 * 起一个「探针页」服务：把工作台的静态资源与 API 转发过来，再加一个
 * `/__probe` 页面——它用 iframe 装上真实页面，实测几档宽度下的横向溢出。
 *
 * 为什么绕这一圈：核对表 13 列、最小表宽 1180px，**必然**要在表格容器里
 * 横向滚动（这是设计），但**页面本身**不能跟着横向溢出。分清这两件事，
 * 光看 CSS 不算数，得真渲染出来量。
 */
function startProbeServer(workbenchUrl: string): Promise<{ url: string; close(): Promise<void> }> {
  const staticMounts = defaultStaticMounts(join(ROOT, 'src', 'web'), ROOT);
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    // API 转发到真工作台（iframe 里的 fetch 是同源的，得由探针服务代理过去）。
    if (url.pathname.startsWith('/api/')) {
      // SSE 是长连接，转发过去会把测试进程吊着不退——探针只量版面，
      // 不量推送，所以这条直接掐掉（页面照样能出数据，实时刷新另说）。
      if (url.pathname.endsWith('/stream')) {
        res.writeHead(204);
        res.end();
        return;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      fetch(`${workbenchUrl}${url.pathname}${url.search}`, { signal: controller.signal })
        .then(async (upstream) => {
          clearTimeout(timer);
          const body = Buffer.from(await upstream.arrayBuffer());
          res.writeHead(upstream.status, {
            'content-type': upstream.headers.get('content-type') ?? 'application/json',
          });
          res.end(body);
        })
        .catch(() => {
          clearTimeout(timer);
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end('{}');
        });
      return;
    }
    if (url.pathname === '/__probe') {
      const width = Number(url.searchParams.get('w') ?? '1440');
      const body = `<!doctype html><html lang="zh-CN"><body style="margin:0">
<iframe id="frame" src="/" style="width:${width}px;height:1200px;border:0"></iframe>
<pre id="probe"></pre>
<script>
const frame = document.getElementById('frame');
// 核对表的数据是 fetch 异步回来的：load 事件触发时表还没内容，
// 这时候量出来的是「隐藏表格」的 0 值。所以等真数据行出现再量。
function measure(doc) {
  const root = doc.documentElement;
  const tableScroll = doc.querySelector('.table-scroll');
  const thead = doc.querySelector('.ledger thead th');
  return {
    docScrollWidth: root.scrollWidth,
    docClientWidth: root.clientWidth,
    bodyScrollWidth: doc.body.scrollWidth,
    tableScrollWidth: tableScroll ? tableScroll.scrollWidth : 0,
    tableClientWidth: tableScroll ? tableScroll.clientWidth : 0,
    headPosition: thead ? getComputedStyle(thead).position : '',
    rowCount: doc.querySelectorAll('.ledger__row').length,
    numCells: doc.querySelectorAll('.ledger tbody td.num').length
  };
}
frame.addEventListener('load', () => {
  const doc = frame.contentDocument;
  let waited = 0;
  const tick = setInterval(() => {
    waited += 100;
    const result = measure(doc);
    if (result.rowCount > 0 || waited > 10000) {
      clearInterval(tick);
      document.getElementById('probe').textContent = JSON.stringify(result);
    }
  }, 100);
});
</script></body></html>`;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(body);
      return;
    }
    // 静态资源：复用工作台同一套挂载表与路径解析（探针量的是真实版面，
    // 页面拿到的文件必须与工作台发的完全一致）。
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
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
            // SSE 通道是长连接：不主动掐掉的话 close() 永远等不到收尾，
            // 测试进程会挂着不退。收尾就是把连接一并断掉。
            server.closeAllConnections();
          }),
      });
    });
  });
}

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const APP_CSS = join(ROOT, 'src', 'web', 'styles', 'app.css');
const INDEX_HTML = join(ROOT, 'src', 'web', 'index.html');
/** 脚本生成的样例批次（250 行，够翻 5 页）；生成命令见 tests/samples/README.md。 */
const SAMPLE_XLSX = join(ROOT, 'tests', 'samples', 'waiver_batch_250_42.xlsx');
/** 本批对应的互认目录快照。 */
const SAMPLE_CATALOG = 'tests/samples/catalog-snapshot.json';
/** 样例批次的批次号（由投递文件名决定）。 */
const SAMPLE_BATCH_NO = 'waiver_batch_250_42';

const read = (path: string): string => readFileSync(path, 'utf8');

/* ------------------------------------------------------------------ *
 * 真实浏览器（本机 Chrome headless）
 *
 * 粘性表头、数值列右对齐、分页条这三样，单测能证明类名对，证明不了
 * 「真渲染出来就是这样」。所以另起一个真浏览器用例，把页面 DOM 读出来
 * 逐项核对。本机没有 Chrome 时跳过该用例，**不假装通过**。
 * ------------------------------------------------------------------ */

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));

/** Chrome 的临时用户目录（测试起收）。 */
let chromeUserDataDir = '';

/** 打开一个页面，把渲染后的 DOM 读回来。 */
function runChrome(url: string, userDataDir: string, budgetMs = 8000): Promise<string> {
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
        `--virtual-time-budget=${budgetMs}`,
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
 * 一、纯函数层：列序、数值列、筛选与分页
 * ------------------------------------------------------------------ */

describe('核对表页 · 列序与导出一致（纯函数）', () => {
  it('页大小三档：50 / 100 / 200，前后端一致', () => {
    assert.deepEqual([...LEDGER_PAGE_SIZES], [50, 100, 200]);
    assert.deepEqual([...WEB_PAGE_SIZES], [50, 100, 200]);
    assert.equal(DEFAULT_LEDGER_PAGE_SIZE, 50);
    assert.equal(WEB_DEFAULT_PAGE_SIZE, DEFAULT_LEDGER_PAGE_SIZE);
    // 超过 200 行才分页（结算日一屏看 200 行已经够眼睛累的了）。
    assert.equal(LEDGER_PAGINATION_THRESHOLD, 200);
  });

  it('表头列序与导出核对表逐项相等（不多、不少、不换位）', () => {
    const head = renderLedgerHead(
      LEDGER_COLUMN_SPECS.map((column) => ({
        key: column.key,
        header: column.header,
        kind: column.kind,
      })),
    );
    const rendered = [...head.matchAll(/data-column="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(rendered, LEDGER_COLUMN_SPECS.map((column) => column.key));
    assert.equal(rendered.length, 13);
  });

  it('表头用中文列名（人读），不露内部字段名', () => {
    const head = renderLedgerHead(
      LEDGER_COLUMN_SPECS.map((column) => ({
        key: column.key,
        header: column.header,
        kind: column.kind,
      })),
    );
    for (const column of LEDGER_COLUMN_SPECS) {
      assert.ok(head.includes(column.header), `表头缺中文列名「${column.header}」`);
    }
    // 内部字段名只出现在 data-column 属性里，不作为可见文字。
    assert.ok(!head.includes('>original_amount<'));
    assert.ok(!head.includes('>source_line_no<'));
  });

  it('数值列右对齐 + 等宽数字（金额与行号两列）', () => {
    const columns = LEDGER_COLUMN_SPECS.map((column) => ({
      key: column.key,
      header: column.header,
      kind: column.kind,
    }));
    const head = renderLedgerHead(columns);
    const numeric = columns.filter((c) => c.kind === 'amount' || c.kind === 'integer');
    assert.ok(numeric.length >= 4, '数值列至少要有四个（三个金额 + 原文行号）');
    for (const column of numeric) {
      const pattern = new RegExp(
        `<th scope="col" class="num" data-column="${column.key}">`,
      );
      assert.match(head, pattern, `数值列 ${column.key} 缺 num 类`);
    }
    // 文本列不得带 num 类（否则中文列也右对齐，读着别扭）。
    for (const column of columns.filter((c) => c.kind === 'text')) {
      assert.ok(
        !head.includes(`class="num" data-column="${column.key}"`),
        `文本列 ${column.key} 不该带 num 类`,
      );
    }
  });

  it('数据行的数值单元格同样带 num + t-number（等宽右对齐）', () => {
    const columns = LEDGER_COLUMN_SPECS.map((column) => ({
      key: column.key,
      header: column.header,
      kind: column.kind,
    }));
    const cells: Record<string, string> = {};
    for (const column of columns) cells[column.key] = '1,234.50';
    const html = renderLedgerRows(
      [{ case_id: 'CASE-X0001', source_line_no: 7, verdict: 'consistent', cells }],
      columns,
    );
    assert.match(html, /<td class="num t-number" data-column="original_amount">1,234\.50<\/td>/);
    assert.match(html, /<td class="num t-number" data-column="source_line_no">/);
    // 文本列不带 num。
    assert.match(html, /<td data-column="project_code">/);
  });

  it('结论列用徽标（图标 + 文字），不靠颜色单独承载含义', () => {
    const columns = [{ key: 'verdict', header: '结论', kind: 'text' }];
    const html = renderLedgerRows(
      [{ case_id: 'CASE-X0002', source_line_no: 8, verdict: 'difference', cells: { verdict: '有差异' } }],
      columns,
    );
    assert.match(html, /badge--diff/);
    assert.match(html, /icon-triangle-alert/);
    assert.ok(html.includes('有差异'));
    // 差异行带标记类（左侧色条），色觉差异的人也能靠属性分清。
    assert.match(html, /data-verdict="difference"/);
  });

  it('缺失金额渲染成「—」，不是 0', () => {
    const columns = [{ key: 'waiver_amount', header: '减免金额', kind: 'amount' }];
    const html = renderLedgerRows(
      [
        { case_id: 'CASE-X0003', source_line_no: 9, verdict: 'undetermined', cells: { waiver_amount: '—' } },
        { case_id: 'CASE-X0004', source_line_no: 10, verdict: 'consistent', cells: { waiver_amount: '0.00' } },
      ],
      columns,
    );
    assert.ok(html.includes('>—<'));
    assert.ok(html.includes('>0.00<'));
  });
});

describe('核对表页 · 筛选与分页组合（纯函数）', () => {
  /** 造一批行（用于分页数学，不参与任何准确率声称）。 */
  function makeRows(count: number, verdictOf: (index: number) => string): LedgerRow[] {
    const rows: LedgerRow[] = [];
    for (let index = 0; index < count; index += 1) {
      rows.push({
        case_id: `CASE-P${String(index + 1).padStart(4, '0')}`,
        institution_code: index % 2 === 0 ? 'H000000000000010' : 'H000000000000020',
        project_code: 'PRJ-EX-001',
        patient_ref: `脱敏居民-${index}`,
        catalog_version: 'CAT-EX-A',
        original_amount: 10000 + index,
        waiver_amount: 5000,
        payable_amount: 5000 + index,
        basis_clause: '第二十八条（一）',
        source_line_no: index + 1,
        verdict: verdictOf(index) as LedgerRow['verdict'],
        confirmation_status: 'not_required',
        basis_excerpt: '',
      });
    }
    return rows;
  }

  it('筛选在前、分页在后：每页条数 = min(页大小, 剩余条数)', () => {
    const rows = makeRows(250, () => 'consistent');
    const page = paginateLedgerRows(rows, {}, 1, 50);
    assert.equal(page.total, 250);
    assert.equal(page.batch_total, 250);
    assert.equal(page.page_count, 5);
    assert.equal(page.rows.length, 50);

    const last = paginateLedgerRows(rows, {}, 5, 50);
    assert.equal(last.rows.length, 50);
    assert.equal(last.page, 5);

    const partial = paginateLedgerRows(rows, {}, 3, 100);
    assert.equal(partial.rows.length, 50, '250 条 / 每页 100 → 第 3 页只有 50 条');
    assert.equal(partial.page_count, 3);
  });

  it('页码越界夹到最后一页（不报错、不给空页）', () => {
    const rows = makeRows(120, () => 'consistent');
    const page = paginateLedgerRows(rows, {}, 99, 50);
    assert.equal(page.page, 3);
    assert.equal(page.rows.length, 20);
    assert.ok(page.rows.length > 0, '越界页不能是空页');
  });

  it('筛选与分页叠加：翻页只翻筛选后的结果，不漏不重', () => {
    const rows = makeRows(300, (index) => (index % 3 === 0 ? 'difference' : 'consistent'));
    const filter = { verdict: 'difference' as const };
    const first = paginateLedgerRows(rows, filter, 1, 50);
    const second = paginateLedgerRows(rows, filter, 2, 50);
    assert.equal(first.total, 100, '300 条里每三条一条差异 → 100 条');
    assert.equal(first.page_count, 2);
    assert.equal(first.rows.length, 50);
    assert.equal(second.rows.length, 50);
    const ids = new Set([...first.rows, ...second.rows].map((row) => row.case_id));
    assert.equal(ids.size, 100, '两页合起来不能重行');
    for (const row of [...first.rows, ...second.rows]) {
      assert.equal(row.verdict, 'difference', '筛出来的行必须全是被筛的那一类');
    }
  });

  it('多条件叠加（结论 + 机构编码）是「与」关系', () => {
    const rows = makeRows(100, (index) => (index % 2 === 0 ? 'difference' : 'consistent'));
    const page = paginateLedgerRows(
      rows,
      { verdict: 'difference', institution_code: 'H000000000000010' },
      1,
      50,
    );
    // 偶数索引 → difference，而偶数索引的机构恰好都是 H…010 → 共 50 条。
    assert.equal(page.total, 50);
    for (const row of page.rows) {
      assert.equal(row.verdict, 'difference');
      assert.equal(row.institution_code, 'H000000000000010');
    }
  });

  it('页大小三档都能切（50 / 100 / 200）', () => {
    const rows = makeRows(250, () => 'consistent');
    for (const size of LEDGER_PAGE_SIZES) {
      const page = paginateLedgerRows(rows, {}, 1, size);
      assert.equal(page.page_size, size);
      assert.equal(page.rows.length, size);
      assert.equal(page.page_count, Math.ceil(250 / size));
    }
  });

  it('筛选参数校验：非法取值一律拒（固定错误码 invalid_pagination）', () => {
    assert.throws(
      () => parseLedgerQuery({ verdict: 'nonsense' }),
      (err: unknown) => (err as { code?: string }).code === 'invalid_pagination',
    );
    assert.throws(
      () => parseLedgerQuery({ page: '0' }),
      (err: unknown) => (err as { code?: string }).code === 'invalid_pagination',
    );
    assert.throws(
      () => parseLedgerQuery({ page: 'abc' }),
      (err: unknown) => (err as { code?: string }).code === 'invalid_pagination',
    );
    assert.throws(
      () => parseLedgerQuery({ page_size: '37' }),
      (err: unknown) => (err as { code?: string }).code === 'invalid_pagination',
    );
    // 空值按「不过滤」处理（浏览器未选中的下拉会发空串）。
    const parsed = parseLedgerQuery({ verdict: '', page: '', page_size: '' });
    assert.equal(parsed.filter.verdict, undefined);
    assert.equal(parsed.page, 1);
    assert.equal(parsed.page_size, DEFAULT_LEDGER_PAGE_SIZE);
  });

  it('前端查询串与后端参数名逐项对应', () => {
    const query = buildLedgerQuery(
      { verdict: 'difference', catalog_version: 'CAT-EX-A', institution_code: 'H000000000000010' },
      2,
      100,
    );
    assert.ok(query.includes('verdict=difference'));
    assert.ok(query.includes('catalog_version=CAT-EX-A'));
    assert.ok(query.includes('institution_code=H000000000000010'));
    assert.ok(query.includes('page=2'));
    assert.ok(query.includes('page_size=100'));
    // 空筛选不进串。
    const empty = buildLedgerQuery({}, 1, 50);
    assert.ok(!empty.includes('verdict='));
    assert.ok(!empty.includes('catalog_version='));
  });

  it('筛选条件的中文描述写清「现在看的是哪几条」', () => {
    assert.equal(describeFilterZh({}), '全部条目');
    assert.ok(describeFilterZh({ verdict: 'difference' }).includes('有差异'));
    assert.ok(describeFilterZh({ catalog_version: 'CAT-EX-A' }).includes('CAT-EX-A'));
  });

  it('结论下拉四态齐全，且「全部结论」排第一', () => {
    const options = renderVerdictOptions('');
    assert.ok(options.indexOf('全部结论') < options.indexOf('有差异'));
    for (const verdict of LEDGER_VERDICTS) {
      assert.ok(options.includes(`value="${verdict}"`), `下拉缺 ${verdict}`);
    }
    // 目录下拉的「全部」也在第一项。
    const facets = renderFacetOptions(['CAT-EX-A'], '', '全部版本');
    assert.ok(facets.indexOf('全部版本') < facets.indexOf('CAT-EX-A'));
  });
});

describe('核对表页 · 分页条', () => {
  it('给出当前页 / 总页数 / 筛选后条数三样', () => {
    const html = renderLedgerPagination({
      page: 2,
      page_count: 5,
      total: 240,
      batch_total: 1000,
      page_size: 50,
    });
    assert.ok(html.includes('第 2 / 5 页'));
    assert.ok(html.includes('筛选后 240 条'));
    assert.ok(html.includes('本批 1000 条'));
  });

  it('首页禁用「上一页」、末页禁用「下一页」', () => {
    const first = renderLedgerPagination({ page: 1, page_count: 5, total: 240, batch_total: 240 });
    assert.match(first, /data-page="0" aria-label="上一页" disabled/);
    const last = renderLedgerPagination({ page: 5, page_count: 5, total: 240, batch_total: 240 });
    assert.match(last, /data-page="6" aria-label="下一页" disabled/);
  });

  it('当前页有 aria-current（读屏软件能报出「当前第几页」）', () => {
    const html = renderLedgerPagination({ page: 3, page_count: 9, total: 400, batch_total: 400 });
    assert.match(html, /aria-current="page"/);
  });
});

/* ------------------------------------------------------------------ *
 * 二、HTTP 端到端：真服务 + 真批次文件
 * ------------------------------------------------------------------ */

describe('核对表页 · HTTP 端到端', () => {
  let workbench: RunningWorkbench;
  let baseUrl: string;
  let workDir: string;
  let inboxDir: string;

  before(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'waiver-ledger-'));
    inboxDir = join(workDir, 'inbox', 'waiver');
    mkdirSync(inboxDir, { recursive: true });
    chromeUserDataDir = mkdtempSync(join(tmpdir(), 'waiver-ledger-chrome-'));
    // 250 行样例批次：够翻页（>200 行才分页），且结论分布不是单一态。
    copyFileSync(SAMPLE_XLSX, join(inboxDir, `${SAMPLE_BATCH_NO}.xlsx`));

    workbench = await startWorkbench({
      root: ROOT,
      port: 0,
      host: '127.0.0.1',
      inboxOverride: inboxDir,
      env: TEST_ENV,
      catalogPath: SAMPLE_CATALOG,
      // 留痕库落临时目录：项目子目录里不留运行时数据。
      dbPath: join(workDir, 'waiver.db'),
      operator: '医保办对账岗·张三',
      pollIntervalMs: 100,
    });
    baseUrl = workbench.url;

    // 让投递目录里的文件被跑一遍（批次才会登记进留痕库，核对表才有行）。
    const deadline = Date.now() + 30_000;
    for (;;) {
      const response = await fetch(`${baseUrl}/api/v1/batches?limit=10`);
      const body = (await response.json()) as { batches?: Array<{ batch_no?: string }> };
      if ((body.batches ?? []).length > 0) break;
      if (Date.now() > deadline) throw new Error('批次始终没有跑起来');
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  });

  after(async () => {
    await workbench.close();
  });

  async function getLedger(query: string): Promise<{
    status: number;
    body: Record<string, unknown>;
  }> {
    const response = await fetch(`${baseUrl}/api/v1/batches/${encodeURIComponent(BATCH_NO)}/ledger?${query}`);
    const body = (await response.json()) as Record<string, unknown>;
    return { status: response.status, body };
  }

  const BATCH_NO = SAMPLE_BATCH_NO;

  it('核对表端点给出列定义（与导出同序）+ 本批总条数', async () => {
    const { status, body } = await getLedger('page=1&page_size=50');
    assert.equal(status, 200);
    const columns = body.columns as Array<{ key: string; header: string; kind: string }>;
    assert.deepEqual(
      columns.map((column) => column.key),
      LEDGER_COLUMN_SPECS.map((column) => column.key),
    );
    assert.equal(body.batch_total, 250, '本批 250 行');
    assert.equal(body.total, 250, '不过滤时筛选条数 = 本批条数');
    assert.equal((body.rows as unknown[]).length, 50);
    assert.equal(body.page_count, 5, '250 条 / 每页 50 = 5 页');
  });

  it('单元格文本与导出口径同源（同一份格式化函数）', async () => {
    const { body } = await getLedger('page=1&page_size=50');
    const row = (body.rows as Array<{ cells: Record<string, string> }>)[0];
    const original = row.cells.original_amount;
    assert.match(original, /^-?\d{1,3}(,\d{3})*\.\d{2}$/, `金额格式不对：${original}`);
    // 金额列要么是「千分位 + 两位小数」，要么是「—」（缺失 ≠ 零）。
    const all = await getLedger('page=1&page_size=200');
    for (const one of all.body.rows as Array<{ cells: Record<string, string> }>) {
      for (const key of ['original_amount', 'waiver_amount', 'payable_amount']) {
        assert.match(
          one.cells[key],
          /^(—|^-?\d{1,3}(,\d{3})*\.\d{2})$/,
          `金额列 ${key} 的呈现不对：${one.cells[key]}`,
        );
      }
    }
  });

  it('筛选 + 分页组合：条数与总页数都对得上', async () => {
    const first = await getLedger('verdict=consistent&page=1&page_size=50');
    assert.equal(first.status, 200);
    const rows = first.body.rows as Array<{ verdict: string }>;
    assert.equal(rows.length, 50);
    for (const row of rows) assert.equal(row.verdict, 'consistent');
    const total = Number(first.body.total);
    assert.ok(total > 0 && total < 250, `筛选条数应在 0 与 250 之间，实际 ${total}`);
    assert.equal(first.body.page_count, Math.ceil(total / 50));

    // 翻到最后一页：条数 = 剩余条数，不是 0。
    const lastPage = Math.ceil(total / 50);
    const last = await getLedger(`verdict=consistent&page=${lastPage}&page_size=50`);
    assert.equal(last.body.page, lastPage);
    assert.equal((last.body.rows as unknown[]).length, total - (lastPage - 1) * 50);
  });

  it('多条件筛选（结论 + 机构编码）是「与」关系', async () => {
    // 机构编码取本批真实出现的值（不能瞎写一个：那样筛出 0 条，断言会空过）。
    const facets = await getLedger('page=1&page_size=50');
    const institutions = (facets.body.facets as { institution_codes: string[] })
      .institution_codes;
    assert.ok(institutions.length > 0, '本批应当有机构编码');
    const institution = institutions[0];

    const response = await fetch(
      `${baseUrl}/api/v1/batches/${encodeURIComponent(BATCH_NO)}/ledger?verdict=consistent&institution_code=${encodeURIComponent(
        institution,
      )}&page_size=200`,
    );
    const body = (await response.json()) as {
      total: number;
      rows: Array<{ verdict: string; cells: Record<string, string> }>;
    };
    assert.ok(body.total > 0, '这一组筛选应当有结果');
    for (const row of body.rows) {
      assert.equal(row.verdict, 'consistent');
      assert.equal(row.cells.institution_code, institution);
    }
    // 「与」关系：加上机构条件后的条数不多于只加结论条件。
    const onlyVerdict = await getLedger('verdict=consistent&page_size=50');
    assert.ok(body.total <= Number(onlyVerdict.body.total));
  });

  it('表头那行四态分布按「筛完的全体」算，翻页不变（不是按当前页）', async () => {
    const first = await getLedger('page=1&page_size=50');
    const second = await getLedger('page=2&page_size=50');
    assert.deepEqual(first.body.tally, second.body.tally, '翻页时四态分布不应变化');
    const tally = first.body.tally as Record<string, number>;
    const sum =
      Number(tally.consistent) +
      Number(tally.difference) +
      Number(tally.undetermined) +
      Number(tally.refuse);
    assert.equal(sum, Number(first.body.total), '四态之和 = 筛选后的条数');
    // 不是当前页的条数（50）。
    assert.notEqual(sum, 50);
  });

  it('非法筛选值与越界页码一律 400 + 固定错误码', async () => {
    const bad = await getLedger('verdict=nonsense');
    assert.equal(bad.status, 400);
    assert.equal((bad.body.error as { code: string }).code, 'invalid_pagination');

    const badPage = await getLedger('page=0');
    assert.equal(badPage.status, 400);
    assert.equal((badPage.body.error as { code: string }).code, 'invalid_pagination');

    const badSize = await getLedger('page_size=37');
    assert.equal(badSize.status, 400);
    assert.equal((badSize.body.error as { code: string }).code, 'invalid_pagination');
  });

  it('按当前筛选导出：列序与屏幕一致、只含筛出来的条目', async () => {
    const screen = await getLedger('verdict=consistent&page=1&page_size=50');
    const total = Number(screen.body.total);

    const response = await fetch(
      `${baseUrl}/api/v1/batches/${encodeURIComponent(BATCH_NO)}/ledger.csv?verdict=consistent`,
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/csv/);
    // 带 BOM：Excel 打开无 BOM 的 UTF-8 CSV 会按本地编码猜，中文列名全乱码。
    // （`response.text()` 会按规范吃掉 BOM，所以这里查原始字节。）
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(
      [...bytes.subarray(0, 3)],
      [0xef, 0xbb, 0xbf],
      '导出 CSV 必须带 UTF-8 BOM',
    );
    const text = bytes.toString('utf8');

    const parsed = parseCsv(text);
    assert.deepEqual(
      parsed[0],
      LEDGER_COLUMN_SPECS.map((column) => column.header),
      '导出表头必须与导出核对表列序逐项相等',
    );
    // 导出的是筛完的全体（不分页）。
    assert.equal(parsed.length - 1, total, '导出行数 = 筛选后的条数');
    const verdictIndex = LEDGER_COLUMN_SPECS.findIndex((column) => column.key === 'verdict');
    for (const row of parsed.slice(1)) {
      assert.equal(row[verdictIndex], '一致');
    }
  });

  it('导出的每一格与屏幕上的同一格逐格相等（不是「看起来一致」）', async () => {
    // 屏幕与导出必须**同一个筛选**——否则比的是两批不同的条目。
    const screen = await getLedger('verdict=consistent&page=1&page_size=50');
    const response = await fetch(
      `${baseUrl}/api/v1/batches/${encodeURIComponent(BATCH_NO)}/ledger.csv?verdict=consistent`,
    );
    const parsed = parseCsv(await response.text());
    const rows = screen.body.rows as Array<{ cells: Record<string, string> }>;
    for (const [index, row] of rows.entries()) {
      const exported = parsed[index + 1];
      for (const [columnIndex, column] of LEDGER_COLUMN_SPECS.entries()) {
        assert.equal(
          exported[columnIndex],
          row.cells[column.key],
          `第 ${index + 1} 行「${column.key}」列：屏幕与导出不一致`,
        );
      }
    }
  });

  it('批次不存在时给 404 + 固定错误码（不给空表）', async () => {
    const response = await fetch(`${baseUrl}/api/v1/batches/不存在的批次/ledger`);
    assert.equal(response.status, 404);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'batch_not_found');
  });

  it('真实浏览器：核对表真渲染出 50 行、13 列、数值列等宽右对齐、分页条可读', async (t) => {
    if (!chromePath) {
      t.skip('本机没有 Chrome/Chromium，跳过真实渲染校验');
      return;
    }
    const dom = await runChrome(`${baseUrl}/`, chromeUserDataDir);

    // 1) 表格真渲染出数据行（不是空态、不是加载态）。
    const rowMatches = dom.match(/<tr class="ledger__row[^"]*" data-case-id="/g) ?? [];
    assert.equal(rowMatches.length, 50, `页面上应渲染 50 行，实际 ${rowMatches.length}`);

    // 2) 表头 13 列，且列序与导出核对表**逐项相等**（屏幕上和导出同一张表）。
    //    只取 <thead>…</thead> 之间——后面还有表体，表体里也带 data-column。
    const theadStart = dom.indexOf('<thead id="ledger-head">');
    const theadEnd = dom.indexOf('</thead>', theadStart);
    assert.ok(theadStart >= 0 && theadEnd > theadStart, '页面里找不到核对表表头');
    const headBlock = dom.slice(theadStart, theadEnd);
    const headColumns = [...headBlock.matchAll(/data-column="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(
      headColumns,
      LEDGER_COLUMN_SPECS.map((column) => column.key),
      '页面表头列序与导出核对表不一致',
    );

    // 3) 数值列在真实 DOM 里带等宽右对齐类（金额三列 + 原文行号）。
    for (const key of ['original_amount', 'waiver_amount', 'payable_amount', 'source_line_no']) {
      assert.ok(
        dom.includes(`class="num t-number" data-column="${key}"`),
        `数值列 ${key} 在真实渲染里没有等宽右对齐类`,
      );
    }

    // 4) 分页条给出「第几页 / 共几页 / 每页几条」，且筛选项已按本批实际值填好。
    assert.match(dom, /第 1 \/ 5 页/, '分页条没有给出当前页与总页数');
    assert.match(dom, /每页 50 条/);
    assert.match(dom, /本批 250 条/);
    assert.match(dom, /<option value="difference"[^>]*>有差异<\/option>/, '结论下拉没填好');
    assert.match(dom, /id="ledger-filter-institution"[^>]*>[\s\S]*?<option value="H-/, '机构编码下拉没按本批实际值填');

    // 5) 结论用徽标（图标 + 文字），不靠颜色单独承载含义。
    assert.match(dom, /class="badge badge--match"/);
    assert.match(dom, /<use href="icons\/sprite\.svg#icon-circle-check-big"/);
  });

  it('真实浏览器：1440 / 1024 / 768 三档页面不横向溢出（表格容器内部横向滚是设计，不是塌）', async (t) => {
    if (!chromePath) {
      t.skip('本机没有 Chrome/Chromium，跳过真实渲染校验');
      return;
    }
    const probe = await startProbeServer(baseUrl);
    try {
      for (const width of [1440, 1024, 768]) {
        const dom = await runChrome(`${probe.url}/__probe?w=${width}`, chromeUserDataDir, 20000);
        const raw = dom.match(/<pre id="probe">([\s\S]*?)<\/pre>/);
        assert.ok(raw, `探针页没吐出行测结果（${width}px）`);
        const metrics = JSON.parse(raw[1]) as {
          docScrollWidth: number;
          docClientWidth: number;
          bodyScrollWidth: number;
          tableScrollWidth: number;
          tableClientWidth: number;
          headPosition: string;
          rowCount: number;
          numCells: number;
        };
        // 页面本身不横向溢出。
        assert.ok(
          metrics.docScrollWidth <= metrics.docClientWidth,
          `${width}px 下页面横向溢出：scrollWidth=${metrics.docScrollWidth} clientWidth=${metrics.docClientWidth}`,
        );
        assert.ok(
          metrics.bodyScrollWidth <= metrics.docClientWidth,
          `${width}px 下 body 横向溢出：${metrics.bodyScrollWidth} > ${metrics.docClientWidth}`,
        );
        // 表格容器内部横向滚（13 列最小表宽 1180px，窄屏必须能滚）。
        assert.ok(
          metrics.tableScrollWidth > metrics.tableClientWidth,
          `${width}px 下核对表没有横向滚动（表宽 ${metrics.tableScrollWidth} / 容器 ${metrics.tableClientWidth}）`,
        );
        // 表头真的吸顶（真渲染的 computed style，不是 CSS 文本）。
        assert.equal(metrics.headPosition, 'sticky', `${width}px 下表头没有吸顶`);
        // 真数据在表里，且数值列带 num 类。
        assert.ok(metrics.rowCount > 0, `${width}px 下核对表没有数据行`);
        assert.ok(metrics.numCells > 0, `${width}px 下数值列没有等宽右对齐类`);
      }
    } finally {
      await probe.close();
    }
  });
});

/* ------------------------------------------------------------------ *
 * 三、样式层：粘性表头、数值列、页面结构
 * ------------------------------------------------------------------ */

describe('核对表页 · 样式与页面结构', () => {
  it('表头吸顶：.ledger thead th 走 position: sticky', () => {
    const css = read(APP_CSS);
    const block = css.slice(css.indexOf('.ledger thead th {'));
    assert.match(block.slice(0, 400), /position:\s*sticky/);
    assert.match(block.slice(0, 400), /top:\s*0/);
  });

  it('数值列右对齐 + 等宽数字（.num 规则）', () => {
    const css = read(APP_CSS);
    const block = css.slice(css.indexOf('.num {'));
    assert.match(block.slice(0, 300), /text-align:\s*right/);
    assert.match(block.slice(0, 300), /tabular-nums/);
  });

  it('页面里有核对表的容器：滚动容器 + 吸顶表头 + 分页条 + 筛选下拉', () => {
    const html = read(INDEX_HTML);
    assert.ok(html.includes('id="ledger-table"'), '缺核对表');
    assert.ok(html.includes('id="ledger-head"'), '缺表头容器');
    assert.ok(html.includes('id="ledger-body"'), '缺表体容器');
    assert.ok(html.includes('class="table-scroll"'), '缺滚动容器（粘性表头要靠它吸顶）');
    assert.ok(html.includes('id="ledger-pager"'), '缺分页条');
    assert.ok(html.includes('id="ledger-filter-verdict"'), '缺结论筛选');
    assert.ok(html.includes('id="ledger-filter-catalog"'), '缺目录版本筛选');
    assert.ok(html.includes('id="ledger-filter-institution"'), '缺机构编码筛选');
    assert.ok(html.includes('id="ledger-page-size"'), '缺页大小切换');
    assert.ok(html.includes('id="ledger-export"'), '缺导出按钮');
  });

  it('业务样式不出现裸色值与裸字号（令牌先行）', () => {
    const css = read(APP_CSS);
    // 颜色一律走令牌：hex / rgb / 具名色都不该出现（0 与 1px 除外）。
    const hexMatches = css.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
    assert.deepEqual(hexMatches, [], `app.css 出现裸色值：${hexMatches.join(', ')}`);
    const rgbMatches = css.match(/rgba?\(/g) ?? [];
    assert.deepEqual(rgbMatches, [], `app.css 出现裸色值：${rgbMatches.join(', ')}`);
    // 字号一律走令牌：px 字号不该出现。
    const pxFont = css.match(/font-size:\s*\d+px/g) ?? [];
    assert.deepEqual(pxFont, [], `app.css 出现裸字号：${pxFont.join(', ')}`);
  });
});
