# 互认减免结算 · 对接规范（interop spec）

> **这份文件是院内信息科与区域平台厂商对接时的唯一依据。** 区域平台目前没有全国统一的
> 「检查检验结果互认减免结算提交」接口，因此本产品**自己定义**出站规格：字段名、报文结构、
> 幂等语义、错误码、超时与重投约定全部写死在本文件里，厂商照此实现即可对接。
> 规格与实现不一致时，以本文件为准并回头改实现——**不允许**实现悄悄长出规范里没有的字段。

- 适用范围：区域平台互认减免结算提交、院内医保结算台账回写，以及三条入站取数。
- 读者：区域平台厂商接口负责人、院内信息科接口岗、医保办对账岗。
- 唯一真源：字段字典在 `src/adapters/column-map.ts`（内部字段 ↔ 入站列名 ↔ 出站键），
  错误码词表在 `src/workflow/errors.ts`。本文件是这两张表的**对外说明**，
  改了代码里的表，本文件必须同步改。
- 替身位置：`tests/contract/` 与 `scripts/probe-*.mts` 里的本地替身**只是验证手段，
  不是最终集成面**。产品的集成面永远是下面第 1 节列的真实端点。

---

## 1. 端点一览

### 1.1 出站写（本产品 → 外部）

| # | 方向 | 方法与路径 | 对端 | 幂等键 | 依据 |
|---|------|-----------|------|--------|------|
| W1 | 写 | `POST {REGIONAL_PLATFORM_BASE_URL}/api/v1/interop/waiver-settlements` | 区域平台结算服务 | `Idempotency-Key` | 出站写① |
| W2 | 写 | `POST {HIS_BASE_URL}/api/v1/settlement/waiver-batches` | 院内 HIS 医保结算台账 | `Idempotency-Key`（**与 W1 同键**） | 出站写② |

### 1.2 入站读（外部 → 本产品）

| # | 形态 | 方法与路径 | 对端 | 凭据 |
|---|------|-----------|------|------|
| R1 | 文件投递 | `inbox/waiver/<batch_no>/*.xlsx` | 区域平台下发的互认减免明细 | 无（文件） |
| R2 | 数据库只读视图 | Oracle 视图 `v_waiver_charge` | 院内 HIS | `HIS_DB_*` 只读账号 |
| R3 | HTTP GET | `GET {REGIONAL_PLATFORM_BASE_URL}/api/v1/interop/mutual-recognition/catalog?version=<版本>`<br>`GET {REGIONAL_PLATFORM_BASE_URL}/api/v1/interop/mutual-recognition/catalog/versions` | 区域平台互认目录 | `REGIONAL_PLATFORM_TOKEN` |

> **写侧只有两条，且顺序固定**：W1（区域平台结算提交）先于 W2（院内台账回写）。
> W1 成功即意味着**钱已经在区域平台那边动了**，因此 W2 失败**不得**回滚 W1——
> 详见第 5.4 节与 `src/outbound/his-writeback.ts`。

### 1.3 本产品内部写入（浏览器 → 本产品 · 实时工作台⑤）

| # | 方向 | 方法与路径 | 对端 | 幂等键 | 依据 |
|---|------|-----------|------|--------|------|
| W3 | 写 | `POST /api/v1/batches/{batch_no}/confirmations` | 实时工作台页面 | 无（确认是**追加**语义，重复提交只留痕不改状态） | 实时工作台⑤ |
| W4 | 写 | `POST /api/v1/batches/{batch_no}/submit` | 实时工作台页面 | 沿用 W1 的 `Idempotency-Key`（同批次重投只产生一次外发调用） | 实时工作台⑤ |

**W3 请求体**（`application/json`）：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `case_id` | string \| null | 否 | 条目编号；`null` = 本批全部待确认条目。缺省按批次级处理 |
| `role` | string | 是 | 确认岗位，取值固定：`医保办对账岗` / `财务科结算岗`（词表外的值一律 400 拒绝） |
| `approver` | string | 是 | 确认人署名；空串一律 400 拒绝（没署名的确认不成立） |
| `approved` | boolean | 是 | `true` = 确认通过；`false` = 驳回 |

**W3 响应**（200）：`{ "confirmation": { ...批次级确认状态... } }`，含
`pending_count` / `confirmed_count` / `unconfirmed_count` / `unconfirmed_case_ids` /
`confirmed_roles` / `missing_roles` / `missing_counts` / `can_submit` / `reason_zh`。

**W3 失败**：

