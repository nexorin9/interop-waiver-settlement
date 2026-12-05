/**
 * 条目详情（实时工作台④ · 核对表的可举证面）。
 *
 * ## 这一层解决什么
 *
 * 医保办在核对表上挑出一条「有差异」，接下来要拿这一行去和财务科、区域平台
 * 厂商对话。**「我们说有问题」必须落到行号与条款号上**——说不出是哪一行、
 * 哪一条依据，对方没法接话，整张核对表就只是一堆数字。
 *
 * 所以点开一条，抽屉里给的是**举证四件套**：
 *
 *   1. **原文行号**：这条数据在交付文件里的第几行（拿它回原文件里翻）。
 *   2. **互认目录版本**：当时依据的是哪一版目录（版本变了结论就变）。
 *   3. **依据条款号 + 依据原文摘录**：哪一条规定、原文怎么写的。
 *   4. **四项勾稽值**：金额合计与医保统筹基金支付 / 补充医疗保险支付 /
 *      医疗救助支付 / 个人负担——账到底平不平，差在哪儿。
 *
 * ## 为什么口径与核对表同源
 *
 * 抽屉里的每一个数都不是另算一遍：金额文本走 `formatAmountCents`
 * （导出核对表用的同一个函数），勾稽复算走 `assessReconcile`（判定内核⑤
 * 用的同一个函数），结论与依据走 `judgeRecord`（判定内核⑧）。
 * 屏幕、导出、抽屉三处因此**逐格同源**——抽屉不是「另一份解释」，
 * 是同一份判定换个位置摆出来。
 *
 * ## 三条纪律
 *
 *  1. **缺失 ≠ 零**：勾稽四项取不到时给 `—` 并**指名缺哪一项**，
 *     不给 0。「没取到」与「这一项是 0」在跟平台对账时是两句不同的话。
 *  2. **孤儿记录要指名缺哪个键**：机构编码 / 项目编码 / 互认目录版本，
 *     缺哪个写哪个，不留白。留白等于让医保办自己猜缺哪一列。
 *  3. **依据逐条保留**：多条依据全列，不只留主导那一条——这是引用的
 *     纪律，不是排版偏好。
 */
import type { WaiverRecord } from '../adapters/waiver-record.ts';
import {
  bindEntity,
  ENTITY_FIELD_LABELS,
  type EntityField,
} from '../rules/entity.ts';
import {
  assessReconcile,
  RECONCILE_ITEMS,
  type ReconcileAssessment,
  type ReconcileIdentityResult,
} from '../rules/reconcile.ts';
import type { ReconcileItemKey } from '../rules/payment-items.ts';
import { VERDICT_LABELS, type Verdict, type VerdictResult } from '../rules/verdict.ts';
import {
  CONFIRMATION_STATUS_LABELS_ZH,
  formatAmountCents,
  type ConfirmationStatus,
  type LedgerRow,
} from '../export/ledger.ts';
import { CONFIRMATION_ROLE_LABELS, CONFIRMATION_ROLES, decideCaseConfirmation, type ConfirmationRecord, type ConfirmationRole } from '../workflow/state.ts';

/* ------------------------------------------------------------------ *
 * 形状
 * ------------------------------------------------------------------ */

/** 勾稽分项的取值状态（三态分得很清）。 */
export type PaymentItemState =
  /** 已报（有值）。 */
  | 'reported'
  /** 该列在文件里，但这一格没填或不是合法金额（**不是 0**）。 */
  | 'not_reported'
  /** 整块未取到：本次交付文件不含结算清单支付分项区。 */
  | 'not_taken';

/** 勾稽四项里的一项（内部键 → 分 + 呈现文本）。 */
export interface CasePaymentItem {
  /** 恒等式项内部键。 */
  key: ReconcileItemKey;
  /** 中文口径名（结算清单口径）。 */
  label: string;
  /** 取值（分）；`null` = 没取到。 */
  value_cents: number | null;
  /** 呈现文本（与导出核对表同一份格式化函数；缺失给 `—`）。 */
  text: string;
  /** 取值状态。 */
  state: PaymentItemState;
  /** 参与哪一式（`式一` / `式二`）。 */
  identities: readonly string[];
}

