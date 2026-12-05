/**
 * 操作反馈（实时工作台⑥ · toast）。
 *
 * ## 失败为什么不自动消失
 *
 * 成功与提示可以自己走掉：事情办成了，多看一眼没有意义。
 * **失败不能自己走掉**——失败 toast 一闪而过，操作的人还没看清「为什么
 * 失败」，下一条消息就把它顶走了，于是只剩一个「刚才好像报错了」的印象，
 * 结算日最怕这种。失败 toast 停在屏幕上，直到人自己关掉它。
 *
 * ## 为什么渲染函数是纯函数
 *
 * `renderToast` 是「输入 → HTML 片段」，导出后可以被测试直接断言；
 * `createToastHost` 才是碰 DOM 的那一半（计时器、插入、移除）。
 */
import { escapeHtml } from './html.js';

/** toast 语气词表（固定）。 */
export const TOAST_TONES = ['success', 'error', 'info'];

/**
 * 自动消失时长（毫秒）。
 *
 * `error` 刻意给 `null`——**不自动消失**，见文件头说明。
 */
export const TOAST_AUTO_DISMISS_MS = {
  success: 4000,
  info: 4000,
  error: null,
};

/** 语气 → 图标（禁 emoji 当图标）。 */
const TOAST_ICON = {
  success: 'circle-check-big',
  error: 'triangle-alert',
  info: 'info',
};

/**
 * 某个语气要不要自动消失、多久消失。
 *
 * @param {string} tone
 * @returns {number|null} 毫秒；null = 不自动消失
 */
export function toastAutoDismissMs(tone) {
  const key = TOAST_TONES.includes(tone) ? tone : 'info';
  return TOAST_AUTO_DISMISS_MS[key];
}

/**
 * 一条 toast → HTML 片段。
 *
 * 带 `data-tone`（语气）与 `data-toast-id`（关掉哪一条），失败那条另外带
 * `data-persistent="true"`，让「不自动消失」这件事在 DOM 上看得见——
 * 测试与截图都能核对。
 */
export function renderToast(toast) {
  const tone = TOAST_TONES.includes(toast?.tone) ? toast.tone : 'info';
  const id = String(toast?.id ?? '');
  const title = typeof toast?.title === 'string' && toast.title !== '' ? toast.title : '操作完成';
  const message = typeof toast?.message === 'string' ? toast.message : '';
  const persistent = toastAutoDismissMs(tone) === null;
  const icon = TOAST_ICON[tone];
  return [
    `<div class="toast" data-tone="${tone}" data-toast-id="${escapeHtml(id)}"${persistent ? ' data-persistent="true"' : ''} role="status" aria-live="polite">`,
    `<svg class="icon toast__icon" aria-hidden="true"><use href="icons/sprite.svg#icon-${icon}" /></svg>`,
    '<div class="toast__body">',
    `<p class="toast__title">${escapeHtml(title)}</p>`,
    message === '' ? '' : `<p class="toast__message">${escapeHtml(message)}</p>`,
    '</div>',
    `<button class="toast__close" type="button" data-toast-close="${escapeHtml(id)}" aria-label="关闭这条提示">`,
    '<svg class="icon" aria-hidden="true"><use href="icons/sprite.svg#icon-circle-x" /></svg>',
    '</button>',
    '</div>',
  ].join('');
}

/**
 * toast 宿主控制器。
 *
 * 宿主是一个 `aria-live` 区域：读屏软件会念出新提示。成功 / 提示按各自
 * 时长自动收走；失败不自动收走。
 *
 * @param {{doc?: Document, host?: Element|null, timers?: {setTimeout: Function, clearTimeout: Function}}} [options]
 */
export function createToastHost(options = {}) {
  const doc = options?.doc ?? (typeof document === 'undefined' ? null : document);
  if (!doc) {
    // 没有 DOM 环境（Node 测试直接 import 这个文件）：给一个空实现，
    // 不让调用方到处判空。
    return { show: () => null, dismiss: () => false, clear: () => 0, count: () => 0 };
  }
  const host = options?.host ?? doc.getElementById('toast-host');
  const timers = options?.timers ?? { setTimeout, clearTimeout };
  /** 计时器句柄：按 toast id 存，关闭时要把它撤掉。 */
  const pending = new Map();
  let counter = 0;

  function show(input) {
    if (!host) return null;
    counter += 1;
    const id = `toast-${counter}`;
    const tone = TOAST_TONES.includes(input?.tone) ? input.tone : 'info';
    const toast = { id, tone, title: input?.title ?? '', message: input?.message ?? '' };
    const node = doc.createElement('div');
    node.className = 'toast-host__item';
    node.innerHTML = renderToast(toast);
    host.appendChild(node);
    const ms = toastAutoDismissMs(tone);
    if (ms !== null) {
      const handle = timers.setTimeout(() => {
        dismiss(id);
      }, ms);
      pending.set(id, handle);
    }
    return id;
  }

  function dismiss(id) {
    const handle = pending.get(id);
    if (handle !== undefined) {
      timers.clearTimeout(handle);
      pending.delete(id);
    }
    if (!host) return false;
    const node = host.querySelector(`[data-toast-id="${id}"]`);
    if (node === null) return false;
    node.remove();
    return true;
  }

  function clear() {
    for (const handle of pending.values()) timers.clearTimeout(handle);
    pending.clear();
    if (!host) return 0;
    const count = host.querySelectorAll('.toast-host__item').length;
    host.innerHTML = '';
    return count;
  }

  function count() {
    return host ? host.querySelectorAll('.toast-host__item').length : 0;
  }

  // 关掉按钮：点一下就收走这一条（事件委托——toast 是插进来的，不重画）。
  if (host) {
    host.addEventListener('click', (event) => {
      const button = event.target.closest('[data-toast-close]');
      if (!button) return;
      dismiss(button.getAttribute('data-toast-close') ?? '');
    });
  }

  return { show, dismiss, clear, count };
}
