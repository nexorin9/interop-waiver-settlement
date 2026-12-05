/**
 * 流程引擎②：事件触发（投递目录监听）+ 顺序执行器 的单测。
 *
 * 覆盖六条线：
 *
 * 1. **触发匹配**——从《流程定义》里取出投递目录与文件匹配规则；非
 *    `inbox_file` 触发不监听目录；
 * 2. **文件落地完成信号**——文件大小连续两次未变才算落稳；还在写就
 *    不触发（否则会读到半张表）；
 * 3. **端到端**——投一个批次文件进去，跑出 8 步轨迹，顺序与
 *    `config/waiver-flow.yaml` 一致，每步都有起止时间与固定状态；
 * 4. **同批不并行**——同一批次已有未完成运行时，重复投递不启动第二个
 *    运行，且「触发次数」与「执行次数」可区分（重复投递留痕）；
 * 5. **失败即停**——某步失败后不再往下跑，但已完成的步的轨迹一条不丢；
 * 6. **只增不改**——运行存储的接口面上只有追加方法。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import type { ActionKind } from '../../src/workflow/definition.ts';
import { loadWorkflowDefinition } from '../../src/workflow/definition.ts';
import { WorkflowError } from '../../src/workflow/errors.ts';
import {
  InMemoryRunStore,
  RUN_EVENT_KINDS,
  STEP_STATUSES,
  WorkflowEngine,
  type EngineOptions,
  type InboxCandidate,
  type RunEvent,
  type StepTrace,
} from '../../src/workflow/engine.ts';
import {
  createBusinessHandlers,
  type BusinessHandlerDeps,
  type StepHandler,
  type StepHandlerRegistry,
} from '../../src/workflow/handlers.ts';
import { InboxScanner, globToRegExp } from '../../src/workflow/inbox.ts';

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
  const root = mkdtempSync(join(tmpdir(), 'waiver-engine-'));
  const batchDir = join(root, 'inbox', 'waiver', batchNo);
  mkdirSync(batchDir, { recursive: true });
  copyFileSync(
    join(PROJECT_ROOT, 'tests', 'samples', 'waiver_batch_sample.xlsx'),
    join(batchDir, 'waiver_batch_sample.xlsx'),
  );
  return root;
}

function makeEngine(overrides: Partial<EngineOptions> = {}): WorkflowEngine {
  return new WorkflowEngine({
    definition,
    handlers: createBusinessHandlers(makeDeps()),
    ...overrides,
  });
}

/** 等到条件成立（带超时，避免测试挂死）。 */
async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待条件成立超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/* ------------------------------------------------------------------ *
 * 1. 触发匹配
 * ------------------------------------------------------------------ */

test('触发匹配：从《流程定义》取出投递目录与文件匹配规则', () => {
  const engine = makeEngine();
  const match = engine.matchTrigger('/srv/settlement');
  assert.ok(match, 'inbox_file 触发必须能解析出投递目录');
  assert.equal(match.pattern, '*.xlsx');
  assert.equal(match.inbox_dir, join('/srv/settlement', 'inbox', 'waiver'));

  // 非 inbox_file 触发不监听目录
  const manualEngine = makeEngine({
    definition: { ...definition, trigger: { on: 'manual', by: 'cli' } },
  });
  assert.equal(manualEngine.matchTrigger('/srv/settlement'), null);
});

test('文件名匹配规则只认 * 与 ?，其余按字面量', () => {
  assert.ok(globToRegExp('*.xlsx').test('明细.xlsx'));
  assert.equal(globToRegExp('*.xlsx').test('明细.csv'), false);
  assert.ok(globToRegExp('waiver_?.xlsx').test('waiver_1.xlsx'));
  assert.equal(globToRegExp('waiver_?.xlsx').test('waiver_12.xlsx'), false);
});

/* ------------------------------------------------------------------ *
 * 2. 文件落地完成信号
 * ------------------------------------------------------------------ */

