/**
 * 判定内核⑧：四态结论汇流（结论 + 依据条款号 + 来源行号 + 互认目录版本）。
 *
 * 前七个判定内核各自只看一层：实体绑定（R8）、目录符合性（R4）、必填（R7）、
 * 第十九条六情形（R3）、应收口径（R1/R2/R2b）、勾稽恒等式（R5）、14 类费用
 * 合计（R6）。它们给出的都是**子结论**——「这一层齐不齐」「这一层平不平」。
 * 一条减免最终是什么结论、依据哪一条、原文第几行，由本文件汇流。
 *
 * 三条纪律：
 *
 *   1. **四态是契约**：一致 / 有差异 / 不可判定 / 命中第十九条，固定词表，
 *      没有自由文本。只有结论没有依据的核对表没法举证——医保办拿着它去和
 *      财务科、平台厂商对话时会立刻退回来。
 *   2. **不可判定不得降级**：任一层判不了，整条就是「不可判定」——不是「一致」，
 *      也不是「有差异」。把判不了的说成一致，等于替医保办做了一笔没人签过的
 *      减免；说成「有差异」更糟，那意味着本院多收了钱，而目录外项目本院
 *      根本没多收。
 *   3. **依据逐条保留**：多层同时命中时取最严重的结论，但**每一条**依据条款号
 *      都留着（不得只留一条）。医保办去平台对账时要能指着条款说「我依的是这
 *      一条，不止这一条」。
 *
 * **结论优先级（与 spec.md 规则表一致）**：
 *
 *   不可判定 > 有差异 > 命中第十九条 > 一致
 *
 * 「有差异」排在「命中第十九条」前面：命中第十九条意味着本院收费合法
 * （应收 = 实际发生费用，不判减免），而「有差异」是本院确实多收了钱——钱
 * 的问题比豁免更可操作，医保办要按差异去追钱。「不可判定」排在最前：判不了
 * 就是判不了，谁也别拿它当结论。
 *
 * **命中第十九条时 R1 不适用**：此时收费本身就是合法的，不能再拿「互认后
 * 不得重复收取检查检验费」去判它多收了——第十九条模块自己已经把「申报减免额
 * 与实际发生费用对不对得上」核过了（对不上时它给的是「有差异」）。
 *
 * 源产品对应机制：固定错误码 + 只增不改的轨迹 + 「缺失 ≠ 零」范式
 * （`github_ref/buzz/crates/buzz-core/src/agent_turn_metric.rs:19-20` 的
 * 「None means the harness did not report them, NOT that the count was zero」、
 * `desktop/src-tauri/src/managed_agents/effective_config/mod.rs:64` 的孤儿
 * 结果）。本文件是这些机制在「一条减免的最终结论」上的落法。
 */
import { toRefuseEvidence, type WaiverRecord } from '../adapters/waiver-record.ts';
import { assessEntity, type EntityKey } from './entity.ts';
import {
  assessCatalogConformity,
  CATALOG_BASIS,
  type CatalogItem,
  type CatalogSnapshot,
} from './catalog.ts';
import {
  assessRequired,
  REQUIRED_BASIS,
  REQUIRED_BASIS_EXCERPT,
  type RequiredBlock,
} from './required.ts';
import { assessRefuse, type RefuseEvidence } from './refuse.ts';
import { assessPayable, type HisChargeLine } from './payable.ts';
import { assessChargeAmounts, assessReconcile, AMOUNTS_BASIS_FIELD } from './reconcile.ts';
import type { ChargeClass } from './charge-classes.ts';

export type { CatalogItem, CatalogSnapshot } from './catalog.ts';

/* ------------------------------------------------------------------ *
 * 四态结论
 * ------------------------------------------------------------------ */

export type Verdict = 'consistent' | 'difference' | 'undetermined' | 'refuse';

export const VERDICT_LABELS: Record<Verdict, string> = {
  consistent: '一致',
  difference: '有差异',
  undetermined: '不可判定',
  refuse: '命中第十九条',
};

