/**
 * 14 类费用的名称与顺序（单一真源）。
 *
 * 依 `domain/dictionaries/医保结算清单字段规范.md` §1：医疗收费信息含 14 类费用。
 * 这张表被三处共用——判定内核按类目聚合收费行、出站结算报文按同一顺序拼字段、
 * 导出的《互认减免核对表》也按同一顺序出列。**三处各写一份，迟早会对不上**：
 * 报表少一列、报文多一个字段，医保办去平台对账时才发现。
 *
 * 顺序按结算清单口径固定，不随内容变化；新增类目须同步改三处并升版本。
 *
 * 判定内核⑥（R6，14 类费用合计校验）用到的**类目名解析**也归这张表管：入站列名
 * 各家写法不一（「检查费」「检验费」「西药费」……），别名表与类目表放在一处，
 * 出站报文、导出表、判定内核三边认的是同一套名字。
 */

export const CHARGE_CLASSES = [
  '床位',
  '诊察',
  '检查',
  '化验',
  '治疗',
  '手术',
  '护理',
  '卫生材料',
  '西药',
  '中药饮片',
  '中成药',
  '一般诊疗',
  '挂号',
  '其他',
] as const;

export type ChargeClass = (typeof CHARGE_CLASSES)[number];

/** 类目 → 结算清单里的中文列名（与 CHARGE_CLASSES 同名，此处留出补别名的地方）。 */
export const CHARGE_CLASS_LABELS: Record<ChargeClass, string> = {
  床位: '床位费',
  诊察: '诊察费',
  检查: '检查费',
  化验: '化验费',
  治疗: '治疗费',
  手术: '手术费',
  护理: '护理费',
  卫生材料: '卫生材料费',
  西药: '西药费',
  中药饮片: '中药饮片费',
  中成药: '中成药费',
  一般诊疗: '一般诊疗费',
  挂号: '挂号费',
  其他: '其他费',
};

/** 互认相关判定会盯着的三类：诊察（可收诊查费/院内会诊费）、检查、化验（互认后不得再收）。 */
export const CONSULTATION_CLASS: ChargeClass = '诊察';
export const EXAM_CLASS: ChargeClass = '检查';
export const LAB_CLASS: ChargeClass = '化验';

/** 判断一个类目名是否属于 14 类之一。 */
export function isChargeClass(value: string): value is ChargeClass {
  return (CHARGE_CLASSES as readonly string[]).includes(value);
}

/**
 * 入站列名别名（规范类目名与结算清单列名之外的常见写法）。
 *
 * 只收**在结算清单口径里真实出现过**的中文写法，不自造：
 *   · 「诊查费」—— 第二十八条（一）的原话是「门（急）诊诊查费」，与「诊察」同指一类；
 *   · 「检验费」—— 化验类的另一种叫法（检验 = 化验）；
 *   · 「材料费」—— 卫生材料类的简称。
 * 收窄是有意的：把「诊疗费」也算成「诊察」会让它和「一般诊疗」撞车，14 类求和直接
 * 算错，而报错时没人看得出是哪一步错的。
 */
export const CHARGE_CLASS_ALIASES: Record<ChargeClass, readonly string[]> = {
  床位: ['床位费'],
  诊察: ['诊察费', '诊查费'],
  检查: ['检查费'],
  化验: ['化验费', '检验费'],
  治疗: ['治疗费'],
  手术: ['手术费'],
  护理: ['护理费'],
  卫生材料: ['卫生材料费', '材料费'],
  西药: ['西药费'],
  中药饮片: ['中药饮片费'],
  中成药: ['中成药费'],
  一般诊疗: ['一般诊疗费'],
  挂号: ['挂号费'],
  其他: ['其他费'],
};

/** 类目名归一化：去掉空白（含全角空格）并转小写。 */
export function normalizeChargeClassKey(text: string): string {
  return text.replace(/[\s　]/g, '').toLowerCase();
}

/**
 * 建立「归一化列名 → 规范类目」的查表（单一真源）。
 *
 * 表里同时收三套名字：规范类目名（`检查`）、结算清单列名（`检查费`，见
 * `CHARGE_CLASS_LABELS`）与各家导出的别名（见 `CHARGE_CLASS_ALIASES`）。
 */
export function buildChargeClassIndex(): Map<string, ChargeClass> {
  const index = new Map<string, ChargeClass>();
  for (const cls of CHARGE_CLASSES) {
    index.set(normalizeChargeClassKey(cls), cls);
    index.set(normalizeChargeClassKey(CHARGE_CLASS_LABELS[cls]), cls);
    for (const alias of CHARGE_CLASS_ALIASES[cls]) {
      index.set(normalizeChargeClassKey(alias), cls);
    }
  }
  return index;
}

/**
 * 把入站列名解析成规范类目；认不出返回 null。
 *
 * 认不出**不等于**这一类是 0——调用方须把它当作「出现了 14 类之外的类目」单独处理
 * （不可判定并指名），不能悄悄丢掉。
 */
export function resolveChargeClassKey(name: string): ChargeClass | null {
  return buildChargeClassIndex().get(normalizeChargeClassKey(name)) ?? null;
}

/** 空的 14 类金额表（全 0）。 */
export function emptyChargeClasses(): Record<ChargeClass, number> {
  const out = {} as Record<ChargeClass, number>;
  for (const cls of CHARGE_CLASSES) out[cls] = 0;
  return out;
}

/**
 * 按固定顺序拼出一行「类目 → 金额」说明（导出表与核对表共用）。
 *
 * 未报的类目写成「未报」，与金额 0 分开显示——这正是 R6 要守住的那条边界：
 * 把「未报」显示成 0.00，医保办一眼扫过去就看不出哪一类其实没取到。
 */
export function formatChargeClassAmounts(
  values: Partial<Record<ChargeClass, number | null | undefined>>,
  format: (cents: number) => string,
  missingLabel = '未报',
): string[] {
  return CHARGE_CLASSES.map((cls) => {
    const value = values[cls];
    const text = value === null || value === undefined ? missingLabel : format(value);
    return `${CHARGE_CLASS_LABELS[cls]} ${text}`;
  });
}
