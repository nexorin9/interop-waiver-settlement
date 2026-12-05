/**
 * 步骤轨迹条的验收测试（实时工作台② · 主屏主角）。
 *
 * 验四件事：
 *
 *   1. **纯函数层**：五种状态（已完成 / 进行中 / 已跳过 / 失败 / 超时）
 *      各自有可区分的选择器；**跳过的步骤不显示为失败态**；每一步带
 *      步骤名、耗时与错误码；跳过的步骤写明跳过原因。
 *   2. **动效层**：进度推进走 240ms 令牌；`prefers-reduced-motion` 下降级
 *      为 0ms（CSS 媒体查询 + JS 层 `data-motion="static"` 两道）。
 *   3. **HTTP 端到端**：`GET /api/v1/flow/steps` 给出八步顺序与名称，
 *      与流程定义文件逐项相等；批次读模型里的轨迹带步骤状态与耗时。
 *   4. **真实浏览器**：真页面里渲染出八步轨迹，状态与后端一致。
 *
 * 第 1 条里「跳过 ≠ 失败」是本条的核心：跳过是本批不适用（例如院内侧
 * 收费行没取到），失败是本批出了问题。两者混在一起，一批本可提交的
 * 结算会被当成出错批次反复重跑。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import { startWorkbench, type RunningWorkbench } from '../../src/server/workbench.ts';
import {
  formatDuration,
  mergeTraceSteps,
  prefersReducedMotion,
  renderTraceSteps,
  TRACE_STATES,
} from '../../src/web/trace.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const SAMPLE_XLSX = join(ROOT, 'tests', 'samples', 'waiver_batch_sample.xlsx');
const APP_CSS = join(ROOT, 'src', 'web', 'styles', 'app.css');
const TOKENS_CSS = join(ROOT, 'design-system', 'default', 'tokens.css');
const INDEX_HTML = join(ROOT, 'src', 'web', 'index.html');
const FLOW_YAML = join(ROOT, 'config', 'waiver-flow.yaml');

const read = (path: string): string => readFileSync(path, 'utf8');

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

/** 流程定义里的八步（与 config/waiver-flow.yaml 同序）。 */
const FLOW_STEPS = [
  { seq: 1, step_id: 'catalog_check', name: '目录版本核对' },
  { seq: 2, step_id: 'entity_bind', name: '三方绑定' },
  { seq: 3, step_id: 'waiver_recompute', name: '减免复算' },
  { seq: 4, step_id: 'diff_classify', name: '差异分类' },
  { seq: 5, step_id: 'human_confirm', name: '挂起确认' },
  { seq: 6, step_id: 'idempotent_submit', name: '幂等提交' },
  { seq: 7, step_id: 'receipt_verify', name: '回执核对' },
  { seq: 8, step_id: 'archive', name: '归档' },
];

/** 一条轨迹（形状与读模型 `StepProjection` 一致）。 */
function traceStep(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    seq: 1,
    step_id: 'catalog_check',
    name: '目录版本核对',
    action: 'check_catalog',
    status: 'done',
    condition: null,
    condition_result: null,
    error_code: null,
    message: null,
    started_at: '2026-03-11T09:40:00.000Z',
    finished_at: '2026-03-11T09:40:01.200Z',
    duration_ms: 1200,
    ...overrides,
  };
}

/* ------------------------------------------------------------------ *
 * 一、纯函数层：五种状态各自可区分
 * ------------------------------------------------------------------ */

