/**
 * 流程引擎⑤：步骤轨迹只增不改（数据库层约束 + 应用层双保险）的单测。
 *
 * 覆盖六条线：
 *
 * 1. **建表与触发器就位**——`runs` / `step_traces` / `audit` 三张表 + 四个
 *    BEFORE UPDATE / BEFORE DELETE 触发器；
 * 2. **数据库层拒绝改与删**——对 `step_traces` 与 `audit` 各发一条 UPDATE 与
 *    一条 DELETE，全部被拒绝，**原行不变**；
 * 3. **应用层双保险**——写入层的方法名里没有 update / delete / remove 之类；
 * 4. **留痕三件套**——步骤轨迹与审计行都记操作人、时间与**凭据来源变量名**，
 *    且**不含凭据值**（值写进日志等于把密钥抄进会被备份的库）；
 * 5. **迁移幂等**——同一个库反复打开不重建表、不重挂触发器；
 * 6. **端到端**——引擎用 SQLite 存储跑完一轮八步，轨迹真的落库，落库之后
 *    依然改不动、删不掉。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
  APPEND_ONLY_MARK,
  MIGRATIONS,
  STEP_STATUS_VOCABULARY,
  applyMigrations,
  listTables,
  listTriggers,
  openStoreDatabase,
} from '../../src/store/schema.ts';
import { SqliteRunStore } from '../../src/store/sqlite-store.ts';
import { CREDENTIAL_ENV_VARS, containsCredentialValue } from '../../src/store/credentials.ts';
import { loadWorkflowDefinition } from '../../src/workflow/definition.ts';
import { STEP_STATUSES, WorkflowEngine } from '../../src/workflow/engine.ts';
import { createBusinessHandlers } from '../../src/workflow/handlers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(HERE, '..', '..');

const { definition } = loadWorkflowDefinition(join(PROJECT_ROOT, 'config', 'waiver-flow.yaml'));

/** 造一条可用的运行存储 + 库句柄（内存库，测试隔离）。 */
function makeStore(operator = '医保办对账岗·测试经办人') {
  const db = openStoreDatabase(':memory:');
  const store = new SqliteRunStore(db, { operator, now: () => new Date('2026-01-02T03:04:05.000Z') });
  return { db, store };
}

function sampleTrace(overrides: Record<string, unknown> = {}) {
  return {
    seq: 1,
    run_id: 'run-0001',
    batch_no: '示例批次己',
    step_id: 'submit_settlement',
    step_name: '幂等提交',
    action_kind: 'submit_settlement' as const,
    status: 'done' as const,
    condition_raw: null,
    condition_result: null,
    condition_reason: null,
    started_at: '2026-01-01T00:00:00.000Z',
    finished_at: '2026-01-01T00:00:01.000Z',
    duration_ms: 1000,
    error_code: null,
    error_message: null,
    output: { receipt_no: '脱敏回执-0001' },
    ...overrides,
  };
}

function sampleEvent(overrides: Record<string, unknown> = {}) {
  return {
    seq: 1,
    run_id: 'run-0001',
    batch_no: '示例批次己',
    at: '2026-01-01T00:00:00.000Z',
    kind: 'run_started' as const,
    step_id: null,
    status: 'running',
    error_code: null,
    message: '运行开始',
    ...overrides,
  };
}

/** 库文件被清掉之后重建，避免临时目录残留。 */
function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/* ------------------------------------------------------------------ *
 * 1. 建表与触发器
 * ------------------------------------------------------------------ */

test('建库：三张表与四个只增不改触发器就位', () => {
  const db = openStoreDatabase(':memory:');
  const tables = listTables(db);
  for (const table of ['audit', 'runs', 'schema_migrations', 'step_traces']) {
    assert.ok(tables.includes(table), `缺表 ${table}`);
  }

  const triggers = listTriggers(db);
  assert.deepEqual(triggers, [
    'audit_no_delete',
    'audit_no_update',
    'step_traces_no_delete',
    'step_traces_no_update',
  ]);
  db.close();
});

