# UI 技术选型 · 检查检验互认减免结算系统

> 交付形态（`GITHUB_SEED.md`「本轮交付形态」硬锁）：**常驻服务 + 实时界面** ⇒ 画面类型＝浏览器界面（辅以服务运行日志），不是 CLI 表格、不是导出 PDF。
> 硬约束：`uis/UI_BASELINE.md`。参考库：`uis/`（索引见 `uis/INDEX.md`）。
> 取用命令（已执行）：`python3 cf_ui_ref.py --brief "医院医保办跨机构互认减免结算核对台 实时批次步骤轨迹 对账表" --stack web --out .` → `docs/ui-brief.md`；`python3 cf_ui_ref.py --design-system -p "检查检验互认减免结算系统" --query "hospital settlement reconciliation batch step trace audit table" --stack web --out .` → `design-system/default/{MASTER.md,tokens.css,tokens.json}` + `docs/DESIGN.md`。

---

## 场景

- **用户与岗位**：医保办对账岗（主办，日/周频结算批次）、财务科结算岗（复核人，确认差异项）、信息科接口岗（提交并取回执）。
- **使用设备与屏幕**：院内办公 PC 为主，1366–1920 宽；手机只用于「这条差异还挂着」的通知查看，不做移动端主流程。
- **单屏信息量**：批次详情页＝8 格步骤轨迹条 + 核对表（默认 12 列 × 每屏约 20 行，> 200 行分页）+ 右侧 360px 详情抽屉（原文行号 / 目录版本 / 四项勾稽值 / 依据条款号）。
- **使用时长与频次**：结算日集中处理，单批 1500–3000 行，操作时长 10 分钟量级；批次运行中持续盯屏（SSE 实时刷新）。**不做深色模式**——结算日集中作业、院内办公显示器以浅色为主，深色另立一套令牌的成本不划算（`UI_BASELINE` 允许浅色单套）。

---

## 决策一：渲染栈

- **选定**：**本地 Web 工作台**（Node 24 + TypeScript；一个常驻进程同时提供静态页、REST 读、SSE、投递目录监听）。
- **备选与否决理由**：
  - PySide6 / Qt —— 否决。本产品是**核查类表格**产品，主界面是《互认减免核对表》；粘性表头、虚拟滚动、`tabular-nums` 在 Web 上是原生能力。同时不涉及串口、打印驱动、采集卡等本地硬件深交互，不满足 `UI_BASELINE` 第八节选 Qt 的前提条件（若选 Qt 则必须承诺 `theme.qss` 覆盖十类以上控件，成本更高而收益为零）。
  - Electron —— 否决。需要拉一个 Chromium 运行时进院内网部署包，体积与运维负担远超收益。
  - 纯 CLI —— 否决。与交付形态硬锁（常驻服务 + 实时界面，数据到达即刷新）冲突。
- **与院内环境的约束**：内网离线部署，不引 CDN（图标、字体全部本地打包）；`.NET` 版本无关（本项目 Node）；打印需求弱（核对表以 Excel/CSV 导出为主，不做打印驱动对接）；浏览器统一 Chrome/Edge 内核版本 ≥ 110。

---

## 决策二：组件与样式方案

- **选定**：**原生元素 + 自建令牌层**，不引组件库。
- **为什么不引重型 UI 框架**：Bootstrap / Ant Design / Element Plus 的默认皮肤恰是「模板感」的来源（默认蓝、默认圆角、默认阴影），改造成本高于自写；本产品只需要一套密集表格 + 一条步骤轨迹条 + 一个详情抽屉 + 一组状态徽标，自建工作量可控且能完全贴合 `UI_BASELINE` 的令牌先行纪律。
- **令牌文件路径**：**`<项目根>/design-system/default/tokens.css`**（+ `tokens.json` 同源）。Phase 3 的令牌任务在此骨架上按 `uis/UI_BASELINE.md` 第二/三/四/六节改写主色、字体、语义四色、圆角、阴影、动效时长，并产出 `docs/DESIGN.md`。
- **令牌先行**：颜色、字号、间距、圆角、阴影、动效时长一律走 `var(--*)`；源码中裸色值 ≤ 5 处且全部在令牌文件内。
- **一屏一个主角**：主屏唯一主角＝**步骤轨迹条**；《互认减免核对表》密度最高但视觉权重次之；「提交区域平台」是全屏**唯一**主按钮。
- **七态齐备**：默认 / 悬停 / 按下 / 焦点可见 / 禁用 / 加载 / 空与错逐一到位。**禁用态是业务态**：差异项未确认时「提交区域平台」按钮禁用，禁用原因写在按钮下方一行（不是 tooltip）。