describe('步骤轨迹条 · 五态各自可区分（纯函数）', () => {
  it('状态词表固定（五态 + 未开始）', () => {
    assert.deepEqual(TRACE_STATES, [
      'done',
      'running',
      'skipped',
      'failed',
      'timeout',
      'pending',
    ]);
  });

  it('每种状态都有自己的选择器（属性 + 修饰类 + 状态文字 + 图标）', () => {
    const cases = [
      { state: 'done', label: '已完成', icon: 'icon-circle-check-big' },
      { state: 'running', label: '进行中', icon: 'icon-loader-circle' },
      { state: 'skipped', label: '已跳过', icon: 'icon-circle-minus' },
      { state: 'failed', label: '失败', icon: 'icon-circle-x' },
      { state: 'timeout', label: '超时', icon: 'icon-timer' },
    ];
    for (const one of cases) {
      const html = renderTraceSteps([
        { seq: 1, step_id: 'catalog_check', name: '目录版本核对', state: one.state, reason: null, error_code: null, duration_ms: 1200 },
      ]);
      assert.match(html, new RegExp(`data-state="${one.state}"`), `${one.state} 缺 data-state`);
      assert.match(html, new RegExp(`trace__step--${one.state}`), `${one.state} 缺修饰类`);
      assert.match(html, new RegExp(`trace__state--${one.state}`), `${one.state} 缺状态文字类`);
      assert.ok(html.includes(one.label), `${one.state} 缺状态文字「${one.label}」`);
      assert.ok(html.includes(one.icon), `${one.state} 缺图标 ${one.icon}`);
    }
  });

  it('五种状态的 HTML 互不相同（不会被认成同一个）', () => {
    const htmls = ['done', 'running', 'skipped', 'failed', 'timeout'].map((state) =>
      renderTraceSteps([
        { seq: 1, step_id: 'catalog_check', name: '目录版本核对', state, reason: null, error_code: null, duration_ms: 1200 },
      ]),
    );
    assert.equal(new Set(htmls).size, 5, '有状态渲染成了同一段 HTML');
  });

  it('跳过的步骤不显示为失败态（图标 / 修饰类 / 文字 / 错误码四重检查）', () => {
    const html = renderTraceSteps([
      {
        seq: 3,
        step_id: 'waiver_recompute',
        name: '减免复算',
        state: 'skipped',
        reason: '本步跳过（不是失败）：院内侧收费行未取到',
        error_code: null,
        duration_ms: 0,
      },
    ]);
    assert.match(html, /data-state="skipped"/);
    assert.match(html, /trace__step--skipped/);
    assert.ok(!html.includes('data-state="failed"'), '跳过步里出现了失败态属性');
    assert.ok(!html.includes('trace__step--failed'), '跳过步里出现了失败修饰类');
    assert.ok(!html.includes('icon-circle-x'), '跳过步用了失败的图标');
    assert.ok(!html.includes('trace__state--failed'), '跳过步用了失败的状态文字类');
    assert.ok(!html.includes('>失败<'), '跳过步出现了「失败」字样');
    // 跳过态自己的标志要在
    assert.ok(html.includes('icon-circle-minus'), '跳过步没有用跳过的图标');
    assert.ok(html.includes('已跳过'), '跳过步没有写「已跳过」');
  });

  it('跳过的步骤写明跳过原因，且不挂错误码', () => {
    const html = renderTraceSteps([
      {
        seq: 3,
        step_id: 'waiver_recompute',
        name: '减免复算',
        state: 'skipped',
        reason: '条件不成立：批次上下文里没有字段 his_charge_lines',
        error_code: null,
        duration_ms: 0,
      },
    ]);
    assert.match(html, /条件不成立/);
    assert.match(html, /trace__reason/);
    assert.ok(!html.includes('trace__code'), '跳过步挂了错误码徽标');
  });

  it('每一步都显示步骤名与耗时', () => {
    const html = renderTraceSteps([
      { seq: 2, step_id: 'entity_bind', name: '三方绑定', state: 'done', reason: null, error_code: null, duration_ms: 4800 },
    ]);
    assert.match(html, /三方绑定/);
    assert.match(html, /4\.8 秒/);
    assert.match(html, /data-step-id="entity_bind"/);
  });

  it('失败与超时的步骤显示错误码；超时的码是 step_timeout', () => {
    const failed = renderTraceSteps([
      { seq: 4, step_id: 'diff_classify', name: '差异分类', state: 'failed', reason: '取数失败', error_code: 'source_unreachable', duration_ms: 30000 },
    ]);
    assert.match(failed, /source_unreachable/);
    assert.match(failed, /trace__code/);

    const timeout = renderTraceSteps([
      { seq: 4, step_id: 'diff_classify', name: '差异分类', state: 'timeout', reason: '超过超时上限仍未结束', error_code: 'step_timeout', duration_ms: 120000 },
    ]);
    assert.match(timeout, /step_timeout/);
    assert.ok(!timeout.includes('data-state="failed"'), '超时被画成了失败');
  });

  it('耗时格式化：毫秒 / 秒 / 分秒三档', () => {
    assert.equal(formatDuration(120), '120 毫秒');
    assert.equal(formatDuration(1200), '1.2 秒');
    assert.equal(formatDuration(125000), '2 分 5 秒');
    assert.equal(formatDuration(Number.NaN), '—');
    // 不足 1 毫秒不写「0 毫秒」——那看着像没跑。
    assert.equal(formatDuration(0), '不足 1 毫秒');
  });

  it('步骤名来自外部输入，必须转义后再拼进 HTML', () => {
    const html = renderTraceSteps([
      {
        seq: 1,
        step_id: 'catalog_check',
        name: '<img src=x onerror=alert(1)>',
        state: 'done',
        reason: null,
        error_code: null,
        duration_ms: 10,
      },
    ]);
    assert.ok(!html.includes('<img'), '步骤名里的标签被原样拼进了 HTML');
    assert.match(html, /&lt;img/);
  });
});

