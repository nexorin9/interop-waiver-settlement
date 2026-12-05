/**
 * 界面收口机检（实时工作台⑦ · 集成收口）。
 *
 * ## 这一条测什么
 *
 * 前六条工作台任务各自交付了一块界面。拼起来之后容易出的问题不是「某块
 * 坏了」，而是**整体观感塌了**：动效到处跑、某个态只有规则没有实现、数值
 * 列跳字、图标里混进 emoji。这类问题单测看不出来——它们要么散落在多个
 * 文件里，要么只在整页上才成立。
 *
 * 所以这一条做的是**收口体检**，四件事：
 *
 *  1. **动效清单**（机检）：把 `app.css` 里每一个 `@keyframes` 与每一处
 *     `animation` / `transition` 挖出来，列成清单，再按「进场动效 ≤ 三处」
 *     这条纪律逐条核。加载指示器（旋转、骨架呼吸）不算进场动效——它是
 *     「还在算」的反馈，不是装饰。
 *  2. **七态齐备**（机检）：七态不只要有 CSS 规则，还要**接在真实区域
 *     上**——批次列表与核对表两块都要有加载 / 空 / 错三态，提交按钮的禁用
 *     态要带业务原因行。只写在「交互状态样板」区的不算。
 *  3. **数值列等宽**（实跑）：真的渲染一张核对表，金额与序数列必须带
 *     `num` 类（右对齐 + `tabular-nums`）。
 *  4. **视觉证据在位**（机检）：`docs/screenshots/` 里至少两张真实截图
 *     ——与 `cf_ui_ref.py --audit` 的同一条门槛，但写进测试后，跑一次
 *     `npm test` 就知道截图还在不在。
 *
 * ## 为什么不全靠 `cf_ui_ref.py --audit`
 *
 * 那个体检脚本跑的是**通用**规则（裸色值、emoji、焦点样式、降级块、截图
 * 数量）。本文件补的是**这个产品特有**的几条：七态是否接在真实区域、
 * 进场动效到底有几处、数值列是否真的等宽。两边合起来才是完整的收口闸门。
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { LEDGER_COLUMN_SPECS } from '../../src/export/ledger.ts';
import { renderLedgerHead, renderLedgerRows } from '../../src/web/ledger.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const WEB_DIR = join(ROOT, 'src', 'web');
const CSS_PATH = join(WEB_DIR, 'styles', 'app.css');
const HTML_PATH = join(WEB_DIR, 'index.html');
const TOKENS_PATH = join(ROOT, 'design-system', 'default', 'tokens.css');
const SHOTS_DIR = join(ROOT, 'docs', 'screenshots');

const read = (path: string): string => readFileSync(path, 'utf8');

const css = read(CSS_PATH);
const html = read(HTML_PATH);
const tokens = read(TOKENS_PATH);

/* ------------------------------------------------------------------ *
 * 动效清单
 * ------------------------------------------------------------------ */

/** `app.css` 里定义的每一个 keyframes 名。 */
const KEYFRAMES = [...css.matchAll(/@keyframes\s+([a-z0-9-]+)/g)].map((m) => m[1]!);

/** 每一处 `animation:` 声明（去掉尾部分号）。 */
const ANIMATIONS = [...css.matchAll(/animation:\s*([^;]+);/g)].map((m) => m[1]!.trim());

/** 每一处 `transition:` 声明。 */
const TRANSITIONS = [...css.matchAll(/transition:\s*([^;]+);/g)].map((m) => m[1]!.trim());

/**
 * 进场动效的**位置**清单。
 *
 * 「三处」说的是三处**位置**，不是三个 keyframes——面板的进场与出场是同一
 * 处位置（两个 keyframes）。每一处写清「谁用」，后面逐条核对。
 */
const ENTRANCE_PLACES: ReadonlyArray<{ place: string; keyframes: readonly string[] }> = [
  { place: '面板进出（右侧条目详情抽屉）', keyframes: ['drawer-in', 'drawer-out'] },
  { place: '浮层进场（操作反馈 toast + 二次确认对话框）', keyframes: ['overlay-in'] },
  { place: '视图切换（换批次）', keyframes: ['view-switch'] },
];