/** 一条恒等式的复算结果（给医保办直接看，不让再拿计算器复算）。 */
export interface CaseReconcileIdentity {
  /** 式号。 */
  label: string;
  /** 式子名称。 */
  name: string;
  /** 恒等式全文（已代入本条的数）。 */
  expression: string;
  /** 左端金额（分）。 */
  left_cents: number;
  /** 右端金额（分）。 */
  right_cents: number;
  /** 左 − 右（分，带符号）。 */
  diff_cents: number;
  /** 是否在容差内。 */
  balanced: boolean;
}

/** 勾稽复算（抽屉里的「勾稽四项」与「两式复算」）。 */
export interface CaseReconcile {
  /** 复算状态。 */
  status: 'balanced' | 'unbalanced' | 'undetermined';
  /** 七项恒等式取值（含金额合计）。 */
  items: CasePaymentItem[];
  /** 两式的复算结果（没取全时为空数组）。 */
  identities: CaseReconcileIdentity[];
  /** 不平的式号（空数组 = 都平）。 */
  failed_identities: string[];
  /** 没取到的分项（内部键 + 中文列名）。 */
  missing_items: { key: string; label: string }[];
  /** 中文诊断，逐条列出。 */
  reasons: string[];
  /** 依据条款号。 */
  basis_clauses: string[];
  /** 固定错误码。 */
  error_codes: string[];
}

/** 缺哪个键（孤儿记录专用；不指名等于让人猜）。 */
export interface CaseMissingKey {
  /** 内部字段名。 */
  key: string;
  /** 中文列名（院内说法）。 */
  label: string;
}

/** 一层判定的发现（哪条规则判的、依据哪一条）。 */
export interface CaseFinding {
  /** 规则号。 */
  rule: string;
  /** 该层结论；null = 该层不表态。 */
  verdict: Verdict | null;
  /** 依据条款号（逐条）。 */
  basis_clauses: string[];
  /** 中文理由。 */
  reasons: string[];
  /** 固定错误码。 */
  error_codes: string[];
}

/** 条目详情（读侧给浏览器的形状）。 */
export interface CaseDetail {
  /** 批次号。 */
  batch_no: string;
  /** 条目编号。 */
  case_id: string;
  /** 原文行号（回指交付文件）。 */
  source_line_no: number;
  /** 机构 H 码。 */
  institution_code: string;
  /** 互认项目编码。 */
  project_code: string;
  /** 项目名称。 */
  project_name: string | null;
  /** 居民标识（脱敏）。 */
  patient_ref: string;
  /** 判定时实际使用的互认目录版本。 */
  catalog_version: string;
  /** 四态结论。 */
  verdict: Verdict;
  /** 结论的中文说法。 */
  verdict_label: string;
  /** 依据条款号（逐条保留）。 */
  basis_clauses: string[];
  /** 依据原文摘录。 */
  basis_excerpt: string;
  /** 勾稽复算（四项勾稽值在这里）。 */
  reconcile: CaseReconcile;
  /** 缺哪个键（孤儿记录 / 必填缺失时指名）。 */
  missing_keys: CaseMissingKey[];
  /** 中文理由，逐条列出。 */
  reasons: string[];
  /** 逐层发现。 */
  findings: CaseFinding[];
  /** 固定错误码。 */
  error_codes: string[];
  /** 本次未参与判定的层（如院内侧未取到）。 */
  unevaluated_layers: string[];
  /** 确认状态。 */
  confirmation_status: ConfirmationStatus;
  /** 确认状态的中文说法。 */
  confirmation_status_label: string;
  /**
   * 本条的**双人确认明细**（实时工作台⑤）。
   *
   * `confirmation_status` 只有一个四态词，写不出「谁签了、还差谁签」
   * ——界面上的确认面板要的就是这两样，所以逐条判定结果一并给出。
   */
  confirmation: {
    /** 是否已成立双人确认。 */
    confirmed: boolean;
    /** 已确认的岗位。 */
    confirmed_roles: string[];
    /** 还缺哪个岗位。 */
    missing_roles: string[];
    /** 实际参与的确认人。 */
    approvers: string[];
    /** 没成立的原因（成立时为 null）。 */
    denial_reason: string | null;
    /** 给人看的一句话。 */
    reason_zh: string;
  };
  /** 需要哪两个岗位确认（固定两个：医保办对账岗 / 财务科结算岗）。 */
  required_roles: { role: string; label: string }[];
}

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