/* ------------------------------------------------------------------ *
 * 二、合并规则：定义顺序 × 已跑轨迹
 * ------------------------------------------------------------------ */

describe('步骤轨迹条 · 合并规则', () => {
  it('八步全在：还没跑的步骤显示「未开始」', () => {
    const steps = mergeTraceSteps({
      flowSteps: FLOW_STEPS,
      trace: [traceStep({ seq: 1, step_id: 'catalog_check', status: 'done' })],
      runStatus: 'completed',
    });
    assert.equal(steps.length, 8);
    assert.equal(steps[0].state, 'done');
    for (const step of steps.slice(1)) {
      assert.equal(step.state, 'pending', `${step.step_id} 不该是 pending 之外的状态`);
    }
  });

  it('运行还在进行：第一个没有轨迹的步骤是「进行中」', () => {
    const steps = mergeTraceSteps({
      flowSteps: FLOW_STEPS,
      trace: [
        traceStep({ seq: 1, step_id: 'catalog_check', status: 'done' }),
        traceStep({ seq: 2, step_id: 'entity_bind', status: 'done' }),
      ],
      runStatus: 'running',
    });
    assert.equal(steps[2].step_id, 'waiver_recompute');
    assert.equal(steps[2].state, 'running');
    assert.equal(steps[3].state, 'pending');
  });

  it('运行已失败：后面的步骤是「未开始」，不再有「进行中」', () => {
    const steps = mergeTraceSteps({
      flowSteps: FLOW_STEPS,
      trace: [traceStep({ seq: 1, step_id: 'catalog_check', status: 'failed', error_code: 'catalog_not_found' })],
      runStatus: 'failed',
    });
    assert.equal(steps[0].state, 'failed');
    assert.equal(steps[0].error_code, 'catalog_not_found');
    assert.ok(steps.slice(1).every((step) => step.state === 'pending'));
  });

  it('跳过的步骤保留跳过原因，不带错误码', () => {
    const steps = mergeTraceSteps({
      flowSteps: FLOW_STEPS,
      trace: [
        traceStep({
          seq: 3,
          step_id: 'waiver_recompute',
          status: 'skipped',
          error_code: null,
          message: '条件不成立：院内侧收费行未取到',
        }),
      ],
      runStatus: 'completed',
    });
    const skipped = steps.find((step) => step.step_id === 'waiver_recompute');
    assert.ok(skipped !== undefined);
    assert.equal(skipped.state, 'skipped');
    assert.equal(skipped.error_code, null);
    assert.match(String(skipped.reason), /院内侧收费行未取到/);
  });

  it('状态不在固定词表内：判「状态未知」，不冒充失败', () => {
    const steps = mergeTraceSteps({
      flowSteps: FLOW_STEPS,
      trace: [traceStep({ seq: 1, step_id: 'catalog_check', status: 'weird_status' })],
      runStatus: 'completed',
    });
    assert.equal(steps[0].state, 'unknown');
    assert.match(String(steps[0].reason), /不在固定词表内/);
    const html = renderTraceSteps(steps);
    assert.ok(!html.includes('data-state="failed"'), '异常状态被画成了失败');
  });

  it('流程定义取不到时退回「只显示跑过的步骤」，不拿猜的顺序补位', () => {
    const steps = mergeTraceSteps({
      flowSteps: null,
      trace: [traceStep({ seq: 1, step_id: 'catalog_check', status: 'done' })],
      runStatus: 'completed',
    });
    assert.equal(steps.length, 1);
    assert.equal(steps[0].step_id, 'catalog_check');
  });
});

