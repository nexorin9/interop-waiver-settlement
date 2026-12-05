# 检查检验互认减免结算系统

> 把区域平台下发的互认减免明细投进一个目录，拿到一张逐条带**原文行号**、**互认目录版本**与**依据条款号**的《互认减免核对表》；差异项双人确认后一次幂等提交，换回执号，重投不产生第二份结算。

结算日最费时间的活，是把区域平台下发的减免明细和院内收费行逐条对上：手工透视 6 张表、手抄目录版本、再把回执号贴回台账。这个系统接住的是这一段——**把一批明细读进来，逐条判定，判定必须给出依据，依据必须能回指到原文的第几行**。判不了的就明说判不了，缺哪一列指名缺哪一列，不猜值、不按 0 补齐。

---

## 适用场景 / 目标岗位

| 岗位 | 什么时候用 | 得到什么 |
|------|------------|----------|
| 医保办对账岗 | 结算日把区域平台下发的互认减免明细投进投递目录之后 | 一张逐条带原文行号与依据条款号的《互认减免核对表》，差异项写清差在哪、差多少、依据哪一条 |
| 财务科结算岗 | 对账岗把差异项转过来复核时 | 按批次筛选后的核对表片段（CSV / xlsx），能直接贴进工单、也能直接做入账底稿 |
| 信息科接口岗 | 结算日报错「这批怎么没提交」时 | 批次状态与每一步的执行轨迹：走到第几步、哪一步超时、错误码是什么、是不是还在等谁确认 |

---

## 能力要点

- **打开就能看，不用守着刷新**：`npm start` 起一个常驻进程，同时提供实时页、REST 读接口与 SSE 推送。批次投进投递目录，服务自动接手跑完八步，页面上的批次状态与步骤轨迹**自己变**。断线按 1s→2s→4s…（封顶 30s）退避自动重连，重连期间页面写明「第几次重连」，不会让人以为页面坏了。
- **交付文件再乱也读得进来**：GB18030 编码、扩展名写着 `xlsx` 内容其实是制表符文本的旧式导出、两行合并表头、合并着好几行的机构编码列、整行空值、缺列的行——都读得进来，而且**说清楚实际用的是哪种编码**，医保办看到乱码时能立刻分清是平台导出有问题还是本院读错了。
- **带「重新检查」两列的行按第十九条判**：交付明细里的重新检查情形码与留痕证据一并读进来，这批行按「可以重新检查」的口径核，不再被当成普通互认减免算成「本院多收了检查费」；情形码填了但留痕不齐，照样挂起并指名缺哪几件要件。
- **每条结论都带依据**：结论、原文行号、互认目录版本、依据条款号四件套齐备。只有结论没有依据的表，拿去和财务科、平台厂商对话会被退回来。
- **点开一条就说清「问题在哪一行、哪一条、差多少」**：详情抽屉把原文行号、互认目录版本、依据条款号与原文摘录摆出来，再复算**四项勾稽值**（金额合计与医保统筹基金支付 / 补充医疗保险支付 / 医疗救助支付 / 个人负担）——不平就说是哪一式不平、差几块钱，不用再拿计算器复算一遍。判不了的条目**指名缺哪个键**，不留白。
- **判不了就说判不了**：「不可判定」是一等结论。缺机构编码、缺互认目录版本、项目不在互认目录内——一律指名缺哪一项，本条挂起不参与结算，绝不降级成「一致」。
- **目录版本错了整批不判**：交付文件带的目录版本在快照里找不到时，整批判不可判定，不用今天的目录去算上个月的减免——依据错在这种场景下等于真金白银错减免。
- **金额按分算**：内部一律用「分」的整数，比对容差固定 0.01 元。缺报一个分项不会被当成 0 混进勾稽，把「没报」当成「是 0」等于把报缺当合规。
- **差异项要两个岗位各签一个人，签不齐就不让提交**：只有「有差异」「不可判定」才需要人工确认，而且必须**医保办对账岗 + 财务科结算岗各一人**（同一个人顶两岗不算）。没签齐时页头的「提交区域平台」是**禁用态**，旁边写清「3 条差异待确认，其中 3 条缺财务科结算岗确认」——灰按钮不解释自己为什么灰，医保办会以为页面坏了。
- **提交是人按按钮才发生的**：确认齐了只是「允许提交」，钱不会自己出去。页面上的禁用只是提示，真正的闸门在后端——直接打提交接口绕过界面，后端自己再校验一次双人确认，没成立就 409 拒绝，**一次外发调用都不发生**。
- **重复投递不产生第二份结算**：提交前先落幂等 claim，同一批次重投只会有一次外发调用，拿回同一个回执号。
- **核对表两版随你用**：CSV 版带 UTF-8 BOM（Excel 打开不乱码）、适合贴进邮件与工单；xlsx 版金额列是**真数值**、带千分位显示格式，财务科打开直接求和。两版从**同一份**内部结构导出，列序与每格内容逐项相等——屏幕上是一套、导出是另一套，医保办就对照不上号。

---

## 快速开始

### 依赖

- **Node.js ≥ 24**（用到运行时内置的 TypeScript 类型擦除，源码直接以 `.ts` 运行）
- **零第三方运行时依赖**：产品代码不需要 `npm install` 就能跑（仅开发期造样例文件时需要一个 `python3` 做 GB18030 编码）
- **开发期多一个 `lucide-static`**：只在重新打包图标时需要（`npm run icons:bundle`），图标本体已随仓库落在 `src/web/icons/`，运行时不需要它

### 安装

```bash
# 取得代码并进入项目目录
git clone <本仓库地址> interop-waiver-settlement
cd interop-waiver-settlement

# 确认运行时版本（需 ≥ 24）
node -v

# 仅当要改图标时才需要（重新打包图标用）
npm install
```

### 配置

本版本（竖切）只需要两个文件参数：交付文件路径、互认目录快照路径。服务版的凭据位见下表「关键配置项」，一律从环境变量读，**缺失即拒绝启动并指名缺哪个变量**，代码里没有硬编码凭据。

```bash
# 互认目录快照：版本号 + 生效日 + 项目清单（带 HR 标志与互认范围）
# 仓库内附带一份脱敏样例：tests/samples/catalog-snapshot.json

# 服务版凭据位：复制 .env.example 为 .env，按院内实际填写（.env 已被 .gitignore 排除，不会进仓库）
cp .env.example .env
```

投递目录**不在环境变量表里**：它由流程定义 `config/waiver-flow.yaml` 的 `trigger.inbox` 决定（默认 `inbox/waiver/`），命令行 `--inbox` 可临时覆盖。

### 构建与验证

```bash
# 1) 跑测试（全量 896 条：竖切 / 判定内核 / 流程引擎 / 取数适配 / 出站写 / 界面 / 金标准）
npm test

# 2) 跑通主路径：读真实形态交付文件 → 逐条判定 → 落《互认减免核对表》
npm run verify

# 3) 单独跑核对表导出验收（两版一致 / 金额无浮点尾巴 / 筛选导出）
node --test tests/export/ledger.test.ts

# 4) 单独跑界面骨架验收（七态 / 无裸值 / 图标 / 三档不塌）
node --test tests/web/skeleton.test.mjs

# 5) 金标准混淆矩阵与四项门槛（precision / recall / 拒判率 / false_accept_on_undetermined）
npm run gold:matrix
```

### 主命令速查

```bash
# 起常驻工作台（交付面）：静态页 + REST 读接口 + SSE 推送 + 投递目录监听，一个进程全包
#   浏览器打开 http://127.0.0.1:8787/ 就是实时工作台；
#   批次文件投进 inbox/waiver/，服务自动接手跑完八步，页面自己刷新。
npm start

# 判定一个批次文件，核对表写到 out/verdicts.csv
node src/cli.ts verify --input tests/samples/waiver_batch_sample.xlsx --out out/verdicts.csv

# 同一张表再落一份 xlsx：金额列是真数值（财务科可直接求和），表头带筛选
node src/cli.ts verify --input tests/samples/waiver_batch_sample.xlsx --out out/verdicts.csv --xlsx out/verdicts.xlsx

# 扫投递目录：文件落稳即触发一次核对运行，打印八步轨迹（JSON 出，可管道给 jq）
node src/cli.ts workflow --root .

# 指定互认目录快照（默认 tests/samples/catalog-snapshot.json）
node src/cli.ts verify --input <批次文件> --out <核对表.csv> --catalog <目录快照.json>

# 读扩展名写着 xlsx、内容其实是 GB18030 文本的旧式导出
node src/cli.ts verify --input tests/samples/waiver_batch_sample.gb18030.xlsx --out out/verdicts-gb18030.csv

# 读运行态：打印批次列表与某批的运行历史（JSON 出，可管道给 jq）
node scripts/probe-read-model.mjs --db data/waiver.db --batch <批次号>

# 起读接口服务（Ctrl-C 收工），实时页与排障用
node scripts/probe-read-model.mjs --db data/waiver.db --http 8787
#   GET http://127.0.0.1:8787/api/v1/batches?limit=20
#   GET http://127.0.0.1:8787/api/v1/batches/<批次号>/runs?limit=20
#   GET http://127.0.0.1:8787/api/v1/runs/<运行号>

# 运维通道（stdout 恰好一个 JSON 文档，可直接管道给 jq）
node src/cli.ts batches --db data/waiver.db
node src/cli.ts rerun --db data/waiver.db --batch-no <批次号>
node src/cli.ts export --db data/waiver.db --batch-no <批次号> --out out/核对表.csv --xlsx out/核对表.xlsx
node src/cli.ts verify-creds --scope regional_platform
node src/cli.ts replay --db data/waiver.db --batch-no <批次号>

# 重新打包图标（改了 ICON_NAMES 之后跑）
npm run icons:bundle

# 骨架期真实渲染预览图 → docs/skeleton-preview/
npm run preview:capture

# 看用法
node src/cli.ts help
```