/** 结论严重度（数值越大越严重）。汇流时取最严重的一层。 */
export const VERDICT_SEVERITY: Record<Verdict, number> = {
  undetermined: 3,
  difference: 2,
  refuse: 1,
  consistent: 0,
};

/** 结论优先级（从重到轻），供测试与文档引用。 */
export const VERDICT_PRIORITY: readonly Verdict[] = [
  'undetermined',
  'difference',
  'refuse',
  'consistent',
];

/** 规则号（R2b 是 R2 的子口径，同属第二十八条，不另占规则号）。 */
export const VERDICT_RULES = [
  'R1',
  'R2',
  'R2b',
  'R3',
  'R4',
  'R5',
  'R6',
  'R7',
  'R8',
  'R9',
  'R10',
  'R11',
  'R12',
] as const;

export type VerdictRule = (typeof VERDICT_RULES)[number];

/** 汇流守护项的固定错误码（无自由文本）。 */
export const VERDICT_ERROR_CODES = {
  /** 来源行号缺失：判定无法回指原文。 */
  sourceLineMissing: 'verdict_source_line_missing',
  /** 依据条款号缺失：结论无法举证。 */
  basisMissing: 'verdict_basis_missing',
  /** 出现了「医保拒付 / 核减」一类禁列语义（R9）。 */
  forbiddenSemantics: 'verdict_forbidden_semantics',
  /** 某条发现缺依据或缺理由（R11：差异必须显式呈现）。 */
  findingIncomplete: 'verdict_finding_incomplete',
} as const;

export type VerdictErrorCode = (typeof VERDICT_ERROR_CODES)[keyof typeof VERDICT_ERROR_CODES];

/**
 * R9 禁列语义：互认减免**不因互认调减预算**，核对表里不得出现「医保拒付 /
 * 核减 / 扣款 / 追回」一类说法（国卫医发〔2022〕6号 第二十九条）。
 * 出现即按守护项拦下——文本出错比结论出错更难向平台解释。
 */
export const FORBIDDEN_SETTLEMENT_TERMS: readonly string[] = [
  '拒付',
  '核减',
  '扣款',
  '追回',
  '预算调减',
];

/**
 * R10：本产品只采结算清单与收费行字段，**不得用病案首页主诊断校验**。
 * 记录里若带了诊断字段，只登记「不据此判定」，结论与依据一律不受影响。
 */
export const DIAGNOSIS_FIELDS: readonly string[] = [
  'diagnosis',
  'diagnosis_code',
  'diagnosis_name',
  'main_diagnosis',
  '主诊断',
  '诊断编码',
  '诊断名称',
];

/* ------------------------------------------------------------------ *
 * 输入 / 输出
 * ------------------------------------------------------------------ */

export interface VerdictInput {
  /** 本条减免记录（内部统一结构）。 */
  record: WaiverRecord;
  /** 互认目录快照；取不到时本批不可判定（不用当前版本代算）。 */
  catalog: CatalogSnapshot | null;
  /** 院内 HIS 收费明细行；缺省表示本条没有院内收费行。 */
  charges?: HisChargeLine[] | null;
  /** 14 类费用金额（缺项表示该类目**未报**，≠ 0）。 */
  charge_classes?: Partial<Record<ChargeClass, number | null>> | null;
  /** 分类金额合计（分）。 */
  charge_total?: number | null;
  /** 结算支付分项（入站列名 → 分）。 */
  payment_breakdown?: Record<string, number | null> | null;
  /** 第十九条情形码与已留痕证据；缺省表示本条不带情形码。 */
  refuse?: RefuseEvidence | null;
  /** 院内侧是否取到（false = 未取到 → 依赖院内侧的口径降级为不可判定）。 */
  his_side_available?: boolean;
  /** 已声明的院内会诊费合计（分）。 */
  declared_consultation_cents?: number | null;
}

