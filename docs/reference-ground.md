# 参考地基：机制 → 医院产品行为

本文档说明本产品的流程引擎**凭什么这么设计**：哪一部分机制来自一个成熟开源
工作流引擎的运行主路径、哪一部分是为「检查检验互认减免结算」这条业务线新建的。

**上游项目名不出现在产品 README 与任何面向用户的界面文案里**（对外只讲机制与
代码位置）；完整路径与开源→功能追溯矩阵在本轮 `spec.md` → `## 开源对照`（round 根
目录，不随产品发布）。

下表「代码位置」列里的 `github_ref/…` 是**本轮的参考摘录目录路径**（round 根目录
下，**不随本产品发布**），用于让第三方按图索骥复核机制出处；产品侧的 README 不含
其中任何路径与项目名。

## 怎么读这张表

| 列 | 含义 |
|---|---|
| 机制 | 上游工作流引擎里可观察到的行为（不是名词堆砌，是能写测试的那种行为） |
| 代码位置 | 上游仓库里的文件与行号——第三方可按图索骥复核 |
| 本产品的医院行为 | 把「频道消息」语义换成「结算批次」语义之后是什么样 |
| 本轮验收 | 这一轮用什么证明它成立（文件 + 测试） |

## 十七条机制对照

| # | 机制 | 代码位置 | 本产品的医院行为 | 本轮验收 |
|---|------|---------|------------------|---------|
| 1 | **声明式定义**：流程用 YAML 写，解析后存成规范 JSON，两种格式无损往返；字段校验在**定义期**完成 | `schema.rs:14`（`WorkflowDef`）/ `:38`（`TriggerDef`）/ `:75`（`Step`）/ `:95`（`ActionDef`）/ `:173`（`validate()`）/ `:311`（`parse_yaml`） | 《互认减免核对流程》写在 `config/waiver-flow.yaml`：触发 = 批次文件投递，八步 = 目录版本核对 / 三方绑定 / 减免复算 / 差异分类 / 挂起确认 / 幂等提交 / 回执核对 / 归档，每步带超时上限与错误码。改流程改 YAML，不改代码 | `src/workflow/definition.ts` + `config/waiver-flow.yaml`；`tests/workflow/definition.test.ts`：解析后 8 步 id 唯一、每步有超时、规范 JSON 两次解析逐字节一致 |
| 2 | **事件触发**：外部事件落到目标处即触发一次运行，触发匹配与执行分离 | `lib.rs:320`（`on_event`）/ `:337`（排除自身执行事件防环） | 批次文件落进 `inbox/waiver/<批次号>/` 且**大小稳住**（落地完成）即触发一次核对运行；同一批次重复投递由幂等层拦截，但「触发次数」与「执行次数」必须可区分 | 已落地：`src/workflow/inbox.ts`（批次发现 + 落稳信号）+ `src/workflow/engine.ts`（`pollInbox` / `trigger`）；`tests/workflow/engine.test.ts` 断言落稳前后、同批去重留痕、`trigger_count` 与 `execution_count` 分开计 |
| 3 | **顺序执行**：按定义文件里的步骤顺序推进，上一步没走完不进下一步 | `lib.rs` 执行器主循环（步骤顺序推进） | 结算批次的步骤有先后依赖：先核目录版本（目录不对，后面的依据就是错的），再绑实体、复算、分类，最后才到人工确认与对外提交 | 已落地：`src/workflow/engine.ts` 的顺序执行器（每步 await 完才进下一步，失败即停）；`tests/workflow/engine.test.ts` 断言 8 步轨迹顺序与 `config/waiver-flow.yaml` 一致、每步开始与结束各一条事件 |
| 4 | **条件跳过**：条件为假的步骤标「跳过」，**不是**「失败**（`Step.if_expr`） | `schema.rs:81-84`（`if_expr`）+ 注释原文「evalexpr condition. Step is skipped (not failed) if false」；求值失败的固定码 `condition_evaluation_failed`（`error.rs:28-30` / `:74`）；跳过与完成并列记入轨迹（`error.rs:10-15` 的 `PartialProgress`，注释原文「Trace entries for steps completed/skipped before the failure」） | 院内侧收费行没取到 → 复算步骤 skipped；本批没有需人工处置的条目 → 确认步骤 skipped；双人确认未通过 → 不提交。跳过不计入失败数，也不阻断后续步骤 | **已落地**：`src/workflow/condition.ts`（五种有限算子求值 + 批次结论取最严重一态 + 批次属性表）+ 引擎在执行前求值 `step.if`（条件为假 → `skipped`、不调用动作、不计入错误统计、不阻断后续步骤）；`tests/workflow/skip.test.ts` 12 条全绿 |
| 5 | **每步超时上限**：每步有超时上限，超时即以固定错误码结束该步 | `lib.rs:62`（`default_timeout_secs = 300`）/ `schema.rs:86`（`timeout_secs`，注释原文「Maximum seconds this step may run before timing out」）/ `error.rs:36-43`（`StepTimeout { step_id, timeout_secs }`）与稳定码 `step_timeout`（`error.rs:76`） | 每步默认 300 秒、可按步覆盖、硬顶 7200 秒；**超时按 `timeout` 记，不记 `failed`**（超时 ≠ 失败：前者可原样重投，后者要先查数据）；超时后迟到的动作结果一律丢弃，已判定的结局不被改写 | **已落地（Task 27）**：`src/workflow/timeout.ts`（`resolveStepTimeoutMs` 按《流程定义》的 `timeout_secs` 算预算 + `runWithTimeout` 计时与中断）；`src/workflow/engine.ts` 在顺序执行器里给每步套超时上限；`tests/workflow/timeout.test.ts` 8 条全绿——超时步状态 `timeout` + 错误码 `step_timeout`、`failed_count` 不含超时、超时后前 3 步轨迹仍为 `done`、迟到结果不写回 |
| 6 | **固定错误码词表**：错误分类是稳定字符串，诊断信息与分类分开 | `error.rs:19-66`（`WorkflowError` 枚举）/ `:68-83`（`code()` 映射） | 状态与错误码没有自由文本。23 个固定码（流程引擎⑨ 新增 `illegal_state_transition` 与 `confirmation_incomplete` 两个状态期码；流程引擎⑩ 再加五个读模型码 `invalid_pagination` / `batch_not_found` / `run_not_found` / `route_not_found` / `method_not_allowed`；取数适配层③ 再加 `platform_credentials_expired` 与 `integration_config_invalid`），每个带院内中文处置说明；词表外的值一律落到 `invalid_definition`，不会被运行期数据悄悄撑大 | `src/workflow/errors.ts`；`tests/workflow/definition.test.ts`「错误码词表」三组断言 |
| 7 | **失败保留已完成轨迹**：某步失败时，前面已完成的步骤轨迹一条不丢 | `error.rs:5-15`（`PartialProgress { step_index, trace }`，注释原文「This allows callers to persist whatever trace was accumulated before the error, rather than losing it when the in-memory Vec is dropped」，且 trace 注释写明「Trace entries for steps completed/skipped before the failure」——完成与跳过并列） | 第 4 步超时或崩掉时，前 3 步的目录核对与实体绑定结论仍可查——没有它，一次网络抖动会让算好的几分钟全部作废、只能整批重来 | **已落地（Task 27）**：`src/workflow/partial-progress.ts`（`PartialProgress` 快照：出错步下标 + 出错前轨迹 + **已完成步骤的中间结果**）+ 引擎读模型 `getPartialProgress` / `listPartialProgress`；`tests/workflow/timeout.test.ts` 断言超时与抛错两条路径都留下部分结果（`catalog_snapshots` / `entity_assessments` 仍在，出错那一步的产出不算「已完成」）；`src/cli.ts` 的 `workflow` 子命令在 JSON 里输出 `partial_progress` |
| 8 | **运行前 fail-closed 授权闸门**：执行前重查所有者**此刻**的权限位，查不到即拒绝；查询出错也拒绝 | `lib.rs:135-171`（`check_owner_authority`，注释原文「Any lookup error denies (fail-closed)」）/ `:387` 与 `:601`（SEC-006 段）/ `schema.rs:165`（`requires_elevated_authority`） | 提交区域平台前重查经办人此刻在院内医保结算系统中的授权位，含外发动作要求外发权限位；查不到、令牌过期、查询报错一律拒绝——不落库、不发送、零外发调用 | Task 10（授权闸门）；本轮已落**高权限判定**：`requiresElevatedAuthority`（含 `submit_settlement` 的定义 → 要求高权限位） |
| 9 | **持久 claim 行做 at-most-once**：先落一条 claim 行再执行，命中既有 claim 即短路；claim 行在运行创建失败时仍然留着（at-most-once 优先于 exactly-once） | `lib.rs:482-488` 与 `:617-626`（`(community_id, workflow_id, scheduled_for)` claim 行，跨实例唯一；`Ok(None)` 的一方在产生任何副作用之前退出；注释原文「at-most-once is preserved over exactly-once on transient run-insert failures」） | 提交前先落 `(batch_no, catalog_version)` 幂等键 claim；命中既有 claim 即短路：已提交过就**复用既有回执号**、正在提交就**不并发外发**；claim 落库（`UNIQUE (batch_no, catalog_version)`，由数据库保证同一键只有一行），服务重启 / 另起进程都在 | **已落地（Task 29）**：`src/workflow/idempotency.ts`（claim 状态固定词表 `claimed / submitted / receipted / released` + 纯判定函数 + 内存与 SQLite 两个实现）+ `src/store/schema.ts` 迁移版本 2（`idempotency_claims` 表，唯一约束 + 状态 CHECK）+ `src/workflow/handlers.ts` 的提交步（外发之前取 claim，命中既有 claim 不外发并复用回执号）+ `src/cli.ts` 的 `workflow` 子命令（`--db` 时 claim 落库，JSON 输出 `claims`）；`tests/workflow/idempotency.test.ts` 18 条全绿——同批次投递 3 次外发调用数 = 1、并发抢同一 claim 只有一个进入外发、唯一约束在数据库层生效、已回执的 claim 不允许释放、授权闸门拒绝时不产生 claim 行、claim 落库失败按 fail-closed 不外发 |
| 10 | **运行态读模型**：keyset 分页 + 状态投影（`current_step` / `execution_trace` / `error_code`） | `<API 网关 crate>/src/api/workflows.rs:26-27`（`DEFAULT_RUN_LIMIT=20` / `MAX_RUN_LIMIT=100`）/ `:171-172`（limit 区间校验）/ `:259-263`（投影字段） | `GET /api/v1/batches` 与 `GET /api/v1/batches/{id}/runs`：limit 合法区间 1–100，`before` 与 `before_id` 必须成对出现，投影 `status / current_step / trace / error_code` 供实时页使用 | **已落地（Task 32）**：`src/workflow/runs.ts`（分页参数校验 + 「游标必须成对」硬要求 + 状态投影 + keyset 取页，多取一行判断 `has_more`、下一页游标取本页最后一行）+ `src/store/run-read-source.ts`（SQLite 侧 keyset 谓词下推到 SQL，批次过滤下推到分页之前）+ `src/api/router.ts` 与 `src/api/http-server.ts`（三个读端点，失败一律固定错误码）+ `src/workflow/errors.ts`（新增五个读模型码 `invalid_pagination` / `batch_not_found` / `run_not_found` / `route_not_found` / `method_not_allowed`）；`tests/workflow/runs.test.ts` 20 条全绿 |
| 11 | **连接可观测**：连接过程按**固定词表的步骤**推进，每个步骤的终态也是固定词表；**超时单独成一类**，不与其它失败混在一起；指标与轨迹的标签里**不放敏感值** | `<数据库 crate>/src/runtime/connection_observability.rs:17-44`（`DbConnectionStep` 六个步骤：writer_pool / physical_connect / created_at_floor / session_timeouts / isolation / ready）/`:50-66`（`DbConnectionOutcome` 四个终态：succeeded / failed / timed_out / cancelled）/`:265-271`（`classify_pool_outcome`，注释原文「pool timeout is distinguished from other failures」——池超时归 `TimedOut`，其余一律 `Failed`）/ `:172-195`（步骤尝试对象，测试断言标签里**不含**`reason` 与连接序号这类敏感/高基数字段） | 院内 HIS 只读视图 `v_waiver_charge` 的取数：四个步骤 `connect / probe_columns / query_rows / close`，四个终态 `succeeded / failed / timed_out / cancelled`；**连接超时单独记 `timed_out`**（3 秒上限），不与「权限不足」「列改名」混成一条；轨迹与留痕里只写**凭据变量名**，不写口令值 | **已落地（Task 33）**：`src/adapters/his-db.ts`（固定步骤与终态词表 `HIS_CONNECTION_STEPS` / `HIS_CONNECTION_OUTCOMES`；失败分类 `classifyHisDriverError` 把 ORA-01031（无权限）/ ORA-00942（视图不存在）/ ORA-01017（凭据被拒）/ NLS 字符集错误 / 超时网络错误分成不同固定码；**只有可重试的失败才重试**，权限与口径类一次都不重试）+ `src/adapters/oracle-driver.ts`（真实 `oracledb` 薄模式驱动）+ `src/workflow/engine.ts`（批次进来时取院内侧，取不到则批次挂 `source_unavailable`）+ `src/workflow/handlers.ts`（复算步真跑第二十八条口径、差异分类步逐条降级）；`tests/adapters/his-db.test.ts` 19 条全绿——四类失败各一例（超时终态为 `timed_out`、列改名指名缺 `charge_class`、无权限 `connectCalls === 1`、字符集指名请求值与库端值）、凭据只从环境变量读且缺项指名、轨迹标签里不出现凭据值、真实驱动连不通时按固定码归类、引擎级「取不到 → 运行不失败 + 批次挂起 + 只降级依赖院内侧的口径」 |
| 12 | **批次状态机 + 挂起待人工确认**（本条**新建**） | 源侧 `ActionDef::RequestApproval`（`schema.rs:141`，注释原文「Suspend execution and request approval」）走的是 `approval_not_supported` 分支（`lib.rs:246`，注释原文「Approval gates are not yet implemented, marking as failed」）——**上游未实现审批闸门**。本产品只借它的形状（动作 → 挂起 → 轨迹 → 固定错误码），语义按院内业务自建 | `github_ref/buzz/crates/buzz-workflow/src/schema.rs:141`（`RequestApproval`）/ `.../lib.rs:246`（`approval_not_supported`） | 批次状态固定词表（`pending → running → held → submitted → receipted → archived`，另有 `failed`），非法迁移直接拒绝并报固定错误码 `illegal_state_transition`（指名从哪个到哪个）；**双人确认**＝`医保办对账岗` 与 `财务科结算岗` 各一人且是**不同的人**（同一人顶两岗不算），缺任一方不成立；**未确认不得进入 `submitted`**（前置校验拒绝，指名未确认条目数与缺谁），批次停在 `held` 并写明原因；确认记录与状态迁移写进审计表（只增不改，带结构化载荷） | **已落地（Task 31）**：`src/workflow/state.ts`（迁移表 + 挂起原因词表 + 双人确认纯判定 + 批次级确认状态读模型 + 提交前置校验）+ `src/workflow/engine.ts`（状态机接线：迁移事件 `batch_state_changed`、确认事件 `confirmation_recorded`、未确认前置校验）+ `src/store/schema.ts` 迁移版本 4（`audit.payload` 列）+ `src/workflow/handlers.ts`（挂起确认步改用状态机口径的确认结论）；`tests/workflow/state.test.ts` 18 条全绿——状态词表与迁移表穷举、非法迁移逐条被拒、挂起必须带原因、四种「双人确认不成立」逐条指名、逐条确认 vs 批次级确认、引擎级待确认挂起且零外发调用、双人确认成立才推进到 `submitted`、提交步条件被去掉时前置校验仍然挡住、审计行改不动删不掉。**写入侧接口（实时工作台⑤）**：`src/api/confirm.ts` 的 `POST /api/v1/batches/{batch_no}/confirmations`（记一条双人确认）与 `POST /api/v1/batches/{batch_no}/submit`（后端**再校验一次**确认，未成立 409 + 零外发调用），页面侧 `src/web/confirm.js` 把「未确认」画成禁用态 + 写明差几人差哪几条；`tests/web/confirm.test.ts` 18 条全绿 |
| 13 | **失败时把已得的结果留住**：出错时不丢弃已经拿到的执行事实（`PartialProgress`），且外发调用失败有稳定分类码（`WebhookError` → `webhook_failed`） | `error.rs:5-15`（`PartialProgress`，注释原文「persist whatever trace was accumulated before the error」）/ `:47` 与 `:77`（`WebhookError` → 稳定码 `webhook_failed`） | **已受理的条目不回滚**：平台部分受理时，逐条落库（已受理落 `accepted`、被驳回落 `rejected` 带原因），不把已受理的条一起丢掉——丢掉会让平台侧与本院侧对不上账。**回执对不上批次**则整批挂起（`receipt_mismatch`），一条都不落。**超时 ≠ 失败**：客户端超时先按同一幂等键查回执，查不到才用同一键重投（绝不换批次号），平台侧最终只有一笔结算 | **已落地（Task 30）**：`src/workflow/receipt.ts`（回执信封模型 + 归属核对 + 计数自洽 + 逐条状态 + 超时处置四态判定 + 存储端口与内存实现）+ `src/store/receipt-store.ts`（SQLite 实现）+ `src/store/schema.ts` 迁移版本 3（`settlement_receipts` / `settlement_receipt_items` 两张表，状态与结论用 CHECK 锁在固定词表内）+ `src/workflow/handlers.ts`（提交步的超时重投 + 回执核对步的归属核对、逐条落库、整批挂起）+ `src/workflow/engine.ts`（步骤写 `batch_hold_reason` → 批次置 `held`）；`tests/workflow/receipt.test.ts` 26 条全绿——回执号回指本批才认、回指别批/回带字段不符/计数不自洽/驳回里有本批没提交的条目一律整批挂起且零条目状态、部分受理逐条落库（条数 = 提交条数、已受理条不回滚）、超时查到回执不重发 / 查不到同键重投（平台侧结算仍 1 笔、批次号与幂等键不变）/ 查回执报错不重投并挂起 |
| 14 | **HTTP 客户端的边界纪律**：基址必须是**显式的源**（不带 userinfo / query / fragment）；**不跟随重定向**；显式超时；错误详情不得外泄 | `github_ref/buzz/crates/buzz-agent/src/databricks.rs`：`StrictWorkspace`(:121-174，注释原文「Databricks workspace must be an explicit HTTPS origin」；拒绝 userinfo / query / fragment / 控制字符 / 尾斜杠歧义)、`validate_endpoint`(:151-174，注释原文「Endpoint validation occurs inside the engine on the SAME discovery response」)、`redirect::Policy::none()`(:65)、`.timeout(Duration::from_secs(30))`(:66)、:41 注释原文「The opener must not log the authorization URL or its own error details」 | 区域平台互认目录 `GET /api/v1/interop/catalog?version=…`（`Authorization: Bearer $REGIONAL_PLATFORM_TOKEN`）：基址必须显式 https 源且不带用户名口令 / 查询串 / 片段（`https://user:pw@host` 会把口令写进 URL）；**不跟随重定向**（平台把「未登录」重定向到登录页很常见，跟着走就把令牌带到另一个源上）；超时单独成一类；错误文本里只留状态码与错误类别，**不带令牌**；令牌含 CR/LF（请求头注入）或非 ASCII 一律在发包前被拒 | **已落地（Task 34）**：`src/adapters/regional-catalog.ts`（基址严格解析 + 令牌校验 + 固定错误码词表 10 个 + 结局词表 7 个 + 请求步骤与终态词表 + 401/404/5xx/超时的四类处置 + `used_other_version` 恒 false）+ `src/adapters/regional-http.ts`（真实 `fetch` 客户端：`redirect: 'manual'` + `AbortController` 超时 + 错误里不带敏感值）+ `src/workflow/handlers.ts`（目录解析器新增 `prefetch`，远端目录先取回来，失败按固定错误码挂起）+ `src/cli.ts`（`--catalog-from-platform true`）+ `src/workflow/errors.ts`（新增 `platform_credentials_expired` / `integration_config_invalid`，词表 21 → 23 码）+ `src/workflow/state.ts`（新增挂起原因 `catalog_unavailable` / `platform_credentials_expired`）；`tests/adapters/regional-catalog.test.ts` 24 条全绿；真实协议端到端 `scripts/probe-regional-catalog.mts`（本地平台替身 + **真实 fetch 客户端**，200/404/401 三种结局均按规格处置，平台取到的目录与本地快照口径一致——四态分布同为 一致 2 · 有差异 1 · 不可判定 5） |
| 15 | **诊断输出里敏感材料必须被抹掉 + 状态分类是固定词表**：私有材料的 `Debug` 实现整体输出 `<redacted>`，并有测试断言秘密**不出现在**诊断文本里；连接过程的步骤与终态都是固定词表，标签里不放敏感值也不放高基数字段 | `github_ref/buzz/crates/buzz-core/src/private_managed_agent.rs:137-144`（`PrivateIdentity` 的 `Debug`：`private_key_nsec` 与 `auth_tag` 一律 `<redacted>`）/ `:186-193`（`PrivateConfig` 的 `Debug`：`contents` 整体 `<redacted>`）/ `:900-920`（测试 `debug_output_redacts_private_material`，断言私钥、认证标签、后端令牌都不出现在诊断文本里）+ `<数据库 crate>/src/runtime/connection_observability.rs:13-52`（`DbConnectionStep` 六个步骤与 `DbConnectionOutcome` 四个终态的固定词表 + `as_str()` 稳定标签） | 审计留痕侧的三条纪律：①**凭据来源只记环境变量名**（`REGIONAL_PLATFORM_TOKEN`），**不记值**——白名单只认本产品真读的那几把变量名，想写值都写不进去；落库前再把任何恰好等于凭据值的片段抹成 `***`（对应源的 `<redacted>`）；②审计动作是**固定词表**（提交 / 确认 / 回写），不出现自由文本（对应源的固定词表标签）；③审计表**只增不改**（数据库层触发器直接拒绝 UPDATE / DELETE），且与步骤轨迹（执行事实）**分表**——轨迹记「程序跑到哪一步」，审计记「谁以什么岗位做了什么操作、用哪套凭据」 | **已落地（Task 39）**：`src/store/audit-store.ts`（动作固定词表 `settlement_submitted / confirmation_signed / ledger_writeback` + 凭据来源白名单校验（越界即拒并列出允许的名字）+ 落库前脱敏 + 只追加的写入层 + 按批次 / 操作人 / 时间窗筛选的读接口，排序固定 `at, id`）+ `src/workflow/handlers.ts`（提交步与回写步接审计口：`BusinessHandlerDeps.audit`）+ `src/workflow/engine.ts`（双人确认接审计口：`EngineOptions.audit`；`RUN_EVENT_KINDS` 增 `operator_action`）+ `src/store/credentials.ts`（凭据来源词表与 `redactCredentialValues`）；`tests/store/audit.test.ts` 14 条全绿——三类动作各恰好一行（走引擎的真实提交步 / 确认入口 / 回写步）、整库扫不到凭据值、「变量名=值」与白名单外变量名两种越界写法都被拒且不落库、审计行改不动删不掉、应用层无 update / delete 方法、筛选结果按时间有序、审计与步骤轨迹分表、词表对拍 |
| 16 | **CLI 只做一件事，结果 `println!("{json}")` 打出来**：子命令名 → 处理函数是固定映射；参数既能来自文件也能来自管道；输出是机器可接的 JSON，不是给人看的表格 | `github_ref/buzz/crates/buzz-cli/src/commands/workflows.rs:13-35`（`cmd_list_workflows`，结果 `println!("{output}")`）/ `:54`（查不到时打 `null`）/ `:77`（运行历史）/ `:114` 与 `:147`（写操作后打归一化应答）/ `:223`（审批结果）/ `:104`（`read_or_stdin`：参数来自文件或 stdin）/ `:227-256`（`dispatch`：子命令 → 处理函数的固定映射，未知命令走用法说明） | 运维通道的五个子命令 `batches`（这批卡在谁那儿）/ `rerun`（这批再跑一遍核对）/ `export`（导出核对表给财务科）/ `verify-creds`（凭据齐不齐、缺哪几个变量）/ `replay`（按同一幂等键重投，先查回执、不新开批次）。**stdout 恰好一个 JSON 文档**：成功是结果对象，失败是 `{"ok":false,"error":{"code","message","details"}}` 且退出码非零——失败不吐半截文本；入参也是 JSON（`--payload <文件\|->` / `--payload-json`），命令行参数覆盖 JSON 同名键 | **已落地（Task 41）**：`src/ops/protocol.ts`（JSON 进 / JSON 出 + 运维通道自己的固定错误码词表 `ops_*` + 参数解析）+ `src/ops/credentials.ts`（凭据清单与两条闸门：服务启动闸门按 `docs/interop-spec.md` 第 7 节拒绝启动并指名变量、单条出站动作的分组闸门；**没有 mock 旁路开关**）+ `src/ops/commands.ts`（`batches` / `rerun` / `export` / `verify-creds`）+ `src/ops/replay.ts`（重投：先查回执 → 查不到才用同一幂等键重投）+ `src/ops/index.ts`（`dispatch` 与用法说明）+ `src/cli.ts` 接线；`tests/cli/cli.test.ts` 17 条全绿——五个子命令 stdout 均可 `JSON.parse`、输出能直接管道给 `jq`、失败也是 JSON 且退出码非零、`verify-creds` 缺变量时非零退出并指名变量名且报告里没有凭据值、缺凭据时拒绝启动且伪造的放行开关一律不生效、`replay` 在真 HTTP 替身下**平台侧只结算一笔**（同一批次号 + 同一幂等键，第二次重投零外发调用） |
| 17 | **结构化日志 + 每批一行运行摘要**：诊断与状态分类用**固定词表**（步骤、终态各自一张表），标签里**不放敏感值**；每步有耗时；每批的总量摘要由执行事实**派生**而不是另算一遍 | `github_ref/buzz/crates/buzz-db/src/runtime/connection_observability.rs:13-52`（`DbConnectionStep` / `DbConnectionOutcome` 两个固定词表 + `as_str()` 稳定标签）/`:169-170`（每个 pod 的原始序列数固定 = 4 起始计数 + 4 组直方图 + 15 个终态计数）/`:172-216`（步骤尝试对象：开始记计数、结束记终态与耗时）/`:265-271`（`classify_pool_outcome` 把**超时与其它失败分开**）/`:295-327`（测试断言标签里**不含** `reason` 与连接序号这类敏感/高基数字段） | 结算日交接批次时口头依据的**那行数字**：这批多少条、四态各多少、跑了多久、错了几次、现在卡在谁那儿。日志一行一个 JSON 文档（`ts` / `level` / `event` / `batch_no` / `step_id` / `error_code` / `message` 七个固定字段每行都有）；**级别与事件是固定词表**（`debug` / `info` / `warn` / `error`；引擎事件同名同义，不另造叫法）；**凭据值一律不出现**（写盘前抹成 `***`，只留凭据**来源变量名**）；**超时单独成一类**不与其它失败混；日志落在**项目子目录之外**（默认 round 根 `logs/`），运行期数据不得进发布目录 | **已落地（Task 42）**：`src/observability/log.ts`（固定词表 + 抹凭据 + 落盘路径守卫 `log_dir_invalid`）+ `src/observability/summary.ts`（每批一行摘要 + 不变量「四态之和 = 条目数」+ 读回）+ `src/observability/run-logger.ts`（引擎事件 → 日志行的接线 + 摘要归拢）+ `src/workflow/engine.ts`（新增 `observer` 观察口与 `batchVerdictTally` 批次判定分布读模型）+ `src/cli.ts`（`workflow` 落日志与摘要）与 `src/ops/commands.ts`（`batches` 读回摘要挂到批次上）；`tests/observability/log.test.ts` 13 条全绿——每行可 `JSON.parse` 且固定字段齐备、级别与事件越界即报固定码、引擎事件词表 ⊆ 日志事件词表、**凭据值搜不到而来源变量名保留**、走真实引擎跑真实样例后**四态之和 = 8 = 批内条目数**、摘要对不上时报 `batch_summary_inconsistent` 不写出去、**缺失 ≠ 零**（差异分类没跑到时是 `null` 不是 0）、每批恰好一行摘要且 `cli.ts batches` 读回来挂得上、日志目录落在项目子目录外（落在里面被拒） |