---

## 命令 / API / 配置说明

### 关键配置项

服务版的凭据位与运行参数如下。**凭据一律从环境变量读**，缺失时进程拒绝启动并指名缺哪个变量；代码内不硬编码、不写进日志，审计只记「用了哪个变量名」，不记变量值。

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `REGIONAL_PLATFORM_BASE_URL` | 无（缺失即拒绝启动） | 区域平台接口基址，出站结算提交与互认目录读取都用它 |
| `REGIONAL_PLATFORM_TOKEN` | 无（缺失即拒绝启动） | 区域平台访问令牌，作为 `Authorization: Bearer` 发出 |
| `HIS_BASE_URL` | 无（缺失即拒绝启动） | 院内 HIS 接口基址，医保结算台账回写用 |
| `HIS_TOKEN` | 无（缺失即拒绝启动） | 院内 HIS 访问令牌 |
| `HIS_DB_HOST` | 无（缺失即拒绝启动） | 院内 HIS 数据库地址（只读视图 `v_waiver_charge`） |
| `HIS_DB_PORT` | 无（缺失即拒绝启动） | 院内 HIS 数据库端口 |
| `HIS_DB_USER` | 无（缺失即拒绝启动） | 只读账号用户名（无 SELECT 权限时报错，不重试） |
| `HIS_DB_PASSWORD` | 无（缺失即拒绝启动） | 只读账号口令 |
| `HIS_DB_CHARSET` | `AL32UTF8` | 连接字符集，**显式指定**不靠客户端默认；库里字符集对不上时按固定错误码报出并指名请求值与库端值 |
| `WAIVER_LOG_DIR` | 项目子目录同级的 `logs/` | 服务与流程引擎的日志目录；默认落在项目子目录**外面**（避免结算日日志混进代码仓库），院内自建部署时用这个变量改到院内日志盘 |
| `WAIVER_OPERATOR` | `未署名经办人` | 经办人标识，写进步骤轨迹与审计（命令行的 `--operator` 优先） |
| `WAIVER_PORT` | `8787` | 常驻服务对外端口（静态页 / REST / SSE 同端口） |

### CLI 子命令 / 接口端点

| 命令或路径 | 用途 | 关键参数 |
|------------|------|----------|
| `verify` | 读一个批次文件，逐条判定，落《互认减免核对表》 | `--input` 批次文件；`--out` 核对表路径（CSV，带 UTF-8 BOM）；`--xlsx` 同一张表的 xlsx 路径（金额列是真数值）；`--catalog` 目录快照 |
| `workflow` | 扫投递目录，文件落稳即触发一次核对运行，打印八步轨迹（JSON 出）；条件不成立的步骤标「跳过」而不是「失败」 | `--root` 项目根；`--definition` 流程定义；`--inbox` 覆盖投递目录；`--wait` 等落稳的毫秒数；`--db` 留痕落库的 SQLite 单文件；`--operator` 经办人（写进留痕）；`--authority` 授权快照（经办人此刻的授权位；不给则提交步的授权闸门一律拒绝）；`--his true` 启用院内侧取数（HIS 只读视图 `v_waiver_charge`；凭据从环境变量读，取不到只降级依赖院内侧的口径并把批次挂起，不整批报废） |
| `batches` | 列出批次与状态，或看某一批的详情（JSON 进 / JSON 出） | `--db` 留痕库；`--batch-no` 只看这一批；`--limit` 页大小（1–100，默认 20）；`--before` + `--before-id` 翻页游标（**必须成对**） |
| `rerun` | 用同一批次号、同一份批次文件再跑一遍八步核对（轨迹只增不改） | `--db`；`--batch-no`；`--catalog` 目录快照；`--authority` 授权快照；`--operator` 经办人 |
| `export` | 导出《互认减免核对表》（CSV 与 xlsx 两版，从同一份内部结构导出，逐格相等） | `--out` 核对表路径（必填）；`--xlsx` 同一张表的 xlsx 路径；`--input` 批次文件，或 `--db` + `--batch-no` 从留痕库反查；`--verdict` 只导某一类结论 |
| `verify-creds` | 逐项报告凭据位是否齐备，缺变量时非零退出并指名（**只有变量名，没有值**） | `--scope` `service`（默认，与服务启动闸门同口径）/ `regional_platform` / `his_db` / `his_writeback` / `all` |
| `replay` | 提交超时后的重投：**先查回执**，查不到才用**同一幂等键**重投，不新开批次 | `--db`；`--batch-no`；`--catalog-version`（一个批次有多条提交记录时指名哪一条）；区域平台凭据缺则拒绝执行 |
| `npm start` | 起**常驻工作台**（交付面）：一个进程同时提供静态页、REST 读接口、SSE 推送与投递目录监听 | `--port` 监听端口（默认 8787，或环境变量 `WAIVER_PORT`）；`--host` 监听地址；`--root` 项目根；`--db` 留痕库；`--catalog` 目录快照；`--inbox` 投递目录；`--operator` 经办人；`--authority` 授权快照；`--his true` 启用院内侧取数；`--log-dir` 日志目录 |
| `GET /api/v1/batches` | 批次列表（keyset 分页；每条带状态、状态中文说法、条目数、当前步、步骤轨迹与错误码） | `limit` 1–100（默认 20）；`before` + `before_id` 游标两元组，**必须成对** |
| `GET /api/v1/batches/{id}/runs` | 某批次的运行历史（keyset 分页；每轮带步骤轨迹投影） | 同上；批次号不存在返回 404 + `batch_not_found` |
| `GET /api/v1/runs/{id}` | 单轮运行详情（详情抽屉用：这轮跑到哪一步、每步出了什么码） | 不分页；运行号不存在返回 404 + `run_not_found` |
| `GET /api/v1/batches/stream` | SSE 推送：批次状态迁移、步骤跑完、新批次进来即推；首帧是当前批次的快照 | 无参数；断线由客户端按 1s→2s→4s…（封顶 30s）退避自动重连；服务端每 15 秒发一次心跳注释帧，防止反向代理掐连接 |
| `GET /api/v1/flow/steps` | 流程定义的八步清单（顺序、名称、能否被条件跳过、超时上限）——页面靠它画出**全部八步**，含还没跑到的 | 无参数；顺序与 `config/waiver-flow.yaml` 逐项相等；只认 GET，其它方法返回 405 + `method_not_allowed` |
| `GET /api/v1/batches/{id}/ledger` | 《互认减免核对表》页的数据（**服务端筛选 + 服务端分页**，浏览器只拿当前页） | `verdict` 四态之一；`catalog_version` / `institution_code` 精确匹配；`page` 正整数（越界夹到最后一页）；`page_size` 50 / 100 / 200 三档；参数不合法一律 400 + `invalid_pagination`；批次不存在返回 404 + `batch_not_found`（**不给空表**） |
| `GET /api/v1/batches/{id}/ledger.csv` | 按**当前筛选**导出核对表（CSV，带 UTF-8 BOM）——屏幕上看到的哪几条，导出的就是哪几条 | 筛选参数与上面**完全同一套**；导出的列序与屏幕逐格相等 |
| `GET /api/v1/batches/{id}/cases/{case_id}` | **条目详情**（详情抽屉）：举证四件套 + 四项勾稽值——原文行号、互认目录版本、依据条款号与原文摘录、金额合计与医保统筹基金支付 / 补充医疗保险支付 / 医疗救助支付 / 个人负担，以及确认状态与需谁确认 | 无参数；与核对表**同源**（同一批、同一遍判定）；批次不存在返回 404 + `batch_not_found`，这一批里没有这一条返回 404 + `case_not_found`（**不给空详情**）；只认 GET，其它方法返回 405 + `method_not_allowed` |
| `POST /api/v1/batches/{id}/confirmations` | **记一条双人确认**（逐条）：岗位 + 署名 + 同意还是驳回；确认是**只增不改**的审计事实，写完落审计表 | 请求体 `case_id`（字符串或 null = 本批全部待确认条目）、`role`（`医保办对账岗` / `财务科结算岗`，词表外的值拒收）、`approver`（确认人署名，空串拒收）、`approved`（布尔）；确认时间由服务端写。返回 200 + 批次级确认状态（未确认条数、缺哪个岗位、缺几条、能不能提交）；请求体不合法返回 400 + `invalid_request_body` 并指名哪一项不对 |
| `POST /api/v1/batches/{id}/submit` | **提交这一批**（幂等提交区域平台）：先在**后端再校验一次**双人确认，成立才触发一轮运行 | 未完成双人确认返回 **409 + `confirmation_incomplete`**（`details` 给出未确认条数与缺哪个岗位），**连运行都不起、零外发调用**；批次不存在返回 404 + `batch_not_found`；成立则触发一轮八步流程，幂等键沿用 `<批次号>-<互认目录版本>`，同一批次重投不会产生第二次外发 |

CLI 是**排障通道**，不是交付面——交付面是常驻服务加实时界面。

