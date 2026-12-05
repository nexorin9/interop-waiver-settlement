/**
 * 判定内核②：互认目录符合性与 HR 标志（R4）。
 *
 * 依 国卫医发〔2022〕6号《医疗机构检查检验结果互认管理办法》：
 *   · 第十三条 —— 互认标志统一为 HR；未按要求参加质量评价或评价不合格的
 *     检查检验项目，**不得标注**；
 *   · 第十五条 —— 各地定期梳理辖区医疗机构互认项目清单并公示，便于查询。
 *
 * 本模块只回答一句话：**这一条到底算不算互认项目**。
 *
 * 三条不变量（写死，改动即错）：
 *   1. **目录外项目不是「有差异」**。差异意味着本院多收了钱；目录外项目
 *      本院根本没多收，判成差异会凭空造出一笔多收，医保办拿着去平台对账
 *      会被当场驳回。所以目录外、无 HR、范围不覆盖一律「不可判定」。
 *   2. **目录版本随批次冻结**。批次交付的是哪个版本，就只用那个版本判定；
 *      拿今天的目录去算上个月的减免，结论看着像样但依据是错的，而依据错在
 *      这种场景下等于真金白银错减免。因此本模块**不回退**到任何其它版本。
 *   3. **映射随版本冻结，版本升级只增不改**。平台目录码 / 院内 HIS 医保编码 /
 *      结算清单医保编码是三套编码，不是同一套，须经「目录版本 → 医保编码」
 *      映射表转换；该表随版本冻结，升级时新增映射行，历史版本的历史行不被
 *      覆盖——去年的结算依据不能被今年的目录改写。
 *
 * 与源产品的关系（据实记录，不夸大）：**互认目录版本语义是新建的**——源仓库
 * 里没有「互认目录」这个东西（见 spec.md → 开源对照）。借过来的是源产品
 * `effective_config` 的**取值范式**：取值带来源、缺键就指名缺口、绝不用另一
 * 个版本顶替（`buzz-agent/desktop/src-tauri/src/managed_agents/effective_config/mod.rs`
 * 的 `ResolvedField<T>` / `OrphanedInstance`）。本轮把它落在互认目录版本上：
 * 按批次交付的版本冻结取值，取不到就报缺口，不用当前版本代算。
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/* ------------------------------------------------------------------ *
 * 目录快照的形状（唯一真源；实体绑定模块从这里取类型）
 * ------------------------------------------------------------------ */

export interface CatalogItem {
  /** 平台目录码。 */
  project_code: string;
  name: string;
  /** 互认标志（HR）。未参加质量评价或评价不合格的项目不得标注。 */
  hr_flag: boolean;
  /** 互认范围（机构 H 码列表；空数组表示全范围）。 */
  scope: string[];
  /** 互认减免比例（0–1）。 */
  waiver_ratio: number;
  /** 「目录码 → 结算清单医保编码」映射；空串表示本目录版本尚未维护这条映射。 */
  mapped_insurance_code: string;
}

export interface CatalogSnapshot {
  version: string;
  effective_date: string;
  items: CatalogItem[];
}

/* ------------------------------------------------------------------ *
 * 依据条款号
 * ------------------------------------------------------------------ */

/** 依据一：互认标志统一为 HR、未参加质量评价者不得标注（第十三条）。 */
export const CATALOG_BASIS = '国卫医发〔2022〕6号 第十三条';
/** 依据二：辖区互认项目清单定期梳理并公示（第十五条）。 */
export const CATALOG_LIST_BASIS = '国卫医发〔2022〕6号 第十五条';

/* ------------------------------------------------------------------ *
 * R4 判定
 * ------------------------------------------------------------------ */

/**
 * R4 这一层只可能给出两种结论：符合互认目录 / 不可判定。
 *
 * **词表里没有「有差异」**——不是「暂时没判」，而是这一层结构上就表达不出
 * 「本院多收了钱」。多收不收是应收口径（第二十八条）的事，目录符合性管不着。
 */
export type CatalogVerdict = 'consistent' | 'undetermined';