test('文件落地完成信号：大小稳住才算落稳，还在写就不触发', () => {
  const root = mkdtempSync(join(tmpdir(), 'waiver-inbox-'));
  try {
    const inbox = join(root, 'inbox', 'waiver');
    const batchDir = join(inbox, '示例批次丙');
    mkdirSync(batchDir, { recursive: true });
    const file = join(batchDir, '明细.xlsx');
    writeFileSync(file, '前半段');

    const scanner = new InboxScanner(inbox, '*.xlsx');

    const first = scanner.scan();
    assert.equal(first.length, 1);
    assert.equal(first[0].stable, false, '刚落的文件还没稳住');

    // 文件还在写：大小变了，依然不算落稳
    appendFileSync(file, '后半段');
    const second = scanner.scan();
    assert.equal(second[0].stable, false, '大小还在变，不得触发');
    assert.ok(second[0].size_bytes > first[0].size_bytes);

    // 不再变化 → 落稳
    const third = scanner.scan();
    assert.equal(third[0].stable, true);
    assert.equal(third[0].batch_no, '示例批次丙');
    assert.equal(third[0].file_name, '明细.xlsx');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 3. 端到端：落一个批次文件 → 一次运行 → 8 步轨迹
 * ------------------------------------------------------------------ */

test('投一个批次文件进去：跑出 8 步轨迹，顺序与《流程定义》一致', async () => {
  const root = makeInbox();
  try {
    const engine = makeEngine();

    // 第一轮：文件刚落盘，还没稳住 → 不触发
    const first = await engine.pollInbox(root);
    assert.equal(first.length, 1);
    assert.equal(first[0].outcome, 'not_ready');
    assert.equal(engine.listRuns().length, 0, '没落稳不得启动运行');

    // 第二轮：落稳了 → 触发一次运行
    const second = await engine.pollInbox(root);
    assert.equal(second[0].outcome, 'executed');
    assert.equal(second[0].run_status, 'completed');

    const runs = engine.listRuns();
    assert.equal(runs.length, 1);
    assert.equal(runs[0].batch_no, '示例批次甲');
    assert.equal(runs[0].step_count, 8);

    const traces = engine.listStepTraces(runs[0].run_id);
    assert.equal(traces.length, 8);
    assert.deepEqual(
      traces.map((trace) => trace.step_id),
      definition.steps.map((step) => step.id),
      '轨迹顺序必须与《流程定义》一致',
    );
    assert.deepEqual(traces.map((trace) => trace.seq), [1, 2, 3, 4, 5, 6, 7, 8]);

    for (const trace of traces) {
      assert.ok(STEP_STATUSES.includes(trace.status), `状态 ${trace.status} 不在固定词表内`);
      assert.notEqual(trace.status, 'failed', `步骤 ${trace.step_id} 不该失败`);
      assert.ok(trace.started_at && trace.finished_at, '每步都要有起止时间');
      assert.ok(trace.duration_ms >= 0);
      assert.equal(trace.error_code, null);
      assert.ok(trace.run_id === runs[0].run_id);
    }

    // 目录核对那步真的取到了目录版本
    const catalogTrace = traces.find((trace) => trace.step_id === 'catalog_check')!;
    const catalogOutput = catalogTrace.output as { versions: string[] };
    assert.deepEqual(catalogOutput.versions, ['CAT-EX-A']);

    // 差异分类那步真的走了判定内核：四态分布之和 = 条目数
    const classifyTrace = traces.find((trace) => trace.step_id === 'diff_classify')!;
    const classifyOutput = classifyTrace.output as {
      total: number;
      tally: Record<string, number>;
      pending_count: number;
    };
    assert.equal(classifyOutput.total, 8);
    const summed = Object.values(classifyOutput.tally).reduce((a, b) => a + b, 0);
    assert.equal(summed, 8, '四态分布之和必须等于条目数');
    assert.equal(
      classifyOutput.pending_count,
      classifyOutput.tally['difference'] + classifyOutput.tally['undetermined'],
      '需人工处置 = 有差异 + 不可判定',
    );

    // 归档那步产出了归档摘要
    const archiveTrace = traces.find((trace) => trace.step_id === 'archive')!;
    const archiveOutput = archiveTrace.output as { batch_no: string; record_count: number };
    assert.equal(archiveOutput.batch_no, '示例批次甲');
    assert.equal(archiveOutput.record_count, 8);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('事件流：run_started → 每步开始与结束各一条 → run_finished', async () => {
  const root = makeInbox();
  try {
    const engine = makeEngine();
    await engine.pollInbox(root);
    const outcomes = await engine.pollInbox(root);
    const runId = outcomes[0].run_id!;

    const events = engine.listEvents(runId);
    assert.ok(events.length > 0);
    for (const event of events) {
      assert.ok(RUN_EVENT_KINDS.includes(event.kind), `事件类型 ${event.kind} 不在固定词表内`);
    }
    assert.equal(events[0].kind, 'run_started');
    assert.equal(events[events.length - 1].kind, 'run_finished');
    assert.equal(events.filter((event) => event.kind === 'step_started').length, 8);
    assert.equal(events.filter((event) => event.kind === 'step_finished').length, 8);

    // 顺序推进：下一步的开始事件必须在上一步的结束事件之后
    const started = events.filter((event) => event.kind === 'step_started');
    const finished = events.filter((event) => event.kind === 'step_finished');
    for (let i = 0; i < started.length; i += 1) {
      assert.ok(started[i].seq < finished[i].seq, '步骤开始事件必须早于其结束事件');
      if (i > 0) assert.ok(finished[i - 1].seq < started[i].seq, '上一步没走完不得进下一步');
      assert.equal(started[i].step_id, finished[i].step_id);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 4. 同批不并行
 * ------------------------------------------------------------------ */

test('同批重复投递不启动第二个运行，且触发次数与执行次数可区分', async () => {
  const root = makeInbox();
  try {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    // 用会等待闸门的处理器，把第一个运行吊在半路
    const slow: StepHandlerRegistry = new Map<ActionKind, StepHandler>(
      definition.steps.map((step) => [
        step.action.kind,
        async (_ctx, current) => {
          if (current.id === 'catalog_check') await gate;
          return { status: 'done', output: null };
        },
      ]),
    );
    const engine = makeEngine({ handlers: slow });

    await engine.pollInbox(root); // 未落稳
    const running = engine.pollInbox(root); // 启动运行，卡在第一步
    await waitUntil(() => engine.stats().active_batches === 1);

    const duplicated = await engine.pollInbox(root);
    assert.equal(duplicated[0].outcome, 'deduplicated', '同批已有未完成运行，不得再起一个');
    assert.equal(duplicated[0].run_id, engine.listRuns()[0].run_id);

    release();
    const finished = await running;
    assert.equal(finished[0].outcome, 'executed');
    assert.equal(finished[0].run_status, 'completed');

    // 运行只跑了一次，轨迹只有一份
    assert.equal(engine.listRuns().length, 1);
    assert.equal(engine.listStepTraces(engine.listRuns()[0].run_id).length, 8);

    const stats = engine.stats();
    assert.equal(stats.execution_count, 1);
    assert.equal(stats.deduplicated_count, 1);
    assert.equal(stats.trigger_count, 2, '触发次数 = 真触发 1 次 + 被去重 1 次');

    // 去重必须留痕：事件流里有 trigger_deduplicated
    const events = engine.listEvents(engine.listRuns()[0].run_id);
    const dedupEvents = events.filter((event) => event.kind === 'trigger_deduplicated');
    assert.equal(dedupEvents.length, 1);
    assert.match(dedupEvents[0].message ?? '', /已有未完成的运行/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 5. 失败即停
 * ------------------------------------------------------------------ */

test('某步失败即停：失败步带固定错误码，前面的轨迹一条不丢', async () => {
  const root = makeInbox();
  try {
    const handlers = new Map(createBusinessHandlers(makeDeps()));
    // 复算步带条件 `field_exists:his_charge_lines`：院内侧没取到时这一步会被
    // 条件跳过（不是失败）。要让它真的跑到处理器上，得先让院内侧数据到位。
    const bindEntities = handlers.get('bind_entities')!;
    handlers.set('bind_entities', async (ctx, step) => {
      const outcome = await bindEntities(ctx, step);
      ctx.state['his_charge_lines'] = [];
      return outcome;
    });
    handlers.set('recompute_waiver', () => {
      throw new WorkflowError('source_unreachable', '院内侧取数不可达');
    });
    const engine = makeEngine({ handlers });

    await engine.pollInbox(root);
    const outcomes = await engine.pollInbox(root);
    assert.equal(outcomes[0].outcome, 'executed');
    assert.equal(outcomes[0].run_status, 'failed');
    assert.equal(outcomes[0].error_code, 'source_unreachable');

    const traces = engine.listStepTraces(outcomes[0].run_id!);
    assert.equal(traces.length, 3, '失败后不得再往下跑');
    assert.equal(traces[0].status, 'done');
    assert.equal(traces[1].status, 'done');
    assert.equal(traces[2].status, 'failed');
    assert.equal(traces[2].error_code, 'source_unreachable');
    assert.match(traces[2].error_message ?? '', /院内侧取数不可达/);

    const summary = engine.listRuns()[0];
    assert.equal(summary.status, 'failed');
    assert.equal(summary.failed_step_id, 'waiver_recompute');
    assert.equal(summary.error_code, 'source_unreachable');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('动作没有接入处理器 → 固定错误码 action_not_implemented，不静默跳过', async () => {
  const root = makeInbox();
  try {
    const business = createBusinessHandlers(makeDeps());
    const handlers = new Map<ActionKind, StepHandler>([
      ['check_catalog', business.get('check_catalog')!],
    ]);
    const engine = makeEngine({ handlers });

    await engine.pollInbox(root);
    const outcomes = await engine.pollInbox(root);
    const traces = engine.listStepTraces(outcomes[0].run_id!);
    assert.equal(traces[1].status, 'failed');
    assert.equal(traces[1].error_code, 'action_not_implemented');
    assert.match(traces[1].error_message ?? '', /bind_entities/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('互认目录版本取不到 → 该步失败并指名缺哪个版本（不拿当前版本代算）', async () => {
  const root = makeInbox();
  try {
    const engine = makeEngine({
      handlers: createBusinessHandlers({ catalog: { resolve: () => null } }),
    });
    await engine.pollInbox(root);
    const outcomes = await engine.pollInbox(root);
    const traces = engine.listStepTraces(outcomes[0].run_id!);
    assert.equal(traces[0].status, 'failed');
    assert.equal(traces[0].error_code, 'catalog_not_found');
    assert.match(traces[0].error_message ?? '', /CAT-EX-A/);
    assert.equal(traces.length, 1, '第一步失败后不得再往下跑');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('并发上限：超出上限按 capacity_exceeded 拒绝', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow: StepHandlerRegistry = new Map<ActionKind, StepHandler>(
    definition.steps.map((step) => [
      step.action.kind,
      async (_ctx, current) => {
        if (current.id === 'catalog_check') await gate;
        return { status: 'done', output: null };
      },
    ]),
  );
  const engine = makeEngine({ handlers: slow, max_concurrent_runs: 1 });

  const candidate = (batchNo: string): InboxCandidate => ({
    batch_no: batchNo,
    // 用真实批次文件：取数要成功，运行才会走到处理器上被闸门吊住。
    file_path: join(PROJECT_ROOT, 'tests', 'samples', 'waiver_batch_sample.xlsx'),
    file_name: `${batchNo}.xlsx`,
    size_bytes: 1024,
    stable: true,
    sibling_files: 0,
  });

  const first = engine.trigger(candidate('示例批次丁'));
  await waitUntil(() => engine.stats().active_batches === 1);

  const second = await engine.trigger(candidate('示例批次戊'));
  assert.equal(second.outcome, 'rejected');
  assert.equal(second.error_code, 'capacity_exceeded');

  release();
  const firstOutcome = await first;
  assert.equal(firstOutcome.outcome, 'executed');
  assert.equal(engine.stats().rejected_count, 1);
});

/* ------------------------------------------------------------------ *
 * 6. 只增不改
 * ------------------------------------------------------------------ */

test('运行存储只有追加方法：轨迹与事件只增不改', () => {
  const store = new InMemoryRunStore();
  const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(store));
  assert.ok(methods.includes('appendRunStart'));
  assert.ok(methods.includes('appendStepTrace'));
  assert.ok(methods.includes('appendEvent'));
  for (const forbidden of ['update', 'delete', 'updateStepTrace', 'deleteStepTrace', 'remove']) {
    assert.equal(methods.includes(forbidden), false, `存储不应暴露 ${forbidden}`);
  }

  const trace: StepTrace = {
    seq: 1,
    run_id: 'run-0001',
    batch_no: '示例批次己',
    step_id: 'catalog_check',
    step_name: '目录版本核对',
    action_kind: 'check_catalog',
    status: 'done',
    condition_raw: null,
    condition_result: null,
    condition_reason: null,
    started_at: '2026-01-01T00:00:00.000Z',
    finished_at: '2026-01-01T00:00:01.000Z',
    duration_ms: 1000,
    error_code: null,
    error_message: null,
    output: null,
  };
  store.appendRunStart({
    run_id: 'run-0001',
    batch_no: '示例批次己',
    file_path: '/tmp/x.xlsx',
    started_at: '2026-01-01T00:00:00.000Z',
  });
  store.appendStepTrace(trace);
  const stored = store.listStepTraces('run-0001');
  assert.equal(stored.length, 1);
  assert.ok(Object.isFrozen(stored[0]), '落库的轨迹行不得被就地改写');

  const event: RunEvent = {
    seq: 1,
    run_id: 'run-0001',
    batch_no: '示例批次己',
    at: '2026-01-01T00:00:00.000Z',
    kind: 'run_started',
    step_id: null,
    status: 'running',
    error_code: null,
    message: null,
  };
  store.appendEvent(event);
  assert.equal(store.listEvents('run-0001').length, 1);
});

test('八步动作都有对应处理器（动作 → 处理器映射完整）', () => {
  const handlers = createBusinessHandlers(makeDeps());
  for (const step of definition.steps) {
    assert.ok(handlers.has(step.action.kind), `动作 ${step.action.kind} 没有处理器`);
  }
  assert.equal(handlers.size, definition.steps.length);
});
