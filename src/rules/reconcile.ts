/**
 * 判定内核⑤：减免后个人负担勾稽恒等式（R5）。
 *
 * 依据：国家医疗保障局办公室《关于修订〈医疗保障基金结算清单〉〈医疗保障基金结算清单
 * 填写规范〉的通知》（**医保办发〔2021〕34号**）。该次修订把基金支付类型细分为
 * 「医保统筹基金支付」「补充医疗保险支付」「医疗救助支付」三项，并**同时明确了收费
 * 信息的勾稽关系**。
 *
 * 勾稽关系原文（见 江苏省医疗保障局办公室《关于贯彻落实国家医疗保障局办公室修订
 * 〈医疗保障基金结算清单〉〈医疗保障基金结算清单填写规范〉的通知》**苏医保办发〔2021〕38号**
 * 第二部分第（四）条，登记「苏医保办转载」，`domain/corpus/settlement/settlement_list_js`）：
 *
 * > 四是将基金支付类型细分为"医保统筹基金支付"、"补充医疗保险支付"和"医疗救助支付"，
 * > 同时也明确了收费信息的勾稽关系，包括：**金额合计=医保统筹基金支付+补充医疗保险支付
 * > +医疗救助支付+个人负担，个人负担=其他支付+个人支付。**
 *
 * 本模块回答一个问题：**这一条减免结算单，账做得平不平**。
 *
 * 两条恒等式**各自独立成立**才算勾稽通过：
 *
 *     式一（总额式）   金额合计 = 医保统筹基金支付 + 补充医疗保险支付 + 医疗救助支付 + 个人负担
 *     式二（负担分解） 个人负担   = 其他支付 + 个人支付
 *
 * 为什么必须验两式、而不是验第一式就收工：式一管的是「平台收的和医保付的对不对得上」，
 * 式二管的是「个人那部分自己说得通说得不通」。**只验第一式会漏掉「四项之和对了、但个人
 * 负担内部不平」这类单据**——金标准里 GOLD-0050 就是这种：金额合计 50.00 = 统筹 0 +
 * 个人负担 50.00，第一式平得不能再平，但个人负担 50.00 ≠ 其他支付 20.00 + 个人支付
 * 20.00。这类单据推到平台上照样会被退回来。
 *
 * 四条纪律：
 *   1. **容差只有一处**（`money.ts` 的 1 分 = 0.01 元）。差 0.01 元在容差内（算平），
 *      差 0.02 元超容差（算不平）。容差用错，会把「差一分钱」翻成「有差异」——
 *      医保办拿着一张几十页的核对表去找平台对账，这种噪声最伤信任。
 *   2. **缺失 ≠ 零**。结算分项整块没取到、或某一项没报，一律判「不可判定」并**指名
 *      缺哪一项**，绝不按 0 参与勾稽。按 0 补齐的后果是实打实的：某一项没报，
 *      恒等式两边看起来刚好相等，勾稽「通过」——报缺被当成合规，一笔不平的单子就这么
 *      过了系统。
 *   3. **映射缺失与金额未报要分得开**。入站列名各家不统一（结算清单叫「医保统筹基金
 *      支付」，有的导出叫「统筹基金支付」，有的直接吐英文），本模块用一张别名表把入站
 *      列映射到恒等式项；**映射不到就是映射缺失**，不是「这一项是 0」。两种情形都判
 *      「不可判定」，但指名的说法不同——医保办据此知道该去改列名映射，还是去催 HIS
 *      把这一列补上。
 *   4. **不平要说清是哪一式不平、差多少**。只回一个「不平」两个字，医保办还得自己
 *      拿计算器复算一遍才知道错在哪；差多少要按元报到分位（差 0.02 元要显示成 0.02，
 *      不能显示成 0）。
 *
 * 与源产品的关系（据实记录，不夸大）：源仓库里没有「互认减免结算」这件事
 * （见 spec.md → 开源对照，本条记为**新建**）。借过来的是源产品
 * `buzz/crates/buzz-core/src/agent_turn_metric.rs` 的**「缺失 ≠ 零」范式**——源码注释
 * 写得很直白：「None means the harness did not report them, NOT that the count was zero」。
 * 在这里它就是判错减免的防线：金额分项缺失若按 0 参与勾稽，缺报的分项会伪装成
 * 「勾稽通过」。
 *
 * ⚠️ **R6（14 类费用合计校验）也落在这个文件**（判定内核⑥，Task 21）。两者共用
 * `money.ts` 的容差与「缺失 ≠ 零」语义，但判定对象不同（R6 比的是 14 类求和 vs
 * 分类金额合计），结论分别落到各自的依据条款号上。R6 的实现在本文件末尾
 * 「判定内核⑥」一节。
 */
