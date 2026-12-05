/**
 * 破坏性操作的二次确认（实时工作台⑥）。
 *
 * ## 为什么这两个动作要问第二次
 *
 * 页面上有两个动作做下去就**收不回来**：
 *
 *  1. **撤回本批已记的双人确认**——两个岗位签过的字一旦作废，就得重新找
 *     人签一遍；结算日找不齐人，这一批就走不下去。
 *  2. **重跑本批核对**——重跑会追加一条新的运行轨迹；若本批双人确认已齐，
 *     重跑到提交步会**向区域平台发出结算请求**（同一批次的幂等键保证只发
 *     一次，但钱确实要出去）。
 *
 * 这两件事都不该「点一下就发生」。二次确认框必须写清**会发生什么**——
 * 只问一句「确定吗」，操作的人多半是闭眼点掉。
 *
 * ## 二次确认不是后端的保证
 *
 * 这里是**减少误操作**，不是安全边界：撤回与重跑两个接口在后端各自再校验
 * 一次（撤回只在本批尚未提交时成立；重跑沿用引擎的幂等 claim）。
 */
import { escapeHtml } from './html.js';

/**
 * 破坏性动作词表（固定，不允许自由文本）。
 *
 * `withdraw_confirmations`：撤回本批已记的双人确认；
 * `rerun_batch`：重跑本批核对。
 */
export const DESTRUCTIVE_ACTIONS = ['withdraw_confirmations', 'rerun_batch'];

/**
 * 破坏性动作 → 确认框文案（标题 / 后果清单 / 按钮文案）。
 *
 * 后果清单是这段代码的重点：**每一条都是「点下去会发生什么」**，不是
 * 「操作说明」。
 *
 * @param {string} action
 * @param {{batch_no?: string, confirmed_count?: number, unconfirmed_count?: number,
 *          pending_count?: number, can_submit?: boolean}} [context]
 */
export function describeDestructiveAction(action, context = {}) {
  const batchNo = typeof context?.batch_no === 'string' && context.batch_no !== '' ? context.batch_no : '本批';
  const confirmed = numberOr(context?.confirmed_count, 0);
  const unconfirmed = numberOr(context?.unconfirmed_count, 0);
  const pending = numberOr(context?.pending_count, 0);
  const canSubmit = context?.can_submit === true;

  if (action === 'withdraw_confirmations') {
    return {
      action: 'withdraw_confirmations',
      tone: 'danger',
      title: `撤回 ${batchNo} 已记的双人确认`,
      desc: '撤回后，本批此前记录的确认一律作废，需要两个岗位重新逐条签。',
      consequences: [
        confirmed > 0
          ? `本批 ${confirmed} 条已完成的确认作废，需重新签`
          : '本批还没有已完成的确认，撤回只留下一条撤回留痕',
        pending > 0 ? `本批 ${pending} 条待确认条目仍需逐条确认` : '本批没有待确认条目',
        '留痕不删：撤回动作与此前确认都留在审计轨迹里，可回查',
        '本批尚未提交结算；撤回本身不会向区域平台发出任何请求',
      ],
      confirmLabel: '撤回本批确认',
      cancelLabel: '不撤回',
    };
  }

  if (action === 'rerun_batch') {
    return {
      action: 'rerun_batch',
      tone: 'danger',
      title: `重跑 ${batchNo} 的核对`,
      desc: '重跑会用同一份明细文件重新走一遍八步，并追加一条新的运行轨迹。',
      consequences: [
        '会追加一条新的运行轨迹；此前的轨迹保留，不覆盖',
        canSubmit
          ? '本批双人确认已齐：重跑到提交步会向区域平台发出结算请求（同一批次幂等键只发一次）'
          : '本批双人确认未齐：重跑不会走到提交步，不发出结算请求',
        unconfirmed > 0 ? `重跑期间仍有 ${unconfirmed} 条待确认` : '重跑期间本批状态回到「运行中」，提交按钮暂时禁用',
        '重跑不会删除已录的确认与已写的审计',
      ],
      confirmLabel: '重跑本批',
      cancelLabel: '不重跑',
    };
  }

  return {
    action: 'unknown',
    tone: 'danger',
    title: '这一步要确认',
    desc: '这个动作做下去就收不回来，先看清楚再点。',
    consequences: [],
    confirmLabel: '确认执行',
    cancelLabel: '取消',
  };
}

/**
 * 确认框 → HTML 片段。
 *
 * 用 `role="dialog"` + `aria-modal="true"`：读屏软件会念出「对话框」，
 * 并把焦点收进框里。焦点初始落在**取消**按钮上——破坏性动作的默认焦点
 * 应该是「不点」，不是「点」。
 */