## 另外三条业务范式（判定内核侧，已在本轮前序任务落地）

| 范式 | 代码位置 | 本产品的医院行为 | 本轮验收 |
|------|---------|------------------|---------|
| 「缺失 ≠ 零」 | `<核心 crate>/src/agent_turn_metric.rs:19-20`（"None means the harness did not report them, NOT that the count was zero"） | 目录外项目、缺失金额、缺失目录版本、14 类费用中某一类未报，一律判「不可判定」并指名缺哪个键，绝不按 0 参与勾稽 | Task 22（`tests/rules/required.test.ts`） |
| 「解不开就返回孤儿记录」 | `<桌面端 crate>/src/managed_agents/effective_config/mod.rs:14`（`ConfigSource`）/ `:21`（`ResolvedField`）/ `:64`（`OrphanedInstance`） | 三源绑定不上就产出一条孤儿记录并**指名缺哪个键**，不猜值、不静默丢弃 | Task 5（`tests/rules/entity.test.ts`） |
| 「失败显式 + 结论带出处」 | `<工作流 crate>/src/error.rs:10`（`PartialProgress`）+ `:68`（`code()`） | 四态结论固定词表（一致 / 有差异 / 不可判定 / 命中第十九条），每条结论带来源行号 + 互认目录版本 + 依据条款号 | Task 8（`tests/rules/verdict.test.ts`） |

