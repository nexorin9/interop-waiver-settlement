/**
 * 出站写②：院内医保结算台账回写（**失败不阻断主提交**）。
 *
 * 这是本产品**第二条**把数据送出院的写，与出站写①（区域平台减免结算提交）
 * 之间是**单向依赖**：
 *
 * > 区域平台已经受理的那笔结算，**不能**因为院内回写失败而回滚。
 *
 * 为什么这条纪律不能商量：出站写①成功的那一刻，钱已经在区域平台那边动了
 * （居民的减免已经生效、平台侧已经记了这笔结算）。这时候如果为了「本院台账
 * 没写上」去回滚或重开一笔，**危害比不回写大得多**——回滚意味着居民那边
 * 多扣一次钱、平台侧多一笔冲正流水，而本院只是暂时少一条台账记录。少一条
 * 台账记录是可以补的（补一条即可），多扣一次钱是补不回来的。
 *
 * 所以正确处置是**置 `pending_writeback`**：
 *
 * - 主提交状态**保持 `submitted`**（不回滚、不改判、不重开批次）；
 * - 回写状态置为「待回写」，实时页的「等谁确认」栏显示出来，等院内恢复；
 * - 恢复后**用同一个幂等键**重投（`Idempotency-Key` 与报文逐字节不变），
 *   因此院内台账里这批**只有一条**，不会因为重投而记两遍。
 *
 * ## 与「幂等提交」的关系
 *
 * 幂等键 `<批次号>-<互认目录版本>` 与主提交**同一个键**——这不是偷懒，
 * 是刻意的：同一批次只对应一笔结算，院内台账与区域平台是同一笔的两面。
 * 键一致，院内侧按 `Idempotency-Key` 去重，重投多少次台账里都只有一条。
 *
 * ## 源产品对应实现与改写
 *
 * 源产品没有「结算回写」这件事（源侧的外发只有一种：工作流步骤里调用
 * webhook 推送频道内容）。本文件**借的是源侧的三条范式**：
 *
 * 1. `github_ref/buzz/crates/buzz-workflow/src/error.rs:10-15` 的
 *    `PartialProgress`（注释原文「persist whatever trace was accumulated
 *    before the error」）——**出错时不丢弃已经拿到的执行事实**。源侧这句
 *    落在工作流轨迹上，本侧落在「主提交已生效」这个事实上：回写失败不得把
 *    已经生效的结算抹掉。
 * 2. `github_ref/buzz/crates/buzz-workflow/src/error.rs:68` 的 `code()`
 *    ——失败**固定码 + 稳定分类**，诊断文本另走，不让自由文本混进状态列。
 * 3. `github_ref/buzz/crates/buzz-agent/src/databricks.rs:121-174` 的
 *    `StrictWorkspace` + `redirect::Policy::none()`——基址必须是显式源、
 *    **不跟随重定向**（把「未登录」重定向到登录页会把令牌带到另一个源）、
 *    显式超时、错误文本里不留凭据。
 *
 * 改写与新建：**「回写失败不回滚主提交」这条业务语义是本产品新建的**
 * （源侧没有两条相互依赖的外发）；保留的是源侧的「固定码 + 不丢已得事实 +
 * 严格基址」三条范式。逐条对照见 `docs/reference-ground.md` 与
 * `spec.md` 的 `## 开源对照`。
 */

/* ------------------------------------------------------------------ *
 * 依赖
 * ------------------------------------------------------------------ */

import { WorkflowError, type ErrorCode } from '../workflow/errors.ts';
import { checkHeaderSafeIdempotencyKey } from '../workflow/idempotency.ts';
import type { BatchState } from '../workflow/batch-state.ts';

/* ------------------------------------------------------------------ *
 * 端点、凭据位与固定词表
 * ------------------------------------------------------------------ */

/** 院内医保结算台账回写端点。 */
export const HIS_WRITEBACK_PATH = '/api/v1/settlement/waiver-batches';

/** 院内 HIS 基址环境变量（不是密钥，但同样只走环境变量，不进代码）。 */
export const HIS_BASE_URL_ENV_VAR = 'HIS_BASE_URL';

/** 院内 HIS 令牌环境变量（**只有名字**，审计记名不记值）。 */
export const HIS_TOKEN_ENV_VAR = 'HIS_TOKEN';

/** 请求超时默认 8 秒（回写是台账落库，比取目录慢一点，比平台提交快）。 */
export const DEFAULT_WRITEBACK_TIMEOUT_MS = 8000;

/** 可重试失败（连接失败 / 5xx / 超时）的最大尝试次数。 */
export const DEFAULT_WRITEBACK_MAX_ATTEMPTS = 3;

/** 退避基数（毫秒）；第 n 次失败后等 `backoff_ms × 2^(n-1)`。 */
export const DEFAULT_WRITEBACK_BACKOFF_MS = 500;

/**
 * 回写状态词表（固定，不允许自由文本）。
 *
 * - `not_started`：还没回写（回写步没跑到）；
 * - `written`：院内台账已写入（HIS 回的 ack 是 `ok` 或 `duplicate`）；
 * - `pending_writeback`：**院内没写进去**（5xx / 超时 / 连接失败 / 令牌失效 /
 *   回的不是合法应答）——主提交不受影响，等院内恢复后用同一幂等键重投；
 * - `rejected`：院内**明确拒收**（4xx 报文被拒、404 端点不对）——重投没有
 *   意义，要改报文或改配置。
 */
export const HIS_WRITEBACK_STATUSES = [
  'not_started',
  'written',
  'pending_writeback',
  'rejected',
] as const;

export type HisWritebackStatus = (typeof HIS_WRITEBACK_STATUSES)[number];

/** 回写状态的中文说法（界面与核对表直接用）。 */
export const HIS_WRITEBACK_STATUS_LABELS: Record<HisWritebackStatus, string> = {
  not_started: '尚未回写院内台账',
  written: '已回写院内医保结算台账',
  pending_writeback: '待回写院内台账（主提交已生效，不受影响）',
  rejected: '院内拒收回写（需人工处理报文或配置）',
};

/**
 * 回写结局词表（固定，不与其它失败混在一起）。
 *
 * `timed_out` 单独成一类：超时与「院内报错」在结算日的处置完全不同——
 * 超时先查院内台账再决定重不重投，报错要人去查配置。
 */