### 0. 已否决的自动生成主题（留痕，不静默覆盖）

`cf_ui_ref.py --design-system` 自动产出的主题被标记为 **"Recipe & Cooking App"**：暖陶土主色 `#9A3412` / `#C2410C`、底 `#FFFBEB`、字体 Varela Round + Nunito Sans（圆润友好风），Density 7/10、Motion 4/10。

**否决理由**（三条，均可核）：
1. **品类不符**：这是核查类金融/医疗工作台（医保办对账岗），不是消费级烹饪应用；暖陶土 + 圆体在密排金额表格上降低字形可辨性。
2. **违反 `UI_BASELINE` 第四节**：主色应取机构识别色（多数医院是**深青或深蓝**），且「不要给主色配大面积背景」——`#FFFBEB` 大面积暖黄底与「页面背景 `#F7F8F8`、卡片靠 hairline 分层」冲突。
3. **违反 `UI_BASELINE` 第二节**：Varela Round 为圆润展示体，字重表越界；中文栈必须落 `PingFang SC / HarmonyOS Sans SC / Source Han Sans SC / Microsoft YaHei`，不得联网加载中文字体。

**处置**：保留 `design-system/` 目录结构与 `tokens.css` 变量名，**按 `UI_BASELINE.md` 逐项改写**；改写后的 `docs/DESIGN.md` 与 `tokens.css` 一并落入项目子目录。

---

## 决策三：图标与字体

- **图标库**：**Lucide**（SVG，随 npm 包静态引入，不走 CDN）；尺寸 14 / 16 / 20 随字号走，与文字并排留 4px。
- **emoji**：**禁止作图标**（`UI_BASELINE` 第五节：emoji 当图标是「像 demo」的最强信号）。状态徽标一律「图标 + 文字标签 + 颜色」三重编码，兼顾 WCAG 1.4.1（不靠颜色单独承载含义）。
- **字体栈**：
  - `--font-sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "HarmonyOS Sans SC", "Source Han Sans SC", "Microsoft YaHei", system-ui, sans-serif;`
  - `--font-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;`（批次号、幂等键、回执号、目录版本号等需逐字比对的字段）
  - **不引入需联网加载的中文字体**（院内网通常出不去）。
- **数字对齐**：所有金额、比例、计数、序号列 `font-variant-numeric: tabular-nums`，右对齐；批次号 / 幂等键 / 回执号用等宽字体，便于人工逐位比对。

---

## 决策四：动效

- **时长令牌**：`--dur-1 120ms` / `--dur-2 180ms` / `--dur-3 240ms` / `--dur-4 320ms`。
- **用在哪三处**（不超过三处）：
  1. `--dur-1 120ms` —— 按钮按下（位移 1px + 阴影收紧）、勾选框、开关；
  2. `--dur-2 180ms` —— 表格行悬停高亮、tooltip 展开；
  3. `--dur-3 240ms` —— **右侧详情抽屉进出**、步骤轨迹条当前格的进度过渡（`transform: scaleX()`）。
  4. `--dur-4 320ms` —— 路由切换 / 视图过渡（批次列表 ↔ 批次详情）。
- **降级**：`@media (prefers-reduced-motion: reduce) { :root { --dur-1: 0ms; --dur-2: 0ms; --dur-3: 0ms; --dur-4: 0ms; } }`，只保留透明度变化。
- **禁止**：无限循环装饰动效、用动效掩盖加载慢、动 `width`/`height`/`top`/`left`（轨迹条进度用 `transform: scaleX()` 而非改 `width`）。

---

## 决策五：数据可视化

- **图表库**：**本轮不引图表库**（ECharts / Recharts / Chart.js 均不引）。理由：一张图只表达一个结论，而本产品**没有**需要图表表达的结论——进度是「流程走到第几步」（离散状态，非连续量），核对表是「逐条判定」（密集表格）。引图表库只会稀释「一屏一个主角」。若后续要展示 14 类费用构成，用纯 CSS 堆叠条 + 直接标注金额，不引库。
- **表格实现**：粘性表头（40px）；行高 36px（可点击行 44px）；数值列右对齐 + `tabular-nums`；行悬停高亮、选中态与悬停态可区分；长文本截断 + `title`；**> 200 行分页**（不一次渲染全量）；支持导出当前筛选结果为 CSV（≤ 5 万行）与 xlsx（≤ 100 万行，走后端流式）。
- **空态文案**：
  - 主文案：「把区域平台下发的互认减免明细 xlsx 投进 `./inbox/waiver/`，服务会自动接手」
  - 次文案：「当前投递目录为空 · 最近一次批次：无」
  - 空态图示用 Lucide `inbox` 线稿（**非 emoji**）。
