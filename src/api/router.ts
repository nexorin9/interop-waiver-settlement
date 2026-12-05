/**
 * 实时页读接口（流程引擎⑩）。
 *
 * ## 三个端点
 *
 * - `GET /api/v1/batches`——批次列表（一页一条批次，带状态投影）。
 * - `GET /api/v1/batches/{batch_no}/runs`——某一批的运行历史（一页一轮运行）。
 * - `GET /api/v1/runs/{run_id}`——单轮运行详情（详情抽屉用，不分页）。
 *
 * 前两个端点是 **keyset 分页**：查询参数 `limit`（1–100，默认 20）、
 * `before` + `before_id`（游标两元组，**必须成对**）。第三个端点取的是
 * **指定的一轮**，没有「下一页」这回事，因此不带分页参数。
 *
 * ## 为什么不绑死 HTTP 框架
 *
 * 本文件给的是「请求 → 响应」的纯函数：路由、参数校验、JSON 形状都在
 * 这里，跟用什么服务器无关。`src/api/http-server.ts` 用 Node 内置
 * `node:http` 把它挂起来（内网自部署不引框架），而服务装配（实时工作台①）
 * 可以直接复用同一个路由函数——**读接口的语义只有一处**。
 *
 * ## 失败也是固定码
 *
 * 读接口的失败有五种，全部落在固定错误码词表里，实时页据此显示提示，
 * 不用去猜 HTTP 状态码：
 *
 * | HTTP | 错误码 | 场景 |
 * |------|--------|------|
 * | 400 | `invalid_pagination` | limit 越界 / 游标不成对 / 游标时间戳解析不了 |
 * | 404 | `batch_not_found` | 批次号不存在 |
 * | 404 | `run_not_found` | 运行号不存在 |
 * | 404 | `route_not_found` | 路径不存在 |
 * | 405 | `method_not_allowed` | 路径对但方法不对（读接口只认 GET） |
 */
import { WorkflowError } from '../workflow/errors.ts';
import type { FlowStepSummary } from '../workflow/definition.ts';
import {
  getRunProjection,
  listBatchPage,
  listRunPage,
  parsePageQuery,
  type BatchProjection,
  type RunReadSource,
} from '../workflow/runs.ts';
import {
  describeFilterZh,
  paginateLedgerRows,
  parseLedgerQuery,
  toWirePage,
  type LedgerSource,
} from './ledger.ts';
import {
  LEDGER_COLUMN_SPECS,
  applyLedgerFilter,
  type LedgerTable,
} from '../export/ledger.ts';
import { toCsv, UTF8_BOM } from '../export/csv.ts';

/** 一次读请求（与传输层解耦）。 */
export interface ApiRequest {
  method: string;
  /** 路径（不含查询串），例如 `/api/v1/batches/批次甲/runs`。 */
  path: string;
  /** 查询参数。 */
  query: Record<string, string>;
  /**
   * 请求体（JSON 解析后的值）。
   *
   * 读接口用不到；写入侧（双人确认 / 提交）用它。放在这里而不是另开一个
   * 请求类型，是为了让传输层只有一种请求形状。
   */
  body?: unknown;
}

/** 一次读响应。 */
export interface ApiResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  /**
   * 原始响应体（非 JSON）。
   *
   * 导出接口要给浏览器下载 CSV，body 必须是文本而不是 JSON 字符串。
   * 给了 `raw` 就按 `raw` 原样写出去（传输层负责），没给就 JSON 序列化。
   */
  raw?: string;
}

/** 错误响应体（形状固定）。 */
export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
  };
}

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' } as const;

/**
 * 路由选项。
 *
 * `enrichBatch` 给实时工作台用：读模型给的是**执行事实**（状态、轨迹、
 * 错误码），界面上还要「这批多少条、四态各多少、挂在谁那儿」——这些在
 * 引擎的批次投影里，由调用方补进来，页面就不用再开一个接口。
 *
 * 不给就不补：读模型的形状原样返回，`tests/workflow/runs.test.ts` 的
 * 对拍断言不受影响。
 */
