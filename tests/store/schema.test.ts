/**
 * 存储①：SQLite 单文件落库、迁移与「状态词表」约束的单测。
 *
 * 这一层要证明的是三件事，缺一件都不算落地：
 *
 * 1. **五张表就位**——`batches` / `runs` / `step_traces` / `idempotency_claims` /
 *    `audit`，外加迁移版本表；表结构由版本化迁移建出来，不是一把梭建表。
 * 2. **状态列在数据库层就被钉死**——批次状态、步骤状态、挂起原因、回写状态、
 *    确认状态全部用固定词表 CHECK 约束。绕过应用的一次手工 SQL 导入（运维
 *    脚本、临时排查）同样写不进脏状态：这是「数据库层就拒掉自由文本状态」
 *    的实际含义。
 * 3. **唯一性由数据库保证**——`idempotency_claims` 的 `(batch_no, catalog_version)`
 *    与 `step_traces` 的 `(run_id, step_id)`：同键二次插入一律报错。应用层
 *    「先查后插」在并发下会插出两行，唯一索引不会。
 *
 * 另外两件顺带在此钉住：
 *
 * - **迁移幂等**：从空库迁到最新版本跑两次，第二次什么都不做，结构逐项相同；
 * - **词表对拍**：存储层的词表与流程引擎的词表逐项相等——两处各写一套，
 *   数据库就会拒掉一个应用层认为合法的状态。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
  BATCH_STATUS_VOCABULARY,
  CONFIRMATION_STATUS_VOCABULARY,
  HOLD_REASON_VOCABULARY,
  MIGRATIONS,
  STEP_STATUS_VOCABULARY,
  WRITEBACK_STATUS_VOCABULARY,
  applyMigrations,
  listTables,
  listTriggers,
  openStoreDatabase,
} from '../../src/store/schema.ts';
import { SqliteBatchStore } from '../../src/store/batch-store.ts';
import { SqliteRunStore } from '../../src/store/sqlite-store.ts';
import { loadWorkflowDefinition } from '../../src/workflow/definition.ts';
import { BATCH_STATES } from '../../src/workflow/batch-state.ts';
import { HOLD_REASONS } from '../../src/workflow/state.ts';
import { HIS_WRITEBACK_STATUSES } from '../../src/outbound/his-writeback.ts';
import { STEP_STATUSES, WorkflowEngine } from '../../src/workflow/engine.ts';
import { createBusinessHandlers } from '../../src/workflow/handlers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(HERE, '..', '..');

const { definition } = loadWorkflowDefinition(join(PROJECT_ROOT, 'config', 'waiver-flow.yaml'));

/** 造一个内存库（测试隔离）。 */
function makeDb(): DatabaseSync {
  return openStoreDatabase(':memory:');
}

/** 临时目录（端到端用例要往里投批次文件）。 */
function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/* ------------------------------------------------------------------ *
 * 1. 五张表与迁移版本
 * ------------------------------------------------------------------ */

test('五张表就位：batches / runs / step_traces / idempotency_claims / audit', () => {
  const db = makeDb();
  const tables = listTables(db);
  for (const table of [
    'audit',
    'batches',
    'idempotency_claims',
    'runs',
    'schema_migrations',
    'step_traces',
  ]) {
    assert.ok(tables.includes(table), `缺表 ${table}`);
  }
  db.close();
});

test('迁移版本号连续且都有名字（版本表就是迁移的账本）', () => {
  const versions = MIGRATIONS.map((m) => m.version);
  assert.deepEqual(
    versions,
    MIGRATIONS.map((_, index) => index + 1),
    '迁移版本号必须从 1 起连续',
  );
  for (const migration of MIGRATIONS) {
    assert.ok(migration.name.length > 0, `迁移 ${migration.version} 缺名字`);
  }
});

/* ------------------------------------------------------------------ *
 * 2. 状态词表：数据库层拒绝词表外的值
 * ------------------------------------------------------------------ */