/**
 * 加载指示器：不是进场动效，是「还在算」的反馈。
 *
 * 归到这一类的理由写死在这里，免得以后有人拿「动效要少」当理由把加载态
 * 的转圈删了——那会让「还在跑」和「卡死了」长得一模一样。
 */
const LOADING_INDICATORS = ['spin', 'pulse'];

/** 进场动效允许用到的 keyframes 全集。 */
const ENTRANCE_KEYFRAMES = new Set(ENTRANCE_PLACES.flatMap((place) => [...place.keyframes]));

describe('界面收口 · 动效清单', () => {
  it('每个 animation 都指向真实存在的 keyframes（不写空气动画名）', () => {
    const used = new Set<string>();
    for (const declaration of ANIMATIONS) {
      // `animation: <name> <duration> <easing> <fill>`；第一个词是名字，
      // `none` 是「不动」。
      const name = declaration.split(/\s+/)[0]!;
      if (name === 'none' || name === 'inherit' || name === 'initial') continue;
      used.add(name);
    }
    const missing = [...used].filter((name) => !KEYFRAMES.includes(name));
    assert.deepEqual(missing, [], `引用了不存在的 keyframes：${missing.join('、')}`);
  });

  it('进场动效只有三处，其余是加载指示器', () => {
    const used = new Set<string>();
    for (const declaration of ANIMATIONS) {
      const name = declaration.split(/\s+/)[0]!;
      if (name === 'none' || name === 'inherit' || name === 'initial') continue;
      used.add(name);
    }

    // 用到的 keyframes 只能是「进场三处」或「加载指示器」两类。
    const allowed = new Set([...ENTRANCE_KEYFRAMES, ...LOADING_INDICATORS]);
    const unexpected = [...used].filter((name) => !allowed.has(name));
    assert.deepEqual(
      unexpected,
      [],
      `出现了计划外的动效：${unexpected.join('、')}（进场三处与加载指示器之外都不许有）`,
    );

    // 进场位置恰好三处。
    assert.equal(ENTRANCE_PLACES.length, 3, '进场动效的位置必须是三处');
    for (const place of ENTRANCE_PLACES) {
      for (const keyframe of place.keyframes) {
        assert.ok(used.has(keyframe), `进场动效「${place.place}」的 ${keyframe} 没有被用上`);
      }
    }

    // 加载指示器也真的在用（否则这一类是多余的）。
    for (const indicator of LOADING_INDICATORS) {
      assert.ok(used.has(indicator), `加载指示器 ${indicator} 没有被用上`);
    }
  });

  it('toast 与对话框共用一个浮层进场 keyframes（不各写一套）', () => {
    const overlayUses = ANIMATIONS.filter((declaration) => declaration.startsWith('overlay-in'));
    assert.equal(overlayUses.length, 2, '浮层进场应正好两处（toast + 对话框）');
    assert.ok(css.includes('.toast'), 'toast 样式没了');
    assert.ok(css.includes('.dialog'), '对话框样式没了');
    // 不许再出现旧的分开写法。
    assert.ok(!css.includes('toast-in'), 'toast 仍在用独立的 toast-in');
    assert.ok(!css.includes('dialog-in'), '对话框仍在用独立的 dialog-in');
  });

  it('动画与过渡的时长一律走令牌（不写死 240ms / 1.2s）', () => {
    const durationPattern = /(\d*\.?\d+)(ms|s)\b/;
    for (const declaration of [...ANIMATIONS, ...TRANSITIONS]) {
      // `animation: none` 与 `transition: background var(--dur-2)` 这类不含
      // 裸时长的声明直接放过。
      const bare = declaration.match(durationPattern);
      if (bare === null) continue;
      assert.fail(`动效时长写死了：${declaration}`);
    }
  });

  it('减少动效偏好下：加载指示器与三处进场动效全关', () => {
    // tokens.css 里四档时长归零 + 全局把动画时长压到 0.01ms。
    assert.match(tokens, /@media \(prefers-reduced-motion: reduce\)/);
    assert.match(tokens, /--dur-1:\s*0ms/);
    assert.match(tokens, /--dur-4:\s*0ms/);
    assert.match(tokens, /animation-duration:\s*0\.01ms\s*!important/);

    // app.css 里再把一次性动效显式关掉（覆盖令牌之外的场景）。
    const blocks = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/g)];
    assert.ok(blocks.length >= 2, 'app.css 里应有降级块');
    const reduced = blocks.map((block) => block[1]!).join('\n');
    assert.match(reduced, /animation:\s*none/);

    // 三处进场动效各自的宿主，都要在降级块里点名。
    const hosts = [
      ['.toast', '浮层进场（toast）'],
      ['.dialog', '浮层进场（对话框）'],
      ['.workspace.is-switching .card', '视图切换'],
      ['.icon--spin', '加载指示器（旋转）'],
      ['.skeleton', '加载指示器（骨架呼吸）'],
    ];
    for (const [selector, label] of hosts) {
      assert.ok(reduced.includes(selector), `降级块里没有点名 ${label}（${selector}）`);
    }
  });
});

