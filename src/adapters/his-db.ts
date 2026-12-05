/**
 * 取数适配层②：院内 HIS 收费只读视图 `v_waiver_charge`（Oracle，只读账号）。
 *
 * 与适配器①（区域平台 xlsx 文件投递）相比，这条取数路的失败不是「文件坏了」，
 * 而是**连不上 / 列改名了 / 账号没权限 / 字符集不对**——四种失败各有各的
 * 处置，其中一半**重试一百次也是错的**（配置问题与口径问题不是抖动）：
 *
 * | 失败 | 处置 | 能不能重试 |
 * |---|---|---|
 * | 3 秒连接超时 | 标「院内侧未取到」并挂起，其余子判定照跑 | 能（等院内恢复） |
 * | 视图列改名 | 按列名探测，缺列即挂起并**指名缺哪一列** | 不能（口径问题） |
 * | 只读账号无 SELECT 权限 | 显式报错，**不重试** | 不能（配置问题） |
 * | 连接编码非 UTF-8 | 字符集**显式指定**，不靠猜 | 不能（口径问题） |
 *
 * 取数失败的处置一律是**降级**而不是**整批报废**：院内侧取不到，只把依赖
 * 院内侧的口径（第二十八条应收口径、第十九条实际发生费用）标成「不可判定」，
 * 平台侧能判的（互认目录符合性、必填非空）照判。批次挂起等院内恢复后重取，
 * 不因为一个视图连不上就白跑一整个结算日。
 *
 * 凭据一律从环境变量读（代码内无硬编码）：`HIS_DB_HOST` / `HIS_DB_PORT` /
 * `HIS_DB_USER` / `HIS_DB_PASSWORD`；字符集从 `HIS_DB_CHARSET` 读
 * （默认 `AL32UTF8`）。缺任一项 → **指名缺哪个变量**，不猜、不拿默认值顶替。
 *
 * 源产品对应实现：`<数据库 crate>/src/runtime/connection_observability.rs`
 * ——固定词表的连接步骤与结局（`succeeded` / `failed` / `timed_out` /
 * `cancelled`）、**超时与其它失败分开记**（`classify_pool_outcome`）、
 * 指标标签里**不放敏感值**。本文件把这三条搬进院内取数这条路上：
 * 步骤与结局是固定词表、超时单独成一类、轨迹里只记变量名不记凭据值。
 */
import { resolveChargeClassKey, type ChargeClass } from '../rules/charge-classes.ts';
import { parseAmountToCents } from './waiver-record.ts';

/* ------------------------------------------------------------------ *
 * 固定词表
 * ------------------------------------------------------------------ */

/** 院内侧只读视图名（与 spec「最小数据格式与字段要求」一致）。 */
export const HIS_VIEW_NAME = 'v_waiver_charge';

/**
 * 视图**必须**提供的列（缺一列 → 整批挂起并指名缺哪一列）。
 *
 * 口径来自 spec：收费流水号 / 居民标识 / 项目编码 / 14 类费用类目 / 金额 /
 * 服务日期。缺列是**口径问题**——「目录原价」取不到还能退一步，「类目」取不到
 * 就没法判断这条收费是不是互认后重复收的检查费，因此缺列不降级、直接挂起。
 */
export const HIS_REQUIRED_COLUMNS = [
  'charge_id',
  'patient_ref',
  'project_code',
  'charge_class',
  'amount',
  'service_date',
] as const;

/**
 * 视图**可选**列（有就用，没有不算缺列）。
 *
 * `item` 是收费项目名（院方叫法，用于认「院内会诊费」）；
 * `consultation_declared` 是「本条会诊费已声明」标志（第二十八条（二）要求
 * 会诊费**已声明**才能加收；视图不给这个标志时，会诊费一律按未声明处理，
 * 不靠项目名猜它合不合规）。
 */
export const HIS_OPTIONAL_COLUMNS = ['item', 'consultation_declared'] as const;

/** 本适配器的固定错误码词表（无自由文本状态）。 */
export const HIS_DB_ERROR_CODES = {
  /** 凭据不齐（缺哪个环境变量指名哪个）。 */
  credentialsIncomplete: 'his_credentials_incomplete',
  /** 凭据被拒（账号或口令不对）。 */
  credentialsInvalid: 'his_credentials_invalid',
  /** 院内侧连不上 / 超时。 */
  sourceUnreachable: 'his_source_unreachable',
  /** 只读账号没有 SELECT 权限。 */
  permissionDenied: 'his_permission_denied',
  /** 视图不存在（或账号看不见它）。 */
  viewNotFound: 'his_view_not_found',
  /** 视图列改名 / 缺列。 */
  columnMissing: 'his_column_missing',
  /** 连接字符集与库不一致。 */
  charsetMismatch: 'his_charset_mismatch',
  /** 请求了不支持的字符集。 */
  charsetUnsupported: 'his_charset_unsupported',
  /** 客户端驱动不可用（未安装）。 */
  driverUnavailable: 'his_driver_unavailable',
} as const;

export type HisDbErrorCode = (typeof HIS_DB_ERROR_CODES)[keyof typeof HIS_DB_ERROR_CODES];

/** 错误码 → 院内说法 + 能不能重试。 */
export const HIS_DB_ERROR_SPECS: Record<
  HisDbErrorCode,
  { label_zh: string; retryable: boolean }