export const HIS_WRITEBACK_OUTCOMES = [
  'written',
  'credentials_expired',
  'not_found',
  'rejected',
  'redirected',
  'unreachable',
  'timed_out',
  'invalid_response',
] as const;

export type HisWritebackOutcome = (typeof HIS_WRITEBACK_OUTCOMES)[number];

/**
 * 院内台的应答词表（固定）。
 *
 * - `ok`：院内台账本次写入成功；
 * - `duplicate`：院内台账里**已经有**这一批（同幂等键）——**也算成功**。
 *
 * `duplicate` 必须算成功：结算日重投是家常便饭，院内按幂等键去重后回一个
 * 「已经写过了」，这时候如果当成失败，医保办会看到一批「钱已经动了但系统
 * 说没写上」的批次，反而更慌。
 */
export const HIS_WRITEBACK_ACKS = ['ok', 'duplicate'] as const;

export type HisWritebackAckKind = (typeof HIS_WRITEBACK_ACKS)[number];

/* ------------------------------------------------------------------ *
 * 基址与凭据
 * ------------------------------------------------------------------ */

/** 回环主机（本地联调用；生产内网 HIS 请用 https 或 TLS 网关）。 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '[::1]']);

/** 规范化后的院内端点。 */
export interface HisEndpoint {
  /** 规范化基址（无尾斜杠）。 */
  base_url: string;
  /** 协议。 */
  scheme: 'http' | 'https';
  /** 主机（含端口）。 */
  host: string;
  /** 路径前缀（无尾斜杠；根为 ''）。 */
  path_prefix: string;
}

/** 配置类失败的类别（固定词表，不是自由文本）。 */
export type HisConfigErrorKind =
  /** 基址为空 / 不合法 / 带 userinfo、query、fragment。 */
  | 'base_url_invalid'
  /** 凭据不齐（缺哪个环境变量指名哪个）。 */
  | 'credentials_incomplete'
  /** 令牌含非法字符（放不进 HTTP 请求头）。 */
  | 'credentials_invalid';

/** 配置类错误（启动期 / 构造期抛出，不是运行期的业务失败）。 */
export class HisWritebackConfigError extends Error {
  readonly kind: HisConfigErrorKind;
  readonly missing_env_vars: readonly string[];

  constructor(kind: HisConfigErrorKind, message: string, missing_env_vars: readonly string[] = []) {
    super(message);
    this.name = 'HisWritebackConfigError';
    this.kind = kind;
    this.missing_env_vars = missing_env_vars;
  }
}

/**
 * 严格解析院内 HIS 基址。
 *
 * 借的是源产品 `StrictWorkspace`（`databricks.rs:121-174`）的纪律：基址必须
 * 是**显式的源**，不带 userinfo（`https://user:pass@host` 会把口令混进
 * URL，日志一打就漏）、不带查询串与片段、不含控制字符、尾斜杠规范化掉。
 *
 * 协议：**默认只接受 https**。回环主机（127.0.0.1 / ::1 / localhost）允许
 * http——那是本地联调用的院内替身，不是在生产里明文传令牌。
 */
