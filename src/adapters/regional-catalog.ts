/**
 * 取数适配层③：区域平台互认目录 HTTP GET。
 *
 * 互认目录是「这条减免到底算不算互认项目」的唯一权威依据（国卫医发〔2022〕6号
 * 第十三条 / 第十五条）。目录按**版本**发布，批次交付的是哪个版本，就只用
 * 那个版本判定。
 *
 * 这条取数路最要紧的一条是 **404 的语义**：
 *
 * > 该版本已被平台清理 → **整批不可判定**，绝不拿当前版本代算。
 *
 * 拿今天的目录去算上个月的减免，结论看着像样但**依据是错的**；而依据错在
 * 互认减免这个场景下，等于把真金白银的错减免提交上去。所以本适配器有一条
 * 不可让步的纪律：**任何失败都不返回别的版本**——`used_other_version` 恒为
 * `false`，`used_version` 在失败时恒为 `null`。
 *
 * 四类失败各有各的处置：
 *
 * | 失败 | 处置 | 能不能重试 |
 * |---|---|---|
 * | 401 凭据失效 | 显式报凭据失效并**停该批**，不静默重试掩盖 | 不能（配置问题） |
 * | 404 版本已被清理 | **整批不可判定**，不拿当前版本代算 | 不能（平台已清理） |
 * | 5xx 或超时 | 指数退避 ≤3 次，仍失败则挂起并留 error_code | 能（平台抖动） |
 * | 响应不合法 | 显式报错并指名哪一项不对 | 不能（口径问题） |
 *
 * 凭据只从环境变量读（代码内无硬编码）：`REGIONAL_PLATFORM_BASE_URL` /
 * `REGIONAL_PLATFORM_TOKEN`；缺任一项 → **指名缺哪个变量**，拒绝启动。
 *
 * 源产品对应实现：`github_ref/buzz/crates/buzz-agent/src/databricks.rs`
 * ——`StrictWorkspace`（基址必须是显式 HTTPS 源，不带 userinfo / query /
 * fragment）+ `redirect::Policy::none()`（不跟随重定向）+ 显式超时 +
 * 「错误详情不得外泄」。本文件把这四条搬进互认目录这条路上，并叠上
 * `buzz-db/src/runtime/connection_observability.rs` 的形状：**固定词表的
 * 请求步骤与终态、超时单独成一类、轨迹里只记变量名不记凭据值**。
 */
import { parseCatalogSnapshot, type CatalogSnapshot } from '../rules/catalog.ts';
import { isKnownErrorCode, type ErrorCode } from '../workflow/errors.ts';
import type { RegionalHttpClient, RegionalHttpResponse } from './regional-http.ts';

/* ------------------------------------------------------------------ *
 * 环境变量与端点
 * ------------------------------------------------------------------ */

/** 区域平台基址环境变量（不是密钥，但同样只走环境变量，不进代码）。 */
export const REGIONAL_BASE_URL_ENV_VAR = 'REGIONAL_PLATFORM_BASE_URL';

/** 区域平台令牌环境变量（**只有名字**，审计记名不记值）。 */
export const REGIONAL_TOKEN_ENV_VAR = 'REGIONAL_PLATFORM_TOKEN';

/** 互认目录端点（按版本取一份目录快照）。 */
export const REGIONAL_CATALOG_PATH = '/api/v1/interop/mutual-recognition/catalog';

/** 互认目录版本清单端点（平台侧当前还留着哪些版本）。 */
export const REGIONAL_CATALOG_VERSIONS_PATH = '/api/v1/interop/mutual-recognition/catalog/versions';

/* ------------------------------------------------------------------ *
 * 固定词表
 * ------------------------------------------------------------------ */

/** 本适配器的固定错误码词表（无自由文本状态）。 */
export const REGIONAL_CATALOG_ERROR_CODES = {
  /** 基址不合法（不是显式源、带 userinfo、带 query 等）。 */
  baseUrlInvalid: 'regional_base_url_invalid',
  /** 凭据不齐（缺哪个环境变量指名哪个）。 */
  credentialsIncomplete: 'regional_credentials_incomplete',
  /** 401：令牌失效或被拒。 */
  credentialsExpired: 'regional_credentials_expired',
  /** 404：该目录版本已被平台清理。 */
  versionNotFound: 'regional_catalog_version_not_found',
  /** 令牌含非法字符（放不进 HTTP 请求头，或含 CR/LF 请求头注入风险）。 */
  credentialsInvalid: 'regional_credentials_invalid',
  /** 5xx / 网络不可达。 */
  unreachable: 'regional_catalog_unreachable',
  /** 超时。 */
  timeout: 'regional_catalog_timeout',
  /** 响应体不是合法目录快照（JSON 不合法或字段缺失）。 */
  invalidResponse: 'regional_catalog_invalid_response',
  /** 其它 4xx（请求被拒）。 */
  requestRejected: 'regional_catalog_request_rejected',
  /** 3xx：平台把请求重定向到别处（不跟随）。 */
  redirectRejected: 'regional_catalog_redirect_rejected',
} as const;

export type RegionalCatalogErrorCode =
  (typeof REGIONAL_CATALOG_ERROR_CODES)[keyof typeof REGIONAL_CATALOG_ERROR_CODES];

/** 错误码 → 院内说法 + 能不能重试。 */
export const REGIONAL_CATALOG_ERROR_SPECS: Record<
  RegionalCatalogErrorCode,
  { label_zh: string; retryable: boolean }
