/**
 * 流程引擎③：条件跳过（跳过 ≠ 失败）的单测。
 *
 * 覆盖七条线：
 *
 * 1. **条件为假 → skipped**，绝不是 failed，且不带错误码；
 * 2. **跳过的步骤不计入错误统计**（引擎统计与运行摘要都不算它出错）；
 * 3. **跳过的步骤不阻断后续步骤**（后面该跑的照跑，运行整体 completed）；
 * 4. **跳过的步骤不调用处理器**（不适用的一步不该产生任何业务动作）；
 * 5. **条件成立时步骤照常执行**（条件是闸门，不是万能跳过）；
 * 6. **非法写法在定义期就被拒**（非法算子 / 必填步骤带条件 / 属性写法残缺）；
 * 7. **五种算子逐个求值** + **求值失败有固定错误码**。
 *
 * 源侧对应实现：`<工作流 crate>/src/schema.rs:81-84` 的 `Step.if_expr`
 * （注释原文「Step is skipped (not failed) if false」）+
 * `error.rs:28-30` / `:74` 的 `ConditionError` / `condition_evaluation_failed`。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  buildConditionContext,
  evaluateStepCondition,
  rollUpBatchVerdict,
} from '../../src/workflow/condition.ts';
import {
  CONDITION_OPERATORS,
  loadWorkflowDefinition,
  parseStepCondition,
  parseWorkflowDefinition,
  type StepCondition,
  type WorkflowDefinition,
} from '../../src/workflow/definition.ts';
import { WorkflowError } from '../../src/workflow/errors.ts';
import { STEP_STATUSES, WorkflowEngine } from '../../src/workflow/engine.ts';
import {
  createBusinessHandlers,
  type BusinessHandlerDeps,
  type StepHandlerRegistry,
} from '../../src/workflow/handlers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(HERE, '..', '..');

const { definition } = loadWorkflowDefinition(join(PROJECT_ROOT, 'config', 'waiver-flow.yaml'));

/** 互认目录解析器：版本对得上才给快照（对不上就是取不到，不拿当前版本代算）。 */
function makeDeps(): BusinessHandlerDeps {
  const snapshot = JSON.parse(
    readFileSync(join(PROJECT_ROOT, 'tests', 'samples', 'catalog-snapshot.json'), 'utf8'),
  );
  return {
    catalog: {
      resolve: (version: string) => (snapshot.version === version ? snapshot : null),
    },
  };
}

/** 造一个投递目录：inbox/waiver/<批次号>/<明细文件>。 */
function makeInbox(batchNo = '示例批次甲'): string {
  const root = mkdtempSync(join(tmpdir(), 'waiver-skip-'));
  const batchDir = join(root, 'inbox', 'waiver', batchNo);
  mkdirSync(batchDir, { recursive: true });
  copyFileSync(
    join(PROJECT_ROOT, 'tests', 'samples', 'waiver_batch_sample.xlsx'),
    join(batchDir, 'waiver_batch_sample.xlsx'),
  );
  return root;
}

function makeEngine(handlers?: StepHandlerRegistry): WorkflowEngine {
  return new WorkflowEngine({
    definition,
    handlers: handlers ?? createBusinessHandlers(makeDeps()),
  });
}

