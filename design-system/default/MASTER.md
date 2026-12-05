# 设计系统主文件 · 检查检验互认减免结算系统

> **真源**：`design-system/default/tokens.css`（与 `tokens.json` 同源）。
> **硬约束**：`uis/UI_BASELINE.md` —— 冲突时以基线为准。
> **选型依据**：`docs/ui-stack.md`（研究期六项决策）。
> **体检**：`python3 cf_ui_ref.py --audit .`

**LOGIC**：写任何一个页面前，先看 `design-system/pages/[page-name].md`；该文件存在则其规则覆盖本文件，不存在则严格按本文件执行。

---

## 0. 已否决的自动生成主题（留痕，不静默覆盖）

`cf_ui_ref.py --design-system` 自动产出的主题被标记为 **"Recipe & Cooking App" / 落地页**：主色 `#2563EB`、强调橙 `#EA580C`、底 `#F8FAFC`、字体 Outfit + Work Sans（**需联网加载 Google Fonts**）、页面范式为「Hero + Features + CTA」、动效为 GSAP 交错入场。

**否决理由（四条，均可核）**：

1. **品类不符** —— 本产品是核查类中后台工作台，主界面是《互认减免核对表》，不是消费级落地页；落地页范式（Hero / 交错入场 / 卡片 hover 位移）在密排金额表格上不可用。
2. **违反 UI_BASELINE 第四节** —— 主色应取机构识别色（深青或深蓝），且「不要给主色配大面积背景」；`#F8FAFC` + 大面积蓝底与「页面底 `#F7F8F8`、卡片靠 hairline 分层」冲突。
3. **违反 UI_BASELINE 第二节** —— Outfit / Work Sans 为拉丁展示体，且 `@import url('https://fonts.googleapis.com/...')` 要求联网；院内网通常出不去，中文必须落系统栈。
4. **违反 UI_BASELINE 第五、六节** —— 卡片 hover `translateY(-2px)` + `transition: all 200ms` 属于「布局位移型悬停」，本产品表格行悬停只改背景色；动效只允许四档令牌且不超过三处。

**处置**：保留 `design-system/` 目录结构与令牌命名，**按 `UI_BASELINE.md` 逐项改写**；改写后的 `tokens.css` / `tokens.json` / 本文件 / `docs/DESIGN.md` 一并落入项目子目录，以项目子目录副本为唯一真源。

---

## 1. 三条不可谈判

1. **令牌先行** —— 颜色、字号、间距、圆角、阴影、动效时长一律 `var(--*)`；源码中允许的裸值只有 `0`、`1px`、`100%`。
2. **一屏一个主角** —— 主屏唯一主角是**步骤轨迹条**；《互认减免核对表》密度最高但视觉权重次之；「提交区域平台」是全屏**唯一**主按钮。
3. **七态齐备** —— 默认 / 悬停 / 按下 / 焦点可见 / 禁用 / 加载 / 空与错。禁用态是**业务态**：差异未确认时提交按钮禁用，原因写在按钮下方一行（不是 tooltip）。

---

## 2. 色彩

### 2.1 中性层（先建中性层，再谈主色）

| 角色 | 令牌 | 值 | 说明 |
|---|---|---|---|
| 页面底 | `--color-bg-page` | `#F7F8F8` | 比纯白柔和，长时间看不刺眼 |
| 卡片底 | `--color-bg-card` | `#FFFFFF` | 靠 hairline 与轻阴影分层 |
| 次级面 | `--color-bg-subtle` | `#F1F3F5` | 表头、抽屉底、骨架块 |
| 行悬停 | `--color-bg-hover` | `#EDF0F2` | 只改背景色，不位移 |
| 选中行 | `--color-bg-selected` | `#E3F2F0` | 与悬停可区分 |
| 分隔线 | `--color-border` | `#E3E7EA` | 1px |
| 强分隔 | `--color-border-strong` | `#C9D0D6` | 表头下沿、抽屉边缘 |
| 主文字 | `--color-text-primary` | `#1A1F24` | 不用纯黑 |
| 次要文字 | `--color-text-secondary` | `#5B6670` | 说明、时间、来源 |
| 占位文字 | `--color-text-placeholder` | `#98A2AC` | **仅** placeholder 与禁用态 |

### 2.2 主色（一个）

`--color-primary: #0F766E`（深青绿，机构识别色系）。只用于主按钮、选中态、焦点环、关键数据。hover `#0B5F59`，active `#094A45`，浅底 `#E3F2F0`。

