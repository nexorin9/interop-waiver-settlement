/**
 * 步骤轨迹条（实时工作台② · 主屏主角）。
 *
 * ## 这一层解决什么
 *
 * 结算日医保办最想知道两件事：**这批卡在哪一步**、**卡住的原因是跳过
 * 还是失败**。第二个问题尤其要紧——「跳过」是本批不适用（例如院内侧
 * 收费行没取到，这一步就没法做），「失败」是本批出了问题（要人去处理）。
 * 两者混在一起显示，一批本可提交的结算会被当成出错批次反复重跑。
 *
 * ## 为什么轨迹要「定义顺序 + 已跑轨迹」两份数据合起来看
 *
 * 引擎的轨迹是**只增不改**的：一步跑完才追加一条。所以一份轨迹里看得见
 * 的是**已经跑完的步骤**，还没跑到的步骤根本不在里面。只拿轨迹渲染，
 * 界面上就会少显示「未开始」的那几步，医保办会以为流程只有五步。
 *
 * 另一份数据是流程定义（`GET /api/v1/flow/steps`）：八步的顺序、名称、
 * 能不能被条件跳过。两份合起来才画得出完整的八步：
 *
 * - 定义里有、轨迹里也有 → 这一步跑完了，状态取轨迹的（done / skipped /
 *   failed / timeout）；
 * - 定义里有、轨迹里没有 → 这一步还没跑。运行还在进行时，**第一个**这样
 *   的步骤就是「当前步」（进行中），其余是「未开始」；
 * - 运行已经结束（完成或失败）却没跑到的步骤 → 「未开始」（失败时后续
 *   步骤不再执行，这是事实，不是推断）。
 *
 * ## 状态不靠颜色单独承载
 *
 * 盯屏幕的是护士长和医保办专员，色觉差异、老旧显示器、投影都真实存在。
 * 所以每一步都带**图标 + 状态文字 + 颜色**三重编码，跳过态另有虚线边框
 * ——颜色只是第三重。跳过态与失败态因此「一眼能分开」：图标不同、文字
 * 不同、边框样式也不同。
 *
 * ## 渲染函数为什么导出
 *
 * `mergeTraceSteps` 与 `renderTraceSteps` 是**纯函数**（输入数据，输出
 * HTML 片段），导出后可以被 `tests/web/trace.test.ts` 直接断言，不必为了
 * 测一行文字去起浏览器。真正依赖 DOM 的部分留在 `app.js` 里。
 */
import { escapeHtml } from './html.js';

/**
 * 轨迹条状态词表。
 *
 * 五个业务态：**已完成 / 进行中 / 已跳过 / 失败 / 超时**——外加一个
 * 「未开始」（还没跑到的步骤）。固定词表，不允许自由文本。
 */
export const TRACE_STATES = ['done', 'running', 'skipped', 'failed', 'timeout', 'pending'];

/**
 * 「挂起确认」这一步的步骤 id（流程定义里的）。
 *
 * 只有这一步挂**人工确认**的进度注记——别的步骤挂了不会有「还差几个人签」
 * 这种说法。
 */
export const HUMAN_CONFIRM_STEP_ID = 'human_confirm';

/**
 * 词表外的状态（数据异常的兜底）。
 *
 * 界面上**不猜**：既不显示成「失败」（那是编造事实），也不显示成「未开始」
 * （那会把问题藏起来）。单独一态，写明原始值是什么。
 */
export const TRACE_UNKNOWN_STATE = 'unknown';

/** 状态 → 图标（sprite 里的 symbol id；禁 emoji 当图标）。 */
const ICON_BY_STATE = {
  done: 'circle-check-big',
  running: 'loader-circle',
  skipped: 'circle-minus',
  failed: 'circle-x',
  timeout: 'timer',
  pending: 'circle',
  unknown: 'circle',
};

/** 状态 → 中文说法（第三重编码：颜色之外还能读出状态）。 */
const LABEL_BY_STATE = {
  done: '已完成',
  running: '进行中',
  skipped: '已跳过',
  failed: '失败',
  timeout: '超时',
  pending: '未开始',
  unknown: '状态未知',
};

/**
 * 引擎轨迹的状态 → 轨迹条状态。
 *
 * 引擎的步骤状态词表是 `done / skipped / failed / timeout` 四态
 * （`src/workflow/engine.ts` 的 `STEP_STATUSES`）；「进行中」与「未开始」
 * 是界面自己推出来的（见文件头「两份数据合起来看」）。
 */
const STATE_BY_TRACE_STATUS = {
  done: 'done',
  skipped: 'skipped',
  failed: 'failed',
  timeout: 'timeout',
};

/**
 * 毫秒 → 人话（耗时）。
 *
 * 结算日看的都是秒级；不到 1 秒给毫秒，超过 1 分钟给分秒。
 *
 * 耗时不足 1 毫秒写「不足 1 毫秒」而不是「0 毫秒」——「0 毫秒」看起来像
 * 坏了或者根本没跑，实际只是这一步快得测不出来。
 */
