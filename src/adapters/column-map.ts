/**
 * 字段映射的**单一真源**：内部字段 ↔ 入站列名 ↔ 出站报文键 ↔ 核对表列。
 *
 * 为什么只有一张表。入站解析（区域平台明细 xlsx）、出站提交（结算报文）、
 * 核对表导出、必填校验，这四处任何一处各写一份字段清单，迟早对不上号——
 * 核对表上写「减免金额」、提交报文里发 waiver_amount、必填校验又查另一个键，
 * 出了差异医保办查哪一处都查不明白。所以本文件是**唯一**的字段字典，
 * 其余模块只从这里取，不再各写一份。
 *
 * 一条字段规格说五件事：
 *   · **入站列名别名**：同一个字段，平台这次叫「原价」、下次叫「目录原价」，
 *     有的表直接吐英文字段——匹配时忽略大小写与空白。
 *   · **是否入站必填**：缺这一列是**文件口径**问题（批次口径不成立），
 *     整批挂起并指名缺哪一列；缺某一格是**单行**问题，只挂起这一行。
 *   · **是否金额字段**：内部一律用「分」的整数表示，`null` = 没取到，
 *     与 `0` 严格分开（缺失 ≠ 零）。
 *   · **出站报文键与作用域**：批次级（batch_no / catalog_version）还是
 *     条目级（items[] 里的字段）。
 *   · **是否进《互认减免核对表》**：核对表是给人看的，列的顺序就是
 *     医保办逐列核对的顺序。
 *
 * 内部字段名一律用**结算侧口径**（`payable_amount` = 本院实收），
 * 平台侧的叫法（`charged_amount` / 「本院实收金额」）只是入站别名。
 */

/** 出站报文里字段的作用域。 */
export type OutboundScope = 'batch' | 'item';

/** 一条字段规格。 */
export interface FieldSpec {
  /** 内部字段名（= `WaiverRecord` 的键）。 */
  field: string;
  /** 中文列名：报错文案、核对表说明用。 */
  label: string;
  /**
   * 平台交付文件里的**正式列名**；null = 不是入站列（内部字段，如 case_id）。
   *
   * 正式列名与别名分开记，是因为两处用法不同：产品侧按别名**宽容**匹配
   * （同一个字段平台可能换叫法），而按正式列名**严格**认列的地方（手工
   * 基线那一侧照着文件原样认）要用这个名字。两边都从这张表取，不各写一份。
   */
  inbound_header: string | null;
  /**
   * 入站列名别名；**空数组 = 不是入站列**（内部字段，如 case_id）。
   *
   * 匹配时忽略大小写与空白，全角空格也算空白。
   */
  inbound_aliases: string[];
  /** 入站必填：缺这一列 → 整批口径不成立 → 整批挂起并指名。 */
  required: boolean;
  /** 金额字段：内部以「分」表示，null = 没取到（≠ 0）。 */
  amount: boolean;
  /** 出站报文的键；null = 不外发。 */
  outbound_key: string | null;
  /** 出站作用域；outbound_key 为 null 时无意义。 */
  outbound_scope: OutboundScope | null;
  /** 是否进《互认减免核对表》。 */
  ledger: boolean;
}

/**
 * 字段字典（**唯一真源**）。
 *
 * 顺序即核对表的列顺序（ledger = true 的那些按此顺序排），
 * 其余模块从这张表派生自己的清单，不再另写。
 */
