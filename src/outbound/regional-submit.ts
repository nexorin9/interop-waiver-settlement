/**
 * 出站写①：区域平台互认减免结算提交（真实协议 + 幂等键 + 回执解析）。
 *
 * 这是本产品**第一条真正把数据送出院的写**。在它落地之前，整个系统只
 * 「读进来算一遍再导出一张表」，钱的事一件没落地；它落地之后，互认减免
 * 才会真的减到居民头上。因此这一层的纪律比别的层都硬：
 *
 * 1. **一次提交只对应一笔结算。** 幂等键 `<批次号>-<互认目录版本>` 写进
 *    `Idempotency-Key` 请求头，平台侧按键去重。结算日重投一次 xlsx 是
 *    家常便饭（医保办以为没投上又投一次、平台超时了再投一次），没有幂等，
 *    每一次重投都是一次真金白银的二次结算，事后冲不回来——本轮不提供冲正。
 * 2. **重试不换键。** 同一批次内的每一次重试，幂等键与报文逐字节相同。
 *    换键 = 新开一笔结算；换批次号 = 本院台账主键漂移。这两条都不许。
 * 3. **报文按结算清单口径。** 字段集锚定
 *    `domain/dictionaries/医保结算清单字段规范.md` §1（分区结构）与 §3
 *    （填报硬规则），**不自造字段**：清单是医保结算的唯一依据，报文口径
 *    与它对不上，平台侧就会按另一套口径算，结论看着对、账其实是错的。
 * 4. **解析失败不静默改数。** 平台回的不是合法回执（回执号缺失、受理条数
 *    不是整数、驳回明细结构不对）→ 报固定错误码、整批挂起等人工核对。
 *    宁可停在挂起，也不能把「解析不出来」猜成「受理了 0 条」。
 *
 * 源产品对应实现与改写：`github_ref/buzz/crates/buzz-workflow/src/schema.rs`
 * 的 `ActionDef::CallWebhook { url, method, headers, body }` 是上游工作流引擎
 * 唯一能把数据送出站的步骤；同文件 `WorkflowDef::requires_elevated_authority()`
 * 规定「含 `call_webhook` 的定义必须持高级权限才能保存与运行」。本产品把
 * 「频道内容外发」换成「结算批次外发」，并把高级权限闸门换成**运行前
 * fail-closed 授权闸门**（`src/workflow/authority.ts`）——语义保留：外发
 * 之前必须先有人被授权。
 *
 * HTTP 客户端的三条纪律沿用取数适配层③（区域平台目录 GET）的同一套：
 * 不跟随重定向（`redirect: 'manual'`——把「未登录」重定向到登录页会把
 * 令牌带到另一个源）、显式超时（不设超时的调用在结算日表现为「服务卡住」）、
 * 错误文本里不留令牌与请求头（`src/adapters/regional-http.ts` 的注释）。
 */

/* ------------------------------------------------------------------ *
 * 依赖
 * ------------------------------------------------------------------ */

import {
  resolveRegionalCredentials,
  type RegionalCredentials,
} from '../adapters/regional-catalog.ts';
import { WorkflowError, type ErrorCode } from '../workflow/errors.ts';
import type {
  IdempotencyClaim,
  OutboundSettlementReceipt,
  OutboundSettlementRequest,
  SettlementOutbound,
} from '../workflow/handlers.ts';
import { outboundTimeout, type PlatformRejectedItem, type SettlementReceiptEnvelope } from '../workflow/receipt.ts';
import { checkHeaderSafeIdempotencyKey } from '../workflow/idempotency.ts';

/* ------------------------------------------------------------------ *
 * 端点与固定词表
 * ------------------------------------------------------------------ */

/** 区域平台减免结算提交端点。 */
export const REGIONAL_SETTLEMENT_PATH = '/api/v1/interop/waiver-settlements';

/** 请求超时默认 10 秒（提交比取目录慢：平台要写结算流水）。 */
export const DEFAULT_SUBMIT_TIMEOUT_MS = 10000;

/** 可重试失败（连接失败 / 5xx / 超时）的最大尝试次数。 */
export const DEFAULT_SUBMIT_MAX_ATTEMPTS = 3;

/** 退避基数（毫秒）；第 n 次失败后等 `backoff_ms × 2^(n-1)`。 */
export const DEFAULT_SUBMIT_BACKOFF_MS = 500;

/**
 * 本模块的结局词表（固定词表，不与其它失败混在一起）。
 *
 * `timed_out` 单独成一类：超时与「平台报错」在结算日的处置完全不同——
 * 超时先查回执再决定重不重投，报错要人去查配置。
 */
export const REGIONAL_SUBMIT_OUTCOMES = [
  'submitted',
  'credentials_expired',
  'not_found',
  'rejected',
  'redirected',
  'unreachable',
  'timed_out',
  'invalid_receipt',
] as const;

export type RegionalSubmitOutcome = (typeof REGIONAL_SUBMIT_OUTCOMES)[number];

/** 结局 → 流程引擎错误码（null = 成功）。 */
export const REGIONAL_SUBMIT_TO_WORKFLOW_ERROR_CODE: Record<
  RegionalSubmitOutcome,
  ErrorCode | null