## 保留 / 改写 / 新建

| 类别 | 内容 |
|------|------|
| **保留**（形状与行为一致，只换语义） | 声明式定义 + 定义期校验、规范 JSON 往返、固定错误码与诊断分离、每步超时上限、条件跳过的「跳过 ≠ 失败」、keyset 分页读模型 |
| **改写**（形态保留，语义换成本业务） | 触发从「频道消息」换成「批次文件投递」；claim 从 `(community_id, workflow_id, scheduled_for)` 换成 `(batch_no, catalog_version)`；授权位从「频道 owner/admin」换成「院内医保结算授权位 + 外发权限位」；条件表达式从任意表达式换成有限算子集（`field_exists` / `verdict_is` / `count_gt` / `count_lt` / `batch_attr_eq`） |
| **新建**（上游无对应物） | 六条业务错误码（`catalog_not_found` / `credentials_expired` / `partial_accepted` / `source_unreachable` / `receipt_mismatch` / `orphan_entity`）；**批次状态机与「挂起待双人确认」**（上游的审批动作 `ActionDef::RequestApproval` 走 `approval_not_supported` 分支，即**未实现**；本产品按「闸门 + 轨迹 + 固定错误码」范式自建，并额外把「双人」落到**两个岗位各一人且是不同的人**这一硬口径上——上游连审批都没做，这层是本轮新增的）；另加两个状态期错误码（`illegal_state_transition` / `confirmation_incomplete`）；互认目录版本快照与「目录码 → 医保编码」映射（随版本冻结、升级只增不改）；四态结论汇流与依据条款号逐条保留 |

