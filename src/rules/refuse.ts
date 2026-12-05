/**
 * 判定内核④：第十九条六种重新检查情形拒判（R3）。
 *
 * 依 国卫医发〔2022〕6号《医疗机构检查检验结果互认管理办法》：
 *   · 第十九条 —— 「出现以下情况，医疗机构及其医务人员可以对相关项目进行重新检查」：
 *     （一）因病情变化，检查检验结果与患者临床表现、疾病诊断不符，难以满足临床诊疗需求的；
 *     （二）检查检验结果在疾病发展演变过程中变化较快的；
 *     （三）检查检验项目对于疾病诊疗意义重大的（如手术、输血等重大医疗措施前）；
 *     （四）患者处于急诊、急救等紧急状态下的；
 *     （五）涉及司法、伤残及病退等鉴定的；
 *     （六）其他情形确需复查的。
 *   · 第二十八条（三）—— 「检查检验结果符合互认条件，但属于本办法第十九条所规定情形，
 *     无法起到辅助诊断作用，确需重新检查的，收取实际发生的医疗服务费用。」
 *
 * 本模块回答一个问题：**这一条能不能不判互认减免、改按实际发生的费用收**。
 *
 * 三条纪律（写死，改动即错）：
 *   1. **情形码 + 已留痕证据，缺一不可**。第十九条是「**可以**重新检查」，
 *      不是「**本院说了**就可以重新检查」——它给的是权限，不是既成事实。
 *      情形码在、证据没留痕，只能判「不可判定」，不得直接命中。否则一张
 *      「有诊断说明」就成了一张万能免单卡，第十九条会被用成绕开互认的万能借口。
 *   2. **情形码是枚举，枚举外的值一律拒绝**。第十九条只有六种情形；写进来
 *      一个「R19-9」既不在原文里，也无从核对留痕。非法码必须被**拒绝**并
 *      报固定错误码，不得静默当作「未命中」放行——静默放行等于把一条
 *      没依据的收费放进了结算。
 *   3. **命中 ≠ 减免**。命中第十九条后应收 = **实际发生的医疗服务费用**，
 *      不是目录原价，也不是「原价 × (1 − 减免比例)」。本院若在命中情形下
 *      仍申报了互认减免，或实收与实际发生费用对不上，结论就是「有差异」，
 *      不是「命中第十九条」。
 *
 * 与源产品的关系（据实记录，不夸大）：
 *   · **第十九条六情形的语义是新建的**——源仓库里没有「检查检验互认」这回事
 *     （见 spec.md → 开源对照，本条记为**新建**）。
 *   · 借过来的是源产品 `buzz/crates/buzz-workflow/src/error.rs` 里
 *     `WorkflowError` 的**两段式错误表达**：`code()` 返回稳定分类
 *     （`invalid_definition` / `step_timeout` / `owner_unauthorized` …），
 *     诊断细节留在 `Display` 文本里——源码注释写得很直白：
 *     「Stable run-level classification. Diagnostics remain in Display output.」
 *     本模块照此把**固定错误码**（`refuse_*`）与**中文诊断**（`reasons`）分开：
 *     错误码进词表、可被下游统计；诊断是给人看的，可以是中文长句。
 *   · 同时借它「拒绝即 fail-closed」的取向：`Unauthorized` 的文档注释写着
 *     「all deny, fail-closed」。本模块对非法情形码的处理一致：**拒绝 + 报码**，
 *     绝不「猜一个最像的」放行。
 */
import type { WaiverRecord } from '../adapters/waiver-record.ts';
import { CHARGE_CLASSES, type ChargeClass } from './charge-classes.ts';
import { compareAmounts, formatYuan, isMissingAmount, MONEY_TOLERANCE_CENTS } from './money.ts';
import type { HisChargeLine } from './payable.ts';

/* ------------------------------------------------------------------ *
 * 依据条款号
 * ------------------------------------------------------------------ */

/** 依据一：可以对相关项目进行重新检查的六种情形（第十九条）。 */
export const REFUSE_BASIS = '国卫医发〔2022〕6号 第十九条';
/** 依据二：第十九条情形收取实际发生的医疗服务费用（第二十八条（三））。 */
export const REFUSE_BASIS_CHARGE = '国卫医发〔2022〕6号 第二十八条';
/** 本模块用到的全部依据（命中与差异类结论逐条列出）。 */
export const REFUSE_BASIS_CLAUSES: readonly string[] = [REFUSE_BASIS, REFUSE_BASIS_CHARGE];