> = {
  his_credentials_incomplete: {
    label_zh: '院内 HIS 凭据不齐（缺哪个环境变量就指名哪个）',
    retryable: false,
  },
  his_credentials_invalid: { label_zh: '院内 HIS 账号或口令被拒', retryable: false },
  his_source_unreachable: { label_zh: '院内 HIS 连不上（连接超时或网络不可达）', retryable: true },
  his_permission_denied: {
    label_zh: '院内 HIS 只读账号没有该视图的 SELECT 权限（配置问题，不重试）',
    retryable: false,
  },
  his_view_not_found: { label_zh: '院内 HIS 上找不到该只读视图', retryable: false },
  his_column_missing: { label_zh: '院内 HIS 视图列改名或缺列（口径问题）', retryable: false },
  his_charset_mismatch: { label_zh: '连接字符集与院内库不一致', retryable: false },
  his_charset_unsupported: { label_zh: '请求的字符集不被客户端支持', retryable: false },
  his_driver_unavailable: { label_zh: 'Oracle 客户端驱动不可用', retryable: false },
};

/** 连接步骤词表（源产品 connection_observability 的同一形状）。 */
export const HIS_CONNECTION_STEPS = ['connect', 'probe_columns', 'query_rows', 'close'] as const;
export type HisConnectionStep = (typeof HIS_CONNECTION_STEPS)[number];

/** 连接结局词表：超时**单独成一类**，不与其它失败混在一起。 */
export const HIS_CONNECTION_OUTCOMES = ['succeeded', 'failed', 'timed_out', 'cancelled'] as const;
export type HisConnectionOutcome = (typeof HIS_CONNECTION_OUTCOMES)[number];

/** 连接轨迹的一行（标签里不放凭据值，只放变量名与固定码）。 */
export interface HisTraceEntry {
  step: HisConnectionStep;
  outcome: HisConnectionOutcome;
  elapsed_ms: number;
  error_code: HisDbErrorCode | null;
}

/* ------------------------------------------------------------------ *
 * 凭据与字符集
 * ------------------------------------------------------------------ */

/** 院内侧凭据环境变量（**只有名字**，审计记名不记值）。 */
export const HIS_CREDENTIAL_ENV_VARS = [
  'HIS_DB_HOST',
  'HIS_DB_PORT',
  'HIS_DB_USER',
  'HIS_DB_PASSWORD',
] as const;

/** 字符集环境变量（不是密钥，但同样只走环境变量，不进代码）。 */
export const HIS_CHARSET_ENV_VAR = 'HIS_DB_CHARSET';

/** 默认字符集：Oracle 的 UTF-8 字符集名。 */
export const DEFAULT_HIS_CHARSET = 'AL32UTF8';

/** 客户端支持的字符集（薄模式下客户端只认这几个）。 */
export const SUPPORTED_CLIENT_CHARSETS = ['AL32UTF8', 'AL16UTF16'] as const;

/** 显式指定 NLS_LANG 用的语言·地区段（中文医院 HIS 的常规取值）。 */
export const DEFAULT_NLS_LANGUAGE_TERRITORY = 'SIMPLIFIED CHINESE_CHINA';

export interface HisCredentials {
  host: string;
  port: number;
  user: string;
  password: string;
  /** Oracle 连接串（`host:port/service`）。 */
  connect_string: string;
  /** 凭据来源变量名（留痕只记名不记值）。 */
  source_env_vars: string[];
}

export interface HisCharset {
  /** 请求的字符集名。 */
  charset: string;
  /** 完整 NLS_LANG（`语言_地区.字符集`）。 */
  nls_lang: string;
  /** 字符集来自环境变量还是默认值（默认值也是**显式**的，不靠猜）。 */
  source: 'env' | 'default';
}

/** 适配器抛出的错误：固定码 + 给人看的说明 + 可否重试。 */
export class HisDbError extends Error {
  readonly code: HisDbErrorCode;
  readonly reason_zh: string;
  readonly retryable: boolean;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: HisDbErrorCode,
    reason_zh: string,
    details: Record<string, unknown> = {},
  ) {
    super(reason_zh);
    this.name = 'HisDbError';
    this.code = code;
    this.reason_zh = reason_zh;
    this.retryable = HIS_DB_ERROR_SPECS[code].retryable;
    this.details = Object.freeze({ ...details });
  }
}

/**
 * 解析院内侧凭据；缺任何一项 → 报错并**指名缺哪个变量**。
 *
 * 缺凭据不是「用默认值接着跑」的场景：拿一个空口令去连库，连不上还是连不上，
 * 只是一下子看不出是哪个变量没配。指名之后，信息科照着环境变量名补齐即可。
 */