/** 一层判定的发现（可追溯：哪条规则判的、依据哪一条）。 */
export interface VerdictFinding {
  /** 命中的规则号。 */
  rule: VerdictRule;
  /** 本层结论；null = 本层不表态（本条不带情形码 / 该块数据本次未取到）。 */
  verdict: Verdict | null;
  /** 依据条款号（逐条保留）。 */
  basis_clauses: string[];
  /** 中文理由，逐条列出。 */
  reasons: string[];
  /** 固定错误码（模块给出的）。 */
  error_codes: string[];
  /** 依据原文摘录（模块提供了才有）。 */
  basis_excerpt?: string;
}

export interface VerdictResult {
  /** 四态结论。 */
  verdict: Verdict;
  /** 主依据条款号（第一条，核对表单列展示）。 */
  basis_clause: string;
  /** 全部依据条款号（逐条保留、去重、按发现顺序）。 */
  basis_clauses: string[];
  /** 来源行号：这条数据在交付文件里的第几行。 */
  source_line_no: number;
  /** 判定时实际使用的互认目录版本。 */
  catalog_version: string | null;
  /** 中文理由，逐条列出（医保办直接看）。 */
  reasons: string[];
  /** 实体键；绑不上时为 null。 */
  entity_key: EntityKey | null;
  /** 依据原文摘录（有摘录的层拼在一起）。 */
  basis_excerpt: string;
  /** 逐层发现（哪条规则判的、依据哪一条）。 */
  findings: VerdictFinding[];
  /** 命中过的规则号（去重，按发现顺序）。 */
  rules: VerdictRule[];
  /** 本次未参与判定的层（如院内侧未取到 → 勾稽与 14 类合计未核）。 */
  unevaluated_layers: string[];
  /** 固定错误码（守护项触发时）。 */
  error_codes: string[];
}

/* ------------------------------------------------------------------ *
 * 汇流
 * ------------------------------------------------------------------ */

/**
 * 汇流入口：一条减免记录的完整四态结论。
 *
 * 前置三层（实体绑定 → 目录符合性 → 必填）是**闸门**：任一层判不了就短路，
 * 后面几层在缺前置的情况下算不出有意义的口径，硬算只会算出「因为没取到数据
 * 所以不平」这种假差异。
 *
 * 实质层（第十九条 / 应收口径 / 勾稽 / 14 类合计）**各自独立评估**，
 * 最后取最严重的结论，依据条款号逐条保留。
 */