> = {
  regional_base_url_invalid: {
    label_zh: '区域平台基址不合法（须是显式 https 源，且不带用户名、查询串与片段）',
    retryable: false,
  },
  regional_credentials_incomplete: {
    label_zh: '区域平台对接凭据不齐（缺哪个环境变量就指名哪个）',
    retryable: false,
  },
  regional_credentials_invalid: {
    label_zh: '区域平台令牌含非法字符（放不进 HTTP 请求头，或含 CR/LF 请求头注入风险）',
    retryable: false,
  },
  regional_credentials_expired: {
    label_zh: '区域平台对接令牌失效或被拒（401）',
    retryable: false,
  },
  regional_catalog_version_not_found: {
    label_zh: '该互认目录版本已被区域平台清理（404），整批不可判定，不拿当前版本代算',
    retryable: false,
  },
  regional_catalog_unreachable: {
    label_zh: '区域平台互认目录取不到（5xx 或网络不可达）',
    retryable: true,
  },
  regional_catalog_timeout: {
    label_zh: '区域平台互认目录请求超时',
    retryable: true,
  },
  regional_catalog_invalid_response: {
    label_zh: '区域平台回的不是合法互认目录快照',
    retryable: false,
  },
  regional_catalog_request_rejected: {
    label_zh: '区域平台拒绝了本次目录请求',
    retryable: false,
  },
  regional_catalog_redirect_rejected: {
    label_zh: '区域平台把目录请求重定向到别处（不跟随，令牌不外带）',
    retryable: false,
  },
};

/**
 * 取数结局词表（固定词表，不与其它失败混在一起）。
 *
 * `timed_out` 单独成一类——超时与「平台报错」在结算日的处置完全不同：
 * 超时等平台恢复即可，报错要人去查配置。
 */
export const REGIONAL_CATALOG_OUTCOMES = [
  'succeeded',
  'version_not_found',
  'credentials_expired',
  'unreachable',
  'timed_out',
  'invalid_response',
  'rejected',
] as const;

export type RegionalCatalogOutcome = (typeof REGIONAL_CATALOG_OUTCOMES)[number];

/** 请求步骤词表（源产品 connection_observability 的同一形状）。 */
export const REGIONAL_REQUEST_STEPS = [
  'send_request',
  'read_body',
  'parse_json',
  'validate_snapshot',
] as const;
export type RegionalRequestStep = (typeof REGIONAL_REQUEST_STEPS)[number];

/** 请求终态词表：超时**单独成一类**。 */
export const REGIONAL_REQUEST_OUTCOMES = ['succeeded', 'failed', 'timed_out', 'cancelled'] as const;
export type RegionalRequestOutcome = (typeof REGIONAL_REQUEST_OUTCOMES)[number];

/** 请求轨迹的一行（标签里不放凭据值，只放固定码与步骤）。 */
export interface RegionalTraceEntry {
  step: RegionalRequestStep;
  outcome: RegionalRequestOutcome;
  elapsed_ms: number;
  error_code: RegionalCatalogErrorCode | null;
}

/* ------------------------------------------------------------------ *
 * 适配器错误
 * ------------------------------------------------------------------ */

/** 适配器抛出的错误：固定码 + 给人看的说明 + 可否重试。 */
export class RegionalCatalogError extends Error {
  readonly code: RegionalCatalogErrorCode;
  readonly reason_zh: string;
  readonly retryable: boolean;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: RegionalCatalogErrorCode,
    reason_zh: string,
    details: Record<string, unknown> = {},
  ) {
    super(reason_zh);
    this.name = 'RegionalCatalogError';
    this.code = code;
    this.reason_zh = reason_zh;
    this.retryable = REGIONAL_CATALOG_ERROR_SPECS[code].retryable;
    this.details = Object.freeze({ ...details });
  }
}

/**
 * 适配器错误码 → 流程引擎错误码。
 *
 * 流程引擎的错误码词表是全局的（`src/workflow/errors.ts`），本适配器只做
 * **归类**：同一个失败在引擎里要挂成哪个码，决定了批次停在哪、界面怎么提示。
 *
 * - 404 → `catalog_not_found`（词表里已有的「互认目录版本在区域平台已被清理」）；
 * - 401 → `platform_credentials_expired`（区域平台令牌失效，与经办人侧的
 *   `credentials_expired` 区分开：一个是平台不认令牌，一个是人没权限）；
 * - 5xx / 超时 → `source_unreachable`（取数来源不可达，等平台恢复后重取）；
 * - 响应不合法 → `webhook_failed`（外部调用失败——不是来源不可达，是回的东西不对）。
 */
export const REGIONAL_TO_WORKFLOW_ERROR_CODE: Record<RegionalCatalogErrorCode, ErrorCode> = {
  regional_base_url_invalid: 'integration_config_invalid',
  regional_credentials_incomplete: 'platform_credentials_expired',
  regional_credentials_invalid: 'integration_config_invalid',
  regional_credentials_expired: 'platform_credentials_expired',
  regional_catalog_version_not_found: 'catalog_not_found',
  regional_catalog_unreachable: 'source_unreachable',
  regional_catalog_timeout: 'source_unreachable',
  regional_catalog_invalid_response: 'webhook_failed',
  regional_catalog_request_rejected: 'webhook_failed',
  regional_catalog_redirect_rejected: 'webhook_failed',
};