| HTTP | 错误码 | 场景 |
|------|--------|------|
| 400 | `invalid_request_body` | 请求体形状不对（岗位不在词表内 / 确认人未署名 / 结论不是布尔） |
| 404 | `batch_not_found` | 批次不存在或尚未跑完 |
| 405 | `method_not_allowed` | 用 GET 打到写入路径上 |

**W4 失败**：

| HTTP | 错误码 | 场景 |
|------|--------|------|
| 404 | `batch_not_found` | 批次不存在 / 尚未跑完 / 批次文件已不在盘上 |
| 409 | `confirmation_incomplete` | **双人确认未成立**——后端再校验一次，未成立就不受理，连运行都不起，**零外发调用** |
| 405 | `method_not_allowed` | 用 GET 打到写入路径上 |

> **前端禁用只是提示，不是保证**：实时页在双人确认未成立时把提交按钮置为禁用态并写明
> 「还差几条、缺哪个岗位」，但真正的闸门在 W4——绕过界面直接打接口，后端照样 409 拒绝。
> **提交不是确认的自动后果**：确认只推进「能不能提交」这个判断，提交是人按下去才发生的。

---

## 2. 字段级规范

### 2.1 W1 出站：区域平台减免结算提交

**请求**

```
POST {REGIONAL_PLATFORM_BASE_URL}/api/v1/interop/waiver-settlements
Content-Type: application/json; charset=utf-8
Authorization: Bearer $REGIONAL_PLATFORM_TOKEN
Idempotency-Key: <batch_no>-<catalog_version>
```

**报文字段（顶层）**

| 字段 | 类型 | 必填 | 说明 | 依据 |
|------|------|------|------|------|
| `batch_no` | string | 是 | 批次号，本批唯一；与幂等键前缀一致 | 结算清单字段规范 §1 基本信息（清单流水号口径） |
| `catalog_version` | string | 是 | 本批所依据的互认目录版本（冻结） | 国卫医发〔2022〕6号 第十五条 |
| `items` | array | 是 | 逐条互认减免明细，见 2.1.1 | 结算清单字段规范 §1 医疗收费信息 |
| `totals` | object | 是 | 本批金额合计口径的汇总，见 2.1.2 | 结算清单字段规范 §1 + 医保办发〔2021〕34号 |

**报文字段（`items[]` 逐条）**

| 字段 | 类型 | 必填 | 说明 | 依据 |
|------|------|------|------|------|
| `case_id` | string | 是 | 条目编号，逐条回指到来源文件行号 | 结算清单字段规范 §1 基本信息 |
| `institution_code` | string \| null | 键必填 | 医疗机构代码（H 码） | 结算清单字段规范 §1 + 医保发〔2019〕55号 |
| `project_code` | string \| null | 键必填 | 互认项目编码（互认目录码） | 国卫医发〔2022〕6号 第十三条 |
| `patient_ref` | string \| null | 键必填 | 居民标识（脱敏占位，不含患者明细） | 结算清单字段规范 §1 基本信息 |
| `original_amount` | string \| null | 键必填 | 目录原价，单位元，两位小数 | 结算清单字段规范 §1 医疗收费信息 |
| `waiver_amount` | string \| null | 键必填 | 互认减免金额，单位元，两位小数 | 国卫医发〔2022〕6号 第二十八条 |
| `payable_amount` | string \| null | 键必填 | 个人负担（本院实收），单位元，两位小数 | 结算清单字段规范 §1 医疗收费信息 |
| `basis_clause` | string | 是 | 减免依据条款号，多条用「、」或「，」分隔，逐条写出 | 国卫医发〔2022〕6号 第十八条、第二十八条 |

**报文字段（`totals` 汇总）**

| 字段 | 类型 | 必填 | 说明 | 依据 |
|------|------|------|------|------|
| `total_amount` | string \| null | 键必填 | 目录原价合计 | 医保办发〔2021〕34号（勾稽关系） |
| `waiver_amount_total` | string \| null | 键必填 | 减免金额合计 | 国卫医发〔2022〕6号 第二十八条 |
| `payable_amount_total` | string \| null | 键必填 | 个人负担合计 | 结算清单字段规范 §1 医疗收费信息 |
| `item_count` | number | 是 | 本次报送明细条数（= `items.length`） | 结算清单字段规范 §1 医疗收费信息 |

**金额口径（厂商必须遵守）**

- 单位**元**，固定两位小数的**字符串**；不接受浮点数字，避免 `0.1 + 0.2` 那类误差进结算。
- **键一律齐备，取不到的值一律 `null`**。这是结算清单字段规范 §3 填报硬规则第 3 条
  「有则必填，无则空项；所有项目均为必填数据指标」在报文上的落法：
  **键在、值为空 = 空项**（平台按空项处理）；**键缺失 = 漏填**（平台按漏填退单）。
