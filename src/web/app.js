/**
 * 实时工作台前端（实时工作台① · 批次列表；实时工作台② · 步骤轨迹条；
 * 实时工作台③ · 《互认减免核对表》页）。
 *
 * ## 这一版与上一版的差别
 *
 * 上一版（Task 3）是**灰度骨架**：静态示例数据，只证明容器可用。Task 43
 * 把批次列表接上真数据——批次列表来自 `GET /api/v1/batches`，页面靠 SSE
 * 通道 `/api/v1/batches/stream` 自己刷新。Task 44 再把**步骤轨迹条**
 * 也接上真数据。本版（Task 45）把**核对表页**接上真数据：筛选、分页、
 * 按当前筛选导出。
 *
 * 「数据到达即刷新」是交付形态的硬要求：结算日医保办盯着屏幕等结果，
 * 让人按 F5 刷新列表，等于把「实时」两个字写进文档却没做到。
 *
 * ## 轨迹条为什么要在本文件里接，而不是各写各的
 *
 * 轨迹条要两份数据：流程定义的八步顺序（`GET /api/v1/flow/steps`）与
 * 批次读模型里的步骤轨迹（`GET /api/v1/batches` 的 `trace` 字段）。两份
 * 都在同一个刷新周期里到——所以合并与重画必须和批次列表**同步**，
 * 否则会出现「批次列表说这批在跑，轨迹条还停在上一批」的错位。
 *
 * 合并与渲染的规则在 `src/web/trace.js`（纯函数，可直接断言）；本文件
 * 只负责取数、挑批次、往 DOM 里放。
 *
 * ## 核对表页为什么不自己排列
 *
 * 列顺序、单元格文本、筛选口径全由后端给（后端用的是导出侧同一份列定义
 * 与同一个单元格格式化函数），本文件只负责「把给到的数据画成表」。
 * 前端再抄一份列定义，就是「屏幕一套、导出另一套」的开始。
 *
 * ## 渲染函数为什么导出
 *
 * `renderBatchItems` 与 `emptyStateDescription` 是**纯函数**（输入批次数组，
 * 输出 HTML 片段），导出后可以被 `tests/web/batches.test.ts` 直接断言，
 * 不必为了测一行文字去起浏览器。真正依赖 DOM 的部分留在文件下半部分，
 * 由 `initWorkbench()` 驱动——它在没有 `document` 的环境（Node 测试）里
 * 直接跳过，不会报错。
 *
 * ## 状态标签不在这份文件里另编一套
 *
 * 批次状态的中文说法由后端给出（`status_label` 字段，源头是
 * `src/workflow/batch-state.ts` 的状态词表）。前端只补**表现层**的东西：
 * 状态对应哪个图标、哪个徽标底色——这两件事是画法，不是口径。
 *
 * ## 断线重连
 *
 * SSE 走 `fetch` + `ReadableStream` 自己读，而不是用 `EventSource`：
 * `EventSource` 的重连间隔是固定的（只能靠服务端的 `retry:` 帧统一调），
 * 而结算日网络抖一下应该**越抖退越久**（1s → 2s → 4s …… 封顶 30s），
 * 不该一断就立刻重连把服务打满。重连次数与当前退避时长显示在侧栏顶部，
 * 让操作的人知道「页面没坏，是在等网络」。
 */
import { escapeHtml } from './html.js';
import {
  mergeTraceSteps,
  prefersReducedMotion,
  renderTraceSteps,
} from './trace.js';
import {
  DEFAULT_LEDGER_PAGE_SIZE,
  LEDGER_PAGE_SIZES,
  buildLedgerQuery,
  describeFilterZh,
  renderFacetOptions,
  renderLedgerHead,
  renderLedgerPagination,
  renderLedgerRows,
  renderVerdictOptions,
} from './ledger.js';
import {
  buildCaseDetailPath,
  createDrawerController,
  renderCaseDetail,
  renderDrawerEmpty,
  renderDrawerError,
  renderDrawerLoading,
} from './drawer.js';
import {
  buildConfirmationPath,
  buildConfirmationPayload,
  buildRerunPath,
  buildSubmitPath,
  buildWithdrawPath,
  describeSubmitGate,
  renderReasonLine,
  renderSubmitButton,
  CONFIRM_ROLES,
} from './confirm.js';
import {
  classifyError,
  describeErrorState,
  renderErrorState,
} from './states.js';
import { createToastHost } from './toast.js';
import { createConfirmController, describeDestructiveAction } from './dialog.js';

/** 转义函数放在 `html.js`（批次列表与轨迹条共用一份）。 */
export { escapeHtml };

/** 批次列表读接口。 */
export const BATCH_LIST_ENDPOINT = '/api/v1/batches';

/** SSE 通道。 */
export const STREAM_ENDPOINT = '/api/v1/batches/stream';

/** 流程步骤清单读接口（轨迹条要知道全部八步，含还没跑到的）。 */
export const FLOW_STEPS_ENDPOINT = '/api/v1/flow/steps';

/** 一页最多取多少批（keyset 分页上限 100）。 */
export const BATCH_PAGE_LIMIT = 100;

/** 重连退避：起始 1 秒，封顶 30 秒。 */
export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 30000;

/**
 * 批次状态 → 图标（表现层：同一个状态画哪个图标）。
 *
 * 图标 id 对应 `src/web/icons/sprite.svg` 里的 symbol——禁 emoji 当图标。
 */
const ICON_BY_STATUS = {
  pending: 'circle',
  running: 'loader-circle',
  held: 'circle-minus',
  submitted: 'send',
  receipted: 'circle-check-big',
  archived: 'circle-check-big',
  failed: 'circle-x',
};

/** 批次状态 → 徽标底色（表现层）。 */
const BADGE_BY_STATUS = {
  pending: 'badge--pending',
  running: 'badge--running',
  held: 'badge--held',
  submitted: 'badge--submitted',
  receipted: 'badge--receipted',
  archived: 'badge--archived',
  failed: 'badge--failed',
};

/* ------------------------------------------------------------------ *
 * 纯函数（可被测试直接断言）
 * ------------------------------------------------------------------ */