export interface ApiRouterOptions {
  /** 批次投影的补充字段（逐批调用；抛错不影响整页）。 */
  enrichBatch?: (batch: BatchProjection) => Record<string, unknown>;
  /**
   * 流程定义摘要（轨迹条渲染用）。
   *
   * 轨迹条要显示**全部八步**（含还没跑到的），而读模型给的轨迹只包含
   * 已经跑完的步骤——两份数据合起来才画得出完整的八步。
   *
   * 不给就不开这个端点（返回 `route_not_found`）：没有流程定义就没有
   * 步骤顺序，硬凑一份出来比没有更糟。
   */
  flow?: {
    name: string;
    version: number | null;
    steps: FlowStepSummary[];
  };
  /**
   * 核对表数据来源（实时工作台③）。
   *
   * 不给就不开核对表两个端点（返回 `route_not_found`）：没有核对表来源
   * 就拼一份空表，比没有更糟——空表会让医保办以为这批一条都没有。
   */
  ledger?: LedgerSource;
}

/**
 * 路由处理函数。
 *
 * 路径匹配用**分段**而不是字符串拼接：`/api/v1/batches/{batch_no}/runs`
 * 里的批次号可能含中文，路径分段比较才不会把批次号里的斜杠或前缀吃掉。
 */
export function createApiRouter(
  source: RunReadSource,
  options: ApiRouterOptions = {},
): (request: ApiRequest) => ApiResponse {
  return (request: ApiRequest): ApiResponse => {
    try {
      return route(source, request, options);
    } catch (err) {
      // 路由层**永不抛错**：参数不合法、批次不存在、取数失败，一律变成
      // 带固定错误码的响应体，实时页不用去 catch 异常。
      return toErrorResponse(err);
    }
  };
}

/** 路由本体（抛错由 `createApiRouter` 接住）。 */
function route(
  source: RunReadSource,
  request: ApiRequest,
  options: ApiRouterOptions,
): ApiResponse {
  const method = request.method.toUpperCase();
  const segments = splitPath(request.path);

  if (segments[0] !== 'api' || segments[1] !== 'v1') {
    return errorResponse(404, 'route_not_found', `接口路径不存在：${request.path}`, {
      path: request.path,
    });
  }

  // GET /api/v1/batches
  if (segments.length === 3 && segments[2] === 'batches') {
    if (method !== 'GET') return methodNotAllowed('GET', request);
    return handleBatches(source, request, options);
  }

  // GET /api/v1/batches/{batch_no}/runs
  if (segments.length === 5 && segments[2] === 'batches' && segments[4] === 'runs') {
    if (method !== 'GET') return methodNotAllowed('GET', request);
    return handleBatchRuns(source, request, segments[3]);
  }

  // GET /api/v1/runs/{run_id}
  if (segments.length === 4 && segments[2] === 'runs') {
    if (method !== 'GET') return methodNotAllowed('GET', request);
    return handleRun(source, request, segments[3]);
  }

  // GET /api/v1/flow/steps
  if (segments.length === 4 && segments[2] === 'flow' && segments[3] === 'steps') {
    if (method !== 'GET') return methodNotAllowed('GET', request);
    return handleFlowSteps(options);
  }

  // GET /api/v1/batches/{batch_no}/ledger —— 核对表页（筛 + 分页）
  // GET /api/v1/batches/{batch_no}/ledger.csv —— 按当前筛选导出
  if (segments.length === 5 && segments[2] === 'batches' && segments[4] === 'ledger') {
    if (method !== 'GET') return methodNotAllowed('GET', request);
    return handleLedger(options, request, segments[3]);
  }
  if (segments.length === 5 && segments[2] === 'batches' && segments[4] === 'ledger.csv') {
    if (method !== 'GET') return methodNotAllowed('GET', request);
    return handleLedgerExport(options, request, segments[3]);
  }

  // GET /api/v1/batches/{batch_no}/cases/{case_id} —— 条目详情（详情抽屉）
  if (segments.length === 6 && segments[2] === 'batches' && segments[4] === 'cases') {
    if (method !== 'GET') return methodNotAllowed('GET', request);
    return handleCaseDetail(options, request, segments[3], segments[5]);
  }

  return errorResponse(404, 'route_not_found', `接口路径不存在：${request.path}`, {
    path: request.path,
  });
}

/**
 * 核对表页：筛 + 分页。
 *
 * 取不到这一批的核对表行时给 404 + `batch_not_found`——**不给空表**。
 * 空表与「这批真的一条都没有」在界面上长得一模一样，医保办会以为核对
 * 完了、可以提交了。
 */