test('步骤状态词表：存储层与流程引擎一致（两处不许各写一套）', () => {
  assert.deepEqual([...STEP_STATUS_VOCABULARY], [...STEP_STATUSES]);
});

/* ------------------------------------------------------------------ *
 * 2. 数据库层拒绝改与删
 * ------------------------------------------------------------------ */

test('步骤轨迹：UPDATE 被数据库层拒绝，原行一字未变', () => {
  const { db, store } = makeStore();
  store.appendRunStart({
    run_id: 'run-0001',
    batch_no: '示例批次己',
    file_path: '/tmp/x.xlsx',
    started_at: '2026-01-01T00:00:00.000Z',
  });
  store.appendStepTrace(sampleTrace());

  const before = db.prepare('SELECT * FROM step_traces').all();
  assert.equal(before.length, 1);

  assert.throws(
    () => db.prepare("UPDATE step_traces SET status = 'failed', error_message = '改过了'").run(),
    (err: Error) => {
      assert.match(err.message, new RegExp(APPEND_ONLY_MARK));
      assert.match(err.message, /step_traces/);
      return true;
    },
  );

  const after = db.prepare('SELECT * FROM step_traces').all();
  assert.equal(after.length, 1);
  assert.deepEqual(after[0], before[0], '被拒绝的 UPDATE 不得改动原行');
  db.close();
});

test('步骤轨迹：DELETE 被数据库层拒绝，原行还在', () => {
  const { db, store } = makeStore();
  store.appendStepTrace(sampleTrace());

  assert.throws(
    () => db.prepare('DELETE FROM step_traces').run(),
    (err: Error) => {
      assert.match(err.message, new RegExp(APPEND_ONLY_MARK));
      return true;
    },
  );

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM step_traces').get()!.n, 1);
  db.close();
});

test('审计表：UPDATE 与 DELETE 均被数据库层拒绝，原行未变', () => {
  const { db, store } = makeStore();
  store.appendEvent(sampleEvent());
  const before = db.prepare('SELECT * FROM audit').all();
  assert.equal(before.length, 1);

  assert.throws(
    () => db.prepare("UPDATE audit SET message = '改过了'").run(),
    (err: Error) => {
      assert.match(err.message, new RegExp(APPEND_ONLY_MARK));
      return true;
    },
  );
  assert.throws(
    () => db.prepare('DELETE FROM audit').run(),
    (err: Error) => {
      assert.match(err.message, new RegExp(APPEND_ONLY_MARK));
      return true;
    },
  );

  const after = db.prepare('SELECT * FROM audit').all();
  assert.deepEqual(after[0], before[0], '被拒绝的改与删都不得改动原行');
  db.close();
});

test('拒绝理由是固定串：每次被挡下来的错误消息一致，便于排查', () => {
  const { db, store } = makeStore();
  store.appendStepTrace(sampleTrace());

  const messages: string[] = [];
  for (const sql of [
    "UPDATE step_traces SET status = 'failed'",
    "UPDATE step_traces SET operator = '别人'",
    'DELETE FROM step_traces',
  ]) {
    try {
      db.prepare(sql).run();
      assert.fail(`这条语句本该被拒：${sql}`);
    } catch (err) {
      messages.push((err as Error).message);
    }
  }
  assert.equal(new Set(messages).size, 1, '三次拒绝的理由应当是同一句');
  assert.match(messages[0], new RegExp(APPEND_ONLY_MARK));
  db.close();
});

/* ------------------------------------------------------------------ *
 * 3. 应用层双保险
 * ------------------------------------------------------------------ */

test('应用层双保险：写入层只有 append 方法，没有改写与删除接口', () => {
  const { db, store } = makeStore();
  const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(store));
  for (const required of ['appendRunStart', 'appendStepTrace', 'appendEvent']) {
    assert.ok(methods.includes(required), `写入层应有 ${required}`);
  }
  for (const forbidden of [
    'update',
    'delete',
    'remove',
    'patch',
    'mutate',
    'updateStepTrace',
    'deleteStepTrace',
    'truncate',
  ]) {
    assert.equal(methods.includes(forbidden), false, `写入层不应暴露 ${forbidden}`);
  }
  db.close();
});