/**
 * 把适配器错误码投影成流程引擎错误码。
 *
 * 词表外的码一律落到 `source_unreachable`（最保守：当作取不到，等平台恢复
 * 后重取），**不**就地新增一个引擎码——引擎错误码词表不被运行期数据撑大。
 */
export function regionalWorkflowErrorCode(code: RegionalCatalogErrorCode): ErrorCode {
  const mapped = REGIONAL_TO_WORKFLOW_ERROR_CODE[code];
  if (mapped && isKnownErrorCode(mapped)) return mapped;
  return 'source_unreachable';
}

/* ------------------------------------------------------------------ *
 * 基址与凭据
 * ------------------------------------------------------------------ */

/** 规范化的区域平台端点。 */
export interface RegionalEndpoint {
  /** 规范化基址（无尾斜杠）。 */
  base_url: string;
  /** 协议。 */
  scheme: 'http' | 'https';
  /** 主机（含端口）。 */
  host: string;
  /** 路径前缀（无尾斜杠；根为 ''）。 */
  path_prefix: string;
}

/** 回环主机（本地联调用；生产内网平台请用 https 或 TLS 网关）。 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '[::1]']);

/**
 * 严格解析区域平台基址。
 *
 * 借的是源产品 `StrictWorkspace`（`databricks.rs:121-174`）的纪律：
 * 基址必须是**显式的源**，不带 userinfo（`https://user:pass@host` 会把口令
 * 混进 URL，日志一打就漏）、不带查询串与片段、不含控制字符、不带尾斜杠
 * 歧义。源侧还要求 `path == "/"`；本产品放宽到「允许路径前缀」——区域平台
 * 常挂在网关子路径下（如 `/interop`），但尾斜杠仍然规范化掉。
 *
 * 协议：**默认只接受 https**。回环主机（127.0.0.1 / ::1 / localhost）允许
 * http，那是本地联调用的平台，不是在生产里明文传令牌。
 */
export function parseRegionalBaseUrl(raw: string): RegionalEndpoint {
  const value = (raw ?? '').trim();
  if (value === '') {
    throw new RegionalCatalogError(
      REGIONAL_CATALOG_ERROR_CODES.baseUrlInvalid,
      `区域平台基址为空（${REGIONAL_BASE_URL_ENV_VAR} 未配置）`,
      { env_var: REGIONAL_BASE_URL_ENV_VAR },
    );
  }
  if (/[\s\x00-\x1F\x7F]/.test(value)) {
    throw new RegionalCatalogError(
      REGIONAL_CATALOG_ERROR_CODES.baseUrlInvalid,
      '区域平台基址含空白或控制字符',
      { env_var: REGIONAL_BASE_URL_ENV_VAR },
    );
  }
  if (value.includes('@')) {
    throw new RegionalCatalogError(
      REGIONAL_CATALOG_ERROR_CODES.baseUrlInvalid,
      '区域平台基址不得带用户名或口令（https://user:pass@host 会把口令写进 URL）',
      { env_var: REGIONAL_BASE_URL_ENV_VAR },
    );
  }
  if (value.includes('?') || value.includes('#')) {
    throw new RegionalCatalogError(
      REGIONAL_CATALOG_ERROR_CODES.baseUrlInvalid,
      '区域平台基址不得带查询串或片段',
      { env_var: REGIONAL_BASE_URL_ENV_VAR },
    );
  }

  const schemeMatch = /^(https?):\/\/([^/]+)(\/.*)?$/i.exec(value);
  if (!schemeMatch) {
    throw new RegionalCatalogError(
      REGIONAL_CATALOG_ERROR_CODES.baseUrlInvalid,
      '区域平台基址不合法：须是显式的 https:// 源（缺协议、缺主机或含非法字符）',
      { env_var: REGIONAL_BASE_URL_ENV_VAR },
    );
  }
  const scheme = schemeMatch[1].toLowerCase() as 'http' | 'https';
  const authority = schemeMatch[2].toLowerCase();
  const rawPath = schemeMatch[3] ?? '';

  // 主机与端口分开：回环判定看的是主机名，不是「主机:端口」整串。
  const portMatch = /^(.*?)(?::(\d+))?$/.exec(authority);
  const hostname = portMatch?.[1] ?? authority;

  if (scheme === 'http' && !LOOPBACK_HOSTS.has(hostname)) {
    throw new RegionalCatalogError(
      REGIONAL_CATALOG_ERROR_CODES.baseUrlInvalid,
      '区域平台基址必须是 https（明文 http 只允许回环主机用于本地联调）',
      { env_var: REGIONAL_BASE_URL_ENV_VAR, host: hostname },
    );
  }
  if (hostname === '') {
    throw new RegionalCatalogError(
      REGIONAL_CATALOG_ERROR_CODES.baseUrlInvalid,
      '区域平台基址缺主机名',
      { env_var: REGIONAL_BASE_URL_ENV_VAR },
    );
  }

  const pathPrefix = rawPath.replace(/\/+$/, '');
  return {
    base_url: `${scheme}://${authority}${pathPrefix}`,
    scheme,
    host: authority,
    path_prefix: pathPrefix,
  };
}

/** 区域平台对接配置（基址 + 令牌）。 */
export interface RegionalCredentials {
  endpoint: RegionalEndpoint;
  /** 令牌值（**只在内存里**，不进轨迹、不进日志、不进错误文本）。 */
  token: string;
  /** 凭据来源变量名（留痕只记名不记值）。 */
  source_env_vars: string[];
}

