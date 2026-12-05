/**
 * 判定内核③：第二十八条应收口径复算（R1 / R2，含子口径 R2b）。
 *
 * 依 国卫医发〔2022〕6号《医疗机构检查检验结果互认管理办法》：
 *   · 第十八条 —— 符合互认条件的检查检验项目，不得以与其他项目打包等形式
 *     **再次收取相关费用**；
 *   · 第二十八条（一）—— 检查检验结果即可满足诊疗需要的，医疗机构按门（急）诊
 *     诊查收取相应的诊查费，**不额外收费**；
 *   · 第二十八条（二）—— 确需相关检查检验科室共同参与方可完成互认的，可在收取
 *     诊查费的基础上，参照本院执行的价格政策**加收院内会诊费用**；
 *   · 第二十八条（三）—— 属第十九条情形、确需重新检查的，收取实际发生的医疗
 *     服务费用（第十九条六情形由判定内核④承担，本模块不掺）。
 *
 * 本模块回答一个问题：**这一条互认减免，本院到底应该收多少、实际收了多少**。
 *
 * 应收口径（三部分相加）：
 *
 *     应收 = 原价 × (1 − 目录减免比例)   ← 目录规定患者仍须承担的部分
 *          + 诊查费                      ← 第二十八条（一）允许收的门（急）诊诊查费
 *          + 已声明的院内会诊费          ← 第二十八条（二）允许加收，且须已声明
 *
 * 三条判定：
 *   R1 **检查类 / 化验类应收必须为 0** —— 互认后不得重复收取检查检验费。
 *      目录内带 HR 标志的项目，院内收费行里仍出现该项目的检查费或化验费，
 *      判「有差异」（依据第十八条 + 第二十八条）。
 *   R2 **实收须等于应收** —— 差值超过 0.01 元容差判「有差异」。
 *   R2b **申报减免额须与实收自洽** —— 申报减免额 = 原价 − 实收；差值超过容差
 *      判「有差异」（本院自己报的全免与实收对不上，凭什么按全免结算）。
 *      R2b 是 R2 的子口径（同属第二十八条），**不另占规则号**——spec.md 的 R3 是
 *      第十九条六情形（判定内核④），这里不能抢号。
 *
 * 三条纪律：
 *   1. **容差只有一处**（`money.ts` 的 1 分）。差一分钱不判有差异，差两分钱判。
 *   2. **缺失 ≠ 零**。金额缺失一律判「不可判定」并指名缺哪一项，不按 0 参与复算。
 *   3. **会诊费必须已声明**。第二十八条（二）允许加收院内会诊费，但须参照本院
 *      执行的价格政策——收费行里写着「会诊费」却没有声明记录，本产品没法核实
 *      它是不是合规，只能判「不可判定」并指名，而不是默默把它算进应收。
 *
 * 与源产品的关系（据实记录）：源仓库里没有「互认减免应收口径」这个东西
 * （见 spec.md → 开源对照，本条记为**新建**）。借过来的是源产品
 * `buzz-workflow/src/lib.rs` 的**步骤取值范式**：每一步的结论都从落定的事实
 * 取值（金额、收费行、目录版本），取不到就报缺口，**不猜、不用别的版本顶替**。
 */
import type { WaiverRecord } from '../adapters/waiver-record.ts';
import {
  CHARGE_CLASSES,
  CONSULTATION_CLASS,
  EXAM_CLASS,
  formatChargeClassAmounts,
  LAB_CLASS,
  isChargeClass,
  type ChargeClass,
} from './charge-classes.ts';
import {
  compareAmounts,
  formatYuan,
  formatYuanDiff,
  isMissingAmount,
  MONEY_TOLERANCE_CENTS,
  roundCents,
  sumCentsKnown,
} from './money.ts';

/* ------------------------------------------------------------------ *
 * 依据条款号
 * ------------------------------------------------------------------ */