/* ------------------------------------------------------------------ *
 * 固定错误码词表（与中文诊断分离）
 * ------------------------------------------------------------------ */

/**
 * 本模块的固定错误码词表。
 *
 * 码是**稳定的分类**，供下游统计与工单归类；中文诊断（`reasons`）是给人看的，
 * 可以是长句。两段分开，与源产品 `WorkflowError::code()` 的做法一致。
 */
export const REFUSE_ERROR_CODES = {
  /** 情形码不在第十九条六种情形的枚举内 → 拒绝，不放行。 */
  reasonCodeInvalid: 'refuse_reason_code_invalid',
  /** 情形码在，但一项证据都没留痕。 */
  evidenceMissing: 'refuse_evidence_missing',
  /** 留了痕，但证据不齐（缺其中几项）。 */
  evidenceIncomplete: 'refuse_evidence_incomplete',
  /** 留的证据属于另一种情形，与所选情形对不上。 */
  evidenceMismatch: 'refuse_evidence_mismatch',
  /** 命中后应收 = 实际发生费用，但实际发生费用没取到。 */
  actualFeeUnavailable: 'refuse_actual_fee_unavailable',
  /** 本院申报的减免额没取到，没法判断是否误判减免。 */
  declaredWaiverMissing: 'refuse_declared_waiver_missing',
} as const;

export type RefuseErrorCode = (typeof REFUSE_ERROR_CODES)[keyof typeof REFUSE_ERROR_CODES];

/** 全部错误码（穷举用；新增须同步改这里，避免下游漏统计）。 */
export const REFUSE_ERROR_CODE_VALUES: readonly RefuseErrorCode[] = Object.values(REFUSE_ERROR_CODES);

/* ------------------------------------------------------------------ *
 * 第十九条六种情形（枚举，单一真源）
 * ------------------------------------------------------------------ */

export interface RefuseCase {
  /** 情形码（R19-1 … R19-6）。 */
  code: string;
  /** 原文序号（一）…（六）。 */
  item_no: string;
  /** 原文表述（照录，不作概括）。 */
  label: string;
  /** 该情形要求留痕的证据项；缺任一项即不得命中。 */
  evidence_required: string[];
}

/**
 * 第十九条六种情形（照录原文，不使用任何二手概括）。
 *
 * 原文见 `docs/basis/guoweiyifa-2022-6hao.excerpts.md` 第十九条一节
 * （国卫医发〔2022〕6号，取回日期 2026-11-29，条款级 sha256 见
 * `docs/basis/SHA256SUMS.txt`）。
 *
 * ⚠️ 早期任务描述里给过一版概括表述（「检验结果不准确」「影像资料质量不合格」
 * 「因患者原因未按要求完成」等），**与官方原文不符，已作废**——第十九条原文
 * 的六种情形是下面这六条。任何以概括表述为准的实现都要改回原文。
 */
export const REFUSE_CASES: readonly RefuseCase[] = [
  {
    code: 'R19-1',
    item_no: '（一）',
    label: '因病情变化，检查检验结果与患者临床表现、疾病诊断不符，难以满足临床诊疗需求的',
    evidence_required: ['病情变化记录', '结果与临床表现、疾病诊断比对说明', '经治医师签认'],
  },
  {
    code: 'R19-2',
    item_no: '（二）',
    label: '检查检验结果在疾病发展演变过程中变化较快的',
    evidence_required: ['疾病演变过程记录', '前后两次结果对比记录', '经治医师签认'],
  },
  {
    code: 'R19-3',
    item_no: '（三）',
    label: '检查检验项目对于疾病诊疗意义重大的（如手术、输血等重大医疗措施前）',
    evidence_required: ['重大医疗措施医嘱记录（如手术、输血）', '经治医师签认'],
  },
  {
    code: 'R19-4',
    item_no: '（四）',
    label: '患者处于急诊、急救等紧急状态下的',
    evidence_required: ['急诊急救记录', '急诊医师签认'],
  },
  {
    code: 'R19-5',
    item_no: '（五）',
    label: '涉及司法、伤残及病退等鉴定的',
    evidence_required: ['司法、伤残或病退鉴定相关文书或委托记录', '经治医师签认'],
  },
  {
    code: 'R19-6',
    item_no: '（六）',
    label: '其他情形确需复查的',
    evidence_required: ['科主任意见', '经治医师签认'],
  },
];

/** 全部合法情形码（穷举用）。 */
export const REFUSE_CODES: readonly string[] = REFUSE_CASES.map((c) => c.code);

