/**
 * 双人确认与结算提交（实时工作台⑤ · 「确认回写」这条闭环维度的写入侧）。
 *
 * ## 这一层解决什么
 *
 * 前四条实时页的任务都在**读**侧：批次列表、步骤轨迹条、核对表、条目详情。
 * 本条是第一次**写**：医保办在页面上逐条确认差异，财务科结算岗再逐条确认，
 * 两条都到齐了才让这批提交到区域平台。
 *
 * 「确认」是这套系统里最重的一个动作——它让一笔钱出去。所以两条纪律
 * 写死在这一层：
 *
 *  1. **提交不是确认的自动后果**：确认只推进「能不能提交」这个判断，
 *     提交是一个**单独的动作**，由人按下提交按钮才发生。引擎里也是两件事
 *     （`human_confirm` 步与 `idempotent_submit` 步），本文件不把它们合并。
 *  2. **前端禁用只是提示，不是保证**：提交接口**自己再校验一次**双人确认
 *     是否成立（`assertSubmittable`），不成立就 409 拒绝，一次外发调用都
 *     不发生。页面上的禁用按钮可能因为页面没刷新而过期——后端这道闸才是
 *     真的。
 *
 * ## 为什么写成独立的路由，而不是塞进 `src/api/router.ts`
 *
 * 读接口是**同步纯函数**：`(请求) → 响应`，路由、参数校验、JSON 形状都在
 * 一处，测试不必起浏览器也不必 await。写入侧要 await 引擎跑一轮（提交会
 * 触发一次八步运行），两者形状不同，硬塞进一个函数会让读接口也跟着变成
 * 异步——已交付的读接口测试全要跟着改。
 *
 * 所以这里是**同一个服务入口下的第二条分支**：`src/server/workbench.ts`
 * 先看是不是写入路径，是就交给本文件，其余路径原样交给读路由。两边的
 * 失败都是固定错误码，页面不用去猜 HTTP 状态码。
 *
 * ## 写入侧只做三件事
 *
 * - 校验请求体（岗位在词表内 / 确认人署名 / 结论是布尔）；
 * - 记一条**只增不改**的确认事实（引擎写审计表，见 `recordConfirmation`）；
 * - 提交前再校验一次双人确认，成立才触发运行。
 */
import { WorkflowError } from '../workflow/errors.ts';
import {
  CONFIRMATION_ROLES,
  isConfirmationRole,
  type BatchConfirmationStatus,
  type ConfirmationRecord,
  type ConfirmationRole,
} from '../workflow/state.ts';
import type { ApiRequest, ApiResponse } from './router.ts';

/* ------------------------------------------------------------------ *
 * 形状
 * ------------------------------------------------------------------ */

/** 写入侧接口（路由层只认这一个口子）。 */
export interface ConfirmationWriteApi {
  /**
   * 记一条双人确认（写审计，只增不改），返回批次级确认状态。
   *
   * 引擎侧自己校验记录合法性（岗位 / 署名 / 时间），本层只做请求体的
   * 形状校验——两处口径不同：请求体是「HTTP 传过来的东西」，引擎记录是
   * 「留痕事实」，后者不合法要按 `confirmation_incomplete` 拒绝。
   */
  recordConfirmation(batchNo: string, record: ConfirmationRecord): BatchConfirmationStatus;
  /**
   * 提交这一批（**先再校验一次双人确认**）。
   *
   * 未确认成立 → 抛 `confirmation_incomplete`，零外发调用；
   * 成立 → 触发一次运行，提交步在引擎里按同一份确认口径放行。
   */
  submitBatch(batchNo: string): Promise<SubmitOutcome>;
}

/** 提交结果（受理 / 拒绝，附引擎那一轮的真实结论）。 */
export interface SubmitOutcome {
  /** 批次号。 */
  batch_no: string;
  /** 是否已受理（受理 ≠ 已提交成功——提交步的结果看步骤轨迹与 SSE）。 */
  accepted: boolean;
  /** 本轮运行号（受理失败时为 null）。 */
  run_id: string | null;
  /** 本轮运行结论（`completed` / `failed`；未受理时为 null）。 */
  run_status: string | null;
  /** 固定错误码（未受理时给出）。 */
  error_code: string | null;
  /** 给人看的一句话。 */
  message: string;
}