### 2.3 语义四色（状态专用，不得挪作装饰）

| 语义 | 令牌 | 值 | 本产品场景 |
|---|---|---|---|
| 成功 | `--color-success` | `#067647` | 判定「一致」、步骤「已完成」、批次「已回执」 |
| 警告 | `--color-warning` | `#B54708` | 判定「有差异」（待双人确认）、步骤「超时」、批次「挂起待确认」 |
| 危险 | `--color-danger` | `#B42318` | 提交被拒、凭据失效、步骤「失败」、批次「失败」 |
| 提示 | `--color-info` | `#175CD3` | 判定「命中第十九条」、目录版本说明 |

**不新增第 5 个语义色**：「不可判定」用中性 `--color-text-secondary` + 「未判定」文字标签 + 灰度图标表达。

### 2.4 状态色映射（颜色不单独承载含义）

| 业务维度 | 状态词表 | 取色 |
|---|---|---|
| 四态判定 | 一致 / 有差异 / 不可判定 / 命中第十九条 | success / warning / 中性 / info |
| 步骤轨迹五态 | done / running / skipped / failed / timeout | success / primary / 中性虚线 / danger / warning |
| 批次状态 | pending / running / held / submitted / receipted / archived / failed | 中性 / primary / warning / info / success / 中性 / danger |

**每处状态徽标一律「图标 + 文字标签 + 颜色」三重编码**（WCAG 1.4.1）；灰度打印或色觉障碍下靠图标与文字区分。

### 2.5 对比度自检

`#0F766E` 上白字 5.5:1 · `#B54708` 上白字 5.4:1 · `#067647` 上白字 5.7:1 · `#B42318` 上白字 6.5:1 · `#175CD3` 上白字 6.0:1 · `#5B6670` 上白底 5.9:1 —— 均 ≥ 4.5:1；焦点环 `#0F766E` 对页面底 `#F7F8F8` 为 5.1:1（≥ 3:1，WCAG 1.4.11）。

---

## 3. 字体与排版

```css
--font-sans: -apple-system, BlinkMacSystemFont, "PingFang SC",
             "HarmonyOS Sans SC", "Source Han Sans SC", "Microsoft YaHei",
             system-ui, sans-serif;
--font-mono: ui-monospace, "SF Mono", Menlo, Consolas, "Courier New", monospace;
```

- **不引 CDN 字体**，不引需要联网加载的中文字体。
- 字号阶梯（基数 14，Web 端写 rem）：`--text-2xs` 11 / `--text-xs` 12 / `--text-sm` 13 / `--text-base` 14 / `--text-lg` 16 / `--text-xl` 20 / `--text-2xl` 26 / `--text-3xl` 32。
- 行高：标题 1.25、正文 1.5、表格 1.35、数字卡片 1.1。字重只用 400 / 500 / 600。
- **数值列一律 `font-variant-numeric: tabular-nums` + 右对齐**（工具类 `.t-number`）；批次号 / 幂等键 / 回执号 / 目录版本号用 `.t-mono` 便于逐位比对。
- 正文不小于 12px；不用全大写或加宽字距做强调。

---

## 4. 间距与栅格

4 为基数、8 为主格：`--space-1` 4 / `--space-2` 8 / `--space-3` 12 / `--space-4` 16 / `--space-5` 20 / `--space-6` 24 / `--space-8` 32 / `--space-10` 40。

布局：左侧栏 240px 固定，内容区自适应，最大宽 1280px 居中；详情抽屉 360px。
表格：表头 40px，行高 36px（紧凑 32px / 可点击 44px）。

---

## 5. 组件规范

### 5.1 按钮（三档高度 32 / 36 / 44，圆角 6px，每屏最多一个主按钮）

```css
.btn {
  height: var(--control-height-md);
  padding: 0 var(--space-4);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-border-strong);
  background: var(--color-bg-card);
  color: var(--color-text-primary);
  font-size: var(--text-base);
  font-weight: var(--weight-medium);
  cursor: pointer;
  transition: background var(--dur-2) var(--ease-move),
              transform var(--dur-1) var(--ease-move),
              box-shadow var(--dur-1) var(--ease-move);
}
.btn:hover { background: var(--color-bg-hover); }
.btn:active { transform: translateY(1px); box-shadow: var(--shadow-none); }
.btn:focus-visible { outline: var(--ring-width) solid var(--color-ring); outline-offset: var(--ring-offset); }
.btn[disabled] { color: var(--color-text-placeholder); background: var(--color-bg-subtle); cursor: not-allowed; }
.btn-primary { background: var(--color-primary); border-color: var(--color-primary); color: var(--color-on-primary); }
.btn-primary:hover { background: var(--color-primary-hover); }
```

