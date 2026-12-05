/**
 * 条目详情抽屉（实时工作台④ · 核对表的可举证面）。
 *
 * ## 这一层解决什么
 *
 * 核对表上那条「有差异」不是终点——医保办要拿着**这一行**去和财务科、
 * 区域平台厂商对话。所以点开一条，右侧抽屉给的是**举证四件套**：
 *
 *   1. **原文行号**：这条数据在交付文件里的第几行（回原文件里翻得到）；
 *   2. **互认目录版本**：当时依据的是哪一版目录（版本变了结论就变）；
 *   3. **四项勾稽值**：金额合计与医保统筹基金支付 / 补充医疗保险支付 /
 *      医疗救助支付 / 个人负担——账平不平、差在哪一式；
 *   4. **依据条款号 + 依据原文摘录**：哪条规定、原文怎么写的。
 *
 * ## 三条纪律
 *
 *  1. **缺失 ≠ 零**：勾稽值取不到时给 `—` 并**指名缺哪一项**。跟平台
 *     对账时「没取到」和「这一项是 0」是两句不同的话，界面上不能混。
 *  2. **孤儿记录指名缺哪个键**：机构编码 / 项目编码 / 互认目录版本，缺哪个
 *     写哪个。留白等于让人猜缺哪一列。
 *  3. **依据逐条保留**：多条依据全列，不只留主导那一条——引用要能回指。
 *
 * ## 为什么渲染函数是纯函数
 *
 * `renderCaseDetail` 及其分块渲染器都是**输入数据 → HTML 片段**的纯函数，
 * 导出后可以被 `tests/web/drawer.test.ts` 直接断言：不必为了验一行文字
 * 去起浏览器，也不必真的发一次请求。DOM 行为（开合、Esc、焦点）集中在
 * `createDrawerController` 一处，与渲染分开。
 *
 * ## 动效
 *
 * 进出场走 `--dur-3`（240ms，第三档），由 CSS 负责；JS 只切
 * `data-state="open|closed"`。用户偏好减少动效时，`tokens.css` 的
 * `prefers-reduced-motion` 把四档时长归零——JS 不需要另写一套判断。
 */
import { escapeHtml } from './html.js';
import { renderConfirmPanel } from './confirm.js';

/** 条目详情读接口。 */
export const CASE_DETAIL_ENDPOINT = '/api/v1/batches/{batch_no}/cases/{case_id}';

/**
 * 结论 → 徽标类（与核对表同一套）。
 *
 * 抽屉与核对表用的是同一批类名：同一条差异在两处的颜色与图标必须一致，
 * 否则「表里是黄的、点开是红的」比没有徽标更让人不放心。
 */
const BADGE_BY_VERDICT = {
  consistent: 'badge--match',
  difference: 'badge--diff',
  undetermined: 'badge--undecidable',
  refuse: 'badge--refuse',
};

/** 结论 → 图标（sprite 里的 symbol id；禁 emoji 当图标）。 */
const ICON_BY_VERDICT = {
  consistent: 'circle-check-big',
  difference: 'triangle-alert',
  undetermined: 'circle-minus',
  refuse: 'info',
};

/**
 * 勾稽分项的取值状态 → 界面上的一句话。
 *
 * 三个状态分得很清，界面上也必须分得清：
 * `not_taken`（整块未取到）与 `not_reported`（这一项没报）不是一件事。
 */
const PAYMENT_STATE_TEXT = {
  reported: '已报',
  not_reported: '未报（缺失 ≠ 0，不参与勾稽）',
  not_taken: '未取到（本次来源不含结算清单支付分项区）',
};

/** 拼详情查询串（批次号与条目编号都要转义）。 */
export function buildCaseDetailPath(batchNo, caseId) {
  return `/api/v1/batches/${encodeURIComponent(batchNo)}/cases/${encodeURIComponent(caseId)}`;
}

/** 键值行（举证四件套）。 */
function kvRow(label, value, valueClass = '') {
  const classes = valueClass === '' ? '' : ` class="${valueClass}"`;
  return `<div class="kv__row"><dt>${escapeHtml(label)}</dt><dd${classes}>${value}</dd></div>`;
}

/** 文本值（转义后放进键值行）。 */
function textValue(value) {
  return escapeHtml(value === null || value === undefined || value === '' ? '—' : String(value));
}

