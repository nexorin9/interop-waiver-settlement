/**
 * 流程引擎④：每步超时上限与超时中断。
 *
 * 一句话：**这一步到点没做完，就按超时结束，不许无限等，也不许把它算成
 * 「失败」以外的任何东西**。
 *
 * 为什么单独成文件：超时上限是**声明式**的——每一步的上限写在
 * `config/waiver-flow.yaml` 的 `timeout_secs` 里，不写在代码里。
 * 改上限改 YAML，不改代码；代码只负责「按上限计时，到点中断」。
 *
 * 源产品对应实现：
 *
 * - `<工作流 crate>/src/schema.rs:86` 的 `Step.timeout_secs`
 *   （注释原文「Maximum seconds this step may run before timing out」）；
 * - `<工作流 crate>/src/lib.rs:61-69` 的 `WorkflowConfig::default_timeout_secs`
 *   （默认 300 秒，步骤没声明时兜底）；
 * - `<工作流 crate>/src/error.rs:36-43` 的 `WorkflowError::StepTimeout
 *   { step_id, timeout_secs }` 与 `:76` 的稳定码 `step_timeout`
 *   （诊断信息在 Display 里，分类码稳定可读）。
 *
 * 保留的形状：**超时是独立的一类结局**（步骤状态 `timeout`），不与
 * `failed` 混为一谈——「这一步没算完」与「这一步算崩了」对医保办是
 * 两种不同的处置：前者可以原样重投，后者要先查数据。
 *
 * 改写的地方：源侧用 tokio 的 `timeout` 包装 future；本侧是单进程
 * Node，用 `Promise.race` + 定时器实现同一语义，并额外保证：
 *
 * - 计时器一定被清掉（不留在事件循环里吊着进程）；
 * - 超时后**迟到的成功或失败都不再写回轨迹**——已经判定的结局不因
 *   慢一步的回调而改写（轨迹只增不改，结论也不许被后来的数据推翻）。
 *
 * 注意（JS 的硬限制）：超时只能让引擎**不再等**这一步，无法真正中断
 * 已经跑起来的业务动作（JS 没有可中断的 Promise）。因此引擎在超时后
 * 立刻结束本次运行，迟到的动作结果一律丢弃；已落库的轨迹与中间结果
 * 不受影响。
 */
import { DEFAULT_TIMEOUT_SECS, type StepDefinition } from './definition.ts';

/** 超时策略。 */
export interface StepTimeoutPolicy {
  /** 步骤没有声明 `timeout_secs` 时的兜底上限（秒）。默认 300。 */
  default_timeout_secs?: number;
  /**
   * 时间压缩倍数（**仅供测试**）：把「秒」换算成「毫秒」时乘的系数。
   * 生产恒为 1；测试用 0.05 之类的小数把 1 秒的等待压到几十毫秒，
   * 免得每个用例都真等一秒。
   */
  scale?: number;
}

/**
 * 这一步的超时预算（毫秒）。
 *
 * 上限来自《流程定义》的 `timeout_secs`；步骤没声明就用默认上限。
 * 预算至少 1 毫秒——0 预算会让「还没开始就已经超时」这种时序抖动
 * 把正常步骤判超时。
 */
export function resolveStepTimeoutMs(
  step: Pick<StepDefinition, 'timeout_secs'>,
  policy: StepTimeoutPolicy = {},
): number {
  const fallback = policy.default_timeout_secs ?? DEFAULT_TIMEOUT_SECS;
  const seconds =
    typeof step.timeout_secs === 'number' && Number.isFinite(step.timeout_secs) && step.timeout_secs > 0
      ? step.timeout_secs
      : fallback;
  const scale = policy.scale ?? 1;
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return Math.max(1, Math.round(seconds * 1000 * safeScale));
}

/** 超时结局的内部哨兵（与业务返回值区分开）。 */
const TIMEOUT_SENTINEL = Symbol('step_timeout');

export type TimeoutOutcome<T> =
  | { kind: 'completed'; value: T }
  | {
      kind: 'timeout';
      /** 生效的超时预算（毫秒）。 */
      timeout_ms: number;
      /** 从开始到判定超时的实际耗时（毫秒）。 */
      elapsed_ms: number;
    };

/**
 * 跑一个动作，超时即中断等待。
 *
 * - 动作在预算内结束 → `completed`；
 * - 动作到点还没结束 → `timeout`，**动作的迟到结果一律丢弃**；
 * - 动作抛错 → 原样抛给调用方（由引擎归到固定错误码）。
 */
export async function runWithTimeout<T>(
  fn: () => T | Promise<T>,
  options: { timeout_ms: number; now?: () => number },
): Promise<TimeoutOutcome<T>> {
  const clock = options.now ?? Date.now;
  const started = clock();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), options.timeout_ms);
    // 计时器不该吊住进程（CLI 跑完就得退出）。
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
  });

  // 工作 promise 单独兜一层：超时后它若迟到抛错，不许变成
  // unhandledRejection 把常驻进程带走。
  const work = Promise.resolve().then(fn);
  work.catch(() => undefined);

  try {
    const result = await Promise.race([work, timeoutPromise]);
    if (result === TIMEOUT_SENTINEL) {
      return {
        kind: 'timeout',
        timeout_ms: options.timeout_ms,
        elapsed_ms: Math.max(0, clock() - started),
      };
    }
    return { kind: 'completed', value: result };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
