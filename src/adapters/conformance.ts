/**
 * 取数适配层④：三形态 conformance 一致性测试（逐字段比对 + 差异指名）。
 *
 * ## 这一层到底在证明什么
 *
 * 三条取数路给回来的东西**本来就不是同一种东西**：
 *
 * | 取数形态 | 产出 | 粒度 |
 * |---|---|---|
 * | 区域平台 xlsx 文件投递 | 减免明细（`WaiverRecord`） | 一条减免一条记录 |
 * | 院内 HIS 只读视图 | 收费行（按 居民标识 × 项目编码 归组） | 一笔收费一组 |
 * | 区域平台互认目录 HTTP GET | 互认目录快照（`CatalogSnapshot`） | 一个项目一条目录项 |
 *
 * 所以「三条路产出同一条记录」这句话本身是错的——**目录是项目级的**，它跟
 * 结算记录不在一个粒度上。真正能证明的是下面这条：
 *
 * > **凡是两条路都给出的字段，逐字段必须相等；只给一条路的字段，记清楚是谁给的。**
 *
 * 这条纪律的代价是零，收益是：厂商私有字段（院内的 `charge_class`、目录里的
 * `hr_flag` / `waiver_ratio` / `mapped_insurance_code`）**只落在适配层**，
 * 规则层看到的永远是同一种结构。哪天某个厂商改了字段名，炸的是这一层，
 * 不是判定内核。
 *
 * ## 差异分两类，不能混成一句「不一致」
 *
 * | 类别 | 涉及字段 | 含义 | 严重度 |
 * |---|---|---|---|
 * | **身份字段不一致** | 机构编码 / 项目编码 / 居民标识 / 目录版本 / 条目编号 / 原文行号 | 两条路**没指向同一条记录**（或同一版本目录）——取数口径问题，必须查 | `violation` |
 * | **金额字段不一致** | 原价 / 减免金额 / 收费金额 | 两条路对**同一笔钱**的口径不同——这是**业务差异**（本院多收了还是平台发错了），由判定内核 R1/R2 定性，适配层不背这口锅 | `business_difference` |
 * | **单源字段** | 依据条款号 / 原文行号等 | 只有一条路给得出来（判定内核回填、交付文件行号），不参与比对，只进覆盖矩阵 | `note` |
 *
 * 把金额差异混进「不一致」会误导人：金额对不上恰恰是这个产品**要给人看**的
 * 结论（→ 双人确认 → 幂等提交），不是取数层的 bug。
 *
 * ## 差异报告必须指名
 *
 * 笼统报一句「不一致」，信息科拿到手只能从头查一遍。本模块的每条发现都带：
 * **字段名 + 两侧取值 + 两侧来源形态 + 一句中文说明**；解不开的记录按源产品
 * 「解不开就返回孤儿记录并指名缺哪个键」的范式，落成 `orphan` / `key_mismatch`
 * 两类发现，同样指名缺哪一段键、两侧各是什么值。
 *
 * 源产品对应实现：`github_ref/buzz/desktop/src-tauri/src/managed_agents/effective_config/mod.rs`
 * ——`ResolvedField<T> { value, source }`（取值必带来源）与
 * `EffectiveConfigResult::OrphanedInstance { record_pubkey, missing_persona_id }`
 * （解不开就返回孤儿，并指名缺哪个键）。本文件把这两条搬进三条取数路的
 * 一致性核对上。
 */
import { FIELD_LABELS_ZH } from './column-map.ts';
import type { HisChargeGroup } from './his-db.ts';
import type { CatalogSnapshot } from '../rules/catalog.ts';
import {
  ACQUISITION_PATH_LABELS_ZH,
  type AcquisitionPath,
  type WaiverRecord,
} from './waiver-record.ts';

/* ------------------------------------------------------------------ *
 * 字段清单与字段种类
 * ------------------------------------------------------------------ */