`batches` / `rerun` / `export` / `verify-creds` / `replay` 这五条的 **stdout 恰好一个 JSON 文档**（成功与失败都是）：失败时给 `{"ok":false,"error":{"code","message","details"}}` 并以非零码退出，不吐半截文本。输出可以直接管道给 `jq`：

```bash
# 现在有几批卡在「待人工确认」
node src/cli.ts batches --db data/waiver.db | jq '.batches[] | select(.status=="held")'

# 凭据齐不齐、缺哪几个变量（报告里只有变量名）
node src/cli.ts verify-creds --scope regional_platform
```

入参也可以走 JSON：`--payload <文件|->`（`-` 读 stdin）或 `--payload-json '<字面量>'`，命令行参数覆盖 JSON 里的同名键。

### 错误与降级

| 场景 | 表现 | 处理方式 |
|------|------|----------|
| 交付文件缺必需列 | 整批不产出核对表 | 整批挂起并**指名缺哪一列**（批次口径不成立，须向平台补齐后重投） |
| 表头行未识别 | 整批不产出核对表 | 整批挂起，提示未识别出互认减免明细的列名 |
| 互认目录版本不在快照内 | 整批判不可判定 | **不用当前版本代算**；把交付版本与本地快照版本都写进结论 |
| 互认目录不可用 | 整批判不可判定 | 本批不判，指明目录快照读不到 |
| 项目不在互认目录内 | 该条判不可判定 | 不判减免，**也不判本院多收**（目录外项目本院没多收） |
| 目录内但未标注 HR 标志 | 该条判不可判定 | 未参加质量评价或评价不合格的项目不得按互认减免 |
| 经办人此刻没有对外提交结算权 | 批次不提交，挂在「已挂起」 | **不落库、不发送、零外发调用**；提交前重查授权位，查不到 / 查询报错 / 令牌过期一律拒绝，并指名缺哪一项授权 |
| 互认范围未覆盖本机构 | 该条判不可判定 | 指名项目与本机构编码 |
| 实体键缺失（机构 / 项目 / 目录版本） | 该条判不可判定 | 产出孤儿记录，指名缺哪个键；不猜值、不按 0 参与勾稽 |
| 金额缺失或不是合法数字 | 该条判不可判定 | 缺失 ≠ 0，该条不参与勾稽 |
| 应收口径不平 | 该条判有差异 | 写明目录原价、减免比例、应负担额与本院实收额 |
| 文件不是 OOXML 容器 | 走文本载荷分支 | 按 UTF-8 严格解码，失败回退 GB18030，并**标注实际编码** |
| 有人改写或删除已落库的步骤轨迹 / 审计 | 改动被数据库层拒绝 | 触发器直接 `RAISE(ABORT)`，错误里带 `append_only_violation`；**原行一字不变**，只能追加新行——事后补一条新记录，不改旧记录 |
| 读接口 `limit` 越界或游标不成对 | 该次请求 400 | 固定错误码 `invalid_pagination`，`details.reason` 说明是 `limit_out_of_range` 还是 `cursor_not_paired`；**不猜**——只有半个游标会让翻页漏行或重行，宁可拒掉 |
| 读接口的批次号不存在 | 该次请求 404 | 固定错误码 `batch_not_found`，`details.batch_no` 指名查的是哪一批 |
| 读接口的运行号不存在 | 该次请求 404 | 固定错误码 `run_not_found`，`details.run_id` 指名查的是哪一轮 |
| 运维通道的凭据不齐 | 命令非零退出 | 固定错误码 `ops_credentials_incomplete`，`details.missing_env_vars` **逐条点名缺哪个环境变量**；报告里只有变量名、没有值 |
| 运维通道参数不全或 JSON 入参不合法 | 命令非零退出 | 固定错误码 `ops_bad_request` / `ops_input_invalid`，`details.missing_param` 指名缺哪个参数；stdout 仍是 JSON 文档 |
| 重投的批次从没提交过（没有幂等 claim） | 命令非零退出 | 固定错误码 `ops_batch_not_settled`：没有可重投的幂等键就不许发，先跑核对并确认 |
| 幂等键含中文 / 空格（批次号不是 ASCII） | 该次提交零外发调用 | 固定错误码 `integration_config_invalid`：`Idempotency-Key` 只能是可打印 ASCII，请求头放不进去就不发——发不出去时那条错长得像「网络失败」，最容易被排查错方向 |
| 双人确认未成立就提交 | 该次提交 **409**，不受理 | 固定错误码 `confirmation_incomplete`，`details` 给出未确认条数、未确认条目编号与缺哪个岗位；**连运行都不起**，一次外发调用都没有。页面的禁用按钮只是提示，后端这道闸才是保证 |
| 确认请求体不合法（岗位不在词表内 / 确认人未署名 / 结论不是布尔） | 该次请求 400 | 固定错误码 `invalid_request_body`，`details.problems` 逐条指名哪一项不对；不落库、不改状态 |
| 确认只有一个人签，或同一个人顶两个岗位 | 该条仍判「待确认」 | 固定原因 `role_missing` / `same_approver`，抽屉与原因行写明「还缺 财务科结算岗 的确认」；驳回的理由留在审计里，不会被后来的确认覆盖 |

### 对接现有系统

| 方向 | 对端系统 | 形态 | 读写 | 凭据来源 |
|------|----------|------|------|----------|
| 入站 | 区域平台互认减免明细 | 文件投递（xlsx / GB18030 文本载荷） | 读 | 无（投递目录） |
| 入站 | 院内 HIS | 只读视图 `v_waiver_charge` | 读 | `HIS_DB_*` 环境变量 |
| 入站 | 区域平台互认目录 | HTTP GET（按目录版本） | 读 | `REGIONAL_PLATFORM_BASE_URL` + `REGIONAL_PLATFORM_TOKEN` |
| 出站 | 区域平台减免结算提交 | HTTP POST + `Idempotency-Key` | 写 | `REGIONAL_PLATFORM_BASE_URL` + `REGIONAL_PLATFORM_TOKEN` |
| 出站 | 院内医保结算台账 | HTTP POST + 同一幂等键 | 写 | `HIS_BASE_URL` + `HIS_TOKEN` |

出站字段规范、幂等语义、错误码表、超时与重投约定、冲正约定与凭据来源见
[`docs/interop-spec.md`](docs/interop-spec.md)——那份文件是院内信息科与区域平台厂商
对接时的唯一依据。凭据**全部只从环境变量读**，缺任何一项即**拒绝启动并指名变量**；
厂商私有字段差异全部收敛在**一个适配层**，对接时改适配层，不动规则层。

---

## 典型场景

### 场景 1：医保办结算日投件，先拿到一张能交差的核对表

1. 把区域平台下发的减免明细放进投递目录（文件名不限，内容是表格即可）。
2. 服务接手这一批，跑完目录版本核对、实体绑定与应收口径复算。
3. 拿到《互认减免核对表》：每条带原文行号、互认目录版本、依据条款号；差异项单列出来。

```bash
# 结算日投件后随时可以手动跑一遍核对（排障与复核用）
node src/cli.ts verify \
  --input inbox/waiver/<批次目录>/<交付文件>.xlsx \
  --out out/verdicts.csv

# 看某一条为什么被判成有差异
grep '^CASE-L0010' out/verdicts.csv
```

### 场景 2：信息科排查某批为什么没提交

1. 按批次号查这批的状态与执行轨迹。
2. 看它停在哪一步：是等人工确认，还是某一步超时了。
3. 错误码是固定词表，不用猜平台返回了什么。

```bash
# 看这批的结论分布与错误码
node src/cli.ts batches --batch <批次号>

# 按同一幂等键重投并先查回执，不新开批次
node src/cli.ts replay --batch <批次号>
```

### 场景 3：财务科从核对表入账

1. 对账岗把差异项筛出来，双人确认。
2. 导出核对表片段（CSV 贴工单，xlsx 做底稿）。
3. 确认过的批次幂等提交，拿回执号，回写院内台账。

```bash
# 现在就能跑：同一张表落两版（CSV 贴工单、xlsx 做底稿）
node src/cli.ts verify --input <批次文件> --out out/核对表.csv --xlsx out/核对表.xlsx

# 后续版本：按当前筛选导出（字段顺序与实时页一致）
node src/cli.ts export --batch <批次号> --verdict 有差异 --format xlsx --out out/差异项.xlsx
```

### 场景 4：医保办拿一条差异去和平台对账

1. 在核对表里点开那条「有差异」——右侧抽屉给出**原文行号、互认目录版本、依据条款号与原文摘录**。
2. 看**四项勾稽值**：金额合计与医保统筹基金支付 / 补充医疗保险支付 / 医疗救助支付 / 个人负担，差在哪一式、差多少，当场说得清。
3. 判不了的条目，抽屉**指名缺哪个键**（缺机构编码？缺个人负担？），不用回头翻原始文件猜。

```bash
# 同一条的详情（与核对表同源：同一批、同一遍判定）
curl -s "http://127.0.0.1:8787/api/v1/batches/<批次号>/cases/CASE-L0005" | jq '.detail.reconcile.identities'
```

### 场景 5：结算日两个人签字，签齐了才把这一批递出去