- 金额**取不到就是 `null`，绝不按 `0` 补齐**（缺失 ≠ 零）。合计同理：
  任一分项缺失则该合计为 `null`，不给凑出来的数。
- 金额超过两位小数视为不可用（判 `null`），**不截断**——截断就是静默改数。

**响应（W1 → 本产品）**

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `receipt_no` | string | **是** | 回执号，格式 `<batch_no>-<流水号>`，必须回指本批次 |
| `accepted_count` | number | **是** | 受理条数（非负整数；`"3"` 这种字符串一律不合法） |
| `rejected` | array | 否 | 逐条驳回明细；缺省视为 `[]` |
| `rejected[].case_id` | string | 是（当该项存在） | 被驳回的条目编号 |
| `rejected[].reason_code` | string | 是（当该项存在） | 驳回原因码；不在本产品词表内时原样保留、归一为 `platform_rejected` |
| `rejected[].reason_zh` | string | 否 | 中文说明，仅展示 |
| `batch_no` | string | 否 | 平台回带的批次号；**强烈建议回带** |
| `idempotency_key` | string | 否 | 平台回带的幂等键；**强烈建议回带** |

> **归属核对规则**：回执必须**可归属到本批**——回带 `batch_no` / `idempotency_key` 任一即可；
> 两者都不回带时，回执号必须按上表格式回指本批次号（批次号在回执号里是**独立的一段**，
> 左右只能是串首/串尾或 `-` / `_` 分隔）。三者都不满足 → `receipt_mismatch`，整批挂起，
> **一条都不落**。

---

### 2.2 W2 出站：院内医保结算台账回写

```
POST {HIS_BASE_URL}/api/v1/settlement/waiver-batches
Content-Type: application/json; charset=utf-8
Authorization: Bearer $HIS_TOKEN
Idempotency-Key: <batch_no>-<catalog_version>     ← 与 W1 同一个键
```

| 字段 | 类型 | 必填 | 说明 | 依据 |
|------|------|------|------|------|
| `batch_no` | string | 是 | 批次号 | 结算清单字段规范 §1 基本信息 |
| `catalog_version` | string | 是 | 互认目录版本 | 国卫医发〔2022〕6号 第十五条 |
| `receipt_no` | string | 是 | **区域平台回执号**——这笔记的是哪笔结算就靠它 | 出站写① 回执信封 |
| `summary` | object | 是 | 结论摘要，见下 | 结算清单字段规范 §1 医疗收费信息（汇总口径） |

**`summary` 字段**

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `item_count` | number | 是 | 本批条目数 |
| `consistent_count` | number | 是 | 结论「一致」条数 |
| `difference_count` | number | 是 | 结论「有差异」条数 |
| `undetermined_count` | number | 是 | 结论「不可判定」条数 |
| `refuse_count` | number | 是 | 结论「命中第十九条」条数 |
| `total_amount` | string \| null | 键必填 | 目录原价合计（单位元） |
| `waiver_amount_total` | string \| null | 键必填 | 减免金额合计（单位元） |
| `payable_amount_total` | string \| null | 键必填 | 个人负担合计（单位元） |

> `summary` 是**摘要**，不是逐条明细——逐条明细在《互认减免核对表》里，
> 台账只存入账要用的三笔合计与四态分布。四态计数之和必须等于 `item_count`。

**响应（W2 → 本产品）**

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `ack` | string | **是** | `ok`（本次写入）或 `duplicate`（台账里已有这一批）。**`duplicate` 同样算成功** |
| `ledger_no` | string | 否 | 院内台账流水号，财务科按号查账用 |
| `written_count` | number | 否 | 本次写入条数（非负整数） |

---

### 2.3 R1 入站：区域平台互认减免明细 xlsx

- 投递目录：`inbox/waiver/<batch_no>/`；批次号取自**目录名**。
- 编码：平台侧可下发 GB18030；本产品按 UTF-8 → GB18030 → GBK 顺序回退，**回读后标注实际编码**。
- 表头：**可含合并表头与合并单元格**；本产品把合并区向下填充，并**保留每条的来源行号**。
- 脏行：整行为空的行跳过且**不中断本批**；缺列的行使该行判「不可判定」并指名缺哪个键。

