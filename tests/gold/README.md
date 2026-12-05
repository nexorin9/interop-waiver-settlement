# 金标准夹具（tests/gold/）

判定内核「判得对」的唯一依据。本目录的样例**全部由医保办对账岗与财务科结算岗双人独立人工标注**，
**不是**规则生成器产出的——用生成器造样例再拿它当答案，等于自己给自己判卷。

- 夹具文件：`cases.jsonl`（每行一条 JSON）
- 互认目录快照（人工转录，脱敏）：`catalog/2026-Q1.json`、`catalog/2025-Q4.json`
- 第十九条六情形枚举与留痕要求：`refuse-codes.json`
- 规则依据原文摘录与规则映射表：`../../docs/basis/`

## 字段口径

| 字段 | 含义 |
|------|------|
| `case_id` | 样例编号（GOLD-0001 …），批次内唯一 |
| `category` | 样例类别（决定它考哪条规则，见下表） |
| `input.record` | 内部统一记录 WaiverRecord 形状；**金额单位为「分」的整数**，`null` 表示缺失 |
| `input.catalog_version` | 本条按哪个互认目录版本判定（随批次冻结，不用当前版本代算） |
| `input.his_charges` | 院内 HIS 收费明细行（可缺省＝无收费行） |
| `input.charge_classes` | 14 类费用金额；`null`＝该类目**未报**（≠ 0） |
| `input.charge_total` | 分类金额合计（R6 比对对象） |
| `input.payment_breakdown` | 结算分项（医保统筹 / 补充医疗 / 医疗救助 / 个人负担 / 其他支付 / 个人支付 / 金额合计），R5 勾稽用 |
| `input.refuse` | 第十九条情形码与留痕证据（`refuse-codes.json` 的 code / evidence_required） |
| `expected_verdict` | 四态结论之一：`一致` / `有差异` / `不可判定` / `命中第十九条` |
| `expected_basis` | 依据条款号列表（必须在 `docs/basis/` 有对应摘录） |
| `is_negative` | 是否负样本（见下） |
| `annotation_source` | 恒为 `manual`——出现 `generator` 即视为自证循环，测试直接失败 |
| `annotator` | 双人独立标注结果（`primary`＝医保办对账岗、`secondary`＝财务科结算岗） |
| `conflict_flag` | 两人结论不一致 → `true`，留科室复核，**复核前不计入通过判定集** |

## is_negative 的口径

- `true` = **负样本**：这条考的是「**不该判成一致**」的边界——应判不出（不可判定）、应拒绝或应判错（有差异）。
  用来量判定内核的**拒判能力**与**差异召回能力**。
- `false` = **正样本**：输入完整、按规则可稳定给出确定结论的干净路径（`一致`，以及证据齐备的 `命中第十九条`——
  第十九条是「明确拒减免」的确定结论，不属于「应判错」）。

「不可判定」与「有差异」都是负样本：**把不可判定错判成一致**（false_accept_on_undetermined）是零容忍红线，
把有差异错判成一致则是错减免，两者都必须被测出来。

## 组成（当前 66 条，通过判定集 62 条）

| 类别 | 条数 | 期望结论 | 考哪条规则 |
|------|------|----------|------------|
| `consistent_clean` | 24 | 一致 | R1/R2/R4/R5/R6/R7 全通；含目录减免比例 0.5、保留诊察类费用、容差内 1 分边界 |
| `refuse_hit` | 6 | 命中第十九条 | R3：六情形各一例，证据留痕齐全 |
| `catalog_out_of_scope` | 2 | 不可判定 | R4：项目不在互认目录内 |
| `no_hr_flag` | 2 | 不可判定 | R4：目录内但未标注互认标志（HR） |
| `scope_not_covered` | 2 | 不可判定 | R4：互认范围未覆盖本机构 |
| `refuse_unmarked` | 6 | 不可判定 | R3：情形码在但证据未留痕 → 不得命中 |
| `refuse_invalid_code` | 3 | 不可判定 | R3：情形码越界 → 拒绝并报固定错误码 |
| `refuse_evidence_mismatch` | 2 | 不可判定 | R3：留的证据与所选情形不符 |
| `refuse_evidence_incomplete` | 1 | 不可判定 | R3：证据只留一半 |
| `reconcile_unbalanced` | 4 | 有差异 | R5：第一式不平 / 第二式不平 / 各一条 0.02 元超容差 |
| `entity_key_missing` | 3 | 不可判定 | R8：缺机构 H 码 / 缺项目编码 / 缺互认目录版本 |
| `mapping_missing` | 1 | 不可判定 | R8：目录码 → 医保编码映射缺失 |
| `required_missing` | 2 | 不可判定 | R7/R6：原价缺失、14 类中「检查」类目缺失（缺失 ≠ 0） |
| `payable_counter_example` | 4 | 有差异 | R1/R2：仍收检查费 / 减免比例用错 / 申报减免与实收不符 / 容差外 2 分 |
| `conflict_pending_review` | 4 | 待复核 | 双人标注不一致，`conflict_flag=true`，不计入通过判定集 |

负样本占比：全量 35/66 = 53.0%；**通过判定集 32/62 = 51.6%**（均 ≥ 50%）。

## 金额容差

内部金额一律「分」整数，比较容差 **1 分（0.01 元）**：差 1 分判一致（如 `GOLD-0019`），
差 2 分（0.02 元）判有差异（如 `GOLD-0062`）。

## 数据集隔离纪律

- `tests/gold/`：**人工标注**，参与通过判定，用于声称 precision / recall / 拒判率 / false_accept_on_undetermined。
- `tests/stress/`：**脚本生成**，只做规模与鲁棒性，**不参与通过判定、不得用于声称准确率**。
- 任何通过判定用的例都不得引用 `tests/stress/` 下的文件；`gold-schema.test.mjs` 会对全量测试文件做扫描断言。