/**
 * 往 `batches` 塞一行原始 SQL。
 *
 * 走原始 SQL 是故意的：绕开应用层，才能证明**数据库层**真的会拒绝。
 */
function insertBatchRow(
  db: DatabaseSync,
  status: string,
  holdReason: string | null = null,
  batchNo = '批次甲',
): void {
  db.prepare(
    `INSERT INTO batches (batch_no, status, hold_reason, operator, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(batchNo, status, holdReason, '医保办对账岗·测试经办人', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
}

test('批次状态：词表外的取值被数据库拒绝（自由文本状态写不进去）', () => {
  const db = makeDb();
  for (const bad of ['已完事', 'DONE', 'done', '', 'archived ', '已归档']) {
    assert.throws(
      () => insertBatchRow(db, bad),
      (err: Error) => {
        assert.match(err.message, /CHECK constraint failed/i);
        // 报错要指名是哪张表的哪一列（CHECK 表达式带表名限定）。
        assert.match(err.message, /batches\.status IN \(/);
        return true;
      },
      `批次状态「${bad}」本该被数据库拒绝`,
    );
  }
  // 词表内的取值一个都不能被拒。
  BATCH_STATUS_VOCABULARY.forEach((good, index) => {
    insertBatchRow(db, good, null, `批次${index}`);
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM batches').get()!.n, BATCH_STATUS_VOCABULARY.length);
  db.close();
});

test('挂起原因 / 回写状态 / 确认状态：词表外的取值同样被数据库拒绝', () => {
  const db = makeDb();
  assert.throws(
    () => insertBatchRow(db, 'held', '随便写个原因'),
    (err: Error) => {
      assert.match(err.message, /CHECK constraint failed/i);
      assert.match(err.message, /batches\.hold_reason/);
      return true;
    },
  );

  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO batches (batch_no, status, writeback_status, confirmation_status, operator, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          '批次乙',
          'running',
          '写回去了',
          'pending',
          '医保办对账岗·测试经办人',
          '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z',
        ),
    (err: Error) => {
      assert.match(err.message, /CHECK constraint failed/i);
      assert.match(err.message, /batches\.writeback_status/);
      return true;
    },
  );

  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO batches (batch_no, status, confirmation_status, operator, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          '批次丙',
          'running',
          '差不多',
          '医保办对账岗·测试经办人',
          '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z',
        ),
    (err: Error) => {
      assert.match(err.message, /CHECK constraint failed/i);
      assert.match(err.message, /batches\.confirmation_status/);
      return true;
    },
  );
  db.close();
});

test('步骤状态：词表外的取值被数据库拒绝', () => {
  const db = makeDb();
  const insert = (status: string, runId = 'run-0001', seq = 1) =>
    db
      .prepare(
        `INSERT INTO step_traces (
           seq, run_id, batch_no, step_id, action_kind, status,
           started_at, finished_at, duration_ms, operator, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        seq,
        runId,
        '批次甲',
        'catalog_check',
        'check_catalog',
        status,
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:01.000Z',
        1000,
        '医保办对账岗·测试经办人',
        '2026-01-01T00:00:01.000Z',
      );

  for (const bad of ['已完成', 'DONE', 'success', '已跳过']) {
    assert.throws(
      () => insert(bad),
      (err: Error) => {
        assert.match(err.message, /CHECK constraint failed/i);
        // 步骤状态约束在迁移版本 1 里（历史不改），报错带的是约束表达式本身。
        assert.match(err.message, /status IN \('done','skipped','failed','timeout'\)/);
        return true;
      },
      `步骤状态「${bad}」本该被数据库拒绝`,
    );
  }
  // 词表内的取值一个都不能被拒（每条换一个 run_id，避开 (run_id, step_id) 唯一约束）。
  STEP_STATUS_VOCABULARY.forEach((good) => {
    insert(good, `run-${good}`, 1);
  });
  db.close();
});

