/**
 * 判定内核⑦：必填非空与「缺失 ≠ 零」（R7）。
 *
 * 依据：`domain/dictionaries/医保结算清单字段规范.md` §3 填报硬规则 3——
 *
 * > 有则必填，无则空项；所有项目均为必填数据指标。
 *
 * 这条规则落到判定上只有一句话：**必填项为空 ⇒ 不可判定**，绝不按 0 参与勾稽。
 *
 * 为什么「按 0 补齐」是最危险的一种处理：结算清单的「金额合计」是平台直接拿来
 * 算钱的那一栏，各分项是它的明细。某一分项没报时，若按 0 补齐，两边看起来恰好
 * 相等，勾稽「通过」——**报缺被当成合规**，一笔口径对不上的单子就这么过了系统。
 * 医保办在核对表上看到的还是一行「一致」，等到平台按合计收钱时才发现对不上，
 * 退回来重走一遍结算流程。
 *
 * 本模块把「缺失 ≠ 零」抽成一个**可复用的判据原语**供全判定内核共用：
 *   · `classifyAmount(x)` 把取值分成四种状态——missing / zero / present / invalid；
 *   · `zero`（这一项确实报了 0）与 `missing`（这一项没报）**严格分开**；
 *   · 金额类取值只要不是 `present` 或 `zero`，一律走 missing 分支，绝不按 0 补齐。
 *
 * 与源产品的关系（据实记录，不夸大）：源仓库里没有「互认减免结算」这件事
 * （见 spec.md → 开源对照，本条记为**新建**）。借过来的是源产品
 * `buzz/crates/buzz-core/src/agent_turn_metric.rs` 的**「缺失 ≠ 零」范式**——源码注释
 * 写得很直白：「None means the harness did not report them, NOT that the count was zero」。
 * 在这里它就是判错减免的防线：金额分项缺失若按 0 参与勾稽，缺报的分项会伪装成
 * 「勾稽通过」。
 *
 * 本模块提供**两套字段表**（这是医保办排查问题的两条路径，缺一不可）：
 *   · **入站 xlsx 交付文件口径**（`INBOUND_REQUIRED_FIELDS`）：区域平台下发的减免
 *     明细里哪些格必须填。缺格是**文件口径**问题，医保办该去催平台重发。
 *   · **出站结算清单必填口径**（`OUTBOUND_REQUIRED_FIELDS`）：本产品报送区域平台时
 *     哪些结算清单数据指标必须齐。缺项是**本条单据**问题，医保办该去催院内补数据。
 *
 * 另有一个容易踩的坑，这里一并挡住：**依据条款号不是入站必填项**。
 * `basis_clause` 是判定内核⑧回填的**产物**，入站记录里它必然为空；若把它列进必填
 * 口径，每一条都会被判「缺依据」，产品直接瘫掉。R7 只管**输入侧**的必填。
 */
import {
  CHARGE_CLASSES,
  CHARGE_CLASS_LABELS,
  resolveChargeClassKey,
  type ChargeClass,
} from './charge-classes.ts';
import {
  RECONCILE_ITEMS,
  buildReconcileAliasIndex,
  normalizeReconcileKey,
  type ReconcileItemKey,
} from './payment-items.ts';

/* ------------------------------------------------------------------ *
 * 依据条款号
 * ------------------------------------------------------------------ */

/** 依据一：填报硬规则 3「有则必填，无则空项；所有项目均为必填数据指标」。 */
export const REQUIRED_BASIS = '医保结算清单字段规范 §3';
/** 依据二：医疗收费信息 98 项（14 类费用与金额合计的字段口径）。 */
export const REQUIRED_BASIS_FIELD = '医保结算清单字段规范 §1';
/** 本模块用到的全部依据。 */
export const REQUIRED_BASIS_CLAUSES: readonly string[] = [REQUIRED_BASIS, REQUIRED_BASIS_FIELD];