/** 按情形码取情形定义；取不到返回 null（**不猜一个最像的**）。 */
export function findRefuseCase(code: string | null | undefined): RefuseCase | null {
  const key = (code ?? '').trim();
  if (key === '') return null;
  return REFUSE_CASES.find((c) => c.code === key) ?? null;
}

/* ------------------------------------------------------------------ *
 * 输入形状
 * ------------------------------------------------------------------ */

/** 第十九条情形与留痕证据（来自入站明细的「重新检查情形码 / 重新检查证据」两列）。 */
export interface RefuseEvidence {
  /** 情形码（R19-1 … R19-6）。 */
  reason_code: string | null;
  /** 已留痕的证据项。 */
  evidence: string[] | null;
}

export interface RefuseSubject {
  /** 本条减免记录（内部统一结构）。 */
  record: WaiverRecord;
  /** 第十九条情形与证据；缺省表示本条未带情形码。 */
  refuse?: RefuseEvidence | null;
  /** 院内 HIS 收费明细行；缺省表示「本条没有院内收费行」。 */
  charges?: HisChargeLine[] | null;
  /** 14 类费用金额（缺项表示该类目**未报**，≠ 0）。 */
  charge_classes?: Partial<Record<ChargeClass, number | null>> | null;
  /**
   * 院内侧是否取到收费行。
   *
   * `false` = 院内侧未取到（降级）；缺省 `true` 表示取到了，且本条没有收费行。
   */
  his_side_available?: boolean;
}

/* ------------------------------------------------------------------ *
 * 结论形状
 * ------------------------------------------------------------------ */

/**
 * 本模块的状态词表（固定，无自由文本）。
 *
 * · `hit` —— 命中第十九条：应收 = 实际发生费用，不判减免；
 * · `difference` —— 命中情形成立，但本院申报的减免额或实收与第二十八条（三）
 *   对不上（有差异比「命中」更可操作，医保办要按差异去追钱）；
 * · `undetermined` —— 判不了：情形码非法 / 证据不齐 / 证据不符 / 实际费用不可得；
 * · `not_applicable` —— 本条未带情形码，不属本模块（结论交回上层）。
 */
export type RefuseStatus = 'hit' | 'difference' | 'undetermined' | 'not_applicable';

export const REFUSE_STATUSES: readonly RefuseStatus[] = [
  'hit',
  'difference',
  'undetermined',
  'not_applicable',
];

/** 本模块能给出的四态结论。 */
export type RefuseVerdict = 'refuse' | 'difference' | 'undetermined' | null;

export interface RefuseAssessment {
  status: RefuseStatus;
  /** 四态结论；`not_applicable` 时为 null（交回上层判）。 */
  verdict: RefuseVerdict;
  /** 命中的情形码（非法码时为原样保留，便于回指）。 */
  reason_code: string | null;
  /** 情形的原文序号。 */
  reason_item_no: string | null;
  /** 情形的原文表述。 */
  reason_label: string | null;
  /** 已留痕的证据项。 */
  evidence: string[];
  /** 缺哪几项证据（指名，医保办据此去补材料）。 */
  missing_evidence: string[];
  /** 留的证据属于哪一种情形（与所选情形不符时指名）。 */
  mismatched_case_code: string | null;
  mismatched_case_label: string | null;
  /** 固定错误码（无则 null）。 */
  error_code: RefuseErrorCode | null;
  /** 中文诊断，逐条列出。 */
  reasons: string[];
  /** 依据条款号（逐条保留）。 */
  basis_clauses: string[];
  /** 应收 = 实际发生的医疗服务费用（分）；算不出来时为 null。 */
  expected_payable_cents: number | null;
  /** 本院实收（分）。 */
  actual_payable_cents: number | null;
  /** 应收与实收之差（分）。 */
  diff_cents: number | null;
  /** 本院申报的互认减免额（分）。 */
  declared_waiver_cents: number | null;
  /** 实际发生费用的取数来源（明细行 / 14 类汇总 / 未取到）。 */
  actual_fee_source: 'charge_lines' | 'charge_classes' | null;
}

/* ------------------------------------------------------------------ *
 * 实际发生费用
 * ------------------------------------------------------------------ */

export interface ActualFeeResult {
  /** 实际发生费用（分）；取不到时为 null。 */
  cents: number | null;
  source: 'charge_lines' | 'charge_classes' | null;
  /** 取不到的原因（中文，指名缺什么）。 */
  reason: string | null;
}

