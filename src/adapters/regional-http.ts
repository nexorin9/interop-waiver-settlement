/**
 * 区域平台 HTTP 客户端（真实协议）。
 *
 * 这一层**只负责把一个 GET 请求发出去并把响应体收回来**：连接怎么建、
 * 超时怎么算、重定向跟不跟、错误怎么分类，全在 `regional-catalog.ts` 里。
 * 驱动不做业务判断，业务判断也不写在驱动里——与 `his-db.ts` +
 * `oracle-driver.ts` 的分层一致。
 *
 * 源产品对应实现：`github_ref/buzz/crates/buzz-agent/src/databricks.rs`
 * ——`ClientBuilder` 上挂的三条纪律，本产品原样搬过来：
 *
 *   1. **不跟随重定向**（源侧 `redirect::Policy::none()`）：区域平台把
 *      「未登录」重定向到登录页是很常见的做法，跟着走就会把 bearer 令牌
 *      带到另一个源上去。不跟随 → 3xx 直接按失败处理。
 *   2. **显式超时**（源侧 `.timeout(Duration::from_secs(30))`）：不设超时
 *      的 HTTP 调用在结算日表现为「服务卡住」，比报错更难查。
 *   3. **错误里不带敏感值**（源侧「The opener must not log the
 *      authorization URL or its own error details」）：令牌在请求头里，
 *      错误文本里只留状态码与错误类别，不留令牌、也不留请求头。
 */

/** 一次 GET 请求（URL 与请求头都由调用方显式给出）。 */
export interface RegionalHttpRequest {
  url: string;
  method: 'GET';
  headers: Record<string, string>;
  /** 超时上限（毫秒）。 */
  timeout_ms: number;
}

/** 一次 GET 响应。 */
export interface RegionalHttpResponse {
  /** HTTP 状态码。 */
  status: number;
  /** 响应体原文（解析交上层做）。 */
  body: string;
  /** 响应头（小写键名）。 */
  headers?: Record<string, string>;
}

/**
 * HTTP 客户端端口。
 *
 * 端口而不是具体实现，是为了让「取数纪律」（401/404/5xx 的处置、退避、
 * 不回退）与「怎么把请求发出去」分开：**真实实现**在本文件，
 * **测试替身**只在 `tests/` 里。产品代码不认测试替身。
 */
export interface RegionalHttpClient {
  get(request: RegionalHttpRequest): Promise<RegionalHttpResponse>;
}

/** 网络层失败的两种类别（超时**单独成一类**，不与其它失败混在一起）。 */
export type RegionalHttpFailureKind = 'timeout' | 'network';

/** 网络层失败：请求根本没拿到响应（超时、连接被拒、TLS 握手失败…）。 */
export class RegionalHttpError extends Error {
  readonly kind: RegionalHttpFailureKind;

  constructor(kind: RegionalHttpFailureKind, message: string) {
    super(message);
    this.name = 'RegionalHttpError';
    this.kind = kind;
  }
}

/**
 * 真实 HTTP 客户端（Node 24 内置 `fetch`）。
 *
 * 三条硬纪律：
 *
 * - `redirect: 'manual'` —— **不跟随重定向**（源侧 `Policy::none()`）；
 * - `AbortController` 显式超时 —— 超时是**独立结局**，不与其它失败混谈；
 * - 错误文本里**只有错误类别与状态码**，没有令牌、没有请求头。
 */
export function createFetchHttpClient(): RegionalHttpClient {
  return {
    async get(request: RegionalHttpRequest): Promise<RegionalHttpResponse> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), request.timeout_ms);
      try {
        const response = await fetch(request.url, {
          method: request.method,
          headers: request.headers,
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
        // 超时单独成一类：控制器已被 abort 就是它。
        if (controller.signal.aborted) {
          throw new RegionalHttpError('timeout', `请求超时（上限 ${request.timeout_ms} 毫秒）`);
        }
        // 只留错误类别，不留原始报文：原始报文可能带着令牌片段。
        const name = err instanceof Error ? err.name : 'Error';
        throw new RegionalHttpError('network', `网络请求失败（${name}）`);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
