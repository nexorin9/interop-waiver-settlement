/**
 * 实体绑定：机构 H 码 × 项目编码 × 互认目录版本（R8）。
 *
 * 这一层沿用源产品「解不开就返回孤儿记录」的处理范式：一个字段的取值
 * 带来源（直接单元格 / 合并单元格回落 / 缺失），三个键缺任何一个都不猜值、
 * 不按 0 参与勾稽，而是产出一条孤儿记录并**指名缺哪个键**。医保办看到
 * 「缺互认目录版本」知道去催平台补哪一列；看到一条空白结论，仍然一头雾水。
 *
 * 源产品对应实现：`effective_config/mod.rs` 的 `ResolvedField<T>`（取值带来源，
 * :21）与 `EffectiveConfigResult::OrphanedInstance { record_pubkey,
 * missing_persona_id }`（:64，绑定不上就返回孤儿并指名缺哪个键），
 * 调用方 `require_resolved`（:307）遇孤儿即拒绝继续。本轮把「人 → 代理定义」
 * 的绑定改写成「院内收费行 → 互认项目」的绑定，**语义保留**：缺键不猜、
 * 不默认、不静默丢弃，而是产出一条指名缺口的孤儿记录。
 *
 * 本模块只解决「绑不绑得上、映射查不查得到」这一件事：目录符合性（R4）、
 * 应收口径（R1/R2/R3）、勾稽（R5/R6）、必填（R7）由后续判定模块叠加，
 * 本文件不越界。
 */
import type { WaiverRecord } from '../adapters/waiver-record.ts';
import {
  resolveCatalogMapping,
  type CatalogItem,
  type CatalogSnapshot,
  type MappingResolution,
  type MappingStatus,
} from './catalog.ts';

/**
 * 目录快照与「目录码 → 医保编码」映射的真源在 `catalog.ts`（判定内核②）。
 * 这里转出去是因为实体绑定与映射解析都住在本模块的调用面上，
 * 外部不必知道类型定义搬了家。
 */
export type { CatalogItem, CatalogSnapshot, MappingResolution, MappingStatus } from './catalog.ts';
export { resolveCatalogMapping as resolveMapping } from './catalog.ts';

export type FieldSource = 'cell' | 'merged_fill' | 'missing';

export interface ResolvedField<T> {
  value: T | null;
  source: FieldSource;
}

export interface EntityKey {
  institution_code: string;
  project_code: string;
  catalog_version: string;
}

export type EntityField = keyof EntityKey;

export const ENTITY_FIELDS: readonly EntityField[] = ['institution_code', 'project_code', 'catalog_version'];

/** 字段名的院内说法：医保办要看「缺哪个键」，给的是中文不是英文列名。 */
export const ENTITY_FIELD_LABELS: Record<EntityField, string> = {
  institution_code: '机构编码',
  project_code: '项目编码',
  catalog_version: '互认目录版本',
};

/** 依据一：互认项目清单的维护义务（国卫医发〔2022〕6号 第十五条）。 */
export const BASIS_CLAUSE_LIST = '国卫医发〔2022〕6号 第十五条';
/** 依据二：主键字典与编码位义（医保发〔2019〕55号 附件，定点医疗机构 H 码）。 */
export const BASIS_CODE_DICTIONARY = '医保发〔2019〕55号 附件';
/** 实体键绑定的依据集合（孤儿与映射缺失共用同一套依据）。 */
export const ENTITY_BASIS: readonly string[] = [BASIS_CLAUSE_LIST, BASIS_CODE_DICTIONARY];

export interface OrphanRecord {
  kind: 'orphan_entity';
  /** 缺失的键（内部字段名）。 */
  missing: string[];
  source_line_no: number;
}

export interface EntityBinding {
  key: EntityKey | null;
  fields: Record<EntityField, ResolvedField<string>>;
  orphan: OrphanRecord | null;
}

/* ------------------------------------------------------------------ *
 * 实体评估
 * ------------------------------------------------------------------ */

export type EntityStatus =
  /** 三个键都绑上了。 */
  | 'bound'
  /** 键缺失：孤儿记录。 */
  | 'orphan'
  /** 键绑上了，但映射查不到：不可判定。 */
  | 'undetermined';

export interface DuplicateFlag {
  /** 同组内其它条目的 case_id（逐行保留，不合并）。 */
  siblings: string[];
  reason: string;
}

export interface EntityAssessment {
  case_id: string;
  source_line_no: number;
  status: EntityStatus;
  key: EntityKey | null;
  /** 孤儿记录缺哪个键（内部字段名）。 */
  missing: string[];
  fields: Record<EntityField, ResolvedField<string>>;
  /** 居民脱敏标识：只用于多行分组，不参与实体键。 */
  patient_ref: string | null;
  mapping: MappingResolution | null;
  duplicate: DuplicateFlag | null;
  reasons: string[];
  basis_clauses: string[];
}

export interface DuplicateGroup {
  /** 同居民 × 同项目 × 同目录版本。 */
  group_key: string;
  case_ids: string[];
}