## 本轮（流程引擎①）已落地的东西

- `src/workflow/yaml.ts` —— YAML 子集解析器（零外部依赖，院内离线安装不需要连外网；语法不支持处**报错**而不是静默吞掉）
- `src/workflow/definition.ts` —— 定义模型、12 条显式不变量清单、条件算子白名单、规范 JSON、`requiresElevatedAuthority`
- `src/workflow/errors.ts` —— 固定错误码 + 中文处置说明 + 分类 + 可重试标记（流程引擎②新增 `step_failed`，兜住「未归类」的步骤失败）
- `config/waiver-flow.yaml` —— 《互认减免核对流程》八步定义
- `tests/workflow/definition.test.ts` —— 31 条断言

## 本轮（流程引擎② · 触发 + 顺序执行器）已落地的东西

- `src/workflow/inbox.ts` —— 投递目录扫描器：批次号取投递子目录名（平铺投递取文件名去扩展名）；**文件大小与修改时间连续两次未变**才算落地完成才触发（还在落盘的文件不触发，避免读到半张表）
- `src/workflow/engine.ts` —— 触发匹配（`matchTrigger` / `pollInbox`）+ 顺序执行器（每步 await 完才进下一步、失败即停、跳过的步记 `skipped`）+ 只增不改的运行存储（`RunStore` 接口只有 append 方法，无 update / delete）+ 并发上限（`capacity_exceeded`）+ 同批去重（`trigger_deduplicated` 事件留痕，触发次数与执行次数分开计）
- `src/workflow/handlers.ts` —— 八步业务动作处理器（动作 → 处理器映射）：目录版本核对（取不到即 `catalog_not_found`，不拿当前版本代算）、三方绑定（孤儿记录指名缺哪个键）、减免复算（院内侧未取到 → 按流程定义**跳过**不是失败）、差异分类（走判定内核，四态分布）、挂起确认（待确认条目数 + 闸门开闭）、幂等提交（未放行 → 跳过且**零外发调用**）、回执核对（无回执 → 跳过）、归档（产出归档摘要）
- `tests/workflow/engine.test.ts` —— 12 条断言
- `src/cli.ts` 新增 `workflow` 子命令：扫投递目录 → 触发运行 → 打印八步轨迹（JSON 出，可管道给 jq）