/** 确认请求体（校验后的形状）。 */
export interface ConfirmationRequest {
  /** 条目标识；null = 本批全部待确认条目。 */
  case_id: string | null;
  /** 确认人所属岗位。 */
  role: ConfirmationRole;
  /** 确认人署名。 */
  approver: string;
  /** 是否确认通过（false = 驳回）。 */
  approved: boolean;
}

/* ------------------------------------------------------------------ *
 * 请求体校验
 * ------------------------------------------------------------------ */

/**
 * 确认请求体 → 校验后的请求。
 *
 * 校验四件事，缺一件都不成立：
 *
 * - `role` 必须在**固定词表**内（两个岗位，不认自由文本）；
 * - `approver` 必须署名（没署名的确认在留痕里是一句空话）；
 * - `approved` 必须是布尔（字符串 `'true'` 不收——「true」与「是」与「确认」
 *   在结算日的争执里不是一回事）；
 * - `case_id` 是字符串或 null（缺省按批次级处理）。
 *
 * 不合法 → 固定错误码 `invalid_request_body`，并**指名哪一项不对**。
 */
export function parseConfirmationBody(raw: unknown): ConfirmationRequest {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new WorkflowError('invalid_request_body', '确认请求体必须是 JSON 对象', {
      problems: ['请求体不是 JSON 对象'],
    });
  }
  const body = raw as Record<string, unknown>;
  const problems: string[] = [];

  const role = body['role'];
  if (typeof role !== 'string' || !isConfirmationRole(role)) {
    problems.push(`岗位「${String(role)}」不在固定词表内（${CONFIRMATION_ROLES.join(' / ')}）`);
  }

  const approver = body['approver'];
  if (typeof approver !== 'string' || approver.trim() === '') {
    problems.push('确认人未署名');
  }

  const approved = body['approved'];
  if (typeof approved !== 'boolean') {
    problems.push('确认结论必须是布尔值（确认通过 / 驳回）');
  }

  const rawCaseId = body['case_id'];
  if (rawCaseId !== undefined && rawCaseId !== null && typeof rawCaseId !== 'string') {
    problems.push('条目编号必须是字符串');
  }

  if (problems.length > 0) {
    throw new WorkflowError(
      'invalid_request_body',
      `确认请求不合法：${problems.join('；')}`,
      { problems },
    );
  }

  return {
    case_id: typeof rawCaseId === 'string' ? rawCaseId : null,
    role: role as ConfirmationRole,
    approver: (approver as string).trim(),
    approved: approved as boolean,
  };
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */

/** 写入侧路由的依赖。 */
export interface WriteRouterOptions {
  /** 写入侧实现（引擎接线在服务装配里给）。 */
  write: ConfirmationWriteApi;
  /** 读路由：非写入路径原样交给它（404 / 405 的口径保持一处）。 */
  fallback: (request: ApiRequest) => ApiResponse;
}

/**
 * 写入侧路由。
 *
 * 两个端点：
 *
 * - `POST /api/v1/batches/{batch_no}/confirmations`——记一条双人确认；
 * - `POST /api/v1/batches/{batch_no}/submit`——提交这一批。
 *
 * 读路径（`GET …`）**原样交给读路由**：本文件不重写一遍读接口的语义，
 * 免得两处的 404 / 405 口径分家。
 */
export function createWriteApiRouter(
  options: WriteRouterOptions,
): (request: ApiRequest) => Promise<ApiResponse> {
  return async (request: ApiRequest): Promise<ApiResponse> => {
    const method = request.method.toUpperCase();
    const segments = splitPath(request.path);

    // 写入路径：POST /api/v1/batches/{batch_no}/confirmations
    if (segments.length === 5 && segments[2] === 'batches' && segments[4] === 'confirmations') {
      if (method !== 'POST') return methodNotAllowed('POST', request);
      return handleConfirmation(options, request, segments[3]);
    }

    // 写入路径：POST /api/v1/batches/{batch_no}/submit
    if (segments.length === 5 && segments[2] === 'batches' && segments[4] === 'submit') {
      if (method !== 'POST') return methodNotAllowed('POST', request);
      return handleSubmit(options, request, segments[3]);
    }

    // 其余路径：读接口（含 GET 打到写入路径上的 405 判定由读路由自己处理）。
    return options.fallback(request);
  };
}