1. 医保办对账岗在核对表里点开一条「有差异」，右侧抽屉底部是**双人确认面板**：选岗位、署名、点「确认通过」。
2. 财务科结算岗用**另一个人**打开同一条，再签一次——面板上挂出「医保办对账岗已确认」徽标，第二个人看得到这一条是不是已经有人签过。
3. 页头的「提交区域平台」在两条都签齐之前一直是**禁用态**，旁边写着还差几条、缺哪个岗位；签齐后按钮才亮起来。
4. 按下提交：这一批走完八步，区域平台收到**一次**外发（带 `Idempotency-Key`），回执号回到批次状态；同批次再按一次，平台不会再收到第二次。

```bash
# 记一条双人确认（署名必填：没署名的确认不成立）
curl -s -X POST "http://127.0.0.1:8787/api/v1/batches/<批次号>/confirmations" \
  -H 'content-type: application/json' \
  -d '{"case_id":"CASE-L0005","role":"医保办对账岗","approver":"张三","approved":true}' | jq '.confirmation'

# 提交这一批（未签齐会被 409 拒绝，零外发调用）
curl -s -X POST "http://127.0.0.1:8787/api/v1/batches/<批次号>/submit" \
  -H 'content-type: application/json' -d '{}' | jq '.outcome'
```

### 场景 6：信息科上线前，把凭据位挨个验一遍

1. 起服务前先自查：报告里**只有环境变量名，没有凭据值**，缺哪个、缺在哪一段用途，逐条点名。
2. 缺变量时命令非零退出，把缺的那几个名字贴进运维工单即可，不用翻配置猜。
3. 凭据补齐后重跑一次，全绿才起服务——服务启动闸门用的是同一套口径。

```bash
# 全量自查：区域平台 / HIS 只读视图 / 院内台账回写，三段各报缺哪几个
node src/cli.ts verify-creds --scope all | jq '{missing, groups: [.groups[] | {scope, ok, missing}]}'

# 只看结算提交这一段
node src/cli.ts verify-creds --scope regional_platform
```

### 场景 7：医保办发现整批被判「不可判定」，查互认目录版本对不对得上

1. 交付文件里带的**互认目录版本**如果在本地快照里没有，整批判不可判定——不会拿今天的目录去算上个月的减免。
2. 结论分布里「不可判定」占满时，先看输出的「互认目录版本」行和批次号，对一下平台这次下发的是哪一版。
3. 要么把该版本快照补进目录，要么找平台重新下发——两条路都不需要改判定规则。

```bash
# 跑一次核对，先看它认的是哪一版互认目录
node src/cli.ts verify --input inbox/waiver/<批次目录>/<交付文件>.xlsx --out out/verdicts.csv

# 这一批的结论分布：一致 / 有差异 / 不可判定 各多少
tail -3 out/verdicts.csv
```

### 场景 8：信息科发现有一条被误签，撤回确认后重跑这一批

1. 撤回要**岗位 + 署名**，缺一样就不成立；撤回动作本身写审计表（只增不改），驳回理由不会被后来的确认盖掉。
2. 撤回后用**同一份明细**重跑这一批：批次号不变、轨迹**只增不改**（旧的那一轮仍查得到）。
3. 重跑不新开批次、不产生第二笔结算。

```bash
# 撤回本批的确认（岗位 + 署名都要给）
curl -s -X POST "http://127.0.0.1:8787/api/v1/batches/<批次号>/confirmations/withdraw" \
  -H 'content-type: application/json' \
  -d '{"role":"医保办对账岗","approver":"张三"}' | jq '.withdrawn_count'

# 用同一份明细再跑一遍这一批（批次号不变；operator 可给可不给）
curl -s -X POST "http://127.0.0.1:8787/api/v1/batches/<批次号>/rerun" \
  -H 'content-type: application/json' -d '{"operator":"李四"}' | jq '.outcome'
```

---

## 输出样例

### 终端输出

```
批次文件：tests/samples/waiver_batch_sample.xlsx
读取方式：ooxml（实际编码 ooxml）
表头行号：3
互认目录版本：CAT-EX-A（生效日 2026-01-01）
批次号：示例批次甲
条目数：8

[一致] CASE-L0004 | 原文行号 4 | 依据 国卫医发〔2022〕6号 第二十八条
    应收口径相符：目录原价 120.00 按减免比例 1 应由个人负担 0.00，本院实收 0.00，申报减免 120.00
[不可判定] CASE-L0006 | 原文行号 6 | 依据 医保结算清单字段规范 §3
    缺「机构编码」
[有差异] CASE-L0010 | 原文行号 10 | 依据 国卫医发〔2022〕6号 第二十八条
    应收口径不符：目录原价 120.00 按互认目录减免比例 1 应由个人负担 0.00，本院实收 120.00

结论分布：一致 2 · 有差异 1 · 不可判定 5 · 命中第十九条 0
核对表已写入：out/verdicts.csv
```

### 步骤轨迹（`workflow` 子命令输出片段）

八步里条件不成立的那几步标 **`skipped`**（跳过，不是失败），轨迹里写明为什么跳过；
运行整体仍是 `completed`，错误码为空。

```json
{
  "status": "completed",
  "step_count": 8,
  "skipped_count": 3,
  "error_code": null,
  "steps": [
    { "seq": 3, "step_id": "waiver_recompute", "status": "skipped",
      "condition": "field_exists:his_charge_lines", "condition_result": false,
      "error_code": null,
      "message": "按《流程定义》条件「field_exists:his_charge_lines」不成立（批次上下文里没有字段「his_charge_lines」），本步跳过（不是失败）" },
    { "seq": 6, "step_id": "idempotent_submit", "status": "skipped",
      "condition": "batch_attr_eq:confirm_ok:true", "condition_result": false,
      "error_code": null,
      "message": "按《流程定义》条件「batch_attr_eq:confirm_ok:true」不成立（批次属性「confirm_ok」当前值「false」，与条件「true」不一致），本步跳过（不是失败）" }
  ]
}
```

### 读接口与条目详情（JSON 返回）

实时页吃的就是这几份 JSON。**取不到的时候也是固定形状**——不用猜 HTTP 状态码，
错误码在词表内，`details` 指名是哪一项不对：

| 端点 | 返回什么 | 取不到时 |
|------|----------|----------|
| `GET /api/v1/batches` | 批次列表：状态、当前步、步骤轨迹、错误码；翻页游标是 `before` + `before_id` 两元组，**必须成对**回传 | 游标不成对 / `limit` 越界 → 400 + `invalid_pagination`（`details.reason` 说明是哪种） |
| `GET /api/v1/batches/{id}/cases/{case_id}` | 条目详情：举证四件套（原文行号 / 互认目录版本 / 依据条款号 / 依据原文摘录）+ 四项勾稽值 + 缺哪个键 + 确认状态 | 批次不存在 → 404 + `batch_not_found`；这一批没这一条 → 404 + `case_not_found`（**都不给空详情**） |
| `GET /api/v1/batches/{id}/ledger` | 核对表页数据：服务端筛选 + 服务端分页，浏览器只拿当前页 | 批次不存在 → 404 + `batch_not_found`（**不给空表**） |
| `GET /api/v1/batches/{id}/ledger.csv` | 按当前筛选导出 CSV（与屏幕列序逐格相等） | 同上 |

完整 JSON 片段（批次列表、条目详情、分页报错、确认与提交返回）见
[`docs/examples.md`](docs/examples.md)——那里放的是真跑出来的完整返回，不是示意。

```json
{
  "error": {
    "code": "invalid_pagination",
    "message": "分页参数不合法：limit 必须是 1–100 的整数，收到 101",
    "details": { "reason": "limit_out_of_range", "limit": 101, "min": 1, "max": 100 }
  }
}
```

### 《互认减免核对表》CSV 片段

CSV 版**带 UTF-8 BOM**（Windows 上的 Excel 打开不乱码），表头是中文列名；金额固定两位小数并带千分位，
取不到的金额写 `—`（**不是 0**）。xlsx 版是同一张表：列序与内容逐格相等，但金额列存的是**真数值**（带 `#,##0.00`
显示格式），财务科打开就能直接求和。

```csv
条目编号,机构编码,项目编码,居民标识,互认目录版本,原价,减免金额,收费金额,依据条款号,原文行号,结论,确认状态,依据原文摘录
CASE-L0004,H-EXEMPLAR-01,PRJ-EX-001,脱敏居民-001,CAT-EX-A,120.00,120.00,0.00,国卫医发〔2022〕6号 第二十八条；国卫医发〔2022〕6号 第十三条,4,一致,无需确认,
CASE-L0006,,PRJ-EX-001,脱敏居民-003,CAT-EX-A,120.00,120.00,0.00,医保结算清单字段规范 §3,6,不可判定,待确认,
CASE-L0010,H-EXEMPLAR-01,PRJ-EX-001,脱敏居民-006,CAT-EX-A,120.00,0.00,120.00,国卫医发〔2022〕6号 第十八条；国卫医发〔2022〕6号 第二十八条,10,有差异,待确认,
CASE-L0011,H-EXEMPLAR-01,PRJ-EX-001,脱敏居民-007,CAT-EX-A,120.00,—,0.00,医保结算清单字段规范 §3,11,不可判定,待确认,
```

> 「确认状态」单列一列：差异项有没有人签字，和这条判成什么，是两件不同的事——「待确认」「已确认」
> 「已驳回」「无需确认」四种状态各归各的（缺一方 / 同一人顶两岗都还只是**待确认**，不等于被否决）。

### 双人确认与提交（写入侧返回片段）

记一条确认成功时返回的是**批次级确认状态**：还剩几条没确认、缺哪个岗位、能不能提交，
一次说清（完整返回见 [`docs/examples.md`](docs/examples.md) 第 4 节）：

