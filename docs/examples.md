# 输出样例全集

本文档收《互认减免核对系统》的**完整输出形状**：终端回显、步骤轨迹 JSON、读接口 JSON、条目详情 JSON 与写入侧返回。
README 里只留最常用的两段（终端输出与核对表 CSV），其余按需来本文档查。

所有片段都是**真跑出来的**（`tests/samples/` 里的脱敏样例批次），标识一律占位，不指向任何真实机构或居民。
复现命令见每节标题下方的代码块。

---

## 1. 步骤轨迹（`workflow` 子命令输出片段）

八步里条件不成立的那几步标 **`skipped`**（跳过，不是失败），轨迹里写明为什么跳过；
运行整体仍是 `completed`，错误码为空。

```bash
node src/cli.ts workflow --root . --inbox <投递目录>
```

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

跳过的步骤**不计入错误统计**、**不阻断后续步骤**、**不调用处理器**。整轮跑完后 `error_count = 0`、`failed_count = 0`、
`skipped_count = 3`，运行摘要 `status = "completed"`。

---

## 2. 读接口输出（`GET /api/v1/batches`）

实时页就吃这份 JSON。批次带状态、当前步、步骤轨迹与错误码；翻页游标是
`before` + `before_id` 两元组，**必须成对**回传。

```bash
node scripts/probe-read-model.mjs --db data/waiver.db --http 8787
curl -s "http://127.0.0.1:8787/api/v1/batches?limit=2" | jq .
```

```json
{
  "batches": [
    {
      "batch_no": "占位批次丙",
      "status": "held",
      "state_source": "batch_state_event",
      "run_status": "completed",
      "current_step": "archive",
      "trace": [
        { "seq": 1, "step_id": "catalog_check", "name": "目录版本核对", "status": "done", "error_code": null, "duration_ms": 1 },
        { "seq": 3, "step_id": "waiver_recompute", "name": "减免复算", "status": "skipped", "error_code": null,
          "message": "按《流程定义》条件「field_exists:his_charge_lines」不成立（批次上下文里没有字段「his_charge_lines」），本步跳过（不是失败）" },
        { "seq": 6, "step_id": "idempotent_submit", "name": "幂等提交", "status": "skipped", "error_code": null,
          "message": "按《流程定义》条件「batch_attr_eq:confirm_ok:true」不成立（批次属性「confirm_ok」当前值「false」，与条件「true」不一致），本步跳过（不是失败）" }
      ],
      "error_code": null,
      "last_activity_at": "2026-11-29T12:17:52.352Z",
      "run_count": 1
    }
  ],
  "next": null,
  "limit": 2
}
```

取不到的时候也是固定形状，实时页不用猜 HTTP 状态码：

```json
{
  "error": {
    "code": "invalid_pagination",
    "message": "分页参数不合法：limit 必须是 1–100 的整数，收到 101",
    "details": { "reason": "limit_out_of_range", "limit": 101, "min": 1, "max": 100 }
  }
}
```

批次号不存在时返回 **404 + `batch_not_found`**（`details.batch_no` 指名查的是哪一批）；
运行号不存在时返回 **404 + `run_not_found`**。都不给空表、不给空数组。

---

## 3. 条目详情（`GET /api/v1/batches/{批次号}/cases/{条目编号}`）

详情抽屉吃这份 JSON：举证四件套（原文行号 / 互认目录版本 / 依据条款号 / 依据原文摘录）+ 四项勾稽值。
**与核对表同源**——同一批、同一遍判定，两边不会对不上。

```bash
curl -s "http://127.0.0.1:8787/api/v1/batches/<批次号>/cases/CASE-L0005" | jq .
```