/** 依据一：不得以打包等形式再次收取相关费用（第十八条）。 */
export const PAYABLE_BASIS_REPEAT = '国卫医发〔2022〕6号 第十八条';
/** 依据二：互认后的收费口径（第二十八条）。 */
export const PAYABLE_BASIS = '国卫医发〔2022〕6号 第二十八条';
/** 本模块用到的全部依据（差异类结论逐条列出）。 */
export const PAYABLE_BASIS_CLAUSES: readonly string[] = [PAYABLE_BASIS_REPEAT, PAYABLE_BASIS];

/* ------------------------------------------------------------------ *
 * 输入形状
 * ------------------------------------------------------------------ */

/** 院内 HIS 收费明细行。 */
export interface HisChargeLine {
  /** 14 类费用之一（`charge-classes.ts` 的真源）。 */
  charge_class: string;
  /**
   * 金额（分）；`null` = 这一行金额没取到（**≠ 0**）。
   *
   * 取数适配层②（院内 HIS 只读视图）交上来的行就是这个样子：视图里
   * 金额为空时交 `null`，不交 0——把「没取到」写成 0，等于把报缺当成
   * 「这一类没发生」，多收的钱就判不出来了。
   */
  amount: number | null;
  /** 项目名（如「影像诊断费」「院内会诊费」）。 */
  item?: string | null;
  /** 是否为**已声明的**院内会诊费（第二十八条（二））。 */
  consultation?: boolean;
}

export interface PayableInput {
  /** 本条减免记录（内部统一结构）。 */
  record: WaiverRecord;
  /** 目录减免比例（0–1）。缺失即无法复算应收口径。 */
  waiver_ratio: number | null;
  /** 院内 HIS 收费明细行；缺省表示「本条无院内收费行」。 */
  charges?: HisChargeLine[] | null;
  /** 14 类费用金额（缺项表示该类目**未报**，≠ 0）。 */
  charge_classes?: Partial<Record<ChargeClass, number | null>> | null;
  /** 已声明的院内会诊费合计（分）。 */
  declared_consultation_cents?: number | null;
  /**
   * 院内侧是否取到收费行。
   *
   * `false` = 院内侧未取到（降级），本条口径算不出来 → 不可判定；
   * 缺省 `true` 表示「取到了，且本条没有院内收费行」。
   */
  his_side_available?: boolean;
}

/* ------------------------------------------------------------------ *
 * 结论形状
 * ------------------------------------------------------------------ */

export type PayableStatus =
  /** 应收口径相符。 */
  | 'matched'
  /** 应收口径不符。 */
  | 'mismatch'
  /** 口径算不出来（缺字段 / 院内侧未取到 / 会诊费未声明）。 */
  | 'undetermined';

export interface PayableAssessment {
  status: PayableStatus;
  /** 结论：相符 / 不符 / 不可判定。 */
  verdict: 'consistent' | 'difference' | 'undetermined';
  /** 命中的规则号（R1 / R2 / R2b；R2b 是 R2 的子口径）。 */
  rule: 'R1' | 'R2' | 'R2b' | null;
  /** 中文理由，逐条列出（医保办直接看）。 */
  reasons: string[];
  /** 依据条款号（逐条保留）。 */
  basis_clauses: string[];
  /** 复算出的应收口径（分）；算不出来时为 null。 */
  expected_payable_cents: number | null;
  /** 本院实收（分）。 */
  actual_payable_cents: number | null;
  /** 应收与实收的差（分）。 */
  diff_cents: number | null;
  /** 按类目聚合的院内收费行（分）。 */
  aggregated: Record<ChargeClass, number>;
  /** 诊查费（分）。 */
  consultation_fee_cents: number;
  /** 已声明的院内会诊费（分）。 */
  declared_consultation_cents: number;
  /** 未声明的疑似会诊费明细行（指名字段）。 */
  undeclared_consultation_items: string[];
  /** 缺失的金额字段（内部字段名）。 */
  missing_amounts: string[];
}