export const CATALOG_VERDICTS: readonly CatalogVerdict[] = ['consistent', 'undetermined'];

export type CatalogStatus =
  /** 在清单内、带 HR 标志、范围覆盖本院。 */
  | 'in_catalog'
  /** 目录外项目。 */
  | 'not_in_catalog'
  /** 目录内但未标注互认标志（HR）。 */
  | 'no_hr_flag'
  /** 目录内、带 HR，但互认范围未覆盖本机构。 */
  | 'scope_not_covered'
  /** 未取到目录快照。 */
  | 'catalog_unavailable'
  /** 本条未带互认目录版本。 */
  | 'catalog_version_missing'
  /** 该版本快照本地没有（**不用其它版本代算**）。 */
  | 'catalog_version_not_found'
  /** 机构编码缺失，核对不了互认范围。 */
  | 'institution_code_missing'
  /** 项目编码缺失，核对不了是否在清单内。 */
  | 'project_code_missing';

export interface CatalogSubject {
  institution_code: string | null;
  project_code: string | null;
  /** 本条交付的互认目录版本。 */
  catalog_version: string | null;
  /** 项目名称（仅用于映射歧义时列候选，不参与判定）。 */
  project_name?: string | null;
}

export interface CatalogAssessment {
  status: CatalogStatus;
  /** R4 结论：符合互认目录 / 不可判定。永远不会是「有差异」。 */
  verdict: CatalogVerdict;
  /** 中文理由，逐条列出（医保办直接看）。 */
  reasons: string[];
  /** 依据条款号（逐条保留）。 */
  basis_clauses: string[];
  /** 命中的目录条目（不在清单内时为 null）。 */
  item: CatalogItem | null;
  /** 本条交付的目录版本。 */
  catalog_version: string | null;
  /** 判定时实际使用的目录版本（与交付版本一致；不一致时为本地快照版本）。 */
  used_catalog_version: string | null;
}

/** 各状态对应的依据条款号（与人工标注金标准的 expected_basis 对齐）。 */
const STATUS_BASIS: Record<CatalogStatus, readonly string[]> = {
  in_catalog: [CATALOG_BASIS, CATALOG_LIST_BASIS],
  not_in_catalog: [CATALOG_BASIS, CATALOG_LIST_BASIS],
  no_hr_flag: [CATALOG_BASIS],
  scope_not_covered: [CATALOG_LIST_BASIS],
  catalog_unavailable: [CATALOG_LIST_BASIS],
  catalog_version_missing: [CATALOG_LIST_BASIS],
  catalog_version_not_found: [CATALOG_LIST_BASIS],
  institution_code_missing: [CATALOG_LIST_BASIS],
  project_code_missing: [CATALOG_LIST_BASIS],
};

/** 状态 → 结论。目录符合性永远给不出「有差异」。 */
const STATUS_VERDICT: Record<CatalogStatus, CatalogVerdict> = {
  in_catalog: 'consistent',
  not_in_catalog: 'undetermined',
  no_hr_flag: 'undetermined',
  scope_not_covered: 'undetermined',
  catalog_unavailable: 'undetermined',
  catalog_version_missing: 'undetermined',
  catalog_version_not_found: 'undetermined',
  institution_code_missing: 'undetermined',
  project_code_missing: 'undetermined',
};

/**
 * 判定一条记录是否属于互认项目（R4）。
 *
 * 判定顺序刻意如此：先看有没有版本、能不能取到快照，再看项目在不在清单内，
 * 再看 HR 标志，最后看互认范围是否覆盖本院。**每一步都指名原因**——医保办
 * 拿到「不可判定」要知道去催平台补哪一列，而不是「判不了」。
 */