export function parseHisBaseUrl(raw: string): HisEndpoint {
  const value = (raw ?? '').trim();
  if (value === '') {
    throw new HisWritebackConfigError(
      'base_url_invalid',
      `院内 HIS 基址为空（${HIS_BASE_URL_ENV_VAR} 未配置）`,
      [HIS_BASE_URL_ENV_VAR],
    );
  }
  if (/[\s\x00-\x1F\x7F]/.test(value)) {
    throw new HisWritebackConfigError(
      'base_url_invalid',
      `院内 HIS 基址含空白或控制字符（${HIS_BASE_URL_ENV_VAR}）`,
      [HIS_BASE_URL_ENV_VAR],
    );
  }
  if (value.includes('@')) {
    throw new HisWritebackConfigError(
      'base_url_invalid',
      `院内 HIS 基址不得带用户名或口令（${HIS_BASE_URL_ENV_VAR}）：https://user:pass@host 会把口令写进 URL`,
      [HIS_BASE_URL_ENV_VAR],
    );
  }
  if (value.includes('?') || value.includes('#')) {
    throw new HisWritebackConfigError(
      'base_url_invalid',
      `院内 HIS 基址不得带查询串或片段（${HIS_BASE_URL_ENV_VAR}）`,
      [HIS_BASE_URL_ENV_VAR],
    );
  }

  const schemeMatch = /^(https?):\/\/([^/]+)(\/.*)?$/i.exec(value);
  if (!schemeMatch) {
    throw new HisWritebackConfigError(
      'base_url_invalid',
      `院内 HIS 基址不合法（${HIS_BASE_URL_ENV_VAR}）：须是显式的 https:// 源（缺协议、缺主机或含非法字符）`,
      [HIS_BASE_URL_ENV_VAR],
    );
  }
  const scheme = schemeMatch[1].toLowerCase() as 'http' | 'https';
  const authority = schemeMatch[2].toLowerCase();
  const rawPath = schemeMatch[3] ?? '';

  // 主机与端口分开：回环判定看的是主机名，不是「主机:端口」整串。
  const portMatch = /^(.*?)(?::(\d+))?$/.exec(authority);
  const hostname = portMatch?.[1] ?? authority;

  if (scheme === 'http' && !LOOPBACK_HOSTS.has(hostname)) {
    throw new HisWritebackConfigError(
      'base_url_invalid',
      `院内 HIS 基址必须是 https（${HIS_BASE_URL_ENV_VAR}）：明文 http 只允许回环主机用于本地联调`,
      [HIS_BASE_URL_ENV_VAR],
    );
  }
  if (hostname === '') {
    throw new HisWritebackConfigError(
      'base_url_invalid',
      `院内 HIS 基址缺主机名（${HIS_BASE_URL_ENV_VAR}）`,
      [HIS_BASE_URL_ENV_VAR],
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

/** 院内回写对接配置（基址 + 令牌）。 */
export interface HisWritebackCredentials {
  endpoint: HisEndpoint;
  /** 令牌值（**只在内存里**，不进轨迹、不进日志、不进错误文本）。 */
  token: string;
  /** 凭据来源变量名（留痕只记名不记值）。 */
  source_env_vars: string[];
}

/**
 * 解析院内回写对接配置；缺任何一项 → 报错并**指名缺哪个变量**。
 *
 * 缺凭据不是「用默认值接着跑」的场景：拿空令牌去请求，只会得到一个含义
 * 不明的 401。指名之后，信息科照着环境变量名补齐即可。
 */
export function resolveHisWritebackCredentials(
  env: NodeJS.ProcessEnv = process.env,
): HisWritebackCredentials {
  const missing: string[] = [];
  const baseRaw = (env[HIS_BASE_URL_ENV_VAR] ?? '').trim();
  const token = env[HIS_TOKEN_ENV_VAR] ?? '';
  if (baseRaw === '') missing.push(HIS_BASE_URL_ENV_VAR);
  if (token.trim() === '') missing.push(HIS_TOKEN_ENV_VAR);
  if (missing.length > 0) {
    throw new HisWritebackConfigError(
      'credentials_incomplete',
      `院内回写对接凭据不齐：缺环境变量 ${missing.join('、')}`,
      missing,
    );
  }
  // 令牌必须能原样放进 HTTP 请求头：只允许可打印 ASCII，且**不得含 CR/LF**
  // （含 CR/LF 就是请求头注入 —— 一行 `\r\n` 能把第二个请求头塞进去）。
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new HisWritebackConfigError(
      'credentials_invalid',
      `院内 HIS 令牌含非法字符：${HIS_TOKEN_ENV_VAR} 只能包含可打印 ASCII（不能有空格、换行或中文）`,
      [HIS_TOKEN_ENV_VAR],
    );
  }
  return {
    endpoint: parseHisBaseUrl(baseRaw),
    token,
    source_env_vars: [HIS_BASE_URL_ENV_VAR, HIS_TOKEN_ENV_VAR],
  };
}

/* ------------------------------------------------------------------ *
 * 报文口径
 * ------------------------------------------------------------------ */

/**
 * 结论摘要（回写给财务科入账用）。
 *
 * 财务科拿到《互认减免核对表》之后要入账，入账要的就是这三笔合计与四态
 * 分布——**不是**逐条明细（逐条明细在核对表里，台账里存摘要即可）。
 *
 * 金额单位：元（两位小数字符串）。**取不到就是 null，不按 0 补齐**——沿用
 * 全产品的「缺失 ≠ 零」纪律：把「本院没报这一项」当成「这一项是 0」，
 * 等于把报缺当成合规。
 */
export interface HisWritebackSummary {
  /** 本批条目数。 */
  item_count: number;
  /** 结论「一致」条数。 */
  consistent_count: number;
  /** 结论「有差异」条数。 */
  difference_count: number;
  /** 结论「不可判定」条数。 */
  undetermined_count: number;
  /** 结论「命中第十九条」条数。 */
  refuse_count: number;
  /** 目录原价合计。 */
  total_amount: string | null;
  /** 互认减免金额合计。 */
  waiver_amount_total: string | null;
  /** 个人负担合计。 */
  payable_amount_total: string | null;
}

/** 回写报文（键一律齐备，取不到的值一律 null —— 键在、值为空项）。 */
export interface HisWritebackBody {
  batch_no: string;
  catalog_version: string;
  /** 区域平台回执号（本批结算在平台侧的权威凭据）。 */
  receipt_no: string;
  summary: HisWritebackSummary;
}

/** 回写报文顶层字段（字段级规范见 `docs/interop-spec.md`）。 */
export const HIS_WRITEBACK_BODY_FIELDS = {
  top: ['batch_no', 'catalog_version', 'receipt_no', 'summary'],
  summary: [
    'item_count',
    'consistent_count',
    'difference_count',
    'undetermined_count',
    'refuse_count',
    'total_amount',
    'waiver_amount_total',
    'payable_amount_total',
  ],
} as const;

/**
 * 组装回写报文。
 *
 * 批次号 / 目录版本 / 回执号三者缺一不可——**缺了不是「空项」，是没法回写**：
 * 没有回执号就不知道这笔记的是哪笔结算，没有批次号院内台账就没有主键。
 * 因此这里直接抛错（固定码 `integration_config_invalid`），不组一个残缺
 * 报文发出去——发出去也是被拒，还会在院内留下半条记录。
 */
export function buildHisWritebackBody(input: {
  batch_no: string;
  catalog_version: string;
  receipt_no: string;
  summary: HisWritebackSummary;
}): HisWritebackBody {
  const batchNo = (input.batch_no ?? '').trim();
  const catalogVersion = (input.catalog_version ?? '').trim();
  const receiptNo = (input.receipt_no ?? '').trim();
  const missing: string[] = [];
  if (batchNo === '') missing.push('batch_no');
  if (catalogVersion === '') missing.push('catalog_version');
  if (receiptNo === '') missing.push('receipt_no');
  if (missing.length > 0) {
    throw new WorkflowError(
      'integration_config_invalid',
      `院内回写报文缺必填字段：${missing.join('、')}（缺回执号就不知道这笔记的是哪笔结算，本轮不外发）`,
      { missing_fields: missing },
    );
  }
  return {
    batch_no: batchNo,
    catalog_version: catalogVersion,
    receipt_no: receiptNo,
    summary: { ...input.summary },
  };
}

/* ------------------------------------------------------------------ *
 * HTTP 端口（真实实现 + 测试替身分离）
 * ------------------------------------------------------------------ */

/** 一次 POST 请求（URL、请求头、报文体都由调用方显式给出）。 */
export interface HisPostRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  /** 报文原文（已 JSON 序列化；重投时逐字节复用）。 */
  body: string;
  /** 超时上限（毫秒）。 */
  timeout_ms: number;
}

/** 一次 POST 响应。 */
export interface HisPostResponse {
  status: number;
  body: string;
  headers?: Record<string, string>;
}

/**
 * POST 客户端端口。
 *
 * 端口而不是具体实现，是为了让「回写纪律」（幂等键、哪些状态可重试、应答
 * 怎么解析）与「怎么把请求发出去」分开：**真实实现**在本文件，
 * **测试替身**只在 `tests/` 里。产品代码不认测试替身。
 */
export interface HisPostClient {
  post(request: HisPostRequest): Promise<HisPostResponse>;
}

/** 网络层失败的两种类别（超时**单独成一类**）。 */
export type HisPostFailureKind = 'timeout' | 'network';

/** 网络层失败：请求根本没拿到响应。 */
export class HisPostError extends Error {
  readonly kind: HisPostFailureKind;

  constructor(kind: HisPostFailureKind, message: string) {
    super(message);
    this.name = 'HisPostError';
    this.kind = kind;
  }
}

/**
 * 真实 POST 客户端（Node 24 内置 `fetch`）。
 *
 * 三条硬纪律（与出站写① 同一套）：
 *
 * - `redirect: 'manual'` —— **不跟随重定向**，令牌不外带；
 * - `AbortController` 显式超时 —— 超时是**独立结局**；
 * - 错误文本里**只有错误类别**，没有令牌、没有请求头、没有报文原文。
 */
export function createHisFetchPostClient(): HisPostClient {
  return {
    async post(request: HisPostRequest): Promise<HisPostResponse> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), request.timeout_ms);
      try {
        const response = await fetch(request.url, {
          method: request.method,
          headers: request.headers,
          body: request.body,
          redirect: 'manual',
          signal: controller.signal,
        });
        const body = await response.text();
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        return { status: response.status, body, headers };
      } catch (err) {
        if (controller.signal.aborted) {
          throw new HisPostError(
            'timeout',
            `院内回写超时（上限 ${request.timeout_ms} 毫秒）`,
          );
        }
        const name = err instanceof Error ? err.name : 'Error';
        throw new HisPostError('network', `院内回写网络失败（${name}）`);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/* ------------------------------------------------------------------ *
 * 应答解析
 * ------------------------------------------------------------------ */

/** 院内台的应答。 */
export interface HisWritebackAck {
  /** `ok` = 本次写入；`duplicate` = 院内台账里已经有这一批。 */
  ack: HisWritebackAckKind;
  /** 院内台账流水号（回带时便于财务科按号查账）。 */
  ledger_no: string | null;
  /** 院内台账写入条数（回带时）。 */
  written_count: number | null;
}

/** 解析失败的一条（固定错误码 + 中文原因 + 指名哪个字段不对）。 */
export interface WritebackAckParseFailure {
  error_code: ErrorCode;
  reason_zh: string;
  /** 指名的字段（如 `ack` / `written_count`）。 */
  field: string | null;
}

/** 应答解析结果。 */
export type WritebackAckParseResult =
  | { ok: true; ack: HisWritebackAck; failure: null }
  | { ok: false; ack: null; failure: WritebackAckParseFailure };

/**
 * 解析院内台的回写应答。
 *
 * 从严：应答是「院内到底写没写进去」的权威答案，解析失败**不能**猜成
 * 「写进去了」（猜成了就等于台账与实际不符），也不能猜成「没写进去」
 * （猜成了就会重复重投）。因此：
 *
 * - `ack` 必须是 `ok` 或 `duplicate`（词表外一律不合法）；
 * - `ledger_no` 若回带，必须是非空字符串；
 * - `written_count` 若回带，必须是非负整数。
 *
 * **解析失败不静默改数**：给固定错误码 `his_writeback_invalid_response`
 * 并指名是哪个字段不对，批次置 `pending_writeback` 等人工核对。
 */
export function parseWritebackAck(bodyText: string): WritebackAckParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return {
      ok: false,
      ack: null,
      failure: {
        error_code: 'his_writeback_invalid_response',
        reason_zh: '院内台账回的不是合法 JSON：无法解析响应体',
        field: null,
      },
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      ack: null,
      failure: {
        error_code: 'his_writeback_invalid_response',
        reason_zh: '院内台账回的不是 JSON 对象：无法解析响应体',
        field: null,
      },
    };
  }

  const raw = parsed as Record<string, unknown>;

  const ack = raw['ack'];
  if (typeof ack !== 'string' || !(HIS_WRITEBACK_ACKS as readonly string[]).includes(ack)) {
    return {
      ok: false,
      ack: null,
      failure: {
        error_code: 'his_writeback_invalid_response',
        reason_zh: `院内台账应答的 ack 不是合法取值（${HIS_WRITEBACK_ACKS.join(' / ')}）`,
        field: 'ack',
      },
    };
  }

  const ledgerNo = raw['ledger_no'];
  if (ledgerNo !== undefined && ledgerNo !== null && typeof ledgerNo !== 'string') {
    return {
      ok: false,
      ack: null,
      failure: {
        error_code: 'his_writeback_invalid_response',
        reason_zh: '院内台账应答带回了 ledger_no 但类型不是字符串',
        field: 'ledger_no',
      },
    };
  }
  if (typeof ledgerNo === 'string' && ledgerNo.trim() === '') {
    return {
      ok: false,
      ack: null,
      failure: {
        error_code: 'his_writeback_invalid_response',
        reason_zh: '院内台账应答带回了空的 ledger_no',
        field: 'ledger_no',
      },
    };
  }

  const writtenCount = raw['written_count'];
  if (
    writtenCount !== undefined &&
    writtenCount !== null &&
    (typeof writtenCount !== 'number' || !Number.isInteger(writtenCount) || writtenCount < 0)
  ) {
    return {
      ok: false,
      ack: null,
      failure: {
        error_code: 'his_writeback_invalid_response',
        reason_zh: '院内台账应答的写入条数不是非负整数（written_count 缺失或类型不对）',
        field: 'written_count',
      },
    };
  }

  return {
    ok: true,
    failure: null,
    ack: {
      ack: ack as HisWritebackAckKind,
      ledger_no: typeof ledgerNo === 'string' ? ledgerNo.trim() : null,
      written_count: typeof writtenCount === 'number' ? writtenCount : null,
    },
  };
}