/* ------------------------------------------------------------------ *
 * 三、动效：240ms 推进 + reduced-motion 降级
 * ------------------------------------------------------------------ */

describe('步骤轨迹条 · 动效与降级', () => {
  it('进度推进走 240ms 令牌（--dur-3），不写死毫秒数', () => {
    const css = read(APP_CSS);
    const rule = css.slice(css.indexOf('.trace__step {'));
    const transition = rule.slice(rule.indexOf('transition:'), rule.indexOf('transition:') + 200);
    assert.match(transition, /var\(--dur-3\)/, '轨迹条的过渡没有走 --dur-3');
    assert.ok(!/240ms/.test(transition), '过渡时长写死了 240ms');
    const tokens = read(TOKENS_CSS);
    assert.match(tokens, /--dur-3:\s*240ms/);
  });

  it('令牌层：prefers-reduced-motion 下动效时长归零', () => {
    const tokens = read(TOKENS_CSS);
    const block = tokens.slice(tokens.indexOf('@media (prefers-reduced-motion: reduce)'));
    assert.match(block, /--dur-3:\s*0ms/);
    const css = read(APP_CSS);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  });

  it('JS 层：用户开了「减少动效」时每一步标 data-motion="static"', () => {
    const steps = mergeTraceSteps({
      flowSteps: FLOW_STEPS,
      trace: [traceStep({ seq: 1, step_id: 'catalog_check', status: 'done' })],
      runStatus: 'running',
    });
    const staticHtml = renderTraceSteps(steps, { reducedMotion: true });
    assert.match(staticHtml, /data-motion="static"/);
    assert.ok(!staticHtml.includes('data-motion="animated"'));

    const animatedHtml = renderTraceSteps(steps, { reducedMotion: false });
    assert.match(animatedHtml, /data-motion="animated"/);
    assert.ok(!animatedHtml.includes('data-motion="static"'));
  });

  it('CSS 层：static 状态下过渡与图标动画都停掉', () => {
    const css = read(APP_CSS);
    assert.match(css, /\.trace__step\[data-motion="static"\]\s*\{[^}]*transition-duration:\s*0ms/);
    assert.match(css, /\.trace__step\[data-motion="static"\] \.icon\s*\{[^}]*animation:\s*none/);
  });

  it('prefersReducedMotion 读的是媒体查询，不是猜的', () => {
    assert.equal(prefersReducedMotion({ matchMedia: () => ({ matches: true }) }), true);
    assert.equal(prefersReducedMotion({ matchMedia: () => ({ matches: false }) }), false);
    // 没有 matchMedia 的环境（老浏览器 / 测试替身）按「不动效」处理更稳妥？
    // 不——按「有动效」处理，保持与 CSS 默认一致。
    assert.equal(prefersReducedMotion({}), false);
    assert.equal(prefersReducedMotion(null), false);
  });
});