function handleLedger(
  options: ApiRouterOptions,
  request: ApiRequest,
  batchNo: string,
): ApiResponse {
  const source = options.ledger;
  if (source === undefined) {
    return errorResponse(404, 'route_not_found', '接口路径不存在：核对表读接口未启用', {
      path: request.path,
    });
  }
  const rows = source.listLedgerRows(batchNo);
  if (rows === null) {
    return errorResponse(404, 'batch_not_found', `批次不存在或尚未跑完：${batchNo}`, {
      batch_no: batchNo,
    });
  }
  const query = parseLedgerQuery(request.query);
  const page = paginateLedgerRows(rows, query.filter, query.page, query.page_size);
  return {
    status: 200,
    headers: { ...JSON_HEADERS },
    body: {
      batch_no: batchNo,
      ...toWirePage(page, rows),
      filter: query.filter,
      filter_zh: describeFilterZh(query.filter),
    },
  };
}

/**
 * 按当前筛选导出核对表（CSV）。
 *
 * **列序与屏幕完全一致**：导出走的是同一份 `LEDGER_COLUMN_SPECS` 与
 * `ledgerCellText`，屏幕上看到什么，导出文件里就是什么。
 *
 * 导出的是**筛完的全体**（不分页）——导出给财务科的是「这 12 条差异」，
 * 不是「当前这一页」。
 */
function handleLedgerExport(
  options: ApiRouterOptions,
  request: ApiRequest,
  batchNo: string,
): ApiResponse {
  const source = options.ledger;
  if (source === undefined) {
    return errorResponse(404, 'route_not_found', '接口路径不存在：核对表导出接口未启用', {
      path: request.path,
    });
  }
  const rows = source.listLedgerRows(batchNo);
  if (rows === null) {
    return errorResponse(404, 'batch_not_found', `批次不存在或尚未跑完：${batchNo}`, {
      batch_no: batchNo,
    });
  }
  const query = parseLedgerQuery(request.query);
  const filtered = applyLedgerFilter(rows, query.filter);
  // 表格直接由「列定义 + 行」拼出——与文件导出（`buildLedgerTable`）产出
  // 的内部结构**逐字段相同**，所以两处导出的文件也是同一份。
  const table: LedgerTable = { columns: LEDGER_COLUMN_SPECS, rows: filtered };
  const filename = `互认减免核对表-${batchNo}.csv`;
  return {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    },
    body: null,
    // 带 BOM：Excel 打开无 BOM 的 UTF-8 CSV 会按本地编码猜，中文列名全乱码。
    raw: UTF8_BOM + toCsv(table),
  };
}

/**
 * 条目详情（详情抽屉）。
 *
 * 取不到这一批的详情来源 → `route_not_found`（端点未启用）；
 * 这一批不存在 → 404 + `batch_not_found`；这一批里没有这一条 → 404 +
 * `case_not_found`。
 *
 * **不给空详情**：空详情与「这条没有依据」在界面上长得一样，
 * 医保办会以为结论站不住，转头去人工复核——比报错更费工夫。
 */
function handleCaseDetail(
  options: ApiRouterOptions,
  request: ApiRequest,
  batchNo: string,
  caseId: string,
): ApiResponse {
  const source = options.ledger;
  if (source === undefined || source.getCaseDetail === undefined) {
    return errorResponse(404, 'route_not_found', '接口路径不存在：条目详情读接口未启用', {
      path: request.path,
    });
  }
  const lookup = source.getCaseDetail(batchNo, caseId);
  if (!lookup.found) {
    const message =
      lookup.reason === 'batch_not_found'
        ? `批次不存在或尚未跑完：${batchNo}`
        : `这一批里没有这一条：${batchNo} / ${caseId}`;
    return errorResponse(404, lookup.reason, message, {
      batch_no: batchNo,
      case_id: caseId,
    });
  }
  return {
    status: 200,
    headers: { ...JSON_HEADERS },
    body: { detail: lookup.detail },
  };
}

/**
 * 流程步骤清单（轨迹条用）。
 *
 * 页面靠它知道「一共几步、每一步叫什么、哪一步能被条件跳过」，
 * 再拿读模型给的轨迹补上每一步的实际状态。
 */