## 本轮（流程引擎③ · 条件跳过）已落地的东西

- `src/workflow/condition.ts` —— 条件求值：五种有限算子（`field_exists` / `verdict_is` /
  `count_gt` / `count_lt` / `batch_attr_eq`）+ **批次结论取最严重一态**（不可判定 > 有差异 >
  命中第十九条 > 一致；一条判不了，整批就不能按「一致」往下走）+ 批次属性表（流程属性 +
  内置属性）+ 每项求值都给中文说明；求值失败抛固定码 `condition_evaluation_failed`，
  **不**当成「条件为假」而静默跳过
- `src/workflow/engine.ts` —— 顺序执行器现在**先读** `step.if`：条件为假 → 该步记 `skipped`、
  **不调用动作**、不计入 `error_count` / `failed_count`、不阻断后续步骤；条件成立 → 照常执行。
  步骤轨迹新增 `condition_result` / `condition_reason` 两列；运行摘要新增 `skipped_count` /
  `skipped_step_ids`
- `src/workflow/handlers.ts` —— 挂起确认步把结论**发布成批次属性**（`confirm_ok` 等），
  后续步骤的条件 `batch_attr_eq:confirm_ok:true` 读的就是它（属性是流程与步骤之间唯一的
  交接面，条件读属性、属性写步骤产出，两边不各写一份）；提交步另留一道闸：即使条件被
  改写，提交步自己也把关
- `src/workflow/definition.ts` —— 定义期补两道拒绝：`batch_attr_eq` 必须写成「键:值」两段、
  `field_exists` 的字段名限字母数字下划线（写成单段或带连字符，跑起来才知道是条件写错了）
- `config/waiver-flow.yaml` —— 文件头写明五种算子的口径；四个步骤带条件（院内侧未取到 /
  无需人工处置 / 未放行 / 无回执）
- `tests/workflow/skip.test.ts` —— 12 条断言

### 与源侧的取舍

- **保留**：`if` 写在步骤定义里、算子有限、条件为假即「跳过（不是失败）」、求值失败有稳定码、
  跳过与完成一并留在轨迹里（源侧 `PartialProgress` 的注释把两者并列）。
- **改写**：源侧用任意表达式（evalexpr）求值，本侧换成五种有限算子——结算批次上跑任意
  表达式没有必要也危险（一个写错的表达式能把整批结算带偏，且没人能从轨迹里看出它当时
  算的是什么）。求值上下文是**显式构造**的（字段 + 批次属性 + 批次结论 + 需人工处置条目数），
  不是从任意环境里捞变量。
- **新建**：批次级结论的归拢口径（取最严重一态）与批次属性表（流程与步骤之间唯一的交接面），
  源仓库无对应物。

## 本轮（流程引擎④ · 每步超时上限 + PartialProgress）已落地的东西

- `src/workflow/timeout.ts` —— 每步超时上限的执行机制：预算 =《流程定义》的
  `timeout_secs` × 1000（`resolveStepTimeoutMs`，步骤没声明就用默认 300 秒，与源侧
  `default_timeout_secs` 同口径）；`runWithTimeout` 用 `Promise.race` + 定时器计时到点，
  计时器一定清掉、迟到的成功或失败一律丢弃（不变成 unhandledRejection 把常驻进程带走）