/**
 * 实际发生的医疗服务费用（第二十八条（三））。
 *
 * 明细行优先于 14 类汇总表（与应收口径模块同一约定）：明细行能区分
 * 「本条没有检查费」与「检查类没报」，这两件事在互认减免里不是一回事。
 *
 * **缺失 ≠ 零**：14 类汇总里有类目没报，合计就是**算不出来**，不是「这一类
 * 按 0 算」。按 0 补齐等于把报缺当成没发生——命中第十九条的应收恰恰是
 * 「实际发生」的费用，把没报的类目按 0 算，就是把没发生的钱也算进应收。
 */
export function resolveActualFee(subject: RefuseSubject): ActualFeeResult {
  const lines = subject.charges;
  if (Array.isArray(lines) && lines.length > 0) {
    let total = 0;
    for (const line of lines) {
      if (isMissingAmount(line.amount)) {
        return {
          cents: null,
          source: null,
          reason: `院内收费行「${line.item ?? line.charge_class}」的金额缺失：实际发生费用算不出来（缺失不等于 0）`,
        };
      }
      total += line.amount;
    }
    return { cents: total, source: 'charge_lines', reason: null };
  }

  const map = subject.charge_classes;
  if (map) {
    const missing: string[] = [];
    let total = 0;
    for (const cls of CHARGE_CLASSES) {
      const value = map[cls];
      if (value === undefined || value === null) {
        missing.push(cls);
        continue;
      }
      total += value;
    }
    if (missing.length > 0) {
      return {
        cents: null,
        source: null,
        reason: `14 类费用里未报：${missing.join('、')}（缺失不等于 0，实际发生费用算不出来）`,
      };
    }
    return { cents: total, source: 'charge_classes', reason: null };
  }

  return {
    cents: null,
    source: null,
    reason: '院内收费行未取到：命中第十九条后应收 = 实际发生的医疗服务费用，取不到就判不了',
  };
}

/* ------------------------------------------------------------------ *
 * 证据核验
 * ------------------------------------------------------------------ */

/**
 * 一条证据是否满足某项要求。
 *
 * 精确相等即可；入站文件里写的是自由文本（「病情变化记录（2026-11-20 夜班）」），
 * 所以**包含**该要求项也算满足——留痕的措辞可以不同，要件本身必须在。
 */
function evidenceSatisfies(provided: string[], required: string): boolean {
  return provided.some((p) => p === required || p.includes(required));
}

/** 某情形要求的证据项里，哪些没被满足。 */
export function missingEvidenceFor(refuseCase: RefuseCase, provided: string[]): string[] {
  return refuseCase.evidence_required.filter((required) => !evidenceSatisfies(provided, required));
}

/**
 * 已留痕的证据看起来属于哪一种情形。
 *
 * 用于「情形与证据对不上」这类反例：情形码写「因病情变化」，留的却是疾病
 * 演变记录——证据与情形不符，不得命中。返回**唯一**能对上的情形；对不上
 * 多个就返回 null（宁可指名「证据与所选情形不符」，也不替医保办猜是哪一种）。
 */
export function matchEvidenceCase(provided: string[], exceptCode: string): RefuseCase | null {
  if (provided.length === 0) return null;
  const hits = REFUSE_CASES.filter(
    (c) => c.code !== exceptCode && c.evidence_required.every((req) => evidenceSatisfies(provided, req)),
  );
  return hits.length === 1 ? hits[0] : null;
}

/* ------------------------------------------------------------------ *
 * 判定
 * ------------------------------------------------------------------ */

/**
 * 第十九条六情形拒判（R3）。
 *
 * 判定顺序刻意如此：
 *   1. 本条有没有带情形码（没带 → 不属本模块）；
 *   2. 情形码是否在枚举内（不在 → 拒绝 + 固定错误码，**先于证据核验**：
 *      码本身不合法时，留了什么证据都无从谈起）；
 *   3. 证据是否留痕、是否与情形对得上（对不上 → 不可判定并指名缺哪一项 /
 *      属于哪一种情形）；
 *   4. 命中成立后算应收（第二十八条（三）：实际发生费用），并与本院自己的
 *      申报减免额、实收对账——对不上就是「有差异」。
 */