/**
 * 解析区域平台对接配置；缺任何一项 → 报错并**指名缺哪个变量**。
 *
 * 缺凭据不是「用默认值接着跑」的场景：拿空令牌去请求，只会得到一个含义
 * 不明的 401。指名之后，信息科照着环境变量名补齐即可。
 */
export function resolveRegionalCredentials(env: NodeJS.ProcessEnv = process.env): RegionalCredentials {
  const missing: string[] = [];
  const baseRaw = (env[REGIONAL_BASE_URL_ENV_VAR] ?? '').trim();
  const token = env[REGIONAL_TOKEN_ENV_VAR] ?? '';
  if (baseRaw === '') missing.push(REGIONAL_BASE_URL_ENV_VAR);
  if (token.trim() === '') missing.push(REGIONAL_TOKEN_ENV_VAR);
  if (missing.length > 0) {
    throw new RegionalCatalogError(
      REGIONAL_CATALOG_ERROR_CODES.credentialsIncomplete,
      `区域平台对接凭据不齐：缺环境变量 ${missing.join('、')}`,
      { missing_env_vars: missing },
    );
  }
  // 令牌必须能原样放进 HTTP 请求头：只允许可打印 ASCII，且**不得含 CR/LF**
  // （含 CR/LF 就是请求头注入 —— 一行 `\r\n` 能把第二个请求头塞进去）。
  // 中文或其它非 ASCII 字符会让 HTTP 客户端在发包前就抛 TypeError，
  // 那种失败连「连不上」都算不上，只会让排障的人怀疑网络。
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new RegionalCatalogError(
      REGIONAL_CATALOG_ERROR_CODES.credentialsInvalid,
      `区域平台令牌含非法字符：${REGIONAL_TOKEN_ENV_VAR} 只能包含可打印 ASCII（不能有空格、换行或中文）`,
      { env_var: REGIONAL_TOKEN_ENV_VAR },
    );
  }
  return {
    endpoint: parseRegionalBaseUrl(baseRaw),
    token,
    source_env_vars: [REGIONAL_BASE_URL_ENV_VAR, REGIONAL_TOKEN_ENV_VAR],
  };
}

/** 按版本取目录快照的 URL（同一个源，不跨源）。 */
export function buildCatalogUrl(endpoint: RegionalEndpoint, version: string): string {
  return `${endpoint.base_url}${REGIONAL_CATALOG_PATH}?version=${encodeURIComponent(version)}`;
}

/** 目录版本清单的 URL。 */
export function buildVersionsUrl(endpoint: RegionalEndpoint): string {
  return `${endpoint.base_url}${REGIONAL_CATALOG_VERSIONS_PATH}`;
}

/* ------------------------------------------------------------------ *
 * 取数结果
 * ------------------------------------------------------------------ */

/** 取数结果。 */
export interface RegionalCatalogResult {
  /** 是否取到（false = 未取到 → 该版本整批不可判定）。 */
  ok: boolean;
  /** 取到的目录快照；失败时为 null（**不返回任何别的版本**）。 */
  snapshot: CatalogSnapshot | null;
  /** 请求的版本（请求什么就记什么）。 */
  requested_version: string;
  /** 实际用到的版本；失败或版本不符时为 null。 */
  used_version: string | null;
  /**
   * 是否用别的版本代算过。
   *
   * 本适配器**恒为 false**——它把这条纪律写成了类型上的不变量，好过只写在
   * 注释里让人指望。测试直接断言它。
   */
  used_other_version: false;
  outcome: RegionalCatalogOutcome;
  error_code: RegionalCatalogErrorCode | null;
  /** 中文原因（失败时，指名缺什么 / 为什么不行）。 */
  reason_zh: string | null;
  /** 能不能重试（配置类与口径类一律 false）。 */
  retryable: boolean;
  /** 实际尝试次数。 */
  attempts: number;
  /** 请求轨迹（固定词表，无敏感值）。 */
  trace: RegionalTraceEntry[];
  /** 平台侧仍留着的其它目录版本（**仅供诊断，绝不用于代算**）。 */
  available_versions: string[] | null;
  notes: string[];
}

/* ------------------------------------------------------------------ *
 * 取数
 * ------------------------------------------------------------------ */

/** 请求超时默认 5 秒。 */
export const DEFAULT_REGIONAL_TIMEOUT_MS = 5000;

/** 可重试失败（5xx / 网络不可达）的最大尝试次数。 */
export const DEFAULT_REGIONAL_MAX_ATTEMPTS = 3;

/** 退避基数（毫秒）；第 n 次失败后等 `backoff_ms × 2^(n-1)`。 */
export const DEFAULT_REGIONAL_BACKOFF_MS = 200;

export interface RegionalCatalogFetchOptions {
  /** 要取哪个版本的目录。 */
  version: string;
  /** HTTP 客户端；不给时用真实 `fetch` 客户端。 */
  client?: RegionalHttpClient;
  /** 对接配置；不给时从环境变量解析（缺项 → 凭据不齐）。 */
  credentials?: RegionalCredentials;
  env?: NodeJS.ProcessEnv;
  /** 超时上限（毫秒）。 */
  timeout_ms?: number;
  /** 可重试失败的最大尝试次数。 */
  max_attempts?: number;
  /** 退避基数（毫秒）；测试用 0。 */
  backoff_ms?: number;
  /** 时钟（测试可注入固定时钟，保证轨迹可复现）。 */
  now?: () => number;
}

