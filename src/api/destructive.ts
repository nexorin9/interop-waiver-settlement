/**
 * 破坏性操作接口（实时工作台⑥ · 撤回确认 / 重跑批次）。
 *
 * ## 为什么单独一个模块
 *
 * `src/api/confirm.ts` 里的两个端点都是**推进**业务：记一条确认、提交一
 * 笔结算。这两个端点相反——它们**把已经做过的事往回收**：
 *
 *  1. `POST /api/v1/batches/{batch_no}/confirmations/withdraw`——撤回本批
 *     已记的双人确认。此前签过的字一律作废，需重新签（留痕不删）。
 *  2. `POST /api/v1/batches/{batch_no}/rerun`——用同一份明细文件重新走一
 *     遍八步，并追加一条新的运行轨迹。
 *
 * 界面上这两个动作都有**二次确认**（`src/web/dialog.js`），但二次确认
 * 只是减少误操作，不是安全边界——所以每个端点自己再校验一次：
 *
 * - 撤回：批次已提交 / 已回执 / 已归档 → 拒绝（钱已经出去了，撤不回来）；
 * - 重跑：批次已结算 → 拒绝（重跑没有业务意义，且可能引起二次外发）。
 *
 * ## 为什么用固定错误码而不是自由文本
 *
 * 实时页的错态要分三类（凭据失效 / 目录版本被清理 / 院内侧未取到），前端
 * 靠的是**后端的固定码**。所以这里的失败一律抛 `WorkflowError`，码取自
 * `src/workflow/errors.ts` 的词表。
 */
import { WorkflowError } from '../workflow/errors.ts';
import {
  CONFIRMATION_ROLES,
  isConfirmationRole,
  type BatchConfirmationStatus,
  type ConfirmationRole,
} from '../workflow/state.ts';
import { toConfirmationBody } from './confirm.ts';
import type { ApiRequest, ApiResponse } from './router.ts';

/* ------------------------------------------------------------------ *
 * 形状
 * ------------------------------------------------------------------ */

/** 撤回结果。 */
export interface WithdrawOutcome {
  /** 被作废的确认条数（撤回前已完成双确认的条目数）。 */
  withdrawn_count: number;
  /** 撤回后的批次级确认状态（界面据此重画原因行与提交按钮）。 */
  confirmation: BatchConfirmationStatus;
}

/** 重跑结果（与提交结果同形状：受理 ≠ 已跑完）。 */
export interface RerunOutcome {
  /** 批次号。 */
  batch_no: string;
  /** 是否已受理（受理 ≠ 跑完）。 */
  accepted: boolean;
  /** 本轮运行号。 */
  run_id: string | null;
  /** 本轮运行结论。 */
  run_status: string | null;
  /** 固定错误码。 */
  error_code: string | null;
  /** 给人看的一句话。 */
  message: string;
}

/** 破坏性操作写入侧（由服务装配注入实现）。 */
export interface DestructiveWriteApi {
  /** 撤回本批已记的双人确认。 */
  withdrawConfirmations(batchNo: string, input: { role: ConfirmationRole; approver: string }): WithdrawOutcome;
  /** 重跑本批（同一份明细文件再走一遍八步）。 */
  rerunBatch(batchNo: string): Promise<RerunOutcome>;
}

/** 路由依赖。 */
export interface DestructiveRouterOptions {
  /** 写入侧实现。 */
  destructive: DestructiveWriteApi;
  /** 兜底路由（其余路径原样交给它，404 / 405 的口径保持一处）。 */
  fallback: (request: ApiRequest) => Promise<ApiResponse>;
}

/* ------------------------------------------------------------------ *
 * 请求体校验
 * ------------------------------------------------------------------ */

/**
 * 撤回请求体 → 校验后的请求。
 *
 * 撤回必须**署名**：没署名的撤回等于没人承认自己撤的，事后无从追责。
 * 岗位必须在固定词表内——前端抄一份岗位名就会出现「界面上选了 A，后端
 * 说不在词表内」。
 */