/**
 * 抽屉里「勾稽四项」展示的顺序。
 *
 * 左边是式一的左端（金额合计），右边是式一的四项；式二的两项接在后面。
 * 顺序**跟着恒等式走**，不是按字母排——医保办对着屏幕复算时，
 * 顺序与式子一致才不用来回找。
 */
export const CASE_PAYMENT_ITEM_ORDER: readonly ReconcileItemKey[] = [
  'total_amount',
  'fund_payment',
  'supplementary_insurance',
  'medical_aid',
  'personal_burden',
  'other_payment',
  'personal_payment',
];

/** 抽屉里的「勾稽四项」（式一右端那四项）。 */
export const CASE_RECONCILE_FOUR: readonly ReconcileItemKey[] = [
  'fund_payment',
  'supplementary_insurance',
  'medical_aid',
  'personal_burden',
];

/* ------------------------------------------------------------------ *
 * 构造
 * ------------------------------------------------------------------ */

/** 构造条目详情所需的输入。 */
export interface BuildCaseDetailInput {
  /** 批次号。 */
  batchNo: string;
  /** 本条减免记录。 */
  record: WaiverRecord;
  /** 判定内核给出的四态结论。 */
  verdict: VerdictResult;
  /** 核对表行（确认状态与来源行号与它同源）。 */
  ledgerRow: LedgerRow;
  /** 本批的双人确认台账（逐条判定的依据）。 */
  confirmations?: readonly ConfirmationRecord[];
}

/**
 * 构造条目详情。
 *
 * 判定与勾稽**都重新算一遍**，但用的是同一套函数（`judgeRecord` 的结论由
 * 调用方传入、勾稽走 `assessReconcile`）——抽屉里的数与核对表里的数因此
 * 必然一致，不是「看起来一致」。
 */
export function buildCaseDetail(input: BuildCaseDetailInput): CaseDetail {
  const { record, verdict, ledgerRow } = input;

  // 勾稽复算：与判定内核⑤同一个函数、同一份分项。
  // 整块未取到时它给「不可判定 + 指名缺哪几项」，不是「平的」。
  const assessment = assessReconcile({
    payment_breakdown: record.payment_breakdown ?? null,
  });

  // 逐条双人确认判定：与批次级确认状态**同一个函数**
  // （`decideCaseConfirmation`），两处口径不会分家。
  const decision = decideCaseConfirmation(input.confirmations ?? [], record.case_id);

  return {
    batch_no: input.batchNo,
    case_id: record.case_id,
    source_line_no: verdict.source_line_no || record.source_line_no,
    institution_code: record.institution_code ?? '',
    project_code: record.project_code ?? '',
    project_name: record.project_name ?? null,
    patient_ref: record.patient_ref ?? '',
    catalog_version: verdict.catalog_version ?? record.catalog_version ?? '',
    verdict: verdict.verdict,
    verdict_label: VERDICT_LABELS[verdict.verdict],
    basis_clauses: [...verdict.basis_clauses],
    basis_excerpt: verdict.basis_excerpt,
    reconcile: toCaseReconcile(assessment),
    missing_keys: collectMissingKeys(record),
    reasons: [...verdict.reasons],
    findings: verdict.findings.map((finding) => ({
      rule: finding.rule,
      verdict: finding.verdict,
      basis_clauses: [...finding.basis_clauses],
      reasons: [...finding.reasons],
      error_codes: [...finding.error_codes],
    })),
    error_codes: [...verdict.error_codes],
    unevaluated_layers: [...verdict.unevaluated_layers],
    confirmation_status: ledgerRow.confirmation_status,
    confirmation_status_label: CONFIRMATION_STATUS_LABELS_ZH[ledgerRow.confirmation_status],
    confirmation: {
      confirmed: decision.confirmed,
      confirmed_roles: [...decision.confirmed_roles],
      missing_roles: [...decision.missing_roles],
      approvers: [...decision.approvers],
      denial_reason: decision.denial_reason,
      reason_zh: decision.reason_zh,
    },
    required_roles: CONFIRMATION_ROLES.map((role: ConfirmationRole) => ({
      role,
      label: CONFIRMATION_ROLE_LABELS[role],
    })),
  };
}