/**
 * 记一条双人确认。
 *
 * 记完**立刻**回一份批次级确认状态：页面据此更新提交按钮的禁用态与
 * 原因行，不必等下一次刷新——确认完就看到「还差谁」，这条闭环才算连上。
 */
async function handleConfirmation(
  options: WriteRouterOptions,
  request: ApiRequest,
  batchNo: string,
): Promise<ApiResponse> {
  try {
    const parsed = parseConfirmationBody(request.body);
    const status = options.write.recordConfirmation(batchNo, {
      case_id: parsed.case_id,
      role: parsed.role,
      approver: parsed.approver,
      approved: parsed.approved,
      // 确认时间由**服务端**写：客户端给的时间不可信，留痕要的是
      // 「什么时候在系统里记的」，不是「客户端以为是什么时候」。
      at: new Date().toISOString(),
    });
    return {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: { confirmation: toConfirmationBody(status) },
    };
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * 提交这一批。
 *
 * **后端再校验一次**双人确认：前端禁用只是提示，不是保证。未成立 →
 * 409 + `confirmation_incomplete`（并把未确认条数与缺哪个岗位写进 details），
 * 一次外发调用都不发生。
 */
async function handleSubmit(
  options: WriteRouterOptions,
  request: ApiRequest,
  batchNo: string,
): Promise<ApiResponse> {
  try {
    const outcome = await options.write.submitBatch(batchNo);
    return {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: { outcome },
    };
  } catch (err) {
    return toErrorResponse(err);
  }
}

/** 批次级确认状态 → 响应体（固定形状）。 */
export function toConfirmationBody(status: BatchConfirmationStatus): Record<string, unknown> {
  return {
    batch_no: status.batch_no,
    pending_count: status.pending_count,
    confirmed_count: status.confirmed_count,
    unconfirmed_count: status.unconfirmed_count,
    unconfirmed_case_ids: [...status.unconfirmed_case_ids],
    confirmed: status.confirmed,
    confirmed_roles: [...status.confirmed_roles],
    missing_roles: [...status.missing_roles],
    missing_counts: { ...status.missing_counts },
    denial_reason: status.denial_reason,
    reason_zh: status.reason_zh,
    can_submit: status.can_submit,
  };
}

/** 方法不对（本接口只认 POST）。 */
function methodNotAllowed(allow: string, request: ApiRequest): ApiResponse {
  return {
    status: 405,
    headers: { 'content-type': 'application/json; charset=utf-8', allow },
    body: {
      error: {
        code: 'method_not_allowed',
        message: `本接口只接受 ${allow}`,
        details: { method: request.method, path: request.path, allow },
      },
    },
  };
}

/**
 * 错误 → 响应体。
 *
 * 状态码的对应关系写死在这里（页面据此区分「再试一次」与「等人来」）：
 *
 * | HTTP | 错误码 | 场景 |
 * |---|---|---|
 * | 400 | `invalid_request_body` | 请求体形状不对 |
 * | 404 | `batch_not_found` | 批次不存在 / 没跑过 |
 * | 409 | `confirmation_incomplete` | 双人确认未成立（未确认不得提交） |
 * | 500 | `database_error` | 其它内部错误 |
 */
export function toErrorResponse(err: unknown): ApiResponse {
  if (err instanceof WorkflowError) {
    const status =
      err.code === 'invalid_request_body'
        ? 400
        : err.code === 'batch_not_found'
          ? 404
          : err.code === 'confirmation_incomplete'
            ? 409
            : 500;
    return {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: { error: { code: err.code, message: err.message, details: { ...err.details } } },
    };
  }
  return {
    status: 500,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: {
      error: {
        code: 'database_error',
        message: '写入侧处理失败',
        details: { reason: err instanceof Error ? err.message : String(err) },
      },
    },
  };
}

/** 路径分段（与读路由同一套口径）。 */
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