> = {
  submitted: null,
  credentials_expired: 'platform_credentials_expired',
  not_found: 'integration_config_invalid',
  rejected: 'settlement_rejected',
  redirected: 'integration_config_invalid',
  unreachable: 'webhook_failed',
  timed_out: 'webhook_failed',
  invalid_receipt: 'regional_receipt_invalid',
};

/** 结局 → 院内说法（医保办直接看这句，不用去翻日志）。 */
export const REGIONAL_SUBMIT_OUTCOME_LABELS_ZH: Record<RegionalSubmitOutcome, string> = {
  submitted: '区域平台已受理本次结算提交',
  credentials_expired: '区域平台拒收：令牌失效或无权限（401）',
  not_found: '区域平台上没有这个结算提交端点（404），多半是基址或路径配错了',
  rejected: '区域平台拒收了本次结算提交',
  redirected: '区域平台把结算提交重定向到别处（3xx），不跟随，令牌不外带',
  unreachable: '区域平台结算提交服务不可达（5xx 或网络不可达）',
  timed_out: '区域平台结算提交请求超时',
  invalid_receipt: '区域平台回的不是合法结算回执',
};

/* ------------------------------------------------------------------ *
 * 报文口径（结算清单口径）
 * ------------------------------------------------------------------ */

/**
 * 报文顶层字段。
 *
 * 锚定 `domain/dictionaries/医保结算清单字段规范.md` §1：清单分「基本信息 /
 * 门诊慢特病诊疗信息 / 住院诊疗信息 / 医疗收费信息」四个区。互认减免结算
 * 只报与本业务相关的那些字段，因此顶层保留 `batch_no`（清单流水号口径）、
 * `catalog_version`（本轮新增：冻结本批所依据的互认目录版本）、`items`
 * （逐条明细）与 `totals`（金额合计口径的汇总）。
 */
export const SETTLEMENT_BODY_FIELDS = {
  top: ['batch_no', 'catalog_version', 'items', 'totals'],
  item: [
    'case_id',
    'institution_code',
    'project_code',
    'patient_ref',
    'original_amount',
    'waiver_amount',
    'payable_amount',
    'basis_clause',
  ],
  totals: ['total_amount', 'waiver_amount_total', 'payable_amount_total', 'item_count'],
} as const;

/**
 * 逐字段的依据（文件 + 文号 + 条款）。
 *
 * **不自造字段**是这一层的第一纪律：字段名一旦与结算清单口径对不上，
 * 平台侧就会按另一套口径解析，结论看着对、账其实是错的。所以每一个报文字段
 * 都要能指回一条依据——这张表就是指回用的。
 */
export interface SettlementFieldBasis {
  /** 报文字段名。 */
  field: string;
  /** 结算清单口径的分区与字段名。 */
  clause_zh: string;
  /** 依据（文件 + 文号 + 条款）。 */
  source: string;
}

export const SETTLEMENT_FIELD_BASIS: readonly SettlementFieldBasis[] = [
  {
    field: 'items',
    clause_zh: '§1 医疗收费信息 · 逐条明细（本次报送的互认减免条目）',
    source: 'domain/dictionaries/医保结算清单字段规范.md §1',
  },
  {
    field: 'totals',
    clause_zh: '§1 医疗收费信息 · 汇总（金额合计口径）',
    source: 'domain/dictionaries/医保结算清单字段规范.md §1 + 医保办发〔2021〕34号',
  },
  {
    field: 'batch_no',
    clause_zh: '§1 基本信息 · 清单流水号（批次口径）',
    source: 'domain/dictionaries/医保结算清单字段规范.md §1',
  },
  {
    field: 'catalog_version',
    clause_zh: '§1 基本信息 · 本批所依据的互认目录版本（冻结依据版本）',
    source: '国卫医发〔2022〕6号 第十五条',
  },
  {
    field: 'case_id',
    clause_zh: '§1 基本信息 · 明细流水号（逐条回指到来源文件行号）',
    source: 'domain/dictionaries/医保结算清单字段规范.md §1',
  },
  {
    field: 'institution_code',
    clause_zh: '§1 基本信息 · 医疗机构代码（H 码）',
    source: 'domain/dictionaries/医保结算清单字段规范.md §1 + 医保发〔2019〕55号 机构与人员编码',
  },
  {
    field: 'project_code',
    clause_zh: '§1 基本信息 · 互认项目编码（互认目录码）',
    source: '国卫医发〔2022〕6号 第十三条',
  },
  {
    field: 'patient_ref',
    clause_zh: '§1 基本信息 · 患者身份识别（脱敏占位，不含患者明细）',
    source: 'domain/dictionaries/医保结算清单字段规范.md §1',
  },
  {
    field: 'original_amount',
    clause_zh: '§1 医疗收费信息 · 目录原价',
    source: 'domain/dictionaries/医保结算清单字段规范.md §1',
  },
  {
    field: 'waiver_amount',
    clause_zh: '§1 医疗收费信息 · 互认减免金额',
    source: '国卫医发〔2022〕6号 第二十八条',
  },
  {
    field: 'payable_amount',
    clause_zh: '§1 医疗收费信息 · 个人负担',
    source: 'domain/dictionaries/医保结算清单字段规范.md §1',
  },
  {
    field: 'basis_clause',
    clause_zh: '§1 医疗收费信息 · 减免依据条款号（逐条回指）',
    source: '国卫医发〔2022〕6号 第十八条、第二十八条',
  },
  {
    field: 'total_amount',
    clause_zh: '§1 医疗收费信息 · 金额合计',
    source: '医保办发〔2021〕34号（勾稽关系）',
  },
  {
    field: 'waiver_amount_total',
    clause_zh: '§1 医疗收费信息 · 减免金额合计',
    source: '国卫医发〔2022〕6号 第二十八条',
  },
  {
    field: 'payable_amount_total',
    clause_zh: '§1 医疗收费信息 · 个人负担合计',
    source: 'domain/dictionaries/医保结算清单字段规范.md §1',
  },
  {
    field: 'item_count',
    clause_zh: '§1 医疗收费信息 · 本次报送明细条数',
    source: 'domain/dictionaries/医保结算清单字段规范.md §1',
  },
];