/** 依据原文摘录（照录，不作概括）。 */
export const REQUIRED_BASIS_EXCERPT =
  '有则必填，无则空项；所有项目均为必填数据指标。';

/** 依据出处说明（供第三方回指）。 */
export const REQUIRED_BASIS_SOURCE_NOTE =
  'domain/dictionaries/医保结算清单字段规范.md §3 填报硬规则 3（官方填写规范照抄级口径）；§1 医疗收费信息 98 项';

/* ------------------------------------------------------------------ *
 * 固定错误码词表
 * ------------------------------------------------------------------ */

/**
 * 本模块的固定错误码词表。
 *
 * 码是**稳定的分类**（供下游统计与工单归类），中文诊断（`reasons`）是给人看的。
 * 两段分开，与源产品 `WorkflowError::code()` 的做法一致。
 */
export const REQUIRED_ERROR_CODES = {
  /** 整块未取到（结算分项区 / 收费信息区整块没拿到）。 */
  blockMissing: 'required_block_missing',
  /** 必填项未填报（含金额缺失——缺失 ≠ 零）。 */
  fieldMissing: 'required_field_missing',
  /** 取值非法（金额未解析为数值、非空但不可用）。 */
  valueInvalid: 'required_value_invalid',
} as const;

export type RequiredErrorCode = (typeof REQUIRED_ERROR_CODES)[keyof typeof REQUIRED_ERROR_CODES];

/** 全部错误码（穷举用；新增须同步改这里）。 */
export const REQUIRED_ERROR_CODE_VALUES: readonly RequiredErrorCode[] =
  Object.values(REQUIRED_ERROR_CODES);

/* ------------------------------------------------------------------ *
 * 「缺失 ≠ 零」判据原语
 * ------------------------------------------------------------------ */

/** 金额类取值的四种状态。 */
export type AmountState =
  /** 没报（null / undefined / 空文本）——**不等于 0**。 */
  | 'missing'
  /** 报了，且就是 0——这是**真实的 0**，参与勾稽。 */
  | 'zero'
  /** 报了，且非 0。 */
  | 'present'
  /** 取值非法（未解析为数值、非有限数、类型不对）——不等于 0，也不可用。 */
  | 'invalid';

/** 文本类取值的两种状态。 */
export type TextState = 'missing' | 'present' | 'invalid';

/**
 * 金额取值的四态判定（**「缺失 ≠ 零」的原语**）。
 *
 * 这一处是整个判定内核的防线：调用方拿到 `missing` 就必须走「不可判定」分支，
 * **不得**把它折成 0 继续算。`zero` 与 `present` 才能参与勾稽求和。
 *
 * 字符串金额一律判 `invalid` 而不是 `present`：入站适配层负责把文本解析成「分」
 * （`parseAmountToCents`），规则层看到字符串说明**没解析过**，此时按 0 参与勾稽
 * 就是把「没读懂」当成「这一项是 0」——与按 0 补齐是同一类错误。
 */
export function classifyAmount(value: unknown): AmountState {
  if (value === null || value === undefined) return 'missing';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'invalid';
    return value === 0 ? 'zero' : 'present';
  }
  if (typeof value === 'string') {
    return value.trim() === '' ? 'missing' : 'invalid';
  }
  return 'invalid';
}

/** 文本取值的判定（空串与空值都算缺失）。 */
export function classifyText(value: unknown): TextState {
  if (value === null || value === undefined) return 'missing';
  if (typeof value === 'string') return value.trim() === '' ? 'missing' : 'present';
  if (typeof value === 'number' && !Number.isFinite(value)) return 'invalid';
  return 'present';
}

/** 金额是否**缺失**（没报）。注意：`0` 不是缺失。 */
export function isMissingAmountValue(value: unknown): boolean {
  return classifyAmount(value) === 'missing';
}

