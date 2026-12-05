# 样例（tests/samples/）

**本目录放的是「拿来就能跑」的样例数据**，供演示、联调与界面验收使用。
它们**不参与通过判定**，也**不得用于声称准确率**——准确率只认
`tests/gold/` 上的人工标注金标准。

## 目录里有什么

| 文件 | 来源 | 用途 |
|------|------|------|
| `waiver_batch_sample.xlsx` | 手工构造（8 行） | **脏数据样例**：合并表头、合并单元格、空值脏行、一行缺列、一行目录外项目。用来验适配层面对脏数据的处置。 |
| `waiver_batch_sample.gb18030.xlsx` | 手工构造（GB18030 编码） | 老式导出的编码样例：同内容不同编码，验编码回退与「实际编码」标注。 |
| `waiver_batch_250_42.xlsx` | **脚本生成**（250 行，seed 42） | **规模样例**：超过一页（50 行）才谈得上翻页，核对表页的分页与筛选机制用它验。 |
| `waiver_batch_drawer.xlsx` | **脚本生成**（4 行，`scripts/make-drawer-sample.mjs`） | **详情抽屉样例**：带结算清单支付分项区（金额合计 / 医保统筹基金支付 / 补充医疗保险支付 / 医疗救助支付 / 个人负担 / 其他支付 / 个人支付），把抽屉要显形的四种情形摆齐——勾稽平、勾稽不平、孤儿记录（缺机构编码）、某项未报（个人负担空）。 |
| `catalog-snapshot.json` | 脚本生成（离线副本，不联网） | 互认目录快照（`CAT-EX-A`），区域平台互认目录 HTTP GET 的离线替身。 |
| `authority-snapshot.json` | 手工构造 | 授权快照替身：查询经办人此刻的授权位（授权闸门用）。 |

## 隔离纪律

| 目录 | 数据来源 | 用途 | 能否声称准确率 |
|------|----------|------|----------------|
| `tests/gold/` | **双人独立人工标注** | 判定内核通过判定、混淆矩阵、precision / recall / 拒判率 | ✅ 可以 |
| `tests/samples/` | 手工构造 + 脚本生成的**样例** | 演示、联调、界面验收（分页 / 筛选 / 导出机制） | ❌ **不可以** |
| `tests/stress/` | 脚本生成（1500–3000 行压力批次） | 规模与鲁棒性：耗时、内存、脏数据不炸批次 | ❌ **不可以** |

理由：生成器按规则造数，规则当然全过——用生成器的结果声称准确率是自证循环。
`tests/gold/gold-schema.test.mjs` 会对全量测试文件做扫描：**任何参与通过判定的
用例都不得引用 `tests/stress/`**。

生成器允许写入本目录与 `tests/stress/`；目标路径落在 `tests/gold/` 时直接报错退出。

## 重新生成 250 行样例

同 seed 两次运行**逐字节一致**（可重跑、可复核）：

```bash
node scripts/gen-batch.mjs --rows 250 --seed 42 --out tests/samples
```

生成器会额外产出 `waiver_batch_250_42.gb18030.xlsx` 与
`perturbations_250_42.json`（扰动清单）。样例目录只留批次文件本身，
其余两个产物用完可删。

当前样例批次里预置的扰动（250 行）：`missing_catalog_version 3` ·
`missing_institution_code 3` · `missing_required 3` · `amount_mismatch 5` ·
`refuse_hit 8` · `no_hr_flag 4` · `catalog_out_of_scope 5` · `blank_row 2` ·
`merged_cell 20` · `merged_header 1`。

## 重新生成详情抽屉样例

```bash
node scripts/make-drawer-sample.mjs
```

四行数据，覆盖四种情形：**勾稽平**（两式都平）、**勾稽不平**（式一差 5.00 元）、
**孤儿记录**（机构编码为空，指名缺机构编码）、**某项未报**（个人负担那一格为空，
显示 `—` 而不是 0）。样例里所有标识都是脱敏占位。