/** 报文明细的一条。 */
export interface SettlementBodyItem {
  case_id: string;
  /** 医疗机构代码；取不到时为 null（§3：键在、值为空项）。 */
  institution_code: string | null;
  project_code: string | null;
  patient_ref: string | null;
  /** 金额单位：元（两位小数字符串）；取不到时为 null。 */
  original_amount: string | null;
  waiver_amount: string | null;
  payable_amount: string | null;
  /** 依据条款号（逐条写出，逗号分隔）。 */
  basis_clause: string;
}

/** 报文汇总。 */
export interface SettlementBodyTotals {
  /** 金额合计。 */
  total_amount: string | null;
  /** 减免金额合计。 */
  waiver_amount_total: string | null;
  /** 个人负担合计。 */
  payable_amount_total: string | null;
  /** 明细条数。 */
  item_count: number;
}

/** 结算提交报文。 */
export interface SettlementBody {
  batch_no: string;
  catalog_version: string;
  items: SettlementBodyItem[];
  totals: SettlementBodyTotals;
}

/* ------------------------------------------------------------------ *
 * 金额：字符串求和
 * ------------------------------------------------------------------ */

/**
 * 金额字符串 → 「分」的整数。
 *
 * 与判定内核用的是同一套口径（`src/rules/money.ts`）：一律按分算，不碰
 * 浮点。返回值 null 表示「这一项没报」——**与 0 严格分开**。
 *
 * **超过两位小数的金额一律判为不可用**（返回 null），不截断：把 `0.005`
 * 悄悄截成 `0.00` 就是**静默改数**——结算报���里的每个分都要对得上，
 * 差半分也是差钱。宁可让这一项取不到、合计为空，也不能报一个凑出来的数。
 */
export function yuanToCents(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const cleaned = value.replace(/[,，\s　]/g, '').replace(/^[¥￥]/, '').trim();
  if (cleaned === '') return null;
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  const negative = cleaned.startsWith('-');
  const abs = negative ? cleaned.slice(1) : cleaned;
  const [yuan, fraction = ''] = abs.split('.');
  if (fraction.length > 2) return null;
  const padded = (fraction + '00').slice(0, 2);
  const cents = Number.parseInt(yuan, 10) * 100 + Number.parseInt(padded, 10);
  if (!Number.isFinite(cents)) return null;
  return negative ? -cents : cents;
}

/** 「分」→ 两位小数的元。 */
export function centsToYuanString(cents: number): string {
  const negative = cents < 0;
  const abs = Math.abs(cents);
  const yuan = Math.floor(abs / 100);
  const rest = String(abs % 100).padStart(2, '0');
  return `${negative ? '-' : ''}${yuan}.${rest}`;
}

/**
 * 求和；**任一项缺失则整体为 null**。
 *
 * 「缺失 ≠ 零」：把没报出来的分项按 0 凑，合计看着是平的，实际是把报缺
 * 当成了合规。因此合计宁可为 null（不可用），也不给一个凑出来的数。
 */
export function sumYuanStrings(values: readonly (string | null)[]): string | null {
  let total = 0;
  for (const value of values) {
    const cents = yuanToCents(value);
    if (cents === null) return null;
    total += cents;
  }
  return centsToYuanString(total);
}

/* ------------------------------------------------------------------ *
 * 报文组装
 * ------------------------------------------------------------------ */

/**
 * 组装结算提交报文。
 *
 * §3 填报硬规则第 3 条：「有则必填，无则空项；所有项目均为必填数据指标」。
 * 本层的落法是：**键一律齐备，取不到的值一律 null**——键在、值为空，
 * 就是清单说的「空项」；键缺失才是「漏填」。平台侧按「空项」处理，
 * 按「漏填」处理是两回事（前者能算，后者要退单）。
 */