| 内部字段 | 入站正式列名 | 平台侧常见别名 | 入站必填 | 金额 | 出站键 | 出站作用域 | 进核对表 |
|---------|------------|--------------|---------|------|--------|-----------|---------|
| `case_id` | —（不出现在入站文件，由本产品生成） | — | 否 | 否 | `case_id` | item | 是 |
| `batch_no` | 批次号 | 结算批次号 / 批次编号 | **是** | 否 | `batch_no` | batch | 否 |
| `institution_code` | 机构编码 | 医疗机构编码 / 机构代码 | **是** | 否 | `institution_code` | item | 是 |
| `project_code` | 项目编码 | 互认项目编码 / 目录项目编码 | **是** | 否 | `project_code` | item | 是 |
| `project_name` | 项目名称 | 互认项目名称 | 否 | 否 | —（不外发） | — | 否 |
| `patient_ref` | 居民标识 | 居民编号 / 参保人标识 | 否 | 否 | `patient_ref` | item | 是 |
| `catalog_version` | 互认目录版本 | 目录版本 / 互认版本 | **是** | 否 | `catalog_version` | batch | 是 |
| `original_amount` | 原价 | 目录原价 / 项目原价 | **是** | 是 | `original_amount` | item | 是 |
| `waiver_amount` | 本院减免金额 | 减免金额 / 减免额 | **是** | 是 | `waiver_amount` | item | 是 |
| `payable_amount` | 本院实收金额 | 收费金额 / 实收金额 / `charged_amount` | **是** | 是 | `payable_amount` | item | 是 |
| `basis_clause` | —（判定内核回填，平台不提供） | — | 否 | 否 | `basis_clause` | item | 是 |
| `source_line_no` | —（本产品按来源行号回填） | — | 否 | 否 | —（不外发） | — | 是 |
| `refuse_reason_code` | 重新检查情形码 | 重新检查原因码 | 否 | 否 | —（不外发） | — | 否 |
| `refuse_evidence` | 重新检查证据 | 重新检查留痕 / 留痕证据 | 否 | 否 | —（不外发） | — | 否 |

> **缺列 vs 缺格**：缺**列**是文件口径问题（整批挂起并指名缺哪一列）；
> 缺**格**是单行问题（只挂起这一行）。两者处置不同，不要混。

---

### 2.4 R2 入站：院内 HIS 只读视图 `v_waiver_charge`

- 协议：Oracle 只读账号（`HIS_DB_USER` / `HIS_DB_PASSWORD`），字符集由 `HIS_DB_CHARSET` 指定。
- **必须列**（缺一列 → 整批挂起并指名缺哪一列，不降级）：
  `charge_id` / `patient_ref` / `project_code` / `charge_class` / `amount` / `service_date`。
- **可选列**（有就用，没有不算缺列）：
  `item`（收费项目名，用于认院内会诊费）、`consultation_declared`（会诊费已声明标志）。
  视图不给这个标志时，会诊费一律按**未声明**处理，不靠项目名猜。
- `charge_class` 取 14 类费用口径（床位/诊察/检查/化验/治疗/手术/护理/卫生材料/西药/
  中药饮片/中成药/一般诊疗/挂号/其他）；缺某类按**缺失**处理，不按 `0` 补齐。

---

### 2.5 R3 入站：区域平台互认目录

```
GET {REGIONAL_PLATFORM_BASE_URL}/api/v1/interop/mutual-recognition/catalog?version=<版本>
GET {REGIONAL_PLATFORM_BASE_URL}/api/v1/interop/mutual-recognition/catalog/versions
Authorization: Bearer $REGIONAL_PLATFORM_TOKEN
```

响应体：

| 字段 | 类型 | 说明 |
|------|------|------|
| `version` | string | 目录版本号；与请求版本不符时**不使用回带版本** |
| `effective_date` | string | 生效日期 |
| `items[]` | array | 目录条目，见下 |

`items[]` 每条：`project_code`（平台目录码）/ `name` / `hr_flag`（互认标志，未参加质量评价或
评价不合格的**不得标注**）/ `scope[]`（互认范围，机构 H 码列表，空数组表示全范围）/
`waiver_ratio`（0–1）/ `mapped_insurance_code`（「目录码 → 结算清单医保编码」映射，空串表示该版本未维护）。

> **404 = 该版本已被平台清理** → 整批判「不可判定」，**绝不拿当前版本代算**。

---

### 2.6 出站 body ↔ 入站 xlsx 列名逐项对照

这张表是厂商对接时最常查的一张：左侧是平台下发的列，右侧是本产品发出的报文键。
**对照关系由 `src/adapters/column-map.ts` 派生**，改一处必须同步改另一处。