export const FIELD_SPECS: readonly FieldSpec[] = [
  {
    field: 'case_id',
    label: '条目编号',
    inbound_header: null,
    inbound_aliases: [],
    required: false,
    amount: false,
    outbound_key: 'case_id',
    outbound_scope: 'item',
    ledger: true,
  },
  {
    field: 'batch_no',
    label: '批次号',
    inbound_header: '批次号',
    inbound_aliases: ['批次号', '结算批次号', '批次编号', 'batch_no'],
    required: true,
    amount: false,
    outbound_key: 'batch_no',
    outbound_scope: 'batch',
    ledger: false,
  },
  {
    field: 'institution_code',
    label: '机构编码',
    inbound_header: '机构编码',
    inbound_aliases: ['机构编码', '医疗机构编码', '机构代码', 'institution_code'],
    required: true,
    amount: false,
    outbound_key: 'institution_code',
    outbound_scope: 'item',
    ledger: true,
  },
  {
    field: 'project_code',
    label: '项目编码',
    inbound_header: '项目编码',
    inbound_aliases: ['项目编码', '互认项目编码', '目录项目编码', 'project_code'],
    required: true,
    amount: false,
    outbound_key: 'project_code',
    outbound_scope: 'item',
    ledger: true,
  },
  {
    field: 'project_name',
    label: '项目名称',
    inbound_header: '项目名称',
    inbound_aliases: ['项目名称', '互认项目名称', 'project_name'],
    required: false,
    amount: false,
    outbound_key: null,
    outbound_scope: null,
    ledger: false,
  },
  {
    field: 'patient_ref',
    label: '居民标识',
    inbound_header: '居民标识',
    inbound_aliases: ['居民标识', '居民编号', '参保人标识', 'patient_ref'],
    required: false,
    amount: false,
    outbound_key: 'patient_ref',
    outbound_scope: 'item',
    ledger: true,
  },
  {
    field: 'catalog_version',
    label: '互认目录版本',
    inbound_header: '互认目录版本',
    inbound_aliases: ['互认目录版本', '目录版本', '互认版本', 'catalog_version'],
    required: true,
    amount: false,
    outbound_key: 'catalog_version',
    outbound_scope: 'batch',
    ledger: true,
  },
  {
    field: 'original_amount',
    label: '原价',
    inbound_header: '原价',
    inbound_aliases: ['原价', '目录原价', '项目原价', 'original_amount'],
    required: true,
    amount: true,
    outbound_key: 'original_amount',
    outbound_scope: 'item',
    ledger: true,
  },
  {
    field: 'waiver_amount',
    label: '减免金额',
    inbound_header: '本院减免金额',
    inbound_aliases: ['减免金额', '本院减免金额', '减免额', 'waiver_amount'],
    required: true,
    amount: true,
    outbound_key: 'waiver_amount',
    outbound_scope: 'item',
    ledger: true,
  },
  {
    field: 'payable_amount',
    label: '收费金额',
    inbound_header: '本院实收金额',
    inbound_aliases: ['收费金额', '实收金额', '本院实收金额', 'charged_amount', 'payable_amount'],
    required: true,
    amount: true,
    outbound_key: 'payable_amount',
    outbound_scope: 'item',
    ledger: true,
  },
  {
    field: 'basis_clause',
    label: '依据条款号',
    inbound_header: null,
    inbound_aliases: [],
    required: false,
    amount: false,
    outbound_key: 'basis_clause',
    outbound_scope: 'item',
    ledger: true,
  },
  {
    field: 'source_line_no',
    label: '原文行号',
    inbound_header: null,
    inbound_aliases: [],
    required: false,
    amount: false,
    outbound_key: null,
    outbound_scope: null,
    ledger: true,
  },
  {
    field: 'refuse_reason_code',
    label: '重新检查情形码',
    inbound_header: '重新检查情形码',
    inbound_aliases: ['重新检查情形码', '重新检查原因码', 'refuse_reason_code'],
    required: false,
    amount: false,
    outbound_key: null,
    outbound_scope: null,
    ledger: false,
  },
  {
    field: 'refuse_evidence',
    label: '重新检查证据',
    inbound_header: '重新检查证据',
    inbound_aliases: ['重新检查证据', '重新检查留痕', '留痕证据', 'refuse_evidence'],
    required: false,
    amount: false,
    outbound_key: null,
    outbound_scope: null,
    ledger: false,
  },
];

/** 是入站列的规格（internal-only 字段不在其中）。 */
export const INBOUND_FIELD_SPECS: readonly FieldSpec[] = FIELD_SPECS.filter(
  (spec) => spec.inbound_aliases.length > 0,
);

/** 内部字段 → 入站列名别名（派生，不再手写第二份）。 */
export const INBOUND_ALIASES: Record<string, string[]> = Object.fromEntries(
  INBOUND_FIELD_SPECS.map((spec) => [spec.field, [...spec.inbound_aliases]]),
);