export function buildSettlementBody(request: {
  batch_no: string;
  catalog_version: string;
  items: readonly {
    case_id: string;
    institution_code: string | null;
    project_code: string | null;
    patient_ref: string | null;
    original_amount: string;
    waiver_amount: string;
    payable_amount: string;
    basis_clause: string;
  }[];
}): SettlementBody {
  const items: SettlementBodyItem[] = request.items.map((item) => ({
    case_id: item.case_id,
    institution_code: emptyToNull(item.institution_code),
    project_code: emptyToNull(item.project_code),
    patient_ref: emptyToNull(item.patient_ref),
    original_amount: emptyToNull(item.original_amount),
    waiver_amount: emptyToNull(item.waiver_amount),
    payable_amount: emptyToNull(item.payable_amount),
    basis_clause: item.basis_clause ?? '',
  }));

  return {
    batch_no: request.batch_no,
    catalog_version: request.catalog_version,
    items,
    totals: {
      total_amount: sumYuanStrings(items.map((item) => item.original_amount)),
      waiver_amount_total: sumYuanStrings(items.map((item) => item.waiver_amount)),
      payable_amount_total: sumYuanStrings(items.map((item) => item.payable_amount)),
      item_count: items.length,
    },
  };
}

/** 空字符串归一成 null（空项）。 */
function emptyToNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/* ------------------------------------------------------------------ *
 * HTTP 端口（真实实现 + 测试替身分离）
 * ------------------------------------------------------------------ */

/** 一次 POST 请求（URL、请求头、报文体都由调用方显式给出）。 */
export interface RegionalPostRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  /** 报文原文（已 JSON 序列化）。 */
  body: string;
  /** 超时上限（毫秒）。 */
  timeout_ms: number;
}

/** 一次 POST 响应。 */
export interface RegionalPostResponse {
  status: number;
  body: string;
  headers?: Record<string, string>;
}

/**
 * POST 客户端端口。
 *
 * 端口而不是具体实现，是为了让「提交纪律」（幂等键、哪些状态可重试、响应
 * 怎么解析）与「怎么把请求发出去」分开：**真实实现**在本文件，
 * **测试替身**只在 `tests/` 里。产品代码不认测试替身。
 */
export interface RegionalPostClient {
  post(request: RegionalPostRequest): Promise<RegionalPostResponse>;
}

/** 网络层失败的两种类别（超时**单独成一类**）。 */
export type RegionalPostFailureKind = 'timeout' | 'network';

/** 网络层失败：请求根本没拿到响应。 */
export class RegionalPostError extends Error {
  readonly kind: RegionalPostFailureKind;

  constructor(kind: RegionalPostFailureKind, message: string) {
    super(message);
    this.name = 'RegionalPostError';
    this.kind = kind;
  }
}

/**
 * 真实 POST 客户端（Node 24 内置 `fetch`）。
 *
 * 三条硬纪律（与取数适配层③ 同一套）：
 *
 * - `redirect: 'manual'` —— **不跟随重定向**，令牌不外带；
 * - `AbortController` 显式超时 —— 超时是**独立结局**；
 * - 错误文本里**只有错误类别**，没有令牌、没有请求头、没有报文原文。
 */