- `src/workflow/partial-progress.ts` —— `PartialProgress` 快照：出错步下标（0 起始）+
  出错前的步骤轨迹 + **已完成步骤的中间结果**（批次上下文状态快照）+ 固定错误码；
  `describePartialProgress` 出一句中文说明（停在哪一步 / 前面结果还在 / 能不能重投）
- `src/workflow/engine.ts` —— 顺序执行器给每步套上超时上限：超时步状态记 `timeout`
  （**不记 `failed`**）+ 固定错误码 `step_timeout`；运行摘要新增 `timeout_step_id` /
  `error_step_id`；引擎统计新增 `timeout_count`（超时不进 `failed_count`，但进 `error_count`）；
  失败/超时（含取数阶段失败）都留一份 `PartialProgress`，可经 `getPartialProgress` 查
- `src/cli.ts` —— `workflow` 子命令的 JSON 多三个字段（`failed_step_id` /
  `timeout_step_id` / `error_step_id`）与一块 `partial_progress`（含中文说明与已完成
  步骤的产出键名），运维通道一条命令看得见「这批停在哪一步、前面算出了什么」
- `tests/workflow/timeout.test.ts` —— 8 条断言（超时是独立结局 / 前 3 步轨迹仍可查 /
  部分结果保留可查 / 失败路径同样保留 / 故障注入无自由文本状态 / 上限来自定义 /
  `runWithTimeout` 语义 / 迟到结果不写回）

### 与源侧的取舍

- **保留**：超时上限写在步骤定义里（不写在代码里）、超时是独立于「失败」的一类结局、
  稳定码 `step_timeout` 与诊断文本分开、失败时把出错前的轨迹与部分结果留下来。
- **改写**：源侧用 tokio 的 `timeout` 包装 future，本侧是单进程 Node，用 `Promise.race`
  + 定时器实现同一语义，并补两条源侧没有明说的纪律——**迟到的结果不写回**（已判定的
  结局不因慢一步的回调而改写）、**超时不冒充失败**（`timeout` 单列，不进 `failed_count`）。
- **新建**：PartialProgress 里除了轨迹还留**已完成步骤的中间结果**（源侧的 `trace` 只有
  轨迹行），以及面向医保办的中文说明（停在哪一步、前面结果还在、能不能原样重投）。

## 本轮（流程引擎⑤ · 步骤轨迹只增不改）已落地的东西

- `src/store/schema.ts` —— SQLite 单文件建库与迁移骨架（版本号 + 幂等迁移）：`runs` /
  `step_traces` / `audit` 三张表 + **四个 BEFORE UPDATE / BEFORE DELETE 触发器**，
  改与删在数据库层直接 `RAISE(ABORT)`（错误里带固定串 `append_only_violation`）；
  步骤状态用 CHECK 约束锁在固定词表内（`done` / `skipped` / `failed` / `timeout`）
- `src/store/sqlite-store.ts` —— 写入层：只有 `appendRunStart` / `appendStepTrace` /
  `appendEvent` 三个写方法，**没有** update / delete / remove 之类可调（应用层第一道保险）；
  落库行带操作人、追加时间与**凭据来源变量名**
- `src/store/credentials.ts` —— 凭据来源口径：只记环境变量名（`REGIONAL_PLATFORM_TOKEN` 这类），
  落库前把混进文本的凭据**值**抹成 `***`（记值等于把密钥抄进会被备份的库）
- `src/cli.ts` —— `workflow` 子命令新增 `--db`（留痕落库的 SQLite 单文件）与 `--operator`
  （经办人，也可用环境变量 `WAIVER_OPERATOR`）
- `tests/store/append-only.test.ts` —— 14 条断言（数据库层拒改拒删且原行未变 / 写入层无
  改写接口 / 留痕三件套 / 凭据值不进库 / 迁移幂等 / 端到端跑完一轮八步后依然改不动）

### 与源侧的取舍

- **保留**：轨迹**只增不改**的语义形状——源侧的 `PartialProgress` 把轨迹当成只追加的条目流
  （出错前的条目一条不丢、事后不改写），本产品把这条语义从内存推进到**数据库层**：加一条
  触发器就把「改与删」这条路堵死，不依赖应用层自觉。
- **保留**：固定词表不许自由文本的纪律——源侧连接观测用固定枚举标签描述连接建立过程，
  不允许自由文本塞进状态列；本产品把步骤状态写成数据库 CHECK 约束，同一条纪律落在
  状态列上。
- **新建**：数据库层触发器、凭据来源只记变量名、审计与轨迹分表——源侧 excerpts 里**没有
  落库层**（只有连接观测与工作流 crate），这部分是按《医疗机构检查检验结果互认管理办法》
  第三十二条 / 第三十四条（监督检查不得隐瞒、实时监测）的留痕义务新建的，理由与摘录见
  `docs/basis/`。

## 本轮（流程引擎⑨ · 批次状态机与挂起待人工确认）已落地的东西

- `src/workflow/state.ts` —— 批次状态机：`BATCH_TRANSITIONS` 迁移表（固定，非法迁移
  一律拒绝并报 `illegal_state_transition`，指名从哪个到哪个）+ `HOLD_REASONS`
  挂起原因词表（挂起必须说清为什么）+ 双人确认纯判定
  （`decideCaseConfirmation` / `decideBatchConfirmation`：**两个岗位各一人、
  且是不同的人**；缺一方 / 同一人顶两岗 / 有一方驳回 / 记录不合法四种「不成立」
  逐条指名）+ `assertSubmittable`（未确认不得进入 `submitted`）
- `src/workflow/engine.ts` —— 状态机接线：批次状态由状态机推进（处理器不碰），
  每次迁移写一条 `batch_state_changed` 审计事件（带结构化载荷）、每次确认写一条
  `confirmation_recorded`；提交步之前有「未确认不得提交」的前置校验；
  `batchConfirmationStatus()` 是实时页的读模型（未确认条目数 + 原因）
- `src/workflow/handlers.ts` —— 挂起确认步改用状态机口径的确认结论
  （原先只数「批准条数 ≥ 2」，一个人录两条就会被当成双人确认）
- `src/store/schema.ts` —— 迁移版本 4：`audit` 表加 `payload` 列（结构化载荷，
  事后要能按「哪个条目、哪个岗位、谁签的」查）；`audit` 的只增不改触发器原样留着
- `tests/workflow/state.test.ts` —— 18 条断言

### 与源侧的取舍

- **借用形状，不借能力**：源侧的审批动作是**未实现**分支（`approval_not_supported`），
  本条因此**不记为源能力**，只借它「动作 → 挂起 → 轨迹 → 固定错误码」这套形状。
- **比源侧多出来的一层**：源侧没有「谁确认的」这回事（连审批都没做），本产品把
  「双人」落成硬口径——**两个岗位各一人、且是两个人**，同一个人不能代表两个岗位。
  这条是自建，依据是国卫医发〔2022〕6号 第三十二条 / 第三十四条（监督检查不得隐瞒、
  信息化实时监测）——人工处置的事实必须留痕，且留痕不可被抹掉；摘录见 `docs/basis/`。
- **改写**：源侧的「审批」是流程里的一步，本产品的「双人确认」是**批次状态**——
  未确认时批次停在 `held`、提交按钮禁用并写明「还差谁签的字」，而不是让流程
  在某一步上失败。

## 本轮（流程引擎⑩ · 运行态读模型）已落地的东西

