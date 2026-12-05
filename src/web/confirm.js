/**
 * 差异项双人确认 + 提交按钮禁用态（实时工作台⑤ · 确认回写闭环的界面落点）。
 *
 * ## 这一层解决什么
 *
 * 只有「有差异」与「不可判定」两类结论需要人工确认，而且确认**不是**一个
 * 勾选框：它要**两个岗位各一个人**各签一次（医保办对账岗 + 财务科结算岗），
 * 两个人必须是两个人（同一个人顶两岗不算）。
 *
 * 三条纪律：
 *
 *  1. **提交不是确认的自动后果**：确认只推进「能不能提交」这个判断。提交是
 *     单独的一个动作，由人按下提交按钮才发生。
 *  2. **禁用态是业务态**：按钮灰着的时候，旁边必须写清**还差几人、差哪几
 *     条、找谁**。只给一个灰按钮，是这套系统最容易招骂的地方——按钮看着
 *     能点、点了没反应，医保办会以为页面坏了。
 *  3. **前端禁用只是提示**：真正的闸门在后端（提交接口自己再校验一次双人
 *     确认）。页面禁用是为了少让人白点一次，不是为了当保证。
 *
 * ## 为什么渲染函数是纯函数
 *
 * `describeSubmitGate` / `renderSubmitButton` / `renderReasonLine` /
 * `renderConfirmPanel` 都是**输入数据 → HTML 片段**的纯函数，导出后可以
 * 被 `tests/web/confirm.test.ts` 直接断言：不必为了验一句原因文案去起浏览器。
 * 真正依赖 DOM 的部分（点按钮发请求、SSE 来了重画）集中在 `app.js`。
 *
 * ## 岗位词表为什么不从前端另抄一份
 *
 * 岗位名是**后端的固定词表**（`src/workflow/state.ts` 的
 * `CONFIRMATION_ROLES`），后端认什么就写什么。前端抄一份就会出现「界面上
 * 选了一个岗位，后端说不在词表内」——这类错在结算日极难排查。
 */
import { escapeHtml } from './html.js';

/** 确认记录写接口。 */
export const CONFIRMATION_ENDPOINT = '/api/v1/batches/{batch_no}/confirmations';

/** 结算提交接口。 */
export const SUBMIT_ENDPOINT = '/api/v1/batches/{batch_no}/submit';

/** 撤回本批确认接口（破坏性操作，实时工作台⑥）。 */
export const WITHDRAW_ENDPOINT = '/api/v1/batches/{batch_no}/confirmations/withdraw';

/** 重跑本批接口（破坏性操作，实时工作台⑥）。 */
export const RERUN_ENDPOINT = '/api/v1/batches/{batch_no}/rerun';

/**
 * 确认岗位词表（与后端 `CONFIRMATION_ROLES` 一致）。
 *
 * 顺序 = 界面上的默认顺序：医保办先看、财务科复核。
 */
export const CONFIRM_ROLES = ['医保办对账岗', '财务科结算岗'];

/** 提交按钮的文案（随状态变，不写死在 HTML 里）。 */
export const SUBMIT_LABEL = '提交区域平台';

/**
 * 批次级确认状态 → 提交按钮的可用性与**原因行**。
 *
 * 原因行是这套系统的关键：灰按钮必须解释自己为什么灰。三种情形写三种
 * 话：
 *
 * - 本批没有要人工处置的条目 → 不需要人签字（让财务科给一个干净的批次
 *   签字是白给工作量）；
 * - 都确认齐了 → 可以提交；
 * - 没齐 → **写清还差几条、缺哪个岗位**（示例：12 条差异待确认，其中
 *   3 条缺财务科结算岗确认）。
 *
 * @param {{
 *   pending_count?: number, confirmed_count?: number, unconfirmed_count?: number,
 *   confirmed?: boolean, can_submit?: boolean, missing_roles?: string[],
 *   missing_counts?: Record<string, number>, reason_zh?: string
 * }} confirmation
 * @returns {{can_submit: boolean, disabled: boolean, tone: string, reason: string, missing: string[]}}
 */