| 入站 xlsx 列名 | → | 出站报文键（W1 `items[]` / `totals` / 顶层） | 变换规则 |
|---------------|---|--------------------------------------------|---------|
| 批次号 | → | 顶层 `batch_no` | 原样；幂等键前缀 |
| 互认目录版本 | → | 顶层 `catalog_version` | 原样；幂等键后半段 |
| —（本产品生成） | → | `items[].case_id` | 由批次号 + 来源行号生成 |
| 机构编码 | → | `items[].institution_code` | 原样；空字符串归一为 `null` |
| 项目编码 | → | `items[].project_code` | 原样；空字符串归一为 `null` |
| 居民标识 | → | `items[].patient_ref` | 原样；空字符串归一为 `null` |
| 原价 | → | `items[].original_amount` | 原样（元）；空字符串归一为 `null` |
| 本院减免金额 | → | `items[].waiver_amount` | 原样（元）；空字符串归一为 `null` |
| 本院实收金额 | → | `items[].payable_amount` | 原样（元）；空字符串归一为 `null` |
| —（判定内核回填） | → | `items[].basis_clause` | 依据条款号逐条写出，多条并列 |
| 原价（逐条求和） | → | `totals.total_amount` | 任一条缺金额 → 合计为 `null` |
| 本院减免金额（逐条求和） | → | `totals.waiver_amount_total` | 同上 |
| 本院实收金额（逐条求和） | → | `totals.payable_amount_total` | 同上 |
| —（本产品统计） | → | `totals.item_count` | = `items.length` |
| 逐条结论 | → | W2 `summary.consistent_count` / `difference_count` / `undetermined_count` / `refuse_count` | 四态计数 |
| 逐条结论 | → | W2 `summary.item_count` | = 本批条目数 |
| 区域平台回执号（W1 响应） | → | W2 `receipt_no` | 原样；缺了则**不外发** |

> **自造字段为零**：出站报文里出现的每一个字段，都能在 `SETTLEMENT_FIELD_BASIS`
> （`src/outbound/regional-submit.ts`）里查到一条「文件 + 文号 + 条款」依据。
> 厂商若要加字段，先改字段字典与本规范，再改实现——**不允许**只在实现里悄悄多一个键。

---

## 3. 幂等语义

**幂等键格式**：`<batch_no>-<catalog_version>`。批次涉及多个互认目录版本时，
版本段按字典序去重后用 `+` 连接（如 `JS-20260301-2025-Q4+2026-Q1`）。
键的真源是 `idempotencyKeyFor()`（`src/workflow/idempotency.ts`），claim 目标与键用同一套归并口径。

**三条纪律（不可商量）**

1. **一次提交只对应一笔结算。** 平台侧必须按 `Idempotency-Key` 去重：
   同一个键重复收到，必须返回**第一次**的回执，不得二次受理、不得二次记账。
2. **重试不换键、报文逐字节相同。** 本产品在同一次结算里的每一次重试，
   幂等键与报文字节完全一致——换键等于新开一笔结算，换报文等于提了一笔不同的账。
3. **键漂移即禁止外发。** 幂等键的前缀必须紧跟批次号（`批次号-…`）。
   对不上时本产品**一次都不外发**，直接报 `idempotency_key_mismatch` 并挂起整批。

**两条出站写用同一个键。** 院内台账回写（W2）与区域平台结算提交（W1）用**同一个幂等键**——
这是刻意的：同一批次只对应一笔结算，院内台账与区域平台是同一笔的两面。
键一致，院内按 `Idempotency-Key` 去重，重投多少次台账里都只有一条。

**本地 claim 表。** 本产品在发请求**之前**先落一条 `(batch_no, catalog_version)` 唯一约束的
claim 行；命中既有 claim 就不外发。因此「同一批次不产生第二次外发」有两道保险：
本地 claim（进程内 / SQLite）与平台侧 `Idempotency-Key` 去重。

---

## 4. 错误码表

错误码**没有自由文本**：状态列与错误码列只取词表内的值，诊断说明另走 `message`。
真源在 `src/workflow/errors.ts`（`ERROR_CODES`），本表是对外摘录。