/** 金额是否是**真实的 0**（报了，且就是 0）。注意：`null` 不是 0。 */
export function isZeroAmountValue(value: unknown): boolean {
  return classifyAmount(value) === 'zero';
}

/**
 * 金额取值是否**可以参与勾稽**（缺失与非法都不行）。
 *
 * 只有 `present` 与 `zero` 算数。这一个函数就是「缺失 ≠ 零」的落地点：
 * 求和、比较之前先问它一句。
 */
export function isUsableAmount(value: unknown): boolean {
  const state = classifyAmount(value);
  return state === 'present' || state === 'zero';
}

/* ------------------------------------------------------------------ *
 * 字段表（两套口径）
 * ------------------------------------------------------------------ */

/** 字段的取值类型。 */
export type FieldKind = 'text' | 'amount';

/** 字段所在的块。 */
export type RequiredBlock = 'record' | 'charge_amounts' | 'payment_breakdown';

/** 字段表名。 */
export type RequiredTableName = 'inbound' | 'outbound';

export interface RequiredFieldSpec {
  /** 内部字段名（取值从这里读）。 */
  key: string;
  /** 结算清单口径的中文名（指名与报错用）。 */
  label: string;
  /** 取值类型。 */
  kind: FieldKind;
  /** 所属字段表。 */
  table: RequiredTableName;
  /** 取值所在的块。 */
  block: RequiredBlock;
  /** 取值来源说明（核对表与报错里显示用）。 */
  source: string;
}

/**
 * 入站 xlsx 交付文件口径的必填项（区域平台下发的减免明细）。
 *
 * 这一套对应「文件缺格」：某个格子没填，医保办该去催平台重发这一批，
 * 而不是去查本院系统。
 *
 * `column` 是入站列名（与适配层的列名别名表对应），`key` 是内部字段名——
 * 两者的差别只有一处：入站叫「收费金额」，内部叫 `payable_amount`。
 */
export interface InboundFieldSpec extends RequiredFieldSpec {
  /** 入站列名（内部字段名之外的交付文件叫法）。 */
  column: string;
}

export const INBOUND_REQUIRED_FIELDS: readonly InboundFieldSpec[] = [
  {
    key: 'batch_no',
    column: '批次号',
    label: '批次号',
    kind: 'text',
    table: 'inbound',
    block: 'record',
    source: '入站列「批次号」',
  },
  {
    key: 'project_code',
    column: '项目编码',
    label: '项目编码',
    kind: 'text',
    table: 'inbound',
    block: 'record',
    source: '入站列「项目编码」',
  },
  {
    key: 'institution_code',
    column: '机构编码',
    label: '医疗机构代码',
    kind: 'text',
    table: 'inbound',
    block: 'record',
    source: '入站列「机构编码」',
  },
  {
    key: 'catalog_version',
    column: '互认目录版本',
    label: '互认目录版本',
    kind: 'text',
    table: 'inbound',
    block: 'record',
    source: '入站列「互认目录版本」',
  },
  {
    key: 'original_amount',
    column: '原价',
    label: '目录原价',
    kind: 'amount',
    table: 'inbound',
    block: 'record',
    source: '入站列「原价」',
  },
  {
    key: 'waiver_amount',
    column: '减免金额',
    label: '本院减免金额',
    kind: 'amount',
    table: 'inbound',
    block: 'record',
    source: '入站列「减免金额」',
  },
  {
    key: 'payable_amount',
    column: '收费金额',
    label: '本院实收金额',
    kind: 'amount',
    table: 'inbound',
    block: 'record',
    source: '入站列「收费金额」（内部字段 payable_amount）',
  },
];