- **错态文案**（就近指名原因，不只标红）：
  - 缺列 → 「明细缺少『减免金额』列，整批已挂起」
  - 凭据缺失 → 「`REGIONAL_PLATFORM_TOKEN` 未设置，已拒绝启动」
  - 目录版本不可得 → 「目录版本 v3 已被平台清理，本批标记为不可判定，未用当前版本代算」
  - 平台 401 → 「区域平台凭据失效（401），本批已停止提交，未使用本地缓存」
- **加载态**：> 400ms 给即时反馈；> 2s 给进度条或可取消；> 10s 给分步日志（跑批可能几十秒，没有进度就是「看起来死了」）。轨迹条当前格的「转」态即为加载指示，不另加旋转动画。

---

## 决策六：视觉验收方式

- **截图工具与视口**：**Playwright（headless Chromium）**，脚本落 `<项目根>/scripts/capture_screenshots.mjs`，输出 `docs/screenshots/`；视口 **1440 / 1024 / 768 / 390** 四档（390 档下步骤轨迹条折行、表格横向滚动）。
- **必备状态截图**（6 张，全部真实运行采集，不得用设计稿冒充）：
  1. **空态** —— 投递目录为空，首屏；
  2. **错态** —— 缺列 / 凭据缺失 / 目录版本 404 三选一（就近原因文案可见）；
  3. **加载态** —— 批次处理中，轨迹条第 4 格在转；
  4. **满数据** —— ≥ 200 行核对表 + 有差异行（黄色）+ 不可判定行；
  5. **禁用态** —— 差异未确认时「提交区域平台」按钮禁用 + 下方原因行；
  6. **焦点可见态** —— `:focus-visible` 2px 主色描边 + 2px offset。
- **三状态与 Phase 1 视觉目标卡的对应**：起始态＝空态；首个可用瞬间＝加载态；成形态＝满数据。
- **评审依据**：`uis/UI_BASELINE.md` 第九节验收清单逐条打勾 + `uis/oil-ui/references/visual-review.md`；机检 `python3 cf_ui_ref.py --audit <项目目录>` 必须 **0 error**。
- **对比度抽检**：正文与按钮文字 ≥ 4.5:1；焦点环与相邻色 ≥ 3:1（WCAG 1.4.3 / 1.4.11）；语义四色各自对底色单独抽检。
- **诚实标注**：README「概念 / 实测对照」小节写明左侧＝Phase 1 视觉目标卡（目标）、右侧＝`docs/screenshots/` 真实截图（实测），**不声称两者完全一致**，逐条写出差距。

---

## 配色（按 `UI_BASELINE` 第四节改写后的定稿值）

| 角色 | 值 | 说明 |
|---|---|---|
| 页面背景 | `#F7F8F8` | 比纯白柔和，长时间看不刺眼 |
| 卡片背景 | `#FFFFFF` | 靠 hairline 与轻微阴影分层，不靠大色块 |
| 分隔线 | `#E3E7EA` | 1px |
| 主文字 | `#1A1F24` | 不用纯黑 |
| 次要文字 | `#5B6670` | 说明、时间、来源 |
| 占位文字 | `#98A2AC` | 仅 placeholder 与禁用态 |
| **主色** | **`#0F766E`（深青绿）** | 唯一主色；只用于主按钮、选中态、关键数据、焦点环。深青系符合「医院机构识别色多为深青或深蓝」 |
| danger | `#B42318` | 违规、失败、必须处理（提交被拒、凭据失效） |
| warning | `#B54708` | 待确认、临界（**有差异**） |
| success | `#067647` | 通过、已闭环（**一致**、**已回执**） |
| info | `#175CD3` | 提示、说明（不可判定的说明文案、目录版本提示） |
| 中性（不可判定） | `#5B6670` | **不可判定不占语义色**，用次要文字 + 「未判定」文字标签 + 灰度图标（语义四色已用满 4 个，不新增第 5 个） |