/**
 * 举证四件套 → 键值行。
 *
 * **原文行号**写「第 N 行」而不是裸数字：医保办拿着这一行回原文件里翻，
 * 「第 4 行」比「4」更不容易找错。
 */
export function renderProofRows(detail) {
  const roles = Array.isArray(detail?.required_roles) ? detail.required_roles : [];
  const roleText = roles.map((role) => role.label).join(' + ');
  const rows = [
    kvRow('原文行号', textValue(`第 ${detail?.source_line_no ?? '—'} 行`), 't-number'),
    kvRow('互认目录版本', textValue(detail?.catalog_version)),
    kvRow('机构 H 码 × 项目编码', textValue(`${detail?.institution_code || '—'} × ${detail?.project_code || '—'}`), 't-mono'),
    kvRow('确认状态', textValue(detail?.confirmation_status_label)),
  ];
  if (roleText !== '') {
    rows.push(kvRow('需谁确认', textValue(roleText)));
  }
  return rows.join('');
}

/**
 * 四项勾稽值 → 小表。
 *
 * 表格顺序**跟着恒等式走**：左边是式一的左端（金额合计），右边是式一的
 * 四项，式二的两项接在后面。医保办对着屏幕复算时，顺序与式子一致才不用
 * 来回找。
 *
 * 取值状态用一列小字标出来（已报 / 未报 / 未取到）——「—」是缺值，
 * 缺值的原因必须跟着一起出现。
 */
export function renderPaymentItems(detail) {
  const items = Array.isArray(detail?.reconcile?.items) ? detail.reconcile.items : [];
  if (items.length === 0) return '';
  const rows = items
    .map((item) => {
      const state = item.state ?? 'not_taken';
      const stateText = PAYMENT_STATE_TEXT[state] ?? PAYMENT_STATE_TEXT.not_taken;
      const valueClass = state === 'reported' ? 'num t-number' : 'num';
      return [
        '<tr>',
        `<th scope="row">${escapeHtml(item.label)}</th>`,
        `<td class="${valueClass}">${escapeHtml(item.text)}</td>`,
        `<td class="drawer__state" data-state="${escapeHtml(state)}">${escapeHtml(stateText)}</td>`,
        '</tr>',
      ].join('');
    })
    .join('');
  return [
    '<table class="mini-table mini-table--drawer">',
    '<tbody>',
    rows,
    '</tbody>',
    '</table>',
  ].join('');
}

/**
 * 两式复算 → 逐式列出。
 *
 * 差多少按元报到分位（差 0.02 元就显示 0.02，不显示 0）——让医保办不用
 * 再拿计算器复算一遍。
 */
export function renderIdentities(detail) {
  const identities = Array.isArray(detail?.reconcile?.identities) ? detail.reconcile.identities : [];
  if (identities.length === 0) {
    const reasons = Array.isArray(detail?.reconcile?.reasons) ? detail.reconcile.reasons : [];
    const note =
      reasons.length > 0
        ? reasons.map((reason) => `<p class="drawer__note">${escapeHtml(reason)}</p>`).join('')
        : '<p class="drawer__note">本次未复算勾稽：结算支付分项未取到（缺失不等于 0）。</p>';
    return note;
  }
  return identities
    .map((identity) => {
      const mark = identity.balanced ? '平' : `差 ${Math.abs(identity.diff_cents) / 100} 元`;
      const stateClass = identity.balanced ? 'is-balanced' : 'is-unbalanced';
      return [
        `<p class="drawer__identity ${stateClass}" data-balanced="${identity.balanced ? 'true' : 'false'}">`,
        `<span class="drawer__identity-label">${escapeHtml(identity.label)}</span>`,
        `<span class="drawer__identity-text">${escapeHtml(identity.expression)}</span>`,
        `<span class="drawer__identity-mark">${escapeHtml(mark)}</span>`,
        '</p>',
      ].join('');
    })
    .join('');
}

/**
 * 依据 → 条款号逐条 + 原文摘录。
 *
 * 条款号逐条写出（不只留主导那一条）：引用要能回指，一条不够用。
 */