/* ------------------------------------------------------------------ *
 * 四、HTTP 端到端 + 真实浏览器
 * ------------------------------------------------------------------ */

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 20000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return predicate();
}

/**
 * 从渲染后的 DOM 里取**主屏那条**轨迹条。
 *
 * 页面底部还有一条「交互状态样板」里的迷你轨迹（同一套选择器），不切出来
 * 会把两��数在一起——八步 + 五态样板 = 十三步。
 */
function mainTraceHtml(dom: string): string {
  const start = dom.indexOf('id="trace-steps"');
  if (start < 0) return '';
  const end = dom.indexOf('</ol>', start);
  return end < 0 ? dom.slice(start) : dom.slice(start, end);
}

describe('步骤轨迹条 · 接口与真实页面（HTTP 端到端）', () => {
  let workbench: RunningWorkbench;
  let inboxDir: string;

  before(async () => {
    inboxDir = mkdtempSync(join(tmpdir(), 'waiver-trace-inbox-'));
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

  it('GET /api/v1/flow/steps 给出八步，顺序与名称与流程定义文件逐项相等', async () => {
    const response = await fetch(`${workbench.url}/api/v1/flow/steps`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      flow_name: string;
      flow_version: number | null;
      steps: Array<{ seq: number; step_id: string; name: string }>;
    };
    assert.equal(body.flow_name, '互认减免核对流程');
    assert.equal(body.steps.length, 8);
    for (const [index, step] of body.steps.entries()) {
      assert.equal(step.seq, index + 1);
      assert.equal(step.step_id, FLOW_STEPS[index].step_id);
      assert.equal(step.name, FLOW_STEPS[index].name);
    }
    // 与流程定义文件里的 id 顺序逐项相等（防定义改了、接口没跟上）。
    const yaml = read(FLOW_YAML);
    const idsInYaml = [...yaml.matchAll(/^\s+- id:\s*(\S+)$/gm)].map((m) => m[1]);
    assert.deepEqual(
      body.steps.map((step) => step.step_id),
      idsInYaml,
      '接口给的步骤顺序与 config/waiver-flow.yaml 不一致',
    );
  });

  it('读接口只认 GET，其它方法回固定码', async () => {
    const response = await fetch(`${workbench.url}/api/v1/flow/steps`, { method: 'POST' });
    assert.equal(response.status, 405);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'method_not_allowed');
  });

  it('批次读模型里的轨迹带步骤状态与耗时（轨迹条的数据源）', async () => {
    const batchNo = '占位批次-戊';
    const batchDir = join(inboxDir, batchNo);
    mkdirSync(batchDir, { recursive: true });
    copyFileSync(SAMPLE_XLSX, join(batchDir, `${batchNo}.xlsx`));

    let row: { batch_no: string; trace: Array<{ step_id: string; status: string; duration_ms: number }> } | undefined;
    const found = await waitFor(async () => {
      const response = await fetch(`${workbench.url}/api/v1/batches?limit=50`);
      const body = (await response.json()) as {
        batches: Array<{ batch_no: string; trace: Array<{ step_id: string; status: string; duration_ms: number }> }>;
      };
      row = body.batches.find((batch) => batch.batch_no === batchNo);
      return row !== undefined;
    });
    assert.ok(found, '批次没跑起来');
    assert.ok(row !== undefined);
    assert.equal(row.trace.length, 8, '轨迹条应该有八步的轨迹');
    for (const step of row.trace) {
      assert.ok(['done', 'skipped', 'failed', 'timeout'].includes(step.status), `状态不在词表内：${step.status}`);
      assert.ok(Number.isFinite(step.duration_ms), '步骤缺耗时');
    }
  });
});

/* ------------------------------------------------------------------ *
 * 五、真实浏览器：页面上真的画出八步与各自的状态
 * ------------------------------------------------------------------ */

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));