export function assessCatalogConformity(subject: CatalogSubject, catalog: CatalogSnapshot | null): CatalogAssessment {
  const institutionCode = (subject.institution_code ?? '').trim();
  const projectCode = (subject.project_code ?? '').trim();
  const version = (subject.catalog_version ?? '').trim();

  const finish = (
    status: CatalogStatus,
    reasons: string[],
    item: CatalogItem | null = null,
    usedVersion: string | null = null,
  ): CatalogAssessment => ({
    status,
    verdict: STATUS_VERDICT[status],
    reasons,
    basis_clauses: [...STATUS_BASIS[status]],
    item,
    catalog_version: version || null,
    used_catalog_version: usedVersion,
  });

  // 1) 目录快照不可用：本批不判，不用任何版本代算。
  if (!catalog) {
    return finish('catalog_unavailable', ['互认目录不可用：未取到目录快照，本批不判']);
  }

  // 2) 本条没带目录版本：无从核对清单（缺版本 ≠ 版本为空，更 ≠ 版本随便取一个）。
  if (version === '') {
    return finish(
      'catalog_version_missing',
      ['互认目录版本缺失：本条未带互认目录版本，无从核对互认项目清单'],
      null,
      catalog.version,
    );
  }

  // 3) 交付版本 ≠ 本地快照版本：该版本快照不在手，不用当前版本代算。
  if (catalog.version !== version) {
    return finish(
      'catalog_version_not_found',
      [`互认目录版本不在本地快照内：交付版本 ${version}，本地快照 ${catalog.version}（不用当前版本代算）`],
      null,
      catalog.version,
    );
  }

  // 4) 项目编码缺失：核对不了是否在清单内。
  if (projectCode === '') {
    return finish('project_code_missing', ['项目编码缺失：无法核对是否在互认项目清单内'], null, catalog.version);
  }

  // 5) 项目不在互认项目清单内 → 不可判定（**不是有差异**）。
  const item = catalog.items.find((i) => i.project_code === projectCode) ?? null;
  if (!item) {
    return finish(
      'not_in_catalog',
      [`项目 ${projectCode} 不在互认目录 ${catalog.version} 内（目录外项目不判减免，也不判本院多收）`],
      null,
      catalog.version,
    );
  }

  // 6) 未标注互认标志（HR）：未参加质量评价或评价不合格的项目不得标注。
  if (!item.hr_flag) {
    return finish('no_hr_flag', [`项目 ${projectCode} 未标注互认标志（HR），不得按互认减免`], item, catalog.version);
  }

  // 7) 互认范围未覆盖本机构：目录里带 HR，但这条互认只认指定机构。
  if (institutionCode === '') {
    return finish(
      'institution_code_missing',
      ['机构编码缺失：无法核对互认范围是否覆盖本机构'],
      item,
      catalog.version,
    );
  }
  if (item.scope.length > 0 && !item.scope.includes(institutionCode)) {
    return finish(
      'scope_not_covered',
      [`项目 ${projectCode} 的互认范围未覆盖本机构 ${institutionCode}`],
      item,
      catalog.version,
    );
  }

  return finish(
    'in_catalog',
    [`项目 ${projectCode} 在互认目录 ${catalog.version} 内、带 HR 标志，互认范围覆盖本机构 ${institutionCode}`],
    item,
    catalog.version,
  );
}

/* ------------------------------------------------------------------ *
 * 目录快照的读取（按版本冻结）
 * ------------------------------------------------------------------ */

export type SnapshotReadStatus = 'ok' | 'not_found' | 'version_mismatch' | 'invalid';

