/**
 * 三形态 conformance 样例的**渲染器**：把同一份事实集渲染成三种物理形态。
 *
 * 三条取数路读的东西根本不是同一种东西：
 *   · 区域平台 xlsx 文件投递 —— 减免明细（一行一条减免，带合并表头）；
 *   · 院内 HIS 只读视图       —— 收费行（Oracle 视图里的行，列名是厂商写法）；
 *   · 区域平台互认目录       —— 目录快照 JSON（项目级，一个项目一条目录项）。
 *
 * 所以「三条路读同一个文件」是不成立的。能成立的是：**同一份事实**分别以三种
 * 物理形态交付，各自走各自适配器解析，归一到 WaiverRecord 之后逐字段比对。
 *
 * 事实集在 `tests/fixtures/conformance/batch.json`（**人工书写**，不是任何生成器
 * 的产物——否则就成了自己给自己判卷）。本文件只做「渲染」：把事实写进三种
 * 物理形态，不做任何解析与判断。解析在适配器里，判断在
 * `src/adapters/conformance.ts`。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildWorkbook } from './xlsx-writer.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

/** 事实集的默认位置。 */
export const CONFORMANCE_FIXTURE_PATH = join(HERE, '..', '..', 'tests', 'fixtures', 'conformance', 'batch.json');

/** 交付文件的列名（与 src/adapters/column-map.ts 的入站别名一致）。 */
export const DELIVERY_HEADERS = [
  '批次号',
  '项目编码',
  '项目名称',
  '机构编码',
  '互认目录版本',
  '居民标识',
  '原价',
  '本院减免金额',
  '本院实收金额',
];

/** 交付文件的分组行（平台导出常见：标题行 + 分组行 + 表头行）。 */
export const DELIVERY_GROUP_ROW = [
  '结算批次与互认项目',
  null,
  '机构与互认目录',
  null,
  null,
  '参保人',
  '金额（元）',
  null,
  null,
];

/** 交付文件的标题行。 */
export const DELIVERY_TITLE = '区域平台检查检验结果互认减免明细（conformance 样例）';

/** 读事实集。 */
export function loadCanonicalBatch(path = CONFORMANCE_FIXTURE_PATH) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.records)) {
    throw new Error(`事实集格式不对（缺 records 数组）：${path}`);
  }
  return raw;
}

/**
 * 渲染成区域平台交付文件（xlsx 字节）。
 *
 * 交付文件的行布局：第 1 行标题、第 2 行分组行、第 3 行表头、第 4 行起是数据——
 * 与平台真实导出一致，也逼着适配层的「多表头 + 行号不丢」这条纪律真的被走到。
 */
export function renderDeliveryXlsx(facts) {
  const rows = [
    { r: 1, cells: [DELIVERY_TITLE] },
    { r: 2, cells: DELIVERY_GROUP_ROW },
    { r: 3, cells: DELIVERY_HEADERS },
  ];
  facts.records.forEach((record, index) => {
    rows.push({
      r: 4 + index,
      cells: [
        facts.batch_no,
        record.project_code,
        record.project_name,
        facts.institution_code,
        facts.catalog_version,
        record.patient_ref,
        record.original_amount,
        record.waiver_amount,
        record.payable_amount,
      ],
    });
  });
  return buildWorkbook({
    rows,
    merges: ['A1:I1', 'A2:B2', 'C2:E2', 'G2:I2'],
    sheetName: '互认减免明细',
  });
}

/**
 * 渲染成院内 HIS 只读视图的行（Oracle 风格的列名：大写）。
 *
 * 院内侧只给**收费行**：居民标识、项目编码、类目、金额、服务日期——它给不出
 * 平台那边的原价与减免金额，这正是「三条路各自负责的字段不同」的实物。
 */
export function renderHisRows(facts) {
  return facts.records.map((record, index) => ({
    CHARGE_ID: `CHG-EX-${String(index + 1).padStart(4, '0')}`,
    PATIENT_REF: record.patient_ref,
    PROJECT_CODE: record.project_code,
    CHARGE_CLASS: record.charge_class,
    AMOUNT: record.payable_amount,
    SERVICE_DATE: record.service_date,
  }));
}

/** HIS 只读视图的列（探测列名用；大小写不敏感，厂商写法不同也能认）。 */
export const HIS_VIEW_COLUMNS = [
  'CHARGE_ID',
  'PATIENT_REF',
  'PROJECT_CODE',
  'CHARGE_CLASS',
  'AMOUNT',
  'SERVICE_DATE',
];

/**
 * 渲染成区域平台互认目录快照（项目级：一个项目一条目录项）。
 *
 * 目录里没有的项目，渲染时就不出现——那是「目录外项目」的由来，
 * 由核对模块指名，而不是悄悄按 0 处理。
 */
export function renderCatalogSnapshot(facts) {
  const items = [];
  const seen = new Set();
  for (const record of facts.records) {
    if (record.in_catalog === false) continue;
    if (seen.has(record.project_code)) continue;
    seen.add(record.project_code);
    items.push({
      project_code: record.project_code,
      name: record.project_name,
      hr_flag: true,
      scope: [facts.institution_code],
      waiver_ratio: record.waiver_ratio ?? 0,
      mapped_insurance_code: `INS-${record.project_code}`,
    });
  }
  return {
    version: facts.catalog_version,
    effective_date: facts.effective_date,
    items,
  };
}

/**
 * 渲染成互认目录快照的 HTTP 响应体（JSON 字符串）。
 */
export function renderCatalogResponseBody(facts) {
  return JSON.stringify(renderCatalogSnapshot(facts));
}
