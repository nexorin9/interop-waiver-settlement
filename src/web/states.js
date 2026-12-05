/**
 * 三态文案与错态分类（实时工作台⑥ · 加载 / 空 / 错）。
 *
 * ## 这一层解决什么
 *
 * 结算日的医保办不会读 HTTP 状态码。他们看到的是一句话，然后决定下一步找
 * 谁：找信息科换令牌？还是向区域平台要目录版本？还是等院内视图恢复？
 *
 * 这三件事的处置动作**完全不同**，所以错态不能笼统写「加载失败」——
 * 笼统的错态等于把排查成本原样退给使用者。��一屏上的三态文案都自带
 * **下一步动作**：
 *
 * - 加载态：正在取哪一批、取到哪一步；
 * - 空态：为什么空、下一步该做什么；
 * - 错态：三类错各写各的，写清「谁该做什么」。
 *
 * ## 为什么分类是纯函数
 *
 * `classifyError` / `describeErrorState` / `renderErrorState` 都是
 * 「输入 → 输出」的纯函数，导出后可以被 `tests/web/states.test.ts` 直接
 * 断言：不必起浏览器，也不必等服务真的断网。三类错态文案是否真的可区分，
 * 一条断言就能守住——这正是本任务要的验收点。
 *
 * ## 分类依据是后端的固定错误码
 *
 * 后端的口径在 `src/workflow/errors.ts` 与 `src/adapters/regional-catalog.ts`
 * （`catalog_not_found` / `platform_credentials_expired` / `source_unreachable`），
 * 前端**不另编一套码**：认得的按码归类，认不���的落到 `unknown` 并把后端
 * 原文带出来（前端不替后端编原因）。
 */
import { escapeHtml } from './html.js';

/* ------------------------------------------------------------------ *
 * 三态的选择器（页面与测试共用一份口径）
 * ------------------------------------------------------------------ */

/** 加载态选择器。 */
export const LOADING_STATE_SELECTOR = '[data-state="loading"]';

/** 空态选择器。 */
export const EMPTY_STATE_SELECTOR = '[data-state="empty"]';

/** 错态选择器。 */
export const ERROR_STATE_SELECTOR = '[data-state="error"]';

/* ------------------------------------------------------------------ *
 * 错态分类
 * ------------------------------------------------------------------ */

/**
 * 错态分类词表（固定，不允许自由文本）。
 *
 * 前三类是**处置动作不同**的三类错，第四类是兜底：
 *
 * - `credentials_expired`：凭据失效 → 找信息科换令牌；
 * - `catalog_version_missing`：目录版本已被平台清理 → 索取目录版本后重投；
 * - `source_unreachable`：院内侧未取到 → 等院内视图恢复后重跑；
 * - `unknown`：其它 → 先重取，再找信息科看服务日志。
 */
export const ERROR_KINDS = ['credentials_expired', 'catalog_version_missing', 'source_unreachable', 'unknown'];

/** 判定为「凭据失效」的后端固定错误码。 */
const CREDENTIAL_CODES = new Set([
  'credentials_expired',
  'platform_credentials_expired',
  'regional_credentials_expired',
  'his_credentials_expired',
  'owner_unauthorized',
]);

/** 判定为「互认目录版本已被平台清理」的后端固定错误码。 */
const CATALOG_MISSING_CODES = new Set([
  'catalog_not_found',
  'regional_catalog_version_not_found',
]);

/** 判定为「取数来源不可达」的后端固定错误码。 */
const SOURCE_UNREACHABLE_CODES = new Set([
  'source_unreachable',
  'his_source_unreachable',
  'regional_catalog_unreachable',
  'regional_catalog_timeout',
  'timeout',
]);

/**
 * 三类错态各自的文案与下一步动作。
 *
 * **三段话互不相同**：标题说发生了什么，说明说为什么，下一步说找谁做什么。
 * 三类错最容易被写成同一句「读不到数据」，那正是要避免的。
 */