export interface SnapshotRead {
  status: SnapshotReadStatus;
  version: string;
  snapshot: CatalogSnapshot | null;
  /** 失败原因（中文，直接给医保办看）。 */
  error: string | null;
  /** 文件内实际写的版本（与请求版本不一致时给出）。 */
  found_version: string | null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/**
 * 校验并解析一份目录快照。
 *
 * 校验不是形式主义：目录快照若被改坏（items 缺字段、scope 传成字符串），
 * 后面 `item.scope.includes(...)` 会静默返回 false，把「范围覆盖」误判成
 * 「范围不覆盖」——一个假的原因比一个空的原因危险得多。
 */
export function parseCatalogSnapshot(raw: unknown, expectedVersion?: string): SnapshotRead {
  const fail = (status: SnapshotReadStatus, error: string, found: string | null = null): SnapshotRead => ({
    status,
    version: expectedVersion ?? '',
    snapshot: null,
    error,
    found_version: found,
  });

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail('invalid', '目录快照不是 JSON 对象');
  }
  const obj = raw as Record<string, unknown>;
  const version = typeof obj.version === 'string' ? obj.version.trim() : '';
  if (version === '') {
    return fail('invalid', '目录快照缺 version 字段');
  }
  if (expectedVersion && version !== expectedVersion) {
    return fail(
      'version_mismatch',
      `目录快照版本不符：请求版本 ${expectedVersion}，快照内版本 ${version}（不用其它版本代算）`,
      version,
    );
  }
  if (typeof obj.effective_date !== 'string' || obj.effective_date.trim() === '') {
    return fail('invalid', `目录快照 ${version} 缺 effective_date 字段`, version);
  }
  if (!Array.isArray(obj.items)) {
    return fail('invalid', `目录快照 ${version} 的 items 不是数组`, version);
  }

  const items: CatalogItem[] = [];
  for (const [i, rawItem] of (obj.items as unknown[]).entries()) {
    if (rawItem === null || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      return fail('invalid', `目录快照 ${version} 第 ${i + 1} 个条目不是对象`, version);
    }
    const it = rawItem as Record<string, unknown>;
    const projectCode = typeof it.project_code === 'string' ? it.project_code.trim() : '';
    if (projectCode === '') {
      return fail('invalid', `目录快照 ${version} 第 ${i + 1} 个条目缺 project_code`, version);
    }
    if (typeof it.hr_flag !== 'boolean') {
      return fail('invalid', `目录快照 ${version} 的条目 ${projectCode} 缺 hr_flag（布尔）`, version);
    }
    if (!isStringArray(it.scope)) {
      return fail('invalid', `目录快照 ${version} 的条目 ${projectCode} 的 scope 不是字符串数组`, version);
    }
    if (typeof it.waiver_ratio !== 'number' || !Number.isFinite(it.waiver_ratio)) {
      return fail('invalid', `目录快照 ${version} 的条目 ${projectCode} 缺 waiver_ratio（数值）`, version);
    }
    items.push({
      project_code: projectCode,
      name: typeof it.name === 'string' ? it.name : '',
      hr_flag: it.hr_flag,
      scope: it.scope.map((s) => s.trim()).filter((s) => s !== ''),
      waiver_ratio: it.waiver_ratio,
      mapped_insurance_code: typeof it.mapped_insurance_code === 'string' ? it.mapped_insurance_code.trim() : '',
    });
  }

  return {
    status: 'ok',
    version,
    snapshot: { version, effective_date: obj.effective_date.trim(), items },
    error: null,
    found_version: version,
  };
}

/**
 * 目录快照仓库：**按版本冻结**地读。
 *
 * 一个目录下每个版本一个文件（`<版本>.json`）。读某个版本只认那个版本的文件，
 * 文件不存在就说没有，**绝不拿目录里别的版本顶替**——这是「依据错在互认减免
 * 场景下等于真金白银错减免」那一条纪律在代码里的落点。
 */
export class CatalogStore {
  private readonly cache = new Map<string, SnapshotRead>();
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  /** 按版本读取；返回详细结果（区分「没有这个版本」与「这个版本坏了」）。 */
  readDetailed(version: string): SnapshotRead {
    const key = (version ?? '').trim();
    if (key === '') {
      return { status: 'invalid', version: '', snapshot: null, error: '互认目录版本为空', found_version: null };
    }
    const cached = this.cache.get(key);
    if (cached) return cached;

    const file = join(this.dir, `${key}.json`);
    let read: SnapshotRead;
    if (!existsSync(file)) {
      read = {
        status: 'not_found',
        version: key,
        snapshot: null,
        error: `互认目录版本 ${key} 的快照本地没有（不用其它版本代算）`,
        found_version: null,
      };
    } else {
      let raw: unknown = null;
      let parseError: string | null = null;
      try {
        raw = JSON.parse(readFileSync(file, 'utf8'));
      } catch (err) {
        parseError = (err as Error).message;
      }
      read =
        parseError === null
          ? parseCatalogSnapshot(raw, key)
          : {
              status: 'invalid',
              version: key,
              snapshot: null,
              error: `互认目录快照 ${key} 不是合法 JSON：${parseError}`,
              found_version: null,
            };
    }
    this.cache.set(key, read);
    return read;
  }

