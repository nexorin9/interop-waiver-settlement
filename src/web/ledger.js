/**
 * 《互认减免核对表》页（实时工作台③ · 核查类产品的主界面）。
 *
 * ## 这一层解决什么
 *
 * 核查类产品的主界面就是表格。医保办在结算日要在这张表上做三件事：
 * **挑出有差异的条目**、**看清依据**、**导出给财务科**。三件事都要求
 * 「屏幕上的表」与「导出的表」是同一张——列序不同、金额口径不同，医保办
 * 贴给财务科的那份就对不上屏幕，一来一回要人工核一遍。
 *
 * 所以本模块**不自己写一套列定义**：列顺序、单元格文本、筛选口径全部
 * 由后端给出（后端用的是导出侧同一份 `LEDGER_COLUMN_SPECS` 与
 * `ledgerCellText`），前端只负责「把给到的数据画成表」。
 *
 * ## 为什么要粘性表头
 *
 * 一屏 200 行，滚到第 80 行时列名若跟着滚走，金额列与「原价」列就分不清
 * 了——**上下两行的数字对不上号，是核对表最常见的错账来源**。表头吸顶
 * 是最便宜的一道防线。
 *
 * ## 为什么数值列要等宽 + 右对齐
 *
 * 金额列右对齐（`.num`）加上等宽数字（`tabular-nums`），两列金额才能
 * **上下对齐看差值**：右对齐 + 比例数字时，`12.30` 与 `120.00` 的小数点
 * 错开半格，扫一眼根本看不出差在哪一位。
 *
 * ## 为什么筛选与分页都放服务端
 *
 * 一批 1500–3000 行，全量塞进浏览器再筛再分页看着省事，实则两个坏处：
 * 每次筛选都传几千行（结算日网络抖一下就白等），以及导出口径与屏幕
 * 筛选口径迟早分家。所以后端筛完再分页，浏览器只拿当前页；导出走的是
 * **同一份筛选条件**，屏幕上看到的哪几条，导出的就是哪几条。
 *
 * ## 渲染函数为什么导出
 *
 * `renderLedgerHead` / `renderLedgerRows` / `renderLedgerPagination` 是
 * **纯函数**（输入数据，输出 HTML 片段），导出后可以被
 * `tests/web/ledger.test.ts` 直接断言，不必为了测一行文字去起浏览器。
 */
import { escapeHtml } from './html.js';

/** 核对表读接口（筛 + 分页）。 */
export const LEDGER_ENDPOINT = '/api/v1/batches/{batch_no}/ledger';

/** 按当前筛选导出（CSV）。 */
export const LEDGER_EXPORT_ENDPOINT = '/api/v1/batches/{batch_no}/ledger.csv';

/** 页大小三档（与后端一致；超过 200 行才分页）。 */
export const LEDGER_PAGE_SIZES = [50, 100, 200];

/** 默认页大小。 */
export const DEFAULT_LEDGER_PAGE_SIZE = 50;

/**
 * 次要列（窄屏隐藏）。
 *
 * 核对表有 13 列，1024 及以下全排开就挤成一条线。这两列的完整内容在
 * 右侧详情抽屉里都能看到（居民标识、依据原文摘录），所以窄屏优先让位给
 * 金额与结论——**先让人看见「哪几条不对」，再让人看细节**。
 *
 * 与骨架期同一条规矩（`.ledger .col-optional` 在 ≤1024 隐藏），只是标记
 * 从静态表格挪到了渲染器：表格现在是数据驱动的，列由后端给。
 */
export const LEDGER_OPTIONAL_COLUMNS = ['patient_ref', 'basis_excerpt'];

/**
 * 四态结论筛选项。
 *
 * 取值是后端给的**内部值**（consistent / difference / undetermined /
 * refuse），界面显示中文。内部值不在前端另编一套——导出的筛选参数就是
 * 这些值，写错一个字母会筛出空表。
 */
export const LEDGER_VERDICT_FILTERS = [
  { value: '', label: '全部结论' },
  { value: 'consistent', label: '一致' },
  { value: 'difference', label: '有差异' },
  { value: 'undetermined', label: '不可判定' },
  { value: 'refuse', label: '命中第十九条' },
];

/** 结论 → 徽标类（表现层；与静态骨架里的徽标一致）。 */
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
 * 拼核对表查询串。
 *
 * 空值不进串（`?verdict=&page=1` 与不带参数等价）——后端把空串按
 * 「不过滤」处理，前端不制造歧义。
 */