export function describeSubmitGate(confirmation) {
  const pending = numberOr(confirmation?.pending_count, 0);
  const confirmedCount = numberOr(confirmation?.confirmed_count, 0);
  const canSubmit = confirmation?.can_submit === true && confirmation?.confirmed === true;

  if (canSubmit) {
    const reason =
      pending === 0
        ? '本批无「有差异 / 不可判定」条目，无需人工确认，可直接提交'
        : `${pending} 条待确认条目已全部完成双人确认，可以提交区域平台`;
    return { can_submit: true, disabled: false, tone: 'ready', reason, missing: [] };
  }

  const missingRoles = Array.isArray(confirmation?.missing_roles)
    ? confirmation.missing_roles.filter((role) => typeof role === 'string' && role !== '')
    : [];
  const counts = isPlainObject(confirmation?.missing_counts) ? confirmation.missing_counts : {};

  const parts = missingRoles.map((role) => {
    const count = numberOr(counts[role], 0);
    return count > 0 ? `${count} 条缺${role}确认` : `缺${role}确认`;
  });
  const detail = parts.length > 0 ? `，其中 ${parts.join('、')}` : '';
  const unconfirmed = numberOr(confirmation?.unconfirmed_count, pending - confirmedCount);
  const reason =
    unconfirmed > 0
      ? `${unconfirmed} 条差异待确认${detail}`
      : `${pending} 条待确认条目未完成双人确认${detail}`;

  return { can_submit: false, disabled: true, tone: 'blocked', reason, missing: missingRoles };
}

/**
 * 提交按钮 → HTML 片段。
 *
 * 禁用态用 `disabled` + `aria-disabled` 两个属性：前者让浏览器不派发点击，
 * 后者让读屏软件念出「不可用」——只写一个，键盘与读屏用户就少了半个信息。
 */
export function renderSubmitButton(state = {}) {
  const disabled = state.disabled === true;
  const loading = state.loading === true;
  const label = typeof state.label === 'string' && state.label !== '' ? state.label : SUBMIT_LABEL;
  const classes = ['btn', 'btn--primary'];
  if (loading) classes.push('is-loading');
  const attrs = [
    `class="${classes.join(' ')}"`,
    'type="button"',
    disabled ? 'disabled' : '',
    disabled ? 'aria-disabled="true"' : '',
    loading ? 'aria-busy="true"' : '',
    'id="submit-settlement"',
  ]
    .filter((part) => part !== '')
    .join(' ');
  const icon = loading ? 'loader-circle' : 'send';
  return [
    `<button ${attrs}>`,
    `<svg class="icon${loading ? ' icon--spin' : ''}" aria-hidden="true"><use href="icons/sprite.svg#icon-${icon}" /></svg>`,
    escapeHtml(label),
    '</button>',
  ].join('');
}

/**
 * 原因行 → HTML 片段。
 *
 * 三种语气：放行（ready）/ 挡住（blocked）/ 没数据（idle）。
 * 语气只改颜色与图标，**文字自带全部信息**——色觉差异的用户读文字就够。
 */
export function renderReasonLine(reason, tone = 'blocked') {
  const text = typeof reason === 'string' && reason !== '' ? reason : '本批还没有需要确认的条目';
  const known = tone === 'ready' || tone === 'blocked' || tone === 'idle';
  const state = known ? tone : 'idle';
  const icon = state === 'ready' ? 'circle-check-big' : state === 'blocked' ? 'info' : 'info';
  return [
    `<p class="reason-line" data-tone="${state}" id="submit-reason">`,
    `<svg class="icon" aria-hidden="true"><use href="icons/sprite.svg#icon-${icon}" /></svg>`,
    `<span class="reason-line__text">${escapeHtml(text)}</span>`,
    '</p>',
  ].join('');
}

/**
 * 逐条确认面板 → HTML 片段（详情抽屉里用）。
 *
 * 面板三件套：**岗位选择**、**确认人署名**、**确认通过 / 驳回**。
 *
 * 「确认人署名」不是装饰：后端把「确认人未署名」判为**不成立**
 * （`assertConfirmationRecord`），署了名才留得住痕。
 *
 * 已确认的岗位在面板上标出来（`已确认` 徽标）——让第二个人看得到「这一条
 * 是不是已经有人签过了」，免得两边同时签、以为对方没签。
 */