/**
 * 出站结算清单必填口径的数据指标（本报送口径）。
 *
 * 分三块，与结算清单的分区口径对齐：
 *   · 基本信息侧（block = record）：清单流水号 / 结算批次号 / 医疗机构代码 /
 *     互认项目编码 / 参保人标识 / 互认目录版本 / 目录原价 / 本院减免金额 / 本院实收金额；
 *   · 医疗收费信息侧（block = charge_amounts）：金额合计 + 14 类费用；
 *   · 支付分项（block = payment_breakdown）：医保统筹基金支付 / 补充医疗保险支付 /
 *     医疗救助支付 / 个人负担 / 其他支付 / 个人支付 / 金额合计。
 *
 * **不含依据条款号**：`basis_clause` 是判定内核⑧回填的产物，入站必然为空，
 * 列进必填口径会让每一条都判缺依据。
 */
export const OUTBOUND_REQUIRED_FIELDS: readonly RequiredFieldSpec[] = [
  {
    key: 'case_id',
    label: '清单流水号',
    kind: 'text',
    table: 'outbound',
    block: 'record',
    source: '本条唯一标识（按来源行号生成）',
  },
  {
    key: 'batch_no',
    label: '结算批次号',
    kind: 'text',
    table: 'outbound',
    block: 'record',
    source: '出站报文 body.batch_no',
  },
  {
    key: 'institution_code',
    label: '医疗机构代码',
    kind: 'text',
    table: 'outbound',
    block: 'record',
    source: '定点医疗机构 H 码（医保发〔2019〕55号 附件）',
  },
  {
    key: 'project_code',
    label: '互认项目编码',
    kind: 'text',
    table: 'outbound',
    block: 'record',
    source: '互认目录版本下的目录项目编码',
  },
  {
    key: 'patient_ref',
    label: '参保人标识',
    kind: 'text',
    table: 'outbound',
    block: 'record',
    source: '脱敏参保人标识',
  },
  {
    key: 'catalog_version',
    label: '互认目录版本',
    kind: 'text',
    table: 'outbound',
    block: 'record',
    source: '出站报文 body.catalog_version',
  },
  {
    key: 'original_amount',
    label: '目录原价',
    kind: 'amount',
    table: 'outbound',
    block: 'record',
    source: '出站报文 items[].original_amount',
  },
  {
    key: 'waiver_amount',
    label: '本院减免金额',
    kind: 'amount',
    table: 'outbound',
    block: 'record',
    source: '出站报文 items[].waiver_amount',
  },
  {
    key: 'payable_amount',
    label: '本院实收金额',
    kind: 'amount',
    table: 'outbound',
    block: 'record',
    source: '出站报文 items[].payable_amount',
  },
  {
    key: 'charge_total',
    label: '金额合计',
    kind: 'amount',
    table: 'outbound',
    block: 'charge_amounts',
    source: '结算清单 医疗收费信息 · 金额合计',
  },
  ...CHARGE_CLASSES.map(
    (cls): RequiredFieldSpec => ({
      key: cls,
      label: CHARGE_CLASS_LABELS[cls as ChargeClass],
      kind: 'amount',
      table: 'outbound',
      block: 'charge_amounts',
      source: `结算清单 医疗收费信息 · 14 类费用之「${CHARGE_CLASS_LABELS[cls as ChargeClass]}」`,
    }),
  ),
  ...RECONCILE_ITEMS.map(
    (item): RequiredFieldSpec => ({
      key: item.key,
      label: item.label,
      kind: 'amount',
      table: 'outbound',
      block: 'payment_breakdown',
      source: `结算清单 支付分项 · ${item.label}`,
    }),
  ),
];

/**
 * 入站列名口径（适配层的内部字段名）→ 本模块的内部字段名。
 *
 * 整张表只差一处：入站叫「收费金额 / charged_amount」，内部叫 `payable_amount`。
 * 这一处改名写在同一处，免得两处各记一次、后来又记岔。
 */
export const INBOUND_COLUMN_KEY_MAP: Record<string, string> = {
  batch_no: 'batch_no',
  project_code: 'project_code',
  institution_code: 'institution_code',
  catalog_version: 'catalog_version',
  original_amount: 'original_amount',
  waiver_amount: 'waiver_amount',
  charged_amount: 'payable_amount',
};