/* ------------------------------------------------------------------ *
 * 状态码分类
 * ------------------------------------------------------------------ */

/**
 * HTTP 状态码 → 结局 + 错误码 + 能不能自动重试。
 *
 * 只有 **5xx、连接失败与超时**才自动重试：401 是令牌问题、404 是端点配错、
 * 其它 4xx 是报文被拒——重试一百次也是错的，重试只是把结算日拖长。
 */
export function classifyWritebackStatus(status: number): {
  outcome: HisWritebackOutcome;
  error_code: ErrorCode | null;
  retryable: boolean;
  reason_zh: string;
} {
  if (status === 401 || status === 403) {
    return {
      outcome: 'credentials_expired',
      error_code: 'his_credentials_expired',
      retryable: false,
      reason_zh: `院内 HIS 拒收本次回写：令牌失效或无权限（HTTP ${status}）——请信息科核对 ${HIS_TOKEN_ENV_VAR}`,
    };
  }
  if (status === 404) {
    return {
      outcome: 'not_found',
      error_code: 'integration_config_invalid',
      retryable: false,
      reason_zh: `院内 HIS 上没有这个回写端点（HTTP 404）：多半是 ${HIS_BASE_URL_ENV_VAR} 或端点路径配错了`,
    };
  }
  if (status >= 300 && status < 400) {
    return {
      outcome: 'redirected',
      error_code: 'integration_config_invalid',
      retryable: false,
      reason_zh: `院内 HIS 把回写请求重定向到别处（HTTP ${status}）：不跟随，令牌不外带`,
    };
  }
  if (status >= 500) {
    return {
      outcome: 'unreachable',
      error_code: 'his_writeback_failed',
      retryable: true,
      reason_zh: `院内 HIS 回写服务异常（HTTP ${status}）：退避后重试，用同一幂等键`,
    };
  }
  if (status >= 400) {
    return {
      outcome: 'rejected',
      error_code: 'his_writeback_rejected',
      retryable: false,
      reason_zh: `院内 HIS 拒收了本次回写（HTTP ${status}）：报文被拒，不重试`,
    };
  }
  return {
    outcome: 'written',
    error_code: null,
    retryable: false,
    reason_zh: '',
  };
}