import {
  compareAmounts,
  formatYuan,
  formatYuanDiff,
  isMissingAmount,
  MONEY_TOLERANCE_CENTS,
  roundCents,
  sumCentsStrict,
} from './money.ts';
import {
  CHARGE_CLASSES,
  CHARGE_CLASS_LABELS,
  formatChargeClassAmounts,
  resolveChargeClassKey,
  type ChargeClass,
} from './charge-classes.ts';
import {
  REQUIRED_BASIS,
  REQUIRED_BASIS_EXCERPT,
  REQUIRED_BASIS_FIELD,
  REQUIRED_ERROR_CODES,
  checkSettlementRequired,
  type MissingField,
} from './required.ts';

/* ------------------------------------------------------------------ *
 * 依据条款号
 * ------------------------------------------------------------------ */

/** 依据一：医保办发〔2021〕34号（勾稽关系的出处）。 */
export const RECONCILE_BASIS = '医保办发〔2021〕34号';
/** 依据二：医保结算清单字段规范 §1（收费信息与 14 类费用、金额合计的字段口径）。 */
export const RECONCILE_BASIS_FIELD = '医保结算清单字段规范 §1';
/** 本模块用到的全部依据（不平类结论逐条列出）。 */
export const RECONCILE_BASIS_CLAUSES: readonly string[] = [RECONCILE_BASIS, RECONCILE_BASIS_FIELD];

/** 勾稽关系原文摘录（照录，不作概括）。 */
export const RECONCILE_BASIS_EXCERPT =
  '金额合计=医保统筹基金支付+补充医疗保险支付+医疗救助支付+个人负担，个人负担=其他支付+个人支付';

/** 原文出处说明（照录来源文件与条款位置，便于第三方回指）。 */
export const RECONCILE_BASIS_SOURCE_NOTE =
  '苏医保办发〔2021〕38号《关于贯彻落实国家医疗保障局办公室修订〈医疗保障基金结算清单〉〈医疗保障基金结算清单填写规范〉的通知》第二部分第（四）条（贯彻 医保办发〔2021〕34号）；' +
  '语料登记：domain/corpus/settlement/settlement_list_js（苏医保办转载）';

/* ------------------------------------------------------------------ *
 * 固定错误码词表（与中文诊断分离）
 * ------------------------------------------------------------------ */

/**
 * 本模块的固定错误码词表。
 *
 * 码是**稳定的分类**，供下游统计与工单归类；中文诊断（`reasons`）是给人看的，可以是
 * 中文长句。两段分开，与源产品 `WorkflowError::code()` 的做法一致
 * （源码注释：「Stable run-level classification. Diagnostics remain in Display output.」）。
 */
export const RECONCILE_ERROR_CODES = {
  /** 结算分项整块没取到（入站没有支付分项区 / 结算侧未取到）。 */
  breakdownMissing: 'reconcile_breakdown_missing',
  /** 某个分项没报（值为空）或入站列名映射不到恒等式项。 */
  itemMissing: 'reconcile_item_missing',
  /** 式一不平：金额合计 ≠ 三项基金支付 + 个人负担。 */
  totalMismatch: 'reconcile_total_mismatch',
  /** 式二不平：个人负担 ≠ 其他支付 + 个人支付。 */
  personalBurdenMismatch: 'reconcile_personal_burden_mismatch',
} as const;

export type ReconcileErrorCode = (typeof RECONCILE_ERROR_CODES)[keyof typeof RECONCILE_ERROR_CODES];

/** 全部错误码（穷举用；新增须同步改这里，避免下游漏统计）。 */
export const RECONCILE_ERROR_CODE_VALUES: readonly ReconcileErrorCode[] =
  Object.values(RECONCILE_ERROR_CODES);

/* ------------------------------------------------------------------ *
 * 结算分项 → 恒等式项的映射（单一真源）
 * ------------------------------------------------------------------ *
 *
 * 这张表已抽到 `payment-items.ts`（叶子模块）：判定内核⑤（R5 勾稽）与判定内核⑦
 * （R7 必填非空）要用的是同一张表——勾稽说「缺个人负担」、必填说「没缺」，医保办
 * 看到这种自相矛盾会当场不信任这张核对表。`reconcile.ts` 继续转出同名导出，
 * 既有调用方（tests / scripts）不必改。
 */
export {
  RECONCILE_ITEMS,
  buildReconcileAliasIndex,
  findReconcileItem,
  normalizeReconcileKey,
} from './payment-items.ts';

import {
  RECONCILE_ITEMS,
  buildReconcileAliasIndex,
  normalizeReconcileKey,
  type ReconcileItemKey,
} from './payment-items.ts';

function emptyValues(): Record<ReconcileItemKey, number | null> {
  const out = {} as Record<ReconcileItemKey, number | null>;
  for (const item of RECONCILE_ITEMS) out[item.key] = null;
  return out;
}

/**
 * 把入站的结算分项映射成七项恒等式取值。
 *
 * 三条判定纪律落在这一步：
 *   · **整块没有** → 不可判定（`breakdownMissing`），不按 0 算；
 *   · **某项没有 / 值为空** → 该项记 missing（`itemMissing`），**不按 0 补齐**；
 *   · **某项的列名映射不到** → 同样记 missing，但在原因里点名「映射缺失」，
 *     并把入站里那些认不出的列列出来——让对接的人知道该补的是别名表。
 */