export function createFetchPostClient(): RegionalPostClient {
  return {
    async post(request: RegionalPostRequest): Promise<RegionalPostResponse> {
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
          throw new RegionalPostError('timeout', `结算提交超时（上限 ${request.timeout_ms} 毫秒）`);
        }
        const name = err instanceof Error ? err.name : 'Error';
        throw new RegionalPostError('network', `结算提交网络失败（${name}）`);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/* ------------------------------------------------------------------ *
 * 响应解析
 * ------------------------------------------------------------------ */

/** 解析失败的一条（固定错误码 + 中文原因 + 指名哪个字段不对）。 */
export interface ReceiptParseFailure {
  error_code: ErrorCode;
  reason_zh: string;
  /** 指名的字段（如 `receipt_no` / `rejected[2].case_id`）。 */
  field: string | null;
}

/** 解析结果。 */
export type ReceiptParseResult =
  | { ok: true; receipt: SettlementReceiptEnvelope; failure: null }
  | { ok: false; receipt: null; failure: ReceiptParseFailure };

/**
 * 解析区域平台的结算回执。
 *
 * 回执是**唯一**的「平台到底收没收、收了多少」的权威答案，因此解析从严：
 *
 * - `receipt_no` 必须是非空字符串（缺了就没有回执号，核对与归档都无从谈起）；
 * - `accepted_count` 必须是非负整数（`"3"` 这种字符串也算不合规——平台口径
 *   不统一时宁可挂起，也不能猜）；
 * - `rejected[]` 必须是数组，每条必须有 `case_id` 与 `reason_code`；
 * - `batch_no` / `idempotency_key` 若回带，必须是字符串。
 *
 * **解析失败不静默改数**：不猜、不补零、不把「解析不出来」当成「受理 0 条」。
 * 直接给固定错误码 `regional_receipt_invalid` 并指名是哪个字段不对。
 */
export function parseSettlementReceipt(bodyText: string): ReceiptParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return {
      ok: false,
      receipt: null,
      failure: {
        error_code: 'regional_receipt_invalid',
        reason_zh: '区域平台回执不是合法 JSON：无法解析响应体',
        field: null,
      },
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      receipt: null,
      failure: {
        error_code: 'regional_receipt_invalid',
        reason_zh: '区域平台回执不是 JSON 对象：无法解析响应体',
        field: null,
      },
    };
  }

  const raw = parsed as Record<string, unknown>;

  const receiptNo = raw['receipt_no'];
  if (typeof receiptNo !== 'string' || receiptNo.trim() === '') {
    return {
      ok: false,
      receipt: null,
      failure: {
        error_code: 'regional_receipt_invalid',
        reason_zh: '区域平台回执缺回执号（receipt_no 缺失或不是非空字符串）',
        field: 'receipt_no',
      },
    };
  }

  const acceptedCount = raw['accepted_count'];
  if (
    typeof acceptedCount !== 'number' ||
    !Number.isInteger(acceptedCount) ||
    acceptedCount < 0
  ) {
    return {
      ok: false,
      receipt: null,
      failure: {
        error_code: 'regional_receipt_invalid',
        reason_zh: '区域平台回执的受理条数不是非负整数（accepted_count 缺失或类型不对）',
        field: 'accepted_count',
      },
    };
  }

  const rawRejected = raw['rejected'];
  if (rawRejected !== undefined && !Array.isArray(rawRejected)) {
    return {
      ok: false,
      receipt: null,
      failure: {
        error_code: 'regional_receipt_invalid',
        reason_zh: '区域平台回执的驳回明细不是数组（rejected 类型不对）',
        field: 'rejected',
      },
    };
  }

  const rejected: PlatformRejectedItem[] = [];
  const rejectedList = (rawRejected ?? []) as unknown[];
  for (let index = 0; index < rejectedList.length; index += 1) {
    const entry = rejectedList[index];
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return {
        ok: false,
        receipt: null,
        failure: {
          error_code: 'regional_receipt_invalid',
          reason_zh: `区域平台回执的第 ${index + 1} 条驳回明细不是对象`,
          field: `rejected[${index}]`,
        },
      };
    }
    const item = entry as Record<string, unknown>;
    const caseId = item['case_id'];
    const reasonCode = item['reason_code'];
    if (typeof caseId !== 'string' || caseId.trim() === '') {
      return {
        ok: false,
        receipt: null,
        failure: {
          error_code: 'regional_receipt_invalid',
          reason_zh: `区域平台回执的第 ${index + 1} 条驳回明细缺 case_id`,
          field: `rejected[${index}].case_id`,
        },
      };
    }
    if (typeof reasonCode !== 'string' || reasonCode.trim() === '') {
      return {
        ok: false,
        receipt: null,
        failure: {
          error_code: 'regional_receipt_invalid',
          reason_zh: `区域平台回执的第 ${index + 1} 条驳回明细缺 reason_code`,
          field: `rejected[${index}].reason_code`,
        },
      };
    }
    const reasonZh = item['reason_zh'];
    rejected.push({
      case_id: caseId,
      reason_code: reasonCode,
      reason_zh: typeof reasonZh === 'string' ? reasonZh : null,
    });
  }

  const batchNo = raw['batch_no'];
  if (batchNo !== undefined && batchNo !== null && typeof batchNo !== 'string') {
    return {
      ok: false,
      receipt: null,
      failure: {
        error_code: 'regional_receipt_invalid',
        reason_zh: '区域平台回执带回了 batch_no 但类型不是字符串',
        field: 'batch_no',
      },
    };
  }
  const idempotencyKey = raw['idempotency_key'];
  if (
    idempotencyKey !== undefined &&
    idempotencyKey !== null &&
    typeof idempotencyKey !== 'string'
  ) {
    return {
      ok: false,
      receipt: null,
      failure: {
        error_code: 'regional_receipt_invalid',
        reason_zh: '区域平台回执带回了 idempotency_key 但类型不是字符串',
        field: 'idempotency_key',
      },
    };
  }

  return {
    ok: true,
    failure: null,
    receipt: {
      receipt_no: receiptNo.trim(),
      batch_no: typeof batchNo === 'string' ? batchNo : null,
      idempotency_key: typeof idempotencyKey === 'string' ? idempotencyKey : null,
      accepted_count: acceptedCount,
      rejected,
    },
  };
}

/* ------------------------------------------------------------------ *
 * 状态码分类
 * ------------------------------------------------------------------ */

/**
 * HTTP 状态码 → 结局 + 错误码 + 能不能重试。
 *
 * 只有 **5xx、连接失败与超时**才重试：401 是令牌问题、404 是端点配错、
 * 其它 4xx 是报文或批次被拒——重试一百次也是错的，重试只是把结算日拖长。
 */
export function classifySubmitStatus(status: number): {
  outcome: RegionalSubmitOutcome;
  error_code: ErrorCode | null;
  retryable: boolean;
  reason_zh: string;
} {
  if (status === 401 || status === 403) {
    return {
      outcome: 'credentials_expired',
      error_code: 'platform_credentials_expired',
      retryable: false,
      reason_zh: `区域平台拒收本次结算提交：令牌失效或无权限（HTTP ${status}）——请信息科核对 REGIONAL_PLATFORM_TOKEN`,
    };
  }
  if (status === 404) {
    return {
      outcome: 'not_found',
      error_code: 'integration_config_invalid',
      retryable: false,
      reason_zh:
        '区域平台上没有这个结算提交端点（HTTP 404）：多半是 REGIONAL_PLATFORM_BASE_URL 或端点路径配错了',
    };
  }
  if (status >= 300 && status < 400) {
    return {
      outcome: 'redirected',
      error_code: 'integration_config_invalid',
      retryable: false,
      reason_zh: `区域平台把结算提交重定向到别处（HTTP ${status}）：不跟随，令牌不外带`,
    };
  }
  if (status >= 500) {
    return {
      outcome: 'unreachable',
      error_code: 'webhook_failed',
      retryable: true,
      reason_zh: `区域平台结算提交服务异常（HTTP ${status}）：退避后重试，用同一幂等键`,
    };
  }
  if (status >= 400) {
    return {
      outcome: 'rejected',
      error_code: 'settlement_rejected',
      retryable: false,
      reason_zh: `区域平台拒收了本次结算提交（HTTP ${status}）：报文或批次被平台拒绝，不重试`,
    };
  }
  return {
    outcome: 'submitted',
    error_code: null,
    retryable: false,
    reason_zh: '',
  };
}