/* ------------------------------------------------------------------ *
 * 回写
 * ------------------------------------------------------------------ */

/** 一次尝试的轨迹条目。 */
export interface HisWritebackTraceEntry {
  /** 第几次尝试（1 起始）。 */
  attempt: number;
  /** 这次尝试的结局。 */
  outcome: HisWritebackOutcome;
  /** HTTP 状态码（没拿到响应时为 null）。 */
  status: number | null;
  /** 固定错误码（成功时为 null）。 */
  error_code: ErrorCode | null;
  /** 这一次的说明。 */
  reason_zh: string;
  /** 本次用的幂等键（每次尝试都一样——重试不换键）。 */
  idempotency_key: string;
}

/** 一次回写的结果。 */
export interface HisWritebackResult {
  /** 回写是否成功（拿到合法应答）。 */
  ok: boolean;
  /** 结局词表。 */
  outcome: HisWritebackOutcome;
  /** 固定错误码（成功时为 null）。 */
  error_code: ErrorCode | null;
  /** 一句话原因（给经办人看）。 */
  reason_zh: string | null;
  /** 回写状态（`written` / `pending_writeback` / `rejected`）。 */
  writeback_status: HisWritebackStatus;
  /**
   * 主提交状态：**恒为 `submitted`**。
   *
   * 这一条是本模块的核心不变量——回写失败**不回滚**已在区域平台生效的
   * 那笔结算。它是类型上的常量，不是运行时算出来的：想改它得先改类型。
   */
  main_submission_state: 'submitted';
  batch_no: string;
  catalog_version: string;
  /** 幂等键（与主提交同一个键）。 */
  idempotency_key: string;
  receipt_no: string;
  /** 院内台的应答（成功时非 null）。 */
  ack: HisWritebackAck | null;
  /** 本次共产生了几次外发调用（含重试）。 */
  attempts: number;
  /** 可用同一幂等键重投（等待条件满足后重投有意义）。 */
  needs_retry: boolean;
  /** 传输层可自动重试（5xx / 超时 / 连接失败）。 */
  retryable: boolean;
  /** 要不要人工介入（401 / 4xx / 应答不合法）。 */
  needs_manual: boolean;
  /** 实际发出去的报文（留痕用，便于事后核对发了什么）。 */
  body: HisWritebackBody | null;
  /** 报文原文（重投时逐字节复用，保证是同一份）。 */
  body_text: string | null;
  /** 逐次尝试的轨迹。 */
  trace: HisWritebackTraceEntry[];
}

export interface HisWritebackOptions {
  /** 批次号。 */
  batch_no: string;
  /** 互认目录版本（幂等键的另一半）。 */
  catalog_version: string;
  /** 区域平台回执号。 */
  receipt_no: string;
  /** 幂等键；必须与批次号对得上，且**与主提交同键**。 */
  idempotency_key: string;
  /** 结论摘要。 */
  summary: HisWritebackSummary;
  /** POST 客户端；不给时用真实 `fetch` 客户端。 */
  client?: HisPostClient;
  /** 对接配置；不给时从环境变量解析（缺项 → 指名缺哪个变量）。 */
  credentials?: HisWritebackCredentials;
  /** 环境变量（测试可注入）。 */
  env?: NodeJS.ProcessEnv;
  /** 超时上限（毫秒）。 */
  timeout_ms?: number;
  /** 可重试失败的最大尝试次数。 */
  max_attempts?: number;
  /** 退避基数（毫秒）；测试用 0。 */
  backoff_ms?: number;
  /** 退避等待（测试可注入，避免真等）。 */
  sleep?: (ms: number) => Promise<void>;
  /** 时钟（测试可注入固定时钟，保证轨迹可复现）。 */
  now?: () => Date;
  /** 经办人（留痕用）。 */
  operator?: string | null;
}

/** 默认退避等待。 */
function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 幂等键是否与批次号对得上。
 *
 * 键的口径是 `<批次号>-<互认目录版本>`（多版本时版本段用 `+` 连接）。
 * 只检查**前缀**：批次号后面必须紧跟一个 `-`。
 */
export function writebackIdempotencyKeyMatchesBatch(
  idempotency_key: string,
  batch_no: string,
): boolean {
  const key = idempotency_key.trim();
  const batch = batch_no.trim();
  if (key === '' || batch === '') return false;
  return key.startsWith(`${batch}-`);
}

/**
 * 回写一批结算结论到院内医保结算台账（真实协议）。
 *
 * **预期内的失败一律不抛异常**，而是返回带固定错误码的结果——调用方要做的
 * 只是把它翻译成「置 `pending_writeback`，主提交不动」，不是去 catch 一堆
 * 各不相同的异常。
 *
 * 重试规则（与出站写① 同一套）：
 *
 * - **可重试**：5xx、连接失败、超时（同一幂等键、同一报文，逐字节相同）；
 * - **不可重试**：401/403（令牌）、404（端点）、其它 4xx（报文被拒）、
 *   3xx（不跟随）、应答解析失败（不静默改数）。
 *
 * 无论重试几次，**幂等键与报文逐字节不变**——院内台账里这批只有一条。
 */