/* ------------------------------------------------------------------ *
 * 4. 留痕三件套（操作人 / 时间 / 凭据来源变量名）
 * ------------------------------------------------------------------ */

test('步骤轨迹记操作人、时间与凭据来源变量名，且不含凭据值', () => {
  const secret = 'zz-region-token-9f3a2b';
  const previous = process.env.REGIONAL_PLATFORM_TOKEN;
  process.env.REGIONAL_PLATFORM_TOKEN = secret;
  try {
    const { db, store } = makeStore('医保办对账岗·张三');
    store.appendStepTrace(sampleTrace());

    const row = db.prepare('SELECT * FROM step_traces').get() as Record<string, unknown>;
    assert.equal(row.operator, '医保办对账岗·张三');
    assert.equal(row.credential_source, 'REGIONAL_PLATFORM_TOKEN', '只记变量名');
    assert.equal(row.recorded_at, '2026-01-02T03:04:05.000Z');
    assert.ok(typeof row.started_at === 'string' && row.started_at.length > 0, '步骤时间也要留');

    const wholeRow = JSON.stringify(row);
    assert.equal(containsCredentialValue(wholeRow), false, '库里不得出现凭据值');
    assert.equal(wholeRow.includes(secret), false);
  } finally {
    if (previous === undefined) delete process.env.REGIONAL_PLATFORM_TOKEN;
    else process.env.REGIONAL_PLATFORM_TOKEN = previous;
  }
});

test('审计行记操作人与凭据来源变量名；消息里混进凭据值会被抹掉', () => {
  const secret = 'zz-his-token-4c8d1e';
  const previous = process.env.HIS_TOKEN;
  process.env.HIS_TOKEN = secret;
  try {
    const { db, store } = makeStore('财务科结算岗·李四');
    store.appendEvent(
      sampleEvent({
        kind: 'step_finished' as const,
        step_id: 'submit_settlement',
        action_kind: 'submit_settlement',
        message: `回执异常，令牌 ${secret} 失效`,
      }),
    );

    const row = db.prepare('SELECT * FROM audit').get() as Record<string, unknown>;
    assert.equal(row.operator, '财务科结算岗·李四');
    assert.equal(row.action_kind, 'submit_settlement');
    assert.equal(row.credential_source, 'REGIONAL_PLATFORM_TOKEN', '只记变量名');
    assert.equal(row.at, '2026-01-01T00:00:00.000Z');
    assert.equal(row.recorded_at, '2026-01-02T03:04:05.000Z');
    assert.equal(String(row.message).includes(secret), false, '凭据值不得进库');
    assert.match(String(row.message), /\*\*\*/, '被抹掉的片段留固定占位');
  } finally {
    if (previous === undefined) delete process.env.HIS_TOKEN;
    else process.env.HIS_TOKEN = previous;
  }
});

test('运行级事件不碰凭据：凭据来源写 none（不是留空）', () => {
  const { db, store } = makeStore();
  store.appendEvent(sampleEvent());
  const row = db.prepare('SELECT * FROM audit').get() as Record<string, unknown>;
  assert.equal(row.credential_source, 'none');
  assert.equal(row.action_kind, null);
  db.close();
});

test('凭据变量名清单与产品实际用到的环境变量一致（不写凭据值）', () => {
  for (const name of CREDENTIAL_ENV_VARS) {
    assert.match(name, /^[A-Z][A-Z0-9_]*$/, '凭据来源只能是环境变量名');
  }
  assert.ok(CREDENTIAL_ENV_VARS.includes('REGIONAL_PLATFORM_TOKEN'));
  assert.ok(CREDENTIAL_ENV_VARS.includes('HIS_TOKEN'));
});

/* ------------------------------------------------------------------ *
 * 5. 迁移幂等
 * ------------------------------------------------------------------ */