/**
 * HTTP 状态码 → 结局 + 错误码 + 能不能重试。
 *
 * 只有 **5xx** 与网络类失败才重试：401 是令牌问题、404 是版本被清理、
 * 其它 4xx 是请求本身不对——重试一百次也是错的，重试只是把结算日拖长。
 */
export function classifyCatalogStatus(status: number): {
  outcome: RegionalCatalogOutcome;
  error_code: RegionalCatalogErrorCode | null;
  retryable: boolean;
  reason_zh: string;
} {
  if (status === 401) {
    return {
      outcome: 'credentials_expired',
      error_code: REGIONAL_CATALOG_ERROR_CODES.credentialsExpired,
      retryable: false,
      reason_zh: `区域平台拒绝本次请求：令牌失效或无权限（HTTP 401）——请信息科核对 ${REGIONAL_TOKEN_ENV_VAR}`,
    };
  }
  if (status === 404) {
    return {
      outcome: 'version_not_found',
      error_code: REGIONAL_CATALOG_ERROR_CODES.versionNotFound,
      retryable: false,
      reason_zh:
        '区域平台上已找不到该互认目录版本（HTTP 404）：该版本已被平台清理，本批整批不可判定，' +
        '不拿当前版本代算',
    };
  }
  if (status >= 300 && status < 400) {
    return {
      outcome: 'rejected',
      error_code: REGIONAL_CATALOG_ERROR_CODES.redirectRejected,
      retryable: false,
      reason_zh: `区域平台把目录请求重定向到别处（HTTP ${status}）：不跟随，令牌不外带`,
    };
  }
  if (status >= 500) {
    return {
      outcome: 'unreachable',
      error_code: REGIONAL_CATALOG_ERROR_CODES.unreachable,
      retryable: true,
      reason_zh: `区域平台互认目录服务异常（HTTP ${status}）`,
    };
  }
  if (status >= 400) {
    return {
      outcome: 'rejected',
      error_code: REGIONAL_CATALOG_ERROR_CODES.requestRejected,
      retryable: false,
      reason_zh: `区域平台拒绝了本次目录请求（HTTP ${status}）`,
    };
  }
  return {
    outcome: 'succeeded',
    error_code: null,
    retryable: false,
    reason_zh: '',
  };
}

/**
 * 取一份互认目录快照。
 *
 * 任何**预期内**的失败都**不抛异常**，而是返回 `ok: false` 的结果并带固定
 * 错误码与中文原因——调用方要做的只是把它转成「整批不可判定」，不是去 catch
 * 一堆各不相同的异常。凭据不齐这类**启动期**问题由
 * `resolveRegionalCredentials` 直接抛出（拒绝启动，指名缺哪个变量）。
 *
 * 404 的处置写死在两处：①`used_other_version` 恒为 false；②`used_version`
 * 在失败时恒为 null。拿今天的目录算上个月的减免，依据就是错的。
 */