/* ------------------------------------------------------------------ *
 * 校验器
 * ------------------------------------------------------------------ */

/** 缺失 / 非法的字段（指名用）。 */
export interface MissingField {
  /** 内部字段名。 */
  key: string;
  /** 结算清单口径中文名。 */
  label: string;
  /** 取值类型。 */
  kind: FieldKind;
  /** 字段状态：未填报 / 取值非法。 */
  state: 'missing' | 'invalid';
  /** 取值所在的块。 */
  block: RequiredBlock;
  /** 该字段的取值来源说明。 */
  source: string;
  /** 命中的字段表（同一字段可能两表都缺）。 */
  tables: RequiredTableName[];
}

export interface RequiredCheckResult {
  /** 是否齐全。 */
  ok: boolean;
  /** 字段表名。 */
  table: RequiredTableName;
  /** 缺失 / 非法的字段。 */
  missing: MissingField[];
  /** 齐全的字段（内部字段名）。 */
  present: string[];
  /** 整块未取到的块（块内每一项都缺；空数组 = 没有整块缺失）。 */
  blocks_missing: string[];
}

/** 校验器的输入（三块 + 记录）。 */
/**
 * 必填校验的「纳入范围」。
 *
 * 缺省 = 三块全纳入（记录侧 / 医疗收费信息侧 / 结算支付分项侧）。
 *
 * **只纳入部分块时，没纳入的块不算缺失**——「院内侧与结算侧这次没取到」
 * 是取数问题，不是「本院报缺」，两者混为一谈会让结算日白跑一趟去补
 * 并不存在的字段。判定内核⑧（汇流）按本次取数形态实际拿到的块来调用。
 */
export interface RequiredOptions {
  /** 纳入校验的块；缺省 = 全部三块。 */
  blocks?: readonly RequiredBlock[];
}

export interface RequiredInput {
  /** 入站记录（内部字段名 → 取值）。 */
  record?: Record<string, unknown> | null;
  /** 14 类费用金额（类目名或别名 → 取值，单位：分）。 */
  charge_classes?: Record<string, unknown> | null;
  /** 分类金额合计（分）。 */
  charge_total?: number | null;
  /** 结算支付分项（入站列名 → 取值，单位：分）。 */
  payment_breakdown?: Record<string, unknown> | null;
}

/** 从记录块里取值。 */
function readRecordValue(record: Record<string, unknown> | null | undefined, key: string): unknown {
  if (!record || typeof record !== 'object') return undefined;
  return record[key];
}

/**
 * 从 14 类费用块里取值（按类目名或别名归一）。
 *
 * 别名表来自 `charge-classes.ts`（判定内核⑥ 的单一真源），出站报文、导出表与
 * 判定内核三边认的是同一套名字，这里不再另写一份。
 */
function readChargeClassValue(
  raw: Record<string, unknown> | null | undefined,
  cls: ChargeClass,
): unknown {
  if (!raw || typeof raw !== 'object') return undefined;
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    if (resolveChargeClassKey(rawKey) === cls) return rawValue;
  }
  return undefined;
}

/**
 * 从支付分项块里取值（按内部键或入站列名别名归一）。
 *
 * 别名表来自 `payment-items.ts`（结算分项的单一真源）：结算清单叫「医保统筹基金支付」，
 * 平台导出可能叫「统筹基金支付」，厂商接口更可能直接吐英文键——三种都得认。
 */
function readPaymentItemValue(
  raw: Record<string, unknown> | null | undefined,
  key: ReconcileItemKey,
): unknown {
  if (!raw || typeof raw !== 'object') return undefined;
  if (key in raw) return raw[key];
  const index = buildReconcileAliasIndex();
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    if (index.get(normalizeReconcileKey(rawKey)) === key) return rawValue;
  }
  return undefined;
}