function handleFlowSteps(options: ApiRouterOptions): ApiResponse {
  const flow = options.flow;
  if (flow === undefined) {
    return errorResponse(404, 'route_not_found', '接口路径不存在：/api/v1/flow/steps', {
      path: '/api/v1/flow/steps',
    });
  }
  return {
    status: 200,
    headers: { ...JSON_HEADERS },
    body: {
      flow_name: flow.name,
      flow_version: flow.version,
      steps: flow.steps,
    },
  };
}

/** 批次列表。 */
function handleBatches(
  source: RunReadSource,
  request: ApiRequest,
  options: ApiRouterOptions,
): ApiResponse {
  const query = parsePageQuery(request.query);
  const page = listBatchPage(source, query);
  // 补充字段由调用方给；补充失败不影响整页（缺几个数字好过整页 500）。
  const batches = page.items.map((batch) => {
    if (options.enrichBatch === undefined) return batch;
    try {
      return { ...batch, ...options.enrichBatch(batch) };
    } catch {
      return batch;
    }
  });
  return {
    status: 200,
    headers: { ...JSON_HEADERS },
    body: {
      batches,
      next: page.next,
      limit: query.limit,
    },
  };
}

/** 某一批的运行历史。 */
function handleBatchRuns(
  source: RunReadSource,
  request: ApiRequest,
  batchNo: string,
): ApiResponse {
  if (!source.hasBatch(batchNo)) {
    return errorResponse(404, 'batch_not_found', `批次不存在：${batchNo}`, {
      batch_no: batchNo,
    });
  }
  const query = parsePageQuery(request.query);
  // 只看这一批的运行：过滤下推到数据来源，游标语义不变（时间戳 + run_id 两元组）。
  const page = listRunPage(source, query, batchNo);
  return {
    status: 200,
    headers: { ...JSON_HEADERS },
    body: {
      batch_no: batchNo,
      runs: page.items,
      next: page.next,
      limit: query.limit,
    },
  };
}

/** 单轮运行（详情抽屉：这一轮跑到哪一步、每步出了什么码）。 */
function handleRun(source: RunReadSource, request: ApiRequest, runId: string): ApiResponse {
  const run = getRunProjection(source, runId);
  if (run === null) {
    return errorResponse(404, 'run_not_found', `运行不存在：${runId}`, {
      run_id: runId,
    });
  }
  return {
    status: 200,
    headers: { ...JSON_HEADERS },
    body: { run },
  };
}

/** 方法不对：读接口只认 GET。 */
function methodNotAllowed(allow: string, request: ApiRequest): ApiResponse {
  return {
    status: 405,
    headers: { ...JSON_HEADERS, allow },
    body: errorBody('method_not_allowed', `读接口只接受 ${allow}`, {
      method: request.method,
      path: request.path,
      allow,
    }),
  };
}

/** 错误响应。 */
function errorResponse(
  status: number,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
): ApiResponse {
  return {
    status,
    headers: { ...JSON_HEADERS },
    body: errorBody(code, message, details),
  };
}

/** 错误体（形状固定：`error.code` / `error.message` / `error.details`）。 */
function errorBody(
  code: string,
  message: string,
  details: Record<string, unknown>,
): ApiErrorBody {
  return { error: { code, message, details } };
}

/**
 * 把工作流错误翻译成 HTTP 响应。
 *
 * **未知异常一律 500 + 固定码 `database_error`**，不把内部堆栈或 SQL 片段
 * 抖给前端——异常文本进 HTTP 响应体是信息泄露的老路。
 */
export function toErrorResponse(err: unknown): ApiResponse {
  if (err instanceof WorkflowError) {
    const status =
      err.code === 'invalid_pagination'
        ? 400
        : err.code === 'batch_not_found' ||
            err.code === 'run_not_found' ||
            err.code === 'case_not_found'
          ? 404
          : 500;
    return errorResponse(status, err.code, err.message, { ...err.details });
  }
  return errorResponse(500, 'database_error', '读模型取数失败', {
    reason: err instanceof Error ? err.message : String(err),
  });
}

/** 路径分段（去掉首尾斜杠，空段丢掉）。 */
function splitPath(path: string): string[] {
  return path
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
}