/**
 * 勾稽复算结果 → 抽屉形状。
 *
 * 分项的取值状态分三档（**缺失 ≠ 零**）：
 *
 *   · `reported`——有值；
 *   · `not_reported`——这一项没报（列在、格子空）；**不给 0**；
 *   · `not_taken`——整块结算支付分项未取到。
 */
export function toCaseReconcile(assessment: ReconcileAssessment): CaseReconcile {
  const missingKeys = new Set(assessment.missing_items.map((item) => item.key));
  // 整块未取到（文件里没有结算清单支付分项区）与「某一项没报」是两回事：
  // 前者勾稽无从复算，后者少报一项。界面上要能分开说。
  const blockNotTaken = assessment.error_code === 'reconcile_breakdown_missing';
  const items: CasePaymentItem[] = CASE_PAYMENT_ITEM_ORDER.map((key) => {
    const spec = RECONCILE_ITEMS.find((item) => item.key === key);
    const value = assessment.values[key];
    const state: PaymentItemState =
      value === null || value === undefined
        ? blockNotTaken
          ? 'not_taken'
          : missingKeys.has(key)
            ? 'not_reported'
            : 'not_taken'
        : 'reported';
    return {
      key,
      label: spec?.label ?? key,
      value_cents: value ?? null,
      text: formatAmountCents(value ?? null),
      state,
      identities: spec?.identities ?? [],
    };
  });

  const identities: CaseReconcileIdentity[] = [];
  for (const identity of [assessment.total_identity, assessment.personal_identity]) {
    if (identity === null) continue;
    identities.push(toCaseIdentity(identity));
  }

  return {
    status: assessment.status,
    items,
    identities,
    failed_identities: [...assessment.failed_identities],
    missing_items: assessment.missing_items.map((item) => ({
      key: item.key as string,
      label: item.label,
    })),
    reasons: [...assessment.reasons],
    basis_clauses: [...assessment.basis_clauses],
    error_codes: [...assessment.error_codes],
  };
}

/** 一条恒等式 → 抽屉形状。 */
function toCaseIdentity(identity: ReconcileIdentityResult): CaseReconcileIdentity {
  return {
    label: identity.label,
    name: identity.name,
    expression: identity.expression,
    left_cents: identity.left_cents,
    right_cents: identity.right_cents,
    diff_cents: identity.diff_cents,
    balanced: identity.balanced,
  };
}

/**
 * 收集「缺哪个键」。
 *
 * 孤儿记录（实体键绑不上）缺哪个键由实体绑定层给（`bindEntity` 的
 * `orphan.missing`）——**指名到中文列名**，医保办看到「缺机构编码」知道
 * 去催平台补哪一列，看到一片空白仍然一头雾水。
 *
 * 结算分项缺哪几项不在这里列——它有结构化的出处（勾稽复算的
 * `missing_items`），抽屉分开摆，免得两套「缺」混在一起看不出是哪一块。
 */
function collectMissingKeys(record: WaiverRecord): CaseMissingKey[] {
  const keys: CaseMissingKey[] = [];
  const binding = bindEntity(record);
  if (binding.orphan !== null) {
    for (const field of binding.orphan.missing) {
      keys.push({
        key: field,
        label: ENTITY_FIELD_LABELS[field as EntityField] ?? field,
      });
    }
  }
  return keys;
}
