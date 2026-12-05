/**
 * 步骤条件表达式求值（流程引擎③ · 条件跳过）。
 *
 * 一句话原则：**条件为假 = 这一步不适用，不是这一步出错**。
 *
 * 源侧对应实现：`<工作流 crate>/src/schema.rs:81-84` 的 `Step.if_expr`
 * 字段，注释原文「evalexpr condition. Step is skipped (not failed) if false」；
 * 运行时求值失败对应 `error.rs:28-30` 的 `WorkflowError::ConditionError`，
 * 稳定分类码 `condition_evaluation_failed`（`error.rs:74`）。失败保留已完成
 * 轨迹对应 `error.rs:10-15` 的 `PartialProgress`（注释原文「Trace entries for
 * steps completed/skipped before the failure」——**跳过与完成并列**，不是失败）。
 *
 * 保留的形状：
 *
 * - **条件写在步骤定义里**（`if` 字段），代码不硬编码分支；
 * - **算子有限**：只有 `field_exists` / `verdict_is` / `count_gt` / `count_lt` /
 *   `batch_attr_eq` 五种，白名单外的写法在**定义期**就被拒（见
 *   `definition.ts` 的 `condition_operator_allowed` 不变量）；
 * - **求值失败有固定码**：`condition_evaluation_failed`，不落自由文本。
 *
 * 改写的地方：源侧用任意表达式（evalexpr）求值，本侧换成**有限算子集**——
 * 结算批次上跑任意表达式没有必要，也危险（一个写错的表达式能把整批结算
 * 带偏，且没人能从轨迹里看出它当时算的是什么）。
 *
 * 五个算子的院内口径（与 `definition.ts` 的算子注释逐条对应）：
 *
 * | 算子 | 含义 | 取值来源 |
 * |---|---|---|
 * | `field_exists:字段名` | 批次上下文里有这个字段（且值不为 null） | 前序步骤累积的产出（`ctx.state`） |
 * | `verdict_is:结论态` | **本批结论**等于该态 | 差异分类步骤归拢出的批次级结论 |
 * | `count_gt:N` / `count_lt:N` | **需人工处置条目数**（有差异 + 不可判定）大于 / 小于 N | 差异分类步骤的归拢结果 |
 * | `batch_attr_eq:键:值` | 批次属性匹配 | 批次属性表（流程属性 + 内置属性） |
 *
 * 「本批结论」怎么归拢：取本批条目里**最严重**的一态（严重度沿用
 * `rules/verdict.ts` 的 `VERDICT_SEVERITY`：不可判定 > 有差异 > 命中第十九条 >
 * 一致）。有一条判不了，整批就不能按「一致」往下走——宁可让批次停在
 * 「有差异 / 不可判定」这条人工线上，也不要让一条判不了的行被平均掉。
 */
import { VERDICT_LABELS, VERDICT_SEVERITY, type Verdict } from '../rules/verdict.ts';
import type { ConditionOperator, ConditionTerm, StepCondition } from './definition.ts';
import { WorkflowError } from './errors.ts';

/* ------------------------------------------------------------------ *
 * 上下文
 * ------------------------------------------------------------------ */

/** 求值所需的批次上下文（结构化，与处理器解耦）。 */
export interface ConditionContext {
  /** 批次上下文里的字段：前序步骤累积的产出。 */
  fields: Record<string, unknown>;
  /** 批次属性：流程属性（`ctx.state['batch_attrs']`）+ 内置属性。 */
  attrs: Record<string, string | number | boolean>;
  /** 本批结论（最严重的一态）；差异分类还没跑时为 null（结论未知）。 */
  verdict: Verdict | null;
  /** 需人工处置条目数（有差异 + 不可判定）。 */
  pending_count: number;
  /** 条目总数。 */
  record_count: number;
}

/** 求值上下文的数据来源（处理器上下文的结构化子集）。 */
export interface ConditionSource {
  state: Record<string, unknown>;
  batch_no: string;
  encoding: string;
  record_count: number;
}

/* ------------------------------------------------------------------ *
 * 求值结果
 * ------------------------------------------------------------------ */

