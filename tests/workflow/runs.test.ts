/**
 * 流程引擎⑩：运行态读模型（keyset 分页 + 状态投影）的单测。
 *
 * 覆盖九条线：
 *
 * 1. **分页参数校验**——limit 越界（0 / 101 / 非数字）、游标不成对
 *    （只给 before 或只给 before_id）一律拒，且报的是**固定错误码**；
 * 2. **keyset 而非 offset**——翻页不重复、不漏行；批次新增后翻页同样
 *    不重复、不漏行（offset 在这里必错）；
 * 3. **状态投影**——status / current_step / trace / error_code 四样都在，
 *    trace 逐条对得上步骤；
 * 4. **空结果集**——返回空数组，不报错；
 * 5. **未知批次号**——404 + 固定错误码；
 * 6. **路径与方法**——路径不存在 404、方法不对 405；
 * 7. **两套来源对拍**——同一份样例走 SQLite 与内存两条路，页内容
 *    **逐字段相等**（换台机器跑列表就少一行是不能接受的）；
 * 8. **HTTP 端到端**——真起一个服务，用 fetch 打这三个端点；
 * 9. **单轮运行详情**——`GET /api/v1/runs/{id}` 给出这一轮的完整轨迹，
 *    运行号不存在给 404 + 固定码，两套来源逐字段相等。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createApiRouter } from '../../src/api/router.ts';
import { startApiServer } from '../../src/api/http-server.ts';
import { openStoreDatabase } from '../../src/store/schema.ts';
import { SqliteRunReadSource } from '../../src/store/run-read-source.ts';
import { SqliteRunStore } from '../../src/store/sqlite-store.ts';
import { WorkflowError } from '../../src/workflow/errors.ts';
import { InMemoryRunStore, type RunStore } from '../../src/workflow/engine.ts';
import {
  DEFAULT_RUN_LIMIT,
  getRunProjection,
  listBatchPage,
  listRunPage,
  MAX_RUN_LIMIT,
  parsePageQuery,
  RunStoreReadSource,
  type KeysetCursor,
  type RunReadSource,
} from '../../src/workflow/runs.ts';
import type { BatchState } from '../../src/workflow/batch-state.ts';
import type { ErrorCode } from '../../src/workflow/errors.ts';
import type { RunStatus, StepStatus } from '../../src/workflow/engine.ts';

/* ------------------------------------------------------------------ *
 * 样例数据
 * ------------------------------------------------------------------ */

interface RunFixture {
  run_id: string;
  batch_no: string;
  started_at: string;
  status?: RunStatus;
  error_code?: ErrorCode | null;
  batch_state?: BatchState | null;
  steps?: Array<{ step_id: string; status?: StepStatus; error_code?: ErrorCode | null }>;
}

/** 往任意运行存储里塞一轮运行（轨迹 + 运行事件 + 状态迁移事件）。 */
function seedRun(store: RunStore, fixture: RunFixture): void {
  const {
    run_id,
    batch_no,
    started_at,
    status = 'completed',
    error_code = null,
    batch_state = null,
    steps = [
      { step_id: 'catalog_check' },
      { step_id: 'entity_bind' },
      { step_id: 'waiver_recompute' },
    ],
  } = fixture;

  store.appendRunStart({
    run_id,
    batch_no,
    file_path: `/inbox/waiver/${batch_no}/waiver.xlsx`,
    started_at,
  });

  steps.forEach((step, index) => {
    store.appendStepTrace({
      seq: index + 1,
      run_id,
      batch_no,
      step_id: step.step_id,
      step_name: null,
      action_kind: 'check_catalog',
      status: step.status ?? 'done',
      condition_raw: null,
      condition_result: null,
      condition_reason: null,
      started_at,
      finished_at: started_at,
      duration_ms: 12,
      error_code: step.error_code ?? null,
      error_message: null,
      output: null,
    });
  });

  store.appendEvent({
    seq: 1,
    run_id,
    batch_no,
    at: started_at,
    kind: 'run_started',
    step_id: null,
    status: 'running',
    error_code: null,
    message: null,
  });
  if (batch_state !== null) {
    store.appendEvent({
      seq: 2,
      run_id,
      batch_no,
      at: started_at,
      kind: 'batch_state_changed',
      step_id: null,
      status: batch_state,
      error_code: null,
      message: null,
      payload: { from: null, to: batch_state, reason: null },
    });
  }
  store.appendEvent({
    seq: 3,
    run_id,
    batch_no,
    at: started_at,
    kind: 'run_finished',
    step_id: null,
    status,
    error_code,
    message: null,
  });
}