/* ------------------------------------------------------------------ *
 * 聚合
 * ------------------------------------------------------------------ */

/**
 * 按 14 类聚合院内收费行。
 *
 * 优先用明细行（`charges`）：明细行能区分「本条没有检查费」与「检查类没报」，
 * 这两件事在互认减免里不是一回事。没有明细行时退回 14 类汇总表；
 * 汇总表里缺类目按**未报**处理，交给调用方指名（不按 0 补齐）。
 */
export function aggregateChargeClasses(input: PayableInput): {
  aggregated: Record<ChargeClass, number>;
  missing_classes: ChargeClass[];
} {
  const aggregated = {} as Record<ChargeClass, number>;
  for (const cls of CHARGE_CLASSES) aggregated[cls] = 0;
  const missingClasses: ChargeClass[] = [];

  const lines = input.charges;
  if (Array.isArray(lines) && lines.length > 0) {
    for (const line of lines) {
      const cls = (line.charge_class ?? '').trim();
      if (!isChargeClass(cls)) continue;
      aggregated[cls] = roundCents(aggregated[cls] + (isMissingAmount(line.amount) ? 0 : line.amount));
    }
    return { aggregated, missing_classes: missingClasses };
  }

  const map = input.charge_classes;
  if (map) {
    for (const cls of CHARGE_CLASSES) {
      const value = map[cls];
      if (value === undefined || value === null) {
        // 该类目未报：按缺失处理，不按 0 补齐（缺失 ≠ 零）。
        missingClasses.push(cls);
        continue;
      }
      aggregated[cls] = value;
    }
  }

  return { aggregated, missing_classes: missingClasses };
}

/* ------------------------------------------------------------------ *
 * 判定
 * ------------------------------------------------------------------ */

/**
 * 第二十八条应收口径复算。
 *
 * 判定顺序：先看口径算不算得出来（缺字段 / 院内侧未取到 / 会诊费未声明），
 * 再看互认后有没有重复收取检查检验费（R1），最后看实收与应收对不对得上（R2）、
 * 本院自己报的减免额与实收自不自洽（R3）。
 */