export function resolvePaymentBreakdown(raw: RawPaymentBreakdown): BreakdownResolution {
  const values = emptyValues();
  const missing: { key: ReconcileItemKey; label: string }[] = [];
  const unrecognized: string[] = [];

  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      values,
      missing: RECONCILE_ITEMS.map((item) => ({ key: item.key, label: item.label })),
      unrecognized,
      reason: '结算分项未取到：医保办拿不到这张单子的支付分项区，勾稽无从复算（缺失不等于 0）',
    };
  }

  const index = buildReconcileAliasIndex();
  const seen = new Set<string>();
  const matched = new Set<ReconcileItemKey>();

  for (const [rawKey, rawValue] of Object.entries(raw)) {
    const key = index.get(normalizeReconcileKey(rawKey));
    if (!key) {
      if (String(rawKey).trim() !== '') unrecognized.push(String(rawKey));
      continue;
    }
    if (matched.has(key)) continue; // 同一项出现多列，取第一列（入站顺序即优先级）。
    matched.add(key);
    seen.add(key);

    if (rawValue === null || rawValue === undefined) continue; // 未报 → 保持 null
    if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
      // 非数值：不算 0，也不猜，报 missing。
      continue;
    }
    values[key] = roundCents(rawValue);
  }

  for (const item of RECONCILE_ITEMS) {
    if (values[item.key] === null) missing.push({ key: item.key, label: item.label });
  }

  if (missing.length === 0) {
    return { ok: true, values, missing, unrecognized, reason: null };
  }

  const labels = missing.map((m) => m.label).join('、');
  const mappingSuspect = missing.some((m) => !seen.has(m.key));
  const reason = mappingSuspect
    ? `结算分项映射缺失：${labels} 在入站数据里取不到对应取值（入站认不出的列：${
        unrecognized.length > 0 ? unrecognized.join('、') : '（无）'
      }）——映射缺失不等于这一项是 0，须补列名映射后重取`
    : `结算分项未报：${labels}（缺失不等于 0，不参与勾稽复算）`;

  return { ok: false, values, missing, unrecognized, reason };
}

/* ------------------------------------------------------------------ *
 * 结论形状
 * ------------------------------------------------------------------ */

/** 本模块的状态词表（固定，无自由文本）。 */
export type ReconcileStatus = 'balanced' | 'unbalanced' | 'undetermined';

export const RECONCILE_STATUSES: readonly ReconcileStatus[] = ['balanced', 'unbalanced', 'undetermined'];

/** 一条恒等式的复算结果。 */
export interface ReconcileIdentityResult {
  /** 式号（中文，医保办对账时点名用）。 */
  label: '式一' | '式二';
  /** 该式的名称。 */
  name: string;
  /** 左项合计（分）。 */
  left_cents: number;
  /** 右项合计（分）。 */
  right_cents: number;
  /** 左 − 右（分，带符号）。 */
  diff_cents: number;
  /** 是否在容差内。 */
  balanced: boolean;
  /** 恒等式全文（供核对表与导出直接展示）。 */
  expression: string;
}

export interface ReconcileAssessment {
  status: ReconcileStatus;
  /** 四态结论：本模块只给得出这三种，「命中第十九条」由第十九条模块出。 */
  verdict: 'consistent' | 'difference' | 'undetermined';
  /** 命中的规则号（R5）。 */
  rule: 'R5' | null;
  /** 中文诊断，逐条列出。 */
  reasons: string[];
  /** 依据条款号（逐条保留）。 */
  basis_clauses: string[];
  /** 依据原文摘录。 */
  basis_excerpt: string;
  /** 固定错误码（无则 null）。 */
  error_code: ReconcileErrorCode | null;
  /** 全部固定错误码（两式都不平时有两个）。 */
  error_codes: ReconcileErrorCode[];
  /** 式一复算结果（不可判定时为 null）。 */
  total_identity: ReconcileIdentityResult | null;
  /** 式二复算结果（不可判定时为 null）。 */
  personal_identity: ReconcileIdentityResult | null;
  /** 不平的式号（空数组 = 都平）。 */
  failed_identities: ('式一' | '式二')[];
  /** 没取到的分项（内部键 + 中文列名）。 */
  missing_items: { key: ReconcileItemKey; label: string }[];
  /** 入站里认不出的列。 */
  unrecognized_columns: string[];
  /** 规范化后的七项取值（分）。 */
  values: Record<ReconcileItemKey, number | null>;
  /** 本次比较用的容差（分）。 */
  tolerance_cents: number;
  /** R7 必填闸门的发现（缺失 / 非法的结算清单字段），供追溯用。 */
  required_missing: MissingField[];
}