```json
// POST /api/v1/batches/<批次号>/confirmations → 200
{
  "confirmation": {
    "batch_no": "示例批次甲",
    "unconfirmed_count": 3,
    "unconfirmed_case_ids": ["CASE-L0005", "CASE-L0006", "CASE-L0007"],
    "confirmed_roles": ["医保办对账岗"],
    "missing_roles": ["财务科结算岗"],
    "denial_reason": "role_missing",
    "reason_zh": "还有 3 条待确认条目未完成双人确认，缺 财务科结算岗",
    "can_submit": false
  }
}
```

未完成双人确认就提交 —— **409，且零外发调用**：

```json
// POST /api/v1/batches/<批次号>/submit —— 未完成双人确认 → 409
{
  "error": {
    "code": "confirmation_incomplete",
    "message": "批次 示例批次甲 还有 3 条未完成双人确认（未确认不得提交结算），缺 财务科结算岗",
    "details": {
      "batch_no": "示例批次甲",
      "unconfirmed_count": 3,
      "unconfirmed_case_ids": ["CASE-L0005", "CASE-L0006", "CASE-L0007"],
      "missing_roles": ["财务科结算岗"],
      "denial_reason": "role_missing"
    }
  }
}
```

### 样例文件

```text
tests/samples/
├── waiver_batch_sample.xlsx            # 真 OOXML：两行合并表头、合并单元格、空值行、缺列行、目录外项目
├── waiver_batch_sample.gb18030.xlsx    # 扩展名是 xlsx、内容是 GB18030 制表符文本的旧式导出
└── catalog-snapshot.json               # 互认目录快照（版本号 + 生效日 + 项目清单 + HR 标志 + 互认范围）
```

样例中的机构编码、项目编码、居民标识、批次号均为脱敏占位（`H-EXEMPLAR-01`、`PRJ-EX-001`、`脱敏居民-001`、`示例批次甲`），不指向任何真实机构或居民。

---

## 概念 / 实测对照

### 视觉目标

视觉目标卡见 [`docs/concepts/visual-target.md`](docs/concepts/visual-target.md)：起始态（空态给出「把交付文件投进投递目录」的下一步动作）、首个可用瞬间（一批明细读完，轨迹条走完第一步）、成形态（批次列表 + 步骤轨迹条 + 核对表 + 详情抽屉，一屏一个主角是轨迹条）。该文件写明配色、版式、信息层级与「用当前依赖真能做出来」的约束，没有伪造概念图。

### 实测证据

最终实测截图在 [`docs/screenshots/`](docs/screenshots/)：**真起的工作台进程、真投的 1500 行批次、真渲染的页面**（本机 Chrome headless 走 CDP 驱动，不是设计稿、不是概念图）。采集命令 `node scripts/capture_screenshots.mjs`（需要本机装 Chrome/Chromium）。

六种必备状态：

| 状态 | 截图 | 是怎么触发的（都是真触发，不是摆拍） |
|------|------|--------------------------------------|
| 满数据 | ![满数据](docs/screenshots/main-full-data-1440.png) | 投 1500 行真实形态批次，服务接手跑完八步：批次列表 1,500 条、八步轨迹（5 步已完成 / 3 步已跳过）、核对表 50 行带原文行号与依据条款号、分页「第 1 / 30 页」 |
| 空态 | ![空态](docs/screenshots/state-empty-1440.png) | 投递目录里还没有批次文件时的第一屏：空态写明「把 xlsx 投进 ./inbox/waiver/，服务会自动接手」 |
| 加载态 | ![加载态](docs/screenshots/state-loading-1440.png) | 真拦下批次列表接口与实时通道（CDP `Fetch`），骨架屏停在屏幕上：批次列表是骨架条，核对表是骨架行，八步全「未开始」 |
| 错态 | ![错态](docs/screenshots/state-error-ledger-1440.png) | 真把批次文件从盘上删掉 → 核对表读接口真回 404 → 页面真画错态块，带后端原话与「重新取数」按钮 |
| 禁用态 | ![禁用态](docs/screenshots/state-disabled-submit-1440.png) | 批次有差异还没确认：提交按钮是**禁用态**，原因行写「182 条差异待确认，其中 182 条缺医保办对账岗确认、182 条缺财务科结算岗确认」 |
| 焦点可见 | ![焦点可见](docs/screenshots/state-focus-visible-1440.png) | 真按 Tab 键（不是调 `focus()`）：「刷新」按钮亮起焦点环 |

另有**真实错误分类**的一张——区域平台替身真回 HTTP 401，后端真把它归成固定错误码：

| 图 | 看什么 |
|----|--------|
| ![凭据失效](docs/screenshots/state-error-credentials-1440.png) | 「目录版本核对」步**失败**，步上挂着真实固定错误码 `platform_credentials_expired` 与后端原话「区域平台拒绝本次请求：令牌无效或无权限（HTTP 401）——请信息科核对 REGIONAL_PLATFORM_TOKEN」 |

四档视口（验证 390 档抽屉改全屏、四档都不横向溢出）：

| 宽度 | 截图 |
|------|------|
| 1440 | ![1440](docs/screenshots/width-1440.png) |
| 1024 | ![1024](docs/screenshots/width-1024.png) |
| 768 | ![768](docs/screenshots/width-768.png) |
| 390 | ![390](docs/screenshots/width-390.png) |

主路径收口另有两张（结算完成后的样子）：

| 图 | 看什么 |
|----|--------|
| ![结算完成](docs/screenshots/main-path-batch-list.png) | 批次走完八步 → 双人确认签齐 → 幂等提交拿回执 → 回写院内台账 → 归档后的完整一屏，核对表 4 行逐条带原文行号、互认目录版本与依据条款号 |
| ![服务刚起](docs/screenshots/main-path-empty-state.png) | 服务刚起、投递目录还是空的一屏：提交按钮禁用并写明原因，八步全「未开始」 |

两张**产物证据**（内容是真跑出来的，不是手写的样例）：

| 图 | 看什么 |
|----|--------|
| ![终端会话](docs/screenshots/artifact-cli-batches-terminal.png) | `node src/cli.ts batches --db … \| jq .` 的**真实 stdout**（截图前先 `JSON.parse` 过一遍，确认能直接管道给 jq） |
| ![导出核对表](docs/screenshots/artifact-exported-ledger.png) | `node src/cli.ts export …` **真实导出**的《互认减免核对表》前 11 行：13 列、金额列右对齐、依据条款号逐条带文号、原文行号可回指 |

> **诚实标注**：上面每一张**都是实测**——服务真跑着、批次真投进去、接口真按上面的方式失败。没有一张是设计稿或概念图。**视觉目标**在 [`docs/concepts/visual-target.md`](docs/concepts/visual-target.md)（结构化目标卡，没有伪造概念图），它描述的是「应该长成什么样」，与实测图有明确差距：目标卡里「首个可用瞬间」画的是一批明细读完的中间态，实测里第一批永远是八步跑完后一次性呈现（结算日不该让人盯着半截结果猜）；另外详情抽屉在实测图里是空的——真实条目要点了行才出，静态截图拍不到抽屉展开态。**不生成「事后效果图」来抹平这些差距。**

界面骨架与双人确认另有各阶段真实渲染图（同样是真浏览器截图，但数据是静态样例、抽屉是占位版式），分别在 [`docs/skeleton-preview/`](docs/skeleton-preview/) 与 [`docs/confirm-preview/`](docs/confirm-preview/)：复现命令 `npm run preview:capture` 与 `node scripts/capture-confirm-preview.mjs`。

---

## 架构与数据流

```
┌──────────────────────────── 区域平台交付 ────────────────────────────┐
│  互认减免明细 xlsx（GB18030 / 合并表头 / 合并单元格 / 脏行 / 缺列）    │
│  互认目录快照（按目录版本，HR 标志 + 互认范围 + 减免比例）            │
│  院内 HIS 只读视图 v_waiver_charge                                   │
└───────────────────────────────┬──────────────────────────────────────┘
                                ▼
                    ┌───────────────────────────┐
                    │ 取数适配层                │  厂商私有字段差异只落这一层
                    │ xlsx-waiver / his-db /    │
                    │ regional-catalog          │
                    └───────────┬───────────────┘
                                ▼
                    ┌───────────────────────────┐
                    │ 统一内部结构 WaiverRecord │  金额一律「分」整数
                    │ 缺失（null） ≠ 零（0）    │  保留 source_line_no
                    └───────────┬───────────────┘
                                ▼
        ┌───────────────────────────────────────────────┐
        │ 判定内核                                        │
        │  实体绑定（机构 × 项目 × 目录版本）→ 孤儿记录    │
        │  目录符合性（目录内 + HR 标志 + 范围覆盖）      │
        │  必填非空（缺失 ≠ 零）                          │
        │  应收口径复算（目录原价 × 减免比例 vs 本院实收） │
        └───────────┬───────────────────────────────────┘
                    ▼
        ┌───────────────────────────────────────────────┐
        │ 四态结论 + 依据条款号 + 来源行号 + 目录版本     │
        │ 一致 / 有差异 / 不可判定 / 命中第十九条          │
        └───────────┬───────────────────────────────────┘
                    ▼
      ┌─────────────────────────┐        ┌──────────────────────────┐
      │ 《互认减免核对表》CSV/xlsx│        │ 实时工作台（常驻服务）      │
      │ 差异项 → 双人确认        │        │ 批次列表 / 轨迹条 / 抽屉   │
      └───────────┬─────────────┘        └──────────────────────────┘
                  ▼
      ┌──────────────────────────────────────────────────────────────┐
      │ 幂等提交（Idempotency-Key: <批次号>-<目录版本>）→ 回执核对      │
      │ → 回写院内医保结算台账（失败置 pending_writeback，不阻断主提交） │
      └──────────────────────────────────────────────────────────────┘
```