export async function fetchRegionalCatalog(
  options: RegionalCatalogFetchOptions,
): Promise<RegionalCatalogResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.timeout_ms ?? DEFAULT_REGIONAL_TIMEOUT_MS;
  const maxAttempts = Math.max(1, options.max_attempts ?? DEFAULT_REGIONAL_MAX_ATTEMPTS);
  const backoffMs = options.backoff_ms ?? DEFAULT_REGIONAL_BACKOFF_MS;
  const trace: RegionalTraceEntry[] = [];

  const requestedVersion = (options.version ?? '').trim();
  const base: RegionalCatalogResult = {
    ok: false,
    snapshot: null,
    requested_version: requestedVersion,
    used_version: null,
    used_other_version: false,
    outcome: 'invalid_response',
    error_code: null,
    reason_zh: null,
    retryable: false,
    attempts: 0,
    trace,
    available_versions: null,
    notes: [],
  };

  let credentials: RegionalCredentials;
  try {
    credentials = options.credentials ?? resolveRegionalCredentials(env);
  } catch (err) {
    const failure =
      err instanceof RegionalCatalogError
        ? err
        : new RegionalCatalogError(REGIONAL_CATALOG_ERROR_CODES.credentialsIncomplete, String(err));
    return {
      ...base,
      error_code: failure.code,
      reason_zh: failure.reason_zh,
      retryable: failure.retryable,
      notes: [`凭据或基址不齐，未发起任何请求：${failure.reason_zh}`],
    };
  }

  if (requestedVersion === '') {
    return {
      ...base,
      error_code: REGIONAL_CATALOG_ERROR_CODES.invalidResponse,
      reason_zh: '互认目录版本为空：不指定版本无从取目录，本批不可判定',
      notes: ['未发起任何请求：请求版本为空'],
    };
  }

  const client = options.client ?? (await createRealHttpClient());
  const url = buildCatalogUrl(credentials.endpoint, requestedVersion);
  const headers = {
    Authorization: `Bearer ${credentials.token}`,
    Accept: 'application/json',
  };

  let attempts = 0;
  let lastFailure: {
    code: RegionalCatalogErrorCode;
    retryable: boolean;
    reason_zh: string;
    outcome: RegionalCatalogOutcome;
  } | null = null;

  while (attempts < maxAttempts) {
    attempts += 1;
    const startedAt = now();

    let response: RegionalHttpResponse;
    try {
      response = await withTimeout(
        () => client.get({ url, method: 'GET', headers, timeout_ms: timeoutMs }),
        timeoutMs,
      );
    } catch (err) {
      const isTimeout = err instanceof TimeoutSignal;
      const code = isTimeout
        ? REGIONAL_CATALOG_ERROR_CODES.timeout
        : REGIONAL_CATALOG_ERROR_CODES.unreachable;
      trace.push({
        step: 'send_request',
        outcome: isTimeout ? 'timed_out' : 'failed',
        elapsed_ms: Math.max(0, now() - startedAt),
        error_code: code,
      });
      lastFailure = {
        code,
        retryable: true,
        outcome: isTimeout ? 'timed_out' : 'unreachable',
        reason_zh: isTimeout
          ? `区域平台互认目录请求超时（上限 ${timeoutMs} 毫秒）`
          : `区域平台互认目录连不上：${err instanceof Error ? err.message : String(err)}`,
      };
      if (attempts < maxAttempts) {
        await sleep(backoffMs * 2 ** (attempts - 1));
        continue;
      }
      break;
    }

    trace.push({
      step: 'send_request',
      outcome: 'succeeded',
      elapsed_ms: Math.max(0, now() - startedAt),
      error_code: null,
    });

    const classified = classifyCatalogStatus(response.status);
    if (response.status !== 200) {
      // 非 200：按固定词表归类。401 / 404 / 其它 4xx **一次都不重试**；
      // 5xx 才退避重试。
      const errorCode = classified.error_code ?? REGIONAL_CATALOG_ERROR_CODES.invalidResponse;
      if (classified.retryable && attempts < maxAttempts) {
        trace.push({
          step: 'read_body',
          outcome: 'failed',
          elapsed_ms: 0,
          error_code: errorCode,
        });
        lastFailure = {
          code: errorCode,
          retryable: true,
          outcome: classified.outcome,
          reason_zh: classified.reason_zh,
        };
        await sleep(backoffMs * 2 ** (attempts - 1));
        continue;
      }
      trace.push({
        step: 'read_body',
        outcome: 'failed',
        elapsed_ms: 0,
        error_code: errorCode,
      });
      return {
        ...base,
        outcome: classified.outcome,
        error_code: errorCode,
        reason_zh: classified.reason_zh,
        retryable: classified.retryable,
        attempts,
        notes: notesForFailure(errorCode, attempts, maxAttempts),
      };
    }

    // 200：解析响应体。
    const bodyStartedAt = now();
    let raw: unknown = null;
    let parseError: string | null = null;
    try {
      raw = JSON.parse(response.body);
    } catch (err) {
      parseError = err instanceof Error ? err.message : String(err);
    }
    trace.push({
      step: 'parse_json',
      outcome: parseError === null ? 'succeeded' : 'failed',
      elapsed_ms: Math.max(0, now() - bodyStartedAt),
      error_code: parseError === null ? null : REGIONAL_CATALOG_ERROR_CODES.invalidResponse,
    });
    if (parseError !== null) {
      const failure = {
        code: REGIONAL_CATALOG_ERROR_CODES.invalidResponse,
        outcome: 'invalid_response' as RegionalCatalogOutcome,
        retryable: false,
        reason_zh: `区域平台回的不是合法 JSON：${parseError}`,
      };
      return {
        ...base,
        outcome: failure.outcome,
        error_code: failure.code,
        reason_zh: failure.reason_zh,
        retryable: false,
        attempts,
        notes: [`平台回带 ${response.body.length} 字节响应体，不是合法 JSON`],
      };
    }

    const parsed = parseCatalogSnapshot(raw, requestedVersion);
    trace.push({
      step: 'validate_snapshot',
      outcome: parsed.status === 'ok' ? 'succeeded' : 'failed',
      elapsed_ms: Math.max(0, now() - bodyStartedAt),
      error_code:
        parsed.status === 'ok' ? null : REGIONAL_CATALOG_ERROR_CODES.invalidResponse,
    });
    if (parsed.status !== 'ok') {
      const reasonZh =
        parsed.status === 'version_mismatch'
          ? `区域平台回带的互认目录版本与请求版本不符：请求 ${requestedVersion}，平台回带 ${parsed.found_version ?? '（空）'}——` +
            '不拿平台回带的版本代算，本批不可判定'
          : `区域平台回的不是合法互认目录快照：${parsed.error ?? '（未说明原因）'}`;
      return {
        ...base,
        outcome: 'invalid_response',
        error_code: REGIONAL_CATALOG_ERROR_CODES.invalidResponse,
        reason_zh: reasonZh,
        retryable: false,
        attempts,
        notes: [
          parsed.status === 'version_mismatch'
            ? '平台回带的版本与请求版本不一致，按「版本不符即不可判定」处理，未使用回带版本'
            : '平台响应未通过目录快照字段校验',
        ],
      };
    }

    return {
      ...base,
      ok: true,
      snapshot: parsed.snapshot,
      used_version: parsed.snapshot?.version ?? null,
      outcome: 'succeeded',
      error_code: null,
      reason_zh: null,
      retryable: false,
      attempts,
      notes: [
        `取到互认目录版本 ${parsed.snapshot?.version}（生效日 ${parsed.snapshot?.effective_date}，${parsed.snapshot?.items.length} 个项目）`,
      ],
    };
  }

  const failure = lastFailure!;
  return {
    ...base,
    outcome: failure.outcome,
    error_code: failure.code,
    reason_zh: failure.reason_zh,
    retryable: failure.retryable,
    attempts,
    notes: notesForFailure(failure.code, attempts, maxAttempts),
  };
}