/** 五轮运行、两个批次，时间戳逐轮递增。 */
const FIVE_RUNS: RunFixture[] = [
  { run_id: 'run-0001', batch_no: '批次甲', started_at: '2026-01-02T01:00:00.000Z', batch_state: 'archived' },
  { run_id: 'run-0002', batch_no: '批次甲', started_at: '2026-01-02T02:00:00.000Z', batch_state: 'archived' },
  { run_id: 'run-0003', batch_no: '批次乙', started_at: '2026-01-02T03:00:00.000Z', batch_state: 'held' },
  { run_id: 'run-0004', batch_no: '批次乙', started_at: '2026-01-02T04:00:00.000Z', batch_state: 'held' },
  {
    run_id: 'run-0005',
    batch_no: '批次丙',
    started_at: '2026-01-02T05:00:00.000Z',
    status: 'failed',
    error_code: 'source_unreachable',
    batch_state: 'failed',
  },
];

/** 造内存来源（同时给出它背后的存储，便于追加数据）。 */
function memorySource(fixtures: RunFixture[] = []): { source: RunReadSource; store: InMemoryRunStore } {
  const store = new InMemoryRunStore();
  for (const fixture of fixtures) seedRun(store, fixture);
  return { source: new RunStoreReadSource(store), store };
}

/** 造 SQLite 来源（内存库，测试隔离）。 */
function sqliteSource(fixtures: RunFixture[] = []): {
  source: RunReadSource;
  store: SqliteRunStore;
  db: ReturnType<typeof openStoreDatabase>;
} {
  const db = openStoreDatabase(':memory:');
  const store = new SqliteRunStore(db, { operator: '医保办对账岗·测试经办人' });
  for (const fixture of fixtures) seedRun(store, fixture);
  return { source: new SqliteRunReadSource(db), store, db };
}

/* ------------------------------------------------------------------ *
 * 1. 分页参数校验
 * ------------------------------------------------------------------ */

test('分页参数：limit 越界一律拒（0 / 101 / 非数字 / 负数）', () => {
  for (const limit of ['0', '101', 'abc', '-1', '1.5']) {
    assert.throws(
      () => parsePageQuery({ limit }),
      (err: unknown) =>
        err instanceof WorkflowError &&
        err.code === 'invalid_pagination' &&
        err.details['reason'] === 'limit_out_of_range',
      `limit=${limit} 应当被拒`,
    );
  }
});

test('分页参数：limit 缺省取默认 20，两端边界（1 与 100）放行', () => {
  assert.equal(parsePageQuery({}).limit, DEFAULT_RUN_LIMIT);
  assert.equal(parsePageQuery({ limit: '1' }).limit, 1);
  assert.equal(parsePageQuery({ limit: String(MAX_RUN_LIMIT) }).limit, MAX_RUN_LIMIT);
});

test('分页参数：游标必须成对（只给 before 或只给 before_id 一律拒）', () => {
  assert.throws(
    () => parsePageQuery({ before: '2026-01-02T01:00:00.000Z' }),
    (err: unknown) =>
      err instanceof WorkflowError &&
      err.code === 'invalid_pagination' &&
      err.details['reason'] === 'cursor_not_paired',
  );
  assert.throws(
    () => parsePageQuery({ before_id: 'run-0001' }),
    (err: unknown) =>
      err instanceof WorkflowError &&
      err.code === 'invalid_pagination' &&
      err.details['reason'] === 'cursor_not_paired',
  );
  const query = parsePageQuery({
    before: '2026-01-02T01:00:00.000Z',
    before_id: 'run-0001',
  });
  assert.equal(query.cursor?.before_id, 'run-0001');
});

test('分页参数：游标时间戳解析不了也拒（不猜）', () => {
  assert.throws(
    () => parsePageQuery({ before: '不是时间', before_id: 'run-0001' }),
    (err: unknown) =>
      err instanceof WorkflowError &&
      err.code === 'invalid_pagination' &&
      err.details['reason'] === 'cursor_unparsable',
  );
});

/* ------------------------------------------------------------------ *
 * 2. keyset 分页
 * ------------------------------------------------------------------ */