export interface ReconcileInput {
  /** 入站的结算分项（键名待映射，值单位：分）。 */
  payment_breakdown?: RawPaymentBreakdown;
  /**
   * 分类金额合计（分）。传了就在勾稽前过一遍 R7 必填闸门（缺它 → 整张单子不可判定）。
   * 不传表示「本次不纳入该字段的必填校验」（院内侧未取到时由应收口径模块降级处理）。
   */
  charge_total?: number | null;
  /**
   * 14 类费用金额（类目名 → 分）。传了同样过 R7 必填闸门。
   * 不传表示「院内侧收费信息未取到」，不由本模块重复报缺失。
   */
  charge_classes?: RawChargeClasses;
}

/* ------------------------------------------------------------------ *
 * 判定
 * ------------------------------------------------------------------ */

/**
 * 减免后个人负担勾稽（R5）。
 *
 * 判定顺序：
 *   1. **R7 必填闸门**（判定内核⑦）——结算清单必填项缺失时，勾稽整体判不可判定，
 *      **不得**输出「勾稽通过」。这一步是本条与 R7 的接口：勾稽算的是「账平不平」，
 *      必填校验管的是「数齐不齐」，两件事都由结算清单字段规范兜底，口径必须一致。
 *   2. 看分项取全了没有（取不全 → 不可判定并指名）。
 *   3. 复算两式，两式**各自独立**成立才算通过；任一式不平即判「有差异」，
 *      并逐式给出差额。
 */