export function judgeRecord(input: VerdictInput): VerdictResult {
  const { record, catalog } = input;
  const findings: VerdictFinding[] = [];
  const unevaluated: string[] = [];
  const errorCodes: string[] = [];

  // 0) 行级挂起：脏行 / 缺列——这一行连口径都不完整。
  if (record.row_status === 'held') {
    findings.push({
      rule: 'R7',
      verdict: 'undetermined',
      basis_clauses: [REQUIRED_BASIS],
      // 依据原文一并给出：这行之所以挂起，正是「必填项没填」，
      // 举证时把填报硬规则原文摆在旁边，不用再翻一次规范。
      basis_excerpt: REQUIRED_BASIS_EXCERPT,
      reasons: [record.held_reason ?? '本行数据不完整（脏行 / 缺列）'],
      error_codes: [],
    });
    return assembleVerdict({ record, findings, unevaluated_layers: unevaluated, error_codes: errorCodes });
  }

  // 1) R8 实体绑定：机构 H 码 × 项目编码 × 目录版本。
  //    键缺 → 孤儿记录并指名缺哪个键；键齐但映射查不到 → 不可判定并指名缺哪条映射。
  const entity = assessEntity(record, catalog);
  if (entity.status !== 'bound') {
    findings.push({
      rule: 'R8',
      verdict: 'undetermined',
      basis_clauses: [...entity.basis_clauses],
      reasons: [...entity.reasons],
      error_codes: [],
    });
    return assembleVerdict({ record, findings, unevaluated_layers: unevaluated, error_codes: errorCodes });
  }
  const key = entity.key as EntityKey;

  // 2) R4 目录符合性：项目须在互认清单内、带 HR 标志、互认范围覆盖本院。
  //    这一层**给不出「有差异」**——目录外项目本院并没有多收钱，判成差异
  //    等于凭空造一笔多收，医保办拿着去平台对账会被当场驳回。
  const catalogAssessment = assessCatalogConformity(
    {
      institution_code: key.institution_code,
      project_code: key.project_code,
      catalog_version: key.catalog_version,
      project_name: record.project_name,
    },
    catalog,
  );
  if (catalogAssessment.status !== 'in_catalog') {
    findings.push({
      rule: 'R4',
      verdict: 'undetermined',
      basis_clauses: [...catalogAssessment.basis_clauses],
      reasons: [...catalogAssessment.reasons],
      error_codes: [],
    });
    return assembleVerdict({
      record,
      entity_key: key,
      catalog_version: catalogAssessment.used_catalog_version,
      findings,
      unevaluated_layers: unevaluated,
      error_codes: errorCodes,
    });
  }
  const item = catalogAssessment.item as CatalogItem;

  // R4 通过：只贡献第十三条（互认标志的定义条款）。
  // 第十五条是「谁维护清单」的义务条款，不是本行结论的依据，不进核对表。
  findings.push({
    rule: 'R4',
    verdict: 'consistent',
    basis_clauses: [CATALOG_BASIS],
    reasons: [...catalogAssessment.reasons],
    error_codes: [],
  });

  // 3) R7 必填非空：缺失 ≠ 零。只校验**本次取到的块**——院内侧与结算侧
  //    这次没取到是取数问题，不是「本院报缺」，两者混为一谈会让结算日白跑一趟。
  const required = assessRequired(
    {
      record: record as unknown as Record<string, unknown>,
      charge_classes: (input.charge_classes ?? null) as Record<string, unknown> | null,
      charge_total: input.charge_total ?? null,
      payment_breakdown: (input.payment_breakdown ?? null) as Record<string, unknown> | null,
    },
    { blocks: requiredBlocks(input) },
  );
  if (required.status === 'missing') {
    findings.push({
      rule: 'R7',
      verdict: 'undetermined',
      basis_clauses: [...required.basis_clauses],
      reasons: [...required.reasons],
      error_codes: [...required.error_codes],
      basis_excerpt: required.basis_excerpt,
    });
    return assembleVerdict({
      record,
      entity_key: key,
      catalog_version: catalogAssessment.used_catalog_version,
      findings,
      unevaluated_layers: unevaluated,
      error_codes: errorCodes,
    });
  }
  // R7 通过：必填校验是**闸门**，不是结论依据，不贡献依据条款号。
  findings.push({
    rule: 'R7',
    verdict: 'consistent',
    basis_clauses: [],
    reasons: [...required.reasons],
    error_codes: [],
  });

  // 4) 实质层：各层独立评估，最后取最严重的结论，依据逐条保留。
  const substantive: VerdictFinding[] = [];

  // 4a) R3 第十九条六情形：情形码 + 已留痕证据齐备才命中。
  //     情形码与留痕证据**优先取调用方显式给的**；没给时从记录自带的两列
  //     里取——第十九条的留痕要件是这条减免自带的证据，平台交付明细里就
  //     有（取数适配层归一进记录了）。取不到证据还硬按第二十八条复算，
  //     等于把「合法的重新检查收费」判成「本院多收了钱」。
  const refuseEvidence = input.refuse ?? toRefuseEvidence(record);
  const refuseAssessment = assessRefuse({
    record,
    refuse: refuseEvidence,
    charges: input.charges ?? null,
    charge_classes: input.charge_classes ?? null,
    his_side_available: input.his_side_available,
  });
  if (refuseAssessment.status !== 'not_applicable') {
    substantive.push({
      rule: 'R3',
      verdict: refuseAssessment.verdict,
      basis_clauses: [...refuseAssessment.basis_clauses],
      reasons: [...refuseAssessment.reasons],
      error_codes: refuseAssessment.error_code ? [refuseAssessment.error_code] : [],
    });
  }

  // 4b) R1 / R2 / R2b 应收口径。
  //     **本条一旦援引了第十九条，这层就不适用**：此时应收 = 实际发生的
  //     医疗服务费用，而不是「原价 × (1 − 目录减免比例)」。
  //     · 命中 → 收费合法，不能再拿「互认后不得重复收取检查检验费」判它多收了；
  //     · 情形成立但证据不齐（判不了）→ 收费到底合不合法还没定，
  //       更不能先判它「多收了检查费」——那样等于把一条待确认的豁免写成差异。
  if (refuseAssessment.status !== 'not_applicable') {
    unevaluated.push(
      `R1/R2/R2b（本条援引第十九条：应收 = 实际发生费用，重复收费口径不适用；第十九条状态 ${refuseAssessment.status}）`,
    );
  } else {
    const payable = assessPayable({
      record,
      waiver_ratio: item.waiver_ratio,
      charges: input.charges ?? null,
      charge_classes: input.charge_classes ?? null,
      declared_consultation_cents: input.declared_consultation_cents ?? null,
      his_side_available: input.his_side_available,
    });
    substantive.push({
      rule: (payable.rule ?? 'R2') as VerdictRule,
      verdict: payable.verdict,
      basis_clauses: [...payable.basis_clauses],
      reasons: [...payable.reasons],
      error_codes: [],
    });
  }

  // 4c) R5 勾稽恒等式：结算侧支付分项没取到 → **本层不表态**，
  //     不是「勾稽通过」（没数据不等于平）。
  if (input.payment_breakdown != null) {
    const reconcile = assessReconcile({
      payment_breakdown: input.payment_breakdown,
      // 「本次没取到」用 `undefined` 表达，**不**折成 `null`——
      // `checkSettlementRequired` 里 `undefined` 表示「这一块不纳入校验」，
      // `null` 表示「这一项在范围内、但没填」。折成 null 会把
      // 「院内侧未取到」说成「结算清单缺金额合计」，凭空判一条不可判定。
      charge_total: input.charge_total,
      charge_classes: input.charge_classes,
    });
    substantive.push({
      rule: 'R5',
      verdict: reconcile.verdict,
      basis_clauses: [...reconcile.basis_clauses],
      reasons: [...reconcile.reasons],
      error_codes: [...reconcile.error_codes],
      basis_excerpt: reconcile.basis_excerpt,
    });
  } else {
    unevaluated.push('R5（结算侧支付分项未取到，勾稽恒等式未核）');
  }

  // 4d) R6 14 类费用合计：14 类或金额合计没取到 → 本层不表态。
  if (input.charge_classes != null || input.charge_total !== undefined) {
    const amounts = assessChargeAmounts({
      charge_classes: input.charge_classes ?? null,
      charge_total: input.charge_total ?? null,
    });
    substantive.push({
      rule: 'R6',
      verdict: amounts.verdict,
      // 通过时只贡献 §1（14 类合计的口径条款）；§3 是必填口径，不重复列。
      basis_clauses:
        amounts.verdict === 'consistent' ? [AMOUNTS_BASIS_FIELD] : [...amounts.basis_clauses],
      reasons: [...amounts.reasons],
      error_codes: [...amounts.error_codes],
      basis_excerpt: amounts.basis_excerpt,
    });
  } else {
    unevaluated.push('R6（院内侧 14 类费用未取到，合计校验未核）');
  }

  findings.push(...substantive);

  // 5) R10 取数口径守卫：记录里带了诊断字段也不据此判定。
  const diagnosisFields = DIAGNOSIS_FIELDS.filter((f) => {
    const raw = (record as unknown as Record<string, unknown>)[f];
    return raw !== undefined && raw !== null && String(raw).trim() !== '';
  });
  if (diagnosisFields.length > 0) {
    findings.push({
      rule: 'R10',
      verdict: null,
      basis_clauses: [],
      reasons: [
        `本条附带诊断字段（${diagnosisFields.join('、')}）：本产品只按结算清单与收费行口径判定，不据此校验`,
      ],
      error_codes: [],
    });
  }

  return assembleVerdict({
    record,
    entity_key: key,
    catalog_version: catalogAssessment.used_catalog_version,
    findings,
    unevaluated_layers: unevaluated,
    error_codes: errorCodes,
  });
}