/** 逐字段比对的字段清单（任务书点名的十项）。 */
export const CONFORMANCE_FIELDS = [
  'case_id',
  'institution_code',
  'project_code',
  'patient_ref',
  'catalog_version',
  'original_amount',
  'waiver_amount',
  'payable_amount',
  'basis_clause',
  'source_line_no',
] as const;

export type ConformanceField = (typeof CONFORMANCE_FIELDS)[number];

/**
 * 字段种类：决定「这条差异算哪一类」。
 *
 * - `identity`：**身份字段**。两条路给的必须是同一个东西，不一致 = 没指向同一条记录。
 * - `amount`：**金额字段**。不一致 = 业务差异（平台交付与院内实收对不上）。
 * - `derived`：**派生/单源字段**。只有一条路给得出来（判定内核回填的依据条款号、
 *   交付文件里的原文行号），不参与跨路比对，只进覆盖矩阵。
 */
export type ConformanceFieldKind = 'identity' | 'amount' | 'derived';

export const CONFORMANCE_FIELD_KINDS: Record<ConformanceField, ConformanceFieldKind> = {
  case_id: 'identity',
  institution_code: 'identity',
  project_code: 'identity',
  patient_ref: 'identity',
  catalog_version: 'identity',
  original_amount: 'amount',
  waiver_amount: 'amount',
  payable_amount: 'amount',
  basis_clause: 'derived',
  source_line_no: 'derived',
};

/** 键的各段（对齐两条取数路时用的连接键）。 */
export const CONFORMANCE_KEY_PARTS = ['patient_ref', 'project_code', 'catalog_version'] as const;
export type ConformanceKeyPart = (typeof CONFORMANCE_KEY_PARTS)[number];

/* ------------------------------------------------------------------ *
 * 观测与主体
 * ------------------------------------------------------------------ */

/** 一条取数形态对某个字段的一次观测。 */
export interface FieldObservation {
  field: ConformanceField;
  /** 观测到的值（金额一律「分」的整数；null = 未取到，≠ 0）。 */
  value: string | number | null;
  /** 这个值来自哪条取数形态。 */
  source: AcquisitionPath;
  /** 取值口径说明（如「院内侧降级：…」）；没有就 null。 */
  note_zh: string | null;
}

/** 一条取数形态眼里的「一条记录」。 */
export interface ConformanceSubject {
  /** 这条记录来自哪条取数形态。 */
  path: AcquisitionPath;
  /** 记录键的可读形式（各段用 ` × ` 连接）。 */
  key: string;
  /** 键的各段；该形态不产出某段时为 null。 */
  key_parts: Record<ConformanceKeyPart, string | null>;
  /** 逐字段观测。 */
  observations: FieldObservation[];
}

/** 互认目录的一份快照（目录是项目级的，不参与记录级对齐）。 */
export interface CatalogView {
  path: AcquisitionPath;
  /** 实际取到的目录版本。 */
  version: string;
  effective_date: string;
  items: CatalogItemView[];
}

/** 目录里的一条项目。 */
export interface CatalogItemView {
  project_code: string;
  name: string;
  hr_flag: boolean;
  scope: string[];
  waiver_ratio: number;
  mapped_insurance_code: string;
}

/* ------------------------------------------------------------------ *
 * 取数形态 → 主体
 * ------------------------------------------------------------------ */

/**
 * 交付明细（xlsx 文件投递）→ 主体。
 *
 * 交付文件是**记录级**的主源，十个字段都在这里落定；它给不出的字段
 * （本轮一个都没有）记 null（未取到，≠ 0）。
 */
export function subjectsFromWaiverRecords(
  records: readonly WaiverRecord[],
  path: AcquisitionPath = 'xlsx_file_drop',
): ConformanceSubject[] {
  return records.map((record) => ({
    path,
    key: subjectKey(record.patient_ref, record.project_code, record.catalog_version),
    key_parts: {
      patient_ref: record.patient_ref,
      project_code: record.project_code,
      catalog_version: record.catalog_version,
    },
    observations: CONFORMANCE_FIELDS.map((field) => ({
      field,
      value: readField(record, field),
      source: record.source_shape ?? path,
      note_zh: null,
    })),
  }));
}