/* ------------------------------------------------------------------ *
 * 提交
 * ------------------------------------------------------------------ */

/** 一次尝试的轨迹条目。 */
export interface RegionalSubmitTraceEntry {
  /** 第几次尝试（1 起始）。 */
  attempt: number;
  /** 这次尝试的结局。 */
  outcome: RegionalSubmitOutcome;
  /** HTTP 状态码（没拿到响应时为 null）。 */
  status: number | null;
  /** 固定错误码（成功时为 null）。 */
  error_code: ErrorCode | null;
  /** 这一次的说明。 */
  reason_zh: string;
  /** 本次用的幂等键（每次尝试都一样——重试不换键）。 */
  idempotency_key: string;
}

/** 提交结果。 */
export interface RegionalSubmitResult {
  /** 是否提交成功（拿到合法回执）。 */
  ok: boolean;
  /** 结局词表。 */
  outcome: RegionalSubmitOutcome;
  /** 固定错误码（成功时为 null）。 */
  error_code: ErrorCode | null;
  /** 一句话原因（给经办人看）。 */
  reason_zh: string | null;
  /** 解析出来的回执信封（成功时非 null）。 */
  receipt: SettlementReceiptEnvelope | null;
  /** 本次共产生了几次外发调用（含重试）。 */
  attempts: number;
  /** 本次用的幂等键。 */
  idempotency_key: string;
  /** 是否要整批挂起（解析失败时必须挂起，不静默改数）。 */
  hold_batch: boolean;
  /** 挂起原因。 */
  hold_reason_zh: string | null;
  /** 实际发出去的报文（留痕用，便于事后核对发了什么）。 */
  body: SettlementBody | null;
  /** 逐次尝试的轨迹。 */
  trace: RegionalSubmitTraceEntry[];
}

export interface RegionalSubmitOptions {
  /** 批次号。 */
  batch_no: string;
  /** 互认目录版本（幂等键的另一半）。 */
  catalog_version: string;
  /** 幂等键；必须与批次号对得上。 */
  idempotency_key: string;
  /** 明细。 */
  items: readonly {
    case_id: string;
    institution_code: string | null;
    project_code: string | null;
    patient_ref: string | null;
    original_amount: string;
    waiver_amount: string;
    payable_amount: string;
    basis_clause: string;
  }[];
  /** POST 客户端；不给时用真实 `fetch` 客户端。 */
  client?: RegionalPostClient;
  /** 对接配置；不给时从环境变量解析（缺项 → 指名缺哪个变量）。 */
  credentials?: RegionalCredentials;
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
}

/** 默认退避等待。 */
function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 幂等键是否与批次号对得上。
 *
 * 键的口径是 `<批次号>-<互认目录版本>`（多版本时版本段用 `+` 连接）。
 * 本函数只检查**前缀**：批次号后面必须紧跟一个 `-`。这样既能挡住
 * 「键取自另一个批次」这种要命的情况，又不会在多目录版本批次上误报。
 */
export function idempotencyKeyMatchesBatch(idempotency_key: string, batch_no: string): boolean {
  const key = idempotency_key.trim();
  const batch = batch_no.trim();
  if (key === '' || batch === '') return false;
  return key.startsWith(`${batch}-`);
}

/**
 * 提交一批互认减免结算到区域平台（真实协议）。
 *
 * **预期内的失败一律不抛异常**，而是返回带固定错误码的结果——调用方要做
 * 的只是把它翻译成「整批挂起」，不是去 catch 一堆各不相同的异常。
 *
 * 重试规则：
 *
 * - **可重试**：5xx、连接失败、超时（同一幂等键、同一报文，逐字节相同）；
 * - **不可重试**：401/403（令牌）、404（端点）、其它 4xx（报文被拒）、
 *   3xx（不跟随）、回执解析失败（不静默改数）。
 *
 * 超时的处置分两层：**传输层**先用同一幂等键退避重试（重试是安全的，因为
 * 平台按键去重）；重试预算耗尽仍超时，则把「超时」这个信号交回引擎，由
 * 引擎按幂等键查回执再决定要不要重投（`src/workflow/handlers.ts` 的
 * `submitWithTimeoutRecovery`）。两层都用同一个键，因此最终只产生一笔结算。
 */