  /** 按版本读取快照；取不到返回 null（**不返回其它版本**）。 */
  read(version: string): CatalogSnapshot | null {
    const result = this.readDetailed(version);
    return result.status === 'ok' ? result.snapshot : null;
  }

  /** 本地已有的目录版本（供运维页展示「本地存着哪几个版本」）。 */
  listVersions(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -'.json'.length))
      .sort();
  }
}

/**
 * 按版本冻结读取目录快照（便捷入口）。
 *
 * 取不到就是取不到：返回 null，绝不返回「当前最新版本」那份。
 */
export function readCatalogSnapshot(version: string, dir: string): CatalogSnapshot | null {
  return new CatalogStore(dir).read(version);
}

/* ------------------------------------------------------------------ *
 * 目录码 → 医保编码 映射（随版本冻结，升级只增不改）
 * ------------------------------------------------------------------ */

export type MappingStatus =
  /** 映射已维护，可对上医保编码。 */
  | 'resolved'
  /** 项目在目录内，但本版本未维护「目录码 → 医保编码」映射。 */
  | 'missing_mapping'
  /** 同名项目在目录内对应多个目录码，跨机构同名不同码，无法认定是同一项。 */
  | 'ambiguous_name'
  /** 目录码不在本目录版本内（目录符合性由目录模块判，本模块不越界）。 */
  | 'project_not_in_catalog'
  /** 未取到目录快照，映射无从核对。 */
  | 'catalog_unavailable'
  /** 交付目录版本 ≠ 本地快照版本，不拿当前版本代算。 */
  | 'catalog_version_mismatch';

export interface MappingResolution {
  status: MappingStatus;
  /** 交付文件里的目录码。 */
  project_code: string;
  /** 交付文件里的项目名称（可能是空）。 */
  project_name: string | null;
  /** 解析出的医保编码；未解析出来时为 null。 */
  mapped_insurance_code: string | null;
  /** 缺哪条映射（缺映射时给出可直接去催平台补的那一条）。 */
  missing_mapping: string | null;
  /** 同名项目命中的候选目录码（歧义时列出，不替医保办选一个）。 */
  candidates: string[];
  reason: string;
}

export interface MappingSubject {
  project_code: string | null;
  project_name: string | null;
  catalog_version: string | null;
}

/**
 * 跨机构同名项目不同码的歧义处理：**以目录版本映射表为准**。
 *
 * 平台目录码、院内 HIS 医保编码、结算清单医保编码不是一套。同一项目名在不同
 * 机构可以挂不同目录码，因此不能凭项目名认定是同一项——必须由本目录版本的
 * 映射表把目录码落到医保编码上；映射没维护就说没维护，判「不可判定」，
 * 并指名缺哪一条，不替医保办猜。
 */
