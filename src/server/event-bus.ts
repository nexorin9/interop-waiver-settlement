/**
 * 实时工作台的事件总线（实时工作台①）。
 *
 * ## 这条总线解决什么
 *
 * 结算日的工作台是**常驻页面 + 常驻进程**：批次投进投递目录后，八步流程在
 * 后台跑，页面上的批次列表必须**自己变**，而不是让人按 F5。
 *
 * 「自己变」需要一条从引擎到浏览器的通路。引擎这边已有的口径是
 * `RunObserver`（每写一条引擎事件回调一次，见 `src/workflow/engine.ts`），
 * 浏览器那边要的是 SSE。本文件是两者之间**唯一**的转换层：把引擎事件
 * 翻译成页面能直接消费的推送事件，再由 `src/server/sse.ts` 写成 SSE 帧。
 *
 * ## 为什么不在引擎里直接写 SSE
 *
 * 引擎是**批次语义**的，它不认识 HTTP，也不认识浏览器。写 SSE 会让引擎
 * 同时依赖 `node:http`，此后每一处单元测试都要准备一个 socket——测试会
 * 变慢，也会让「引擎能不能跑」这件事依赖于「浏览器能不能连」。
 * 转换层放在外面，引擎的测试一行都不用改。
 *
 * ## 事件词表
 *
 * 推送事件的 kind 是**固定词表**（三类），跟引擎事件词表一样不允许自由
 * 文本：页面要按事件类型分别处理（状态变了 → 重画批次列表；步骤跑完了 →
 * 更新轨迹条），如果 kind 能随便写，前端就得写一堆 `if (kind === ...)`
 * 的兜底分支，而那些分支永远没人测。
 *
 * | kind | 什么时候发 | 页面该做什么 |
 * |---|---|---|
 * | `batch_state_changed` | 批次状态机迁移 | 重画批次列表（状态徽标变了） |
 * | `step_finished` | 某一步跑完（含跳过 / 失败 / 超时） | 更新步骤轨迹条 |
 * | `batch_list_changed` | 新批次进来 / 一轮运行结束 | 重画批次列表 |
 * | `confirmation_changed` | 记了一条双人确认 | 更新提交按钮的禁用态与原因行 |
 */
import type { RunEvent } from '../workflow/engine.ts';

/** 推送事件词表（固定，不允许自由文本）。 */
export const WORKBENCH_EVENT_KINDS = [
  'batch_state_changed',
  'step_finished',
  'batch_list_changed',
  'confirmation_changed',
] as const;

export type WorkbenchEventKind = (typeof WORKBENCH_EVENT_KINDS)[number];

/** 一条推送事件。 */
export interface WorkbenchEvent {
  kind: WorkbenchEventKind;
  /** 批次号。 */
  batch_no: string;
  /** 运行号；与批次无关的事件为 null。 */
  run_id: string | null;
  /** 事件发生时刻（ISO）。 */
  at: string;
  /** 事件载荷（状态 / 步骤 / 错误码……）。 */
  payload: Record<string, unknown>;
}

/** 订阅者。 */
export type WorkbenchEventListener = (event: WorkbenchEvent) => void;

/**
 * 进程内事件总线。
 *
 * **同步派发、不缓冲**：订阅者回调抛错不影响别人（一个断开的浏览器连接
 * 不该把其它页面的推送带崩），事件也不排队——实时页要的是「现在这一下」，
 * 不是「三秒前那一下」。
 */
export class WorkbenchEventBus {
  private readonly listeners = new Set<WorkbenchEventListener>();

  /** 派发一条事件。 */
  publish(event: WorkbenchEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        /* 订阅者自己的问题不牵连其它订阅者。 */
      }
    }
  }

  /** 订阅；返回退订函数。 */
  subscribe(listener: WorkbenchEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 当前订阅数（测试与运维自检用）。 */
  get listenerCount(): number {
    return this.listeners.size;
  }
}

/**
 * 引擎事件 → 推送事件。
 *
 * 返回 null 表示**这条引擎事件不推**：不是每条引擎事件都值得打扰页面
 * （比如 `trigger_deduplicated` 是留痕事实，页面不需要为它重画一次）。
 *
 * 翻译口径写死在这里，与 `src/observability/run-logger.ts` 里的
 * 「引擎事件 → 日志事件」是同一个思路：**两处各写一份，改了一处忘了另一处，
 * 页面与日志就对不上了**。
 */
export function toWorkbenchEvent(event: RunEvent): WorkbenchEvent | null {
  switch (event.kind) {
    case 'batch_state_changed':
      return {
        kind: 'batch_state_changed',
        batch_no: event.batch_no,
        run_id: event.run_id,
        at: event.at,
        payload: {
          status: event.status,
          message: event.message ?? '',
          ...(isPlainObject(event.payload) ? event.payload : {}),
        },
      };
    case 'step_finished':
      return {
        kind: 'step_finished',
        batch_no: event.batch_no,
        run_id: event.run_id,
        at: event.at,
        payload: {
          step_id: event.step_id,
          status: event.status,
          error_code: event.error_code,
          message: event.message ?? '',
          action_kind: event.action_kind ?? null,
        },
      };
    case 'run_started':
    case 'run_finished':
      return {
        kind: 'batch_list_changed',
        batch_no: event.batch_no,
        run_id: event.run_id,
        at: event.at,
        payload: {
          run_status: event.status,
          message: event.message ?? '',
        },
      };
    case 'confirmation_recorded':
      // 记了一条双人确认：页面要立刻更新「还差谁签的字」与提交按钮的
      // 禁用态——这是「确认回写」闭环在界面上的最后一环，不推就等于让
      // 医保办自己按 F5 刷新才看得到自己刚点的确认生效了。
      return {
        kind: 'confirmation_changed',
        batch_no: event.batch_no,
        run_id: event.run_id,
        at: event.at,
        payload: {
          status: event.status,
          message: event.message ?? '',
          ...(isPlainObject(event.payload) ? event.payload : {}),
        },
      };
    default:
      return null;
  }
}

/** 是不是普通对象（不是数组、不是 null）。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