export function assessReconcile(input: ReconcileInput): ReconcileAssessment {
  const resolution = resolvePaymentBreakdown(input.payment_breakdown);
  const values = resolution.values;

  // 0) R7 必填闸门：结算清单必填项缺失 → 整张单子不可判定，不得输出「勾稽通过」。
  //    支付分项块由本模块自己的取值解析负责（错误码更精确：reconcile_item_missing），
  //    闸门只拦**本模块不消费、但结算清单必填**的那些块（金额合计、14 类费用）：
  //    没有金额合计却报「勾稽通过」，等于替医保办认了一份报缺的单子。
  const requiredCheck = checkSettlementRequired({
    charge_total: input.charge_total,
    charge_classes: input.charge_classes,
    payment_breakdown: input.payment_breakdown ?? null,
  });
  const gateMissing = requiredCheck.missing.filter((m) => m.block !== 'payment_breakdown');

  const base = {
    total_identity: null as ReconcileIdentityResult | null,
    personal_identity: null as ReconcileIdentityResult | null,
    failed_identities: [] as ('式一' | '式二')[],
    missing_items: resolution.missing,
    unrecognized_columns: resolution.unrecognized,
    values,
    tolerance_cents: MONEY_TOLERANCE_CENTS,
    /** R7 必填闸门的发现（缺失 / 非法的字段），供追溯用。 */
    required_missing: requiredCheck.missing,
  };

  if (gateMissing.length > 0) {
    const missingNames = gateMissing.map((m) => m.label).join('、');
    const errorCode =
      requiredCheck.blocks_missing.length > 0
        ? REQUIRED_ERROR_CODES.blockMissing
        : REQUIRED_ERROR_CODES.fieldMissing;
    return {
      status: 'undetermined',
      verdict: 'undetermined',
      rule: null,
      reasons: [
        `结算清单必填项缺失：${missingNames}——缺失不等于 0，勾稽无从复算，不得按 0 补齐后判「平」`,
      ],
      basis_clauses: [
        REQUIRED_BASIS,
        ...(requiredCheck.blocks_missing.length > 0 ? [REQUIRED_BASIS_FIELD] : []),
      ],
      basis_excerpt: REQUIRED_BASIS_EXCERPT,
      error_code: errorCode,
      error_codes: [errorCode],
      ...base,
      missing_items: [
        ...resolution.missing,
        ...requiredCheck.missing
          .filter((m) => !resolution.missing.some((r) => r.label === m.label))
          .map((m) => ({ key: m.key as ReconcileItemKey, label: m.label })),
      ],
    };
  }

  // 1) 分项没取全 → 不可判定并指名（缺失 ≠ 零，绝不按 0 补齐后判「平」）。
  if (!resolution.ok) {
    const errorCode = resolution.missing.length === RECONCILE_ITEMS.length
      ? RECONCILE_ERROR_CODES.breakdownMissing
      : RECONCILE_ERROR_CODES.itemMissing;
    return {
      status: 'undetermined',
      verdict: 'undetermined',
      rule: null,
      reasons: [resolution.reason as string],
      basis_clauses: [RECONCILE_BASIS],
      basis_excerpt: RECONCILE_BASIS_EXCERPT,
      error_code: errorCode,
      error_codes: [errorCode],
      ...base,
    };
  }

  const fund = values.fund_payment as number;
  const supplementary = values.supplementary_insurance as number;
  const medicalAid = values.medical_aid as number;
  const personalBurden = values.personal_burden as number;
  const otherPayment = values.other_payment as number;
  const personalPayment = values.personal_payment as number;
  const totalAmount = values.total_amount as number;

  // 2) 式一（总额式）：金额合计 = 医保统筹基金支付 + 补充医疗保险支付 + 医疗救助支付 + 个人负担。
  const totalRight = roundCents(fund + supplementary + medicalAid + personalBurden);
  const totalCmp = compareAmounts(totalAmount, totalRight);
  const totalIdentity: ReconcileIdentityResult = {
    label: '式一',
    name: '总额式：金额合计 = 医保统筹基金支付 + 补充医疗保险支付 + 医疗救助支付 + 个人负担',
    left_cents: totalAmount,
    right_cents: totalRight,
    diff_cents: roundCents(totalAmount - totalRight),
    balanced: totalCmp.within_tolerance,
    expression: `金额合计 ${formatYuan(totalAmount)} ${totalCmp.within_tolerance ? '=' : '≠'} 医保统筹基金支付 ${formatYuan(fund)} + 补充医疗保险支付 ${formatYuan(supplementary)} + 医疗救助支付 ${formatYuan(medicalAid)} + 个人负担 ${formatYuan(personalBurden)}`,
  };

  // 3) 式二（负担分解）：个人负担 = 其他支付 + 个人支付。
  const personalRight = roundCents(otherPayment + personalPayment);
  const personalCmp = compareAmounts(personalBurden, personalRight);
  const personalIdentity: ReconcileIdentityResult = {
    label: '式二',
    name: '负担分解式：个人负担 = 其他支付 + 个人支付',
    left_cents: personalBurden,
    right_cents: personalRight,
    diff_cents: roundCents(personalBurden - personalRight),
    balanced: personalCmp.within_tolerance,
    expression: `个人负担 ${formatYuan(personalBurden)} ${personalCmp.within_tolerance ? '=' : '≠'} 其他支付 ${formatYuan(otherPayment)} + 个人支付 ${formatYuan(personalPayment)}`,
  };

  const failed: ('式一' | '式二')[] = [];
  const reasons: string[] = [];
  const errorCodes: ReconcileErrorCode[] = [];

  if (!totalIdentity.balanced) {
    failed.push('式一');
    errorCodes.push(RECONCILE_ERROR_CODES.totalMismatch);
    reasons.push(
      `第一式不平：${totalIdentity.expression}，差 ${formatYuanDiff(Math.abs(totalIdentity.diff_cents))} 元（超 ${formatYuan(MONEY_TOLERANCE_CENTS)} 元容差）`,
    );
  }
  if (!personalIdentity.balanced) {
    failed.push('式二');
    errorCodes.push(RECONCILE_ERROR_CODES.personalBurdenMismatch);
    reasons.push(
      `第二式不平：${personalIdentity.expression}，差 ${formatYuanDiff(Math.abs(personalIdentity.diff_cents))} 元（超 ${formatYuan(MONEY_TOLERANCE_CENTS)} 元容差）`,
    );
  }

  // 4) 任一式不平 → 有差异（两式都不平时逐式列出差额，不让医保办再拿计算器复算）。
  if (failed.length > 0) {
    return {
      status: 'unbalanced',
      verdict: 'difference',
      rule: 'R5',
      reasons,
      basis_clauses: [...RECONCILE_BASIS_CLAUSES],
      basis_excerpt: RECONCILE_BASIS_EXCERPT,
      error_code: errorCodes[0],
      error_codes: errorCodes,
      ...base,
      total_identity: totalIdentity,
      personal_identity: personalIdentity,
      failed_identities: failed,
    };
  }

  // 5) 两式各自都平 → 勾稽通过。
  return {
    status: 'balanced',
    verdict: 'consistent',
    rule: null,
    reasons: [
      `减免后个人负担自洽：${totalIdentity.expression}`,
      `个人负担分解亦平：${personalIdentity.expression}`,
    ],
    basis_clauses: [...RECONCILE_BASIS_CLAUSES],
    basis_excerpt: RECONCILE_BASIS_EXCERPT,
    error_code: null,
    error_codes: [],
    ...base,
    total_identity: totalIdentity,
    personal_identity: personalIdentity,
  };
}

/** 供调试用：勾稽判定结果的单行摘要。 */
export function summarizeReconcile(assessment: ReconcileAssessment): string {
  const code = assessment.error_code ? `[${assessment.error_code}]` : '';
  return `${code}[${assessment.status}] ${assessment.reasons.join('；')}`;
}

/** 供核对表与导出用：把七项取值拼成一行中文说明。 */
export function describeBreakdown(values: Record<ReconcileItemKey, number | null>): string {
  return RECONCILE_ITEMS.map((item) => {
    const value = values[item.key];
    return `${item.label} ${isMissingAmount(value) ? '未取到' : formatYuan(value as number)}`;
  }).join('，');
}