test('keyset 分页：五轮运行翻三页，不重复不漏行', () => {
  const { source } = memorySource(FIVE_RUNS);
  const collected: string[] = [];
  let cursor: KeysetCursor | null = null;
  for (let guard = 0; guard < 10; guard += 1) {
    const page = listRunPage(source, { cursor, limit: 2 });
    collected.push(...page.items.map((run) => run.run_id));
    cursor = page.next;
    if (cursor === null) break;
  }
  assert.deepEqual(collected, ['run-0005', 'run-0004', 'run-0003', 'run-0002', 'run-0001']);
  assert.equal(new Set(collected).size, collected.length, '不得重复');
});

test('keyset 分页：批次新增后翻页，不重复不漏行（offset 在这里必错）', () => {
  const { source, store } = memorySource(FIVE_RUNS);
  const first = listRunPage(source, { cursor: null, limit: 2 });
  assert.deepEqual(first.items.map((run) => run.run_id), ['run-0005', 'run-0004']);
  assert.ok(first.next);

  // 结算日现场：翻页途中又进来一批新的。
  seedRun(store, {
    run_id: 'run-0006',
    batch_no: '批次丁',
    started_at: '2026-01-02T06:00:00.000Z',
    batch_state: 'running',
    status: 'running',
  });

  const second = listRunPage(source, { cursor: first.next, limit: 2 });
  assert.deepEqual(second.items.map((run) => run.run_id), ['run-0003', 'run-0002']);
  assert.equal(
    second.items.some((run) => run.run_id === 'run-0006'),
    false,
    '新来的批次比游标新，不该混进下一页（重复/错位）',
  );

  const third = listRunPage(source, { cursor: second.next, limit: 2 });
  assert.deepEqual(third.items.map((run) => run.run_id), ['run-0001']);
  assert.equal(third.next, null, '翻到底就没有下一页游标了');
});

test('keyset 分页：同一毫秒落两批也不重行（时间戳相同用行 id 兜底）', () => {
  const same = '2026-01-02T07:00:00.000Z';
  const { source } = memorySource([
    { run_id: 'run-a', batch_no: '批次甲', started_at: same },
    { run_id: 'run-b', batch_no: '批次甲', started_at: same },
    { run_id: 'run-c', batch_no: '批次甲', started_at: same },
  ]);
  const collected: string[] = [];
  let cursor: KeysetCursor | null = null;
  for (let guard = 0; guard < 10; guard += 1) {
    const page = listRunPage(source, { cursor, limit: 1 });
    collected.push(...page.items.map((run) => run.run_id));
    cursor = page.next;
    if (cursor === null) break;
  }
  assert.deepEqual(collected.sort(), ['run-a', 'run-b', 'run-c']);
  assert.equal(new Set(collected).size, 3, '同一毫秒的三行不得重行或漏行');
});

test('keyset 分页：批次列表也按 (最近活动时间, 批次号) 倒序切页', () => {
  const { source } = memorySource(FIVE_RUNS);
  const page = listBatchPage(source, { cursor: null, limit: 10 });
  assert.deepEqual(page.items.map((batch) => batch.batch_no), ['批次丙', '批次乙', '批次甲']);
  assert.equal(page.next, null, '三批一次放得下就没有下一页');
  assert.equal(page.items[0].run_count, 1);
  assert.equal(page.items[1].run_count, 2);
});

/* ------------------------------------------------------------------ *
 * 3. 状态投影
 * ------------------------------------------------------------------ */

test('状态投影：status / current_step / trace / error_code 四样都在', () => {
  const { source } = memorySource([
    {
      run_id: 'run-x',
      batch_no: '批次甲',
      started_at: '2026-01-02T08:00:00.000Z',
      status: 'failed',
      error_code: 'source_unreachable',
      batch_state: 'failed',
      steps: [
        { step_id: 'catalog_check', status: 'done' },
        { step_id: 'entity_bind', status: 'failed', error_code: 'source_unreachable' },
      ],
    },
  ]);
  const page = listRunPage(source, { cursor: null, limit: 10 });
  const run = page.items[0];
  assert.equal(run.status, 'failed');
  assert.equal(run.current_step, 'entity_bind', '当前步 = 最近一条轨迹的步骤');
  assert.equal(run.error_code, 'source_unreachable');
  assert.equal(run.trace.length, 2);
  assert.deepEqual(run.trace.map((step) => step.step_id), ['catalog_check', 'entity_bind']);
  assert.equal(run.trace[1].error_code, 'source_unreachable');
});