export function resolveCatalogMapping(subject: MappingSubject, catalog: CatalogSnapshot | null): MappingResolution {
  const projectCode = (subject.project_code ?? '').trim();
  const projectName = (subject.project_name ?? '').trim();

  if (!catalog) {
    return {
      status: 'catalog_unavailable',
      project_code: projectCode,
      project_name: projectName || null,
      mapped_insurance_code: null,
      missing_mapping: null,
      candidates: [],
      reason: '未取到互认目录快照，「目录码 → 医保编码」映射未核对（由目录符合性模块判定）',
    };
  }

  if (catalog.version !== (subject.catalog_version ?? '').trim()) {
    return {
      status: 'catalog_version_mismatch',
      project_code: projectCode,
      project_name: projectName || null,
      mapped_insurance_code: null,
      missing_mapping: null,
      candidates: [],
      reason: `互认目录版本不在本地快照内：交付版本 ${subject.catalog_version ?? ''}，本地快照 ${catalog.version}（不用当前版本代算）`,
    };
  }

  const item = catalog.items.find((i) => i.project_code === projectCode);
  if (!item) {
    // 目录码不在本版本内：若同一项目名在目录内挂了多个目录码，即跨机构同名不同码，
    // 凭名称认定是同一项就是猜 —— 判不可判定并把候选与缺口一起指名。
    const byName = projectName ? catalog.items.filter((i) => (i.name ?? '').trim() === projectName) : [];
    if (byName.length >= 2) {
      const candidates = byName.map((i) => i.project_code);
      return {
        status: 'ambiguous_name',
        project_code: projectCode,
        project_name: projectName,
        mapped_insurance_code: null,
        missing_mapping: `目录码 ${projectCode} → 医保编码（互认目录版本 ${catalog.version}；同名候选 ${candidates.join('、')}）`,
        candidates,
        reason: `同名项目跨机构目录码不同：项目「${projectName}」在本目录版本内对应 ${byName.length} 个目录码（${candidates.join('、')}），交付目录码 ${projectCode} 的医保编码映射未维护，不能凭项目名认定是同一项`,
      };
    }
    return {
      status: 'project_not_in_catalog',
      project_code: projectCode,
      project_name: projectName || null,
      mapped_insurance_code: null,
      missing_mapping: null,
      candidates: byName.map((i) => i.project_code),
      reason: `项目 ${projectCode} 不在互认目录 ${catalog.version} 内（目录符合性由目录模块判定）`,
    };
  }

  const mapped = (item.mapped_insurance_code ?? '').trim();
  if (mapped === '') {
    return {
      status: 'missing_mapping',
      project_code: projectCode,
      project_name: projectName || null,
      mapped_insurance_code: null,
      missing_mapping: `目录码 ${projectCode} → 医保编码（互认目录版本 ${catalog.version}）`,
      candidates: [],
      reason: `目录码 ${projectCode} 在互认目录 ${catalog.version} 内的「目录码 → 医保编码」映射未维护，无法确认本院收费行用的是哪一套编码`,
    };
  }

  return {
    status: 'resolved',
    project_code: projectCode,
    project_name: projectName || null,
    mapped_insurance_code: mapped,
    missing_mapping: null,
    candidates: [],
    reason: `目录码 ${projectCode} → 医保编码 ${mapped}（互认目录版本 ${catalog.version}）`,
  };
}

/* ------------------------------------------------------------------ *
 * 映射表仓库：三套编码，按版本冻结，升级只增不改
 * ------------------------------------------------------------------ */

export interface CatalogMappingRow {
  /** 互认目录版本（映射行随版本冻结）。 */
  catalog_version: string;
  /** 平台目录码。 */
  catalog_project_code: string;
  /** 结算清单口径的医保编码（来自目录快照的 mapped_insurance_code）。 */
  list_insurance_code: string;
  /** 院内 HIS 侧医保编码；本院尚未维护时为 null（→ 不可判定并指名缺哪条）。 */
  his_insurance_code: string | null;
}

/** 版本已冻结、不得改写历史映射行时抛出。 */
export class CatalogFrozenError extends Error {
  readonly code = 'catalog_version_frozen';
  readonly version: string;

  constructor(version: string, detail: string) {
    super(`互认目录版本 ${version} 已冻结：${detail}`);
    this.name = 'CatalogFrozenError';
    this.version = version;
  }
}

function sameSnapshot(a: CatalogSnapshot, b: CatalogSnapshot): boolean {
  if (a.version !== b.version || a.effective_date !== b.effective_date) return false;
  if (a.items.length !== b.items.length) return false;
  const key = (i: CatalogItem): string =>
    [i.project_code, i.name, String(i.hr_flag), i.scope.join('|'), String(i.waiver_ratio), i.mapped_insurance_code].join('');
  const left = a.items.map(key).sort();
  const right = b.items.map(key).sort();
  return left.join('') === right.join('');
}