const ERROR_STATE_TEXT = {
  credentials_expired: {
    kind: 'credentials_expired',
    tone: 'danger',
    icon: 'triangle-alert',
    title: '对接令牌失效，平台拒绝了这次请求',
    desc: '区域平台不认当前令牌：令牌过期、被收回，或环境变量里换成了别的值。已跑的步骤与已录的确认都不受影响。',
    action: '找信息科更新区域平台对接令牌（REGIONAL_PLATFORM_TOKEN）后重跑本批 · 重跑不会重复提交结算',
  },
  catalog_version_missing: {
    kind: 'catalog_version_missing',
    tone: 'warning',
    icon: 'triangle-alert',
    title: '这一批引用的互认目录版本已被平台清理',
    desc: '区域平台查不到本批引用的互认目录版本，没法按目录口径核对。没有目录版本就不判定，不拿当前版本顶替。',
    action: '向区域平台索取仍然有效的目录版本后重投本批 · 在此之前本批判不可判定，不会提交结算',
  },
  source_unreachable: {
    kind: 'source_unreachable',
    tone: 'warning',
    icon: 'database',
    title: '院内侧收费行取不到',
    desc: '院内只读视图连不上或没取到，减免后个人负担还没复算。院内这一侧缺失时不算「一致」，也不算「有差异」。',
    action: '等院内视图恢复后重跑本批 · 本批不提交结算，已录的双人确认保留',
  },
  unknown: {
    kind: 'unknown',
    tone: 'danger',
    icon: 'triangle-alert',
    title: '这一步读不通',
    desc: '读接口没回数据，或回了看不懂的结果。',
    action: '先点「重新取数」；连续读不到就找信息科看服务日志里的错误码',
  },
};

/**
 * 错态分类。
 *
 * 判据优先级：**后端固定错误码 > HTTP 状态码**。码比状态码准——同样是
 * 404，「目录版本不存在」与「这一批不存在」要走的路完全不同；后端给了码
 * 就按码走，没给码才退到状态码。
 *
 * @param {{status?: number|null, code?: string|null, message?: string|null}} input
 * @returns {string} ERROR_KINDS 里的一个
 */
export function classifyError(input) {
  const code = typeof input?.code === 'string' ? input.code.trim() : '';
  if (CREDENTIAL_CODES.has(code)) return 'credentials_expired';
  if (CATALOG_MISSING_CODES.has(code)) return 'catalog_version_missing';
  if (SOURCE_UNREACHABLE_CODES.has(code)) return 'source_unreachable';

  const status = Number(input?.status);
  if (Number.isFinite(status)) {
    // 401 / 403：令牌不认或人没权限——都归到「凭据失效」，处置动作一样
    // （找信息科）。
    if (status === 401 || status === 403) return 'credentials_expired';
    // 502 / 503 / 504：网关与上游不可达——等对方恢复。
    if (status === 502 || status === 503 || status === 504) return 'source_unreachable';
  }
  return 'unknown';
}

/**
 * 错态分类 → 完整文案（标题 / 说明 / 下一步）。
 *
 * @param {string} kind
 * @param {{status?: number|null, code?: string|null, message?: string|null}} [context]
 * @returns {{kind: string, tone: string, icon: string, title: string, desc: string, action: string}}
 */
export function describeErrorState(kind, context = {}) {
  const known = ERROR_KINDS.includes(kind) ? kind : 'unknown';
  const base = ERROR_STATE_TEXT[known];
  const code = typeof context?.code === 'string' ? context.code.trim() : '';
  const message = typeof context?.message === 'string' ? context.message.trim() : '';
  const status = Number(context?.status);
  const statusText = Number.isFinite(status) && status > 0 ? `（HTTP ${status}）` : '';

  // 兜底类把后端的原话带出来：前端不替后端编原因，也不把原因吃掉。
  const desc =
    known === 'unknown'
      ? `${base.desc}${statusText}${message !== '' ? `后端原话：${message}` : ''}`
      : base.desc;
  const action = known === 'unknown' ? base.action : base.action;

  return {
    kind: base.kind,
    tone: base.tone,
    icon: base.icon,
    title: base.title,
    desc,
    action,
    code: code === '' ? null : code,
  };
}

/* ------------------------------------------------------------------ *
 * 渲染（纯函数 → HTML 片段）
 * ------------------------------------------------------------------ */

/**
 * 加载态 → HTML 片段。
 *
 * 骨架 + 一句「正在取什么」：让人知道页面没死、在等哪一步。
 */