export function resolveHisCredentials(env: NodeJS.ProcessEnv = process.env): HisCredentials {
  const missing: string[] = [];
  const host = (env['HIS_DB_HOST'] ?? '').trim();
  const portRaw = (env['HIS_DB_PORT'] ?? '').trim();
  const user = (env['HIS_DB_USER'] ?? '').trim();
  const password = env['HIS_DB_PASSWORD'] ?? '';
  if (host === '') missing.push('HIS_DB_HOST');
  if (portRaw === '') missing.push('HIS_DB_PORT');
  if (user === '') missing.push('HIS_DB_USER');
  if (password === '') missing.push('HIS_DB_PASSWORD');
  if (missing.length > 0) {
    throw new HisDbError(
      HIS_DB_ERROR_CODES.credentialsIncomplete,
      `院内 HIS 凭据不齐：缺环境变量 ${missing.join('、')}`,
      { missing_env_vars: missing },
    );
  }
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    throw new HisDbError(
      HIS_DB_ERROR_CODES.credentialsIncomplete,
      `院内 HIS 凭据不齐：HIS_DB_PORT 不是合法端口（读到「${portRaw}」）`,
      { missing_env_vars: ['HIS_DB_PORT'], invalid_env_vars: ['HIS_DB_PORT'] },
    );
  }
  return {
    host,
    port,
    user,
    password,
    connect_string: `${host}:${port}`,
    source_env_vars: [...HIS_CREDENTIAL_ENV_VARS],
  };
}

/**
 * 解析字符集：**显式指定**，不靠客户端默认。
 *
 * 字符集要么来自 `HIS_DB_CHARSET`，要么用**写死在本文件里的**默认值——
 * 两者都是「明确指定」，区别只在于是不是运维改的。客户端不支持请求的字符集
 * 时直接报错并列出支持哪些，不静默替换成一个「大概能连上」的字符集。
 */
export function resolveHisCharset(env: NodeJS.ProcessEnv = process.env): HisCharset {
  const raw = (env[HIS_CHARSET_ENV_VAR] ?? '').trim();
  const charset = raw === '' ? DEFAULT_HIS_CHARSET : raw.toUpperCase();
  if (!(SUPPORTED_CLIENT_CHARSETS as readonly string[]).includes(charset)) {
    throw new HisDbError(
      HIS_DB_ERROR_CODES.charsetUnsupported,
      `请求的字符集 ${charset} 不被客户端支持；支持的字符集：${SUPPORTED_CLIENT_CHARSETS.join('、')}`,
      { requested_charset: charset, supported: [...SUPPORTED_CLIENT_CHARSETS] },
    );
  }
  return {
    charset,
    nls_lang: `${DEFAULT_NLS_LANGUAGE_TERRITORY}.${charset}`,
    source: raw === '' ? 'default' : 'env',
  };
}

/* ------------------------------------------------------------------ *
 * 驱动端口
 * ------------------------------------------------------------------ */

/** 驱动查询的结果：列名 + 行。 */
export interface HisDriverQuery {
  /** 列名（Oracle 未加引号的标识符一律大写，这里保持驱动返回的原样）。 */
  columns: string[];
  rows: Record<string, unknown>[];
}

/** 驱动连接参数（字符集与超时都是**显式**传下去的）。 */
export interface HisDriverConnectOptions {
  connect_string: string;
  user: string;
  password: string;
  /** 连接超时（毫秒）。 */
  timeout_ms: number;
  /** 显式请求的字符集。 */
  charset: string;
  /** 显式请求的 NLS_LANG。 */
  nls_lang: string;
}

/**
 * Oracle 驱动端口。
 *
 * 端口而不是具体实现，是为了让「取数纪律」（超时、列探测、字符集、降级）
 * 与「怎么连上库」分开：**真实实现**在 `oracle-driver.ts`（`oracledb` 薄模式），
 * **测试替身**只在 `tests/` 里。产品代码不认测试替身。
 */
export interface HisDriver {
  connect(options: HisDriverConnectOptions): Promise<void>;
  /** 执行一条语句；命名绑定用 `:名字`。 */
  query(sql: string, binds?: Record<string, unknown>): Promise<HisDriverQuery>;
  close(): Promise<void>;
}

/* ------------------------------------------------------------------ *
 * 取数结果
 * ------------------------------------------------------------------ */

/** 院内侧一条收费明细行（金额单位为分；`null` = 没取到，≠ 0）。 */
export interface HisChargeLine {
  /** 收费流水号。 */
  charge_id: string | null;
  /** 居民标识（脱敏）。 */
  patient_ref: string | null;
  /** 项目编码。 */
  project_code: string | null;
  /** 规范类目名（14 类之一）；认不出时为空串（另记在未识别清单里）。 */
  charge_class: string;
  /** 视图里的类目原值（认不出时据此指名）。 */
  charge_class_raw: string;
  /** 金额（分）；取不到为 null。 */
  amount: number | null;
  /** 服务日期。 */
  service_date: string | null;
  /** 收费项目名（院方叫法）。 */
  item: string | null;
  /** 是否**已声明**的院内会诊费（第二十八条（二））。 */
  consultation: boolean;
}

/** 按（居民标识 × 项目编码）归组后的院内收费行。 */
export interface HisChargeGroup {
  patient_ref: string | null;
  project_code: string | null;
  lines: HisChargeLine[];
  /** 认不出的 14 类之外的类目原值（逐条列出，不静默丢）。 */
  unrecognized_classes: string[];
  /** 金额取不到的行数。 */
  missing_amount_lines: number;
  /**
   * 本组是否**降级**（口径不完整）：有未识别类目或有金额取不到的行。
   *
   * 降级的组不能当成「本条没有院内收费行」——那会把「取不到」当成「没有」，
   * 于是 R1（互认后不得重复收检查检验费）漏判，把多收的钱判成一致。
   * 降级的组按「院内侧未取到」处理：该条判不可判定，等院内侧修好再取。
   */
  degraded: boolean;
  /** 降级原因（中文）。 */
  degraded_reason: string | null;
}