/** 读某个字段的取值。 */
function readFieldValue(spec: RequiredFieldSpec, input: RequiredInput): unknown {
  switch (spec.block) {
    case 'record':
      return readRecordValue(input.record, spec.key);
    case 'charge_amounts':
      if (spec.key === 'charge_total') {
        return input.charge_total === undefined ? undefined : input.charge_total;
      }
      return readChargeClassValue(input.charge_classes, spec.key as ChargeClass);
    case 'payment_breakdown':
      return readPaymentItemValue(input.payment_breakdown, spec.key as ReconcileItemKey);
    default:
      return undefined;
  }
}

/**
 * 校验一张字段表的必填口径，返回缺哪个字段。
 *
 * 三条纪律：
 *   1. **缺失 ≠ 零**：金额项取不到 → `missing`（不是 0）；
 *   2. **非法 ≠ 缺失但同样不可用**：取值未解析为数值 → `invalid`，同样判不可判定；
 *   3. **整块没取到 → 整块指名**：不逐项列十几条缺失，只说「这一块没拿到」。
 */
export function checkRequiredFields(
  fields: readonly RequiredFieldSpec[],
  input: RequiredInput,
): RequiredCheckResult {
  const missing: MissingField[] = [];
  const present: string[] = [];
  const missingByBlock = new Map<string, number>();
  const totalByBlock = new Map<string, number>();

  for (const spec of fields) {
    totalByBlock.set(spec.block, (totalByBlock.get(spec.block) ?? 0) + 1);
    const raw = readFieldValue(spec, input);
    const state: AmountState | TextState =
      spec.kind === 'amount' ? classifyAmount(raw) : classifyText(raw);

    if (state === 'missing' || state === 'invalid') {
      missingByBlock.set(spec.block, (missingByBlock.get(spec.block) ?? 0) + 1);
      missing.push({
        key: spec.key,
        label: spec.label,
        kind: spec.kind,
        state: state === 'invalid' ? 'invalid' : 'missing',
        block: spec.block,
        source: spec.source,
        tables: [spec.table],
      });
      continue;
    }
    present.push(spec.key);
  }

  // 整块未取到：块内每一项都缺才算「整块没拿到」（缺一项只是那一项没填）。
  const blocksMissing: string[] = [];
  for (const [block, total] of totalByBlock) {
    if (total > 0 && (missingByBlock.get(block) ?? 0) === total) blocksMissing.push(block);
  }

  return {
    ok: missing.length === 0,
    table: fields.length > 0 ? fields[0].table : 'outbound',
    missing,
    present,
    blocks_missing: blocksMissing,
  };
}

/* ------------------------------------------------------------------ *
 * 判定
 * ------------------------------------------------------------------ */

export type RequiredStatus = 'complete' | 'missing';

export const REQUIRED_STATUSES: readonly RequiredStatus[] = ['complete', 'missing'];

export interface RequiredAssessment {
  status: RequiredStatus;
  /** 四态结论：本模块只给得出这两种（「一致」= 必填口径齐全）。 */
  verdict: 'consistent' | 'undetermined';
  /** 命中的规则号（R7）。 */
  rule: 'R7' | null;
  /** 中文诊断，逐条列出。 */
  reasons: string[];
  /** 依据条款号（逐条保留）。 */
  basis_clauses: string[];
  /** 依据原文摘录。 */
  basis_excerpt: string;
  /** 固定错误码（无则 null）。 */
  error_code: RequiredErrorCode | null;
  /** 全部固定错误码。 */
  error_codes: RequiredErrorCode[];
  /** 合并后的缺失字段（按内部字段名去重，两表同缺时合并为一条）。 */
  missing: MissingField[];
  /** 入站交付文件口径的校验结果。 */
  inbound: RequiredCheckResult;
  /** 出站结算清单必填口径的校验结果。 */
  outbound: RequiredCheckResult;
}