/* ================================================================== *
 * 判定内核⑥：14 类费用合计校验（R6）
 * ================================================================== *
 *
 * 依 `domain/dictionaries/医保结算清单字段规范.md`：
 *   · §1（医疗收费信息 98 项）—— 收费信息含 **14 类费用**（床位 / 诊察 / 检查 /
 *     化验 / 治疗 / 手术 / 护理 / 卫生材料 / 西药 / 中药饮片 / 中成药 / 一般诊疗 /
 *     挂号 / 其他）与「金额合计」；
 *   · §3 填报硬规则 3 —— 「有则必填，无则空项；所有项目均为必填数据指标」。
 *
 * R6 判的就是一句话：
 *
 *     14 类费用求和 = 分类金额合计        （容差 0.01 元）
 *
 * 为什么要单独校验这一句：结算清单的「金额合计」是平台直接拿来算钱的那一栏，
 * 而 14 类费用是它的分项。两边对不上，意味着**这张单子自己跟自己不一致**——
 * 可能是某一类漏报、可能有一类算错，也可能「金额合计」被手改过。医保办把这张
 * 单子推到平台，平台按金额合计收钱、对不上就要退回来重走一遍流程。
 *
 * 三条纪律：
 *   1. **容差只有一处**（`money.ts` 的 1 分 = 0.01 元）。差 0.005 元在容差内
 *      （算平），差 0.02 元超容差（算不平）。
 *   2. **缺失 ≠ 零**——本模块最要紧的一条。某一类**没报**，判「不可判定」并
 *      **指名缺哪一类**，绝不按 0 补齐后判「平」。按 0 补齐的后果是实打实的：
 *      「本院没报这一类」被当成「这一类是 0」，求和恰好等于合计，14 类合计校验
 *      「通过」——**报缺被当成合规**，一笔口径对不上的单子就这么过了系统。
 *      金标准 GOLD-0058 就是这一条：14 类里「检查」是空的，求和恰好等于合计，
 *      正确结论是「不可判定」。
 *   3. **14 类之外的类目名要指名**，不能悄悄丢掉。认不出的类目其金额没被纳入
 *      求和，这时报「不平」是冤枉本院，报「平」是漏放——只能判「不可判定」，
 *      并把那个类目名点出来，让对接的人去改列名映射。
 *
 * 与源产品的关系（据实记录）：源仓库里没有「14 类费用合计」这件事
 * （见 spec.md → 开源对照，本条记为**新建**）。借过来的是源产品
 * `buzz/crates/buzz-core/src/agent_turn_metric.rs` 的**「缺失 ≠ 零」范式**——
 * 源码注释写得很直白：「None means the harness did not report them, NOT that the
 * count was zero」。在 R6 这里它守的就是上面第 2 条纪律。
 */

/** 依据一：14 类费用与「金额合计」的字段口径（医疗收费信息 98 项）。 */
export const AMOUNTS_BASIS_FIELD = '医保结算清单字段规范 §1';
/** 依据二：填报硬规则 3「有则必填，无则空项；所有项目均为必填数据指标」。 */
export const AMOUNTS_BASIS_REQUIRED = '医保结算清单字段规范 §3';
/** 本模块用到的全部依据（缺类目时两条都要举：口径 + 必填）。 */
export const AMOUNTS_BASIS_CLAUSES: readonly string[] = [
  AMOUNTS_BASIS_REQUIRED,
  AMOUNTS_BASIS_FIELD,
];

/** 依据原文摘录（照录，不作概括）。 */
export const AMOUNTS_BASIS_EXCERPT =
  '医疗收费信息含 14 类费用（床位/诊察/检查/化验/治疗/手术/护理/卫生材料/西药/中药饮片/中成药/一般诊疗/挂号/其他）与金额合计；有则必填，无则空项；所有项目均为必填数据指标。';

/**
 * R6 的固定错误码词表。
 *
 * 与 R5 同一条规矩：码是稳定分类（供下游统计与工单归类），中文诊断（`reasons`）
 * 留在 Display 文本里。
 */
export const AMOUNTS_ERROR_CODES = {
  /** 14 类金额整块没取到（入站没有收费信息区 / 院内侧未取到）。 */
  amountsMissing: 'charge_amounts_missing',
  /** 某一类未报（值为空 / 非数值）。 */
  classMissing: 'charge_class_missing',
  /** 「分类金额合计」没取到，无从比对。 */
  totalMissing: 'charge_total_missing',
  /** 14 类求和 ≠ 分类金额合计（超容差）。 */
  sumMismatch: 'charge_class_sum_mismatch',
  /** 入站出现 14 类之外的类目名，金额未纳入求和。 */
  classUnrecognized: 'charge_class_unrecognized',
} as const;

export type AmountsErrorCode = (typeof AMOUNTS_ERROR_CODES)[keyof typeof AMOUNTS_ERROR_CODES];

/** 全部错误码（穷举用；新增须同步改这里）。 */
export const AMOUNTS_ERROR_CODE_VALUES: readonly AmountsErrorCode[] = Object.values(AMOUNTS_ERROR_CODES);

/* ------------------------------------------------------------------ *
 * 输入与结论形状
 * ------------------------------------------------------------------ */