/** 取数结果。 */
export interface HisFetchResult {
  /** 院内侧是否取到（false = 未取到 → 依赖院内侧的口径降级为不可判定）。 */
  ok: boolean;
  /** 同上，显式字段（与规则层 `his_side_available` 同名同义）。 */
  his_side_available: boolean;
  view: string;
  charset: string;
  charset_source: 'env' | 'default';
  /** 库端字符集（读到的）。 */
  server_charset: string | null;
  /** 按（居民 × 项目）归组的收费行。 */
  groups: HisChargeGroup[];
  /** 固定错误码（失败时）。 */
  error_code: HisDbErrorCode | null;
  /** 中文原因（失败时，指名缺什么 / 为什么不行）。 */
  reason_zh: string | null;
  /** 能不能重试（配置类与口径类一律 false）。 */
  retryable: boolean;
  /** 实际尝试次数（连接尝试 + 1）。 */
  attempts: number;
  /** 连接步骤轨迹（固定词表，无敏感值）。 */
  trace: HisTraceEntry[];
  /** 探测到的视图列（按驱动返回顺序）。 */
  columns: string[];
  notes: string[];
}

/* ------------------------------------------------------------------ *
 * 失败分类
 * ------------------------------------------------------------------ */

/**
 * 把驱动抛出的错误归到固定错误码。
 *
 * 归类只看**错误里有没有那件事**（ORA 错误号、错误码字样、消息里的关键字），
 * 不靠猜：Oracle 的权限不足是 ORA-01031、视图不存在是 ORA-00942，
 * 这两个错了就重试一百次也是错的——所以它们的 `retryable` 是 false。
 */
export function classifyHisDriverError(err: unknown): {
  code: HisDbErrorCode;
  retryable: boolean;
  reason_zh: string;
} {
  const errorNum = readNumber(err, 'errorNum');
  const code = readString(err, 'code');
  const message = readString(err, 'message') || (err instanceof Error ? err.message : String(err));
  const text = message.toUpperCase();

  if (errorNum === 1031 || text.includes('ORA-01031')) {
    return {
      code: HIS_DB_ERROR_CODES.permissionDenied,
      retryable: false,
      reason_zh: `院内 HIS 只读账号没有 ${HIS_VIEW_NAME} 的 SELECT 权限（ORA-01031）：${message}`,
    };
  }
  if (errorNum === 942 || text.includes('ORA-00942')) {
    return {
      code: HIS_DB_ERROR_CODES.viewNotFound,
      retryable: false,
      reason_zh: `院内 HIS 上找不到只读视图 ${HIS_VIEW_NAME}（ORA-00942）：${message}`,
    };
  }
  if (errorNum === 1017 || text.includes('ORA-01017')) {
    return {
      code: HIS_DB_ERROR_CODES.credentialsInvalid,
      retryable: false,
      reason_zh: `院内 HIS 账号或口令被拒（ORA-01017）：${message}`,
    };
  }
  if (
    text.includes('NLS-') ||
    text.includes('ORA-12704') ||
    text.includes('CHARACTER SET') ||
    text.includes('字符集')
  ) {
    return {
      code: HIS_DB_ERROR_CODES.charsetMismatch,
      retryable: false,
      reason_zh: `连接字符集与院内库不一致：${message}`,
    };
  }
  if (
    code === 'ETIMEDOUT' ||
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EHOSTUNREACH' ||
    code === 'ECONNRESET' ||
    text.includes('ORA-12170') ||
    text.includes('ORA-12541') ||
    text.includes('TIMEOUT')
  ) {
    return {
      code: HIS_DB_ERROR_CODES.sourceUnreachable,
      retryable: true,
      reason_zh: `院内 HIS 连不上（${code ?? '网络错误'}）：${message}`,
    };
  }
  return {
    code: HIS_DB_ERROR_CODES.sourceUnreachable,
    retryable: true,
    reason_zh: `院内 HIS 取数失败：${message}`,
  };
}

function readNumber(err: unknown, key: string): number | null {
  if (typeof err !== 'object' || err === null) return null;
  const value = (err as Record<string, unknown>)[key];
  return typeof value === 'number' ? value : null;
}