/** 合并两张表的缺失清单（按内部字段名去重）。 */
function mergeMissing(
  inbound: RequiredCheckResult,
  outbound: RequiredCheckResult,
): MissingField[] {
  const merged = new Map<string, MissingField>();
  for (const item of [...inbound.missing, ...outbound.missing]) {
    const table = item.tables[0];
    const existing = merged.get(item.key);
    if (existing) {
      if (!existing.tables.includes(table)) existing.tables.push(table);
      // 出站（报送口径）是更权威的中文叫法，优先采用。
      if (table === 'outbound') {
        existing.label = item.label;
        existing.source = item.source;
      }
      continue;
    }
    merged.set(item.key, { ...item, tables: [table] });
  }
  return [...merged.values()];
}

/** 缺失字段的依据条款号（记录侧 §3；收费信息侧与支付分项侧 §3 + §1）。 */
function basisForMissing(item: MissingField): string[] {
  const spec =
    OUTBOUND_REQUIRED_FIELDS.find((f) => f.key === item.key) ??
    INBOUND_REQUIRED_FIELDS.find((f) => f.key === item.key);
  if (!spec) return [REQUIRED_BASIS];
  if (spec.block === 'record') return [REQUIRED_BASIS];
  return [REQUIRED_BASIS, REQUIRED_BASIS_FIELD];
}

/**
 * R7：必填非空（缺失 ≠ 零）。
 *
 * 判定顺序：先查两套字段表 → 有缺失即判「不可判定」并**逐项指名缺哪个字段**；
 * 全齐才判「一致（必填口径齐全）」。
 *
 * 注意这里的「一致」是**子结论**：必填齐全不等于这条减免最终一致（它可能栽在
 * 目录符合性、应收口径或勾稽恒等式上）。整条记录的四态结论由判定内核⑧汇流。
 */
export function assessRequired(
  input: RequiredInput,
  options: RequiredOptions = {},
): RequiredAssessment {
  // 纳入范围：缺省三块全纳入；指定 blocks 时只校验这些块（没纳入的块不算缺失）。
  const scope = options.blocks;
  const inboundFields = scope
    ? INBOUND_REQUIRED_FIELDS.filter((f) => scope.includes(f.block))
    : INBOUND_REQUIRED_FIELDS;
  const outboundFields = scope
    ? OUTBOUND_REQUIRED_FIELDS.filter((f) => scope.includes(f.block))
    : OUTBOUND_REQUIRED_FIELDS;
  const inbound = checkRequiredFields(inboundFields, input);
  const outbound = checkRequiredFields(outboundFields, input);
  const missing = mergeMissing(inbound, outbound);

  if (missing.length === 0) {
    return {
      status: 'complete',
      verdict: 'consistent',
      rule: null,
      reasons: [
        `必填口径齐全：入站交付文件 ${inbound.present.length} 项、出站结算清单 ${outbound.present.length} 项均已填报（缺失不等于 0 的口径下无空项）`,
      ],
      basis_clauses: [REQUIRED_BASIS],
      basis_excerpt: REQUIRED_BASIS_EXCERPT,
      error_code: null,
      error_codes: [],
      missing: [],
      inbound,
      outbound,
    };
  }

  const reasons: string[] = [];
  const errorCodes: RequiredErrorCode[] = [];
  const basisClauses: string[] = [];

  for (const item of missing) {
    const bases = basisForMissing(item);
    for (const clause of bases) if (!basisClauses.includes(clause)) basisClauses.push(clause);

    if (item.state === 'invalid') {
      errorCodes.push(REQUIRED_ERROR_CODES.valueInvalid);
      reasons.push(
        `必填项取值非法：${item.label}（${item.source}）——取值未解析为可用数值，不得按 0 参与勾稽`,
      );
      continue;
    }

    const code =
      item.kind === 'amount'
        ? REQUIRED_ERROR_CODES.fieldMissing
        : REQUIRED_ERROR_CODES.fieldMissing;
    errorCodes.push(code);
    reasons.push(
      item.kind === 'amount'
        ? `必填金额缺失：${item.label}（${item.source}）——缺失不等于 0，不参与勾稽与合计校验`
        : `必填项未填报：${item.label}（${item.source}）`,
    );
  }

  // 整块未取到：把逐条缺失收成一条块级说明，免得医保办看到十几行同因缺失。
  const blocks = new Set<string>([...inbound.blocks_missing, ...outbound.blocks_missing]);
  if (blocks.size > 0) {
    errorCodes.unshift(REQUIRED_ERROR_CODES.blockMissing);
    const names = [...blocks]
      .map((b) =>
        b === 'record'
          ? '记录侧'
          : b === 'charge_amounts'
            ? '医疗收费信息侧（金额合计与 14 类费用）'
            : '结算支付分项侧',
      )
      .join('、');
    reasons.unshift(`结算清单必填块整块未取到：${names}——缺失不等于 0，不得按 0 补齐后判平`);
  }

  return {
    status: 'missing',
    verdict: 'undetermined',
    rule: 'R7',
    reasons,
    basis_clauses: basisClauses,
    basis_excerpt: REQUIRED_BASIS_EXCERPT,
    error_code: errorCodes[0] ?? REQUIRED_ERROR_CODES.fieldMissing,
    error_codes: errorCodes,
    missing,
    inbound,
    outbound,
  };
}