/**
 * 院内 HIS 只读视图 → 主体。
 *
 * 院内侧给的是**收费行**，不是减免明细，所以它只能落定三件事：
 * 居民标识、项目编码、以及**本院实收**（该 居民 × 项目 下所有收费行的金额合计）。
 *
 * 降级组（认不出的类目 / 金额取不到）在这里按「未取到」处理：宁可少给一个值，
 * 也不能把「取不到」当成 0——那会让 R1（互认后不得重复收检查检验费）漏判。
 */
export function subjectsFromHisChargeGroups(
  groups: readonly HisChargeGroup[],
  path: AcquisitionPath = 'his_readonly_view',
): ConformanceSubject[] {
  return groups.map((group) => {
    const degraded = group.degraded;
    const amount = degraded
      ? null
      : group.lines.reduce((sum, line) => sum + (line.amount ?? 0), 0);
    const observations: FieldObservation[] = [];
    const put = (field: ConformanceField, value: string | number | null, note: string | null = null) => {
      observations.push({ field, value, source: path, note_zh: note });
    };
    put('patient_ref', group.patient_ref);
    put('project_code', group.project_code);
    put(
      'payable_amount',
      amount,
      degraded ? `院内侧未取到：${group.degraded_reason ?? '该组口径不完整'}` : null,
    );
    return {
      path,
      key: subjectKey(group.patient_ref, group.project_code, null),
      key_parts: {
        patient_ref: group.patient_ref,
        project_code: group.project_code,
        catalog_version: null,
      },
      observations,
    };
  });
}

/** 互认目录快照 → 目录视图。 */
export function catalogViewFromSnapshot(
  snapshot: CatalogSnapshot,
  path: AcquisitionPath = 'regional_catalog_http',
): CatalogView {
  return {
    path,
    version: snapshot.version,
    effective_date: snapshot.effective_date,
    items: snapshot.items.map((item) => ({
      project_code: item.project_code,
      name: item.name,
      hr_flag: item.hr_flag,
      scope: [...item.scope],
      waiver_ratio: item.waiver_ratio,
      mapped_insurance_code: item.mapped_insurance_code,
    })),
  };
}

/* ------------------------------------------------------------------ *
 * 发现与报告
 * ------------------------------------------------------------------ */

/** 发现的严重度。 */
export type FindingSeverity =
  /** 取数口径问题：两条路没指向同一条记录 / 目录版本对不上——必须查。 */
  | 'violation'
  /** 业务差异：同一笔钱的口径不同，交判定内核定性。 */
  | 'business_difference'
  /** 只作记录，不影响结论。 */
  | 'note';

/** 一条发现（差异报告里的一行）。 */
export interface ConformanceFinding {
  /** 发现类别。 */
  kind:
    /** 两条路都给了这个字段，但值不同。 */
    | 'field_mismatch'
    /** 键不一致：两边指着同一条记录，但某个键段不同。 */
    | 'key_mismatch'
    /** 记录级孤儿：这条记录只在一条路里有，另一条路解不开。 */
    | 'orphan'
    /** 目录里没有这个项目（目录外项目）。 */
    | 'catalog_missing_item';
  severity: FindingSeverity;
  /** 涉及的字段（`orphan` / `catalog_missing_item` 为 null）。 */
  field: ConformanceField | null;
  /** 涉及的记录键。 */
  subject_key: string;
  /** 左侧（观测到的）。 */
  left: FindingSide | null;
  /** 右侧（对家）。 */
  right: FindingSide | null;
  /** 中文说明：说清「哪个字段、两边各是什么、为什么算问题」。 */
  message_zh: string;
}

/** 发现的一侧。 */
export interface FindingSide {
  source: AcquisitionPath;
  value: string | number | null;
}