```json
{
  "detail": {
    "case_id": "CASE-L0005",
    "source_line_no": 5,
    "catalog_version": "CAT-EX-A",
    "verdict": "difference",
    "verdict_label": "有差异",
    "basis_clauses": ["医保办发〔2021〕34号", "医保结算清单字段规范 §1", "国卫医发〔2022〕6号 第十三条", "国卫医发〔2022〕6号 第二十八条"],
    "basis_excerpt": "金额合计=医保统筹基金支付+补充医疗保险支付+医疗救助支付+个人负担，个人负担=其他支付+个人支付",
    "reconcile": {
      "status": "unbalanced",
      "items": [
        { "key": "total_amount", "label": "金额合计", "text": "50.00", "state": "reported" },
        { "key": "fund_payment", "label": "医保统筹基金支付", "text": "30.00", "state": "reported" },
        { "key": "personal_burden", "label": "个人负担", "text": "15.00", "state": "reported" }
      ],
      "identities": [
        { "label": "式一", "balanced": false, "diff_cents": 500,
          "expression": "金额合计 50.00 ≠ 医保统筹基金支付 30.00 + 补充医疗保险支付 0.00 + 医疗救助支付 0.00 + 个人负担 15.00" },
        { "label": "式二", "balanced": true, "diff_cents": 0,
          "expression": "个人负担 15.00 = 其他支付 0.00 + 个人支付 15.00" }
      ],
      "missing_items": []
    },
    "missing_keys": [],
    "confirmation_status": "pending",
    "confirmation_status_label": "待确认",
    "required_roles": [
      { "role": "医保办对账岗", "label": "医保办对账岗" },
      { "role": "财务科结算岗", "label": "财务科结算岗" }
    ]
  }
}
```

`missing_keys` 非空时，抽屉直接写「缺哪个键」（缺机构编码？缺目录版本？缺支付分项？），
不留白、不让人回头翻原始文件猜。

---

## 4. 双人确认与提交（写入侧返回）

记一条双人确认成功（**确认是只增不改的审计事实**）：

```bash
curl -s -X POST "http://127.0.0.1:8787/api/v1/batches/<批次号>/confirmations" \
  -H 'content-type: application/json' \
  -d '{"case_id":"CASE-L0005","role":"医保办对账岗","approver":"张三","approved":true}' | jq '.confirmation'
```

```json
{
  "confirmation": {
    "batch_no": "示例批次甲",
    "pending_count": 3,
    "confirmed_count": 0,
    "unconfirmed_count": 3,
    "unconfirmed_case_ids": ["CASE-L0005", "CASE-L0006", "CASE-L0007"],
    "confirmed": false,
    "confirmed_roles": ["医保办对账岗"],
    "missing_roles": ["财务科结算岗"],
    "missing_counts": { "医保办对账岗": 2, "财务科结算岗": 3 },
    "denial_reason": "role_missing",
    "reason_zh": "还有 3 条待确认条目未完成双人确认，缺 财务科结算岗",
    "can_submit": false
  }
}
```

未完成双人确认就提交 —— **409，且零外发调用**：

```bash
curl -s -X POST "http://127.0.0.1:8787/api/v1/batches/<批次号>/submit" \
  -H 'content-type: application/json' -d '{}' | jq '.error'
```

```json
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

页面上那个灰掉的「提交区域平台」按钮只是提示；**后端这道闸才是保证**——
绕过界面直接打接口，同样 409，一次外发调用都不会发生。

---

## 5. 破坏性写动作（撤回确认 / 重跑）

两个破坏性动作都要求二次确认，并把操作人写进审计表（只增不改）：

| 动作 | 端点 | 返回 |
|------|------|------|
| 撤回本批确认 | `POST /api/v1/batches/{batch_no}/confirmations/withdraw` | `withdrawn_count` + 撤回后的批次确认状态；请求体不含岗位或署名时 400 + `invalid_request_body` |
| 重跑这一批 | `POST /api/v1/batches/{batch_no}/rerun` | 新一轮运行的运行号与步骤轨迹；批次不存在 404 + `batch_not_found`，非法状态迁移 `illegal_state_transition` |

---

## 6. 产物文件

| 产物 | 路径 | 说明 |
|------|------|------|
| 《互认减免核对表》CSV | `out/verdicts.csv` | UTF-8 BOM、中文列名、金额两位小数带千分位、缺额写 `—`（不是 0） |
| 《互认减免核对表》xlsx | `out/verdicts.xlsx` | 与 CSV **逐格相等**（列序、内容一致），金额列存真数值、带 `#,##0.00` 显示格式 |
| 运行轨迹与审计 | `data/waiver.db` | SQLite 单文件；`step_traces` 与 `audit` 由触发器拒绝 UPDATE / DELETE |
| 混淆矩阵 | `reports/gold-matrix.md` / `.json` | 四数 + 4×4 混淆对 + 逐条错例清单 |
| 基准对照 | `reports/benchmark.md` / `.json` | 手工基线与本产品两列并排（耗时倍数、差异条数逐行相等） |
| 一致性核对 | `reports/conformance-report.md` / `.json` | 三种取数形态同一份样例的逐字段比对结果 |