/** 供调试用：必填校验结果的单行摘要。 */
export function summarizeRequired(assessment: RequiredAssessment): string {
  const code = assessment.error_code ? `[${assessment.error_code}]` : '';
  return `${code}[${assessment.status}] ${assessment.reasons.join('；')}`;
}

/**
 * 只校验**结算清单侧**的必填块（医疗收费信息侧 / 支付分项侧；记录侧不在此列）。
 *
 * 给 R5（勾稽恒等式）当闸门用：字段缺失时勾稽整体判不可判定，**不得**输出
 * 「勾稽通过」。传 `undefined` 的块表示本次不纳入校验（例如院内侧未取到，
 * 由应收口径模块按「院内侧未取到」降级处理，不在这里重复报缺失）。
 *
 * 「整块未取到」只在**整块都纳入了本次校验**时才成立：只校验了金额合计、
 * 却报「医疗收费信息侧整块没拿到」是冤枉数据源。
 */
export function checkSettlementRequired(input: {
  charge_total?: number | null;
  charge_classes?: Record<string, unknown> | null;
  payment_breakdown?: Record<string, unknown> | null;
}): RequiredCheckResult {
  const fields: RequiredFieldSpec[] = [];
  const fullyChecked = new Set<RequiredBlock>();

  if (input.payment_breakdown !== undefined && input.payment_breakdown !== null) {
    fields.push(...OUTBOUND_REQUIRED_FIELDS.filter((f) => f.block === 'payment_breakdown'));
    fullyChecked.add('payment_breakdown');
  }

  const hasClasses = input.charge_classes !== undefined && input.charge_classes !== null;
  const hasTotal = input.charge_total !== undefined;
  if (hasClasses || hasTotal) {
    const blockFields = OUTBOUND_REQUIRED_FIELDS.filter((f) => f.block === 'charge_amounts');
    if (hasClasses) fields.push(...blockFields.filter((f) => f.key !== 'charge_total'));
    if (hasTotal) fields.push(...blockFields.filter((f) => f.key === 'charge_total'));
    if (hasClasses && hasTotal) fullyChecked.add('charge_amounts');
  }

  const result = checkRequiredFields(fields, input);
  return {
    ...result,
    blocks_missing: result.blocks_missing.filter((b) => fullyChecked.has(b)),
  };
}