/**
 * 便捷入口：只有一条减免记录与一份互认目录快照时用。
 *
 * 结算侧与院内侧分项没取到时，相关层按「本层不表态」处理（见
 * `judgeRecord` 的实质层说明），结论仍可给出，但核对表会标明哪些层没核。
 */
export function judge(record: WaiverRecord, catalog: CatalogSnapshot | null): VerdictResult {
  // 结算支付分项跟着记录走：取数适配层带了才参与勾稽（R5）与必填（R7），
  // 没带就是「整块未取到」，本层**不表态**——不按 0 算一遍「平的」。
  return judgeRecord({
    record,
    catalog,
    payment_breakdown: record.payment_breakdown ?? null,
  });
}

/* ------------------------------------------------------------------ *
 * 内部
 * ------------------------------------------------------------------ */

/** 本次取数形态实际拿到的块（没拿到的块不进必填校验）。 */
function requiredBlocks(input: VerdictInput): RequiredBlock[] {
  const blocks: RequiredBlock[] = ['record'];
  if (input.charge_classes != null || input.charge_total !== undefined) blocks.push('charge_amounts');
  if (input.payment_breakdown != null) blocks.push('payment_breakdown');
  return blocks;
}

/**
 * 汇流收口：取最严重结论、逐条保留依据，并跑三条守护项。
 *
 * 守护项一律**保守失败**：触发即降为「不可判定」并记固定错误码，
 * 不用「先写了再说」——核对表是要拿出去举证的，宁可挂起等人补。
 *
 * 这是判定内核⑧对外的**汇流缝**：`judgeRecord` 走它，流程引擎的「差异
 * 分类」步骤也可以直接用它把若干条发现装成一条结论。
 */