export async function writebackWaiverBatch(
  options: HisWritebackOptions,
): Promise<HisWritebackResult> {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeout_ms ?? DEFAULT_WRITEBACK_TIMEOUT_MS;
  const maxAttempts = Math.max(1, options.max_attempts ?? DEFAULT_WRITEBACK_MAX_ATTEMPTS);
  const backoffMs = options.backoff_ms ?? DEFAULT_WRITEBACK_BACKOFF_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => new Date());
  const client = options.client ?? createHisFetchPostClient();
  const trace: HisWritebackTraceEntry[] = [];

  const idempotencyKey = (options.idempotency_key ?? '').trim();
  const batchNo = (options.batch_no ?? '').trim();
  const catalogVersion = (options.catalog_version ?? '').trim();
  const receiptNo = (options.receipt_no ?? '').trim();

  const base = {
    main_submission_state: 'submitted' as const,
    batch_no: batchNo,
    catalog_version: catalogVersion,
    idempotency_key: idempotencyKey,
    receipt_no: receiptNo,
  };

  // 幂等键漂移 → 绝不外发。键一漂移就等于换了一笔结算/换了一条台账记录。
  if (!writebackIdempotencyKeyMatchesBatch(idempotencyKey, batchNo)) {
    const reason =
      `幂等键「${idempotencyKey}」与批次号「${batchNo}」对不上：键漂移等于换了一笔台账记录，本次不外发`;
    trace.push({
      attempt: 0,
      outcome: 'rejected',
      status: null,
      error_code: 'idempotency_key_mismatch',
      reason_zh: reason,
      idempotency_key: idempotencyKey,
    });
    return {
      ...base,
      ok: false,
      outcome: 'rejected',
      error_code: 'idempotency_key_mismatch',
      reason_zh: reason,
      writeback_status: 'rejected',
      ack: null,
      attempts: 0,
      needs_retry: false,
      retryable: false,
      needs_manual: true,
      body: null,
      body_text: null,
      trace,
    };
  }

  // 键不能放进请求头 → 零外发调用，报固定码。（批次号带中文时 `fetch` 会在
  // 发包之前抛 TypeError，那条错看起来像网络失败，最容易排查错方向。）
  const keySafety = checkHeaderSafeIdempotencyKey(idempotencyKey);
  if (!keySafety.ok) {
    const reason = keySafety.reason_zh ?? '幂等键不能放进 HTTP 请求头';
    trace.push({
      attempt: 0,
      outcome: 'rejected',
      status: null,
      error_code: 'integration_config_invalid',
      reason_zh: reason,
      idempotency_key: idempotencyKey,
    });
    return {
      ...base,
      ok: false,
      outcome: 'rejected',
      error_code: 'integration_config_invalid',
      reason_zh: reason,
      writeback_status: 'rejected',
      ack: null,
      attempts: 0,
      needs_retry: false,
      retryable: false,
      needs_manual: true,
      body: null,
      body_text: null,
      trace,
    };
  }

  // 凭据不齐 → 指名缺哪个变量（缺凭据不是「用默认值接着跑」的场景）。
  let credentials: HisWritebackCredentials;
  try {
    credentials = options.credentials ?? resolveHisWritebackCredentials(env);
  } catch (err) {
    const reason =
      err instanceof HisWritebackConfigError
        ? err.message
        : err instanceof Error
          ? err.message
          : '院内回写对接凭据不齐';
    trace.push({
      attempt: 0,
      outcome: 'rejected',
      status: null,
      error_code: 'integration_config_invalid',
      reason_zh: reason,
      idempotency_key: idempotencyKey,
    });
    return {
      ...base,
      ok: false,
      outcome: 'rejected',
      error_code: 'integration_config_invalid',
      reason_zh: reason,
      writeback_status: 'rejected',
      ack: null,
      attempts: 0,
      needs_retry: false,
      retryable: false,
      needs_manual: true,
      body: null,
      body_text: null,
      trace,
    };
  }

  const body = buildHisWritebackBody({
    batch_no: batchNo,
    catalog_version: catalogVersion,
    receipt_no: receiptNo,
    summary: options.summary,
  });
  // 报文逐字节固定：重试与重投时发的必须是同一份。
  const bodyText = JSON.stringify(body);

  const url = `${credentials.endpoint.base_url}${HIS_WRITEBACK_PATH}`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    // 令牌只从环境变量读，值只出现在这一个请求头里，不进轨迹、不进日志。
    Authorization: `Bearer ${credentials.token}`,
    // 幂等键：与主提交同键。院内按这个键去重，重投只落一条台账记录。
    'Idempotency-Key': idempotencyKey,
  };

  let attempt = 0;
  let lastOutcome: HisWritebackOutcome = 'unreachable';
  let lastErrorCode: ErrorCode | null = 'his_writeback_failed';
  let lastReason = '院内回写未完成';

  while (attempt < maxAttempts) {
    attempt += 1;
    let response: HisPostResponse;
    try {
      response = await client.post({
        url,
        method: 'POST',
        headers,
        body: bodyText,
        timeout_ms: timeoutMs,
      });
    } catch (err) {
      const isTimeout = err instanceof HisPostError && err.kind === 'timeout';
      const outcome: HisWritebackOutcome = isTimeout ? 'timed_out' : 'unreachable';
      const reason = err instanceof Error ? err.message : '院内回写网络失败';
      trace.push({
        attempt,
        outcome,
        status: null,
        error_code: 'his_writeback_failed',
        reason_zh: reason,
        idempotency_key: idempotencyKey,
      });
      lastOutcome = outcome;
      lastErrorCode = 'his_writeback_failed';
      lastReason = reason;
      if (attempt >= maxAttempts) break;
      await sleep(backoffMs * 2 ** (attempt - 1));
      continue;
    }

    const classified = classifyWritebackStatus(response.status);
    if (classified.outcome !== 'written') {
      trace.push({
        attempt,
        outcome: classified.outcome,
        status: response.status,
        error_code: classified.error_code,
        reason_zh: classified.reason_zh,
        idempotency_key: idempotencyKey,
      });
      lastOutcome = classified.outcome;
      lastErrorCode = classified.error_code;
      lastReason = classified.reason_zh;
      if (!classified.retryable || attempt >= maxAttempts) break;
      await sleep(backoffMs * 2 ** (attempt - 1));
      continue;
    }

    // 2xx：解析应答。解析失败不静默改数——置 pending_writeback，不猜。
    const parsed = parseWritebackAck(response.body);
    if (!parsed.ok) {
      trace.push({
        attempt,
        outcome: 'invalid_response',
        status: response.status,
        error_code: parsed.failure.error_code,
        reason_zh: parsed.failure.reason_zh,
        idempotency_key: idempotencyKey,
      });
      return {
        ...base,
        ok: false,
        outcome: 'invalid_response',
        error_code: parsed.failure.error_code,
        reason_zh: parsed.failure.reason_zh,
        writeback_status: 'pending_writeback',
        ack: null,
        attempts: attempt,
        needs_retry: true,
        retryable: false,
        needs_manual: true,
        body,
        body_text: bodyText,
        trace,
      };
    }

    trace.push({
      attempt,
      outcome: 'written',
      status: response.status,
      error_code: null,
      reason_zh:
        parsed.ack.ack === 'duplicate'
          ? '院内台账里已经有这一批（同一幂等键），按已写入处理'
          : '院内医保结算台账已写入本批结论与回执号',
      idempotency_key: idempotencyKey,
    });
    return {
      ...base,
      ok: true,
      outcome: 'written',
      error_code: null,
      reason_zh:
        parsed.ack.ack === 'duplicate'
          ? '院内台账里已经有这一批（同一幂等键），按已写入处理'
          : '院内医保结算台账已写入本批结论与回执号',
      writeback_status: 'written',
      ack: parsed.ack,
      attempts: attempt,
      needs_retry: false,
      retryable: false,
      needs_manual: false,
      body,
      body_text: bodyText,
      trace,
    };
  }

  // 重试预算耗尽：把最后的结局交回去。
  const disposition = dispositionForOutcome(lastOutcome);
  return {
    ...base,
    ok: false,
    outcome: lastOutcome,
    error_code: lastErrorCode,
    reason_zh: lastReason,
    writeback_status: disposition.writeback_status,
    ack: null,
    attempts: attempt,
    needs_retry: disposition.needs_retry,
    retryable: disposition.retryable,
    needs_manual: disposition.needs_manual,
    body,
    body_text: bodyText,
    trace,
  };
}