export function renderBasis(detail) {
  const clauses = Array.isArray(detail?.basis_clauses) ? detail.basis_clauses : [];
  const clauseText = clauses.length > 0 ? clauses.join('；') : '—';
  const excerpt = detail?.basis_excerpt ? String(detail.basis_excerpt) : '';
  const excerptHtml =
    excerpt === ''
      ? '<p class="drawer__note">本条没有依据原文摘录（该层判定未提供摘录）。</p>'
      : `<p class="drawer__quote">${escapeHtml(excerpt)}</p>`;
  return [
    '<dl class="kv">',
    kvRow('依据条款号', textValue(clauseText)),
    '</dl>',
    excerptHtml,
  ].join('');
}

/**
 * 孤儿记录 / 缺键 → 专用展示。
 *
 * **指名缺哪个键**，不留白：医保办看到「缺机构编码」知道去催平台补哪一列，
 * 看到一片空白仍然一头雾水。
 */
export function renderMissingKeys(detail) {
  const keys = Array.isArray(detail?.missing_keys) ? detail.missing_keys : [];
  const items = Array.isArray(detail?.reconcile?.missing_items) ? detail.reconcile.missing_items : [];
  const labels = [
    ...keys.map((key) => key.label),
    ...items.map((item) => item.label),
  ];
  if (labels.length === 0) return '';
  const unique = [...new Set(labels)];
  return [
    '<div class="drawer__missing" role="status">',
    '<p class="drawer__missing-title">缺哪个键（指名，不留白）</p>',
    '<ul class="drawer__missing-list">',
    unique.map((label) => `<li>${escapeHtml(label)}</li>`).join(''),
    '</ul>',
    '</div>',
  ].join('');
}

/** 中文理由 → 逐条列出。 */
export function renderReasons(detail) {
  const reasons = Array.isArray(detail?.reasons) ? detail.reasons : [];
  if (reasons.length === 0) return '';
  return [
    '<ul class="drawer__reasons">',
    reasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join(''),
    '</ul>',
  ].join('');
}

/**
 * 条目详情 → 抽屉主体。
 *
 * 结构（自上而下就是「一条差异要交代清楚」的顺序）：
 * 结论 → 缺哪个键 → 举证四件套 → 勾稽四项 → 两式复算 → 依据 → 中文理由。
 *
 * 「缺哪个键」放在最靠前：它回答的是「这一条为什么判不了」，是医保办
 * 看到「不可判定」后的第一个问题。压在勾稽表下面，等于让最该被看见的
 * 那句话最难被看见。
 */
export function renderCaseDetail(detail) {
  if (detail === null || detail === undefined) return renderDrawerEmpty();
  const verdict = String(detail?.verdict ?? '');
  const badge = BADGE_BY_VERDICT[verdict] ?? 'badge--neutral';
  const icon = ICON_BY_VERDICT[verdict] ?? 'info';
  return [
    '<div class="drawer__head-row">',
    `<span class="badge ${badge}"><svg class="icon" aria-hidden="true">`,
    `<use href="icons/sprite.svg#icon-${icon}" /></svg>${escapeHtml(detail?.verdict_label ?? '')}</span>`,
    `<span class="tag tag--mono">${escapeHtml(detail?.case_id ?? '')}</span>`,
    '</div>',
    renderMissingKeys(detail),
    '<section class="drawer__section" aria-labelledby="drawer-proof-title">',
    '<h3 class="drawer__subtitle" id="drawer-proof-title">举证四件套</h3>',
    `<dl class="kv">${renderProofRows(detail)}</dl>`,
    '</section>',
    '<section class="drawer__section" aria-labelledby="drawer-reconcile-title">',
    '<h3 class="drawer__subtitle" id="drawer-reconcile-title">勾稽四项</h3>',
    renderPaymentItems(detail),
    renderIdentities(detail),
    '</section>',
    '<section class="drawer__section" aria-labelledby="drawer-basis-title">',
    '<h3 class="drawer__subtitle" id="drawer-basis-title">依据</h3>',
    renderBasis(detail),
    '</section>',
    '<section class="drawer__section" aria-labelledby="drawer-reasons-title">',
    '<h3 class="drawer__subtitle" id="drawer-reasons-title">中文理由</h3>',
    renderReasons(detail),
    '</section>',
    // 双人确认面板（实时工作台⑤）：放在最后——先让人看清「这条为什么
    // 判成有差异」，再让人签。签名前没看依据的确认，等于没确认。
    renderConfirmPanel(detail),
  ].join('');
}