export function renderLoadingState(text = '正在取批次列表…') {
  return [
    '<div class="skeleton-group state-block" data-state="loading" role="status" aria-live="polite">',
    '<div class="skeleton skeleton--title"></div>',
    '<div class="skeleton skeleton--row"></div>',
    '<div class="skeleton skeleton--row"></div>',
    '<div class="skeleton skeleton--row"></div>',
    `<p class="state-block__note">${escapeHtml(text)}</p>`,
    '</div>',
  ].join('');
}

/**
 * 空态 → HTML 片段。
 *
 * **必须给出下一步动作**：只写「暂无数据」，等于让操作的人自己猜该干什么。
 */
export function renderEmptyState(options = {}) {
  const title = typeof options?.title === 'string' && options.title !== '' ? options.title : '这里还没有内容';
  const desc = typeof options?.desc === 'string' && options.desc !== '' ? options.desc : '';
  const action = typeof options?.action === 'string' && options.action !== '' ? options.action : '';
  const icon = typeof options?.icon === 'string' && options.icon !== '' ? options.icon : 'inbox';
  return [
    '<div class="empty-state state-block" data-state="empty">',
    `<svg class="icon empty-state__icon" aria-hidden="true"><use href="icons/sprite.svg#icon-${escapeHtml(icon)}" /></svg>`,
    `<p class="empty-state__title">${escapeHtml(title)}</p>`,
    desc === '' ? '' : `<p class="empty-state__desc">${escapeHtml(desc)}</p>`,
    action === '' ? '' : `<p class="empty-state__action">${escapeHtml(action)}</p>`,
    '</div>',
  ].join('');
}

/**
 * 错态 → HTML 片段。
 *
 * 片段上带 `data-error-kind`，测试与截图都能一眼看出这是哪一类错——
 * 三类错的文案必须可区分，不能都长成「读不到数据」。
 *
 * `state` 有两种来法，都要接住：
 *
 *  1. **`describeErrorState` 的结果**（上层已经算好了文案，还把后端原话
 *     与 HTTP 状态码拼进了 `desc`）；
 *  2. **只带 `kind` 的裸分类**（调用方只认得「哪一类错」）。
 *
 * 第 1 种尤其要接稳：先前这里一律拿 `kind` 重新算一遍文案，等于把
 * 上层刚带上的「后端原话 + HTTP 404」又扔了——模块自己的约定是
 * 「不替后端编原因，也不把原因吃掉」，所以已经算好的 `desc` 直接沿用，
 * 不重算。
 *
 * `retryLabel` 给了就带一个「重新取数」按钮（带 `data-state-retry` 标记，
 * 由调用方做事件委托——错态是整块重画的，挂在按钮上的监听器会随重画丢失）。
 */
export function renderErrorState(state, options = {}) {
  const kind = ERROR_KINDS.includes(state?.kind) ? state.kind : 'unknown';
  const derived = describeErrorState(kind, state);
  // 上层已经算好的文案优先（它带着后端原话与 HTTP 状态码）。
  const text =
    typeof state?.desc === 'string' && state.desc !== '' ? { ...derived, desc: state.desc } : derived;
  const tone = text.tone === 'danger' ? 'danger' : 'warning';
  const id = typeof options?.id === 'string' && options.id !== '' ? options.id : '';
  const retryLabel = typeof options?.retryLabel === 'string' ? options.retryLabel : '';
  return [
    `<div class="error-state state-block" data-state="error" data-error-kind="${escapeHtml(text.kind)}" data-tone="${tone}"${id === '' ? '' : ` id="${escapeHtml(id)}"`}>`,
    `<svg class="icon error-state__icon" aria-hidden="true"><use href="icons/sprite.svg#icon-${escapeHtml(text.icon)}" /></svg>`,
    '<div class="error-state__body">',
    `<p class="error-state__title">${escapeHtml(text.title)}</p>`,
    `<p class="error-state__desc">${escapeHtml(text.desc)}</p>`,
    `<p class="error-state__action">${escapeHtml(text.action)}</p>`,
    text.code === null ? '' : `<p class="error-state__code t-mono">错误码 ${escapeHtml(text.code)}</p>`,
    retryLabel === ''
      ? ''
      : `<button class="btn btn--secondary btn--sm" type="button" data-state-retry>${escapeHtml(retryLabel)}</button>`,
    '</div>',
    '</div>',
  ].join('');
}
