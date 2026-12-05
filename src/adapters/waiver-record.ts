/**
 * 内部统一记录 WaiverRecord。
 *
 * 所有取数形态（区域平台 xlsx、院内 HIS 只读视图、区域平台目录）都归一到
 * 这一种结构，厂商私有字段的差异只留在适配层，规则层看到的永远是它。
 *
 * **金额一律用「分」的整数**，`null` 表示「没拿到」，与 `0` 严格分开——
 * 源产品那份 agent_turn_metric 的注释把这件事讲死了：「None means the
 * harness did not report them, NOT that the count was zero」。医保场景里
 * 同理：把「本院没报这一列」当成「这一列是 0」，等于把报缺当成合规。
 */

/**
 * 取数形态（值的来源形态）。
 *
 * 同一批减免数据，平台可以发文件、院内可以给只读视图、目录可以走 HTTP——
 * 三条路取回来的东西长得不一样，但归一到 `WaiverRecord` 之后必须长得一样。
 * 记录上带着这个来源形态，事后翻核对表时才知道「这行当初是从哪来的」。
 */
export const ACQUISITION_PATHS = [
  'xlsx_file_drop',
  'his_readonly_view',
  'regional_catalog_http',
] as const;

/** 取数形态类型。 */
export type AcquisitionPath = (typeof ACQUISITION_PATHS)[number];

/** 取数形态的中文说法（差异报告与产物元数据用）。 */
export const ACQUISITION_PATH_LABELS_ZH: Record<AcquisitionPath, string> = {
  xlsx_file_drop: '区域平台 xlsx 文件投递',
  his_readonly_view: '院内 HIS 只读视图',
  regional_catalog_http: '区域平台互认目录 HTTP GET',
};

export interface WaiverRecord {
  /** 条目标识：批次内唯一，按来源行号生成。 */
  case_id: string;
  batch_no: string | null;
  institution_code: string | null;
  project_code: string | null;
  project_name: string | null;
  patient_ref: string | null;
  catalog_version: string | null;
  /** 目录原价（分）。 */
  original_amount: number | null;
  /** 本院减免金额（分）。 */
  waiver_amount: number | null;
  /** 本院实收金额（分），映射到内部 payable_amount。 */
  payable_amount: number | null;
  basis_clause: string | null;
  /** 来源行号：这条数据在交付文件里的第几行（1 起始）。 */
  source_line_no: number;
  /** 实际读取时使用的编码（xlsx 容器记 ooxml）。 */
  source_encoding: string;
  /**
   * 这条记录的**来源形态**（取数形态）。
   *
   * 归一之后仍要留着「当初从哪来」——不然事后核对表上看到一条差异，
   * 没人说得清它是平台发错了、院内收错了，还是两边口径本就不同。
   */
  source_shape?: AcquisitionPath;
  /** 单行是否被挂起（脏行 / 缺列 / 必填缺失）。 */
  row_status: 'ok' | 'held';
  /** 挂起原因（中文，可直接给医保办看）。 */
  held_reason: string | null;
  /**
   * 结算支付分项（七项恒等式项 → 分）。
   *
   * **键是恒等式项的内部键**（`total_amount` / `fund_payment` /
   * `supplementary_insurance` / `medical_aid` / `personal_burden` /
   * `other_payment` / `personal_payment`），值单位为「分」。
   *
   * 三种状态分得很清（**缺失 ≠ 零**）：
   *
   *   · `undefined`——本次取数**整块未取到**：入站文件里没有结算清单的
   *     支付分项区。判定内核此时**不表态**（R5 勾稽不参与），而不是
   *     按 0 算一遍「平的」。
   *   · `null`（某一项的值为 null）——该列在文件里，但这一格没填或不是
   *     合法金额。判「不可判定」并指名缺哪一项。
   *   · 数字——该项已报。
   *
   * 归一在取数适配层做（列名 → 内部键走 `src/rules/payment-items.ts`
   * 那张别名表），规则层看到的永远是同一套内部键——平台这次叫
   * 「医保统筹基金支付」、下次叫「统筹基金支付」，到规则层都是
   * `fund_payment`。
   */
  payment_breakdown?: Record<string, number | null> | null;
  /**
   * 第十九条情形码（R19-1 … R19-6）；本条未带情形码时为 null。
   *
   * 平台交付的明细里带着这两列（「重新检查情形码 / 重新检查证据」），
   * 取数适配层把它们一并归一到记录里——第十九条的留痕要件是**这条减免
   * 自带的证据**，不是别处补的。判定层拿不到这两列，就只能把「本条援引了
   * 第十九条」的行按第二十八条继续复算，结果是把合法收费判成多收。
   *
   * 可选而非必填：规则层单测的旧夹具不带这两项（它们是本轮新加的）。
   */
  refuse_reason_code?: string | null;
  /** 第十九条已留痕的证据项（按分隔符拆开）；未留痕时为 null。 */
  refuse_evidence?: string[] | null;
}

/**
 * 第十九条情形与留痕证据（与 `src/rules/refuse.ts` 的 `RefuseEvidence`
 * 同形；此处单独声明是为了让适配层不必反向依赖规则层）。
 */
export interface RefuseEvidenceInput {
  /** 情形码（R19-1 … R19-6）。 */
  reason_code: string | null;
  /** 已留痕的证据项。 */
  evidence: string[] | null;
}

/**
 * 记录里带的第十九条情形与证据；本条没带就返回 null。
 *
 * 「没带」与「带了一个空情形码」是两回事：前者不属第十九条管辖，
 * 后者由规则层按「情形码非法 / 证据未留痕」判，两条路都不能混。
 */
export function toRefuseEvidence(record: WaiverRecord): RefuseEvidenceInput | null {
  const code = (record.refuse_reason_code ?? '').trim();
  const evidence = record.refuse_evidence ?? null;
  if (code === '' && (evidence === null || evidence.length === 0)) return null;
  return {
    reason_code: code === '' ? null : code,
    evidence: evidence === null || evidence.length === 0 ? null : [...evidence],
  };
}

/**
 * 拆分「重新检查证据」单元格的自由文本。
 *
 * 只按**分号、竖线、换行**拆，不按顿号与逗号拆——第十九条情形（三）的
 * 要件原文是「重大医疗措施医嘱记录（如手术、输血）」，里面本来就带顿号，
 * 按顿号拆会把一条要件劈成两半，反而认不出来（要件认不出 = 留痕不齐 =
 * 把合法的重新检查判成不可判定）。
 *
 * 拆不出分隔符时整格作为**一条**证据保留：证据核验用的是「包含」匹配，
 * 整格也能对上要件。
 */
export function splitEvidenceText(text: string | null | undefined): string[] {
  if (!text) return [];
  return text
    .split(/[;；|\r\n]+/)
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/** 解析金额文本为「分」。空值返回 null（缺失），非法值也返回 null。 */
export function parseAmountToCents(text: string): number | null {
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

/** 「分」→ 两位小数的元（导出与打印用，避免浮点尾巴）。 */
export function centsToYuan(cents: number | null): string {
  if (cents === null) return '';
  const negative = cents < 0;
  const abs = Math.abs(cents);
  const yuan = Math.floor(abs / 100);
  const rest = String(abs % 100).padStart(2, '0');
  return `${negative ? '-' : ''}${yuan}.${rest}`;
}