export async function submitWaiverSettlement(
  options: RegionalSubmitOptions,
): Promise<RegionalSubmitResult> {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeout_ms ?? DEFAULT_SUBMIT_TIMEOUT_MS;
  const maxAttempts = Math.max(1, options.max_attempts ?? DEFAULT_SUBMIT_MAX_ATTEMPTS);
  const backoffMs = options.backoff_ms ?? DEFAULT_SUBMIT_BACKOFF_MS;
  const sleep = options.sleep ?? defaultSleep;
  const client = options.client ?? createFetchPostClient();
  const trace: RegionalSubmitTraceEntry[] = [];

  const idempotencyKey = options.idempotency_key.trim();

  // 幂等键漂移 → 绝不外发。键一漂移就等于换了一笔结算。
  if (!idempotencyKeyMatchesBatch(idempotencyKey, options.batch_no)) {
    const reason = `幂等键「${idempotencyKey}」与批次号「${options.batch_no}」对不上：键漂移等于换了一笔结算，本次不外发`;
    trace.push({
      attempt: 0,
      outcome: 'rejected',
      status: null,
      error_code: 'idempotency_key_mismatch',
      reason_zh: reason,
      idempotency_key: idempotencyKey,
    });
    return {
      ok: false,
      outcome: 'rejected',
      error_code: 'idempotency_key_mismatch',
      reason_zh: reason,
      receipt: null,
      attempts: 0,
      idempotency_key: idempotencyKey,
      hold_batch: true,
      hold_reason_zh: reason,
      body: null,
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
      ok: false,
      outcome: 'rejected',
      error_code: 'integration_config_invalid',
      reason_zh: reason,
      receipt: null,
      attempts: 0,
      idempotency_key: idempotencyKey,
      hold_batch: true,
      hold_reason_zh: reason,
      body: null,
      trace,
    };
  }

  // 凭据不齐 → 指名缺哪个变量（缺凭据不是「用默认值接着跑」的场景）。
  let credentials: RegionalCredentials;
  try {
    credentials = options.credentials ?? resolveRegionalCredentials(env);
  } catch (err) {
    const reason = err instanceof Error ? err.message : '区域平台对接凭据不齐';
    trace.push({
      attempt: 0,
      outcome: 'rejected',
      status: null,
      error_code: 'integration_config_invalid',
      reason_zh: reason,
      idempotency_key: idempotencyKey,
    });
    return {
      ok: false,
      outcome: 'rejected',
      error_code: 'integration_config_invalid',
      reason_zh: reason,
      receipt: null,
      attempts: 0,
      idempotency_key: idempotencyKey,
      hold_batch: true,
      hold_reason_zh: reason,
      body: null,
      trace,
    };
  }

  const body = buildSettlementBody({
    batch_no: options.batch_no,
    catalog_version: options.catalog_version,
    items: options.items,
  });

  const url = `${credentials.endpoint.base_url}${REGIONAL_SETTLEMENT_PATH}`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    // 令牌只从环境变量读，值只出现在这一个请求头里，不进轨迹、不进日志。
    Authorization: `Bearer ${credentials.token}`,
    // 幂等键：平台据此去重，「同一批次重投只产生一笔结算」靠的就是它。
    'Idempotency-Key': idempotencyKey,
  };
  // 报文逐字节固定：重试时发的必须是同一份，不能因为重排对象键而变。
  const bodyText = JSON.stringify(body);

  let attempt = 0;
  let lastOutcome: RegionalSubmitOutcome = 'unreachable';
  let lastErrorCode: ErrorCode | null = 'webhook_failed';
  let lastReason = '区域平台结算提交未完成';

  while (attempt < maxAttempts) {
    attempt += 1;
    let response: RegionalPostResponse;
    try {
      response = await client.post({ url, method: 'POST', headers, body: bodyText, timeout_ms: timeoutMs });
    } catch (err) {
      const isTimeout = err instanceof RegionalPostError && err.kind === 'timeout';
      const outcome: RegionalSubmitOutcome = isTimeout ? 'timed_out' : 'unreachable';
      const reason = err instanceof Error ? err.message : '区域平台结算提交网络失败';
      trace.push({
        attempt,
        outcome,
        status: null,
        error_code: 'webhook_failed',
        reason_zh: reason,
        idempotency_key: idempotencyKey,
      });
      lastOutcome = outcome;
      lastErrorCode = 'webhook_failed';
      lastReason = reason;
      if (attempt >= maxAttempts) break;
      await sleep(backoffMs * 2 ** (attempt - 1));
      continue;
    }

    const classified = classifySubmitStatus(response.status);
    if (classified.outcome !== 'submitted') {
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

    // 2xx：解析回执。解析失败不静默改数——挂起，不猜。
    const parsed = parseSettlementReceipt(response.body);
    if (!parsed.ok) {
      trace.push({
        attempt,
        outcome: 'invalid_receipt',
        status: response.status,
        error_code: parsed.failure.error_code,
        reason_zh: parsed.failure.reason_zh,
        idempotency_key: idempotencyKey,
      });
      return {
        ok: false,
        outcome: 'invalid_receipt',
        error_code: parsed.failure.error_code,
        reason_zh: parsed.failure.reason_zh,
        receipt: null,
        attempts: attempt,
        idempotency_key: idempotencyKey,
        hold_batch: true,
        hold_reason_zh: `区域平台回执无法解析，本批整批挂起等人工核对：${parsed.failure.reason_zh}`,
        body,
        trace,
      };
    }

    trace.push({
      attempt,
      outcome: 'submitted',
      status: response.status,
      error_code: null,
      reason_zh: '区域平台已受理本次结算提交',
      idempotency_key: idempotencyKey,
    });
    return {
      ok: true,
      outcome: 'submitted',
      error_code: null,
      reason_zh: '区域平台已受理本次结算提交',
      receipt: parsed.receipt,
      attempts: attempt,
      idempotency_key: idempotencyKey,
      hold_batch: false,
      hold_reason_zh: null,
      body,
      trace,
    };
  }

  // 重试预算耗尽：把最后的结局交回去。
  const errorCode = lastErrorCode ?? REGIONAL_SUBMIT_TO_WORKFLOW_ERROR_CODE[lastOutcome];
  return {
    ok: false,
    outcome: lastOutcome,
    error_code: errorCode,
    reason_zh: lastReason,
    receipt: null,
    attempts: attempt,
    idempotency_key: idempotencyKey,
    hold_batch: true,
    hold_reason_zh: `本次结算提交未完成（${REGIONAL_SUBMIT_OUTCOME_LABELS_ZH[lastOutcome]}），本批整批挂起等人工核对：${lastReason}`,
    body,
    trace,
  };
}