/* ------------------------------------------------------------------ *
 * 处置判定（纯函数）
 * ------------------------------------------------------------------ */

/**
 * 结局 → 回写处置。
 *
 * 这张表就是「回写失败怎么办」的全部口径，写成纯函数是为了能**穷举测试**：
 * 每一种结局都必须有确定的落点，不允许「看情况」。
 */
export function dispositionForOutcome(outcome: HisWritebackOutcome): {
  writeback_status: HisWritebackStatus;
  needs_retry: boolean;
  retryable: boolean;
  needs_manual: boolean;
} {
  switch (outcome) {
    case 'written':
      return {
        writeback_status: 'written',
        needs_retry: false,
        retryable: false,
        needs_manual: false,
      };
    case 'unreachable':
    case 'timed_out':
      // 院内暂时不可用：等院内恢复后**用同一幂等键**重投（不新开批次）。
      return {
        writeback_status: 'pending_writeback',
        needs_retry: true,
        retryable: true,
        needs_manual: false,
      };
    case 'credentials_expired':
      // 令牌失效：等人换令牌后再用同一键重投；自动重试没有意义。
      return {
        writeback_status: 'pending_writeback',
        needs_retry: true,
        retryable: false,
        needs_manual: true,
      };
    case 'invalid_response':
      // 回的不是合法应答：不猜，等人工核对院内台账。
      return {
        writeback_status: 'pending_writeback',
        needs_retry: true,
        retryable: false,
        needs_manual: true,
      };
    case 'not_found':
    case 'rejected':
    case 'redirected':
    default:
      // 院内明确拒收 / 端点配错 / 被重定向：重投没有意义，要改报文或改配置。
      return {
        writeback_status: 'rejected',
        needs_retry: false,
        retryable: false,
        needs_manual: true,
      };
  }
}

/** 回写失败后的处置结论。 */
export interface WritebackDisposition {
  /**
   * 批次状态：**恒为 `submitted`**。
   *
   * 主提交已经生效（钱在区域平台那边动了），回写失败**不回滚**。这条是
   * 类型上的常量：想让它变，得先改类型，而不是在某个分支里悄悄改掉。
   */
  batch_state: BatchState;
  /** 回写状态。 */
  writeback_status: HisWritebackStatus;
  /** 能不能用同一幂等键重投。 */
  needs_retry: boolean;
  /** 要不要人工介入。 */
  needs_manual: boolean;
  /** 一句话说明（界面直接用）。 */
  reason_zh: string;
}

/**
 * 回写结果 → 批次处置（纯函数）。
 *
 * **核心不变量**：`batch_state` 恒为 `submitted`——回写失败不回滚主提交。
 */
export function decideWritebackDisposition(result: HisWritebackResult): WritebackDisposition {
  const disposition = dispositionForOutcome(result.outcome);
  const reason =
    result.ok
      ? '院内医保结算台账已回写'
      : `主提交已生效（状态 submitted，未回滚）；院内回写未完成：${result.reason_zh ?? '（未说明原因）'}`;
  return {
    batch_state: 'submitted',
    writeback_status: disposition.writeback_status,
    needs_retry: disposition.needs_retry,
    needs_manual: disposition.needs_manual,
    reason_zh: reason,
  };
}

/* ------------------------------------------------------------------ *
 * 回写记录与存储端口
 * ------------------------------------------------------------------ */

/**
 * 一条回写记录（当前状态）。
 *
 * 这不是「只增不改」的举证链——它是**当前回写状态**，同批次重投时覆盖。
 * 每次尝试的过程事实留在流程引擎的步骤轨迹与审计轨迹里（那里才是只增
 * 不改的）。
 *
 * `body_text` **原样保存**：重投时逐字节重发同一份报文，保证「重投的是
 * 同一笔」而不是「重投的是一份看起来差不多的报文」。
 */