test('批次投影：状态取状态机迁移事件；没有事件才按运行状态兜底并标明来源', () => {
  const { source } = memorySource([
    { run_id: 'run-1', batch_no: '批次甲', started_at: '2026-01-02T09:00:00.000Z', batch_state: 'held' },
    { run_id: 'run-2', batch_no: '批次乙', started_at: '2026-01-02T09:30:00.000Z', status: 'running' },
  ]);
  const page = listBatchPage(source, { cursor: null, limit: 10 });
  const held = page.items.find((batch) => batch.batch_no === '批次甲');
  const fallback = page.items.find((batch) => batch.batch_no === '批次乙');
  assert.equal(held?.status, 'held');
  assert.equal(held?.state_source, 'batch_state_event');
  assert.equal(fallback?.status, 'running');
  assert.equal(fallback?.state_source, 'run_status_fallback', '兜底状态要标明是推出来的');
});

/* ------------------------------------------------------------------ *
 * 4–6. 读接口：空集 / 未知批次 / 路径与方法
 * ------------------------------------------------------------------ */

test('读接口：空结果集返回空数组，不报错', () => {
  const router = createApiRouter(memorySource().source);
  const response = router({ method: 'GET', path: '/api/v1/batches', query: {} });
  assert.equal(response.status, 200);
  const body = response.body as { batches: unknown[]; next: unknown };
  assert.deepEqual(body.batches, []);
  assert.equal(body.next, null);
});

test('读接口：未知批次号返回 404 + 固定错误码', () => {
  const router = createApiRouter(memorySource(FIVE_RUNS).source);
  const response = router({
    method: 'GET',
    path: '/api/v1/batches/不存在的批次/runs',
    query: {},
  });
  assert.equal(response.status, 404);
  const body = response.body as { error: { code: string; details: Record<string, unknown> } };
  assert.equal(body.error.code, 'batch_not_found');
  assert.equal(body.error.details['batch_no'], '不存在的批次');
});

test('读接口：路径不存在 404、方法不对 405', () => {
  const router = createApiRouter(memorySource().source);
  const notFound = router({ method: 'GET', path: '/api/v1/whatever', query: {} });
  assert.equal(notFound.status, 404);
  assert.equal((notFound.body as { error: { code: string } }).error.code, 'route_not_found');

  const wrongMethod = router({ method: 'POST', path: '/api/v1/batches', query: {} });
  assert.equal(wrongMethod.status, 405);
  assert.equal((wrongMethod.body as { error: { code: string } }).error.code, 'method_not_allowed');
  assert.equal(wrongMethod.headers['allow'], 'GET');
});

test('读接口：分页参数不合法返回 400 + 固定错误码', () => {
  const router = createApiRouter(memorySource(FIVE_RUNS).source);
  const response = router({ method: 'GET', path: '/api/v1/batches', query: { limit: '0' } });
  assert.equal(response.status, 400);
  assert.equal((response.body as { error: { code: string } }).error.code, 'invalid_pagination');
});

test('读接口：某批的运行历史只给这一批的（过滤在分页之前做）', () => {
  const router = createApiRouter(memorySource(FIVE_RUNS).source);
  const response = router({
    method: 'GET',
    path: '/api/v1/batches/批次甲/runs',
    query: { limit: '10' },
  });
  assert.equal(response.status, 200);
  const body = response.body as { runs: Array<{ run_id: string; batch_no: string }> };
  assert.equal(body.runs.length, 2);
  assert.ok(body.runs.every((run) => run.batch_no === '批次甲'));
});

/* ------------------------------------------------------------------ *
 * 4b. 单轮运行详情（详情抽屉）
 * ------------------------------------------------------------------ */

test('读接口：单轮运行详情给出这一轮的完整轨迹与错误码', () => {
  const router = createApiRouter(memorySource(FIVE_RUNS).source);
  const response = router({ method: 'GET', path: '/api/v1/runs/run-0005', query: {} });
  assert.equal(response.status, 200);
  const body = response.body as {
    run: {
      run_id: string;
      batch_no: string;
      status: string;
      current_step: string | null;
      error_code: string | null;
      trace: Array<{ step_id: string }>;
    };
  };
  assert.equal(body.run.run_id, 'run-0005');
  assert.equal(body.run.batch_no, '批次丙');
  assert.equal(body.run.status, 'failed');
  assert.equal(body.run.error_code, 'source_unreachable');
  assert.equal(body.run.trace.length, 3);
  assert.equal(body.run.current_step, 'waiver_recompute');
});