function readString(err: unknown, key: string): string | null {
  if (typeof err !== 'object' || err === null) return null;
  const value = (err as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : null;
}

/* ------------------------------------------------------------------ *
 * 取数
 * ------------------------------------------------------------------ */

/** 连接超时默认 3 秒（spec 口径）。 */
export const DEFAULT_HIS_CONNECT_TIMEOUT_MS = 3000;

/** 可重试失败的最大尝试次数（连接超时 / 网络不可达）。 */
export const DEFAULT_HIS_MAX_ATTEMPTS = 3;

/** 重试退避基数（毫秒）；第 n 次失败后等 `backoff_ms × n`。 */
export const DEFAULT_HIS_BACKOFF_MS = 200;

export interface HisFetchOptions {
  /** 批次号（进留痕）。 */
  batch_no: string;
  /** 只取这些居民标识的收费行；留空表示取整视图。 */
  patient_refs?: readonly string[];
  /** 驱动；不给时用真实 Oracle 驱动（`oracledb`）。 */
  driver?: HisDriver;
  /** 凭据；不给时从环境变量解析（缺项 → 凭据不齐）。 */
  credentials?: HisCredentials;
  /** 字符集；不给时从环境变量解析。 */
  charset?: HisCharset;
  env?: NodeJS.ProcessEnv;
  /** 连接超时（毫秒）。 */
  connect_timeout_ms?: number;
  /** 可重试失败的最大尝试次数。 */
  max_attempts?: number;
  /** 重试退避基数（毫秒）；测试用 0。 */
  backoff_ms?: number;
  /** 时钟（测试可注入固定时钟，保证轨迹可复现）。 */
  now?: () => number;
}

/**
 * 取院内侧收费行。
 *
 * 任何**预期内**的失败都**不抛异常**，而是返回 `ok: false` 的结果并带固定
 * 错误码与中文原因——调用方要做的只是把它转成「院内侧未取到」的降级，
 * 不是去 catch 一堆各不相同的异常。凭据不齐这类**启动期**问题由
 * `resolveHisCredentials` 直接抛出（拒绝启动，指名缺哪个变量）。
 */
export async function fetchHisCharges(options: HisFetchOptions): Promise<HisFetchResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.connect_timeout_ms ?? DEFAULT_HIS_CONNECT_TIMEOUT_MS;
  const maxAttempts = Math.max(1, options.max_attempts ?? DEFAULT_HIS_MAX_ATTEMPTS);
  const backoffMs = options.backoff_ms ?? DEFAULT_HIS_BACKOFF_MS;
  const trace: HisTraceEntry[] = [];

  const base: HisFetchResult = {
    ok: false,
    his_side_available: false,
    view: HIS_VIEW_NAME,
    charset: '',
    charset_source: 'default',
    server_charset: null,
    groups: [],
    error_code: null,
    reason_zh: null,
    retryable: false,
    attempts: 0,
    trace,
    columns: [],
    notes: [],
  };

  let credentials: HisCredentials;
  let charset: HisCharset;
  try {
    credentials = options.credentials ?? resolveHisCredentials(env);
    charset = options.charset ?? resolveHisCharset(env);
  } catch (err) {
    const failure = err instanceof HisDbError ? err : new HisDbError(HIS_DB_ERROR_CODES.sourceUnreachable, String(err));
    return {
      ...base,
      charset: charset?.charset ?? '',
      error_code: failure.code,
      reason_zh: failure.reason_zh,
      retryable: failure.retryable,
      notes: [`凭据或字符集不齐，未发起任何连接：${failure.reason_zh}`],
    };
  }

  let driver: HisDriver;
  try {
    driver = options.driver ?? (await createRealHisDriver());
  } catch (err) {
    // 驱动装不上（未安装 npm 包 oracledb）：这是**部署问题**，不是业务失败，
    // 但同样按「院内侧未取到」降级处理，并指名装哪个包。
    const failure =
      err instanceof HisDbError
        ? err
        : new HisDbError(HIS_DB_ERROR_CODES.driverUnavailable, String(err));
    return {
      ...base,
      charset: charset.charset,
      charset_source: charset.source,
      error_code: failure.code,
      reason_zh: failure.reason_zh,
      retryable: failure.retryable,
      notes: [`院内侧未取到（${failure.code}）：${failure.reason_zh}`],
    };
  }

  const connectOptions: HisDriverConnectOptions = {
    connect_string: credentials.connect_string,
    user: credentials.user,
    password: credentials.password,
    timeout_ms: timeoutMs,
    charset: charset.charset,
    nls_lang: charset.nls_lang,
  };

  let attempts = 0;
  let lastFailure: { code: HisDbErrorCode; retryable: boolean; reason_zh: string } | null = null;

  // 连接（含重试）：**只有可重试的失败才重试**。权限不足、视图不存在、
  // 字符集不对——这三类重试一百次也是错的，重试只是把结算日拖长。
  while (attempts < maxAttempts) {
    attempts += 1;
    const startedAt = now();
    try {
      const outcome = await withTimeout(
        () => driver.connect(connectOptions),
        timeoutMs,
      );
      if (outcome.kind === 'timeout') {
        const failure = {
          code: HIS_DB_ERROR_CODES.sourceUnreachable,
          retryable: true,
          reason_zh: `院内 HIS 连接超过 ${timeoutMs} 毫秒仍未建立（连接超时）`,
        };
        trace.push({
          step: 'connect',
          outcome: 'timed_out',
          elapsed_ms: now() - startedAt,
          error_code: failure.code,
        });
        lastFailure = failure;
        if (attempts < maxAttempts) await sleep(backoffMs * attempts);
        continue;
      }
      trace.push({
        step: 'connect',
        outcome: 'succeeded',
        elapsed_ms: now() - startedAt,
        error_code: null,
      });
      lastFailure = null;
      break;
    } catch (err) {
      const classified = classifyHisDriverError(err);
      trace.push({
        step: 'connect',
        outcome: 'failed',
        elapsed_ms: now() - startedAt,
        error_code: classified.code,
      });
      lastFailure = classified;
      if (!classified.retryable || attempts >= maxAttempts) break;
      await sleep(backoffMs * attempts);
    }
  }

  if (lastFailure) {
    // 连接没成：只标「院内侧未取到」，批次不整批报废。
    return {
      ...base,
      charset: charset.charset,
      charset_source: charset.source,
      attempts,
      error_code: lastFailure.code,
      reason_zh: lastFailure.reason_zh,
      retryable: lastFailure.retryable,
      notes: [
        `院内侧未取到（${lastFailure.code}）：${lastFailure.reason_zh}`,
        lastFailure.retryable
          ? `已尝试 ${attempts} 次（可重试的失败才重试）`
          : `已尝试 ${attempts} 次（此类失败重试无效，不重试）`,
      ],
    };
  }

  try {
    // ② 列探测：按列名认列，缺列即挂起并指名缺哪一列。
    const probeStartedAt = now();
    const probe = await driver.query(`SELECT * FROM ${HIS_VIEW_NAME} WHERE 1 = 0`);
    trace.push({
      step: 'probe_columns',
      outcome: 'succeeded',
      elapsed_ms: now() - probeStartedAt,
      error_code: null,
    });

    const columns = probe.columns.map((name) => String(name));
    const columnIndex = buildColumnIndex(columns);
    const missing = HIS_REQUIRED_COLUMNS.filter((name) => !columnIndex.has(name));
    if (missing.length > 0) {
      const failure = {
        code: HIS_DB_ERROR_CODES.columnMissing,
        retryable: false,
        reason_zh:
          `院内 HIS 视图 ${HIS_VIEW_NAME} 缺列 ${missing.join('、')}` +
          `（按列名探测到的列：${columns.join('、') || '（空）'}）——口径不成立，须信息科补列后重取`,
      };
      trace.push({
        step: 'probe_columns',
        outcome: 'failed',
        elapsed_ms: 0,
        error_code: failure.code,
      });
      return {
        ...base,
        charset: charset.charset,
        charset_source: charset.source,
        attempts,
        columns,
        error_code: failure.code,
        reason_zh: failure.reason_zh,
        retryable: false,
        notes: [`院内侧未取到（${failure.code}）：${failure.reason_zh}`],
      };
    }

    // ③ 字符集：**显式指定**，并把库端字符集读出来核对（不靠客户端默认）。
    const serverCharset = await readServerCharset(driver);
    const charsetFailure = await applyExplicitCharset(driver, charset, serverCharset);
    if (charsetFailure) {
      trace.push({
        step: 'probe_columns',
        outcome: 'failed',
        elapsed_ms: 0,
        error_code: charsetFailure.code,
      });
      return {
        ...base,
        charset: charset.charset,
        charset_source: charset.source,
        server_charset: serverCharset,
        attempts,
        columns,
        error_code: charsetFailure.code,
        reason_zh: charsetFailure.reason_zh,
        retryable: charsetFailure.retryable,
        notes: [`院内侧未取到（${charsetFailure.code}）：${charsetFailure.reason_zh}`],
      };
    }

    // ④ 取数。
    const queryStartedAt = now();
    const binds: Record<string, unknown> = {};
    let sql = `SELECT ${HIS_REQUIRED_COLUMNS.join(', ')} FROM ${HIS_VIEW_NAME}`;
    const refs = (options.patient_refs ?? []).filter((ref) => ref !== '');
    if (refs.length > 0) {
      const names = refs.map((ref, index) => {
        const name = `patient_ref_${index}`;
        binds[name] = ref;
        return `:${name}`;
      });
      sql += ` WHERE patient_ref IN (${names.join(', ')})`;
    }
    const result = await driver.query(sql, binds);
    trace.push({
      step: 'query_rows',
      outcome: 'succeeded',
      elapsed_ms: now() - queryStartedAt,
      error_code: null,
    });

    const groups = groupChargeLines(result.rows);
    const rowCount = groups.reduce((sum, group) => sum + group.lines.length, 0);

    return {
      ok: true,
      his_side_available: true,
      view: HIS_VIEW_NAME,
      charset: charset.charset,
      charset_source: charset.source,
      server_charset: serverCharset,
      groups,
      error_code: null,
      reason_zh: null,
      retryable: false,
      attempts,
      trace,
      columns,
      notes: [
        `院内侧取到 ${rowCount} 条收费行，归为 ${groups.length} 组（居民标识 × 项目编码）`,
        `连接字符集 ${charset.charset}（${charset.source === 'env' ? '来自环境变量' : '默认值'}），库端字符集 ${serverCharset ?? '未取到'}`,
      ],
    };
  } catch (err) {
    const classified = classifyHisDriverError(err);
    trace.push({
      step: 'query_rows',
      outcome: 'failed',
      elapsed_ms: 0,
      error_code: classified.code,
    });
    return {
      ...base,
      charset: charset.charset,
      charset_source: charset.source,
      attempts,
      error_code: classified.code,
      reason_zh: classified.reason_zh,
      retryable: classified.retryable,
      notes: [`院内侧未取到（${classified.code}）：${classified.reason_zh}`],
    };
  } finally {
    const closeStartedAt = now();
    try {
      await driver.close();
      trace.push({
        step: 'close',
        outcome: 'succeeded',
        elapsed_ms: now() - closeStartedAt,
        error_code: null,
      });
    } catch {
      trace.push({
        step: 'close',
        outcome: 'failed',
        elapsed_ms: now() - closeStartedAt,
        error_code: HIS_DB_ERROR_CODES.sourceUnreachable,
      });
    }
  }
}