- `src/workflow/runs.ts` —— 分页参数校验（`limit` 1–100、缺省 20；`before` 与
  `before_id` **必须成对**，只给其一即拒）、keyset 取页（多取一行判断 `has_more`，
  下一页游标取本页最后一行）、状态投影（`status` / `current_step` / `trace` /
  `error_code` 四样）、批次状态兜底（没有状态机迁移事件时按运行状态推，并标明
  `state_source: run_status_fallback`——不拿推断冒充事实）、单轮运行详情
- `src/store/run-read-source.ts` —— SQLite 侧 keyset 谓词**下推到 SQL**
  （`WHERE started_at < ? OR (started_at = ? AND run_id < ?)` + `ORDER BY … DESC`），
  批次过滤也下推到分页之前（先筛后翻页，否则会把一页掏空）；两套来源（SQLite /
  内存）由对拍测试守住语义一致
- `src/api/router.ts` + `src/api/http-server.ts` —— 三个读端点
  （`GET /api/v1/batches`、`GET /api/v1/batches/{id}/runs`、`GET /api/v1/runs/{id}`），
  路由层**永不抛错**：参数不合法 / 批次不存在 / 运行不存在 / 路径不对 / 方法不对，
  一律转成带固定错误码的响应体（`invalid_pagination` 400、`batch_not_found` 404、
  `run_not_found` 404、`route_not_found` 404、`method_not_allowed` 405）
- `src/workflow/errors.ts` —— 新增 `run_not_found`（词表 20 → 21 码）
- `scripts/probe-read-model.mjs` —— 读模型探针：打印批次列表与某批运行历史
  （JSON 出，可管道给 `jq`），或 `--http <端口>` 起读接口服务给 `curl` 用；**只读**，
  不写库、不改状态
- `tests/workflow/runs.test.ts` —— 20 条断言

### 与源侧的取舍

- **保留**：keyset 两元组游标、`limit` 上下界、多取一行判断 `has_more`、下一页游标
  取本页最后一行、行投影字段——形状与行为一致，只把「工作流运行」换成「结算批次运行」。
- **为什么必须是 keyset 而不是 offset**：实时页每隔几秒刷新一次，而结算日上午
  持续进新批次。`OFFSET n` 的第 2 页起点会随新批次插入整体后移——列表刷新时
  某一页**重复出现看过的行**或**漏掉刚到的批次**。核对表上重行与漏行都是错账，
  所以这里用游标把翻页结果与新增批次解耦。
- **比源侧多出来的一层**：源侧的游标只有「时间 + 行 id」两元组；本产品额外把
  **批次过滤下推到分页之前**（源侧按工作流 id 过滤，本产品要先筛批次再翻页），
  否则会出现「取满一页再筛」把页掏空、翻页漏行。

## 本轮（取数适配层① · 区域平台 xlsx 文件投递）已落地的东西

- `src/adapters/xlsx-waiver.ts` —— 区域平台交付明细的读入口：GB18030 编码回退并
  **标注实际编码**、多表头定位（认出的列名最多的那一行）+ **行号偏移**（`header_row`
  / `data_start_row`，记录的 `source_line_no` 一律是文件里的**绝对行号**）、
  合并单元格按区间回落到左上角且**来源行号不丢**、单行脏行**只挂起这一行**
  （同批其余条目照跑）、缺列**整批挂起并指名缺哪一列**
- `src/adapters/column-map.ts` —— **字段字典的唯一真源**：一条规格说清五件事
  （入站列名别名 / 是否入站必填 / 是否金额字段 / 出站报文键与作用域 / 是否进核对表）。
  入站解析、出站报文、核对表导出、必填口径四处都从这里派生，不各写一份
- `src/adapters/ooxml.ts` + `zip.ts` + `xml.ts` —— 零依赖 OOXML 解析：ZIP 条目、
  `sharedStrings`、`mergeCells` 区间，一次读成「行 × 列」网格
- `src/adapters/waiver-record.ts` —— 统一内部结构 `WaiverRecord`（十个口径字段）
  + 第十九条情形码与留痕证据的归一 + 证据文本拆分（只按分号 / 竖线 / 换行拆，
  不按顿号拆——第十九条情形（三）的要件原文里本来就有顿号）
- `tests/adapters/xlsx-waiver.test.ts` —— 11 条断言：六类脏数据各一例
  （GB18030 中文可读 / UTF-8 回退 / 多表头行号偏移 / 合并单元格向下填充且来源行号不丢 /
  缺列整批挂起并指名 / 单行脏行不中断同批）+ 统一结构 + 第十九条两列改判 +
  字段映射单一真源

### 与源侧的取舍

- **保留**：源侧的三条取值纪律——①「缺失 ≠ 零」（金额取不到就是取不到，不按 0 参与
  勾稽）；②「取值带来源」（每条记录带来源行号与实际编码，医保办看到乱码时知道该找
  平台还是找本院）；③「解不开就指名缺哪个键」（缺列整批挂起并指名；单行脏行单条挂起）
- **新建**：源仓库里没有「读平台交付明细」这件事。xlsx / OOXML 解析、GB18030 回退、
  合并表头与合并单元格还原，都是按医院交付文件的业务形态新写的
- **接上第十九条两列之后的口径变化**：带情形码的行不再按第二十八条应收口径复算。
  接上之前，这些行被当成普通互认减免，45 条落在「有差异」清单里（等于告诉医保办
  「你多收了钱」，而这笔钱其实按第十九条该收）；接上之后两侧口径收敛，
  差异条数由 75 vs 30 收敛为 **30 = 30**（`reports/benchmark.md`）

## 本轮（取数适配层③ · 区域平台互认目录 HTTP GET）已落地的东西

- `src/adapters/regional-catalog.ts` —— 互认目录的取数适配器：
  - **基址严格解析**（`parseRegionalBaseUrl`）：必须是显式 https 源，不带
    userinfo / query / fragment / 控制字符，尾斜杠规范化掉；允许路径前缀
    （区域平台常挂在网关子路径下）；明文 http 只允许回环主机（本地联调）
  - **令牌校验**：只能含可打印 ASCII（`\x21-\x7e`）——含 CR/LF 是**请求头注入**
    （一行 `\r\n` 能塞进第二个请求头），含中文则 HTTP 客户端会在发包前抛
    `TypeError`，那种失败连「连不上」都算不上，只会让排障的人怀疑网络。
    两种都在**发包前**被固定错误码 `regional_credentials_invalid` 拦下
  - **固定词表**：错误码 10 个、结局 7 个（`succeeded` / `version_not_found` /
    `credentials_expired` / `unreachable` / `timed_out` / `invalid_response` /
    `rejected`）、请求步骤 4 个、请求终态 4 个（超时**单独成一类**）
  - **四类失败的处置**：401 → 凭据失效，**一次都不重试**（重试一百次也是 401），
    停该批；404 → 该版本已被平台清理 → **整批不可判定，不拿当前版本代算**；
    5xx / 超时 / 网络不可达 → **指数退避 ≤3 次**（`backoff_ms × 2^(n-1)`），
    仍失败则挂起并留固定 error_code；响应不合法 → 显式报错并指名
  - **`used_other_version` 恒为 `false`**、`used_version` 在失败时恒为 `null`——
    这条纪律写成了**类型上的不变量**，好过只写在注释里让人指望
  - **版本不符即不可判定**：平台回带的 `version` 与请求版本不一致时，
    **不使用平台回带的那份**（那是「当前版本」，拿它算上个月的减免，依据就是错的）
  - `createRegionalCatalogResolver()` —— 与流程引擎「目录解析器」同形的端口，
    外加 `prefetch`（远端目录是异步的，先取回来）、`detail`（诊断）、
    `requestedVersions()`（**用来证明没有拿别的版本代算**：404 之后请求过的版本
    集合里只应有本批交付的那一个）