/** 一条记录的比对结果（逐字段）。 */
export interface RecordComparison {
  subject_key: string;
  left: { source: AcquisitionPath; key: string };
  right: { source: AcquisitionPath; key: string };
  /** 逐字段比对结果。 */
  fields: FieldComparison[];
  /** 产物元数据：每个字段由哪条取数形态提供。 */
  provenance: { field: ConformanceField; source: AcquisitionPath }[];
}

/** 一个字段的比对结果。 */
export interface FieldComparison {
  field: ConformanceField;
  label_zh: string;
  kind: ConformanceFieldKind;
  left: string | number | null;
  right: string | number | null;
  status: 'consistent' | 'mismatch' | 'not_compared';
  /** not_compared 时的原因（哪条路没给这个字段）。 */
  note_zh: string | null;
}

/** 覆盖矩阵：每个字段由哪些取数形态产出。 */
export interface CoverageEntry {
  observed_in: AcquisitionPath[];
  not_observed_in: AcquisitionPath[];
}

/** 一致性核对报告。 */
export interface ConformanceReport {
  /** 无 `violation` 级发现时为 true。 */
  ok: boolean;
  fields: readonly ConformanceField[];
  /** 参与核对的取数形态。 */
  paths: AcquisitionPath[];
  /** 逐条记录的比对结果。 */
  records: RecordComparison[];
  /** 全部发现。 */
  findings: ConformanceFinding[];
  /** 覆盖矩阵。 */
  coverage: Record<string, CoverageEntry>;
  summary: {
    subjects: number;
    compared_pairs: number;
    compared_fields: number;
    violations: number;
    business_differences: number;
    notes: number;
  };
}

/* ------------------------------------------------------------------ *
 * 核对
 * ------------------------------------------------------------------ */

export interface ConformanceInput {
  /** 各取数形态的记录级主体。 */
  subjects: readonly ConformanceSubject[];
  /** 互认目录视图（没有就传 null）。 */
  catalog?: CatalogView | null;
}

/**
 * 跑一次三形态一致性核对。
 *
 * 记录级对齐：两条路都产出记录时，按**共有键段**对齐（居民标识 / 项目编码 /
 * 目录版本里两边都给得出来的那几段）。对不齐的不硬凑——落成 `key_mismatch`
 * 或 `orphan`，并指名缺哪一段键、两侧各是什么值。
 *
 * 目录级核对：目录是项目级的，不参与记录级对齐，改成两件事——
 * ①交付记录声明的项目码必须在目录里；②交付记录声明的目录版本必须等于
 * **实际取到的**目录版本（拿别的版本代算，是这个场景下最贵的错）。
 */