/* ------------------------------------------------------------------ *
 * 七态齐备（接在真实区域上）
 * ------------------------------------------------------------------ */

describe('界面收口 · 七态齐备（真实区域，不是样板区）', () => {
  const sevenStates: ReadonlyArray<[string, RegExp]> = [
    ['默认', /\.btn\s*\{/],
    ['悬停', /\.btn:hover/],
    ['按下', /\.btn:active/],
    ['焦点可见', /\.btn:focus-visible/],
    ['禁用', /\.btn:disabled/],
    ['加载', /\.btn\.is-loading/],
    ['空态', /\.empty-state\s*\{/],
    ['错态', /\.error-state\s*\{/],
  ];

  for (const [name, pattern] of sevenStates) {
    it(`样式里有「${name}」态的规则`, () => {
      assert.match(css, pattern);
    });
  }

  it('加载 / 空 / 错三态在批次列表与核对表两块真实区域都挂着', () => {
    for (const id of [
      'batch-loading',
      'batch-empty',
      'batch-error',
      'ledger-loading',
      'ledger-empty',
      'ledger-error',
    ]) {
      assert.ok(html.includes(`id="${id}"`), `页面缺少 ${id} 三态挂点`);
    }
    // 三态块都带 data-state 标记（脚本按它切换）。
    for (const state of ['loading', 'empty', 'error']) {
      assert.ok(
        html.includes(`data-state="${state}"`),
        `页面缺少 data-state="${state}" 的状态块`,
      );
    }
  });

  it('三态是真接在界面上的（脚本会按状态切换，不是摆着的装饰块）', () => {
    const js = read(join(WEB_DIR, 'app.js'));
    for (const id of [
      'batch-loading',
      'batch-empty',
      'batch-error',
      'ledger-loading',
      'ledger-empty',
      'ledger-error',
    ]) {
      assert.ok(js.includes(id), `app.js 里没有引用 ${id}（三态没接上）`);
    }
  });

  it('禁用是业务态：提交按钮禁用时下方写明原因行', () => {
    assert.match(html, /id="submit-settlement"/);
    assert.match(html, /id="submit-reason"/);
    assert.match(html, /class="reason-line"/);
    // 脚本会重画按钮与原因行（不是页面里写死一句）。
    const js = read(join(WEB_DIR, 'app.js'));
    assert.ok(js.includes('submit-reason'), 'app.js 里没有重画原因行');
    assert.ok(js.includes('submit-settlement'), 'app.js 里没有重画提交按钮');
  });

  it('空态与错态都给出下一步动作（不是一句「暂无数据」）', () => {
    // 空态：写明把文件投进哪个目录。
    assert.match(html, /inbox\/waiver/);
    // 错态：给「重新取数」按钮。
    assert.match(html, /id="batch-retry"/);
    assert.match(html, /id="ledger-retry"/);
  });
});

/* ------------------------------------------------------------------ *
 * 数值列等宽
 * ------------------------------------------------------------------ */

describe('界面收口 · 数值列等宽右对齐', () => {
  it('核对表的金额列与序列带 num 类（渲染层实跑）', () => {
    const columns = LEDGER_COLUMN_SPECS.map((column) => ({
      key: column.key,
      header: column.header,
      kind: column.kind,
    }));
    const rows = [
      {
        case_id: 'CASE-L0001',
        source_line_no: 4,
        verdict: 'consistent' as const,
        cells: Object.fromEntries(columns.map((column) => [column.key, '1,234.50'])),
      },
    ];

    const head = renderLedgerHead(columns);
    const body = renderLedgerRows(rows, columns);

    const numericColumns = columns.filter(
      (column) => column.kind === 'amount' || column.kind === 'integer',
    );
    assert.ok(numericColumns.length >= 3, '核对表应有数值列');
    for (const column of numericColumns) {
      assert.match(head, new RegExp(`class="num[^"]*"`), `表头 ${column.key} 缺 num 类`);
    }
    assert.match(body, /class="num/, '数据行的数值列缺 num 类');
    assert.match(body, /t-number/, '数据行的数值列缺 t-number（等宽数字）');

    // 样式侧：num 类右对齐 + 等宽数字。
    assert.match(css, /\.num\s*\{[^}]*text-align:\s*right/);
    assert.match(css, /font-variant-numeric:\s*tabular-nums/);
    // 令牌侧也有一份等宽数字类。
    assert.match(tokens, /\.t-number\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
  });
});

/* ------------------------------------------------------------------ *
 * 全量 web 目录：无 emoji / 无裸色值 / 无裸字号
 * ------------------------------------------------------------------ */

describe('界面收口 · 全量 web 文件的静态体检', () => {
  const HEX_RE = /#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g;
  const PX_FONT_RE = /font-size\s*:\s*[^;]*?\d+px/g;
  /**
   * 装饰性符号区段才算 emoji。
   *
   * **箭头（U+2190–21FF）不算**：中文技术文档里「输入 → 输出」是正常标点，
   * 把它当 emoji 报，会逼着人把说明文字改成 ASCII——那是把体检做坏了。
   * （与 `cf_ui_ref.py --audit` 的口径一致。）
   */
  const EMOJI_RE =
    /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}\u{2B00}-\u{2BFF}]/gu;

  /** web 目录下参与体检的文本文件（图标目录里的 SVG 另算）。 */
  function collectFiles(): Array<{ path: string; text: string }> {
    const files: Array<{ path: string; text: string }> = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
          if (entry === 'icons') continue;
          walk(full);
          continue;
        }
        if (!/\.(js|html|css)$/.test(entry)) continue;
        files.push({ path: full, text: readFileSync(full, 'utf8') });
      }
    };
    walk(WEB_DIR);
    return files;
  }

  it('没有任何文件拿 emoji 当图标', () => {
    const hits = collectFiles()
      .map((file) => ({ path: file.path, count: (file.text.match(EMOJI_RE) ?? []).length }))
      .filter((file) => file.count > 0);
    assert.deepEqual(hits, [], `文件里出现 emoji：${hits.map((f) => f.path).join('、')}`);
  });

  it('没有裸色值、没有 px 字号', () => {
    for (const file of collectFiles()) {
      const hex = file.text.match(HEX_RE) ?? [];
      const pxFont = file.text.match(PX_FONT_RE) ?? [];
      assert.equal(hex.length, 0, `${file.path} 出现裸色值 ${hex.length} 处`);
      assert.equal(pxFont.length, 0, `${file.path} 出现 px 字号 ${pxFont.length} 处`);
    }
  });

  it('引用到的令牌都在 tokens.css 里真实存在', () => {
    const defined = new Set([...tokens.matchAll(/^\s*(--[a-z0-9-]+)\s*:/gm)].map((m) => m[1]!));
    const used = new Set([...css.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((m) => m[1]!));
    const missing = [...used].filter((name) => !defined.has(name));
    assert.deepEqual(missing, [], `引用了不存在的令牌：${missing.join('、')}`);
  });
});

/* ------------------------------------------------------------------ *
 * 视觉证据在位
 * ------------------------------------------------------------------ */

describe('界面收口 · 视觉证据', () => {
  it('docs/screenshots/ 至少两张真实截图（与 UI 体检同一条门槛）', () => {
    let shots: string[] = [];
    try {
      shots = readdirSync(SHOTS_DIR).filter((name) => /\.(png|jpe?g|webp)$/i.test(name));
    } catch {
      shots = [];
    }
    assert.ok(
      shots.length >= 2,
      `docs/screenshots/ 只有 ${shots.length} 张截图（要求 ≥2）：一张主屏有数据、一张空态或错态`,
    );
  });
});