export function assessRefuse(subject: RefuseSubject): RefuseAssessment {
  const record = subject.record;
  const provided = (subject.refuse?.evidence ?? [])
    .map((e) => (e ?? '').trim())
    .filter((e) => e !== '');
  const rawCode = (subject.refuse?.reason_code ?? '').trim();

  const base = {
    reason_code: rawCode || null,
    reason_item_no: null as string | null,
    reason_label: null as string | null,
    evidence: provided,
    missing_evidence: [] as string[],
    mismatched_case_code: null as string | null,
    mismatched_case_label: null as string | null,
    error_code: null as RefuseErrorCode | null,
    expected_payable_cents: null as number | null,
    actual_payable_cents: null as number | null,
    diff_cents: null as number | null,
    declared_waiver_cents: null as number | null,
    actual_fee_source: null as 'charge_lines' | 'charge_classes' | null,
  };

  const finish = (
    status: RefuseStatus,
    verdict: RefuseVerdict,
    reasons: string[],
    basis: string[],
    extra: Partial<RefuseAssessment> = {},
  ): RefuseAssessment => ({
    status,
    verdict,
    reasons,
    basis_clauses: basis,
    ...base,
    ...extra,
  });

  // 1) 本条未带情形码：不属第十九条，结论交回上层。
  if (rawCode === '') {
    return finish(
      'not_applicable',
      null,
      ['本条未带第十九条情形码：不在重新检查情形范围内'],
      [],
    );
  }

  // 2) 情形码非法：拒绝 + 固定错误码。**先于证据核验**——
  //    码不在枚举里，留了什么证据都无从核对，更不能静默当作「未命中」放行。
  const refuseCase = findRefuseCase(rawCode);
  if (!refuseCase) {
    return finish(
      'undetermined',
      'undetermined',
      [
        `第十九条情形码非法：${rawCode} 不在第十九条六种情形的枚举内（合法情形码：${REFUSE_CODES.join('、')}）`,
        '情形码不合法即拒绝核对：不得当作未命中放行，也不得猜一个最接近的情形',
      ],
      [REFUSE_BASIS],
      { error_code: REFUSE_ERROR_CODES.reasonCodeInvalid },
    );
  }

  const caseInfo = {
    reason_code: refuseCase.code,
    reason_item_no: refuseCase.item_no,
    reason_label: refuseCase.label,
  };

  // 3) 证据核验：情形码 + 已留痕证据，缺一不可。
  const missing = missingEvidenceFor(refuseCase, provided);
  if (missing.length > 0) {
    if (provided.length === 0) {
      // 3a) 一项证据都没留痕：不得直接命中。
      return finish(
        'undetermined',
        'undetermined',
        [
          `第十九条情形${refuseCase.item_no}已填但证据未留痕：${refuseCase.label}`,
          `须留痕：${refuseCase.evidence_required.join('、')}（情形码在、证据不在，不得直接命中第十九条）`,
        ],
        [REFUSE_BASIS],
        {
          ...caseInfo,
          missing_evidence: [...refuseCase.evidence_required],
          error_code: REFUSE_ERROR_CODES.evidenceMissing,
        },
      );
    }

    // 3b) 留的证据属于另一种情形：与所选情形对不上。
    const mismatch = matchEvidenceCase(provided, refuseCase.code);
    if (mismatch) {
      return finish(
        'undetermined',
        'undetermined',
        [
          `第十九条情形${refuseCase.item_no}的证据与情形不符：所选情形为「${refuseCase.label}」，留的却是情形${mismatch.item_no}「${mismatch.label}」的证据`,
          `所选情形须留痕：${refuseCase.evidence_required.join('、')}；实际留存：${provided.join('、')}`,
        ],
        [REFUSE_BASIS],
        {
          ...caseInfo,
          missing_evidence: missing,
          mismatched_case_code: mismatch.code,
          mismatched_case_label: mismatch.label,
          error_code: REFUSE_ERROR_CODES.evidenceMismatch,
        },
      );
    }

    // 3c) 留了痕但不齐：指名缺哪几项。
    return finish(
      'undetermined',
      'undetermined',
      [
        `第十九条情形${refuseCase.item_no}的证据不齐：缺 ${missing.join('、')}`,
        `须留痕：${refuseCase.evidence_required.join('、')}；实际留存：${provided.join('、')}`,
      ],
      [REFUSE_BASIS],
      {
        ...caseInfo,
        missing_evidence: missing,
        error_code: REFUSE_ERROR_CODES.evidenceIncomplete,
      },
    );
  }

  // 4) 命中成立：应收 = 实际发生的医疗服务费用（第二十八条（三）），不判减免。
  //    先看院内侧取没取到——取不到就判不了，不按 0 算。
  if (subject.his_side_available === false) {
    return finish(
      'undetermined',
      'undetermined',
      [
        `第十九条情形${refuseCase.item_no}证据齐全，但院内收费行未取到：实际发生费用算不出来，待院内恢复后重取`,
      ],
      [REFUSE_BASIS],
      { ...caseInfo, error_code: REFUSE_ERROR_CODES.actualFeeUnavailable },
    );
  }

  const fee = resolveActualFee(subject);
  if (fee.cents === null) {
    return finish(
      'undetermined',
      'undetermined',
      [`第十九条情形${refuseCase.item_no}证据齐全，但${fee.reason}`],
      [REFUSE_BASIS],
      { ...caseInfo, error_code: REFUSE_ERROR_CODES.actualFeeUnavailable },
    );
  }

  const actualPayable = record.payable_amount;
  if (isMissingAmount(actualPayable)) {
    return finish(
      'undetermined',
      'undetermined',
      ['第十九条情形证据齐全，但本院实收金额未取到：应收与实收无从核对'],
      [REFUSE_BASIS],
      { ...caseInfo, error_code: REFUSE_ERROR_CODES.actualFeeUnavailable },
    );
  }

  const declaredWaiver = record.waiver_amount;
  if (isMissingAmount(declaredWaiver)) {
    return finish(
      'undetermined',
      'undetermined',
      ['第十九条情形证据齐全，但本院申报的减免金额未取到：是否误判减免无从核对'],
      [REFUSE_BASIS],
      { ...caseInfo, error_code: REFUSE_ERROR_CODES.declaredWaiverMissing },
    );
  }

  const expected = fee.cents;
  const cmp = compareAmounts(actualPayable, expected);
  const feeSource = fee.source;

  // 4a) 命中情形下仍申报互认减免 → 有差异（第十九条不判减免）。
  if ((declaredWaiver as number) > 0) {
    return finish(
      'difference',
      'difference',
      [
        `命中第十九条情形${refuseCase.item_no}仍申报互认减免 ${formatYuan(declaredWaiver as number)} 元：属重新检查的按实际发生的医疗服务费用收取，不判减免`,
        `实际发生费用 ${formatYuan(expected)} 元（${feeSource === 'charge_lines' ? '按院内收费行合计' : '按 14 类汇总'}），本院实收 ${formatYuan(actualPayable as number)} 元`,
      ],
      [...REFUSE_BASIS_CLAUSES],
      {
        ...caseInfo,
        expected_payable_cents: expected,
        actual_payable_cents: actualPayable as number,
        diff_cents: cmp.diff,
        declared_waiver_cents: declaredWaiver as number,
        actual_fee_source: feeSource,
      },
    );
  }

  // 4b) 实收与实际发生费用对不上（超 0.01 元容差）→ 有差异。
  if (!cmp.within_tolerance) {
    return finish(
      'difference',
      'difference',
      [
        `命中第十九条情形${refuseCase.item_no}，实收与实际发生费用不符：应收 ${formatYuan(expected)} 元（${feeSource === 'charge_lines' ? '按院内收费行合计' : '按 14 类汇总'}），本院实收 ${formatYuan(actualPayable as number)} 元，差 ${formatYuan(cmp.diff)} 元`,
      ],
      [...REFUSE_BASIS_CLAUSES],
      {
        ...caseInfo,
        expected_payable_cents: expected,
        actual_payable_cents: actualPayable as number,
        diff_cents: cmp.diff,
        declared_waiver_cents: declaredWaiver as number,
        actual_fee_source: feeSource,
      },
    );
  }

  // 4c) 命中且金额口径自洽 → 结论固定为「命中第十九条」。
  return finish(
    'hit',
    'refuse',
    [
      `命中第十九条情形${refuseCase.item_no}：${refuseCase.label}`,
      `证据留痕齐全（${refuseCase.evidence_required.join('、')}），按第二十八条（三）收取实际发生的医疗服务费用 ${formatYuan(expected)} 元，不判互认减免`,
    ],
    [...REFUSE_BASIS_CLAUSES],
    {
      ...caseInfo,
      expected_payable_cents: expected,
      actual_payable_cents: actualPayable as number,
      diff_cents: cmp.diff,
      declared_waiver_cents: declaredWaiver as number,
      actual_fee_source: feeSource,
    },
  );
}

/** 供调试用：第十九条判定结果的单行摘要。 */
export function summarizeRefuse(assessment: RefuseAssessment): string {
  const code = assessment.error_code ? `[${assessment.error_code}]` : '';
  return `${code}[${assessment.status}] ${assessment.reasons.join('；')}`;
}