export function formatDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1) return '不足 1 毫秒';
  if (value < 1000) return `${Math.round(value)} 毫秒`;
  if (value < 60000) return `${(value / 1000).toFixed(1)} 秒`;
  const minutes = Math.floor(value / 60000);
  const seconds = Math.round((value % 60000) / 1000);
  return `${minutes} 分 ${seconds} 秒`;
}

/**
 * 用户是否要求减少动效。
 *
 * 结算日用的是院内老显示器，也有人开了系统的「减少动效」。这时候
 * 进度推进不该再动——**该显示的信息一步都不少，只是不要动**。
 *
 * 传 `win` 是为了能测：测试里塞一个假的 `matchMedia` 即可，不必起浏览器。
 */
export function prefersReducedMotion(win) {
  const target = win ?? (typeof window === 'undefined' ? null : window);
  if (!target || typeof target.matchMedia !== 'function') return false;
  try {
    return target.matchMedia('(prefers-reduced-motion: reduce)').matches === true;
  } catch {
    return false;
  }
}

/**
 * 轨迹条视图模型合并：定义顺序 × 已跑轨迹 → 八步的完整视图。
 *
 * @param {{flowSteps?: unknown, trace?: unknown, runStatus?: string|null}} input
 * @returns {Array<{
 *   seq: number, step_id: string, name: string, state: string,
 *   reason: string|null, error_code: string|null, duration_ms: number|null,
 *   raw_status: string|null
 * }>}
 */
export function mergeTraceSteps(input) {
  const flowSteps = Array.isArray(input?.flowSteps) ? input.flowSteps : [];
  const trace = Array.isArray(input?.trace) ? input.trace : [];
  const runStatus = typeof input?.runStatus === 'string' ? input.runStatus : null;
  const confirmation = input?.confirmation ?? null;

  const traced = new Map();
  for (const item of trace) {
    if (item && typeof item.step_id === 'string') traced.set(item.step_id, item);
  }

  // 定义拿不到时退回「只有跑过的步骤」——轨迹条不至于空着，但也别假装
  // 知道还没跑到的步骤有哪些（这属于「不拿推断冒充事实」）。
  const base =
    flowSteps.length > 0
      ? flowSteps.map((step, index) => ({
          seq: Number.isFinite(Number(step?.seq)) ? Number(step.seq) : index + 1,
          step_id: String(step?.step_id ?? ''),
          name: String(step?.name ?? step?.step_id ?? ''),
        }))
      : trace.map((item, index) => ({
          seq: index + 1,
          step_id: String(item?.step_id ?? ''),
          name: String(item?.name ?? item?.step_id ?? ''),
        }));

  const result = [];
  let currentTaken = false;
  for (const step of base) {
    if (step.step_id === '') continue;
    const hit = traced.get(step.step_id);
    let state;
    let reason = null;
    let errorCode = null;
    let durationMs = null;

    if (hit !== undefined) {
      state = STATE_BY_TRACE_STATUS[hit.status] ?? TRACE_UNKNOWN_STATE;
      reason =
        typeof hit.message === 'string' && hit.message !== '' ? hit.message : null;
      errorCode =
        typeof hit.error_code === 'string' && hit.error_code !== '' ? hit.error_code : null;
      durationMs = Number.isFinite(Number(hit.duration_ms)) ? Number(hit.duration_ms) : null;
      if (state === TRACE_UNKNOWN_STATE) {
        reason = `本步状态「${String(hit.status)}」不在固定词表内，界面不猜；原始值保留在本行`;
      }
    } else if (!currentTaken && runStatus === 'running') {
      // 运行还在进行：第一个没有轨迹的步骤就是当前步。
      state = 'running';
      currentTaken = true;
    } else {
      state = 'pending';
    }

    result.push({
      seq: step.seq,
      step_id: step.step_id,
      name: step.name,
      state,
      reason,
      error_code: errorCode,
      duration_ms: durationMs,
      raw_status: hit !== undefined ? String(hit.status) : null,
      note: step.step_id === HUMAN_CONFIRM_STEP_ID ? describeConfirmationNote(confirmation) : null,
    });
  }
  return result;
}

/**
 * 「挂起确认」这一步的进度注记（实时工作台⑤）。
 *
 * 这一步的轨迹只说明「跑过没跑过」，看不出**签了几条、还差几条**——
 * 而结算日卡住的正是这个。注记写「已确认 8 条 · 待确认 4 条（缺财务科结算岗）」，
 * 让轨迹条这一行本身就回答「这批卡在谁那儿」。
 *
 * 没有确认数据时给 null（不写「待确认 0 条」这种没信息量的话）。
 */
function describeConfirmationNote(confirmation) {
  if (confirmation === null || typeof confirmation !== 'object') return null;
  const pending = Number(confirmation.pending_count);
  const confirmedCount = Number(confirmation.confirmed_count);
  if (!Number.isFinite(pending) || !Number.isFinite(confirmedCount)) return null;
  if (pending === 0) return '本批无需人工确认';
  const missing = Array.isArray(confirmation.missing_roles)
    ? confirmation.missing_roles.filter((role) => typeof role === 'string' && role !== '')
    : [];
  const missingText = missing.length > 0 ? `（缺${missing.join('、')}）` : '';
  return `已确认 ${confirmedCount} 条 · 待确认 ${pending - confirmedCount} 条${missingText}`;
}