export function runConformance(input: ConformanceInput): ConformanceReport {
  const subjects = [...input.subjects];
  const catalog = input.catalog ?? null;
  const pathSet = new Set<AcquisitionPath>(subjects.map((s) => s.path));
  if (catalog) pathSet.add(catalog.path);
  const paths = [...pathSet].sort() as AcquisitionPath[];
  const findings: ConformanceFinding[] = [];
  const records: RecordComparison[] = [];

  // ① 记录级对齐：只在**有记录级主体**的取数形态之间互相比。
  // 互认目录是项目级的（目录快照不是记录主体），不参与记录级对齐——
  // 拿它去和记录比，等于把两种粒度硬凑在一起，只会产出一堆假孤儿。
  const recordPaths = [...new Set(subjects.map((s) => s.path))].sort() as AcquisitionPath[];
  for (let i = 0; i < recordPaths.length; i += 1) {
    for (let j = i + 1; j < recordPaths.length; j += 1) {
      const [first, second] = orderByPrimary(paths, recordPaths[i], recordPaths[j]);
      const left = subjects.filter((s) => s.path === first);
      const right = subjects.filter((s) => s.path === second);
      comparePaths(left, right, records, findings);
    }
  }

  // ② 目录级核对：项目在不在目录里、版本是不是同一个。
  if (catalog) {
    const catalogCodes = new Set(catalog.items.map((item) => item.project_code));
    for (const subject of subjects) {
      const projectCode = subject.key_parts.project_code;
      if (projectCode !== null && !catalogCodes.has(projectCode)) {
        findings.push({
          kind: 'catalog_missing_item',
          severity: 'violation',
          field: null,
          subject_key: subject.key,
          left: { source: subject.path, value: projectCode },
          right: { source: catalog.path, value: null },
          message_zh:
            `交付记录的项目码 ${projectCode} 不在互认目录版本 ${catalog.version} 里` +
            `（${ACQUISITION_PATH_LABELS_ZH[catalog.path]}）：这条记录在目录侧解不开`,
        });
      }
      const declared = observationValue(subject, 'catalog_version');
      if (declared !== null && declared !== catalog.version) {
        findings.push({
          kind: 'field_mismatch',
          severity: 'violation',
          field: 'catalog_version',
          subject_key: subject.key,
          left: { source: subject.path, value: declared },
          right: { source: catalog.path, value: catalog.version },
          message_zh:
            `互认目录版本对不上（catalog_version）：交付声明 ${declared}，实际取到的目录快照版本是 ${catalog.version}` +
            '——不得拿别的版本代算（依据错在互认减免场景下等于错减免）',
        });
      }
    }
  }

  // ③ 覆盖矩阵：每个字段由哪些取数形态产出。
  const coverage: Record<string, CoverageEntry> = {};
  const catalogPath: AcquisitionPath | null = catalog ? catalog.path : null;
  for (const field of CONFORMANCE_FIELDS) {
    const observed_in: AcquisitionPath[] = [];
    for (const path of paths) {
      const produced = subjects.some(
        (subject) => subject.path === path && subject.observations.some((o) => o.field === field),
      );
      if (produced) observed_in.push(path);
    }
    // 目录是项目级的：它给的是「目录版本」与「项目码」，不给记录级的其余字段。
    if (catalogPath && (field === 'catalog_version' || field === 'project_code')) {
      if (!observed_in.includes(catalogPath)) observed_in.push(catalogPath);
    }
    const allPaths = catalogPath && !paths.includes(catalogPath)
      ? [...paths, catalogPath].sort()
      : paths;
    coverage[field] = {
      observed_in,
      not_observed_in: allPaths.filter((path) => !observed_in.includes(path)),
    };
  }

  const violations = findings.filter((f) => f.severity === 'violation').length;
  const businessDifferences = findings.filter((f) => f.severity === 'business_difference').length;
  const notes = findings.filter((f) => f.severity === 'note').length;

  return {
    ok: violations === 0,
    fields: [...CONFORMANCE_FIELDS],
    paths,
    records,
    findings,
    coverage,
    summary: {
      subjects: subjects.length,
      compared_pairs: records.length,
      compared_fields: records.reduce((sum, r) => sum + r.fields.filter((f) => f.status !== 'not_compared').length, 0),
      violations,
      business_differences: businessDifferences,
      notes,
    },
  };
}

/**
 * 取数形态的主次：**交付明细是主源**，永远排在左侧。
 *
 * 差异报告读起来是「交付文件给的是 X，HIS 给的是 Y」——主源在前，
 * 排查的人不用先想一遍谁是主谁是从。
 */
const PATH_PRIORITY: AcquisitionPath[] = [
  'xlsx_file_drop',
  'his_readonly_view',
  'regional_catalog_http',
];

/** 按主次排一对取数形态（主源在前）。 */
function orderByPrimary(
  paths: readonly AcquisitionPath[],
  a: AcquisitionPath,
  b: AcquisitionPath,
): [AcquisitionPath, AcquisitionPath] {
  const rank = (path: AcquisitionPath) => {
    const index = PATH_PRIORITY.indexOf(path);
    return index === -1 ? paths.length : index;
  };
  return rank(a) <= rank(b) ? [a, b] : [b, a];
}