test('迁移幂等：重复执行不重建表、不重挂触发器', () => {
  const db = new DatabaseSync(':memory:');
  const first = applyMigrations(db);
  assert.deepEqual(first, MIGRATIONS.map((m) => m.version));

  const second = applyMigrations(db);
  assert.deepEqual(second, [], '已执行的迁移不得重跑');

  const versions = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
  assert.equal(versions.length, MIGRATIONS.length);
  assert.equal(listTriggers(db).length, 4, '触发器不得被重复挂上');
  db.close();
});

test('文件库：同一个库反复打开，轨迹一直在且依旧改不动', () => {
  const root = tempDir('waiver-store-');
  try {
    const dbPath = join(root, 'nested', 'waiver.db');
    const first = openStoreDatabase(dbPath);
    const store = new SqliteRunStore(first, { operator: '医保办对账岗·王五' });
    store.appendStepTrace(sampleTrace());
    first.close();

    const second = openStoreDatabase(dbPath);
    const rows = second.prepare('SELECT * FROM step_traces').all();
    assert.equal(rows.length, 1, '关库重开后轨迹还在');
    assert.throws(
      () => second.prepare('DELETE FROM step_traces').run(),
      (err: Error) => {
        assert.match(err.message, new RegExp(APPEND_ONLY_MARK));
        return true;
      },
    );
    second.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 6. 端到端：引擎跑一轮八步，轨迹落库且改不动
 * ------------------------------------------------------------------ */

test('端到端：引擎用只增不改的存储跑完一轮，轨迹落库并留痕', async () => {
  const root = tempDir('waiver-store-e2e-');
  try {
    const batchDir = join(root, 'inbox', 'waiver', '示例批次庚');
    mkdirSync(batchDir, { recursive: true });
    copyFileSync(
      join(PROJECT_ROOT, 'tests', 'samples', 'waiver_batch_sample.xlsx'),
      join(batchDir, 'waiver_batch_sample.xlsx'),
    );

    const db = openStoreDatabase(':memory:');
    const store = new SqliteRunStore(db, { operator: '医保办对账岗·赵六' });

    const snapshot = JSON.parse(
      readFileSync(join(PROJECT_ROOT, 'tests', 'samples', 'catalog-snapshot.json'), 'utf8'),
    );
    const engine = new WorkflowEngine({
      definition,
      handlers: createBusinessHandlers({
        catalog: {
          resolve: (version: string) => (snapshot.version === version ? snapshot : null),
        },
      }),
      store,
    });

    // 投递文件是「一段一段落盘」的：第一遍扫描只认到文件还没落稳，
    // 第二遍才触发——这与结算日现场一致，不允许拿半张表就下结论。
    await engine.pollInbox(root);
    const outcomes = await engine.pollInbox(root);
    const executed = outcomes.find((outcome) => outcome.outcome === 'executed');
    assert.ok(executed, '应当跑起来一轮');
    assert.ok(executed.run_id);

    const traces = store.listStepTraces(executed.run_id!);
    assert.equal(traces.length, definition.steps.length, '八步轨迹都要落库');
    for (const trace of traces) {
      assert.equal(trace.operator, '医保办对账岗·赵六');
      assert.ok(trace.recorded_at.length > 0);
      assert.ok(trace.credential_source.length > 0, '每步都要写清凭据来源（没有凭据写 none）');
    }
    assert.equal(
      traces.map((trace) => trace.step_id).join(','),
      definition.steps.map((step) => step.id).join(','),
      '轨迹顺序与《流程定义》一致',
    );

    const events = store.listEvents(executed.run_id!);
    assert.ok(events.length >= definition.steps.length, '运行事件也要落审计表');
    for (const event of events) {
      assert.equal(event.operator, '医保办对账岗·赵六');
    }

    // 落库之后依旧改不动、删不掉。
    assert.throws(
      () => db.prepare("UPDATE step_traces SET status = 'failed'").run(),
      (err: Error) => {
        assert.match(err.message, new RegExp(APPEND_ONLY_MARK));
        return true;
      },
    );
    assert.throws(
      () => db.prepare('DELETE FROM audit').run(),
      (err: Error) => {
        assert.match(err.message, new RegExp(APPEND_ONLY_MARK));
        return true;
      },
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM step_traces').get()!.n, definition.steps.length);
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