/** 千分位（数字列要能一眼看出位数差）。 */
export function formatNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('zh-CN');
}

/** ISO 时间戳 → `YYYY-MM-DD HH:mm`（中文排版统一）。 */
export function formatTimestamp(value) {
  if (typeof value !== 'string' || value === '') return '—';
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return '—';
  const d = new Date(parsed);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}`
  );
}

/**
 * 院内台账回写状态 → 列表项里那一行提示。
 *
 * **只有需要人管的时候才出声**：回写成功（`written`）不提示——回写成功是
 * 常态，页面每批都挂一句「已回写」只会变成噪音，把真正要处理的那一条
 * 淹掉。没回写过（`not_started`）也不提示——那多半是这批还没走到回写步。
 *
 * 要出声的是两种：**待回写**（平台已受理、院内台账还没写进去，等院内
 * 恢复后按同一把幂等键重投）与**院内拒收**（报文或配置不对，要人去改）。
 * 这两种如果不摆出来，就是一次**静默失败**——钱已经减到居民头上了，
 * 院内台账却没这笔，月底对账时才炸，那时已经没人记得是哪一批。
 *
 * @param {unknown} status 后端给的回写状态（固定词表）
 * @returns {string} 提示行 HTML；不需要提示时返回空串
 */
export function renderWritebackNote(status) {
  const value = String(status ?? '');
  if (value !== 'pending_writeback' && value !== 'rejected') return '';
  const label = value === 'rejected' ? '院内拒收回写' : '待回写院内台账';
  const tone = value === 'rejected' ? 'danger' : 'warning';
  const icon = value === 'rejected' ? 'triangle-alert' : 'circle-minus';
  return [
    `<span class="batch-item__note" data-tone="${tone}">`,
    `<svg class="icon" aria-hidden="true"><use href="icons/sprite.svg#icon-${icon}" /></svg>`,
    escapeHtml(label),
    '</span>',
  ].join('');
}

/**
 * 批次列表 → 列表项 HTML。
 *
 * 每条带：批次号、状态徽标、条目数、最近活动时间，**以及需要人管时的
 * 院内台账回写提示**。
 *
 * **条目数缺失时不给 0**——「这批没归拢出分布」与「这批一条都没有」是两
 * 回事，显示成 0 会让人以为这批是干净的。
 */
export function renderBatchItems(batches) {
  if (!Array.isArray(batches) || batches.length === 0) return '';
  return batches
    .map((batch, index) => {
      const status = String(batch?.status ?? 'pending');
      const icon = ICON_BY_STATUS[status] ?? 'circle';
      const badge = BADGE_BY_STATUS[status] ?? 'badge--neutral';
      const label = escapeHtml(String(batch?.status_label ?? status));
      const count =
        typeof batch?.record_count === 'number' && Number.isFinite(batch.record_count)
          ? `<span class="t-number">${formatNumber(batch.record_count)}</span> 条`
          : '<span class="batch-item__count">条目数未归拢</span>';
      const active = index === 0 ? ' is-active' : '';
      const current = index === 0 ? ' aria-current="true"' : '';
      const writeback = renderWritebackNote(batch?.writeback_status);
      return [
        `<li class="batch-item${active}" data-batch-no="${escapeHtml(batch?.batch_no ?? '')}"${current}>`,
        '<span class="batch-item__bar"></span>',
        '<div class="batch-item__main">',
        `<span class="batch-item__no t-mono">${escapeHtml(batch?.batch_no ?? '')}</span>`,
        `<span class="batch-item__meta">`,
        `<span class="badge ${badge}"><svg class="icon" aria-hidden="true"><use href="icons/sprite.svg#icon-${icon}" /></svg>`,
        `${label}</span>`,
        count,
        '</span>',
        writeback,
        `<span class="batch-item__time">${formatTimestamp(batch?.last_activity_at)}</span>`,
        '</div>',
        '</li>',
      ].join('');
    })
    .join('');
}

/**
 * 空态说明文字。
 *
 * 空态**必须给出下一步动作**：「暂无数据」四个字等于让操作的人自己猜
 * 该干什么。这里写清楚「把文件投进哪个目录、服务会自动接手」。
 */
export function emptyStateDescription() {
  return '投递目录里还没有批次文件 · 服务会在文件落稳后自动接手并跑完八步';
}

/** 空态标题（给出下一步动作）。 */
export function emptyStateTitle() {
  return '把区域平台下发的互认减免明细 xlsx 投进 ./inbox/waiver/，服务会自动接手';
}

/**
 * 解析一帧 SSE。
 *
 * 帧格式：`event:` / `data:` / `id:` 各一行，空行结束一帧；`: ` 开头的是
 * 注释帧（心跳），直接跳过。data 可能是多行，按 SSE 规范拼回来再解析。
 *
 * 解析不了返回 null——坏帧不该把整条连接带崩，跳过这一帧继续读。
 */
export function parseSseFrame(frame) {
  let event = 'message';
  const dataLines = [];
  for (const rawLine of String(frame).split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line === '' || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (dataLines.length === 0) return null;
  try {
    return { event, data: JSON.parse(dataLines.join('\n')) };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * DOM 部分（浏览器里才跑）
 * ------------------------------------------------------------------ */

/** 睡一会儿（退避用）。 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 工作台运行时状态。 */
const runtime = {
  stopped: false,
  refreshTimer: null,
  pendingRefresh: false,
};

/**
 * 启动工作台前端。
 *
 * 没有 `document` 时直接返回（Node 测试里 import 这个文件不会报错）。
 */
export function initWorkbench() {
  if (typeof document === 'undefined') return;
  const list = document.getElementById('batch-list');
  const empty = document.getElementById('batch-empty');
  const emptyDesc = document.getElementById('batch-empty-desc');
  const loading = document.getElementById('batch-loading');
  const streamState = document.getElementById('stream-state');
  const streamText = document.getElementById('stream-state-text');
  const traceList = document.getElementById('trace-steps');
  const traceNote = document.getElementById('trace-note');
  const traceBatch = document.getElementById('trace-batch');
  if (!list) return;

  /* ---- 三态文案 / toast / 二次确认（实时工作台⑥） ---- */
  // toast 宿主：成功与提示自动收走，失败停在屏幕上等人关掉。
  const toasts = createToastHost({ doc: document });
  // 破坏性操作的二次确认框（撤回确认 / 重跑批次）。
  const confirmDialog = createConfirmController({ doc: document });

  /* ---- 核对表页的 DOM（实时工作台③） ---- */
  const ledgerHead = document.getElementById('ledger-head');
  const ledgerBody = document.getElementById('ledger-body');
  const ledgerWrap = document.getElementById('ledger-table-wrap');
  const ledgerFoot = document.getElementById('ledger-foot');
  const ledgerCount = document.getElementById('ledger-count');
  const ledgerScope = document.getElementById('ledger-scope');
  const ledgerPager = document.getElementById('ledger-pager');
  const ledgerLoading = document.getElementById('ledger-loading');
  const ledgerEmpty = document.getElementById('ledger-empty');
  const ledgerEmptyTitle = document.getElementById('ledger-empty-title');
  const ledgerEmptyDesc = document.getElementById('ledger-empty-desc');
  const ledgerVerdict = document.getElementById('ledger-filter-verdict');
  const ledgerCatalog = document.getElementById('ledger-filter-catalog');
  const ledgerInstitution = document.getElementById('ledger-filter-institution');
  const ledgerPageSize = document.getElementById('ledger-page-size');
  const ledgerExport = document.getElementById('ledger-export');

  /* ---- 条目详情抽屉的 DOM（实时工作台④） ---- */
  const drawerRoot = document.getElementById('case-drawer');
  const drawerBody = document.getElementById('drawer-body');
  const drawerClose = document.getElementById('drawer-close');
  const drawer = createDrawerController({
    root: drawerRoot,
    body: drawerBody,
    closeButton: drawerClose,
    doc: document,
  });
  // 当前打开的条目（null = 没打开）；点同一行不重复取数。
  let openCaseId = null;

  /* ---- 轨迹条的数据（实时工作台②） ---- */
  // 流程定义：八步的顺序与名称。取不到就退回「只显示跑过的步骤」，
  // 但绝不拿猜的顺序补位。
  let flowSteps = null;
  // 当前选中的批次号；null 表示「看最新一批」。
  let selectedBatchNo = null;
  // 最近一次拿到的批次列表（选批次时从这里挑）。
  let latestBatches = [];

  /* ---- 提交按钮与原因行（实时工作台⑤） ---- */
  // 提交按钮的位置：页头右上角（一屏一个主角 = 步骤轨迹条，提交按钮是
  // 次级动作，所以放页头而不是抢主位）。
  //
  // 按钮与原因行是**整块重画**的（禁用态、loading 态都要换 class 与属性），
  // 所以事件挂在**外层容器**上做事件委托——挂在按钮上会在第一次重画后
  // 失效。
  const submitArea = document.getElementById('submit-area');
  const submitHost = document.getElementById('submit-settlement');
  const reasonHost = document.getElementById('submit-reason');
  // 提交进行中：按钮进 loading 态，避免重复点击。
  let submitBusy = false;

  /* ---- 核对表的状态（实时工作台③） ---- */
  // 当前筛选（结论 / 目录版本 / 机构编码）。
  let ledgerFilter = { verdict: '', catalog_version: '', institution_code: '' };
  // 当前页码（1 起）与页大小。
  let ledgerPage = 1;
  let ledgerPageSizeValue = DEFAULT_LEDGER_PAGE_SIZE;
  // 上次取数的「签名」：批次号 + 运行状态 + 最近活动时间。
  // 三者都没变就说明这批的内容没动，不必重取 1500 行。
  let ledgerSignature = '';
  // 表格的列定义（后端给，前端不另编一套）。
  let ledgerColumns = [];
  // 可选的筛选值（目录下拉用）。
  let ledgerFacets = { catalog_versions: [], institution_codes: [] };

  /* ---- 渲染 ---- */
  function render(batches) {
    const items = renderBatchItems(batches);
    list.innerHTML = items;
    const emptyBatches = items === '';
    if (empty) empty.hidden = !emptyBatches;
    if (emptyDesc) emptyDesc.textContent = emptyStateDescription();
    if (loading) loading.hidden = true;
    hideError('batch-error');
    latestBatches = Array.isArray(batches) ? batches : [];
    renderTrace();
    // 提交按钮的禁用态与原因行跟着当前批次走（实时工作台⑤）。
    renderSubmitState();
    // 核对表跟着当前批次走。批次本身没变化时不重取（1500 行不必每帧重算）。
    void loadLedger();
  }

  /**
   * 画提交按钮与原因行（实时工作台⑤）。
   *
   * **禁用态是业务态**：未完成双人确认时按钮禁用，旁边写清还差几条、缺
   * 哪个岗位。只给一个灰按钮，医保办会以为页面坏了。
   *
   * 没有批次时按钮也禁用，原因行写「还没有批次」——不给一个可点的按钮
   * 去提交一个不存在的批次。
   */
  function renderSubmitState() {
    const batch = pickBatch();
    // 按钮与原因行每次都**重新查一遍**再整块替换：上一次替换后旧的
    // 元素已经脱离文档，再拿旧引用替换等于改了个没人看的节点。
    const button = document.getElementById('submit-settlement');
    const reason = document.getElementById('submit-reason');
    if (batch === null) {
      if (button) {
        button.outerHTML = renderSubmitButton({ disabled: true, loading: false });
      }
      if (reason) {
        reason.outerHTML = renderReasonLine('还没有批次：先投一份互认减免明细 xlsx 进来', 'idle');
      }
      return;
    }
    const gate = describeSubmitGate(batch?.confirmation);
    if (button) {
      button.outerHTML = renderSubmitButton({
        disabled: gate.disabled || submitBusy,
        loading: submitBusy,
      });
    }
    if (reason) {
      reason.outerHTML = renderReasonLine(gate.reason, gate.tone);
    }
  }

  /**
   * 改写原因行（按钮旁边的��句话）。
   *
   * 每次都重新查元素：原因行是整块替换的，旧引用会指向已经脱离文档的
   * 节点，改了没人看。
   */
  function setReasonLine(text, tone = 'blocked') {
    const reason = document.getElementById('submit-reason');
    if (reason) reason.outerHTML = renderReasonLine(text, tone);
  }

  /**
   * 挑出当前要看的批次。
   *
   * 默认看**最新一批**（批次列表按最近活动时间倒序，第一条就是最新的）；
   * 点了哪一条就看哪一条。挑不到就返回 null——没有批次时轨迹条显示
   * 「还没有批次」，不留上一批的残影。
   */
  function pickBatch() {
    if (selectedBatchNo !== null) {
      const picked = latestBatches.find((batch) => batch?.batch_no === selectedBatchNo);
      if (picked !== undefined) return picked;
      // 选中的批次已经不在列表里（被清理了）：回到最新一批，不空着。
      selectedBatchNo = null;
    }
    return latestBatches.length > 0 ? latestBatches[0] : null;
  }

  /**
   * 画步骤轨迹条。
   *
   * 没有批次时**不清空**页面里已有的八步骨架：那八步是流程定义里的真实
   * 步骤，只是还没开始跑（未开始）。清空反而让界面空一块。
   */
  function renderTrace() {
    if (!traceList) return;
    const batch = pickBatch();
    if (batch === null) {
      if (traceNote) {
        traceNote.textContent =
          '还没有批次：把区域平台下发的互认减免明细 xlsx 投进 ./inbox/waiver/，服务会自动接手';
      }
      if (traceBatch) traceBatch.textContent = '未选批次';
      return;
    }
    const steps = mergeTraceSteps({
      flowSteps,
      trace: batch.trace,
      runStatus: batch.run_status,
      // 「挂起确认」那一步要显示签了几条、还差几条（实时工作台⑤）。
      confirmation: batch.confirmation,
    });
    traceList.innerHTML = renderTraceSteps(steps, { reducedMotion: prefersReducedMotion() });
    if (traceNote) {
      const finished = steps.filter((step) => step.state !== 'pending').length;
      traceNote.textContent = `批次 ${batch.batch_no} · 共 ${steps.length} 步，已走完 ${finished} 步`;
    }
    if (traceBatch) traceBatch.textContent = String(batch.batch_no ?? '');
  }

  /**
   * 错态整块重画（实时工作台⑥）。
   *
   * 三类错的处置动作完全不同，所以错态不能是「一句读不到数据」：
   * 凭据失效找信息科换令牌；目录版本被平台清理要向平台索取版本后重投；
   * 院内侧未取到就等视图恢复。分类靠**后端的固定错误码**（`classifyError`），
   * 前端不替后端编原因。
   */
  function showError(state) {
    paintError('batch-error', state, '重新取数');
    if (loading) loading.hidden = true;
  }

  /** 错态块整块替换（保留 id，重画后仍能按 id 找到）。 */
  function paintError(containerId, state, retryLabel) {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.outerHTML = renderErrorState(state, { id: containerId, retryLabel });
  }

  /** 收起错态（读到数据了就把错态收走，别让两块内容同时在屏幕上）。 */
  function hideError(containerId) {
    const container = document.getElementById(containerId);
    if (container) container.hidden = true;
  }

  /**
   * 读接口失败 → 三类错态之一。
   *
   * 后端回的是固定错误码（`error.code`）+ 一句诊断（`error.message`），
   * 前端按码归类；认不出的码落到兜底类，并把后端原话带出来。
   */
  function errorStateFromResponse(status, body) {
    const error = body?.error ?? null;
    return describeErrorState(
      classifyError({ status, code: error?.code, message: error?.message }),
      { status, code: error?.code, message: error?.message },
    );
  }

  /* ---- 核对表（实时工作台③） ---- */

  /**
   * 取当前批次的核对表。
   *
   * 筛选与分页都交给服务端：浏览器只拿当前页。屏幕上的列序与单元格
   * 文本由后端给（与导出同一份口径），前端不二次格式化。
   */
  async function loadLedger(force = false) {
    const batch = pickBatch();
    if (batch === null) {
      // 没有批次：核对表页给空态，**不保留上一批的残影**。
      ledgerSignature = '';
      renderLedgerEmpty('还没有批次', '把区域平台下发的互认减免明细 xlsx 投进 ./inbox/waiver/，服务会自动接手');
      return;
    }
    const signature = `${batch.batch_no}|${batch.run_status}|${batch.last_activity_at}`;
    if (!force && signature === ledgerSignature) return;
    ledgerSignature = signature;

    if (ledgerLoading) ledgerLoading.hidden = false;

    const query = buildLedgerQuery(ledgerFilter, ledgerPage, ledgerPageSizeValue);
    try {
      const response = await fetch(
        `/api/v1/batches/${encodeURIComponent(batch.batch_no)}/ledger?${query}`,
        { headers: { accept: 'application/json' } },
      );
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        // 404 是「这一批还没跑完或批次文件已不在盘上」——不是三类错之一，
        // 但同样要写清下一步动作，所以走兜底类并把后端原话带上。
        // 后端给了固定错误码与诊断（batch_not_found / 这一批还没跑完…），
        // 就把**后端自己的话**带上，不在前端另编一句。
        const state =
          response.status === 404
            ? describeErrorState('unknown', {
                status: response.status,
                code: body?.error?.code ?? null,
                message:
                  body?.error?.message ??
                  '这一批还没跑完或批次文件已不在盘上 · 换一批或等它跑完再看',
              })
            : errorStateFromResponse(response.status, body);
        paintError('ledger-error', state, '重新取数');
        if (ledgerLoading) ledgerLoading.hidden = true;
        return;
      }
      const body = await response.json();
      renderLedger(body);
    } catch (err) {
      const state = describeErrorState('unknown', {
        message: `核对表读不到：${err instanceof Error ? err.message : String(err)}`,
      });
      paintError('ledger-error', state, '重新取数');
      if (ledgerLoading) ledgerLoading.hidden = true;
    }
  }

  /** 核对表空态（写明下一步动作，不写「暂无数据」）。 */
  function renderLedgerEmpty(title, desc) {
    if (ledgerLoading) ledgerLoading.hidden = true;
    hideError('ledger-error');
    if (ledgerWrap) ledgerWrap.hidden = true;
    if (ledgerFoot) ledgerFoot.hidden = true;
    if (ledgerPager) ledgerPager.innerHTML = '';
    if (ledgerEmpty) ledgerEmpty.hidden = false;
    if (ledgerEmptyTitle) ledgerEmptyTitle.textContent = title;
    if (ledgerEmptyDesc) ledgerEmptyDesc.textContent = desc;
  }

  /** 核对表 → 页面。 */
  function renderLedger(body) {
    if (ledgerLoading) ledgerLoading.hidden = true;
    hideError('ledger-error');

    const rows = Array.isArray(body?.rows) ? body.rows : [];
    const columns = Array.isArray(body?.columns) ? body.columns : [];
    ledgerColumns = columns;

    // 服务端可能把越界的页码夹回最后一页——跟着它走，别让界面停在空页上。
    ledgerPage = Number(body?.page) || 1;
    const facets = body?.facets ?? {};
    ledgerFacets = {
      catalog_versions: Array.isArray(facets.catalog_versions) ? facets.catalog_versions : [],
      institution_codes: Array.isArray(facets.institution_codes) ? facets.institution_codes : [],
    };

    // 筛选下拉的可选值跟着本批实际出现过的值走。
    if (ledgerCatalog) {
      ledgerCatalog.innerHTML = renderFacetOptions(
        ledgerFacets.catalog_versions,
        ledgerFilter.catalog_version,
        '全部版本',
      );
    }
    if (ledgerInstitution) {
      ledgerInstitution.innerHTML = renderFacetOptions(
        ledgerFacets.institution_codes,
        ledgerFilter.institution_code,
        '全部机构',
      );
    }

    if (rows.length === 0) {
      if (ledgerHead) ledgerHead.innerHTML = renderLedgerHead(columns);
      renderLedgerEmpty(
        '当前筛选下没有条目',
        '把结论筛选改成「全部结论」，或换一个目录版本再看',
      );
      if (ledgerScope) {
        ledgerScope.textContent = `当前筛选：${describeFilterZh(ledgerFilter)} · 本批 0 条`;
      }
      return;
    }

    if (ledgerEmpty) ledgerEmpty.hidden = true;
    if (ledgerWrap) ledgerWrap.hidden = false;
    if (ledgerFoot) ledgerFoot.hidden = false;
    if (ledgerHead) ledgerHead.innerHTML = renderLedgerHead(columns);
    if (ledgerBody) ledgerBody.innerHTML = renderLedgerRows(rows, columns);

    const tally = body?.tally ?? {};
    if (ledgerCount) {
      ledgerCount.innerHTML = [
        `共 <span class="t-number">${formatNumber(body?.total ?? 0)}</span> 条`,
        `一致 <span class="t-number">${formatNumber(tally.consistent ?? 0)}</span>`,
        `差异 <span class="t-number">${formatNumber(tally.difference ?? 0)}</span>`,
        `不可判定 <span class="t-number">${formatNumber(tally.undetermined ?? 0)}</span>`,
        `命中第十九条 <span class="t-number">${formatNumber(tally.refuse ?? 0)}</span>`,
      ].join(' · ');
    }
    if (ledgerScope) {
      const scope = describeFilterZh(ledgerFilter);
      const batchTotal = Number(body?.batch_total ?? 0);
      const total = Number(body?.total ?? 0);
      ledgerScope.textContent =
        total === batchTotal
          ? `当前筛选：${scope} · 本批 ${formatNumber(batchTotal)} 条`
          : `当前筛选：${scope} · 筛出 ${formatNumber(total)} 条 / 本批 ${formatNumber(batchTotal)} 条`;
    }
    if (ledgerPager) {
      ledgerPager.innerHTML = renderLedgerPagination({
        page: body?.page,
        page_count: body?.page_count,
        total: body?.total,
        batch_total: body?.batch_total,
        page_size: body?.page_size,
      });
    }
  }

  function setStreamState(state, message) {
    if (!streamState) return;
    streamState.setAttribute('data-state', state);
    if (streamText) streamText.textContent = message;
  }

  /* ---- 条目详情抽屉（实时工作台④） ---- */

  /**
   * 打开某一条的详情抽屉。
   *
   * 数据全部来自后端详情接口（与核对表**同源**：同一批、同一遍判定）：
   * 原文行号、互认目录版本、四项勾稽值、依据条款号与原文摘录、确认状态。
   * 前端不二次加工金额与口径——抽屉里写的每个数都是后端算出来的那一个。
   */
  async function openCase(caseId) {
    const batch = pickBatch();
    if (batch === null || caseId === '') return;
    openCaseId = caseId;
    markSelectedRow(caseId);
    drawer.show(renderDrawerLoading());
    try {
      const response = await fetch(buildCaseDetailPath(batch.batch_no, caseId), {
        headers: { accept: 'application/json' },
      });
      if (!response.ok) {
        drawer.show(
          renderDrawerError(
            response.status === 404
              ? '这一批里没有这一条（批次可能已重跑）· 刷新核对表再看'
              : `条目详情读接口回了 ${response.status}`,
          ),
        );
        return;
      }
      const body = await response.json();
      drawer.show(renderCaseDetail(body?.detail));
    } catch (err) {
      drawer.show(
        renderDrawerError(`条目详情读不到：${err instanceof Error ? err.message : String(err)}`),
      );
    }
  }

  /** 标记当前打开的那一行（同一时刻只有一行是选中态）。 */
  function markSelectedRow(caseId) {
    if (!ledgerBody) return;
    for (const row of ledgerBody.querySelectorAll('.ledger__row')) {
      const isTarget = row.getAttribute('data-case-id') === caseId;
      row.classList.toggle('is-selected', isTarget);
      if (isTarget) row.setAttribute('aria-current', 'true');
      else row.removeAttribute('aria-current');
    }
  }

  /* ---- 取数 ---- */
  async function refresh() {
    try {
      const response = await fetch(`${BATCH_LIST_ENDPOINT}?limit=${BATCH_PAGE_LIMIT}`, {
        headers: { accept: 'application/json' },
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        showError(errorStateFromResponse(response.status, body));
        return;
      }
      const body = await response.json();
      render(Array.isArray(body?.batches) ? body.batches : []);
    } catch (err) {
      showError(
        describeErrorState('unknown', {
          message: `批次列表读不到：${err instanceof Error ? err.message : String(err)}`,
        }),
      );
    }
  }

  /**
   * 取流程步骤清单（八步的顺序与名称）。
   *
   * 只取一次：流程定义在服务运行期间不会变（改了要重启服务）。取不到
   * 不报错——轨迹条退回「只显示跑过的步骤」，页面照常能用。
   */
  async function loadFlowSteps() {
    try {
      const response = await fetch(FLOW_STEPS_ENDPOINT, {
        headers: { accept: 'application/json' },
      });
      if (!response.ok) return;
      const body = await response.json();
      if (Array.isArray(body?.steps)) flowSteps = body.steps;
    } catch {
      /* 取不到就用轨迹里的步骤，界面上少显示「未开始」那几步而已。 */
    }
  }

  /** 合并短时间内的多次刷新（八步流程会连着推好几帧）。 */
  function scheduleRefresh() {
    if (runtime.pendingRefresh) return;
    runtime.pendingRefresh = true;
    runtime.refreshTimer = setTimeout(() => {
      runtime.pendingRefresh = false;
      void refresh();
    }, 150);
  }

  /* ---- SSE ---- */
  async function readStream(body, onFrame) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf('\n\n');
      while (index >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const parsed = parseSseFrame(frame);
        if (parsed !== null) onFrame(parsed);
        index = buffer.indexOf('\n\n');
      }
    }
  }

  async function connect() {
    let attempt = 0;
    while (!runtime.stopped) {
      try {
        setStreamState('connecting', attempt === 0 ? '正在连接实时通道…' : '正在重连实时通道…');
        const response = await fetch(STREAM_ENDPOINT, {
          headers: { accept: 'text/event-stream' },
        });
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
        attempt = 0;
        setStreamState('live', '实时通道已连接');
        await readStream(response.body, (frame) => {
          if (frame.event === 'snapshot') {
            render(Array.isArray(frame.data?.batches) ? frame.data.batches : []);
            scheduleRefresh();
            return;
          }
          // 记了一条双人确认（实时工作台⑤）：提交按钮的禁用态与原因行
          // 要立刻跟着变——让人不用按 F5 才看到自己刚点的确认生效了。
          if (frame.event === 'confirmation_changed') {
            scheduleRefresh();
            if (openCaseId !== null) void openCase(openCaseId);
            return;
          }
          scheduleRefresh();
        });
        if (runtime.stopped) return;
        setStreamState('reconnecting', '实时通道断开，正在重连');
      } catch (err) {
        if (runtime.stopped) return;
        setStreamState(
          'reconnecting',
          `实时通道断开（第 ${attempt + 1} 次重连）：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      attempt += 1;
      const delay = Math.min(RECONNECT_BASE_MS * 2 ** (attempt - 1), RECONNECT_MAX_MS);
      await sleep(delay);
    }
  }

  /* ---- 交互 ---- */
  const refreshButton = document.getElementById('batch-refresh');
  if (refreshButton) {
    refreshButton.addEventListener('click', () => {
      void refresh();
    });
  }
  const retryButton = document.getElementById('batch-retry');
  if (retryButton) {
    retryButton.addEventListener('click', () => {
      void refresh();
    });
  }

  /*
   * 错态里的「重新取数」按钮：错态是**整块重画**的，按钮上的监听器会随
   * 重画一起消失，所以这里做事件委托（按所在容器区分是批次列表还是核对表）。
   */
  document.addEventListener('click', (event) => {
    const retry = event.target.closest('[data-state-retry]');
    if (!retry) return;
    if (retry.closest('#batch-error')) {
      void refresh();
      return;
    }
    if (retry.closest('#ledger-error')) {
      void loadLedger(true);
    }
  });

  /* ---- 破坏性操作的两个按钮（实时工作台⑥） ---- */
  const withdrawButton = document.getElementById('batch-withdraw');
  if (withdrawButton) {
    withdrawButton.addEventListener('click', () => {
      void withdrawBatch();
    });
  }
  const rerunButton = document.getElementById('batch-rerun');
  if (rerunButton) {
    rerunButton.addEventListener('click', () => {
      void rerunBatch();
    });
  }

  /**
   * 换批次时的一次轻过渡（320ms）。
   *
   * 本产品没有路由，换一批就是换视图。突然整块替换时，操作的人常以为自己
   * 点错了地方；一次淡入说明「内容换了」。动效只此一处。
   */
  function markViewSwitching() {
    const workspace = document.querySelector('.workspace');
    if (!workspace) return;
    workspace.classList.remove('is-switching');
    // 强制重排：让同一批的第二次切换也能重放动画。
    void workspace.offsetWidth;
    workspace.classList.add('is-switching');
    window.setTimeout(() => {
      workspace.classList.remove('is-switching');
    }, 400);
  }

  // 选中批次：同一时刻只允许一条，带 aria-current 供读屏软件识别。
  // 选中哪一批，轨迹条就画哪一批——两处必须同步，不能各说各的。
  list.addEventListener('click', (event) => {
    const item = event.target.closest('.batch-item');
    if (!item) return;
    for (const other of list.querySelectorAll('.batch-item')) {
      other.classList.remove('is-selected');
      other.removeAttribute('aria-current');
    }
    item.classList.add('is-selected');
    item.setAttribute('aria-current', 'true');
    selectedBatchNo = item.getAttribute('data-batch-no');
    // 换批次：抽屉里那条属于上一批，收起来（留着会让人对着上一批的结论
    // 讨论这一批的条目）。
    if (drawer.isOpen()) void drawer.hide();
    openCaseId = null;
    // 换批次：页码回到第一页（旧的第 7 页在新批次里多半不存在）。
    ledgerPage = 1;
    markViewSwitching();
    renderTrace();
    void loadLedger(true);
  });
  list.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const item = event.target.closest('.batch-item');
    if (!item) return;
    event.preventDefault();
    item.click();
  });

  /* ---- 核对表的交互（实时工作台③） ---- */

  /** 筛选变了：回到第一页重取。 */
  function onFilterChange() {
    ledgerPage = 1;
    void loadLedger(true);
  }

  if (ledgerVerdict) {
    ledgerVerdict.addEventListener('change', () => {
      ledgerFilter = { ...ledgerFilter, verdict: ledgerVerdict.value };
      onFilterChange();
    });
  }
  if (ledgerCatalog) {
    ledgerCatalog.addEventListener('change', () => {
      ledgerFilter = { ...ledgerFilter, catalog_version: ledgerCatalog.value };
      onFilterChange();
    });
  }
  if (ledgerInstitution) {
    ledgerInstitution.addEventListener('change', () => {
      ledgerFilter = { ...ledgerFilter, institution_code: ledgerInstitution.value };
      onFilterChange();
    });
  }
  if (ledgerPageSize) {
    ledgerPageSize.addEventListener('change', () => {
      const value = Number.parseInt(ledgerPageSize.value, 10);
      ledgerPageSizeValue = LEDGER_PAGE_SIZES.includes(value) ? value : DEFAULT_LEDGER_PAGE_SIZE;
      onFilterChange();
    });
  }

  // 分页：点页码跳页，上一页 / 下一页走相邻页。翻页**不动筛选**。
  if (ledgerPager) {
    ledgerPager.addEventListener('click', (event) => {
      const button = event.target.closest('.pager__page');
      if (!button || button.disabled) return;
      const page = Number.parseInt(button.getAttribute('data-page') ?? '', 10);
      if (!Number.isFinite(page) || page < 1) return;
      ledgerPage = page;
      void loadLedger(true);
    });
  }

  // 导出：走服务端的导出接口，带当前筛选——屏幕上看到的哪几条，
  // 导出的就是哪几条（同一份筛选条件、同一份列序）。
  if (ledgerExport) {
    ledgerExport.addEventListener('click', () => {
      const batch = pickBatch();
      if (batch === null) return;
      const query = buildLedgerQuery(ledgerFilter, 1, ledgerPageSizeValue);
      const url = `/api/v1/batches/${encodeURIComponent(batch.batch_no)}/ledger.csv?${query}`;
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = '';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    });
  }

  const ledgerRetry = document.getElementById('ledger-retry');
  if (ledgerRetry) {
    ledgerRetry.addEventListener('click', () => {
      void loadLedger(true);
    });
  }

  /* ---- 详情抽屉的交互（实时工作台④） ---- */

  // 点行开抽屉：鼠标与键盘（Enter / 空格）两条路都要通。
  if (ledgerBody) {
    ledgerBody.addEventListener('click', (event) => {
      const row = event.target.closest('.ledger__row');
      if (!row) return;
      void openCase(row.getAttribute('data-case-id') ?? '');
    });
    ledgerBody.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const row = event.target.closest('.ledger__row');
      if (!row) return;
      event.preventDefault();
      void openCase(row.getAttribute('data-case-id') ?? '');
    });
  }

  // Esc 关闭抽屉（焦点在抽屉里时也能关）。
  document.addEventListener('keydown', (event) => {
    drawer.handleKeydown(event);
  });

  if (drawerClose) {
    drawerClose.addEventListener('click', () => {
      void drawer.hide();
    });
  }

  /* ---- 提交与确认的交互（实时工作台⑤） ---- */

  // 提交按钮：事件委托到外层容器（按钮每次重画都会换掉）。
  if (submitArea) {
    submitArea.addEventListener('click', (event) => {
      const button = event.target.closest('#submit-settlement');
      if (button === null || button.disabled) return;
      void submitBatch();
    });
  }

  /**
   * 提交这一批。
   *
   * **前端禁用只是提示**：后端提交接口自己再校验一次双人确认，未成立
   * 就 409 拒绝（`confirmation_incomplete`）。这里把后端给的原因原样
   * 写回原因行——不自己编一套话，免得页面与后端说法不一致。
   */
  async function submitBatch() {
    const batch = pickBatch();
    if (batch === null) return;
    submitBusy = true;
    renderSubmitState();
    try {
      const response = await fetch(buildSubmitPath(batch.batch_no), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ operator: currentOperator() }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const error = body?.error ?? null;
        const reason = error?.message ?? `提交被拒（HTTP ${response.status}）· 未确认不得提交结算`;
        setReasonLine(reason, 'blocked');
        // 失败 toast 不自动消失：让人看清「为什么没提交成」。
        toasts.show({ tone: 'error', title: '提交没成', message: reason });
        return;
      }
      const message = body?.outcome?.message ?? '本批已受理，结果看步骤轨迹';
      setReasonLine(message, 'ready');
      toasts.show({ tone: 'success', title: '提交已受理', message });
      // 提交后的结论由 SSE 推来（步骤轨迹与批次状态都会变）。
      scheduleRefresh();
    } catch (err) {
      const reason = `提交请求发不出去：${err instanceof Error ? err.message : String(err)}`;
      setReasonLine(reason, 'blocked');
      toasts.show({ tone: 'error', title: '提交请求发不出去', message: reason });
    } finally {
      submitBusy = false;
      renderSubmitState();
    }
  }

  /** 当前经办人（页面上署的名；没有就留空由后端记「未署名经办人」）。 */
  function currentOperator() {
    const input = document.getElementById('operator-name');
    if (input && typeof input.value === 'string') return input.value.trim();
    return '';
  }

  /** 当前经办岗位（后端固定词表里的两个岗位之一）。 */
  function currentRole() {
    const select = document.getElementById('operator-role');
    const value = select && typeof select.value === 'string' ? select.value : '';
    return CONFIRM_ROLES.includes(value) ? value : CONFIRM_ROLES[0];
  }

  // 抽屉里的确认面板：确认通过 / 驳回（事件委托，抽屉内容是重画的）。
  if (drawerBody) {
    drawerBody.addEventListener('click', (event) => {
      const button = event.target.closest('[data-confirm-action]');
      if (button === null) return;
      const panel = button.closest('.confirm');
      const caseId = panel?.getAttribute('data-case-id') ?? openCaseId ?? '';
      const roleSelect = panel?.querySelector('[data-confirm-role]');
      const approverInput = panel?.querySelector('[data-confirm-approver]');
      const approved = button.getAttribute('data-confirm-action') === 'approve';
      void recordConfirmation(caseId, {
        role: roleSelect?.value ?? '',
        approver: approverInput?.value ?? '',
        approved,
      });
    });
  }

  /**
   * 记一条双人确认。
   *
   * 记完**立刻**重画：确认面板与提交按钮的禁用态要马上反映「还差谁」，
   * 让人不用等下一次轮询。后端也会推一条 `confirmation_changed`，
   * 两条路都到，同一件事不会走两遍（重画是幂等的）。
   */
  async function recordConfirmation(caseId, input) {
    const batch = pickBatch();
    if (batch === null || caseId === '') return;
    const payload = buildConfirmationPayload({
      case_id: caseId,
      role: input.role,
      approver: input.approver,
      approved: input.approved,
    });
    if (payload.approver === '') {
      setReasonLine('确认人未署名 · 没署名的确认不成立', 'blocked');
      return;
    }
    try {
      const response = await fetch(buildConfirmationPath(batch.batch_no), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const error = body?.error ?? null;
        const reason = error?.message ?? `确认没记上（HTTP ${response.status}）`;
        setReasonLine(reason, 'blocked');
        toasts.show({ tone: 'error', title: '确认没记上', message: reason });
        return;
      }
      const confirmation = body?.confirmation ?? null;
      if (confirmation !== null) {
        setReasonLine(
          confirmation.reason_zh ?? '确认已记上',
          confirmation.can_submit === true ? 'ready' : 'blocked',
        );
        toasts.show({
          tone: confirmation.can_submit === true ? 'success' : 'info',
          title: '确认已记上',
          message: confirmation.reason_zh ?? '',
        });
      }
      // 抽屉里那条要重画（确认状态变了），批次列表与提交按钮也要跟着变。
      await openCase(caseId);
      await refresh();
    } catch (err) {
      const reason = `确认请求发不出去：${err instanceof Error ? err.message : String(err)}`;
      setReasonLine(reason, 'blocked');
      toasts.show({ tone: 'error', title: '确认请求发不出去', message: reason });
    }
  }

  /* ---- 破坏性操作：撤回确认 / 重跑批次（实时工作台⑥） ---- */

  /**
   * 撤回本批已记的双人确认。
   *
   * 三道关：
   *
   *  1. **必须署名**——没署名的撤回事后无从追责（后端也这么判）。
   *  2. **二次确认**——框里写清「作废几条、留痕不删、不会发请求」。
   *  3. **后端再校验**——已结算的批次撤不了（钱已经出去了）。
   */
  async function withdrawBatch() {
    const batch = pickBatch();
    if (batch === null) {
      toasts.show({
        tone: 'error',
        title: '还没有批次',
        message: '先投一份互认减免明细 xlsx 进来',
      });
      return;
    }
    const approver = currentOperator();
    if (approver === '') {
      toasts.show({
        tone: 'error',
        title: '撤回要署名',
        message: '在左边填经办人署名后再撤回 · 没署名的撤回事后无从追责',
      });
      return;
    }
    const confirmation = batch.confirmation ?? {};
    const spec = describeDestructiveAction('withdraw_confirmations', {
      batch_no: batch.batch_no,
      confirmed_count: confirmation.confirmed_count,
      unconfirmed_count: confirmation.unconfirmed_count,
      pending_count: confirmation.pending_count,
    });
    const confirmed = await confirmDialog.ask(spec);
    if (!confirmed) return;

    try {
      const response = await fetch(buildWithdrawPath(batch.batch_no), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ role: currentRole(), approver }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const error = body?.error ?? null;
        const reason = error?.message ?? `撤回没成（HTTP ${response.status}）`;
        toasts.show({ tone: 'error', title: '撤回没成', message: reason });
        return;
      }
      const count = Number(body?.withdrawn_count ?? 0);
      toasts.show({
        tone: 'success',
        title: '已撤回本批确认',
        message: `作废 ${count} 条已完成的确认 · 本批需重新逐条确认`,
      });
      await refresh();
    } catch (err) {
      toasts.show({
        tone: 'error',
        title: '撤回请求发不出去',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 重跑本批核对。
   *
   * 重跑会用同一份文件再走一遍八步；本批双人确认若已齐，重跑到提交步会
   * 向区域平台发出结算请求——所以框里必须写明这一点，让人自己决定。
   */
  async function rerunBatch() {
    const batch = pickBatch();
    if (batch === null) {
      toasts.show({
        tone: 'error',
        title: '还没有批次',
        message: '先投一份互认减免明细 xlsx 进来',
      });
      return;
    }
    const confirmation = batch.confirmation ?? {};
    const spec = describeDestructiveAction('rerun_batch', {
      batch_no: batch.batch_no,
      can_submit: confirmation.can_submit === true,
      unconfirmed_count: confirmation.unconfirmed_count,
      pending_count: confirmation.pending_count,
    });
    const confirmed = await confirmDialog.ask(spec);
    if (!confirmed) return;

    try {
      const response = await fetch(buildRerunPath(batch.batch_no), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ operator: currentOperator() }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const error = body?.error ?? null;
        const reason = error?.message ?? `重跑没成（HTTP ${response.status}）`;
        toasts.show({ tone: 'error', title: '重跑没成', message: reason });
        return;
      }
      const message = body?.outcome?.message ?? '本批已重跑一遍，结论看步骤轨迹';
      toasts.show({ tone: 'info', title: '已重跑', message });
      await refresh();
    } catch (err) {
      toasts.show({
        tone: 'error',
        title: '重跑请求发不出去',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /* ---- 起 ---- */
  // 首帧之前先摆加载态：空态与加载态同时出现会让人以为「既没有数据又出错了」。
  if (empty) empty.hidden = true;
  if (loading) loading.hidden = false;
  if (ledgerEmpty) ledgerEmpty.hidden = true;
  if (ledgerLoading) ledgerLoading.hidden = false;
  void loadFlowSteps().then(() => {
    renderTrace();
  });
  void refresh();
  void connect();
}

initWorkbench();