/**
 * 步骤的「这行写什么」——把状态、耗时、错误码、原因拼成几段。
 *
 * 分开返回而不是直接拼 HTML，是为了让「跳过的步骤显示跳过原因、
 * 不显示失败态」这件事在**结构上**成立：跳过步的错误码恒为 null，
 * 原因行单独占位，不与失败步共用同一段文案。
 */
function describeStep(step) {
  const meta = [];
  if (step.state === 'done') {
    meta.push(formatDuration(step.duration_ms));
  } else if (step.state === 'failed' || step.state === 'timeout') {
    meta.push(formatDuration(step.duration_ms));
  } else if (step.state === 'running') {
    meta.push('进行中');
  } else if (step.state === 'pending') {
    meta.push('未开始');
  } else if (step.state === 'skipped') {
    meta.push('本批不适用');
  } else {
    meta.push('状态未知');
  }

  // 错误码只有失败与超时有（跳过步的错误码恒为 null——跳过不是错误）。
  const errorCode =
    step.state === 'failed' || step.state === 'timeout' ? step.error_code : null;

  // 原因行：跳过步写「为什么跳过」，失败/超时步写「出了什么事」。
  let reason = null;
  if (step.state === 'skipped') {
    reason = step.reason ?? '本步跳过（不是失败）';
  } else if (step.state === 'failed' || step.state === 'timeout') {
    reason = step.reason;
  } else if (step.state === TRACE_UNKNOWN_STATE) {
    reason = step.reason;
  }

  return { meta, errorCode, reason };
}

/**
 * 轨迹条 → HTML 片段。
 *
 * 每一步的骨架固定：
 *
 * ```html
 * <li class="trace__step trace__step--<状态>" data-state="<状态>"
 *     data-step-id="<步骤 id>" data-seq="<步序>">
 *   <span class="trace__node">…图标…</span>
 *   <span class="trace__name">步骤名</span>
 *   <span class="trace__foot">
 *     <span class="trace__state trace__state--<状态>">已完成</span>
 *     <span class="trace__meta">耗时 · 错误码</span>
 *   </span>
 *   <span class="trace__reason">原因行</span>
 * </li>
 * ```
 *
 * 步骤名单独占一行（不与状态徽标挤在一行）——八步并排时，一格只有
 * 八十多像素，名字挤成竖排单字就完全读不出来了。
 *
 * `options.reducedMotion` 为 true 时，每一步标 `data-motion="static"`：
 * 进度推进不过渡、进行中的图标不转。CSS 层还有一道
 * `prefers-reduced-motion` 降级，两层都做才靠得住。
 */
export function renderTraceSteps(steps, options = {}) {
  const reducedMotion = options.reducedMotion === true;
  if (!Array.isArray(steps) || steps.length === 0) return '';

  return steps
    .map((step) => {
      const state = TRACE_STATES.includes(step.state) ? step.state : TRACE_UNKNOWN_STATE;
      const icon = ICON_BY_STATE[state] ?? 'circle';
      const label = LABEL_BY_STATE[state] ?? '状态未知';
      const { meta, errorCode, reason } = describeStep(step);

      const classes = ['trace__step', `trace__step--${state}`];
      // 动效开关（JS 层的一道保险，与 CSS 的 prefers-reduced-motion 叠加）：
      // 用户开了「减少动效」时标 static —— 进度推进不过渡、图标不转。
      const motion = reducedMotion ? 'static' : 'animated';

      const metaParts = [`<span class="trace__meta-text">${escapeHtml(meta.join(' · '))}</span>`];
      if (errorCode !== null) {
        metaParts.push(
          `<span class="trace__code t-mono">${escapeHtml(errorCode)}</span>`,
        );
      }
      // 注记（「已确认 8 条 · 待确认 4 条」）跟耗时并列写在这一行——
      // 轨迹条每一步只有一行的高度，注记不写在这里就没人看见。
      if (typeof step.note === 'string' && step.note !== '') {
        metaParts.push(`<span class="trace__note">${escapeHtml(step.note)}</span>`);
      }

      const reasonHtml =
        reason === null
          ? ''
          : `<span class="trace__reason">${escapeHtml(reason)}</span>`;

      return [
        `<li class="${classes.join(' ')}" data-state="${state}"`,
        ` data-motion="${motion}"`,
        ` data-step-id="${escapeHtml(step.step_id)}" data-seq="${escapeHtml(String(step.seq))}">`,
        '<span class="trace__node" aria-hidden="true">',
        `<svg class="icon"><use href="icons/sprite.svg#icon-${icon}" /></svg>`,
        '</span>',
        `<span class="trace__name" title="${escapeHtml(step.name)}">${escapeHtml(step.name)}</span>`,
        '<span class="trace__foot">',
        `<span class="trace__state trace__state--${state}">${escapeHtml(label)}</span>`,
        `<span class="trace__meta">${metaParts.join('')}</span>`,
        '</span>',
        reasonHtml,
        '</li>',
      ].join('');
    })
    .join('');
}