/** 跑一遍完整流程，返回轨迹与运行摘要。 */
async function runOnce(handlers?: StepHandlerRegistry): Promise<{
  traces: ReturnType<WorkflowEngine['listStepTraces']>;
  summary: ReturnType<WorkflowEngine['listRuns']>[number];
  stats: ReturnType<WorkflowEngine['stats']>;
}> {
  const root = makeInbox();
  try {
    const engine = makeEngine(handlers);
    await engine.pollInbox(root);
    await engine.pollInbox(root);
    const summary = engine.listRuns()[0];
    return {
      traces: engine.listStepTraces(summary.run_id),
      summary,
      stats: engine.stats(),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ *
 * 1. 条件为假 → skipped（不是 failed）
 * ------------------------------------------------------------------ */

test('条件不成立：该步状态是 skipped，绝不是 failed，也不带错误码', async () => {
  const { traces } = await runOnce();

  const skipped = traces.filter((trace) => trace.status === 'skipped');
  assert.ok(skipped.length > 0, '样例批次里至少一步该被条件跳过');

  for (const trace of skipped) {
    assert.notEqual(trace.status, 'failed', `步骤 ${trace.step_id} 不得记为失败`);
    assert.equal(trace.error_code, null, '跳过的步骤不带错误码');
    assert.ok(trace.condition_raw, '跳过的步骤必须带条件原文');
    assert.equal(trace.condition_result, false, '条件求值结果必须记为不成立');
    assert.match(trace.condition_reason ?? '', /不成立/);
    assert.match(trace.error_message ?? '', /跳过/);
  }

  // 院内侧收费行没取到 → 复算步跳过（这正是《流程定义》里写的那一步）
  const recompute = traces.find((trace) => trace.step_id === 'waiver_recompute')!;
  assert.equal(recompute.status, 'skipped');
  assert.equal(recompute.condition_raw, 'field_exists:his_charge_lines');
  assert.equal(recompute.condition_result, false);
  assert.equal(recompute.error_code, null);
  assert.match(recompute.error_message ?? '', /his_charge_lines/);
  assert.match(recompute.error_message ?? '', /不是失败/);

  // 状态词表里有 skipped，且没有自由文本状态
  assert.ok(STEP_STATUSES.includes('skipped'));
  for (const trace of traces) {
    assert.ok(STEP_STATUSES.includes(trace.status), `状态 ${trace.status} 不在固定词表内`);
  }
});

/* ------------------------------------------------------------------ *
 * 2. 跳过的步骤不计入错误统计
 * ------------------------------------------------------------------ */

test('跳过的步骤不计入错误统计：运行整体 completed，错误数为 0', async () => {
  const { traces, summary, stats } = await runOnce();

  assert.equal(summary.status, 'completed', '有步骤被跳过不等于运行失败');
  assert.equal(summary.error_code, null);
  assert.equal(summary.failed_step_id, null);
  assert.equal(summary.skipped_count, traces.filter((t) => t.status === 'skipped').length);
  assert.ok(summary.skipped_count > 0, '本轮确有被跳过的步骤');
  assert.deepEqual(
    summary.skipped_step_ids,
    traces.filter((t) => t.status === 'skipped').map((t) => t.step_id),
    '跳过的步骤逐条可指认',
  );

  // 引擎级统计：跳过的步骤只进 skipped_count，不进 failed_count / error_count
  assert.equal(stats.error_count, 0, '跳过的步骤不得计入错误数');
  assert.equal(stats.failed_count, 0);
  assert.equal(stats.skipped_count, summary.skipped_count);
  assert.equal(stats.done_count + stats.skipped_count + stats.failed_count, traces.length);
});

/* ------------------------------------------------------------------ *
 * 3. 跳过的步骤不阻断后续步骤
 * ------------------------------------------------------------------ */

test('跳过的步骤不阻断后续步骤：后面的步骤照跑，轨迹仍是 8 步', async () => {
  const { traces, summary } = await runOnce();

  assert.equal(traces.length, definition.steps.length, '跳过的步也要留一行轨迹');
  assert.deepEqual(
    traces.map((trace) => trace.step_id),
    definition.steps.map((step) => step.id),
    '轨迹顺序与《流程定义》一致',
  );

  // 被跳过的那一步之后，后续步骤必须照常执行
  const skippedIndex = traces.findIndex((trace) => trace.status === 'skipped');
  assert.ok(skippedIndex >= 0);
  for (const trace of traces.slice(skippedIndex + 1)) {
    assert.notEqual(trace.status, 'failed', `步骤 ${trace.step_id} 不得因前一步被跳过而失败`);
  }
  assert.equal(traces[traces.length - 1].step_id, 'archive');
  assert.equal(traces[traces.length - 1].status, 'done', '归档步必须跑到');
  assert.equal(summary.status, 'completed');
});

/* ------------------------------------------------------------------ *
 * 4. 跳过的步骤不调用处理器
 * ------------------------------------------------------------------ */

test('跳过的步骤不调用处理器：不适用的一步不产生任何业务动作', async () => {
  const called: string[] = [];
  const business = createBusinessHandlers(makeDeps());
  const spy: StepHandlerRegistry = new Map(
    [...business.entries()].map(([kind, handler]) => [
      kind,
      async (ctx, step) => {
        called.push(step.id);
        return handler(ctx, step);
      },
    ]),
  );

  const { traces } = await runOnce(spy);

  const skipped = traces.filter((trace) => trace.status === 'skipped');
  assert.ok(skipped.length > 0);
  for (const trace of skipped) {
    assert.equal(
      called.includes(trace.step_id),
      false,
      `步骤 ${trace.step_id} 被跳过了，不该调用它的处理器`,
    );
  }
  // 没被跳过的步骤确实调用了处理器（否则本条断言就没有对照意义）
  assert.ok(called.includes('catalog_check'));
  assert.ok(called.includes('diff_classify'));
});

/* ------------------------------------------------------------------ *
 * 5. 条件成立时步骤照常执行
 * ------------------------------------------------------------------ */

test('条件成立时步骤照常执行：闸门放行后复算步不再被跳过', async () => {
  const business = createBusinessHandlers(makeDeps());
  const bindEntities = business.get('bind_entities')!;
  const handlers: StepHandlerRegistry = new Map(business);
  handlers.set('bind_entities', async (ctx, step) => {
    const outcome = await bindEntities(ctx, step);
    // 模拟院内 HIS 只读视图取到了收费行
    ctx.state['his_charge_lines'] = [];
    return outcome;
  });

  const { traces } = await runOnce(handlers);

  const recompute = traces.find((trace) => trace.step_id === 'waiver_recompute')!;
  assert.equal(recompute.condition_result, true, '条件成立必须被记录');
  assert.equal(recompute.status, 'done');
  assert.match(recompute.condition_reason ?? '', /成立/);
});

/* ------------------------------------------------------------------ *
 * 6. 非法写法在定义期就被拒
 * ------------------------------------------------------------------ */

test('非法算子在定义期被拒：报 invalid_definition 并指名不变量', () => {
  assert.throws(
    () => parseStepCondition('rm -rf /', '步骤「x」'),
    (err: unknown) => {
      assert.ok(err instanceof WorkflowError);
      assert.equal(err.code, 'invalid_definition');
      assert.equal(err.details['invariant'], 'condition_operator_allowed');
      assert.equal(err.details['operator'], 'rm');
      return true;
    },
  );

  // 白名单外的算子一个都不许进
  for (const op of ['eval', 'exec', 'sql', 'matches']) {
    assert.throws(() => parseStepCondition(`${op}:x`, '步骤「x」'), /invalid_definition|不变量/);
  }
});

test('必填步骤不得带条件：报 required_step_not_skippable', () => {
  // 必填步骤带条件 = 这一步可能被跳过 = 这一步不是必填。定义期就拒掉。
  const yaml = [
    'name: 测试流程',
    'enabled: true',
    'trigger:',
    '  on: inbox_file',
    '  inbox: inbox/waiver',
    'steps:',
    '  - id: only_step',
    '    name: 唯一步骤',
    '    timeout_secs: 60',
    '    required: true',
    "    if: 'count_gt:0'",
    '    action:',
    '      kind: archive_batch',
  ].join('\n');

  assert.throws(
    () => parseWorkflowDefinition(yaml),
    (err: unknown) => {
      assert.ok(err instanceof WorkflowError);
      assert.equal(err.code, 'invalid_definition');
      assert.equal(err.details['invariant'], 'required_step_not_skippable');
      assert.equal(err.details['step_id'], 'only_step');
      return true;
    },
  );
});

test('条件写法残缺（batch_attr_eq 少了值 / 字段名含非法字符）在定义期被拒', () => {
  assert.throws(() => parseStepCondition('batch_attr_eq:confirm_ok', '步骤「x」'), /batch_attr_eq/);
  assert.throws(() => parseStepCondition('batch_attr_eq::true', '步骤「x」'), /batch_attr_eq/);
  assert.throws(() => parseStepCondition('field_exists:his-charge-lines', '步骤「x」'), /字段名/);
});

/* ------------------------------------------------------------------ *
 * 7. 五种算子逐个求值 + 求值失败有固定码
 * ------------------------------------------------------------------ */

test('五种算子逐个求值：口径与《流程定义》里写的一致', () => {
  const ctx = buildConditionContext({
    state: {
      his_charge_lines: [],
      classification: {
        tally: { consistent: 1, difference: 2, undetermined: 3, refuse: 0 },
        pending: [{}, {}, {}, {}, {}],
      },
      batch_attrs: { confirm_ok: true },
    },
    batch_no: '示例批次',
    encoding: 'gb18030',
    record_count: 6,
  });

  // ① 字段存在
  assert.equal(evaluateStepCondition(parseStepCondition('field_exists:his_charge_lines', 'x'), ctx).result, true);
  assert.equal(evaluateStepCondition(parseStepCondition('field_exists:his_charge_lines_absent', 'x'), ctx).result, false);

  // ② 结论等于某态（本批取最严重的一态：不可判定）
  assert.equal(ctx.verdict, 'undetermined');
  assert.equal(evaluateStepCondition(parseStepCondition('verdict_is:undetermined', 'x'), ctx).result, true);
  assert.equal(evaluateStepCondition(parseStepCondition('verdict_is:consistent', 'x'), ctx).result, false);

  // ③ 计数阈值（需人工处置 = 有差异 + 不可判定 = 5）
  assert.equal(ctx.pending_count, 5);
  assert.equal(evaluateStepCondition(parseStepCondition('count_gt:4', 'x'), ctx).result, true);
  assert.equal(evaluateStepCondition(parseStepCondition('count_gt:5', 'x'), ctx).result, false);
  assert.equal(evaluateStepCondition(parseStepCondition('count_lt:6', 'x'), ctx).result, true);
  assert.equal(evaluateStepCondition(parseStepCondition('count_lt:5', 'x'), ctx).result, false);

  // ④ 批次属性匹配
  assert.equal(evaluateStepCondition(parseStepCondition('batch_attr_eq:confirm_ok:true', 'x'), ctx).result, true);
  assert.equal(evaluateStepCondition(parseStepCondition('batch_attr_eq:confirm_ok:false', 'x'), ctx).result, false);

  // ⑤ 连接词
  const andCond = parseStepCondition('count_gt:4 and batch_attr_eq:confirm_ok:true', 'x');
  assert.equal(andCond.join, 'and');
  assert.equal(evaluateStepCondition(andCond, ctx).result, true);
  const orCond = parseStepCondition('count_gt:99 or field_exists:his_charge_lines', 'x');
  assert.equal(orCond.join, 'or');
  assert.equal(evaluateStepCondition(orCond, ctx).result, true);

  // 每个算子都要在白名单里，且求值结果都带中文说明
  for (const op of CONDITION_OPERATORS) {
    assert.ok(CONDITION_OPERATORS.includes(op));
  }
  const evaluation = evaluateStepCondition(andCond, ctx);
  assert.equal(evaluation.terms.length, 2);
  for (const term of evaluation.terms) {
    assert.ok(term.detail_zh.length > 0, '每一项都要有中文说明');
  }
  assert.match(evaluation.reason_zh, /成立/);
});

test('批次结论取最严重的一态：不可判定 > 有差异 > 命中第十九条 > 一致', () => {
  assert.equal(rollUpBatchVerdict({ consistent: 3, difference: 0, undetermined: 0, refuse: 0 }), 'consistent');
  assert.equal(rollUpBatchVerdict({ consistent: 0, difference: 0, undetermined: 0, refuse: 2 }), 'refuse');
  assert.equal(rollUpBatchVerdict({ consistent: 0, difference: 1, undetermined: 0, refuse: 2 }), 'difference');
  assert.equal(rollUpBatchVerdict({ consistent: 0, difference: 1, undetermined: 1, refuse: 2 }), 'undetermined');
  assert.equal(rollUpBatchVerdict(undefined), null, '没有归拢结果时结论未知，不是「一致」');
});

test('条件求值失败：报固定错误码 condition_evaluation_failed，不静默跳过', async () => {
  // 绕过 YAML 校验，直接构造一条操作数不合法的条件（相当于有人手改了内存里的定义）
  const badCondition: StepCondition = {
    raw: 'count_gt:不是数字',
    join: 'and',
    terms: [{ op: 'count_gt', operand: '不是数字' }],
  };
  const broken: WorkflowDefinition = {
    ...definition,
    steps: definition.steps.map((step) =>
      step.id === 'waiver_recompute' ? { ...step, if: badCondition } : step,
    ),
  };

  const root = makeInbox();
  try {
    const engine = new WorkflowEngine({
      definition: broken,
      handlers: createBusinessHandlers(makeDeps()),
    });
    await engine.pollInbox(root);
    const outcomes = await engine.pollInbox(root);
    assert.equal(outcomes[0].run_status, 'failed');

    const traces = engine.listStepTraces(outcomes[0].run_id!);
    const failed = traces.find((trace) => trace.status === 'failed')!;
    assert.equal(failed.step_id, 'waiver_recompute');
    assert.equal(failed.error_code, 'condition_evaluation_failed', '求值失败必须有固定错误码');
    assert.match(failed.error_message ?? '', /非负整数/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 8. 《流程定义》本身的条件步骤
 * ------------------------------------------------------------------ */

test('《互认减免核对流程定义》：四个步骤带条件，且都是「可跳过」的非必填步骤', () => {
  const conditional = definition.steps.filter((step) => step.if !== undefined);
  assert.ok(conditional.length >= 2, '流程定义里至少要有两步带条件');
  for (const step of conditional) {
    assert.equal(step.required, false, `步骤「${step.id}」带条件，就不该同时是必填步骤`);
    assert.ok(step.if!.terms.length > 0);
    for (const term of step.if!.terms) {
      assert.ok(
        CONDITION_OPERATORS.includes(term.op),
        `步骤「${step.id}」的条件用了白名单外的算子 ${term.op}`,
      );
    }
  }
  const ids = conditional.map((step) => step.id);
  assert.deepEqual(ids.sort(), ['human_confirm', 'idempotent_submit', 'receipt_verify', 'waiver_recompute']);
});