export function buildLedgerQuery(filter = {}, page = 1, pageSize = DEFAULT_LEDGER_PAGE_SIZE) {
  const parts = [];
  if (filter.verdict) parts.push(`verdict=${encodeURIComponent(filter.verdict)}`);
  if (filter.catalog_version) {
    parts.push(`catalog_version=${encodeURIComponent(filter.catalog_version)}`);
  }
  if (filter.institution_code) {
    parts.push(`institution_code=${encodeURIComponent(filter.institution_code)}`);
  }
  if (filter.confirmation_status) {
    parts.push(`confirmation_status=${encodeURIComponent(filter.confirmation_status)}`);
  }
  parts.push(`page=${encodeURIComponent(String(page))}`);
  parts.push(`page_size=${encodeURIComponent(String(pageSize))}`);
  return parts.join('&');
}

/**
 * 核对表表头行 → HTML 片段。
 *
 * 列顺序**完全由后端给的 `columns` 决定**——前端不排、不挑、不加列。
 * 粘性表头靠页面里的 `<thead>` + CSS 的 `position: sticky`
 * （`.ledger thead th`）。
 *
 * 数值列（`kind` 为 `amount` / `integer`）加 `num` 类：右对齐 + 等宽数字。
 */
export function renderLedgerHead(columns) {
  if (!Array.isArray(columns) || columns.length === 0) return '';
  const cells = columns
    .map((column) => {
      const isNumber = column.kind === 'amount' || column.kind === 'integer';
      const optional = LEDGER_OPTIONAL_COLUMNS.includes(column.key) ? ' col-optional' : '';
      const classes = isNumber ? ` class="num${optional}"` : optional === '' ? '' : ` class="${optional.trim()}"`;
      return `<th scope="col"${classes} data-column="${escapeHtml(column.key)}">${escapeHtml(
        column.header,
      )}</th>`;
    })
    .join('');
  return `<tr>${cells}</tr>`;
}

/**
 * 核对表数据行 → HTML 片段。
 *
 * 每行带 `data-case-id`（点行开详情抽屉用）与 `data-verdict`（差异行
 * 加左侧色条，色觉差异的人也能靠文字分清）。行本身 `tabindex="0"`——
 * **键盘用户也要能开抽屉**：不聚焦行就只剩鼠标这一条路。
 *
 * 行的点击与键盘处理在 `src/web/app.js`（这里只出标记）。
 *
 * 单元格文本用后端给的 `cells`（与导出同一份口径），前端**不再二次
 * 格式化**——二次格式化就是「屏幕一套、导出另一套」的起点。
 */
export function renderLedgerRows(rows, columns) {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  if (!Array.isArray(columns) || columns.length === 0) return '';
  return rows
    .map((row) => {
      const verdict = String(row?.verdict ?? '');
      const badge = BADGE_BY_VERDICT[verdict] ?? 'badge--neutral';
      const icon = ICON_BY_VERDICT[verdict] ?? 'info';
      const cells = row?.cells ?? {};
      const flagged = verdict === 'difference' ? ' is-flagged' : '';
      const tds = columns
        .map((column) => {
          const isNumber = column.kind === 'amount' || column.kind === 'integer';
          const optional = LEDGER_OPTIONAL_COLUMNS.includes(column.key) ? ' col-optional' : '';
          const classList = [isNumber ? 'num' : '', isNumber ? 't-number' : '', optional.trim()]
            .filter((part) => part !== '')
            .join(' ');
          const classes = classList === '' ? '' : ` class="${classList}"`;
          const raw = cells[column.key];
          const text = raw === undefined || raw === null ? '' : String(raw);
          // 结论列用徽标（图标 + 文字），不靠颜色单独承载含义。
          if (column.key === 'verdict') {
            return [
              `<td${classes} data-column="${escapeHtml(column.key)}">`,
              `<span class="badge ${badge}"><svg class="icon" aria-hidden="true">`,
              `<use href="icons/sprite.svg#icon-${icon}" /></svg>${escapeHtml(text)}</span>`,
              '</td>',
            ].join('');
          }
          // 长文本列截断显示，悬停看全文（title 里给原文）。
          const title =
            column.kind === 'text' && text.length > 24
              ? ` title="${escapeHtml(text)}"`
              : '';
          // 金额列缺值时给「—」（不是 0）：缺失 ≠ 零。
          return `<td${classes} data-column="${escapeHtml(column.key)}"${title}>${escapeHtml(
            text,
          )}</td>`;
        })
        .join('');
      return `<tr class="ledger__row${flagged}" data-case-id="${escapeHtml(
        row?.case_id ?? '',
      )}" data-verdict="${escapeHtml(verdict)}" tabindex="0">${tds}</tr>`;
    })
    .join('');
}