| 错误码 | 分类 | 可重投 | 含义 | 处置 |
|--------|------|--------|------|------|
| `invalid_yaml` | 定义期 | 否 | 流程定义文件语法不合法 | 改配置，不重试 |
| `invalid_definition` | 定义期 | 否 | 流程定义违反不变量 | 改配置，指名违反哪条 |
| `condition_evaluation_failed` | 运行期 | 否 | 步骤条件求值失败 | 查该步条件 |
| `template_resolution_failed` | 运行期 | 否 | 模板变量替换失败 | 查该步模板 |
| `step_timeout` | 运行期 | 是 | 步骤超时 | 同键重投 |
| `webhook_failed` | 集成期 | 是 | 外部调用失败（连接失败 / 5xx / 超时） | 退避重试，同键 |
| `capacity_exceeded` | 运行期 | 是 | 并发上限已满 | 稍后重试 |
| `database_error` | 运行期 | 是 | 本地存储写入失败 | 查本地库 |
| `owner_unauthorized` | 状态期 | 否 | 经办人当前无授权 | 换授权经办人 |
| `action_not_implemented` | 定义期 | 否 | 动作尚未实现 | 改配置 |
| `step_failed` | 运行期 | 否 | 步骤执行失败（未归类） | 查日志 |
| `catalog_not_found` | 集成期 | 否 | 互认目录版本在区域平台已被清理（404） | 整批不可判定，不代算 |
| `credentials_expired` | 集成期 | 否 | 对接凭据失效 | 换凭据 |
| `partial_accepted` | 完整性期 | 否 | 平台部分受理（逐条落库） | 已受理条不回滚，驳回条人工处理 |
| `source_unreachable` | 集成期 | 是 | 取数来源不可达 | 退避重试 |
| `receipt_mismatch` | 完整性期 | 否 | 回执号 / 批次号 / 幂等键对不上 | 整批挂起，一条都不落 |
| `receipt_missing` | 完整性期 | 是 | 平台未返回可核对的回执 | 挂起，先查回执再决定重投 |
| `orphan_entity` | 完整性期 | 否 | 实体键缺失（孤儿记录） | 指名缺哪个键 |
| `illegal_state_transition` | 状态期 | 否 | 批次状态迁移不合法 | 查调用顺序 |
| `confirmation_incomplete` | 状态期 | 否 | 双人确认未成立 | 未确认不得提交结算 |
| `invalid_batch_state` | 状态期 | 否 | 批次状态不在固定词表内（数据库层 CHECK 约束同样拒写） | 改状态取值，勿写自由文本 |
| `invalid_pagination` | 运行期 | 否 | 分页参数不合法 | 改请求参数 |
| `batch_not_found` | 状态期 | 否 | 批次不存在 | 改批次号 |
| `run_not_found` | 状态期 | 否 | 运行不存在 | 改运行号 |
| `case_not_found` | 状态期 | 否 | 这一批里没有这一条（详情抽屉用；与「批次不存在」分开报） | 改条目编号，或刷新核对表 |
| `route_not_found` | 定义期 | 否 | 接口路径不存在 | 改路径 |
| `method_not_allowed` | 定义期 | 否 | 接口方法不允许 | 改方法 |
| `invalid_request_body` | 定义期 | 否 | 请求体形状不合法（写入侧：确认 / 提交的入参没过校验） | 改请求体，指名哪一项不对 |
| `platform_credentials_expired` | 集成期 | 否 | 区域平台令牌失效或被拒（401） | 换 `REGIONAL_PLATFORM_TOKEN` |
| `integration_config_invalid` | 定义期 | 否 | 对接基址 / 端点不合规（404 / 3xx / 缺凭据） | 改配置，不重试 |
| `settlement_rejected` | 集成期 | 否 | 区域平台拒收本次结算提交（4xx） | 改报文，不重试 |
| `regional_receipt_invalid` | 完整性期 | 否 | 平台回的不是合法结算回执 | 整批挂起等人工核对 |
| `idempotency_key_mismatch` | 状态期 | 否 | 幂等键与批次号对不上 | 键漂移，**禁止外发** |
| `his_credentials_expired` | 集成期 | 否 | 院内 HIS 令牌失效或被拒（401），**主提交不受影响** | 换 `HIS_TOKEN` 后同键重投 |
| `his_writeback_rejected` | 集成期 | 否 | 院内明确拒收回写（4xx） | 改报文或配置，不重试 |
| `his_writeback_failed` | 集成期 | 是 | 院内回写未完成（5xx / 超时 / 连接失败），**主提交不受影响** | 同键重投 |
| `his_writeback_invalid_response` | 完整性期 | 否 | 院内回的不是合法回写应答 | 置 `pending_writeback` 等人工核对 |
| `log_level_unknown` | 定义期 | 否 | 日志级别不在固定词表内 | 改代码里的级别取值 |
| `log_event_unknown` | 定义期 | 否 | 日志事件名不在固定词表内 | 改代码里的事件取值 |
| `log_dir_invalid` | 定义期 | 否 | 日志目录落在项目子目录内 | 改 `WAIVER_LOG_DIR` 指到发布目录之外 |
| `batch_summary_inconsistent` | 完整性期 | 否 | 运行摘要对不上（四态分布之和 ≠ 批内条目数） | 查归拢环节，不写摘要 |