/* ------------------------------------------------------------------ *
 * 行归一
 * ------------------------------------------------------------------ */

/**
 * 列名 → 规范列名（**大小写不敏感**）。
 *
 * Oracle 未加引号的标识符一律返回大写（`CHARGE_ID`），而视图定义里写的
 * 是小写（`charge_id`）；不同厂商的视图还有 `Charge_Id` 这类写法。
 * 认列按大小写不敏感匹配，缺列才挂起——否则一次大小写差异就把整批挂起，
 * 白白逼信息科去改视图。
 */
function buildColumnIndex(columns: readonly string[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const column of columns) {
    const key = String(column).trim().toLowerCase();
    if (key !== '' && !index.has(key)) index.set(key, key);
  }
  return index;
}

/** 把一行的键归一成小写（与列名索引同一口径）。 */
function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    const lower = key.trim().toLowerCase();
    if (!(lower in out)) out[lower] = value;
  }
  return out;
}

/** 取一行里某列的值（列不存在 → null）。 */
function cell(row: Record<string, unknown>, name: string): unknown {
  const value = row[name.toLowerCase()];
  return value === undefined ? null : value;
}

/** 字符串化（去掉首尾空白；null / undefined → null）。 */
function toText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

/** 布尔判定（视图里的 1 / 'Y' / 'TRUE' 都算真）。 */
function toBoolean(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === 'number') return value !== 0;
  const text = toText(value);
  if (text === null) return false;
  return ['1', 'Y', 'YES', 'TRUE', 'T', '是'].includes(text.toUpperCase());
}