对比度自检要点：`#0F766E` 上白字 ≈ 4.8:1、`#B54708` 上白字 ≈ 4.6:1、`#067647` 上白字 ≈ 4.8:1、`#B42318` 上白字 ≈ 6.4:1，均过 4.5:1。灰度下「一致 / 有差异 / 不可判定」必须靠图标 + 文字区分（WCAG 1.4.1）。

---

## 依据

**参考仓库与条目（逐条给出 `uis/...` 路径）**
- `uis/UI_BASELINE.md` —— 第一节三条不可谈判（令牌先行 / 一屏一个主角 / 七态齐备）、第二节字体与排版（中文栈、字号阶梯基数 14、tabular-nums）、第三节间距与栅格（4 基数 8 主格、表格行高 36/40）、第四节色彩（中性层、语义四色、WCAG 对比度）、第五节组件规范（表格 / 弹窗 / 图标 / 进度）、第六节动效（四档令牌 + reduced-motion）、第七节数据可视化、第八节桌面端专项、第九节验收清单。
- `uis/modern-web-guidance/skills/modern-web-guidance/guides/visual-design/typography.md` —— 字号阶梯与行高。
- `uis/modern-web-guidance/skills/modern-web-guidance/guides/ui-components/` —— 22 个组件篇目（表格粘性表头、空态、错误就地提示）。
- `uis/modern-web-guidance/skills/modern-web-guidance/guides/user-experience/` —— 视图过渡（View Transitions）、进度反馈。
- `uis/ant-design/DESIGN.md` + `uis/ant-design/README-zh_CN.md` —— 8px 栅格、14px 正文、语义色命名、表单错误就近。
- `uis/material-web/tokens/` + `uis/material-web/typography/` —— Material 3 类型阶梯、state layer、elevation 层级。
- `uis/radix-colors/src/light.ts` —— 12 级色阶，语义色层级参照。
- `uis/shadcn-ui/apps/v4/content/docs/components/radix/` —— 空态与错态范式。
- `uis/govuk-frontend/packages/govuk-frontend/src/govuk/components/error-summary/` —— 错误汇总与字段锚点。
- `uis/oil-ui/references/visual-review.md` + `uis/oil-ui/references/design-direction.md` —— 截图评审协议；「先删减，锁定主角与主动作」。
- `uis/ui-ux-pro-max-skill/.claude/skills/ui-ux-pro-max/data/ux-guidelines.csv` —— 120 条规则（含表格与空态）。
- `cf_ui_ref.py --brief` 产出 `docs/ui-brief.md` —— 风格与配色候选：Healthcare App（主 `#0891B2` / 强调 `#059669` / 底 `#ECFEFF` / 文字 `#164E63` / 边框 `#A5F3FC`）、Medical Clean 字体（Figtree / Noto Sans）、Hover Micro-interaction 动效（150–300ms，transform/opacity only）、可访问性要求（contrast 7:1、focus ring 3–4px、44×44 触达、reduced-motion、keyboard-accessible、sr-test-required）。

**与 `uis/UI_BASELINE.md` 的偏离项及理由**
1. **对比度目标取 4.5:1 而非 `cf_ui_ref --brief` 建议的 7:1**：`UI_BASELINE` 第四节定的是「正文 4.5:1，18px 以上文字与图形 3:1」；7:1 是 AAA 增强档。本产品正文 14px / 表格 13px，属 4.5:1 适用范围。理由：语义四色（warning `#B54708`、success `#067647`）要同时当徽标底色与状态色，压到 7:1 会破坏色相辨识度。**实际验收按 4.5:1 执行，并在 `docs/DESIGN.md` 记录该偏离与理由。**
2. **不做深色模式**：`UI_BASELINE` 只要求「深色模式若做须走独立令牌」，未强制。本产品结算日集中作业、院内显示器以浅色为主，深色另立一套令牌的成本不划算。
3. **不引图表库**：`UI_BASELINE` 第七节给出「Web 端 ECharts / Recharts / Chart.js」的选型建议，但前提是「一张图只表达一个结论」；本产品无此需求，故不引（偏离已记录，见决策五）。
4. **不引组件库**：偏离「Ant Design / shadcn / Radix 可作组件来源」的常规做法——但本项目只用其**范式与规范**（粘性表头、空态、焦点陷阱），不引入运行时依赖。