> **为什么 W1 与 W2 的错误码要分开**：区域平台提交失败 = 这笔结算**还没出去**，批次要挂起等人处理；
> 院内回写失败 = 这笔结算**已经出去了**，批次必须留在 `submitted` **不回滚**，只是回写状态置
> `pending_writeback` 等重投。混成一个码，界面就会把「钱没出去」和「钱出去了但台账没写」
> 显示成同一句话——而这两件事的紧急程度恰恰相反。

---

## 5. 超时与重投约定

### 5.1 超时上限与退避

| 出站写 | 默认超时 | 最大尝试次数 | 退避基数 | 退避公式 |
|--------|---------|------------|---------|---------|
| W1 区域平台结算提交 | 10 000 ms | 3 | 500 ms | 第 n 次失败后等 `500ms × 2^(n-1)` |
| W2 院内台账回写 | 8 000 ms | 3 | 500 ms | 同上 |
| R3 互认目录 GET | 5 000 ms | 3 | 200 ms | 同上 |

### 5.2 哪些失败可以自动重试

| 失败 | 可自动重试 | 说明 |
|------|-----------|------|
| HTTP 5xx | 是 | 退避后用**同一键、同一报文**重试 |
| 连接失败 | 是 | 同上 |
| 超时 | 是 | 同上；且超时先查回执再决定要不要重投（见 5.3） |
| HTTP 401 / 403 | 否 | 令牌问题，重试没有意义，换令牌 |
| HTTP 404 | 否 | 端点配错，改配置 |
| HTTP 3xx | 否 | **不跟随重定向**（`redirect: 'manual'`），令牌不外带 |
| 其它 HTTP 4xx | 否 | 报文或批次被平台拒绝 |
| 回执 / 应答解析失败 | 否 | **不静默改数**：报固定码并整批挂起等人核对 |

### 5.3 超时的两层处置

1. **传输层**：先用同一幂等键退避重试（安全，因为平台按键去重）；
2. **重试预算耗尽仍超时**：引擎按幂等键**先查回执**——
   查到了说明平台其实已经受理，直接用那份回执（一次结算都不多）；
   查不到才用**同一个键**重投。两层都用同一个键，因此最终只产生一笔结算。

### 5.4 W2 回写失败不阻断 W1（单向依赖）

区域平台已受理的提交**不能**因为院内回写失败而回滚：钱已经在区域平台那边动了，
这时回滚意味着居民那边多扣一次钱、平台侧多一笔冲正流水，而本院只是暂时少一条台账记录。
**少一条台账记录可以补，多扣一次钱补不回来。**

因此正确处置是：

- 主提交状态**保持 `submitted`**（不回滚、不改判、不重开批次）；
- 回写状态置 `pending_writeback`，实时页「等谁确认」栏显示出来，等院内恢复；
- 院内恢复后**用同一个幂等键、逐字节相同的报文**重投，院内台账里这批**只有一条**。

处置落点（穷举，无「看情况」）：

| W2 结局 | 回写状态 | 可否自动重投 | 需人工 |
|---------|---------|-------------|-------|
| `written` | `written` | 否 | 否 |
| `unreachable` / `timed_out` | `pending_writeback` | 是 | 否 |
| `credentials_expired` | `pending_writeback` | 否（等人换令牌） | 是 |
| `invalid_response` | `pending_writeback` | 否（不猜） | 是 |
| `not_found` / `rejected` / `redirected` | `rejected` | 否 | 是 |

---

## 6. 冲正与撤回约定（本轮不提供冲正）

**本轮不提供冲正，也不提供撤回。**

- 区域平台目前没有统一的互认减免冲正接口；本产品**不自造**冲正协议，
  也**不用「再提交一笔反数金额」的方式冒充冲正**——反数提交在平台侧看就是一笔新的减免，
  账上就是两笔，核对时反而说不清。
- 因此 **spec 与 UI 均不得暴露不可用的撤回 / 冲正按钮**。界面上不存在「一键撤回」，
  也不存在「撤回失败」这种状态。
- 出错时的处置只有两条路：**挂起等人工核对**（`held`）与 **按同一幂等键重投**。
  两者都不产生第二笔结算。
- **若将来确需冲正**，必须由区域平台侧先提供正式的冲正接口规范，再由本产品新增
  固定错误码与批次状态（如 `reversal_requested` / `reversed`），
  **不得**沿用现有提交接口做反数重放。

---