export function assembleVerdict(assembly: {
  /** 本条减免记录（来源行号等举证信息取自它）。 */
  record: WaiverRecord;
  /** 实体键（绑不上时为 null）。 */
  entity_key?: EntityKey | null;
  /** 判定时实际使用的互认目录版本。 */
  catalog_version?: string | null;
  /** 各层发现。 */
  findings: VerdictFinding[];
  /** 本次未参与判定的层。 */
  unevaluated_layers?: string[];
  /** 已在别处记下的固定错误码。 */
  error_codes?: string[];
}): VerdictResult {
  const record = assembly.record;
  const entityKey = assembly.entity_key ?? null;
  const catalogVersion = assembly.catalog_version ?? null;
  const findings = assembly.findings;
  const unevaluated = assembly.unevaluated_layers ?? [];
  const errorCodes: string[] = [...(assembly.error_codes ?? [])];

  let verdict: Verdict = 'consistent';
  for (const f of findings) {
    if (f.verdict === null) continue;
    if (VERDICT_SEVERITY[f.verdict] > VERDICT_SEVERITY[verdict]) verdict = f.verdict;
  }

  // **主导发现**：决定本条结论的那一层。依据条款号按它优先排——
  // 「有差异」行要一眼看到差在哪一条上，而不是看到前置闸门的那一条。
  const governing = pickGoverning(findings);

  const basisClauses: string[] = [];
  const reasons: string[] = [];
  const ordered = governing ? [governing, ...findings.filter((f) => f !== governing)] : findings;
  for (const f of ordered) {
    for (const clause of f.basis_clauses) if (!basisClauses.includes(clause)) basisClauses.push(clause);
    for (const reason of f.reasons) if (!reasons.includes(reason)) reasons.push(reason);
  }

  // R12：来源行号与依据条款号必须齐备——没有出处，结论没法举证。
  if (!Number.isInteger(record.source_line_no) || record.source_line_no <= 0) {
    verdict = 'undetermined';
    errorCodes.push(VERDICT_ERROR_CODES.sourceLineMissing);
    reasons.push('来源行号缺失：本条判定无法回指原文行，按举证要求判不可判定');
    if (!basisClauses.includes(REQUIRED_BASIS)) basisClauses.push(REQUIRED_BASIS);
  }
  if (basisClauses.length === 0) {
    verdict = 'undetermined';
    errorCodes.push(VERDICT_ERROR_CODES.basisMissing);
    reasons.push('依据条款号缺失：结论无法举证，按举证要求判不可判定');
  }

  // R11：差异与不可判定必须显式呈现——每一条发现都要带依据和理由，
  // 不做抹平（国卫医发〔2022〕6号 第三十二条 / 第三十四条）。
  for (const f of findings) {
    if (f.verdict === null || f.verdict === 'consistent') continue;
    if (f.basis_clauses.length === 0 || f.reasons.length === 0) {
      verdict = 'undetermined';
      errorCodes.push(VERDICT_ERROR_CODES.findingIncomplete);
      reasons.push(
        `发现项 ${f.rule} 缺依据或缺理由：差异与不可判定必须显式呈现，不做抹平`,
      );
      break;
    }
  }

  // R9：核对表里不得出现「医保拒付 / 核减」一类禁列语义。
  //    命中即**屏蔽**掉原话再挂起——守护理由本身也不能把禁列词写进核对表。
  const forbidden = FORBIDDEN_SETTLEMENT_TERMS.filter((term) =>
    [...reasons, ...basisClauses].some((text) => text.includes(term)),
  );
  if (forbidden.length > 0) {
    verdict = 'undetermined';
    errorCodes.push(VERDICT_ERROR_CODES.forbiddenSemantics);
    for (let i = 0; i < reasons.length; i += 1) {
      let masked = reasons[i];
      for (const term of forbidden) masked = masked.split(term).join('▮');
      reasons[i] = masked;
    }
    reasons.push(
      `检出禁列语义（医保侧削减待遇一类，共 ${forbidden.length} 处，已屏蔽原话）：互认减免不因互认调减预算，核对表不得出现这类说法`,
    );
  }

  const excerpts = [...new Set(findings.map((f) => f.basis_excerpt ?? '').filter((t) => t !== ''))];

  return {
    verdict,
    basis_clause: governing?.basis_clauses[0] ?? basisClauses[0] ?? '',
    basis_clauses: basisClauses,
    source_line_no: record.source_line_no,
    catalog_version: catalogVersion,
    reasons,
    entity_key: entityKey,
    basis_excerpt: excerpts.join('\n'),
    findings,
    rules: [...new Set(findings.map((f) => f.rule))],
    unevaluated_layers: unevaluated,
    error_codes: errorCodes,
  };
}