export function renderConfirmPanel(detail) {
  const caseId = typeof detail?.case_id === 'string' ? detail.case_id : '';
  const status = String(detail?.confirmation_status ?? 'not_required');
  const confirmation = detail?.confirmation ?? null;
  const confirmedRoles = Array.isArray(confirmation?.confirmed_roles)
    ? confirmation.confirmed_roles
    : [];
  const missingRoles = Array.isArray(confirmation?.missing_roles) ? confirmation.missing_roles : [];

  if (status === 'not_required') {
    return [
      '<section class="confirm" data-case-id="' + escapeHtml(caseId) + '" data-state="not_required">',
      '<h3 class="drawer__subtitle">双人确认</h3>',
      '<p class="confirm__state" data-state="not_required">本条结论无需人工确认（一致 / 命中第十九条）</p>',
      '</section>',
    ].join('');
  }

  const roleOptions = CONFIRM_ROLES.map((role) => {
    const signed = confirmedRoles.includes(role);
    const suffix = signed ? '（已确认）' : missingRoles.includes(role) ? '（待确认）' : '';
    return `<option value="${escapeHtml(role)}">${escapeHtml(role + suffix)}</option>`;
  }).join('');

  const signedBadges = confirmedRoles.length
    ? confirmedRoles
        .map(
          (role) =>
            `<span class="badge badge--match"><svg class="icon" aria-hidden="true"><use href="icons/sprite.svg#icon-circle-check-big" /></svg>${escapeHtml(role)}已确认</span>`,
        )
        .join('')
    : '<span class="badge badge--neutral">尚无人确认</span>';

  const stateText =
    typeof confirmation?.reason_zh === 'string' && confirmation.reason_zh !== ''
      ? confirmation.reason_zh
      : missingRoles.length > 0
        ? `还缺 ${missingRoles.join('、')} 的确认`
        : '等待双人确认';

  return [
    `<section class="confirm" data-case-id="${escapeHtml(caseId)}" data-state="${escapeHtml(status)}">`,
    '<h3 class="drawer__subtitle">双人确认</h3>',
    `<p class="confirm__state" data-state="${escapeHtml(status)}">${escapeHtml(stateText)}</p>`,
    `<div class="confirm__signed">${signedBadges}</div>`,
    '<div class="confirm__form">',
    '<label class="field-select">',
    '<span class="field-select__label">确认岗位</span>',
    `<select class="field" data-confirm-role aria-label="确认岗位">${roleOptions}</select>`,
    '</label>',
    '<label class="field-select">',
    '<span class="field-select__label">确认人署名</span>',
    '<input class="field" type="text" data-confirm-approver placeholder="请输入姓名（未署名不成立）" aria-label="确认人署名" />',
    '</label>',
    '<div class="confirm__actions">',
    '<button class="btn btn--primary btn--sm" type="button" data-confirm-action="approve">确认通过</button>',
    '<button class="btn btn--secondary btn--sm" type="button" data-confirm-action="reject">驳回</button>',
    '</div>',
    '</div>',
    '<p class="confirm__hint">两个岗位必须是两个人；驳回后本条要重新核对，确认记录不会被抹掉。</p>',
    '</section>',
  ].join('');
}

/**
 * 确认请求体。
 *
 * 只带后端认的四项：`case_id` / `role` / `approver` / `approved`。
 * 时间由服务端写——客户端给的时间不可信。
 */
export function buildConfirmationPayload(input) {
  return {
    case_id: typeof input?.case_id === 'string' && input.case_id !== '' ? input.case_id : null,
    role: String(input?.role ?? ''),
    approver: String(input?.approver ?? '').trim(),
    approved: input?.approved === true,
  };
}

/** 拼确认接口路径（批次号与条目编号都要转义）。 */
export function buildConfirmationPath(batchNo) {
  return `/api/v1/batches/${encodeURIComponent(batchNo)}/confirmations`;
}

/** 拼提交接口路径。 */
export function buildSubmitPath(batchNo) {
  return `/api/v1/batches/${encodeURIComponent(batchNo)}/submit`;
}

/** 拼撤回确认接口路径。 */
export function buildWithdrawPath(batchNo) {
  return `/api/v1/batches/${encodeURIComponent(batchNo)}/confirmations/withdraw`;
}

/** 拼重跑接口路径。 */
export function buildRerunPath(batchNo) {
  return `/api/v1/batches/${encodeURIComponent(batchNo)}/rerun`;
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/** 取数字（取不到给 0）。 */
function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** 是不是普通对象。 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