### 关键不变量

- **幂等键唯一**：`<批次号>-<目录版本>` 是提交前先落的 claim 行的唯一键；命中既有 claim 直接短路，同批次重投不产生第二次外发调用。
- **状态词表固定**：批次状态与步骤状态都是固定枚举，数据库层用 CHECK 约束挡住自由文本；「跳过」与「失败」是两个不同的态，混为一谈会让可提交的批次被当成出错批次反复重跑。
- **缺失 ≠ 零**：金额字段缺失一律走 missing 分支，不按 0 参与勾稽；报缺不得被当成合规。
- **失败不静默改数据**：回执号与批次号不匹配 → 整批挂起并记错误码，不静默改数；平台部分成功按条落库，已受理的条不回滚。
- **审计只增不改**：每条判定都回指原文行号、目录版本与依据条款号；步骤轨迹与审计表在数据库层拒绝 UPDATE / DELETE。
- **孤儿记录指名缺哪个键**：实体键解不开就返回孤儿记录，不猜值、不合并行。
- **翻页用 keyset，不用 offset**：批次列表与运行历史都按「上一页最后一行」翻页；结算日批次持续新增，offset 分页会让同一行重复出现或整行漏掉——核对表上漏一行就是漏一笔。游标两元组（时间戳 + 行 id）必须成对，缺一就拒。

---

## 安全与合规边界

- **只判费用侧**：跨院检查的临床结果是否一致，本产品不判——院内只有收费行、没有原始报告，判了就是编。
- **不出诊断或治疗建议，不代签任何文书**：本产品只产出费用侧核对结论与依据。
- **居民标识脱敏**：核对表里的居民标识只作实体键使用，不落姓名、证件号等直接身份信息。
- **凭据不入库不入日志**：令牌与口令只从环境变量读；审计记录只写「用了哪个变量名」，不写变量值。
- **本轮不提供冲正与撤回**：已提交到区域平台的结算单据如何冲正，走区域平台既有流程，本产品不提供也不在界面上暴露不可用的撤回入口。

---

## 验收与自检

| 验收项 | 命令 | 期望结果 |
|--------|------|----------|
| 竖切回归测试 | `node --test tests/vertical-slice.test.ts` | 10 条用例全绿（合并表头、合并单元格回落、缺列行、目录外项目、缺失≠零、GB18030 读取） |
| 全量回归测试 | `npm test` | 全量用例全绿（896 条 / 0 失败） |
| 端到端竖切 | `npm run verify` | 8 条记录，结论分布 2 一致 / 1 有差异 / 5 不可判定，`out/verdicts.csv` 落盘 |
| 核对表字段齐备 | `head -2 out/verdicts.csv` | 表头为中文列名，含「依据条款号」「原文行号」「结论」「确认状态」「依据原文摘录」，数据行非空 |
| 核对表两版一致 | `node --test tests/export/ledger.test.ts` | 15 条用例全绿：CSV 与 xlsx 行数、列序、每格内容逐项相等；金额无浮点尾巴；筛选导出只含筛选内条目；xlsx 能被本产品读回 |
| GB18030 旧式导出 | `node src/cli.ts verify --input tests/samples/waiver_batch_sample.gb18030.xlsx --out out/gb.csv` | 读出 2 条，输出标注「实际编码 gb18030」 |
| 目录外项目不判多收 | `grep 'CASE-L0009' out/verdicts.csv` | 结论为「不可判定」，依据含「第十三条」 |
| 金额不平判有差异 | `grep 'CASE-L0010' out/verdicts.csv` | 结论为「有差异」，依据含「第二十八条」 |
| 合并单元格回落 | `grep 'CASE-L0012' out/verdicts.csv` | 居民标识为 `脱敏居民-007`（来自 F11:F12 合并），来源行号 12 |
| 样例可重跑 | `npm run make:samples` | 重新生成两份样例文件，内容一致 |
| 界面骨架七态 | `node --test tests/web/skeleton.test.mjs` | 31 条断言全绿：按钮默认/悬停/按下/焦点可见/禁用/加载 + 空态 + 错态齐备 |
| 骨架样式无裸值 | 同上（令牌先行用例） | 业务样式与页面里裸色值 0 处、px 字号 0 处，引用的令牌全部在 `tokens.css` 中存在 |
| 骨架三档不塌 | 同上（真实浏览器用例，本机 Chrome headless 实测） | 1440 / 1024 / 768 下页面、轨迹条、核对表均无横向溢出 |
| 图标本地打包 | `npm run icons:bundle` | 25 个 Lucide 图标落到 `src/web/icons/`，页面 `<use>` 全部命中 sprite 内的 symbol，零 emoji |
| 骨架预览可复现 | `npm run preview:capture` | 三档宽度 + 全页共 4 张真实渲染图落到 `docs/skeleton-preview/` |
| 读模型分页边界 | `node --test tests/workflow/runs.test.ts` | 20 条用例全绿：`limit=0` / `limit=101` 被拒；`before` 与 `before_id` 必须成对；批次新增后翻页不重复不漏行；SQLite 与内存两套来源逐字段相等 |
| 读接口三个端点 | `node scripts/probe-read-model.mjs --db <留痕库> --http 8787` 后 `curl` | 批次列表 / 某批运行历史 / 单轮详情都返回规范 JSON；批次或运行号不存在给 404 + 固定错误码 |
| 读接口可取数 | `node scripts/probe-read-model.mjs --db <留痕库> --batch <批次号>` | 打印该批的运行状态、当前步与八步轨迹（JSON 出，可管道给 `jq`） |
| 详情抽屉 | `node --test tests/web/drawer.test.ts` | 31 条用例全绿：举证四件套 / 四项勾稽值（缺失给「—」并指名）/ 孤儿记录指名缺哪个键 / Esc 关闭且焦点归位 / 详情端点 200 与 404 固定码 |
| 抽屉真实渲染 | `node scripts/capture-drawer-preview.mjs` | 4 张真实渲染图落到 `docs/drawer-preview/`（勾稽平 / 勾稽不平 / 孤儿记录 / 窄屏） |
| 双人确认与提交闸门 | `node --test tests/web/confirm.test.ts` | 18 条用例全绿：单人确认不成立 / 同一人顶两岗不成立 / 双人确认成立 / 未确认时按钮禁用且写明差几人差哪几条 / 未确认就提交被 409 拒绝且零外发调用 / 确认写审计表且只增不改 / SSE 推 `confirmation_changed` |
| 提交是真外发 | 同上（本地「区域平台」替身走真 HTTP） | 确认齐了按提交 → 平台恰好收到 1 次 `POST /api/v1/interop/waiver-settlements`，`Idempotency-Key` = `<批次号>-<目录版本>`，回执核对步 `done`；同批次再提交 → 平台不再收到第二次外发 |
| 没人按按钮不自动提交 | 同上 | 三个岗位签齐后等 1.2 秒（十余轮投递目录扫描）：区域平台收到 0 次外发、批次仍挂 `held`、运行数不变——**确认不是提交的前提后果，钱不会自己出去** |
| 确认面板真实渲染 | `node scripts/capture-confirm-preview.mjs` | 4 张真实渲染图落到 `docs/confirm-preview/`（禁用态 + 原因行 / 确认面板 / 签了一条 / 签齐后按钮解除禁用） |
| 金标准混淆矩阵与门槛 | `npm run gold:matrix` | 四项门槛全达标：precision 0.9697 ≥ 0.90、recall 1.0000 ≥ 0.85、拒判率 0.3871 ≥ 0.15、false_accept_on_undetermined = 0（零容忍红线）；报告含 4×4 混淆对与逐条错例清单 |
| 三种取数形态一致 | `npm run conformance:check` | 同一份样例走文件投递 / HIS 只读视图 / 区域互认目录，产出同一内部结构（逐字段相等，违反 0 / 业务差异 0），报告落 `reports/conformance-report.md` |
| 手工基线对照 | `npm run bench` | `reports/benchmark.md` 两列并排：1500 行批次上本产品 68 ms 对手工 5.25 小时，差异条数两侧逐行行号相等 |
| 破坏性写动作 | `node --test tests/api/destructive.test.ts` | 12 条用例全绿：撤回确认要岗位 + 署名（缺一 400 + `invalid_request_body`）、重跑批次号不变且轨迹只增不改、非法状态迁移被拒 |
| 主路径端到端 | `npm run e2e:main-path` | 10 条用例全绿：真起服务 → 真投批次 → 八步跑完 → 核对表 → 双人确认 → 幂等提交拿回执 → 归档，全链路通 |
| 对接契约 | `npm run test:contract` | 7 条用例全绿：出站字段规范、幂等键语义与固定错误码表（协议替身只在测试层） |

---

## 项目结构