function runChrome(url: string, userDataDir: string, extraArgs: string[] = []): Promise<string> {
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
        ...extraArgs,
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

describe('步骤轨迹条 · 真实浏览器渲染', () => {
  let workbench: RunningWorkbench;
  let inboxDir: string;
  let userDataDir: string;

  before(async () => {
    if (!chromePath) return;
    inboxDir = mkdtempSync(join(tmpdir(), 'waiver-trace-browser-'));
    userDataDir = mkdtempSync(join(tmpdir(), 'waiver-trace-chrome-'));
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

  it('页面渲染出八步轨迹，状态取自真实运行', async (t) => {
    if (!chromePath) {
      t.skip('本机没有 Chrome/Chromium，跳过真实渲染校验');
      return;
    }
    const batchNo = '占位批次-己';
    const batchDir = join(inboxDir, batchNo);
    mkdirSync(batchDir, { recursive: true });
    copyFileSync(SAMPLE_XLSX, join(batchDir, `${batchNo}.xlsx`));

    const listed = await waitFor(async () => {
      const response = await fetch(`${workbench.url}/api/v1/batches?limit=50`);
      const body = (await response.json()) as { batches: Array<{ batch_no: string }> };
      return body.batches.some((batch) => batch.batch_no === batchNo);
    });
    assert.ok(listed, '批次没跑起来，浏览器这一条没法测');

    const dom = await runChrome(`${workbench.url}/`, userDataDir);
    const trace = mainTraceHtml(dom);
    assert.ok(trace.length > 0, '页面上找不到主屏轨迹条');
    const steps = trace.match(/class="trace__step[^"]*" data-state="[a-z]+"/g) ?? [];
    assert.equal(steps.length, 8, `页面里不是八步轨迹：${steps.length}`);
    // 五种状态在页面上各自可区分（属性 + 状态文字）。
    assert.match(trace, /data-state="done"/);
    assert.match(trace, /trace__state--done/);
    assert.match(trace, /trace__state--skipped/);
    // 跳过的步骤不带失败态的痕迹（整块 <li> 一起看）。
    const skippedLi = trace.match(/<li class="trace__step[^"]*" data-state="skipped"[\s\S]*?<\/li>/);
    assert.ok(skippedLi !== null, '页面里没有跳过态的步骤');
    assert.ok(!skippedLi![0].includes('data-state="failed"'), '跳过步被画成了失败');
    assert.ok(!skippedLi![0].includes('icon-circle-x'), '跳过步用了失败的图标');
    assert.ok(!skippedLi![0].includes('>失败<'), '跳过步出现了「失败」字样');
    // 步骤名来自流程定义；轨迹条上写明看的是哪一批。
    assert.match(trace, /目录版本核对/);
    assert.match(trace, /幂等提交/);
    assert.match(dom, /占位批次-己/);
  });

  it('用户开了「减少动效」时页面标 data-motion="static"', async (t) => {
    if (!chromePath) {
      t.skip('本机没有 Chrome/Chromium，跳过真实渲染校验');
      return;
    }
    const dom = await runChrome(`${workbench.url}/`, userDataDir, [
      '--force-prefers-reduced-motion',
    ]);
    assert.match(dom, /data-motion="static"/, '减少动效时页面没有降级');
    assert.ok(!dom.includes('data-motion="animated"'), '减少动效时页面仍在动');
  });

  it('页面的八步骨架状态取自固定词表（静态页也不写自由文本）', () => {
    const html = read(INDEX_HTML);
    const main = html.slice(html.indexOf('class="trace"'), html.indexOf('card--ledger'));
    const states = main.match(/data-state="([a-z]+)"/g) ?? [];
    assert.equal(states.length, 8, '轨迹条骨架必须是八步');
    for (const state of states) {
      assert.match(state, /data-state="(done|running|skipped|failed|timeout|pending)"/);
    }
  });
});
