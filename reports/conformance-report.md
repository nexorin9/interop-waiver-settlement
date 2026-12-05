# 三形态取数一致性核对报告

结论：通过（无违反级发现）｜记录 8 条｜对齐比对 4 对｜逐字段比对 12 项｜违反 0｜业务差异 0｜备注 0

## 发现

（无：三条取数路在共有字段上逐字段相等）

## 覆盖矩阵（哪个字段由哪条取数形态产出）

| 字段 | 产出方 | 不产出方 |
|---|---|---|
| case_id | xlsx_file_drop | his_readonly_view、regional_catalog_http |
| institution_code | xlsx_file_drop | his_readonly_view、regional_catalog_http |
| project_code | his_readonly_view、xlsx_file_drop、regional_catalog_http | — |
| patient_ref | his_readonly_view、xlsx_file_drop | regional_catalog_http |
| catalog_version | xlsx_file_drop、regional_catalog_http | his_readonly_view |
| original_amount | xlsx_file_drop | his_readonly_view、regional_catalog_http |
| waiver_amount | xlsx_file_drop | his_readonly_view、regional_catalog_http |
| payable_amount | his_readonly_view、xlsx_file_drop | regional_catalog_http |
| basis_clause | xlsx_file_drop | his_readonly_view、regional_catalog_http |
| source_line_no | xlsx_file_drop | his_readonly_view、regional_catalog_http |

