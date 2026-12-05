/**
 * 流程引擎④：每步超时上限 + PartialProgress（失败保留已完成轨迹）的单测。
 *
 * 覆盖七条线：
 *
 * 1. **超时是独立结局**——状态记 `timeout`、错误码 `step_timeout`，
 *    绝不是 `failed`；
 * 2. **超时后前 3 步轨迹仍可查**且都是 `done`，第 4 步是 `timeout`；
 * 3. **PartialProgress**——已完成步骤的轨迹与中间结果保留下来、随时可查；
 * 4. **失败步骤不吞掉前面步骤的结论**（抛错路径同样保留部分结果）；
 * 5. **故障注入**——某步抛错后运行整体 `failed` 且带固定错误码，
 *    状态与错误码都在固定词表内，不出现自由文本；
 * 6. **超时上限来自《流程定义》**——`timeout_secs` 决定预算，定义里
 *    每一步都有上限；
 * 7. **迟到的结果不写回**——超时后动作晚到的成功/失败都不改写已判定的结局。
 *
 * 源侧对应实现：`<工作流 crate>/src/schema.rs:86` 的 `Step.timeout_secs` +
 * `lib.rs:62` 的 `default_timeout_secs=300` + `error.rs:36-43` 的
 * `WorkflowError::StepTimeout { step_id, timeout_secs }`（稳定码
 * `step_timeout`）+ `error.rs:5-15` 的 `PartialProgress { step_index, trace }`
 * （注释原文「Trace entries for steps completed/skipped before the failure」）。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { loadWorkflowDefinition, type WorkflowDefinition } from '../../src/workflow/definition.ts';
import { ERROR_CODES, isKnownErrorCode } from '../../src/workflow/errors.ts';
import { STEP_STATUSES, WorkflowEngine, type EngineOptions } from '../../src/workflow/engine.ts';
import {
  createBusinessHandlers,
  type BusinessHandlerDeps,
  type StepHandlerRegistry,
} from '../../src/workflow/handlers.ts';
import { describePartialProgress } from '../../src/workflow/partial-progress.ts';
import { resolveStepTimeoutMs, runWithTimeout } from '../../src/workflow/timeout.ts';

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
  const root = mkdtempSync(join(tmpdir(), 'waiver-timeout-'));
  const batchDir = join(root, 'inbox', 'waiver', batchNo);
  mkdirSync(batchDir, { recursive: true });
  copyFileSync(
    join(PROJECT_ROOT, 'tests', 'samples', 'waiver_batch_sample.xlsx'),
    join(batchDir, 'waiver_batch_sample.xlsx'),
  );
  return root;
}

/**
 * 把某一步的超时上限改成 1 秒。
 *
 * 《流程定义》里的上限是业务值（120 秒、180 秒……），测试里没法真等那么久；
 * 这里只把**被测那一步**的上限压到 1 秒，再靠 `timeout_scale` 把等待
 * 压到几十毫秒——上限的来源仍然是《流程定义》，不是代码里的硬编码。
 */
function withTimeoutOf(stepId: string, secs: number): WorkflowDefinition {
  return {
    ...definition,
    steps: definition.steps.map((step) =>
      step.id === stepId ? { ...step, timeout_secs: secs } : step,
    ),
  };
}

function makeEngine(overrides: Partial<EngineOptions> = {}): WorkflowEngine {
  return new WorkflowEngine({
    definition,
    handlers: createBusinessHandlers(makeDeps()),
    // 1 秒的上限 × 0.05 = 50 毫秒：真等到点，但不用真等一秒。
    timeout_scale: 0.05,
    ...overrides,
  });
}

/**
 * 让前 3 步都真的跑完（done），并把第 4 步换成会挂住的动作。
 *
 * 院内侧收费行没取到时，第 3 步（减免复算）会被条件跳过——那就不是
 * 「前 3 步都 done」了。这里注入院内侧数据，让条件成立。
 *
 * 注意动作词表：第 4 步的 **步骤 id** 是 `diff_classify`，**动作 kind**
 * 是 `classify_diffs`——处理器按动作注册，测试里别把两者混了。
 */