/** 两条取数形态互相比（记录级）。 */
function comparePaths(
  left: readonly ConformanceSubject[],
  right: readonly ConformanceSubject[],
  records: RecordComparison[],
  findings: ConformanceFinding[],
): void {
  const usedRight = new Set<ConformanceSubject>();
  const unmatchedLeft: ConformanceSubject[] = [];

  for (const subject of left) {
    const match = right.find(
      (candidate) => !usedRight.has(candidate) && keysAlign(subject, candidate),
    );
    if (!match) {
      unmatchedLeft.push(subject);
      continue;
    }
    usedRight.add(match);
    const comparison = compareSubjects(subject, match);
    records.push(comparison);
    for (const field of comparison.fields) {
      if (field.status !== 'mismatch') continue;
      findings.push({
        kind: 'field_mismatch',
        severity: severityFor(field.kind),
        field: field.field,
        subject_key: comparison.subject_key,
        left: { source: subject.path, value: field.left },
        right: { source: match.path, value: field.right },
        message_zh: mismatchMessage(field, subject.path, match.path),
      });
    }
  }

  // 解不开的：先找「只差一段键」的近邻，指名差在哪一段；找不到就是孤儿。
  const unmatchedRight = right.filter((candidate) => !usedRight.has(candidate));
  for (const subject of unmatchedLeft) {
    const near = findNearMatch(subject, unmatchedRight);
    if (near) {
      const part = near.part;
      findings.push({
        kind: 'key_mismatch',
        severity: 'violation',
        field: part === 'patient_ref' ? 'patient_ref' : part === 'project_code' ? 'project_code' : 'catalog_version',
        subject_key: subject.key,
        left: { source: subject.path, value: subject.key_parts[part] },
        right: { source: near.subject.path, value: near.subject.key_parts[part] },
        message_zh:
          `键不一致，这条记录在两条取数路上解不开：` +
          `${ACQUISITION_PATH_LABELS_ZH[subject.path]}的${keyPartLabel(part)}（${part}）是 ${fmt(subject.key_parts[part])}，` +
          `${ACQUISITION_PATH_LABELS_ZH[near.subject.path]}的是 ${fmt(near.subject.key_parts[part])}`,
      });
      continue;
    }
    findings.push({
      kind: 'orphan',
      severity: 'violation',
      field: null,
      subject_key: subject.key,
      left: { source: subject.path, value: subject.key },
      right: null,
      message_zh:
        `孤儿记录：只在${ACQUISITION_PATH_LABELS_ZH[subject.path]}里出现，` +
        `另一条取数路按 ${describeKey(subject)} 找不到对应条目——缺哪个键不得靠猜，先查取数口径`,
    });
  }
}

/** 两条主体是否指向同一条记录（共有键段必须全等）。 */
function keysAlign(left: ConformanceSubject, right: ConformanceSubject): boolean {
  const shared = CONFORMANCE_KEY_PARTS.filter(
    (part) => left.key_parts[part] !== null && right.key_parts[part] !== null,
  );
  if (shared.length === 0) return false;
  return shared.every((part) => left.key_parts[part] === right.key_parts[part]);
}

/**
 * 找「只差一段键」的近邻。
 *
 * 差一段键的记录其实**是同一条记录**（居民标识写错了一个字符、项目码换了写法、
 * 目录版本多带了个后缀），只是两边对不上。指名差在哪一段，比笼统说「解不开」
 * 有用得多——信息科一看就知道该去查哪一列。
 */
function findNearMatch(
  subject: ConformanceSubject,
  candidates: readonly ConformanceSubject[],
): { subject: ConformanceSubject; part: ConformanceKeyPart } | null {
  for (const candidate of candidates) {
    for (const part of CONFORMANCE_KEY_PARTS) {
      if (subject.key_parts[part] === null || candidate.key_parts[part] === null) continue;
      if (subject.key_parts[part] === candidate.key_parts[part]) continue;
      const others = CONFORMANCE_KEY_PARTS.filter((p) => p !== part);
      const same = others.every(
        (p) =>
          subject.key_parts[p] === null ||
          candidate.key_parts[p] === null ||
          subject.key_parts[p] === candidate.key_parts[p],
      );
      if (same) return { subject: candidate, part };
    }
  }
  return null;
}