/** 单个条件项的求值结果。 */
export interface ConditionTermResult {
  op: ConditionOperator;
  operand: string;
  /** 这一项是否成立。 */
  ok: boolean;
  /** 给人看的中文说明（成立与不成立都写清楚）。 */
  detail_zh: string;
}

/** 整条条件的求值结果。 */
export interface ConditionEvaluation {
  /** 条件原文。 */
  raw: string;
  join: 'and' | 'or';
  /** 整条条件是否成立。 */
  result: boolean;
  /** 逐项求值明细。 */
  terms: ConditionTermResult[];
  /** 给人看的中文说明：成立说为什么成立，不成立说为什么跳过。 */
  reason_zh: string;
}

/* ------------------------------------------------------------------ *
 * 上下文构造
 * ------------------------------------------------------------------ */

/** 差异分类步骤留在上下文里的归拢结果（结构化读取，不依赖处理器内部类型）。 */
interface ClassificationView {
  tally?: Record<string, number>;
  pending?: unknown[];
}

function readClassification(state: Record<string, unknown>): ClassificationView | null {
  const raw = state['classification'];
  if (typeof raw !== 'object' || raw === null) return null;
  return raw as ClassificationView;
}

/**
 * 本批结论 = 本批条目里最严重的一态。
 *
 * 严重度沿用 `VERDICT_SEVERITY`（不可判定 3 > 有差异 2 > 命中第十九条 1 >
 * 一致 0）。没有任何条目时返回 null——**不是**「一致」。
 */
export function rollUpBatchVerdict(tally: Record<string, number> | undefined): Verdict | null {
  if (!tally) return null;
  let worst: Verdict | null = null;
  for (const verdict of Object.keys(VERDICT_LABELS) as Verdict[]) {
    const count = tally[verdict];
    if (typeof count === 'number' && count > 0) {
      if (worst === null || VERDICT_SEVERITY[verdict] > VERDICT_SEVERITY[worst]) worst = verdict;
    }
  }
  return worst;
}

/**
 * 从运行上下文构造求值上下文。
 *
 * 批次属性 = 流程属性（`ctx.state['batch_attrs']`）+ 内置属性
 * （批次号 / 实际编码 / 条目数 / 本批结论 / 需人工处置条目数）。
 */
export function buildConditionContext(source: ConditionSource): ConditionContext {
  const state = source.state ?? {};
  const rawAttrs = state['batch_attrs'];
  const attrs: Record<string, string | number | boolean> = {};
  if (typeof rawAttrs === 'object' && rawAttrs !== null) {
    for (const [key, value] of Object.entries(rawAttrs as Record<string, unknown>)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        attrs[key] = value;
      }
    }
  }

  const classification = readClassification(state);
  const verdict = rollUpBatchVerdict(classification?.tally);
  const pendingCount = Array.isArray(classification?.pending)
    ? classification!.pending!.length
    : 0;

  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(state)) {
    if (key === 'batch_attrs') continue;
    fields[key] = value;
  }

  attrs['batch_no'] = source.batch_no;
  attrs['encoding'] = source.encoding;
  attrs['record_count'] = source.record_count;
  attrs['pending_count'] = pendingCount;
  attrs['verdict'] = verdict ?? 'unknown';

  return {
    fields,
    attrs,
    verdict,
    pending_count: pendingCount,
    record_count: source.record_count,
  };
}

/* ------------------------------------------------------------------ *
 * 算子求值
 * ------------------------------------------------------------------ */

/** 求值失败一律报固定码 `condition_evaluation_failed`，不落自由文本状态。 */
function conditionError(detail_zh: string, extra: Record<string, unknown> = {}): WorkflowError {
  return new WorkflowError('condition_evaluation_failed', detail_zh, extra);
}

function parseThreshold(operand: string, op: string): number {
  if (!/^\d+$/.test(operand.trim())) {
    throw conditionError(`条件算子 ${op} 的阈值「${operand}」必须是非负整数`, { operand, op });
  }
  return Number.parseInt(operand.trim(), 10);
}

function parseAttrPair(operand: string): { key: string; value: string } {
  const sep = operand.indexOf(':');
  if (sep <= 0 || sep === operand.length - 1) {
    throw conditionError(`条件算子 batch_attr_eq 的操作数「${operand}」必须是「键:值」形式`, {
      operand,
    });
  }
  return { key: operand.slice(0, sep).trim(), value: operand.slice(sep + 1).trim() };
}