test('词表对拍：存储层与流程引擎逐项相等（两处不许各写一套）', () => {
  assert.deepEqual([...BATCH_STATUS_VOCABULARY], [...BATCH_STATES]);
  assert.deepEqual([...HOLD_REASON_VOCABULARY], [...HOLD_REASONS]);
  assert.deepEqual([...WRITEBACK_STATUS_VOCABULARY], [...HIS_WRITEBACK_STATUSES]);
  assert.deepEqual([...STEP_STATUS_VOCABULARY], [...STEP_STATUSES]);
});

/* ------------------------------------------------------------------ *
 * 3. 唯一约束
 * ------------------------------------------------------------------ */

test('幂等 claim：同一 (batch_no, catalog_version) 二次插入被数据库拒绝', () => {
  const db = makeDb();
  const insert = (batchNo: string, catalogVersion: string) =>
    db
      .prepare(
        `INSERT INTO idempotency_claims (
           idempotency_key, batch_no, catalog_version, status, claimed_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `${batchNo}-${catalogVersion}`,
        batchNo,
        catalogVersion,
        'claimed',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
      );

  insert('批次甲', '2026-Q1');
  assert.throws(
    () => insert('批次甲', '2026-Q1'),
    (err: Error) => {
      assert.match(err.message, /UNIQUE constraint failed/i);
      assert.match(err.message, /idempotency_claims\.batch_no/);
      assert.match(err.message, /idempotency_claims\.catalog_version/);
      return true;
    },
  );
  // 换个目录版本就是另一把 claim——同一批次换版本重投是允许的（要重新核对）。
  insert('批次甲', '2026-Q2');
  insert('批次乙', '2026-Q1');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM idempotency_claims').get()!.n, 3);
  db.close();
});

test('步骤轨迹：同一 (run_id, step_id) 二次插入被数据库拒绝', () => {
  const db = makeDb();
  const insert = (runId: string, stepId: string, seq: number) =>
    db
      .prepare(
        `INSERT INTO step_traces (
           seq, run_id, batch_no, step_id, action_kind, status,
           started_at, finished_at, duration_ms, operator, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        seq,
        runId,
        '批次甲',
        stepId,
        'check_catalog',
        'done',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:01.000Z',
        1000,
        '医保办对账岗·测试经办人',
        '2026-01-01T00:00:01.000Z',
      );

  insert('run-0001', 'catalog_check', 1);
  assert.throws(
    () => insert('run-0001', 'catalog_check', 2),
    (err: Error) => {
      assert.match(err.message, /UNIQUE constraint failed/i);
      assert.match(err.message, /step_traces\.run_id/);
      assert.match(err.message, /step_traces\.step_id/);
      return true;
    },
  );
  // 换一次运行号就是另一条轨迹——重投跑出来的是新运行，不是同一运行里塞两行。
  insert('run-0002', 'catalog_check', 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM step_traces').get()!.n, 2);
  db.close();
});

test('唯一索引就位：步骤轨迹的 (run_id, step_id) 上确有唯一索引', () => {
  const db = makeDb();
  const indexes = db.prepare('PRAGMA index_list(step_traces)').all() as Array<{
    name: string;
    unique: number;
  }>;
  const unique = indexes.filter((index) => index.unique === 1);
  assert.ok(unique.length >= 1, '步骤轨迹上应当有唯一索引');
  const columns = unique
    .flatMap((index) => db.prepare(`PRAGMA index_info('${index.name}')`).all() as Array<{ name: string }>)
    .map((row) => row.name);
  assert.ok(
    columns.includes('run_id') && columns.includes('step_id'),
    `唯一索引的列应当含 run_id 与 step_id，实际 ${columns.join(',')}`,
  );
  db.close();
});

/* ------------------------------------------------------------------ *
 * 4. 迁移幂等
 * ------------------------------------------------------------------ */

test('迁移幂等：从空库迁到最新版本跑两次，第二次什么都不做', () => {
  const db = new DatabaseSync(':memory:');
  const first = applyMigrations(db);
  assert.deepEqual(first, MIGRATIONS.map((m) => m.version));

  const schemaAfterFirst = listTables(db).join(',');
  const triggersAfterFirst = listTriggers(db).join(',');
  const indexesAfterFirst = (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{
      name: string;
    }>
  )
    .map((row) => row.name)
    .join(',');

  const second = applyMigrations(db);
  assert.deepEqual(second, [], '已执行的迁移不得重跑');
  assert.equal(listTables(db).join(','), schemaAfterFirst, '表结构不得变化');
  assert.equal(listTriggers(db).join(','), triggersAfterFirst, '触发器不得被重复挂上');
  assert.equal(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{
        name: string;
      }>
    )
      .map((row) => row.name)
      .join(','),
    indexesAfterFirst,
    '索引不得被重复建',
  );
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()!.n,
    MIGRATIONS.length,
    '迁移账本每版一行',
  );
  db.close();
});