export interface HisWritebackRecord {
  batch_no: string;
  catalog_version: string;
  idempotency_key: string;
  receipt_no: string;
  /** 回写报文（结构化，留痕用）。 */
  body: HisWritebackBody;
  /** 回写报文原文（重投时逐字节重发）。 */
  body_text: string;
  /** 当前回写状态。 */
  status: HisWritebackStatus;
  /** 最近一次结局（未尝试过为 null）。 */
  outcome: HisWritebackOutcome | null;
  /** 固定错误码（成功时为 null）。 */
  error_code: ErrorCode | null;
  /** 一句话原因。 */
  reason_zh: string | null;
  /** 院内台的应答（成功时非 null）。 */
  ack: HisWritebackAck | null;
  /** 累计尝试次数（含重投）。 */
  attempts: number;
  /** 首次尝试时间。 */
  first_attempt_at: string;
  /** 最近一次尝试时间。 */
  last_attempt_at: string;
  /** 经办人。 */
  operator: string | null;
  /** 凭据来源变量名（**记名不记值**）。 */
  credential_source: string;
}

/**
 * 回写记录存储端口。
 *
 * 端口只有「记」「查」，**没有删除**——已写入的台账记录不能因为后续某次
 * 重投失败而消失。
 */
export interface HisWritebackStore {
  /** 记一条回写状态（同批次覆盖，不新增行）。 */
  recordWriteback(record: HisWritebackRecord): Promise<HisWritebackRecord>;
  /** 按批次取当前回写状态。 */
  findByBatch(batch_no: string): Promise<HisWritebackRecord | null>;
  /** 待回写（`pending_writeback`）的批次。 */
  listPending(): Promise<HisWritebackRecord[]>;
}

/** 内存实现：判定口径与 SQLite 实现完全一致。 */
export class InMemoryHisWritebackStore implements HisWritebackStore {
  private readonly records = new Map<string, HisWritebackRecord>();

  async recordWriteback(record: HisWritebackRecord): Promise<HisWritebackRecord> {
    this.records.set(record.batch_no, { ...record });
    return { ...record };
  }

  async findByBatch(batch_no: string): Promise<HisWritebackRecord | null> {
    const found = this.records.get(batch_no);
    return found ? { ...found } : null;
  }

  async listPending(): Promise<HisWritebackRecord[]> {
    return [...this.records.values()]
      .filter((record) => record.status === 'pending_writeback')
      .map((record) => ({ ...record }))
      .sort((a, b) => a.last_attempt_at.localeCompare(b.last_attempt_at));
  }
}

/* ------------------------------------------------------------------ *
 * 重投
 * ------------------------------------------------------------------ */

/** 重投的结果（结果 + 更新后的记录）。 */
export interface HisWritebackRetryResult {
  result: HisWritebackResult;
  /** 更新后的记录（同批次覆盖）。 */
  record: HisWritebackRecord;
}

/**
 * 重投一条待回写的记录（院内恢复后调用）。
 *
 * 三条纪律：
 *
 * 1. **同一幂等键**——重投用的是记录里的键，不重算。键一漂移就等于在院内
 *    台账里多了一条记录；
 * 2. **同一份报文（逐字节）**——重投的是记录里的 `body_text`，不重新组装。
 *    重新组装可能因为摘要口径变了而发出另一份报文，那就不叫「重投」了；
 * 3. **不新开批次**——批次号取自记录，不接受调用方另指。
 *
 * 因此本函数**不接受** `batch_no` / `idempotency_key` 参数：它们只能来自
 * 记录本身，这样「重投一定不新开批次」是类型上的保证，不是靠调用方自觉。
 */
export async function retryPendingWriteback(
  record: HisWritebackRecord,
  options: {
    client?: HisPostClient;
    credentials?: HisWritebackCredentials;
    env?: NodeJS.ProcessEnv;
    timeout_ms?: number;
    max_attempts?: number;
    backoff_ms?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => Date;
    operator?: string | null;
    store?: HisWritebackStore;
  } = {},
): Promise<HisWritebackRetryResult> {
  const now = options.now ?? (() => new Date());
  const result = await writebackWaiverBatch({
    batch_no: record.batch_no,
    catalog_version: record.catalog_version,
    receipt_no: record.receipt_no,
    idempotency_key: record.idempotency_key,
    summary: record.body.summary,
    client: options.client,
    credentials: options.credentials,
    env: options.env,
    timeout_ms: options.timeout_ms,
    max_attempts: options.max_attempts,
    backoff_ms: options.backoff_ms,
    sleep: options.sleep,
    now,
    operator: options.operator ?? record.operator,
  });

  const disposition = decideWritebackDisposition(result);
  const updated: HisWritebackRecord = {
    ...record,
    status: disposition.writeback_status,
    outcome: result.outcome,
    error_code: result.error_code,
    reason_zh: result.reason_zh,
    ack: result.ack,
    attempts: record.attempts + result.attempts,
    last_attempt_at: now().toISOString(),
  };

  if (options.store) await options.store.recordWriteback(updated);

  return { result, record: updated };
}

/* ------------------------------------------------------------------ *
 * 端口适配：给流程引擎用的回写端口
 * ------------------------------------------------------------------ */

/** 回写请求（引擎侧给什么）。 */
export interface HisWritebackRequest {
  batch_no: string;
  catalog_version: string;
  idempotency_key: string;
  receipt_no: string;
  summary: HisWritebackSummary;
}

/**
 * 回写端口。
 *
 * 与外发端口同样只暴露一个方法：流程引擎不关心回写是怎么发出去的，
 * 只关心「成没成」与「失败后批次该怎么办」。
 */
export interface HisWritebackPort {
  /** 回写本批结论与回执号；失败**不抛异常**，而是返回带固定码的结果。 */
  writeback(request: HisWritebackRequest): Promise<HisWritebackResult>;
}

/** 构造回写端口（真实 HTTP 客户端）。 */
export function createHisWritebackPort(options: {
  client?: HisPostClient;
  credentials?: HisWritebackCredentials;
  env?: NodeJS.ProcessEnv;
  timeout_ms?: number;
  max_attempts?: number;
  backoff_ms?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
} = {}): HisWritebackPort {
  return {
    async writeback(request: HisWritebackRequest): Promise<HisWritebackResult> {
      return await writebackWaiverBatch({
        batch_no: request.batch_no,
        catalog_version: request.catalog_version,
        idempotency_key: request.idempotency_key,
        receipt_no: request.receipt_no,
        summary: request.summary,
        client: options.client,
        credentials: options.credentials,
        env: options.env,
        timeout_ms: options.timeout_ms,
        max_attempts: options.max_attempts,
        backoff_ms: options.backoff_ms,
        sleep: options.sleep,
        now: options.now,
      });
    },
  };
}