/** 按（居民标识 × 项目编码）归组，并把类目归一到 14 类。 */
function groupChargeLines(rows: readonly Record<string, unknown>[]): HisChargeGroup[] {
  const groups = new Map<string, HisChargeGroup>();

  for (const rawRow of rows) {
    const row = normalizeRow(rawRow);
    const patientRef = toText(cell(row, 'patient_ref'));
    const projectCode = toText(cell(row, 'project_code'));
    const rawClass = toText(cell(row, 'charge_class')) ?? '';
    const resolved = rawClass === '' ? null : resolveChargeClassKey(rawClass);
    const rawAmount = cell(row, 'amount');
    const amount =
      rawAmount === null || rawAmount === undefined
        ? null
        : parseAmountToCents(String(rawAmount));

    const key = JSON.stringify([patientRef, projectCode]);
    let group = groups.get(key);
    if (!group) {
      group = {
        patient_ref: patientRef,
        project_code: projectCode,
        lines: [],
        unrecognized_classes: [],
        missing_amount_lines: 0,
        degraded: false,
        degraded_reason: null,
      };
      groups.set(key, group);
    }

    if (resolved === null) {
      if (rawClass !== '' && !group.unrecognized_classes.includes(rawClass)) {
        group.unrecognized_classes.push(rawClass);
      }
    }
    if (amount === null) group.missing_amount_lines += 1;

    group.lines.push({
      charge_id: toText(cell(row, 'charge_id')),
      patient_ref: patientRef,
      project_code: projectCode,
      charge_class: resolved ?? '',
      charge_class_raw: rawClass,
      amount,
      service_date: toText(cell(row, 'service_date')),
      item: toText(cell(row, 'item')),
      consultation: toBoolean(cell(row, 'consultation_declared')),
    });
  }

  for (const group of groups.values()) {
    const reasons: string[] = [];
    if (group.unrecognized_classes.length > 0) {
      reasons.push(
        `出现 14 类之外的类目 ${group.unrecognized_classes.join('、')}——该行金额未纳入类目口径`,
      );
    }
    if (group.missing_amount_lines > 0) {
      reasons.push(`${group.missing_amount_lines} 条收费行金额未取到（缺失不等于 0）`);
    }
    group.degraded = reasons.length > 0;
    group.degraded_reason = reasons.length > 0 ? reasons.join('；') : null;
  }

  return [...groups.values()];
}

/**
 * 取一条减免记录对应的院内收费行。
 *
 * 匹配键 = 居民标识 × 项目编码（与实体绑定的口径一致）。认不出来的组
 * （降级组）在这里被**排除**并由调用方按「院内侧未取到」处理——
 * 把取不到当成「本条没有收费行」，会把多收的钱判成一致。
 */
export function selectChargesForRecord(
  groups: readonly HisChargeGroup[],
  record: { patient_ref?: string | null; project_code?: string | null },
): HisChargeLine[] {
  const patientRef = (record.patient_ref ?? '').trim();
  const projectCode = (record.project_code ?? '').trim();
  const group = groups.find(
    (item) =>
      (item.patient_ref ?? '') === patientRef && (item.project_code ?? '') === projectCode,
  );
  if (!group) return [];
  if (group.degraded) return [];
  return group.lines;
}

/** 这一组是否降级（调用方据此把该条判成「院内侧未取到」）。 */
export function groupDegradedReason(
  groups: readonly HisChargeGroup[],
  record: { patient_ref?: string | null; project_code?: string | null },
): string | null {
  const patientRef = (record.patient_ref ?? '').trim();
  const projectCode = (record.project_code ?? '').trim();
  const group = groups.find(
    (item) =>
      (item.patient_ref ?? '') === patientRef && (item.project_code ?? '') === projectCode,
  );
  if (!group) return null;
  return group.degraded ? group.degraded_reason : null;
}