- `src/adapters/regional-http.ts` —— 真实 HTTP 客户端（Node 内置 `fetch`）：
  `redirect: 'manual'`（**不跟随重定向**，源侧 `Policy::none()`）、`AbortController`
  显式超时、错误文本里**只有错误类别与状态码**，没有令牌也没有请求头
- `src/workflow/handlers.ts` —— 目录解析器新增可选的 `prefetch`：远端目录先取
  回来，取不到就在第一步按**固定错误码**挂起（不换版本继续算）
- `src/workflow/errors.ts` —— 新增两个固定码：`platform_credentials_expired`
  （区域平台令牌失效，与经办人侧的 `credentials_expired` 分开：一个是**平台不认
  令牌**，一个是**人没权限**）、`integration_config_invalid`（基址 / 端点不合规）；
  词表 21 → 23 码
- `src/workflow/state.ts` —— 新增两个挂起原因：`catalog_unavailable`
  （互认目录版本取不到，等平台补发后重取）、`platform_credentials_expired`
  （等信息科换令牌后重取）；`source_unavailable` 的说明从「HIS 视图」放宽成
  「取数来源」（现在院内侧与平台侧共用这一条）
- `src/cli.ts` —— `--catalog-from-platform true`：互认目录改从区域平台 HTTP GET 取；
  缺凭据直接拒绝启动并指名缺哪个环境变量；JSON 输出新增 `platform_catalog` 段
  （请求过的版本 + `used_other_version`）
- `scripts/probe-regional-catalog.mts` —— **真实协议端到端探针**：起一个本地区域
  平台替身（127.0.0.1），用**真实 `fetch` 客户端**取目录，验证 200 / 404 / 401
  三种结局的处置，并跑完整一轮核对运行
- `tests/adapters/regional-catalog.test.ts` —— 24 条断言

### 与源侧的取舍

- **保留**（形状与行为一致）：显式源基址校验（源侧 `StrictWorkspace` 的 userinfo /
  query / fragment / 控制字符四道拒斥）、不跟随重定向、显式超时、错误详情不外泄
- **改写**：源侧要求基址 `path == "/"`（纯源），本产品放宽到**允许路径前缀**——
  区域平台常挂在网关子路径下（`/interop`）；尾斜杠仍然规范化掉
- **比源侧多出来的一层**：源侧的 `StrictWorkspace` 校验的是**工作区**（不是凭据）；
  本产品额外把**令牌本身**也纳入校验——CR/LF 是请求头注入，非 ASCII 会让 HTTP
  客户端在发包前就崩，两者都在发包前被固定错误码拦下并指名
- **新建**：源仓库里没有「互认目录」这个东西，也没有「404 = 该版本已被清理 → 整批
  不可判定」这条业务语义（源侧的 404 只是「取不到」）。这条语义是本产品按
  国卫医发〔2022〕6号 第十三条 / 第十五条与「依据错在互认减免场景下等于错减免」
  这条纪律自建的，并且被写成了类型上的不变量 + 三组断言

## 本轮（出站写② · 院内医保结算台账回写）已落地的东西

- `src/outbound/his-writeback.ts` —— 结算结果回写院内台账的出站写：
  - **端点与凭据**：`POST {HIS_BASE_URL}/api/v1/settlement/waiver-batches`，
    `Authorization: Bearer $HIS_TOKEN`，`Idempotency-Key` **与主提交同一个键**
    （同一批次只对应一笔结算，院内台账与区域平台是同一笔的两面）；凭据只从
    环境变量读，缺项**指名缺哪个变量**（`HIS_BASE_URL` / `HIS_TOKEN`）
  - **严格基址**（`parseHisBaseUrl`）：显式 https 源、不带 userinfo / query /
    fragment / 控制字符、尾斜杠规范化掉；明文 http 只允许回环主机
  - **报文**：`batch_no` / `catalog_version` / `receipt_no` / 结论摘要（四态
    分布 + 三个金额合计）。金额取不到就是 null，**不按 0 补齐**
  - **应答**：`ack` 词表只有 `ok` / `duplicate` 两个取值，**`duplicate` 也算
    成功**（院内按幂等键去重后回「已经写过了」）；`ack` 词表外或类型不对一律
    `his_writeback_invalid_response` 并**指名字段**，不静默改数
  - **失败处置**：401 → `pending_writeback`（等人换令牌，一次都不自动重试）；
    5xx / 超时 / 连接失败 → 退避重试（同一键、同一报文，逐字节相同），耗尽后
    置 `pending_writeback`；4xx / 404 / 3xx → `rejected`（重投没有意义）
- **回写失败不回滚主提交**（本模块的核心不变量，写成了类型上的常量）：
  - `HisWritebackResult.main_submission_state` 恒为 `'submitted'`；
    `decideWritebackDisposition()` 的 `batch_state` 恒为 `'submitted'`
  - 回写失败**不抛异常**：回执核对步照常判 `done`，批次照常推进到
    `receipted` / `archived`，只有回写状态置 `pending_writeback`
  - 理由：区域平台受理的那一刻钱已经动了，回滚 = 居民多扣一次钱；少一条台账
    记录是可以补的
- **重投不新开批次**：`retryPendingWriteback(record, …)` **不接受** `batch_no`
  与 `idempotency_key` 参数——它们只能来自记录本身，因此「重投一定不新开批次」
  是类型上的保证；重投的报文是记录里的 `body_text`，**逐字节**复用
- `src/workflow/handlers.ts` —— 回执核对步之后回写（回执没核对过就不能写进
  院内台账，写进去的可能是别人的回执）；回写失败只写 `ctx.state`，**不碰批次
  状态机**
- `src/workflow/engine.ts` —— 回写状态进批次读模型（`batchWritebackStatus()` /
  `listBatchStates().writeback_status`），与批次状态**分列**：批次状态回答
  「这笔结算算不算数」，回写状态回答「院内台账写上没」
- `src/store/credentials.ts` —— 回写动作的凭据来源 = `HIS_TOKEN`（记名不记值）

### 与源侧的取舍

- **保留**（形状与行为一致）：`PartialProgress` 的「出错不丢已得事实」——回写
  失败不得抹掉已经生效的结算；`code()` 的稳定码 + 诊断文本分家；持久 claim
  行的 at-most-once（同一幂等键重投只产生一条台账记录）；`StrictWorkspace` 的
  显式源 + 不跟随重定向 + 显式超时 + 错误详情不外泄
- **改写**：源侧的外发只有一种（工作流步骤里调用 webhook 推送频道内容），
  没有「两条相互依赖的外发」；本侧把「回写失败不回滚主提交」这条单向依赖
  落成类型上的常量 + 处置表
- **新建**：源仓库里没有「结算台账」也没有「回写状态」这个维度，因此
  `HIS_WRITEBACK_STATUSES`（`not_started` / `written` / `pending_writeback` /
  `rejected`）与「回写状态与批次状态分列」的读模型是本产品自建的；新增四个
  固定错误码（`his_credentials_expired` / `his_writeback_rejected` /
  `his_writeback_failed` / `his_writeback_invalid_response`）也是本轮新增
