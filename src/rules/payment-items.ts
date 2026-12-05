/**
 * 结算支付分项的「内部键 ↔ 结算清单口径名称 ↔ 入站列名别名」对照表（单一真源）。
 *
 * 这个表原本放在 `reconcile.ts`（判定内核⑤ R5）里，但 R7（必填非空）也要用同一张
 * 表：判定内核说「哪一项没报」，必填校验说「哪一项没填」，两边说的必须是同一件事。
 * 若两张表各写一份，医保办会看到「勾稽说缺个人负担、必填说没缺」这种自相矛盾。
 *
 * 因此把它抽成**叶子模块**（不 import 任何东西），`reconcile.ts` 与 `required.ts`
 * 都从这里取，避免互相 import 形成环。
 *
 * 依据：医保办发〔2021〕34号（勾稽关系的出处）；江苏贯彻通知要点 苏医保办发〔2021〕38号
 * 第二部分第（四）条（登记「苏医保办转载」，`domain/corpus/settlement/settlement_list_js`）。
 */

/** 恒等式项的内部键。 */
export type ReconcileItemKey =
  | 'total_amount'
  | 'fund_payment'
  | 'supplementary_insurance'
  | 'medical_aid'
  | 'personal_burden'
  | 'other_payment'
  | 'personal_payment';

/** 参与哪一式：`total` = 式一，`personal` = 式二（可同时参与两式）。 */
export type ReconcileIdentity = 'total' | 'personal';

export interface ReconcileItemSpec {
  /** 内部键。 */
  key: ReconcileItemKey;
  /** 结算清单口径的中文列名（报错与核对表说明用）。 */
  label: string;
  /** 参与的恒等式。 */
  identities: readonly ReconcileIdentity[];
  /** 入站列名别名（中英文都收；匹配时忽略大小写、空白与常见分隔符）。 */
  aliases: readonly string[];
}

/**
 * 结算分项 → 恒等式项的映射表（单一真源）。
 *
 * 别名表为什么必须存在：入站文件的列名不统一——结算清单叫「医保统筹基金支付」，
 * 平台导出可能叫「统筹基金支付」或「基金支付」，厂商接口更可能直接吐英文键。
 * **映射缺失就要判「不可判定」并指名**，不能「猜一个最像的」——把「补充医疗保险支付」
 * 错认成「医疗救助支付」，两式照样能算平，但算的是另一张单子的账。
 *
 * 「个人负担」同时参与两式（式一的右端、式二的左端），这正是两式互相咬合的地方。
 *
 * **每一条的别名表里都含它自己的内部键**（`fund_payment` / `medical_aid` …）：
 * 取数适配层把入站列名归一到内部键之后，规则层再过一次这张表——两张表
 * 认不出同一个键，勾稽就会把「已报的分项」说成「映射缺失」。
 */
export const RECONCILE_ITEMS: readonly ReconcileItemSpec[] = [
  {
    key: 'total_amount',
    label: '金额合计',
    identities: ['total'],
    aliases: ['金额合计', '合计金额', '费用合计', 'total_amount', 'total_amount_cents'],
  },
  {
    key: 'fund_payment',
    label: '医保统筹基金支付',
    identities: ['total'],
    aliases: [
      '医保统筹基金支付',
      '医保统筹支付',
      '统筹基金支付',
      'fund_payment',
      'medical_insurance_fund_payment',
    ],
  },
  {
    key: 'supplementary_insurance',
    label: '补充医疗保险支付',
    identities: ['total'],
    aliases: [
      '补充医疗保险支付',
      '补充医疗保险',
      '补充保险支付',
      'supplementary_insurance',
      'supplementary_insurance_payment',
    ],
  },
  {
    key: 'medical_aid',
    label: '医疗救助支付',
    identities: ['total'],
    aliases: [
      '医疗救助支付',
      '医疗救助',
      'medical_aid',
      'medical_aid_payment',
      'medical_assistance_payment',
    ],
  },
  {
    key: 'personal_burden',
    label: '个人负担',
    identities: ['total', 'personal'],
    aliases: ['个人负担', '个人负担合计', 'personal_burden', 'personal_payable'],
  },
  {
    key: 'other_payment',
    label: '其他支付',
    identities: ['personal'],
    aliases: ['其他支付', 'other_payment', 'other_pay'],
  },
  {
    key: 'personal_payment',
    label: '个人支付',
    identities: ['personal'],
    aliases: ['个人支付', '个人自付', 'personal_payment', 'personal_pay'],
  },
];

/** 按内部键取分项定义。 */
export function findReconcileItem(key: ReconcileItemKey): ReconcileItemSpec | null {
  return RECONCILE_ITEMS.find((item) => item.key === key) ?? null;
}

/**
 * 键名归一化：去掉空白（含全角空格）与常见中文标点，转小写。
 *
 * `_`、`-`、`.` **保留**：英文列名里这些是词的一部分（`total_amount` 与
 * `total-amount` 未必是同一列），归一化时抹掉会把两个不同的项撞成一个。
 */
export function normalizeReconcileKey(text: string): string {
  return text.replace(/[\s　]/g, '').replace(/[【】（）()：:、,，/·]/g, '').toLowerCase();
}

/** 建立「归一化列名 → 内部键」的查表。 */
export function buildReconcileAliasIndex(): Map<string, ReconcileItemKey> {
  const index = new Map<string, ReconcileItemKey>();
  for (const item of RECONCILE_ITEMS) {
    for (const alias of item.aliases) index.set(normalizeReconcileKey(alias), item.key);
  }
  return index;
}