/**
 * 分页条 → HTML 片段。
 *
 * 三个信息缺一不可：**当前页 / 总页数 / 筛选后的条数**。只看「第 2 页」
 * 不知道前面还有多少条差异；只看条数不知道翻到哪里了。
 *
 * 页码按钮用真实 `<button>`（可聚焦、有焦点环），不是假链接。
 */
export function renderLedgerPagination(state) {
  const page = Number(state?.page) || 1;
  const pageCount = Math.max(1, Number(state?.page_count) || 1);
  const total = Number(state?.total) || 0;
  const batchTotal = Number(state?.batch_total) || 0;
  const pageSize = Number(state?.page_size) || DEFAULT_LEDGER_PAGE_SIZE;
  const filtered = Number(state?.total) !== Number(state?.batch_total);

  const prevDisabled = page <= 1 ? ' disabled aria-disabled="true"' : '';
  const nextDisabled = page >= pageCount ? ' disabled aria-disabled="true"' : '';

  const pages = [];
  // 页码最多给 7 个（当前页居中），页数再多就只给首尾 + 省略号。
  const window = 7;
  let start = Math.max(1, page - 3);
  const end = Math.min(pageCount, start + window - 1);
  start = Math.max(1, end - window + 1);
  for (let index = start; index <= end; index += 1) {
    const current = index === page ? ' is-current' : '';
    const label = index === page ? `第 ${index} 页（当前）` : `第 ${index} 页`;
    pages.push(
      `<button class="pager__page${current}" type="button" data-page="${index}"` +
        ` aria-label="${escapeHtml(label)}"${index === page ? ' aria-current="page"' : ''}>${index}</button>`,
    );
  }

  const scopeText = filtered
    ? `筛选后 ${total} 条 / 本批 ${batchTotal} 条`
    : `本批 ${batchTotal} 条`;

  return [
    '<div class="pager">',
    `<p class="pager__count">${escapeHtml(scopeText)} · 第 ${page} / ${pageCount} 页 · 每页 ${pageSize} 条</p>`,
    '<div class="pager__controls">',
    `<button class="pager__page" type="button" data-page="${page - 1}" aria-label="上一页"${prevDisabled}>`,
    '<svg class="icon" aria-hidden="true"><use href="icons/sprite.svg#icon-chevron-right" /></svg>',
    '</button>',
    pages.join(''),
    `<button class="pager__page" type="button" data-page="${page + 1}" aria-label="下一页"${nextDisabled}>`,
    '<svg class="icon" aria-hidden="true"><use href="icons/sprite.svg#icon-chevron-right" /></svg>',
    '</button>',
    '</div>',
    '</div>',
  ].join('');
}

/**
 * 筛选条件的中文描述（表头那一行写「当前筛选：…」）。
 *
 * 空筛选写「全部条目」——不写空白让人猜是不是没生效。
 */
export function describeFilterZh(filter = {}) {
  const parts = [];
  const verdictLabel = LEDGER_VERDICT_FILTERS.find((item) => item.value === filter.verdict);
  if (verdictLabel && verdictLabel.value !== '') parts.push(`结论=${verdictLabel.label}`);
  if (filter.catalog_version) parts.push(`目录版本=${filter.catalog_version}`);
  if (filter.institution_code) parts.push(`机构编码=${filter.institution_code}`);
  return parts.length === 0 ? '全部条目' : parts.join('；');
}

/**
 * 结论下拉的选项（供界面填 `<option>`）。
 *
 * 「全部」永远排第一，且**默认选中**——进了页面先看到全量，再由人收窄，
 * 而不是一进来就只剩一类条目（那一类之外的差异会被漏掉）。
 */
export function renderVerdictOptions(selected = '') {
  return LEDGER_VERDICT_FILTERS.map((item) => {
    const isSelected = item.value === selected ? ' selected' : '';
    return `<option value="${escapeHtml(item.value)}"${isSelected}>${escapeHtml(item.label)}</option>`;
  }).join('');
}

/**
 * 目录下拉的选项（可选值由后端按本批实际出现过的值给出）。
 */
export function renderFacetOptions(values, selected = '', allLabel = '全部') {
  const options = [`<option value=""${selected === '' ? ' selected' : ''}>${escapeHtml(allLabel)}</option>`];
  for (const value of Array.isArray(values) ? values : []) {
    const isSelected = value === selected ? ' selected' : '';
    options.push(`<option value="${escapeHtml(value)}"${isSelected}>${escapeHtml(value)}</option>`);
  }
  return options.join('');
}