/** 字段「存在」：键在，且值不是 null / undefined（空数组算存在——取到了但没有行）。 */
function fieldExists(ctx: ConditionContext, operand: string): boolean {
  if (operand.trim() === '') {
    throw conditionError('条件算子 field_exists 的操作数不能为空', { operand });
  }
  const key = operand.trim();
  if (Object.prototype.hasOwnProperty.call(ctx.fields, key)) {
    const value = ctx.fields[key];
    if (value !== null && value !== undefined) return true;
  }
  return Object.prototype.hasOwnProperty.call(ctx.attrs, key);
}

function evaluateTerm(term: ConditionTerm, ctx: ConditionContext): ConditionTermResult {
  switch (term.op) {
    case 'field_exists': {
      const ok = fieldExists(ctx, term.operand);
      return {
        op: term.op,
        operand: term.operand,
        ok,
        detail_zh: ok
          ? `批次上下文里有字段「${term.operand.trim()}」`
          : `批次上下文里没有字段「${term.operand.trim()}」`,
      };
    }
    case 'verdict_is': {
      if (!Object.prototype.hasOwnProperty.call(VERDICT_LABELS, term.operand)) {
        throw conditionError(`条件算子 verdict_is 的结论态「${term.operand}」不在四态词表内`, {
          operand: term.operand,
        });
      }
      const label = VERDICT_LABELS[term.operand as Verdict];
      const ok = ctx.verdict !== null && ctx.verdict === term.operand;
      return {
        op: term.op,
        operand: term.operand,
        ok,
        detail_zh:
          ctx.verdict === null
            ? `本批结论还没归拢（差异分类尚未执行），无法判断是否等于「${label}」`
            : ok
              ? `本批结论是「${label}」`
              : `本批结论是「${VERDICT_LABELS[ctx.verdict]}」，不是「${label}」`,
      };
    }
    case 'count_gt':
    case 'count_lt': {
      const threshold = parseThreshold(term.operand, term.op);
      const count = ctx.pending_count;
      const ok = term.op === 'count_gt' ? count > threshold : count < threshold;
      return {
        op: term.op,
        operand: term.operand,
        ok,
        detail_zh: `需人工处置条目数 ${count} ${term.op === 'count_gt' ? '>' : '<'} 阈值 ${threshold}`,
      };
    }
    case 'batch_attr_eq': {
      const { key, value } = parseAttrPair(term.operand);
      const actual = Object.prototype.hasOwnProperty.call(ctx.attrs, key)
        ? ctx.attrs[key]
        : undefined;
      const ok = actual !== undefined && String(actual) === value;
      return {
        op: term.op,
        operand: term.operand,
        ok,
        detail_zh:
          actual === undefined
            ? `批次属性「${key}」不存在`
            : `批次属性「${key}」当前值「${String(actual)}」，与条件「${value}」${ok ? '一致' : '不一致'}`,
      };
    }
    default: {
      // 白名单外的算子理论上在定义期就被拒；这里是运行期兜底。
      throw conditionError(`条件算子「${String(term.op)}」不在白名单内`, { operator: String(term.op) });
    }
  }
}

/**
 * 求值一条步骤条件。
 *
 * - 多项用 `and` / `or` 连接（连接词在定义期已限定为这两种）；
 * - 求值失败抛 `WorkflowError('condition_evaluation_failed')`——**不**把
 *   求值失败当成「条件为假」而静默跳过，那会把「条件写错了」藏起来。
 */
export function evaluateStepCondition(
  condition: StepCondition,
  ctx: ConditionContext,
): ConditionEvaluation {
  const terms = condition.terms.map((term) => evaluateTerm(term, ctx));
  const result =
    condition.join === 'or'
      ? terms.some((item) => item.ok)
      : terms.every((item) => item.ok);

  const joined = terms.map((item) => item.detail_zh).join('；');
  const reason_zh = result
    ? `按《流程定义》条件「${condition.raw}」成立（${joined}），本步执行`
    : `按《流程定义》条件「${condition.raw}」不成立（${joined}），本步跳过（不是失败）`;

  return { raw: condition.raw, join: condition.join, result, terms, reason_zh };
}