export function parseWithdrawBody(raw: unknown): { role: ConfirmationRole; approver: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new WorkflowError('invalid_request_body', '撤回请求体必须是 JSON 对象', {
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
    problems.push('撤回人未署名');
  }

  if (problems.length > 0) {
    throw new WorkflowError('invalid_request_body', `撤回请求不合法：${problems.join('；')}`, {
      problems,
    });
  }

  return { role: role as ConfirmationRole, approver: (approver as string).trim() };
}

/** 重跑请求体 → 操作人（可空：没有署名就由后端记「未署名经办人」）。 */
export function parseRerunBody(raw: unknown): { operator: string } {
  if (raw === null || raw === undefined) return { operator: '' };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new WorkflowError('invalid_request_body', '重跑请求体必须是 JSON 对象', {
      problems: ['请求体不是 JSON 对象'],
    });
  }
  const operator = (raw as Record<string, unknown>)['operator'];
  if (operator !== undefined && operator !== null && typeof operator !== 'string') {
    throw new WorkflowError('invalid_request_body', '重跑请求不合法：操作人必须是字符串', {
      problems: ['operator 不是字符串'],
    });
  }
  return { operator: typeof operator === 'string' ? operator.trim() : '' };
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */

/**
 * 破坏性操作路由。
 *
 * 两个端点都是 POST；其余路径原样交给兜底路由。
 */
export function createDestructiveApiRouter(
  options: DestructiveRouterOptions,
): (request: ApiRequest) => Promise<ApiResponse> {
  return async (request: ApiRequest) => {
    const method = request.method.toUpperCase();
    const segments = splitPath(request.path);

    // POST /api/v1/batches/{batch_no}/confirmations/withdraw
    if (
      segments.length === 6 &&
      segments[2] === 'batches' &&
      segments[4] === 'confirmations' &&
      segments[5] === 'withdraw'
    ) {
      if (method !== 'POST') return methodNotAllowed('POST', request);
      return handleWithdraw(options, request, segments[3]);
    }

    // POST /api/v1/batches/{batch_no}/rerun
    if (segments.length === 5 && segments[2] === 'batches' && segments[4] === 'rerun') {
      if (method !== 'POST') return methodNotAllowed('POST', request);
      return handleRerun(options, request, segments[3]);
    }

    return options.fallback(request);
  };
}

/** 撤回本批已记的双人确认。 */
async function handleWithdraw(
  options: DestructiveRouterOptions,
  request: ApiRequest,
  batchNo: string,
): Promise<ApiResponse> {
  try {
    const parsed = parseWithdrawBody(request.body);
    const outcome = options.destructive.withdrawConfirmations(batchNo, parsed);
    return {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: {
        withdrawn_count: outcome.withdrawn_count,
        confirmation: toConfirmationBody(outcome.confirmation),
      },
    };
  } catch (err) {
    return toErrorResponse(err);
  }
}

/** 重跑本批。 */
async function handleRerun(
  options: DestructiveRouterOptions,
  request: ApiRequest,
  batchNo: string,
): Promise<ApiResponse> {
  try {
    parseRerunBody(request.body);
    const outcome = await options.destructive.rerunBatch(batchNo);
    return {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: { outcome },
    };
  } catch (err) {
    return toErrorResponse(err);
  }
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
 * | HTTP | 错误码 | 场景 |
 * |---|---|---|
 * | 400 | `invalid_request_body` | 请求体形状不对（岗位不在词表 / 未署名） |
 * | 404 | `batch_not_found` | 批次不存在 / 没跑过 |
 * | 409 | `illegal_state_transition` | 批次已结算，撤不了也重跑不了 |
 * | 500 | 其它 | 内部错误 |
 */
export function toErrorResponse(err: unknown): ApiResponse {
  if (err instanceof WorkflowError) {
    const status =
      err.code === 'invalid_request_body'
        ? 400
        : err.code === 'batch_not_found'
          ? 404
          : err.code === 'illegal_state_transition'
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
        message: '破坏性操作处理失败',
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