## 7. 凭据来源与读取方式

**全部凭据只从环境变量读，代码内无硬编码。** 审计只记**变量名**，不记值。

| 环境变量 | 用途 | 缺失时的行为 |
|---------|------|------------|
| `REGIONAL_PLATFORM_BASE_URL` | 区域平台基址（W1 / R3） | 拒绝启动，指名该变量 |
| `REGIONAL_PLATFORM_TOKEN` | 区域平台令牌（W1 / R3） | 拒绝启动，指名该变量 |
| `HIS_BASE_URL` | 院内 HIS 基址（W2） | 拒绝启动，指名该变量 |
| `HIS_TOKEN` | 院内 HIS 令牌（W2） | 拒绝启动，指名该变量 |
| `HIS_DB_HOST` | 院内 HIS 数据库主机（R2） | 拒绝启动，指名该变量 |
| `HIS_DB_PORT` | 院内 HIS 数据库端口（R2） | 拒绝启动，指名该变量 |
| `HIS_DB_USER` | 院内 HIS 只读账号（R2） | 拒绝启动，指名该变量 |
| `HIS_DB_PASSWORD` | 院内 HIS 只读账号口令（R2） | 拒绝启动，指名该变量 |
| `HIS_DB_CHARSET` | 院内库连接字符集（R2） | 使用默认字符集（`AL32UTF8`），不报错 |

> **不是凭据的两个参数**：R1 的投递目录与实时页端口由**命令行参数**给，不走环境变量——
> `cli.ts --inbox <目录>`（默认 `inbox/waiver`）、`--port <端口>`（默认 `0`，即由系统分配）。
> 目录名即批次号：`inbox/waiver/<批次号>/<明细文件>` 或平铺的 `inbox/waiver/<批次号>.xlsx`。

**读取方式**

- 基址必须是**显式的源**：带协议、不得带用户名口令（`https://user:pass@host` 会把口令写进 URL）、
  不得带查询串与片段、不得含空白或控制字符、尾斜杠规范化掉。
- 基址**默认只接受 https**；只有回环主机（`127.0.0.1` / `::1` / `localhost`）允许 http——
  那是本地联调用的院内替身，不是在生产里明文传令牌。
- 令牌必须能原样放进 HTTP 请求头：只允许可打印 ASCII，**不得含 CR/LF**
  （含 CR/LF 就是请求头注入，一行 `\r\n` 能把第二个请求头塞进去）。

**凭据缺失时的启动行为：拒绝启动并指名变量。**

缺凭据不是「用默认值接着跑」的场景——拿空令牌去请求只会得到一个含义不明的 401。
本产品在启动期做自检（`cli.ts verify-creds`），缺哪一项就在错误里点名哪一项，
例如「院内回写对接凭据不齐：缺环境变量 HIS_BASE_URL、HIS_TOKEN」，
**指名之后信息科照着变量名补齐即可**。运行期发现凭据失效则按第 4 节的固定码处置。

---

## 8. 契约测试与替身位置

`tests/contract/` 里的测试**按本文件跑**：

| 契约用例 | 覆盖的规范条款 |
|---------|--------------|
| 提交 → 回执核对 | 2.1 报文字段与响应字段；第 3 节幂等语义 |
| 部分成功按条落库 | 2.1 响应 `rejected[]`；4. 错误码 `partial_accepted` |
| 幂等重投不产生第二次外发 | 第 3 节纪律 1–3 |
| 报文字段覆盖结算清单必填口径 | 2.1「键齐备、取不到为 null」+ 结算清单字段规范 §3 |

契约测试使用**本地替身**（`127.0.0.1` 起的 HTTP 服务）与**真实 `fetch` 客户端**，
因此验的是真实协议路径（路径、请求头、报文字节），不是假客户端的自我循环。
**替身不是最终集成面**——最终集成面永远是第 1 节列的真实端点。

---

## 9. 厂商私有字段差异的收敛位置

区域平台若是厂商私有接口，字段命名与本规范不一致时：

- 差异**全部收敛在一个适配层**（R1 的 xlsx 适配器、R3 的目录适配器），
  **规则层与判定内核不改**。适配器负责把厂商私有列名映射到 `src/adapters/column-map.ts`
  的内部字段；映射不到就报「不可判定」并指名缺哪条映射，**不猜、不按 0 补齐**。
- 出站报文的字段名**不随厂商变**——本产品发出的 `batch_no` / `items[]` / `totals`
  按本规范固定，厂商差异由**厂商侧的适配**吸收。
- 因此对接一次的成本集中在改适配层（约一个文件），而不是改判定规则。