/** 取区域平台上仍留着的互认目录版本清单（仅供诊断与界面展示）。 */
export async function listRegionalCatalogVersions(
  options: Omit<RegionalCatalogFetchOptions, 'version'> = {},
): Promise<{ ok: boolean; versions: string[]; error_code: RegionalCatalogErrorCode | null; reason_zh: string | null; attempts: number }> {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeout_ms ?? DEFAULT_REGIONAL_TIMEOUT_MS;
  const maxAttempts = Math.max(1, options.max_attempts ?? DEFAULT_REGIONAL_MAX_ATTEMPTS);
  const backoffMs = options.backoff_ms ?? DEFAULT_REGIONAL_BACKOFF_MS;

  let credentials: RegionalCredentials;
  try {
    credentials = options.credentials ?? resolveRegionalCredentials(env);
  } catch (err) {
    const failure =
      err instanceof RegionalCatalogError
        ? err
        : new RegionalCatalogError(REGIONAL_CATALOG_ERROR_CODES.credentialsIncomplete, String(err));
    return {
      ok: false,
      versions: [],
      error_code: failure.code,
      reason_zh: failure.reason_zh,
      attempts: 0,
    };
  }

  const client = options.client ?? (await createRealHttpClient());
  const url = buildVersionsUrl(credentials.endpoint);
  const headers = {
    Authorization: `Bearer ${credentials.token}`,
    Accept: 'application/json',
  };

  let attempts = 0;
  while (attempts < maxAttempts) {
    attempts += 1;
    let response: RegionalHttpResponse;
    try {
      response = await withTimeout(
        () => client.get({ url, method: 'GET', headers, timeout_ms: timeoutMs }),
        timeoutMs,
      );
    } catch (err) {
      if (attempts < maxAttempts) {
        await sleep(backoffMs * 2 ** (attempts - 1));
        continue;
      }
      const isTimeout = err instanceof TimeoutSignal;
      return {
        ok: false,
        versions: [],
        error_code: isTimeout
          ? REGIONAL_CATALOG_ERROR_CODES.timeout
          : REGIONAL_CATALOG_ERROR_CODES.unreachable,
        reason_zh: isTimeout
          ? `区域平台目录版本清单请求超时（上限 ${timeoutMs} 毫秒）`
          : '区域平台目录版本清单连不上',
        attempts,
      };
    }

    if (response.status !== 200) {
      const classified = classifyCatalogStatus(response.status);
      if (classified.retryable && attempts < maxAttempts) {
        await sleep(backoffMs * 2 ** (attempts - 1));
        continue;
      }
      return {
        ok: false,
        versions: [],
        error_code: classified.error_code,
        reason_zh: classified.reason_zh,
        attempts,
      };
    }

    let raw: unknown = null;
    try {
      raw = JSON.parse(response.body);
    } catch (err) {
      return {
        ok: false,
        versions: [],
        error_code: REGIONAL_CATALOG_ERROR_CODES.invalidResponse,
        reason_zh: `区域平台回的不是合法 JSON：${err instanceof Error ? err.message : String(err)}`,
        attempts,
      };
    }
    const versions = extractVersions(raw);
    if (versions === null) {
      return {
        ok: false,
        versions: [],
        error_code: REGIONAL_CATALOG_ERROR_CODES.invalidResponse,
        reason_zh: '区域平台回的目录版本清单不是字符串数组',
        attempts,
      };
    }
    return { ok: true, versions, error_code: null, reason_zh: null, attempts };
  }

  return {
    ok: false,
    versions: [],
    error_code: REGIONAL_CATALOG_ERROR_CODES.unreachable,
    reason_zh: '区域平台目录版本清单取不到（重试已耗尽）',
    attempts,
  };
}

/* ------------------------------------------------------------------ *
 * 端口：把 HTTP 目录接到流程引擎的「目录解析器」上
 * ------------------------------------------------------------------ */

/** 预取失败的一条（逐个版本指名）。 */
export interface RegionalPrefetchFailure {
  /** 取不到的版本。 */
  version: string;
  /** 流程引擎错误码（批次按这个挂起）。 */
  error_code: ErrorCode;
  /** 适配器层错误码（更细的分类，诊断与留痕用）。 */
  adapter_error_code: RegionalCatalogErrorCode;
  /** 中文原因。 */
  reason_zh: string;
}

/** 预取结果。 */
export interface RegionalPrefetchOutcome {
  /** 全部取到才为 true。 */
  ok: boolean;
  /** 失败明细。 */
  failures: RegionalPrefetchFailure[];
  /** 本次请求过的版本（**只应有本批交付的那些版本**）。 */
  requested_versions: string[];
}

/**
 * 区域平台目录解析器。
 *
 * 与流程引擎的「目录解析器」同形：`resolve(version)` 返回快照或 null。
 * 额外多两个方法：
 *
 * - `prefetch(versions)` —— 真正去平台取（HTTP 是异步的，引擎第一步先预取）；
 * - `requestedVersions()` —— 本次解析器**请求过哪些版本**。用来证明
 *   「没有拿别的版本代算」：该版本 404 之后，请求过的版本集合里只应有
 *   本批交付的那个版本。
 */
export interface RegionalCatalogResolver {
  resolve(version: string): CatalogSnapshot | null;
  prefetch(versions: readonly string[]): Promise<RegionalPrefetchOutcome>;
  /** 某个版本最近一次取数结果（诊断用）。 */
  detail(version: string): RegionalCatalogResult | null;
  /** 解析器请求过的全部版本。 */
  requestedVersions(): string[];
}