test('迁移幂等：文件库反复打开，批次表与唯一索引都还在', () => {
  const root = tempDir('waiver-store-migrate-');
  try {
    const dbPath = join(root, 'nested', 'waiver.db');
    const first = openStoreDatabase(dbPath);
    first
      .prepare(
        `INSERT INTO batches (batch_no, status, operator, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run('批次甲', 'running', '医保办对账岗·王五', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    first.close();

    const second = openStoreDatabase(dbPath);
    assert.equal(second.prepare('SELECT COUNT(*) AS n FROM batches').get()!.n, 1, '批次行还在');
    const insertTrace = (seq: number) =>
      second
        .prepare(
          `INSERT INTO step_traces (
             seq, run_id, batch_no, step_id, action_kind, status,
             started_at, finished_at, duration_ms, operator, recorded_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          seq,
          'run-0001',
          '批次甲',
          'catalog_check',
          'check_catalog',
          'done',
          '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:01.000Z',
          1000,
          '医保办对账岗·王五',
          '2026-01-01T00:00:01.000Z',
        );
    insertTrace(1);
    assert.throws(
      () => insertTrace(2),
      (err: Error) => {
        assert.match(err.message, /UNIQUE constraint failed/i);
        return true;
      },
      '关库重开后唯一约束依然生效',
    );
    second.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 5. 批次状态落库（写入层）
 * ------------------------------------------------------------------ */

test('批次状态落库：写入后可读回，状态推进是覆盖（投影可更新）', () => {
  const db = makeDb();
  const store = new SqliteBatchStore(db, {
    operator: '医保办对账岗·测试经办人',
    now: () => new Date('2026-01-02T03:04:05.000Z'),
  });

  store.recordBatchState({
    batch_no: '批次甲',
    status: 'running',
    hold_reason: null,
    hold_reason_zh: null,
    writeback_status: null,
    confirmation_status: null,
    last_run_id: 'run-0001',
    catalog_version: '2026-Q1',
    source_file: '/data/inbox/waiver/批次甲/waiver.xlsx',
  });
  const first = store.getBatch('批次甲');
  assert.ok(first);
  assert.equal(first.status, 'running');
  assert.equal(first.operator, '医保办对账岗·测试经办人');
  assert.equal(first.catalog_version, '2026-Q1');
  assert.equal(first.updated_at, '2026-01-02T03:04:05.000Z');

  store.recordBatchState({
    batch_no: '批次甲',
    status: 'held',
    hold_reason: 'awaiting_confirmation',
    hold_reason_zh: '有待人工确认的条目，双人确认尚未成立',
    writeback_status: null,
    confirmation_status: 'pending',
    last_run_id: 'run-0001',
    catalog_version: null,
    source_file: null,
  });
  const second = store.getBatch('批次甲');
  assert.equal(second?.status, 'held');
  assert.equal(second?.hold_reason, 'awaiting_confirmation');
  assert.equal(second?.confirmation_status, 'pending');
  assert.equal(second?.catalog_version, '2026-Q1', '没带目录版本时保留原值，不清空');
  assert.equal(store.listBatches().length, 1, '同一批次只有一行（投影被覆盖，不追加）');
  db.close();
});

test('批次状态落库：应用层先拒词表外的值，并报固定错误码', () => {
  const db = makeDb();
  const store = new SqliteBatchStore(db, { operator: '医保办对账岗·测试经办人' });

  assert.throws(
    () =>
      store.recordBatchState({
        batch_no: '批次甲',
        status: '已完事' as never,
        hold_reason: null,
        hold_reason_zh: null,
        writeback_status: null,
        confirmation_status: null,
        last_run_id: null,
        catalog_version: null,
        source_file: null,
      }),
    (err: Error & { code?: string }) => {
      assert.equal(err.code, 'invalid_batch_state');
      assert.match(err.message, /status/);
      assert.match(err.message, /不在批次状态词表内/);
      return true;
    },
  );
  assert.throws(
    () =>
      store.recordBatchState({
        batch_no: '批次甲',
        status: 'held',
        hold_reason: '随便写个原因',
        hold_reason_zh: null,
        writeback_status: null,
        confirmation_status: null,
        last_run_id: null,
        catalog_version: null,
        source_file: null,
      }),
    (err: Error & { code?: string }) => {
      assert.equal(err.code, 'invalid_batch_state');
      assert.match(err.message, /hold_reason/);
      return true;
    },
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM batches').get()!.n, 0, '被拒的值一行都不许落库');
  db.close();
});

/* ------------------------------------------------------------------ *
 * 6. 端到端：引擎跑一轮，批次状态落库
 * ------------------------------------------------------------------ */

test('端到端：引擎跑完一轮，批次状态写进 batches 表并可读回', async () => {
  const root = tempDir('waiver-store-batch-e2e-');
  try {
    const batchDir = join(root, 'inbox', 'waiver', '示例批次己');
    mkdirSync(batchDir, { recursive: true });
    copyFileSync(
      join(PROJECT_ROOT, 'tests', 'samples', 'waiver_batch_sample.xlsx'),
      join(batchDir, 'waiver_batch_sample.xlsx'),
    );

    const db = makeDb();
    const store = new SqliteRunStore(db, { operator: '医保办对账岗·赵六' });
    const batches = new SqliteBatchStore(db, { operator: '医保办对账岗·赵六' });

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
      batch_sink: batches,
    });

    await engine.pollInbox(root);
    const outcomes = await engine.pollInbox(root);
    const executed = outcomes.find((outcome) => outcome.outcome === 'executed');
    assert.ok(executed, '应当跑起来一轮');

    const row = batches.getBatch('示例批次己');
    assert.ok(row, '批次状态应当落库');
    assert.ok(
      ['running', 'held', 'submitted', 'receipted', 'archived'].includes(row.status),
      `批次状态应当是固定词表内的值，实际 ${row.status}`,
    );
    assert.equal(row.last_run_id, executed.run_id, '批次要能对回它的运行号');
    assert.ok(row.source_file?.includes('示例批次己'), '批次要留下来源文件路径');
    assert.equal(row.operator, '医保办对账岗·赵六');

    // 状态迁移的**过程**在审计里（只增不改），**结果**在 batches 表里。
    const events = store.listEvents(executed.run_id!);
    const transitions = events.filter((event) => event.kind === 'batch_state_changed');
    assert.ok(transitions.length >= 1, '每次状态迁移都要有审计事件');
    assert.throws(
      () => db.prepare("UPDATE audit SET message = '改过了'").run(),
      (err: Error) => {
        assert.match(err.message, /append_only_violation/);
        return true;
      },
    );
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