/* ------------------------------------------------------------------ *
 * 端口适配：SettlementOutbound
 * ------------------------------------------------------------------ */

/**
 * 把出站写实现包装成引擎认的外发端口（`SettlementOutbound`）。
 *
 * 这一层做三件事：
 *
 * 1. **把失败翻译成引擎的固定错误码**——传输层给的是结局词表，引擎要的是
 *    `WorkflowError`（码 + 诊断文本 + 结构化上下文）。
 * 2. **超时交回引擎**——超时用 `outboundTimeout()` 构造（`webhook_failed` +
 *    `details.timeout = true`），引擎据此走「先查回执再决定重不重投」。
 *    其它失败一律带 `details.hold_batch = true`，批次停在 `held`。
 * 3. **claim 的兼容路径**——没接持久 claim 库时，端口自带一个进程内 claim
 *    表（进程一重启就失忆，因此只作兜底；主路径请接 `deps.claims`）。
 */
export function createRegionalSettlementOutbound(options: {
  client?: RegionalPostClient;
  credentials?: RegionalCredentials;
  env?: NodeJS.ProcessEnv;
  timeout_ms?: number;
  max_attempts?: number;
  backoff_ms?: number;
  sleep?: (ms: number) => Promise<void>;
  /** 查回执端点（可选）：超时后按幂等键问平台「你到底收没收」。 */
  lookup?: (idempotency_key: string) => Promise<OutboundSettlementReceipt | null>;
} = {}): SettlementOutbound {
  // 进程内 claim 表（兼容路径用；主路径走 `deps.claims` 的持久 claim）。
  const localClaims = new Set<string>();

  return {
    async claim(key: string): Promise<IdempotencyClaim> {
      // 同一个键只允许取得一次：第二次拿到的 claim 是「未取得」。
      if (localClaims.has(key)) return { key, claimed: false };
      localClaims.add(key);
      return { key, claimed: true };
    },

    async submit(request: OutboundSettlementRequest): Promise<OutboundSettlementReceipt> {
      const result = await submitWaiverSettlement({
        batch_no: request.batch_no,
        catalog_version: request.catalog_version,
        idempotency_key: request.idempotency_key,
        items: request.items,
        client: options.client,
        credentials: options.credentials,
        env: options.env,
        timeout_ms: options.timeout_ms,
        max_attempts: options.max_attempts,
        backoff_ms: options.backoff_ms,
        sleep: options.sleep,
      });

      if (result.ok && result.receipt) {
        return {
          receipt_no: result.receipt.receipt_no,
          accepted_count: result.receipt.accepted_count,
          rejected: result.receipt.rejected as unknown[],
          batch_no: result.receipt.batch_no,
          idempotency_key: result.receipt.idempotency_key,
        };
      }

      // 超时：交回引擎的「先查回执再决定重不重投」路径。
      if (result.outcome === 'timed_out') {
        throw outboundTimeout(result.reason_zh ?? '区域平台结算提交超时', {
          idempotency_key: result.idempotency_key,
          batch_no: request.batch_no,
          attempts: result.attempts,
        });
      }

      const code = (result.error_code ??
        REGIONAL_SUBMIT_TO_WORKFLOW_ERROR_CODE[result.outcome] ??
        'webhook_failed') as ErrorCode;
      throw new WorkflowError(code, result.hold_reason_zh ?? result.reason_zh ?? '结算提交失败', {
        outcome: result.outcome,
        idempotency_key: result.idempotency_key,
        batch_no: request.batch_no,
        attempts: result.attempts,
        hold_batch: true,
      });
    },

    ...(options.lookup
      ? {
          async lookupReceipt(idempotency_key: string): Promise<OutboundSettlementReceipt | null> {
            return await options.lookup!(idempotency_key);
          },
        }
      : {}),
  };
}

/** 出站结果里用到的回执类型（便于调用方窄化类型）。 */
export type { SettlementReceiptEnvelope, PlatformRejectedItem };