export function assessPayable(input: PayableInput): PayableAssessment {
  const record = input.record;
  const { aggregated, missing_classes: missingClasses } = aggregateChargeClasses(input);

  const base = {
    aggregated,
    consultation_fee_cents: 0,
    declared_consultation_cents: 0,
    undeclared_consultation_items: [] as string[],
    missing_amounts: [] as string[],
  };

  const finish = (
    status: PayableStatus,
    rule: 'R1' | 'R2' | 'R2b' | null,
    reasons: string[],
    basis: string[],
    expected: number | null,
    actual: number | null,
    diff: number | null,
    extra: Partial<PayableAssessment> = {},
  ): PayableAssessment => ({
    status,
    verdict: status === 'matched' ? 'consistent' : status === 'mismatch' ? 'difference' : 'undetermined',
    rule,
    reasons,
    basis_clauses: basis,
    expected_payable_cents: expected,
    actual_payable_cents: actual,
    diff_cents: diff,
    ...base,
    ...extra,
  });

  // 1) 院内侧未取到：口径算不出来（降级，不是「算出来是 0」）。
  if (input.his_side_available === false) {
    return finish(
      'undetermined',
      null,
      ['院内侧收费行未取到：本条应收口径算不出来，待院内恢复后重取'],
      [PAYABLE_BASIS],
      null,
      null,
      null,
    );
  }

  // 2) 必填金额缺失：缺失 ≠ 零，不按 0 参与复算。
  const missingAmounts: string[] = [];
  if (isMissingAmount(record.original_amount)) missingAmounts.push('原价');
  if (isMissingAmount(record.waiver_amount)) missingAmounts.push('减免金额');
  if (isMissingAmount(record.payable_amount)) missingAmounts.push('实收金额');
  if (missingAmounts.length > 0) {
    return finish(
      'undetermined',
      null,
      [`必填金额缺失：${missingAmounts.join('、')}（缺失不等于 0，不参与应收口径复算）`],
      [PAYABLE_BASIS],
      null,
      null,
      null,
      { missing_amounts: missingAmounts },
    );
  }

  const original = record.original_amount as number;
  const declaredWaiver = record.waiver_amount as number;
  const actual = record.payable_amount as number;

  // 3) 目录减免比例缺失：应收口径按什么比例算都不知道。
  if (input.waiver_ratio === null || input.waiver_ratio === undefined || !Number.isFinite(input.waiver_ratio)) {
    return finish(
      'undetermined',
      null,
      ['目录减免比例缺失：无从复算应收口径（互认目录版本对应的减免比例未取到）'],
      [PAYABLE_BASIS],
      null,
      actual,
      null,
      { missing_amounts: ['目录减免比例'] },
    );
  }
  const ratio = input.waiver_ratio;

  // 4) 会诊费声明核对：第二十八条（二）允许加收院内会诊费，但须已声明。
  const lines = Array.isArray(input.charges) ? input.charges : [];
  let consultationTotal = 0;
  const undeclared: string[] = [];
  for (const line of lines) {
    const cls = (line.charge_class ?? '').trim();
    if (cls !== CONSULTATION_CLASS) continue;
    const amount = isMissingAmount(line.amount) ? 0 : line.amount;
    if (line.consultation === true) {
      consultationTotal = roundCents(consultationTotal + amount);
    } else if ((line.item ?? '').includes('会诊')) {
      // 收费行写着会诊费却没有声明记录：本产品没法核实它是否合规。
      undeclared.push(`${line.item ?? '（未命名）'} ${formatYuan(amount)}`);
    }
  }
  if (undeclared.length > 0) {
    return finish(
      'undetermined',
      null,
      [
        `院内会诊费未声明：${undeclared.join('、')}（第二十八条（二）允许加收院内会诊费，但须已声明并可核对）`,
      ],
      [PAYABLE_BASIS],
      null,
      actual,
      null,
      { undeclared_consultation_items: undeclared },
    );
  }
  if (
    input.declared_consultation_cents !== null &&
    input.declared_consultation_cents !== undefined &&
    Math.abs(input.declared_consultation_cents - consultationTotal) > MONEY_TOLERANCE_CENTS
  ) {
    return finish(
      'undetermined',
      null,
      [
        `已声明的院内会诊费与收费行对不上：声明 ${formatYuan(input.declared_consultation_cents)}，收费行合计 ${formatYuan(consultationTotal)}`,
      ],
      [PAYABLE_BASIS],
      null,
      actual,
      null,
    );
  }

  // 5) 14 类汇总表里缺类目：口径算不出来，指名缺哪一类。
  if (missingClasses.length > 0) {
    return finish(
      'undetermined',
      null,
      [
        `14 类费用里未报：${missingClasses.join('、')}（缺失不等于 0，不参与应收口径复算）`,
      ],
      [PAYABLE_BASIS],
      null,
      actual,
      null,
    );
  }

  // 6) 应收口径复算。
  //    应收 = 原价 × (1 − 目录减免比例) + 诊查费 + 已声明的院内会诊费
  const consultationFee = roundCents(aggregated[CONSULTATION_CLASS] - consultationTotal);
  const expected = roundCents(roundCents(original * (1 - ratio)) + consultationFee + consultationTotal);

  // R1：互认后不得重复收取检查检验费（第十八条 + 第二十八条）。
  const repeatedAmount = roundCents(aggregated[EXAM_CLASS] + aggregated[LAB_CLASS]);
  if (repeatedAmount > 0) {
    return finish(
      'mismatch',
      'R1',
      [
        `互认后仍收取检查检验费：检查类 ${formatYuan(aggregated[EXAM_CLASS])} + 化验类 ${formatYuan(aggregated[LAB_CLASS])} = ${formatYuan(repeatedAmount)}（符合互认条件的项目不得再次收取相关费用）`,
      ],
      [...PAYABLE_BASIS_CLAUSES],
      expected,
      actual,
      null,
      { consultation_fee_cents: consultationFee, declared_consultation_cents: consultationTotal },
    );
  }

  // R2：实收须等于应收。
  const payableCmp = compareAmounts(actual, expected);
  if (!payableCmp.within_tolerance) {
    const consultText = consultationTotal > 0 ? ` + 院内会诊费 ${formatYuan(consultationTotal)}` : '';
    return finish(
      'mismatch',
      'R2',
      [
        `应收口径不符：原价 ${formatYuan(original)} 按目录减免比例 ${ratio} 应由个人负担 ${formatYuan(roundCents(original * (1 - ratio)))} + 诊查费 ${formatYuan(consultationFee)}${consultText} = ${formatYuan(expected)}，本院实收 ${formatYuan(actual)}，差 ${formatYuanDiff(payableCmp.diff)} 元`,
      ],
      [...PAYABLE_BASIS_CLAUSES],
      expected,
      actual,
      payableCmp.diff,
      { consultation_fee_cents: consultationFee, declared_consultation_cents: consultationTotal },
    );
  }

  // R2b：本院申报的减免额须与实收自洽（申报减免额 = 原价 − 实收）。
  const derivedWaiver = roundCents(original - actual);
  const waiverCmp = compareAmounts(declaredWaiver, derivedWaiver);
  if (!waiverCmp.within_tolerance) {
    return finish(
      'mismatch',
      'R2b',
      [
        `本院申报减免额与实收不符：原价 ${formatYuan(original)} − 实收 ${formatYuan(actual)} = ${formatYuan(derivedWaiver)}，本院申报减免 ${formatYuan(declaredWaiver)}，差 ${formatYuanDiff(waiverCmp.diff)} 元`,
      ],
      [PAYABLE_BASIS],
      expected,
      actual,
      waiverCmp.diff,
      { consultation_fee_cents: consultationFee, declared_consultation_cents: consultationTotal },
    );
  }

  const consultText = consultationTotal > 0 ? ` + 院内会诊费 ${formatYuan(consultationTotal)}` : '';
  return finish(
    'matched',
    null,
    [
      `应收口径相符：应收 ${formatYuan(expected)}（原价 ${formatYuan(original)} × (1 − ${ratio}) + 诊查费 ${formatYuan(consultationFee)}${consultText}），本院实收 ${formatYuan(actual)}，申报减免 ${formatYuan(declaredWaiver)}`,
    ],
    [PAYABLE_BASIS],
    expected,
    actual,
    payableCmp.diff,
    { consultation_fee_cents: consultationFee, declared_consultation_cents: consultationTotal },
  );
}

/**
 * 供导出与调试用：把 14 类金额表按固定顺序拼成一行文本。
 *
 * 渲染走 `charge-classes.ts` 的共用格式化器（列名用结算清单口径），出站报文、
 * 导出表与判定内核三边看到的是同一套名字与顺序。
 */
export function describeChargeClasses(aggregated: Record<ChargeClass, number>): string {
  return formatChargeClassAmounts(aggregated, formatYuan).join('，');
}

/** 供调试用：应收口径复算结果的单行摘要。 */
export function summarizePayable(assessment: PayableAssessment): string {
  return `[${assessment.status}] ${assessment.reasons.join('；')}`;
}

/** 复算里的合计（供导出复用，避免各处各写一遍求和）。 */
export function totalCharges(aggregated: Record<ChargeClass, number>): number {
  return sumCentsKnown(CHARGE_CLASSES.map((cls) => aggregated[cls]));
}