/* ------------------------------------------------------------------ *
 * 字符集：显式指定
 * ------------------------------------------------------------------ */

/** 读库端字符集（读不到就返回 null——不猜）。 */
async function readServerCharset(driver: HisDriver): Promise<string | null> {
  try {
    const result = await driver.query(
      "SELECT value FROM nls_database_parameters WHERE parameter = 'NLS_CHARACTERSET'",
    );
    const row = result.rows[0];
    if (!row) return null;
    const normalized = normalizeRow(row);
    const value = normalized['value'] ?? Object.values(normalized)[0];
    const text = toText(value);
    return text === null ? null : text.toUpperCase();
  } catch {
    return null;
  }
}

/**
 * 显式指定会话字符集。
 *
 * 做法是发一条 `ALTER SESSION SET NLS_LANG = '…'`——**显式**告诉服务端
 * 这一侧用什么编码，而不是让客户端按平台默认去猜。语句被拒（库不支持这个
 * 字符集 / 账号没这个权限）时，报错并**指名请求的字符集与库端字符集**。
 */
async function applyExplicitCharset(
  driver: HisDriver,
  charset: HisCharset,
  serverCharset: string | null,
): Promise<{ code: HisDbErrorCode; retryable: boolean; reason_zh: string } | null> {
  try {
    await driver.query(`ALTER SESSION SET NLS_LANG = '${charset.nls_lang}'`);
    return null;
  } catch (err) {
    const classified = classifyHisDriverError(err);
    return {
      code: HIS_DB_ERROR_CODES.charsetMismatch,
      retryable: false,
      reason_zh:
        `显式指定字符集失败：请求 ${charset.charset}（NLS_LANG ${charset.nls_lang}）` +
        `${serverCharset ? `，库端字符集 ${serverCharset}` : ''}——${classified.reason_zh}`,
    };
  }
}

/* ------------------------------------------------------------------ *
 * 端口与真实驱动
 * ------------------------------------------------------------------ */

/** 院内侧取数端口（流程层只认这个口子，不认具体驱动）。 */
export interface HisChargeSource {
  fetch(input: HisFetchRequest): Promise<HisFetchResult>;
}

export interface HisFetchRequest {
  batch_no: string;
  /** 本批的减免记录（用来决定要取哪些居民标识的收费行）。 */
  records: readonly { patient_ref?: string | null; project_code?: string | null }[];
}

/**
 * 真实 Oracle 驱动（薄模式，不依赖 Oracle 客户端库）。
 *
 * 驱动**只负责连上库**：连接参数、超时、字符集都是显式传下去的，
 * 口径纪律（列探测、失败分类、降级）在 `his-db.ts` 里。
 */
async function createRealHisDriver(): Promise<HisDriver> {
  const { createOracleDriver } = await import('./oracle-driver.ts');
  return createOracleDriver();
}

/**
 * 构造院内侧取数通道。
 *
 * 凭据在**构造时**就解析——缺项直接抛错并指名缺哪个变量（拒绝启动），
 * 不给「先跑起来再说」的余地：连不上库而不知道缺哪个变量，是结算日
 * 最耗时间的排查方式。
 */
export function createHisChargeSource(
  options: {
    env?: NodeJS.ProcessEnv;
    driver?: HisDriver;
    connect_timeout_ms?: number;
    max_attempts?: number;
    backoff_ms?: number;
  } = {},
): HisChargeSource {
  const env = options.env ?? process.env;
  const credentials = resolveHisCredentials(env);
  const charset = resolveHisCharset(env);
  return {
    async fetch(input: HisFetchRequest): Promise<HisFetchResult> {
      const refs = [
        ...new Set(
          input.records
            .map((record) => (record.patient_ref ?? '').trim())
            .filter((ref) => ref !== ''),
        ),
      ];
      return fetchHisCharges({
        batch_no: input.batch_no,
        patient_refs: refs,
        driver: options.driver,
        credentials,
        charset,
        env,
        connect_timeout_ms: options.connect_timeout_ms,
        max_attempts: options.max_attempts,
        backoff_ms: options.backoff_ms,
      });
    },
  };
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/**
 * 超时包装：超时**单独成一类**，不与其它失败混在一起。
 *
 * 计时器**不能 unref**：连接卡住（驱动既不成功也不报错）时，只有这个
 * 计时器能把流程从「无限等」里救出来。unref 过的计时器在事件循环空转时
 * 不会触发，进程会带着一个没落地的 await 直接退出（退出码 13）——
 * 表现是「命令跑着跑着就没了，什么也没说」，比报错还难查。
 */
async function withTimeout<T>(
  fn: () => Promise<T>,
  timeout_ms: number,
): Promise<{ kind: 'value'; value: T } | { kind: 'timeout' }> {
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new TimeoutSignal()), timeout_ms);
  });
  try {
    const value = await Promise.race([fn(), timeoutPromise]);
    return { kind: 'value', value };
  } catch (err) {
    if (err instanceof TimeoutSignal) return { kind: 'timeout' };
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