/**
 * 映射表仓库。
 *
 * 三套编码在这里对齐：**平台目录码 → 结算清单医保编码 / 院内 HIS 医保编码**。
 * 目录码是平台给的，医保编码是医保口径给的，两者不是一套编码；本院 HIS 侧
 * 用哪一套，是本院自己的事，所以 HIS 侧编码单独维护，缺了就指名缺哪条。
 *
 * 冻结语义：
 *   · 同一版本重复登记且内容一致 → 幂等，什么都不做；
 *   · 同一版本重复登记但内容变了 → 抛 `catalog_version_frozen`（历史依据
 *     不能被后来的目录改写）；
 *   · 登记新版本 → **新增**映射行，老版本的行原样留着。
 */
export class CatalogRegistry {
  private readonly snapshots = new Map<string, CatalogSnapshot>();
  private readonly rows = new Map<string, CatalogMappingRow[]>();
  private readonly hisCodes = new Map<string, Map<string, string>>();

  /** 登记一个目录版本（冻结该版本的映射行）。 */
  register(snapshot: CatalogSnapshot, options: { hisInsuranceCodes?: Record<string, string> } = {}): void {
    const version = (snapshot.version ?? '').trim();
    if (version === '') throw new CatalogFrozenError(version, '目录快照缺 version');

    const existing = this.snapshots.get(version);
    if (existing) {
      if (!sameSnapshot(existing, snapshot)) {
        throw new CatalogFrozenError(version, '该版本的目录内容已被改写，历史映射行不得覆盖');
      }
      // 内容一致 → 幂等；HIS 侧编码允许补录，但不得改写已登记的值。
      this.mergeHisCodes(version, options.hisInsuranceCodes ?? {});
      return;
    }

    this.snapshots.set(version, snapshot);
    this.rows.set(
      version,
      snapshot.items.map((item) => ({
        catalog_version: version,
        catalog_project_code: item.project_code,
        list_insurance_code: (item.mapped_insurance_code ?? '').trim(),
        his_insurance_code: (options.hisInsuranceCodes ?? {})[item.project_code] ?? null,
      })),
    );
    this.mergeHisCodes(version, options.hisInsuranceCodes ?? {});
  }

  private mergeHisCodes(version: string, codes: Record<string, string>): void {
    const bucket = this.hisCodes.get(version) ?? new Map<string, string>();
    for (const [code, insuranceCode] of Object.entries(codes)) {
      const existing = bucket.get(code);
      if (existing !== undefined && existing !== insuranceCode) {
        throw new CatalogFrozenError(version, `目录码 ${code} 的院内 HIS 医保编码已登记为 ${existing}，不得改写`);
      }
      bucket.set(code, insuranceCode);
    }
    this.hisCodes.set(version, bucket);
    // 同步到该版本的映射行（HIS 编码是登记时补的，不改目录内容本身）。
    const rows = this.rows.get(version);
    if (rows) {
      for (const row of rows) {
        if (row.his_insurance_code === null && bucket.has(row.catalog_project_code)) {
          row.his_insurance_code = bucket.get(row.catalog_project_code) ?? null;
        }
      }
    }
  }

  /** 按版本 + 目录码取映射行；取不到返回 null（**不跨版本回退**）。 */
  resolve(version: string, catalogProjectCode: string): CatalogMappingRow | null {
    const rows = this.rows.get((version ?? '').trim());
    if (!rows) return null;
    return rows.find((r) => r.catalog_project_code === catalogProjectCode) ?? null;
  }

  /** 已登记的版本（登记顺序）。 */
  versions(): string[] {
    return [...this.snapshots.keys()];
  }

  /** 全部映射行（按版本登记顺序展开）。 */
  mappingRows(): CatalogMappingRow[] {
    const out: CatalogMappingRow[] = [];
    for (const version of this.snapshots.keys()) {
      out.push(...(this.rows.get(version) ?? []));
    }
    return out;
  }
}