function makeHandlers(
  options: { hang?: boolean; throwError?: Error } = {},
): StepHandlerRegistry {
  const business = createBusinessHandlers(makeDeps());
  const handlers = new Map(business);
  const bindEntities = business.get('bind_entities')!;
  handlers.set('bind_entities', async (ctx, step) => {
    const outcome = await bindEntities(ctx, step);
    // 模拟院内 HIS 只读视图取到了收费行 → 第 3 步条件成立
    ctx.state['his_charge_lines'] = [];
    return outcome;
  });
  handlers.set('classify_diffs', async () => {
    if (options.throwError) throw options.throwError;
    if (options.hang === false) return { status: 'done', output: null };
    // 永不结束的动作：靠超时上限把它打断
    await new Promise<void>(() => {});
    return { status: 'done', output: null };
  });
  assert.ok(handlers.has('classify_diffs'), '第 4 步的动作必须有处理器');
  return handlers;
}

/** 跑一遍完整流程，返回引擎、轨迹、摘要与统计。 */
async function runOnce(options: {
  handlers?: StepHandlerRegistry;
  definition?: WorkflowDefinition;
}): Promise<{
  engine: WorkflowEngine;
  traces: ReturnType<WorkflowEngine['listStepTraces']>;
  summary: ReturnType<WorkflowEngine['listRuns']>[number];
  stats: ReturnType<WorkflowEngine['stats']>;
}> {
  const root = makeInbox();
  try {
    const engine = new WorkflowEngine({
      definition: options.definition ?? definition,
      handlers: options.handlers ?? createBusinessHandlers(makeDeps()),
      timeout_scale: 0.05,
    });
    await engine.pollInbox(root);
    await engine.pollInbox(root);
    const summary = engine.listRuns()[0];
    return {
      engine,
      traces: engine.listStepTraces(summary.run_id),
      summary,
      stats: engine.stats(),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ *
 * 1. 超时是独立结局：timeout ≠ failed
 * ------------------------------------------------------------------ */

test('第 4 步超时：该步状态是 timeout、错误码是 step_timeout，绝不是 failed', async () => {
  const { traces, summary, stats } = await runOnce({
    handlers: makeHandlers(),
    definition: withTimeoutOf('diff_classify', 1),
  });

  const timedOut = traces.find((trace) => trace.step_id === 'diff_classify')!;
  assert.equal(timedOut.status, 'timeout', '超时的步骤状态必须是 timeout');
  assert.notEqual(timedOut.status, 'failed', '超时不得记为失败');
  assert.equal(timedOut.error_code, 'step_timeout', '超时必须带固定错误码');
  assert.ok(isKnownErrorCode(timedOut.error_code!), '错误码必须在固定词表内');
  assert.match(timedOut.error_message ?? '', /超时上限/);
  assert.match(timedOut.error_message ?? '', /不是失败/);

  // 状态词表里有 timeout，且没有自由文本状态
  assert.ok(STEP_STATUSES.includes('timeout'));
  for (const trace of traces) {
    assert.ok(STEP_STATUSES.includes(trace.status), `状态 ${trace.status} 不在固定词表内`);
  }

  // 统计：超时的步单独计数，不进 failed_count
  assert.equal(stats.timeout_count, 1);
  assert.equal(stats.failed_count, 0, '超时不计入失败数');
  assert.equal(stats.error_count, 1, '超时计入出错步骤数');
  assert.equal(stats.done_count, 3, '前 3 步都跑完了');
  assert.equal(stats.done_count + stats.skipped_count + stats.failed_count + stats.timeout_count, traces.length);

  // 运行整体判失败（没跑完），并指出停在哪一步
  assert.equal(summary.status, 'failed');
  assert.equal(summary.error_code, 'step_timeout');
  assert.equal(summary.timeout_step_id, 'diff_classify');
  assert.equal(summary.error_step_id, 'diff_classify');
  assert.equal(summary.failed_step_id, null, '超时不写进 failed_step_id');
});

/* ------------------------------------------------------------------ *
 * 2. 超时后前 3 步轨迹仍可查
 * ------------------------------------------------------------------ */

test('第 4 步超时后：前 3 步轨迹仍可查且都是 done，第 4 步是 timeout', async () => {
  const { traces } = await runOnce({
    handlers: makeHandlers(),
    definition: withTimeoutOf('diff_classify', 1),
  });

  assert.equal(traces.length, 4, '超时的步之后不得再往下跑');
  assert.deepEqual(
    traces.map((trace) => trace.step_id),
    ['catalog_check', 'entity_bind', 'waiver_recompute', 'diff_classify'],
    '轨迹顺序与《流程定义》一致',
  );
  assert.deepEqual(
    traces.slice(0, 3).map((trace) => trace.status),
    ['done', 'done', 'done'],
    '前 3 步必须是 done（一条都不许丢）',
  );
  assert.equal(traces[3].status, 'timeout');
  assert.deepEqual(
    traces.map((trace) => trace.seq),
    [1, 2, 3, 4],
  );
});

/* ------------------------------------------------------------------ *
 * 3. PartialProgress：已完成步骤的轨迹与中间结果保留可查
 * ------------------------------------------------------------------ */

test('PartialProgress：超时后已完成步骤的中间结果保留下来、可查', async () => {
  const { engine, summary } = await runOnce({
    handlers: makeHandlers(),
    definition: withTimeoutOf('diff_classify', 1),
  });

  const progress = engine.getPartialProgress(summary.run_id);
  assert.ok(progress, '超时的运行必须留下 PartialProgress');
  assert.equal(progress.run_id, summary.run_id);
  assert.equal(progress.batch_no, summary.batch_no);
  assert.equal(progress.step_index, 3, '停在哪一步（0 起始）');
  assert.equal(progress.step_id, 'diff_classify');
  assert.equal(progress.error_code, 'step_timeout');
  assert.equal(progress.completed_step_count, 3, '完成与跳过都算「已完成的部分」');

  // 轨迹保留：出错前的轨迹一条不丢
  assert.equal(progress.trace.length, 4);
  assert.deepEqual(
    progress.trace.slice(0, 3).map((trace) => trace.status),
    ['done', 'done', 'done'],
  );

  // 中间结果保留：已完成步骤写进上下文的产出还在
  const state = progress.state as Record<string, unknown>;
  assert.ok(state['catalog_snapshots'], '第 1 步的目录快照必须保留');
  assert.ok(state['entity_assessments'], '第 2 步的实体绑定结果必须保留');
  assert.equal((state['entity_assessments'] as unknown[]).length, 8, '绑定结果条数不变');
  assert.equal(
    state['classification'],
    undefined,
    '出错那一步的产出不算「已完成」，不得混进来',
  );

  // 读模型里查得到：引擎暴露的部分结果列表与单条查询一致
  const all = engine.listPartialProgress();
  assert.equal(all.length, 1);
  assert.equal(all[0].run_id, summary.run_id);

  // 中文说明要说清：停在哪一步、前面结果还在、能不能重投
  const described = describePartialProgress(progress);
  assert.match(described, /diff_classify/);
  assert.match(described, /保留/);
  assert.match(described, /可按同一批次原样重投/);
});

/* ------------------------------------------------------------------ *
 * 4. 失败步骤不吞掉前面步骤的结论
 * ------------------------------------------------------------------ */

test('某步抛错：前面步骤的结论同样保留（失败与超时共享 PartialProgress 语义）', async () => {
  const { engine, traces, summary } = await runOnce({
    handlers: makeHandlers({
      throwError: new Error('区域平台目录接口返回 500'),
    }),
  });

  assert.equal(traces.length, 4);
  assert.equal(traces[3].status, 'failed');
  assert.equal(traces[3].error_code, 'step_failed', '未归类的异常归到固定码 step_failed');

  const progress = engine.getPartialProgress(summary.run_id);
  assert.ok(progress);
  assert.equal(progress.step_index, 3);
  assert.equal(progress.error_code, 'step_failed');
  assert.match(progress.error_message ?? '', /区域平台目录接口返回 500/);
  assert.equal(progress.completed_step_count, 3);

  const state = progress.state as Record<string, unknown>;
  assert.ok(state['catalog_snapshots'], '前面步骤的结论不许被后面的失败吃掉');
  assert.ok(state['entity_assessments']);
});

/* ------------------------------------------------------------------ *
 * 5. 故障注入：固定错误码 + 无自由文本状态
 * ------------------------------------------------------------------ */

test('故障注入：运行整体 failed 且带固定错误码，状态与错误码都在词表内', async () => {
  const { traces, summary } = await runOnce({
    handlers: makeHandlers({
      throwError: new Error('院内收费行读取失败'),
    }),
  });

  assert.equal(summary.status, 'failed');
  assert.equal(summary.error_code, 'step_failed');
  assert.equal(summary.failed_step_id, 'diff_classify');
  assert.equal(summary.error_step_id, 'diff_classify');

  for (const trace of traces) {
    assert.ok(STEP_STATUSES.includes(trace.status), `状态 ${trace.status} 不在固定词表内`);
    if (trace.error_code !== null) {
      assert.ok(isKnownErrorCode(trace.error_code), `错误码 ${trace.error_code} 不在固定词表内`);
      assert.ok(
        ERROR_CODES.some((spec) => spec.code === trace.error_code),
        '错误码必须在词表里登记过',
      );
    }
  }
});

/* ------------------------------------------------------------------ *
 * 6. 超时上限来自《流程定义》
 * ------------------------------------------------------------------ */

test('每步的超时上限来自《流程定义》：预算 = timeout_secs × 1000 × 压缩倍数', () => {
  for (const step of definition.steps) {
    assert.ok(
      Number.isInteger(step.timeout_secs) && step.timeout_secs > 0,
      `步骤「${step.id}」必须声明正整数 timeout_secs`,
    );
    assert.equal(
      resolveStepTimeoutMs(step, { scale: 1 }),
      step.timeout_secs * 1000,
      '生产口径：秒 × 1000 就是毫秒预算',
    );
  }

  // 测试压缩：1 秒 × 0.05 = 50 毫秒
  assert.equal(resolveStepTimeoutMs({ timeout_secs: 1 }, { scale: 0.05 }), 50);
  // 预算至少 1 毫秒，不允许 0 预算（否则「还没开始就超时」）
  assert.equal(resolveStepTimeoutMs({ timeout_secs: 1 }, { scale: 0.0001 }), 1);
  // 上限没声明时用默认上限（源侧同名字段默认 300 秒）
  assert.equal(
    resolveStepTimeoutMs({ timeout_secs: undefined as unknown as number }, { default_timeout_secs: 300 }),
    300_000,
  );
});

test('runWithTimeout：预算内完成 → completed；超时 → timeout 且迟到结果被丢弃', async () => {
  const fast = await runWithTimeout(async () => '算完了', { timeout_ms: 1000 });
  assert.equal(fast.kind, 'completed');
  assert.equal(fast.kind === 'completed' ? fast.value : null, '算完了');

  const slow = await runWithTimeout(
    () => new Promise<string>((resolve) => setTimeout(() => resolve('迟到的结果'), 120)),
    { timeout_ms: 30 },
  );
  assert.equal(slow.kind, 'timeout');
  assert.equal(slow.kind === 'timeout' ? slow.timeout_ms : null, 30);
  assert.ok(slow.kind === 'timeout' && slow.elapsed_ms >= 0);
});

/* ------------------------------------------------------------------ *
 * 7. 迟到的结果不写回：已判定的结局不因慢一步的回调而改写
 * ------------------------------------------------------------------ */

test('超时后迟到的动作结果不写回轨迹：结局不被后来的回调改写', async () => {
  let lateResolve: (() => void) | null = null;
  const business = createBusinessHandlers(makeDeps());
  const handlers = new Map(business);
  const bindEntities = business.get('bind_entities')!;
  handlers.set('bind_entities', async (ctx, step) => {
    const outcome = await bindEntities(ctx, step);
    ctx.state['his_charge_lines'] = [];
    return outcome;
  });
  handlers.set('classify_diffs', async () => {
    await new Promise<void>((resolve) => {
      lateResolve = resolve;
    });
    return { status: 'done', output: { late: true } };
  });

  const { engine, summary, traces } = await runOnce({
    handlers,
    definition: withTimeoutOf('diff_classify', 1),
  });

  const timedOut = traces.find((trace) => trace.step_id === 'diff_classify')!;
  assert.equal(timedOut.status, 'timeout');

  // 动作迟到结束
  lateResolve?.();
  await new Promise((resolveWait) => setTimeout(resolveWait, 80));

  // 轨迹仍写 timeout：迟到的成功不把结局改写成 done
  const after = engine.listStepTraces(summary.run_id);
  const afterTrace = after.find((trace) => trace.step_id === 'diff_classify')!;
  assert.equal(afterTrace.status, 'timeout', '迟到的结果不得改写已判定的结局');
  assert.equal(afterTrace.error_code, 'step_timeout');
  assert.equal(engine.listRuns()[0].status, 'failed');

  // 只增不改：轨迹行数没有因为迟到回调而变多
  assert.equal(after.length, 4);
  assert.equal(traces.length, after.length);
});