/** 两条主体的逐字段比对。 */
function compareSubjects(left: ConformanceSubject, right: ConformanceSubject): RecordComparison {
  const fields: FieldComparison[] = [];
  const provenance: { field: ConformanceField; source: AcquisitionPath }[] = [];

  for (const field of CONFORMANCE_FIELDS) {
    const leftObs = left.observations.find((o) => o.field === field) ?? null;
    const rightObs = right.observations.find((o) => o.field === field) ?? null;
    if (leftObs) provenance.push({ field, source: leftObs.source });
    if (rightObs) provenance.push({ field, source: rightObs.source });

    const kind = CONFORMANCE_FIELD_KINDS[field];
    if (!leftObs || !rightObs) {
      const missingSide = leftObs ? right : left;
      const presentSide = leftObs ? left : right;
      fields.push({
        field,
        label_zh: FIELD_LABELS_ZH[field] ?? field,
        kind,
        left: leftObs ? leftObs.value : null,
        right: rightObs ? rightObs.value : null,
        status: 'not_compared',
        note_zh:
          `${ACQUISITION_PATH_LABELS_ZH[presentSide.path]}给出这个字段，` +
          `${ACQUISITION_PATH_LABELS_ZH[missingSide.path]}不产出它——只产一条的字段不参与跨路比对`,
      });
      continue;
    }
    const equal = valuesEqual(leftObs.value, rightObs.value);
    fields.push({
      field,
      label_zh: FIELD_LABELS_ZH[field] ?? field,
      kind,
      left: leftObs.value,
      right: rightObs.value,
      status: equal ? 'consistent' : 'mismatch',
      note_zh: equal ? null : mismatchNote(leftObs, rightObs),
    });
  }

  return {
    subject_key: left.key,
    left: { source: left.path, key: left.key },
    right: { source: right.path, key: right.key },
    fields,
    provenance,
  };
}

/**
 * 值相等判定：**类型不同就是不相等**。
 *
 * 金额一律以「分」的整数在内部流转；一边给 12000（分）一边给 120.00（元），
 * 数值相近但单位不同——这种必须报出来，不能靠「解析一下再比」蒙混过去。
 * `null` 只与 `null` 相等：**缺失 ≠ 零**。
 */
export function valuesEqual(a: string | number | null, b: string | number | null): boolean {
  if (a === null || b === null) return a === null && b === null;
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  if (typeof a === 'string' && typeof b === 'string') return a.trim() === b.trim();
  return false;
}

/** 差异的严重度：身份字段 = 违反；金额字段 = 业务差异；派生字段 = 备注。 */
function severityFor(kind: ConformanceFieldKind): FindingSeverity {
  if (kind === 'identity') return 'violation';
  if (kind === 'amount') return 'business_difference';
  return 'note';
}

/** 字段级差异的中文说明。 */
function mismatchMessage(
  field: FieldComparison,
  leftPath: AcquisitionPath,
  rightPath: AcquisitionPath,
): string {
  const label = field.label_zh;
  if (field.kind === 'amount') {
    return (
      `金额口径差：${label}（${field.field}） —— ${ACQUISITION_PATH_LABELS_ZH[leftPath]}给的是 ${fmt(field.left)}，` +
      `${ACQUISITION_PATH_LABELS_ZH[rightPath]}给的是 ${fmt(field.right)}。` +
      '这是业务差异（平台交付与院内实收对不上），由判定内核按第二十八条口径定性，不算取数层的问题'
    );
  }
  return (
    `身份字段不一致：${label}（${field.field}） —— ${ACQUISITION_PATH_LABELS_ZH[leftPath]}给的是 ${fmt(field.left)}，` +
    `${ACQUISITION_PATH_LABELS_ZH[rightPath]}给的是 ${fmt(field.right)}。两条取数路没指向同一条记录`
  );
}