/** 入站的 14 类费用金额（键可为规范类目名或结算清单列名；值单位：分）。 */
export type RawChargeClasses = Record<string, number | null | undefined> | null | undefined;

export interface ChargeAmountsInput {
  /** 14 类费用金额（分）；某类未报 = 该类**不在表里**或值为空。 */
  charge_classes?: RawChargeClasses;
  /** 分类金额合计（分）。 */
  charge_total?: number | null;
}

/** 本模块的状态词表（固定，无自由文本）。 */
export type ChargeAmountsStatus = 'balanced' | 'unbalanced' | 'undetermined';

export const CHARGE_AMOUNTS_STATUSES: readonly ChargeAmountsStatus[] = [
  'balanced',
  'unbalanced',
  'undetermined',
];

export interface ChargeAmountsAssessment {
  status: ChargeAmountsStatus;
  /** 四态结论：本模块只给得出这三种，「命中第十九条」由第十九条模块出。 */
  verdict: 'consistent' | 'difference' | 'undetermined';
  /** 命中的规则号（R6）。 */
  rule: 'R6' | null;
  /** 中文诊断，逐条列出。 */
  reasons: string[];
  /** 依据条款号（逐条保留）。 */
  basis_clauses: string[];
  /** 依据原文摘录。 */
  basis_excerpt: string;
  /** 固定错误码（无则 null）。 */
  error_code: AmountsErrorCode | null;
  /** 全部固定错误码（一处有问题可能同时命中两类）。 */
  error_codes: AmountsErrorCode[];
  /** 14 类逐类金额（分）；未报为 null。 */
  classes: Record<ChargeClass, number | null>;
  /** 14 类求和（分）；算不出来为 null。 */
  sum_cents: number | null;
  /** 分类金额合计（分）；未取到为 null。 */
  total_cents: number | null;
  /** 求和 − 合计（分，带符号）。 */
  diff_cents: number | null;
  /** 未报的类目（指名用：内部键 + 结算清单列名）。 */
  missing_classes: { key: ChargeClass; label: string }[];
  /** 入站里 14 类之外的类目名。 */
  unrecognized_classes: string[];
  /** 逐类明细（固定顺序，供核对表与导出直接展示）。 */
  class_breakdown: string[];
  /** 本次比较用的容差（分）。 */
  tolerance_cents: number;
}

/* ------------------------------------------------------------------ *
 * 取值解析
 * ------------------------------------------------------------------ */

/**
 * 把入站的类目列解析成 14 类规范取值。
 *
 * 三条判定纪律落在这里：
 *   · 认不出的类目名 → 记入 `unrecognized`（**不按 0 补齐，也不丢弃**）；
 *   · 某类未报（不在表里 / 值为空 / 非数值）→ 记入 `missing`（**不按 0 补齐**）；
 *   · 同一类出现多列 → 取第一列（入站顺序即优先级），与 R5 的取值口径一致。
 */
export function resolveChargeClasses(raw: RawChargeClasses): {
  values: Record<ChargeClass, number | null>;
  missing: { key: ChargeClass; label: string }[];
  unrecognized: string[];
} {
  const values = {} as Record<ChargeClass, number | null>;
  for (const cls of CHARGE_CLASSES) values[cls] = null;
  const missing: { key: ChargeClass; label: string }[] = [];
  const unrecognized: string[] = [];

  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const taken = new Set<ChargeClass>();
    for (const [rawKey, rawValue] of Object.entries(raw)) {
      const key = (rawKey ?? '').trim();
      if (key === '') continue;
      const cls = resolveChargeClassKey(key);
      if (!cls) {
        unrecognized.push(key);
        continue;
      }
      if (taken.has(cls)) continue; // 同一类出现多列，取第一列。
      taken.add(cls);
      if (rawValue === null || rawValue === undefined) continue; // 未报 → 保持 null
      if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) continue; // 非数值 → 按未报处理
      values[cls] = roundCents(rawValue);
    }
  }

  for (const cls of CHARGE_CLASSES) {
    if (values[cls] === null) missing.push({ key: cls, label: CHARGE_CLASS_LABELS[cls] });
  }

  return { values, missing, unrecognized };
}

/* ------------------------------------------------------------------ *
 * 判定
 * ------------------------------------------------------------------ */

/**
 * 14 类费用合计校验（R6）。
 *
 * 判定顺序：先看算不算得出来（整块未取到 / 某一类未报 / 合计未取到 / 出现 14 类
 * 之外的类目 → 不可判定并逐项指名），再看求和与合计对不对得上（超容差 → 有差异，
 * 并给出差额与逐类明细）。
 */