/** 抽屉加载态（骨架，不摆空白）。 */
export function renderDrawerLoading() {
  return [
    '<div class="skeleton-group" aria-hidden="true">',
    '<div class="skeleton skeleton--title"></div>',
    '<div class="skeleton skeleton--row"></div>',
    '<div class="skeleton skeleton--row"></div>',
    '<div class="skeleton skeleton--row"></div>',
    '</div>',
  ].join('');
}

/** 抽屉空态（写明下一步动作，不写「暂无数据」）。 */
export function renderDrawerEmpty(message = '还没点开条目：在左边核对表里点一行，这里给出这条的举证。') {
  return [
    '<div class="empty-state">',
    '<svg class="icon empty-state__icon" aria-hidden="true"><use href="icons/sprite.svg#icon-file-text" /></svg>',
    `<p class="empty-state__title">${escapeHtml(message)}</p>`,
    '</div>',
  ].join('');
}

/** 抽屉错态（说明读不到与下一步动作）。 */
export function renderDrawerError(message = '这一条读不到，稍后重试；核对表本身不受影响。') {
  return [
    '<div class="error-state">',
    '<svg class="icon error-state__icon" aria-hidden="true"><use href="icons/sprite.svg#icon-triangle-alert" /></svg>',
    '<div class="error-state__body">',
    `<p class="error-state__title">条目详情读不到</p>`,
    `<p class="error-state__desc">${escapeHtml(message)}</p>`,
    '</div>',
    '</div>',
  ].join('');
}

/**
 * 抽屉控制器：开合、Esc 关闭、焦点归位。
 *
 * 焦点这条规矩不能省：抽屉打开时焦点要**进**抽屉（否则键盘用户还停在
 * 表里，按键都按不到关闭按钮）；关闭时焦点要**回到**刚才点的那一行，
 * 否则焦点掉到 body 上，键盘用户要从页首重新 Tab 一遍。
 *
 * 控制器只依赖四个注入对象（根节点、内容节点、关闭按钮、document），
 * 测试里用最小替身即可断言行为，不必起浏览器。`transitionMs` 让测试
 * 把进场出场动画的等待压到 0（**动画本身仍由 CSS 按 `--dur-3` 走**，
 * 这里只是告诉控制器「多久之后收尾」）。
 */
export function createDrawerController(options) {
  const { root, body, closeButton, doc, transitionMs = 240 } = options;
  let open = false;
  let lastFocused = null;
  let timer = null;

  function setState(state) {
    if (root === null || root === undefined) return;
    if (typeof root.setAttribute === 'function') root.setAttribute('data-state', state);
    if (typeof root.setAttribute === 'function') {
      root.setAttribute('aria-hidden', state === 'open' ? 'false' : 'true');
    }
  }

  return {
    /** 打开抽屉并渲染内容。 */
    show(html) {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      lastFocused = doc?.activeElement ?? null;
      if (body !== null && body !== undefined) body.innerHTML = html;
      open = true;
      setState('open');
      // 焦点进抽屉：停在关闭按钮上，键盘用户按一次 Esc 就能关。
      if (closeButton !== null && closeButton !== undefined) {
        if (typeof closeButton.focus === 'function') closeButton.focus();
      }
    },

    /**
     * 关闭抽屉，焦点回到打开它的那一处。
     *
     * 焦点**立刻**归位（不等动画走完）：键盘用户按完 Esc 不该悬在半空，
     * 不知道自己在哪。收尾（清内容、切到空态）在 `transitionMs` 之后。
     */
    hide() {
      if (!open) return Promise.resolve();
      open = false;
      setState('closing');
      if (lastFocused !== null && typeof lastFocused.focus === 'function') {
        lastFocused.focus();
      }
      lastFocused = null;
      return new Promise((resolve) => {
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          setState('closed');
          if (body !== null && body !== undefined) body.innerHTML = '';
          resolve();
        }, transitionMs);
      });
    },

    /** 当前是否打开。 */
    isOpen() {
      return open;
    },

    /**
     * 键盘处理：Esc 关闭。
     *
     * 只认 Esc（不劫持 Tab / 方向键）——抽屉里没有需要方向键操作的控件，
     * 劫持了反而挡住键盘用户。
     */
    handleKeydown(event) {
      if (!open) return false;
      if (event?.key !== 'Escape') return false;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      void this.hide();
      return true;
    },
  };
}