/** 把一条记录绑到实体键上；键不全则产出孤儿记录。 */
export function bindEntity(
  record: WaiverRecord,
  sources?: Partial<Record<EntityField, FieldSource>>,
): EntityBinding {
  const fields = {} as EntityBinding['fields'];
  const missing: string[] = [];

  for (const field of ENTITY_FIELDS) {
    const raw = record[field];
    const value = raw === null || raw === undefined ? '' : String(raw).trim();
    if (value === '') {
      fields[field] = { value: null, source: 'missing' };
      missing.push(field);
    } else {
      fields[field] = { value, source: sources?.[field] ?? 'cell' };
    }
  }

  if (missing.length > 0) {
    return {
      key: null,
      fields,
      orphan: { kind: 'orphan_entity', missing, source_line_no: record.source_line_no },
    };
  }

  return {
    key: {
      institution_code: fields.institution_code.value as string,
      project_code: fields.project_code.value as string,
      catalog_version: fields.catalog_version.value as string,
    },
    fields,
    orphan: null,
  };
}

/** 孤儿记录的可读说明（给医保办看的中文）。 */
export function describeOrphan(orphan: OrphanRecord): string {
  const names = orphan.missing.map((f) => ENTITY_FIELD_LABELS[f as EntityField] ?? f).join('、');
  return `实体键缺失：${names}（本条挂起，不参与结算）`;
}

/**
 * 评估一条记录的实体绑定。
 *
 * 键缺 → 孤儿记录；键齐但「目录码 → 医保编码」映射缺失或同名多码歧义 →
 * 不可判定并指名缺哪条映射；其余为已绑定。
 */
export function assessEntity(record: WaiverRecord, catalog: CatalogSnapshot | null): EntityAssessment {
  const binding = bindEntity(record);

  if (binding.orphan) {
    return {
      case_id: record.case_id,
      source_line_no: record.source_line_no,
      status: 'orphan',
      key: null,
      missing: binding.orphan.missing,
      fields: binding.fields,
      patient_ref: (record.patient_ref ?? '').trim() || null,
      mapping: null,
      duplicate: null,
      reasons: [describeOrphan(binding.orphan)],
      basis_clauses: [...ENTITY_BASIS],
    };
  }

  const key = binding.key as EntityKey;
  const mapping = resolveCatalogMapping(record, catalog);
  const mappingFatal = mapping.status === 'missing_mapping' || mapping.status === 'ambiguous_name';

  return {
    case_id: record.case_id,
    source_line_no: record.source_line_no,
    status: mappingFatal ? 'undetermined' : 'bound',
    key,
    missing: [],
    fields: binding.fields,
    patient_ref: (record.patient_ref ?? '').trim() || null,
    mapping,
    duplicate: null,
    reasons: [mapping.reason],
    basis_clauses: mappingFatal ? [...ENTITY_BASIS] : [],
  };
}

/**
 * 标出「同一居民 × 同一项目 × 同一目录版本」的多行。
 *
 * 结算日重投一次 xlsx 是家常便饭，但**不合并**：逐行保留、各自留行号，
 * 合并掉的那一份就再也对不回原文了。多行只标「待确认」，由双人确认环节
 * 决定留哪一条。
 */
export function markDuplicateEntities(assessments: EntityAssessment[]): DuplicateGroup[] {
  const groups = new Map<string, EntityAssessment[]>();

  for (const a of assessments) {
    if (a.status === 'orphan' || a.key === null) continue;
    const patient = a.patient_ref;
    const ref = (patient ?? '').trim();
    if (ref === '') continue;
    const groupKey = `${ref}\u0000${a.key.project_code}\u0000${a.key.catalog_version}`;
    const bucket = groups.get(groupKey);
    if (bucket) bucket.push(a);
    else groups.set(groupKey, [a]);
  }

  const duplicates: DuplicateGroup[] = [];
  for (const [groupKey, members] of groups) {
    if (members.length < 2) continue;
    const caseIds = members.map((m) => m.case_id);
    const reason = `同一居民同一项目同一互认目录版本出现 ${members.length} 行（${caseIds.join('、')}）：标「多行待确认」，逐行保留不合并，待对账岗确认是否重复投递`;
    for (const m of members) {
      m.duplicate = { siblings: caseIds.filter((c) => c !== m.case_id), reason };
    }
    duplicates.push({ group_key: groupKey, case_ids: caseIds });
  }

  return duplicates;
}

/**
 * 批量评估一批记录，并标出多行待确认组。
 *
 * `patient_ref` 从记录上取（居民脱敏标识），仅用于分组，不参与实体键。
 */
export function assessEntityBatch(
  records: WaiverRecord[],
  catalog: CatalogSnapshot | null,
): { assessments: EntityAssessment[]; duplicates: DuplicateGroup[] } {
  const assessments = records.map((r) => assessEntity(r, catalog));
  const duplicates = markDuplicateEntities(assessments);
  return { assessments, duplicates };
}