/** 观测级差异说明（带类型提示）。 */
function mismatchNote(left: FieldObservation, right: FieldObservation): string | null {
  if (typeof left.value !== typeof right.value) {
    return `两侧类型不同（${typeof left.value} / ${typeof right.value}）——金额单位不一致时尤其要查（分 vs 元）`;
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/** 记录键的可读形式。 */
function subjectKey(
  patient_ref: string | null,
  project_code: string | null,
  catalog_version: string | null,
): string {
  return [patient_ref, project_code, catalog_version].map((part) => part ?? '（未取到）').join(' × ');
}

/** 键段的中文说法。 */
function keyPartLabel(part: ConformanceKeyPart): string {
  if (part === 'patient_ref') return '居民标识';
  if (part === 'project_code') return '项目编码';
  return '互认目录版本';
}

/** 键的描述（孤儿说明里用）。 */
function describeKey(subject: ConformanceSubject): string {
  const parts = CONFORMANCE_KEY_PARTS.filter((part) => subject.key_parts[part] !== null).map(
    (part) => `${keyPartLabel(part)}=${subject.key_parts[part]}`,
  );
  return parts.length > 0 ? parts.join('、') : '（无键段）';
}

/** 取某字段的观测值（没有观测或值为 null 时返回 null）。 */
function observationValue(subject: ConformanceSubject, field: ConformanceField): string | number | null {
  const observation = subject.observations.find((o) => o.field === field);
  return observation ? observation.value : null;
}

/** 从记录里读一个字段（金额是「分」的整数，其余是字符串）。 */
function readField(record: WaiverRecord, field: ConformanceField): string | number | null {
  const value = (record as unknown as Record<string, unknown>)[field];
  if (value === undefined) return null;
  if (value === null) return null;
  if (typeof value === 'number' || typeof value === 'string') return value;
  return null;
}

/** 值的显示形式（null 显示为「（未取到）」）。 */
export function fmt(value: string | number | null): string {
  if (value === null) return '（未取到）';
  if (typeof value === 'number') return String(value);
  return value === '' ? '（空）' : value;
}

/* ------------------------------------------------------------------ *
 * 报告渲染
 * ------------------------------------------------------------------ */

/** 把报告渲染成 Markdown（给人看的一页纸）。 */
export function renderConformanceMarkdown(report: ConformanceReport): string {
  const lines: string[] = [];
  lines.push('# 三形态取数一致性核对报告');
  lines.push('');
  lines.push(
    `结论：${report.ok ? '通过（无违反级发现）' : '不通过（存在违反级发现）'}｜` +
      `记录 ${report.summary.subjects} 条｜对齐比对 ${report.summary.compared_pairs} 对｜` +
      `逐字段比对 ${report.summary.compared_fields} 项｜` +
      `违反 ${report.summary.violations}｜业务差异 ${report.summary.business_differences}｜备注 ${report.summary.notes}`,
  );
  lines.push('');
  lines.push('## 发现');
  lines.push('');
  if (report.findings.length === 0) {
    lines.push('（无：三条取数路在共有字段上逐字段相等）');
  } else {
    lines.push('| 类别 | 严重度 | 字段 | 记录键 | 左侧 | 右侧 | 说明 |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const finding of report.findings) {
      lines.push(
        `| ${finding.kind} | ${finding.severity} | ${finding.field ?? '—'} | ${finding.subject_key} | ` +
          `${finding.left ? `${finding.left.source}: ${fmt(finding.left.value)}` : '—'} | ` +
          `${finding.right ? `${finding.right.source}: ${fmt(finding.right.value)}` : '—'} | ` +
          `${finding.message_zh} |`,
      );
    }
  }
  lines.push('');
  lines.push('## 覆盖矩阵（哪个字段由哪条取数形态产出）');
  lines.push('');
  lines.push('| 字段 | 产出方 | 不产出方 |');
  lines.push('|---|---|---|');
  for (const [field, entry] of Object.entries(report.coverage)) {
    lines.push(
      `| ${field} | ${entry.observed_in.join('、') || '—'} | ${entry.not_observed_in.join('、') || '—'} |`,
    );
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}