export interface RegionalCatalogResolverOptions {
  client?: RegionalHttpClient;
  credentials?: RegionalCredentials;
  env?: NodeJS.ProcessEnv;
  timeout_ms?: number;
  max_attempts?: number;
  backoff_ms?: number;
  now?: () => number;
}

/**
 * 构造区域平台目录解析器。
 *
 * 凭据在**构造时**就解析——缺项直接抛错并指名缺哪个变量（拒绝启动），
 * 不给「先跑起来再说」的余地。
 */
export function createRegionalCatalogResolver(
  options: RegionalCatalogResolverOptions = {},
): RegionalCatalogResolver {
  const env = options.env ?? process.env;
  const credentials = options.credentials ?? resolveRegionalCredentials(env);
  const cache = new Map<string, CatalogSnapshot | null>();
  const details = new Map<string, RegionalCatalogResult>();
  const requested = new Set<string>();

  return {
    resolve(version: string): CatalogSnapshot | null {
      const key = (version ?? '').trim();
      if (key === '') return null;
      return cache.get(key) ?? null;
    },

    async prefetch(versions: readonly string[]): Promise<RegionalPrefetchOutcome> {
      const failures: RegionalPrefetchFailure[] = [];
      const requestedVersions: string[] = [];
      for (const raw of versions) {
        const version = (raw ?? '').trim();
        if (version === '') continue;
        requestedVersions.push(version);
        requested.add(version);
        if (cache.has(version)) {
          // 已经取过（含「取不到」的负缓存）：**不再请求**，更不会换版本。
          if (cache.get(version) === null) {
            const detail = details.get(version);
            const adapterCode =
              detail?.error_code ?? REGIONAL_CATALOG_ERROR_CODES.versionNotFound;
            failures.push({
              version,
              error_code: regionalWorkflowErrorCode(adapterCode),
              adapter_error_code: adapterCode,
              reason_zh: detail?.reason_zh ?? '该互认目录版本取不到，整批不可判定',
            });
          }
          continue;
        }
        const result = await fetchRegionalCatalog({
          version,
          client: options.client,
          credentials,
          env,
          timeout_ms: options.timeout_ms,
          max_attempts: options.max_attempts,
          backoff_ms: options.backoff_ms,
          now: options.now,
        });
        details.set(version, result);
        cache.set(version, result.snapshot);
        if (!result.ok) {
          const adapterCode =
            result.error_code ?? REGIONAL_CATALOG_ERROR_CODES.invalidResponse;
          failures.push({
            version,
            error_code: regionalWorkflowErrorCode(adapterCode),
            adapter_error_code: adapterCode,
            reason_zh: result.reason_zh ?? '该互认目录版本取不到，整批不可判定',
          });
        }
      }
      return { ok: failures.length === 0, failures, requested_versions: requestedVersions };
    },

    detail(version: string): RegionalCatalogResult | null {
      return details.get((version ?? '').trim()) ?? null;
    },

    requestedVersions(): string[] {
      return [...requested];
    },
  };
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

function notesForFailure(
  code: RegionalCatalogErrorCode,
  attempts: number,
  maxAttempts: number,
): string[] {
  if (code === REGIONAL_CATALOG_ERROR_CODES.versionNotFound) {
    return [
      '该版本已被区域平台清理：本批整批不可判定，不拿当前版本代算（依据错在互认减免场景下等于错减免）',
    ];
  }
  if (code === REGIONAL_CATALOG_ERROR_CODES.credentialsExpired) {
    return ['401 一次都不重试：令牌失效重试多少次都是 401，直接停该批等信息科换令牌'];
  }
  if (REGIONAL_CATALOG_ERROR_SPECS[code].retryable) {
    return [`已重试 ${attempts}/${maxAttempts} 次（指数退避），仍失败，批次挂起等平台恢复后重取`];
  }
  return [`该失败不重试（${code}），批次挂起等人工处理`];
}

/** 从版本清单响应里取出版本数组（认两种常见形状，其余一律判不合法）。 */
function extractVersions(raw: unknown): string[] | null {
  if (Array.isArray(raw)) {
    return raw.every((v) => typeof v === 'string') ? (raw as string[]) : null;
  }
  if (raw !== null && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const candidate = obj['versions'] ?? obj['items'];
    if (Array.isArray(candidate) && candidate.every((v) => typeof v === 'string')) {
      return candidate as string[];
    }
  }
  return null;
}

/** 真实 HTTP 客户端（`fetch`）。 */
async function createRealHttpClient(): Promise<RegionalHttpClient> {
  const { createFetchHttpClient } = await import('./regional-http.ts');
  return createFetchHttpClient();
}

/**
 * 超时包装：超时**单独成一类**，不与其它失败混在一起。
 *
 * 计时器**不能 unref**：请求卡住（既不成功也不报错）时，只有这个计时器能
 * 把流程从「无限等」里救出来。
 */
async function withTimeout<T>(
  fn: () => Promise<T>,
  timeout_ms: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new TimeoutSignal()), timeout_ms);
  });
  try {
    return await Promise.race([fn(), timeoutPromise]);
  } catch (err) {
    if (err instanceof TimeoutSignal) throw err;
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class TimeoutSignal extends Error {
  constructor() {
    super('timeout');
    this.name = 'TimeoutSignal';
  }
}

/** 退避等待（计时器不 unref：退避期间进程不该退出）。 */
function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