export function renderConfirmDialog(spec) {
  const action = DESTRUCTIVE_ACTIONS.includes(spec?.action) ? spec.action : 'unknown';
  const tone = spec?.tone === 'danger' ? 'danger' : 'danger';
  const title = typeof spec?.title === 'string' && spec.title !== '' ? spec.title : '这一步要确认';
  const desc = typeof spec?.desc === 'string' ? spec.desc : '';
  const consequences = Array.isArray(spec?.consequences) ? spec.consequences : [];
  const confirmLabel = typeof spec?.confirmLabel === 'string' && spec.confirmLabel !== '' ? spec.confirmLabel : '确认执行';
  const cancelLabel = typeof spec?.cancelLabel === 'string' && spec.cancelLabel !== '' ? spec.cancelLabel : '取消';

  const list =
    consequences.length === 0
      ? ''
      : [
          '<ul class="dialog__consequences">',
          consequences
            .map(
              (item) =>
                `<li class="dialog__consequence"><svg class="icon" aria-hidden="true"><use href="icons/sprite.svg#icon-info" /></svg><span>${escapeHtml(String(item))}</span></li>`,
            )
            .join(''),
          '</ul>',
        ].join('');

  return [
    `<div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title" data-action="${escapeHtml(action)}" data-tone="${tone}">`,
    '<div class="dialog__panel">',
    '<h2 class="dialog__title" id="dialog-title">',
    `<svg class="icon dialog__icon" aria-hidden="true"><use href="icons/sprite.svg#icon-triangle-alert" /></svg>`,
    escapeHtml(title),
    '</h2>',
    desc === '' ? '' : `<p class="dialog__desc">${escapeHtml(desc)}</p>`,
    list,
    '<div class="dialog__actions">',
    `<button class="btn btn--secondary" type="button" data-dialog-cancel>${escapeHtml(cancelLabel)}</button>`,
    `<button class="btn btn--danger" type="button" data-dialog-confirm>${escapeHtml(confirmLabel)}</button>`,
    '</div>',
    '</div>',
    '</div>',
  ].join('');
}

/**
 * 确认框控制器。
 *
 * `ask(spec)` 返回一个 Promise：点了「确认」resolve(true)，点了「取消」、
 * 按了 Esc、点了遮罩一律 resolve(false)。**不 resolve 就不动**——调用方
 * 用 `await` 拿结果，不会出现「点了确认但请求已经发出去了」这种时序错乱。
 *
 * @param {{root?: Element|null, doc?: Document}} options
 */
export function createConfirmController(options = {}) {
  const doc = options?.doc ?? (typeof document === 'undefined' ? null : document);
  const root = options?.root ?? (doc ? doc.getElementById('dialog-root') : null);
  if (!doc || !root) {
    // 没有 DOM 环境：给一个「一律当作取消」的实现，不让调用方到处判空。
    return { ask: async () => false, close: () => false, isOpen: () => false };
  }

  let resolver = null;
  let previousFocus = null;

  function close(result) {
    if (resolver === null) return false;
    const resolve = resolver;
    resolver = null;
    root.innerHTML = '';
    root.hidden = true;
    if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus();
    previousFocus = null;
    resolve(result === true);
    return true;
  }

  function onKeydown(event) {
    if (resolver === null) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close(false);
      return;
    }
    // Tab 圈在框里：焦点跑出去以后读屏用户就找不到对话框了。
    if (event.key !== 'Tab') return;
    const focusables = root.querySelectorAll('button, [href], input, select, textarea');
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && doc.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && doc.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function ask(spec) {
    if (resolver !== null) close(false);
    previousFocus = doc.activeElement;
    root.innerHTML = renderConfirmDialog(spec);
    root.hidden = false;
    // Promise 的 executor 是同步执行的，所以 resolver 在这一行之后就绪。
    const promise = new Promise((resolve) => {
      resolver = resolve;
    });
    const panel = root.querySelector('.dialog');
    if (panel) {
      const cancel = root.querySelector('[data-dialog-cancel]');
      const confirm = root.querySelector('[data-dialog-confirm]');
      if (cancel) cancel.addEventListener('click', () => close(false));
      if (confirm) confirm.addEventListener('click', () => close(true));
      // 焦点默认落在「取消」上：破坏性动作不该让人一按回车就执行。
      if (cancel) cancel.focus();
    }
    // 点遮罩 = 取消（点框内不取消）。
    root.addEventListener('click', (event) => {
      if (event.target === root) close(false);
    });
    doc.addEventListener('keydown', onKeydown);
    return promise;
  }

  return {
    ask,
    close: () => close(false),
    isOpen: () => resolver !== null,
  };
}

/** 取数字（取不到给 0）。 */
function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}