/** 实质层（真正在算口径的层）优先于闸门层。 */
const SUBSTANTIVE_RULES: ReadonlySet<VerdictRule> = new Set<VerdictRule>([
  'R3',
  'R1',
  'R2',
  'R2b',
  'R5',
  'R6',
]);

/**
 * 挑出**主导发现**：决定本条结论的那一层。
 *
 * 排序口径：
 *   1. 严重度高的优先（不可判定 > 有差异 > 命中第十九条 > 一致）；
 *   2. 同严重度时**实质层优先于闸门层**——「有差异」行要看到的是差在哪条
 *      口径上，不是「项目带 HR 标志」那种前置条件；
 *   3. 再同则按发现顺序（排序稳定）。
 */
function pickGoverning(findings: VerdictFinding[]): VerdictFinding | null {
  if (findings.length === 0) return null;
  const sorted = [...findings].sort((a, b) => {
    const sa = a.verdict === null ? -1 : VERDICT_SEVERITY[a.verdict];
    const sb = b.verdict === null ? -1 : VERDICT_SEVERITY[b.verdict];
    if (sa !== sb) return sb - sa;
    const ga = SUBSTANTIVE_RULES.has(a.rule) ? 0 : 1;
    const gb = SUBSTANTIVE_RULES.has(b.rule) ? 0 : 1;
    if (ga !== gb) return ga - gb;
    return 0;
  });
  return sorted[0];
}