export function assessChargeAmounts(input: ChargeAmountsInput): ChargeAmountsAssessment {
  const raw = input.charge_classes;
  const blockMissing =
    raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw);

  const { values, missing, unrecognized } = resolveChargeClasses(raw);

  const totalRaw = input.charge_total;
  const totalMissing = isMissingAmount(totalRaw);
  const totalCents = totalMissing ? null : roundCents(totalRaw as number);

  const classBreakdown = formatChargeClassAmounts(values, formatYuan);

  const base = {
    classes: values,
    sum_cents: null as number | null,
    total_cents: totalCents,
    diff_cents: null as number | null,
    missing_classes: missing,
    unrecognized_classes: unrecognized,
    class_breakdown: classBreakdown,
    tolerance_cents: MONEY_TOLERANCE_CENTS,
  };

  // 1) 整块没取到 → 不可判定（缺失 ≠ 零，绝不按全 0 参与求和）。
  if (blockMissing) {
    const code = AMOUNTS_ERROR_CODES.amountsMissing;
    return {
      status: 'undetermined',
      verdict: 'undetermined',
      rule: null,
      reasons: [
        '14 类费用金额未取到：院内收费信息区整块没拿到，合计无从校验（缺失不等于 0，不参与求和）',
      ],
      basis_clauses: [...AMOUNTS_BASIS_CLAUSES],
      basis_excerpt: AMOUNTS_BASIS_EXCERPT,
      error_code: code,
      error_codes: [code],
      ...base,
    };
  }

  // 2) 算不出来的情形逐项指名（缺类目 / 缺合计 / 认不出的类目名）。
  const reasons: string[] = [];
  const errorCodes: AmountsErrorCode[] = [];

  if (missing.length > 0) {
    errorCodes.push(AMOUNTS_ERROR_CODES.classMissing);
    const names = missing.map((m) => `${m.key}（${m.label}）`).join('、');
    reasons.push(
      `14 类费用里未报：${names}——缺失不等于 0，不参与合计校验（按 0 补齐会把「没报这一类」当成「这一类是 0」）`,
    );
  }
  if (totalMissing) {
    errorCodes.push(AMOUNTS_ERROR_CODES.totalMissing);
    reasons.push('分类金额合计未取到：无从与 14 类求和比对（缺失不等于 0）');
  }
  if (unrecognized.length > 0) {
    errorCodes.push(AMOUNTS_ERROR_CODES.classUnrecognized);
    reasons.push(
      `入站出现 14 类之外的类目：${unrecognized.join('、')}——该类目金额未纳入 14 类求和，合计无从校验（须补列名映射后重取）`,
    );
  }

  if (reasons.length > 0) {
    return {
      status: 'undetermined',
      verdict: 'undetermined',
      rule: null,
      reasons,
      basis_clauses: [...AMOUNTS_BASIS_CLAUSES],
      basis_excerpt: AMOUNTS_BASIS_EXCERPT,
      error_code: errorCodes[0],
      error_codes: errorCodes,
      ...base,
    };
  }

  // 3) 14 类求和（此时 14 类都取到了，sumCentsStrict 不会返回 null）。
  const sumCents = sumCentsStrict(CHARGE_CLASSES.map((cls) => values[cls]));
  const total = totalCents as number;

  // 4) 求和 vs 分类金额合计（容差 0.01 元）。
  const cmp = compareAmounts(sumCents, total);
  const diffCents = roundCents((sumCents as number) - total);

  if (!cmp.within_tolerance) {
    const code = AMOUNTS_ERROR_CODES.sumMismatch;
    return {
      status: 'unbalanced',
      verdict: 'difference',
      rule: 'R6',
      reasons: [
        `14 类费用求和 ${formatYuan(sumCents as number)} ≠ 分类金额合计 ${formatYuan(total)}，差 ${formatYuanDiff(cmp.diff)} 元（超 ${formatYuan(MONEY_TOLERANCE_CENTS)} 元容差）——这张单子自己跟自己不一致，须逐类复核`,
      ],
      basis_clauses: [...AMOUNTS_BASIS_CLAUSES],
      basis_excerpt: AMOUNTS_BASIS_EXCERPT,
      error_code: code,
      error_codes: [code],
      ...base,
      sum_cents: sumCents,
      diff_cents: diffCents,
    };
  }

  // 5) 对得上 → 通过。
  return {
    status: 'balanced',
    verdict: 'consistent',
    rule: null,
    reasons: [
      `14 类费用求和 ${formatYuan(sumCents as number)} = 分类金额合计 ${formatYuan(total)}（${formatYuan(MONEY_TOLERANCE_CENTS)} 元容差内）`,
    ],
    basis_clauses: [...AMOUNTS_BASIS_CLAUSES],
    basis_excerpt: AMOUNTS_BASIS_EXCERPT,
    error_code: null,
    error_codes: [],
    ...base,
    sum_cents: sumCents,
    diff_cents: diffCents,
  };
}

/** 供调试用：14 类合计校验结果的单行摘要。 */
export function summarizeChargeAmounts(assessment: ChargeAmountsAssessment): string {
  const code = assessment.error_code ? `[${assessment.error_code}]` : '';
  return `${code}[${assessment.status}] ${assessment.reasons.join('；')}`;
}