### 5.2 表格（核查类产品的主界面）

- 表头粘性固定（`position: sticky; top: 0`），行悬停只改背景色
- 数值列右对齐 + `tabular-nums`；长文本截断 + `title` 提示
- 空态给**文案 + 下一步动作**（不是「暂无数据」）；错态就近指名原因
- **超过 200 行必须分页**（页大小 50 / 100 / 200），不一次渲染全量
- 列序必须与导出的《互认减免核对表》一致，避免「屏幕一套、导出另一套」

### 5.3 表单

label 常驻在输入框上方（不用 placeholder 当 label）；错误提示就近显示在字段下方，写清「错在哪、怎么改」；必填与可选有区分标记；输入框聚焦用 `--color-ring` 描边。

### 5.4 状态徽标与步骤轨迹

- 徽标：图标（Lucide SVG）+ 文字标签 + 底色，**禁 emoji 当图标**
- 轨迹条：8 格，每格显示步骤名 + 耗时 + 错误码（有错时）；**跳过的步骤显示跳过原因**，且跳过态（中性 + 虚线边）与失败态（danger + 实线）一眼可分
- 轨迹条当前格的进度用 `transform: scaleX()`，不改 `width`

### 5.5 弹窗与提示

优先原生 `<dialog>`：支持 Esc 关闭、焦点陷阱、关闭后焦点回到触发元素。同一时刻最多一个 toast，4 秒自动消失，可撤销操作在 toast 内给撤销入口。

---

## 6. 动效（四档令牌，只在三处使用）

| 令牌 | 时长 | 用在哪 |
|---|---|---|
| `--dur-1` | 120ms | 按钮按下（位移 1px + 阴影收紧）、勾选框、开关 |
| `--dur-2` | 180ms | 表格行悬停高亮、tooltip 展开 |
| `--dur-3` | 240ms | 详情抽屉进出、轨迹条当前格进度过渡 |
| `--dur-4` | 320ms | 路由切换 / 视图过渡 |

缓动：入场 `cubic-bezier(.2,.8,.2,1)`，出场 `cubic-bezier(.4,0,1,1)`，位移 `ease-in-out`；位移幅度 ≤ 24px。
降级：`@media (prefers-reduced-motion: reduce)` 把四档时长归零，只保留透明度变化。

**禁止**：无限循环装饰动效、用动效掩盖加载慢、每个元素都加动效、动 `width` / `height` / `top` / `left`。

---

## 7. 数据可视化

**本轮不引图表库**。理由：一张图只表达一个结论，而本产品没有需要图表表达的结论——进度是「流程走到第几步」（离散状态），核对表是「逐条判定」（密集表格）。若后续要展示 14 类费用构成，用纯 CSS 堆叠条 + 直接标注金额，不引库。

---

## 8. 禁用清单

- ❌ emoji 当图标 —— 用 Lucide SVG（本地打包，不走 CDN）
- ❌ 浏览器默认样式裸奔 —— 按钮、输入框、表格、弹窗一律自建
- ❌ `outline: none` 了事 —— 必须补 `:focus-visible` 焦点环
- ❌ 用颜色单独承载含义 —— 状态一律「图标 + 文字 + 颜色」
- ❌ 布局位移型悬停 —— 行悬停只改背景色
- ❌ 裸色值 / 裸字号 / 裸间距 —— 一律走令牌（例外仅 `0`、`1px`、`100%`）
- ❌ 渐变做页面背景、玻璃拟态、霓虹描边
- ❌ 深色模式靠反相 —— 本轮只做浅色单套，深色须另立令牌（当前不提供）

---

## 9. 交付前自检

- [ ] 令牌文件存在（`tokens.css` / `tokens.json`）
- [ ] 源码中裸色值 ≤ 5 处且全在令牌文件内
- [ ] 没有 emoji 充当图标（正则可扫）
- [ ] 每个可交互元素有焦点可见样式
- [ ] Web 端有 `prefers-reduced-motion` 降级块
- [ ] 表格数值列 `tabular-nums`
- [ ] 截图齐备：1440 / 1024 / 768 / 390 四视口，加空态、错态、加载态各一张
- [ ] 对比度抽检：正文与按钮文字均达 4.5:1
- [ ] README 的「概念 / 实测对照」小节引用真实截图，不是设计稿

机检：

```bash
python3 cf_ui_ref.py --audit .
```