```
interop-waiver-settlement/
├── config/
│   └── waiver-flow.yaml            # 《互认减免核对流程定义》：八步、每步超时上限与条件表达式（声明式契约）
├── src/
│   ├── adapters/
│   │   ├── zip.ts                 # 最小 ZIP 读取器（零依赖）：中央目录 + deflate 解压，判「是不是 xlsx 容器」
│   │   ├── xml.ts                 # 最小 XML 解析器：把 OOXML 解析成可遍历节点树，保留属性与文本
│   │   ├── ooxml.ts               # 工作簿读取：共享字符串、单元格、合并区间，合并单元格可回落
│   │   ├── column-map.ts          # 入站列名 ↔ 内部字段的单一映射表 + 核对表字段顺序
│   │   ├── waiver-record.ts       # 内部统一结构 WaiverRecord（金额用「分」整数，缺失 ≠ 零）
│   │   ├── xlsx-waiver.ts         # 文件投递适配器：编码探测、表头定位、脏行/缺列处置、来源行号
│   │   ├── his-db.ts              # 院内 HIS 只读视图适配器：v_waiver_charge 取数与固定错误码
│   │   ├── oracle-driver.ts       # Oracle 驱动装配（oracledb 为可选依赖，缺依赖时报错而非静默降级）
│   │   ├── regional-catalog.ts    # 区域平台互认目录适配器：按目录版本 HTTP GET，凭据从环境变量读
│   │   ├── regional-http.ts       # 区域平台 HTTP 客户端：超时 / 网络失败分类，错误码固定
│   │   └── conformance.ts         # 三种取数形态的一致性口径：同一份样例产出同一内部结构
│   ├── export/
│   │   ├── ledger.ts              # 《互认减免核对表》内部结构：列顺序、金额口径、确认状态、筛选口径（实时页与导出共用）
│   │   ├── csv.ts                 # CSV 写入：UTF-8 BOM、千分位、引号转义、公式注入防护；另带回读解析器
│   │   ├── xlsx.ts                # xlsx 写入：金额列存真数值，表头冻结 + 自动筛选（给财务科做账）
│   │   ├── xlsx-writer.ts         # OOXML 工作簿写入器（零依赖）：样式、列宽、冻结窗格、自动筛选
│   │   ├── zip-writer.ts          # 最小 ZIP 写入器（零依赖）：不写修改时间，同一份数据两次导出逐字节一致
│   │   └── index.ts               # 导出层出口：CSV 与 xlsx 两版从同一内部结构导出
│   ├── rules/
│   │   ├── entity.ts              # 实体绑定：机构 × 项目 × 目录版本；缺键产出孤儿记录并指名
│   │   ├── catalog.ts             # 目录符合性：清单内 / HR 标志 / 互认范围；目录版本随批次冻结
│   │   ├── payable.ts             # 应收口径复算：检查/化验类不得再收 + 应收 = 原价×(1−比例)+诊查费+已声明会诊费
│   │   ├── money.ts               # 金额工具：分整数、0.01 元容差、缺失 ≠ 零、浮点误差不得翻转结论
│   │   ├── charge-classes.ts      # 14 类费用名称与顺序的单一真源（判定 / 出站报文 / 导出共用）
│   │   ├── required.ts            # 必填非空校验：「缺失 ≠ 零」判据原语，供全判定内核复用
│   │   ├── reconcile.ts           # 勾稽恒等式与 14 类费用合计（R5 / R6），依据条款号固定
│   │   ├── payment-items.ts       # 勾稽项与恒等式的单一真源：七项金额映射与两式定义
│   │   ├── refuse.ts              # 第十九条六种重新检查情形：枚举 + 证据要件，命中即不判减免
│   │   └── verdict.ts             # 四态结论 + 依据条款号 + 来源行号 + 目录版本（各判定模块的汇流点）
│   ├── workflow/
│   │   ├── definition.ts          # 流程定义模型：YAML → 规范 JSON，12 条不变量与固定错误码校验
│   │   ├── yaml.ts                # YAML 子集解析器（零依赖，不支持的语法报错而不是静默吞掉）
│   │   ├── errors.ts              # 固定错误码词表 + 中文处置说明 + 分类 + 可重试标记
│   │   ├── inbox.ts               # 投递目录监听：批次发现 + 文件大小稳住才算落地完成 + 文件签名（变了才重跑）
│   │   ├── engine.ts              # 触发匹配 + 顺序执行器（先求条件再执行）+ 只增不改的运行轨迹
│   │   ├── condition.ts           # 条件求值：五种有限算子 + 批次结论取最严重一态 + 批次属性表
│   │   ├── authority.ts           # 运行前 fail-closed 授权闸门：重查此刻的授权位，查不到即拒绝
│   │   ├── batch-state.ts         # 批次状态词表与投影（授权拒绝 → 停在「已挂起」）
│   │   ├── state.ts               # 批次状态机 + 双人确认口径（两个岗位各一人；缺一方不成立）+ 未确认不得提交的前置校验
│   │   ├── idempotency.ts         # 幂等 claim：唯一键、claim 状态机、重复提交短路
│   │   ├── receipt.ts             # 回执核对：受理 / 拒绝条目状态 + 拒绝原因固定码 + 回执号不匹配即挂起
│   │   ├── timeout.ts             # 每步超时预算与超时中断（迟到结果不写回）
│   │   ├── partial-progress.ts    # 失败 / 超时后已完成步骤的结论与中间结果保留（可查、可原样重投）
│   │   ├── runs.ts                # 运行态读模型：keyset 分页（游标两元组必须成对）+ status/current_step/trace/error_code 投影
│   │   └── handlers.ts            # 八步业务动作处理器（动作 → 处理器映射）
│   ├── outbound/
│   │   ├── regional-submit.ts     # 出站写①：区域平台减免结算提交（真实 POST + 幂等键 + 回执解析 + 重试退避）
│   │   └── his-writeback.ts       # 出站写②：院内医保结算台账回写（同幂等键 + 回执号；失败置 pending_writeback 不阻断主提交）
│   ├── api/
│   │   ├── router.ts              # 读接口路由：GET /api/v1/batches 与 /api/v1/batches/{id}/runs，失败也是固定码
│   │   ├── ledger.ts              # 核对表读侧：服务端筛选 + 分页（页大小 50/100/200）+ 四态分布 + 可选筛选值
│   │   ├── case-detail.ts         # 条目详情（详情抽屉）：举证四件套 + 四项勾稽值 + 缺哪个键（与核对表同源）
│   │   ├── confirm.ts             # 写入侧路由：记双人确认 + 提交这一批（后端再校验一次确认，409 拒绝零外发）
│   │   ├── destructive.ts         # 两个破坏性写动作：撤回确认与重跑；二次确认 + 审计留痕 + 非法状态迁移被拒
│   │   └── http-server.ts         # 用 node:http 把读接口挂成真服务（内网自部署不引 Web 框架）
│   ├── server/
│   │   ├── serve.ts               # 常驻服务入口（npm start）：一个进程同时起静态页 / REST / SSE / 目录监听
│   │   ├── workbench.ts           # 工作台运行时装配：投递目录 + 引擎 + 读模型 + 事件总线的组装口径
│   │   ├── event-bus.ts           # 进程内事件总线：状态迁移 / 步骤跑完 / 确认变化 → 推给 SSE
│   │   ├── sse.ts                 # SSE 帧格式、心跳注释帧与客户端重连退避参数
│   │   └── static-files.ts        # 静态文件挂载与内容类型判定（含目录穿越防护）
│   ├── store/
│   │   ├── schema.ts              # SQLite 单文件建库与迁移：runs / step_traces / audit + 四个只增不改触发器
│   │   ├── credentials.ts         # 凭据来源口径：只记环境变量名，落库前抹掉凭据值
│   │   ├── sqlite-store.ts        # 写入层：只有 append 方法，轨迹与审计改不动、删不掉
│   │   ├── batch-store.ts         # 批次状态投影落库：状态迁移事件与当前状态
│   │   ├── audit-store.ts         # 审计写入：操作人 / 时间 / 凭据变量名 / 确认与撤回留痕
│   │   ├── receipt-store.ts       # 回执落库：受理与拒绝条目按条存，部分成功不回滚
│   │   ├── run-read-source.ts     # 读来源：keyset 谓词下推到 SQL（批次新增后翻页不重复不漏行）
│   │   └── index.ts               # 存储层出口：接口与实现的统一装配
│   ├── ops/
│   │   ├── commands.ts            # 运维子命令装配：batches / rerun / export / verify-creds 的上下文与引擎组装
│   │   ├── protocol.ts            # 运维通道协议：stdout 恰好一个 JSON 文档 + 固定错误码与退出码
│   │   ├── replay.ts              # 重投：先查回执，查不到才用同一幂等键重投，不新开批次
│   │   ├── credentials.ts         # 凭据位口径：按 scope 逐项核对，只报变量名不报值
│   │   └── index.ts               # 运维层出口
│   ├── observability/
│   │   ├── log.ts                 # 结构化日志：日志级别与事件词表（无自由文本状态）
│   │   ├── run-logger.ts          # 引擎事件 → 日志事件映射 + 单轮运行摘要落盘
│   │   ├── summary.ts             # 运行摘要与四态结论计数
│   │   └── index.ts               # 可观测层出口
│   ├── web/                       # 浏览器工作台（常驻服务 + 实时界面的前端侧）
│   │   ├── index.html             # 主屏骨架：批次列表 / 步骤轨迹条 / 核对表 / 详情抽屉 + 状态样板
│   │   ├── app.js                 # 前端装配：批次列表取数 + SSE 实时刷新 + 轨迹条与批次联动
│   │   ├── trace.js               # 步骤轨迹条：定义顺序 × 已跑轨迹 → 八步五态视图（纯函数，可单测）
│   │   ├── ledger.js              # 《互认减免核对表》页：表头 / 数据行 / 分页条 / 筛选下拉渲染（纯函数，可单测）
│   │   ├── drawer.js              # 条目详情抽屉：举证四件套 / 勾稽四项 / 缺哪个键 + Esc 关闭与焦点归位（纯函数 + 控制器）
│   │   ├── confirm.js             # 双人确认与提交闸门：提交按钮禁用态 + 原因行 + 逐条确认面板（纯函数，可单测）
│   │   ├── dialog.js              # 破坏性动作的二次确认对话框（焦点困住 + Esc 关闭）
│   │   ├── toast.js               # 轻提示：写操作完成与失败反馈（不用原生 alert）
│   │   ├── states.js              # 六种页面状态的渲染件：加载 / 空 / 错 / 禁用 / 焦点 / 满数据
│   │   ├── html.js                # 共用 HTML 转义（批次号 / 步骤名 / 错误信息一律先转义再进 DOM）
│   │   ├── styles/app.css         # 业务样式：只消费 tokens.css 变量，禁裸色值 / 裸字号
│   │   └── icons/                 # Lucide 本地打包：sprite.svg + 单图标 + ISC 许可
│   ├── runtime.ts                 # 运行时装配：默认路径、读取环境变量、缺变量即拒的启动闸门
│   └── cli.ts                     # 运维通道入口：verify / workflow / batches / rerun / export / verify-creds / replay
├── design-system/default/
│   ├── tokens.css                 # 设计令牌唯一真源：中性层 / 主色 / 语义四色 / 字阶 / 间距 / 动效四档
│   ├── tokens.json                # 与 CSS 同源的结构化副本
│   └── MASTER.md                  # 组件规范、禁用清单与交付前自检
├── scripts/
│   ├── make-sample-xlsx.mjs       # 造真实形态样例（真 OOXML + GB18030 文本载荷），可重跑
│   ├── make-drawer-sample.mjs     # 造详情抽屉样例（带结算清单支付分项区，四种情形），可重跑
│   ├── gen-batch.mjs              # 合成压力批次（1500–3000 行，可重跑、断网降级；写进金标准目录直接报错）
│   ├── bundle-icons.mjs           # 图标本地打包：lucide-static → src/web/icons/（npm run icons:bundle）
│   ├── capture-preview.mjs        # 骨架期真实渲染截图 → docs/skeleton-preview/（npm run preview:capture）
│   ├── capture-trace-preview.mjs  # 轨迹条真实渲染截图（真起服务 + 真投批次）→ docs/trace-preview/
│   ├── capture-ledger-preview.mjs # 核对表页真实渲染截图（真起服务 + 真投样例批次）→ docs/ledger-preview/
│   ├── capture-drawer-preview.mjs # 详情抽屉真实渲染截图（真起服务 + 真点行开抽屉）→ docs/drawer-preview/
│   ├── capture-confirm-preview.mjs # 双人确认与提交禁用态真实渲染截图（真签真点）→ docs/confirm-preview/
│   ├── capture-states-preview.mjs # 六种页面状态真实渲染截图 → docs/states-preview/
│   ├── capture_screenshots.mjs    # 最终实测截图：真起服务 + 真投 1500 行批次 + 六态 + 四档视口 → docs/screenshots/
│   ├── probe-read-model.mjs       # 读模型探针：打印批次列表 JSON，或起读接口服务给 curl 用（npm run probe:read-model）
│   ├── probe-regional-catalog.mts # 区域平台互认目录探针：真 GET 目录并打印版本与项目数
│   ├── probe-regional-submit.mts  # 区域平台结算提交探针：真 POST 并打印回执与幂等键
│   ├── probe-his-writeback.mts    # 院内台账回写探针：真 POST 并打印回执
│   ├── annotate-review.mjs        # 金标准双人标注冲突比对 → tests/gold/conflicts.jsonl
│   ├── basis-hashes.mjs           # 依据快照 sha256 校验（条款级 + 文件级）
│   ├── gold-matrix.mjs            # 混淆矩阵与四项门槛校验 → reports/gold-matrix.*
│   ├── gold-module-*.mjs          # 八个判定模块各自的金标准对拍报告
│   ├── benchmark-manual.ts        # 本产品端到端计时与规模基线
│   ├── benchmark-baseline.ts      # 手工对账基线工时模型（6 张透视表口径）
│   ├── conformance-check.mjs      # 三种取数形态的一致性核对（npm run conformance:check）
│   ├── lib/                       # 脚本侧共用件：CDP 驱动 / xlsx 写入 / 基准内核 / 一致性夹具
│   └── gb18030_encode.py          # GB18030 编码辅助（仅开发期造数据用）
├── tests/
│   ├── vertical-slice.test.ts     # 竖切回归：10 条用例覆盖最容易错的几处
│   ├── gold/                      # 金标准：人工标注夹具 / 双人冲突复核 / 门槛 / 六情形码
│   │   └── catalog/               # 两版互认目录快照（版本升级只增不改，旧版本仍可回指）
│   ├── stress/                    # 压力批次与扰动清单（生成数据，不参与通过判定）
│   ├── samples/                   # 样例交付文件、互认目录快照与授权快照（脱敏占位）
│   ├── rules/                     # 判定内核验收：实体 / 目录 / 应收 / 拒判 / 勾稽 / 必填 / 四态
│   ├── workflow/                  # 流程引擎验收：定义 / 引擎 / 跳过 / 超时 / 授权 / 幂等 / 回执 / 状态 / 读模型
│   ├── adapters/                  # 取数适配层验收：文件投递 / HIS 只读视图 / 区域目录 / 三路一致性
│   ├── outbound/                  # 出站写验收：区域平台提交 + 院内台账回写（幂等键与回执核对）
│   ├── contract/                  # 对接契约验收：字段规范、幂等语义、错误码表（协议替身只在测试层）
│   ├── store/                     # 存储层验收：只增不改 / 审计 / 迁移 / 批次与回执落库
│   ├── api/                       # 写入侧与破坏性动作的端到端验收
│   ├── cli/                       # 运维通道验收：JSON 输出形状、退出码与错误码
│   ├── export/                    # 核对表导出验收：两版逐格相等、筛选与金额格式
│   ├── observability/             # 可观测性验收：日志事件词表与运行摘要
│   ├── web/                       # 界面验收：骨架 / 轨迹 / 核对表 / 抽屉 / 确认 / 状态 / 主路径 e2e / UI 机检
│   ├── benchmark/                 # 手工基线对照 benchmark 的断言
│   └── fixtures/conformance/      # 一致性夹具：同一份样例走三种取数形态
├── docs/
│   ├── DESIGN.md                  # 设计系统摘要：色板 / 字阶 / 间距栅格 / 七态清单 / 降级约定
│   ├── ui-stack.md                # UI 技术选型六项决策（研究期定的，项目内真源）
│   ├── interop-spec.md            # 对接规范：出站字段、幂等语义、错误码表、超时与重投约定
│   ├── baseline-workflow.md       # 手工对账基线口径（6 张透视表逐表口径与参数取值依据）
│   ├── reference-ground.md        # 机制对照：源产品主能力 → 本产品行为（只写机制与代码位置）
│   ├── examples.md                # 输出样例全集：终端回显 / 轨迹 / 读接口 / 条目详情 / 核对表
│   ├── basis/                     # 规则依据原文快照与逐条摘录（含文号、条款号、sha256）
│   ├── concepts/visual-target.md  # 视觉目标卡（起始态 / 首个可用瞬间 / 成形态）
│   ├── screenshots/               # 最终实测截图目录（六种必备状态 × 四档宽度 + 产物证据）
│   ├── skeleton-preview/          # 骨架期真实渲染预览图（Chrome headless，非最终实测证据）
│   ├── trace-preview/             # 轨迹条真实渲染预览图（Chrome headless，非最终实测证据）
│   ├── ledger-preview/            # 核对表页真实渲染预览图（Chrome headless，非最终实测证据）
│   ├── drawer-preview/            # 详情抽屉真实渲染预览图（Chrome headless，非最终实测证据）
│   ├── confirm-preview/           # 双人确认与提交禁用态真实渲染预览图（Chrome headless，非最终实测证据）
│   └── states-preview/            # 六种页面状态真实渲染预览图（Chrome headless，非最终实测证据）
├── reports/                       # 验收与运行报告：混淆矩阵 / 各模块对拍 / 基准 / 一致性核对
├── out/                           # 运行产物（核对表等），已加入 .gitignore
├── package.json                   # 脚本与依赖清单（运行时零第三方依赖；lucide-static 仅开发期打包图标用）
├── package-lock.json              # 依赖锁文件：`npm ci` 按它原样复现安装（运行时零第三方依赖，锁文件只锁开发期的图标包与可选的 Oracle 驱动）
├── .env.example                   # 凭据位与运行参数样例（只有变量名与占位值；复制成 .env 后填实际值）
├── .gitignore                     # 排除运行时产物与凭据；保留 qrcode.jpg
├── LICENSE                        # MIT 许可全文
├── qrcode.jpg                     # 关注区块配图（随仓库发布，.gitignore 不排除它）
└── README.md                      # 本文件
```

---

## License

MIT

---

## 关注我们

欢迎扫码关注公众号，获取项目更新与交流加群：

![关注我们](qrcode.jpg)