test('读接口：运行号不存在返回 404 + 固定错误码（details 指名查的是哪一轮）', () => {
  const router = createApiRouter(memorySource(FIVE_RUNS).source);
  const response = router({ method: 'GET', path: '/api/v1/runs/没有这一轮', query: {} });
  assert.equal(response.status, 404);
  const body = response.body as { error: { code: string; details: Record<string, unknown> } };
  assert.equal(body.error.code, 'run_not_found');
  assert.equal(body.error.details['run_id'], '没有这一轮');
});

test('读接口：单轮运行详情在 SQLite 与内存两套来源上逐字段相等', () => {
  const memory = memorySource(FIVE_RUNS);
  const sqlite = sqliteSource(FIVE_RUNS);
  const memoryRun = getRunProjection(memory.source, 'run-0004');
  const sqliteRun = getRunProjection(sqlite.source, 'run-0004');
  assert.deepEqual(sqliteRun, memoryRun, '单轮详情必须逐字段相等');
  assert.equal(memoryRun?.run_id, 'run-0004');
  assert.equal(getRunProjection(memory.source, '不存在的轮次'), null);
  sqlite.db.close();
});

/* ------------------------------------------------------------------ *
 * 7. 两套来源对拍
 * ------------------------------------------------------------------ */

test('两套来源对拍：同一份样例走 SQLite 与内存，页内容逐字段相等', () => {
  const memory = memorySource(FIVE_RUNS);
  const sqlite = sqliteSource(FIVE_RUNS);

  const memoryRuns = listRunPage(memory.source, { cursor: null, limit: 2 });
  const sqliteRuns = listRunPage(sqlite.source, { cursor: null, limit: 2 });
  assert.deepEqual(sqliteRuns, memoryRuns, '运行页必须逐字段相等');

  const memoryBatches = listBatchPage(memory.source, { cursor: null, limit: 2 });
  const sqliteBatches = listBatchPage(sqlite.source, { cursor: null, limit: 2 });
  assert.deepEqual(sqliteBatches, memoryBatches, '批次页必须逐字段相等');

  // 第二页也要相等（游标由第一页给出，两边口径一致）。
  const memoryPage2 = listRunPage(memory.source, { cursor: memoryRuns.next, limit: 2 });
  const sqlitePage2 = listRunPage(sqlite.source, { cursor: sqliteRuns.next, limit: 2 });
  assert.deepEqual(sqlitePage2, memoryPage2);

  sqlite.db.close();
});

/* ------------------------------------------------------------------ *
 * 8. HTTP 端到端
 * ------------------------------------------------------------------ */

test('HTTP 端到端：真起服务，三个端点都按规范返回 JSON', async () => {
  const { source } = sqliteSource(FIVE_RUNS);
  const running = await startApiServer({ source, port: 0 });
  try {
    const batches = await fetch(`${running.url}/api/v1/batches?limit=2`);
    assert.equal(batches.status, 200);
    const body = (await batches.json()) as { batches: unknown[]; next: { before_id: string } };
    assert.equal(body.batches.length, 2);
    // 批次列表的游标是 (最近活动时间, 批次号)——不是运行号。
    assert.equal(body.next.before_id, '批次乙');

    const runs = await fetch(`${running.url}/api/v1/batches/${encodeURIComponent('批次乙')}/runs`);
    assert.equal(runs.status, 200);
    const runBody = (await runs.json()) as { runs: Array<{ run_id: string }> };
    assert.deepEqual(runBody.runs.map((run) => run.run_id), ['run-0004', 'run-0003']);

    const one = await fetch(`${running.url}/api/v1/runs/run-0004`);
    assert.equal(one.status, 200);
    const oneBody = (await one.json()) as { run: { run_id: string; trace: unknown[] } };
    assert.equal(oneBody.run.run_id, 'run-0004');
    assert.equal(oneBody.run.trace.length, 3);

    const bad = await fetch(`${running.url}/api/v1/batches?limit=101`);
    assert.equal(bad.status, 400);
    const badBody = (await bad.json()) as { error: { code: string } };
    assert.equal(badBody.error.code, 'invalid_pagination');

    const missing = await fetch(`${running.url}/api/v1/batches/${encodeURIComponent('没有这批')}/runs`);
    assert.equal(missing.status, 404);
    const missingBody = (await missing.json()) as { error: { code: string } };
    assert.equal(missingBody.error.code, 'batch_not_found');

    const missingRun = await fetch(`${running.url}/api/v1/runs/没有这一轮`);
    assert.equal(missingRun.status, 404);
    const missingRunBody = (await missingRun.json()) as { error: { code: string } };
    assert.equal(missingRunBody.error.code, 'run_not_found');
  } finally {
    await running.close();
  }
});
