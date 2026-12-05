/**
 * 金额工具：内部一律用「分」的整数，缺失与 0 严格分开。
 *
 * 三条纪律：
 *   1. **容差只有一处定义**（1 分 = 0.01 元）。容差散落在各个判定里，
 *      「差一分钱」就会在某个模块翻成「有差异」，而在另一个模块判成「一致」——
 *      医保办拿着核对表去和平台对账时，这种自相矛盾比判错更难解释。
 *   2. **浮点误差不得翻转结论**。`0.1 + 0.2 - 0.3` 在 IEEE754 下是 5.55e-17，
 *      直接比大小会让「正好相等」被判成「差了一点」。比较时吸收一个极小量，
 *      但差值本身按亚分精度保留（0.005 元这种边界用例要看得见）。
 *   3. **缺失 ≠ 零**。`null` 表示「没拿到」，按 0 参与勾稽等于把报缺当成合规。
 *
 * 亚分精度：内部主用整数分，但容差边界用例会出现 0.5 分（0.005 元）的差值，
 * 所以比较函数接受有限小数，比较结果按 1e-9 规整后再返回。
 */

/** 金额比较容差：1 分（0.01 元）。写死为单一真源，别处不再各写一份。 */
export const MONEY_TOLERANCE_CENTS = 1;

/** 亚分比较时吸收浮点噪声的极小量（远小于 1 分，不影响任何业务判定）。 */
const FLOAT_EPSILON = 1e-9;

/** 金额是否缺失（没拿到）。`null` / `undefined` / 非有限数都算缺失。 */
export function isMissingAmount(value: number | null | undefined): value is null | undefined {
  return value === null || value === undefined || !Number.isFinite(value);
}

/** 元 → 分（四舍五入到整分）。 */
export function yuanToCents(yuan: number): number {
  return Math.round(yuan * 100);
}

/** 分 → 元（数值）。 */
export function centsToYuan(cents: number): number {
  return cents / 100;
}

/**
 * 规整到亚分精度（1e-9），消除浮点尾巴。
 *
 * 用它而不是 `Math.round`，是因为 0.5 分（0.005 元）的差值必须能原样保留下来，
 * 供容差边界用例使用。
 */
export function roundCents(value: number): number {
  return Math.round(value * 1e9) / 1e9;
}

/**
 * 「分」→ 两位小数的元（导出与打印用）。
 *
 * 医保办在对账表上看到 `12.300000000000001` 会以为系统算错了——虽然它没算错，
 * 但这一屏的信任就没了。金额一律走这里。
 */
export function formatYuan(cents: number | null | undefined): string {
  if (isMissingAmount(cents)) return '—';
  const value = cents as number;
  const negative = value < 0;
  const abs = Math.abs(value);
  const yuan = Math.floor(abs / 100);
  const rest = String(Math.round(abs % 100)).padStart(2, '0');
  return `${negative ? '-' : ''}${yuan}.${rest}`;
}

/**
 * 差值展示：元，最多 3 位小数。
 *
 * 差值要能显示到 0.005 元（0.5 分）——容差边界用例就卡在这个刻度上，
 * 写成 "0.01" 会让人以为差了一分。
 */
export function formatYuanDiff(cents: number): string {
  if (isMissingAmount(cents)) return '—';
  const yuan = cents / 100;
  const abs = Math.abs(yuan);
  const text = Number.isInteger(cents) ? abs.toFixed(2) : abs.toFixed(3);
  return `${yuan < 0 ? '-' : ''}${text}`;
}

/** 解析金额文本为「分」。空值返回 null（缺失），非法值也返回 null。 */
export function parseYuanToCents(text: string): number | null {
  const cleaned = text.replace(/[,，\s　]/g, '').replace(/^[¥￥]/, '').trim();
  if (cleaned === '') return null;
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  const negative = cleaned.startsWith('-');
  const abs = negative ? cleaned.slice(1) : cleaned;
  const [yuan, fraction = ''] = abs.split('.');
  const padded = (fraction + '00').slice(0, 2);
  const cents = Number.parseInt(yuan, 10) * 100 + Number.parseInt(padded, 10);
  if (!Number.isFinite(cents)) return null;
  return negative ? -cents : cents;
}

export interface AmountComparison {
  /** 两侧金额的绝对差（分，保留亚分精度）。 */
  diff: number;
  /** 本次比较用的容差（分）。 */
  tolerance: number;
  /** 差值是否在容差内。 */
  within_tolerance: boolean;
}

/**
 * 比较两个金额，差值超过容差即算不平。
 *
 * 容差默认 1 分。**浮点误差不得翻转结论**：差值与容差比较时吸收 `FLOAT_EPSILON`，
 * 所以「本该正好相等」的两侧金额不会因为 5.55e-17 被判成差了一点点。
 */
export function compareAmounts(
  a: number | null | undefined,
  b: number | null | undefined,
  toleranceCents: number = MONEY_TOLERANCE_CENTS,
): AmountComparison {
  if (isMissingAmount(a) || isMissingAmount(b)) {
    return { diff: Number.NaN, tolerance: toleranceCents, within_tolerance: false };
  }
  const diff = Math.abs(roundCents((a as number) - (b as number)));
  return {
    diff,
    tolerance: toleranceCents,
    within_tolerance: diff <= toleranceCents + FLOAT_EPSILON,
  };
}

/**
 * 求和：任一项缺失即返回 null。
 *
 * 「缺失 ≠ 零」在这里落地：14 类费用里有一类没报，合计就是**算不出来**，
 * 而不是「这一类算 0」。按 0 补齐会把「本院没报这一类」当成「这一类是 0」，
 * 等于把报缺当成合规。
 */
export function sumCentsStrict(values: Array<number | null | undefined>): number | null {
  let total = 0;
  for (const v of values) {
    if (isMissingAmount(v)) return null;
    total += v as number;
  }
  return roundCents(total);
}

/** 求和：忽略缺失项（调用方须已自行处理缺失语义）。 */
export function sumCentsKnown(values: Array<number | null | undefined>): number {
  let total = 0;
  for (const v of values) {
    if (isMissingAmount(v)) continue;
    total += v as number;
  }
  return roundCents(total);
}