/**
 * 平台交付文件的正式列名 → 内部字段（派生，不再手写第二份）。
 *
 * 按**正式列名严格**认列的地方（手工基线那一侧照着文件原样认）用它；
 * 产品侧按别名宽容匹配，用 `INBOUND_ALIASES`。
 */
export const INBOUND_HEADERS: Record<string, string> = Object.fromEntries(
  INBOUND_FIELD_SPECS.map((spec) => [spec.inbound_header as string, spec.field]),
);

/** 入站缺哪一列就整批挂起——这几列缺了，批次的口径就不成立。 */
export const REQUIRED_INBOUND_FIELDS: string[] = INBOUND_FIELD_SPECS.filter((spec) => spec.required).map(
  (spec) => spec.field,
);

/** 字段 → 中文列名（报错与核对表说明文字用）。 */
export const FIELD_LABELS_ZH: Record<string, string> = Object.fromEntries(
  FIELD_SPECS.map((spec) => [spec.field, spec.label]),
);

/** 金额字段清单（内部一律「分」）。 */
export const AMOUNT_FIELDS: string[] = FIELD_SPECS.filter((spec) => spec.amount).map(
  (spec) => spec.field,
);

/**
 * 核对表里由判定结果算出来的列（不是记录字段）。
 *
 * 三列：结论（四态）、确认状态（双人确认到哪一步了）、依据原文摘录。
 * 「确认状态」必须单列一列——差异项有没有人签字，和这条判成什么，
 * 是两件不同的事；混在一格里，医保办分不清「这条还没人确认」和
 * 「这条已经确认过了」。
 */
export const LEDGER_DERIVED_COLUMNS = ['verdict', 'confirmation_status', 'basis_excerpt'] as const;

/** 派生列的中文列名（核对表表头用；顺序与列顺序一一对应）。 */
export const LEDGER_DERIVED_LABELS_ZH: Record<string, string> = {
  verdict: '结论',
  confirmation_status: '确认状态',
  basis_excerpt: '依据原文摘录',
};

/** 《互认减免核对表》的字段顺序（导出与实时页共用；派生自字段字典）。 */
export const LEDGER_COLUMNS: readonly string[] = [
  ...FIELD_SPECS.filter((spec) => spec.ledger).map((spec) => spec.field),
  ...LEDGER_DERIVED_COLUMNS,
];

export type LedgerColumn = string;

/** 出站报文的批次级字段（键名顺序即报文顺序）。 */
export const OUTBOUND_BATCH_FIELDS: readonly string[] = FIELD_SPECS.filter(
  (spec) => spec.outbound_scope === 'batch' && spec.outbound_key !== null,
).map((spec) => spec.outbound_key as string);

/** 出站报文的条目级字段（items[] 里的键，顺序即报文顺序）。 */
export const OUTBOUND_ITEM_FIELDS: readonly string[] = FIELD_SPECS.filter(
  (spec) => spec.outbound_scope === 'item' && spec.outbound_key !== null,
).map((spec) => spec.outbound_key as string);

/** 取某字段的规格。 */
export function fieldSpec(field: string): FieldSpec | undefined {
  return FIELD_SPECS.find((spec) => spec.field === field);
}

/** 该字段是不是金额字段（内部以「分」表示）。 */
export function isAmountField(field: string): boolean {
  return fieldSpec(field)?.amount === true;
}

function normalizeHeader(text: string): string {
  return text.replace(/[\s　]/g, '').toLowerCase();
}

/** 建立「归一化列名 → 内部字段」的查表。 */
export function buildAliasIndex(): Map<string, string> {
  const index = new Map<string, string>();
  for (const [field, aliases] of Object.entries(INBOUND_ALIASES)) {
    for (const alias of aliases) index.set(normalizeHeader(alias), field);
  }
  return index;
}

/** 把一个表头单元格文本解析成内部字段名；不认识则返回 undefined。 */
export function matchHeaderCell(text: string, aliasIndex: Map<string, string>): string | undefined {
  return aliasIndex.get(normalizeHeader(text));
}
