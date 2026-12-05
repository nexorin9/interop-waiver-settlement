/**
 * 存储①（续）：**升级路径**与它的失败路径。
 *
 * ## 为什么这一组用例不能省
 *
 * 「从空库迁到最新版本跑两次」只证明了**幂等**——同一个库反复打开不会重跑
 * 迁移。真正的运维现场是另一回事：
 *
 * - 院内信息科机上**已经有上一版建的库**（跑过几批核对，留着轨迹与审计）；
 * - 新版本启动时要把库从旧版本迁到最新版本；
 * - 这一步必须**保住旧数据**（轨迹是举证链，审计是操作事实），也必须
 *   **迁得干净**（不能留半截状态）。
 *
 * 这两条就是本文件要证明的。而迁移版本 5 给 `step_traces` 加
 * `(run_id, step_id)` 唯一索引时，有一个真实的撞车点：
 *
 * **旧库里如果已经有重复的轨迹行**（在唯一索引存在之前写的库，或并发下
 * 插出来的重复），`CREATE UNIQUE INDEX` 会直接失败——而 `step_traces` 是
 * 只增不改的举证链，DELETE 被触发器挡着，程序**不能**替运维把重复行删掉。
 *
 * 所以正确行为不是「硬删」也不是「悄悄放过」，而是**在迁移期就指名到具体
 * 的运行号与步骤，并说清怎么办**：把旧库归档留档，另建新库重跑本批核对。
 * 迁移失败时库要停在**迁移前**的版本（不半途），旧行一条都不许少。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
  MIGRATIONS,
  MIGRATION_CONFLICT_CODE,
  MigrationConflictError,
  applyMigrations,
  describeDuplicateTraces,
  findDuplicateStepTraces,
  indexExists,
  inspectMigrationState,
  listTables,
  listTriggers,
  openStoreDatabase,
} from '../../src/store/schema.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(HERE, '..', '..');

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 往 `step_traces` 塞一条轨迹（与产品写入层同字段集）。 */
function insertTrace(
  db: DatabaseSync,
  opts: { run_id: string; step_id: string; seq: number; batch_no?: string },
): void {
  db.prepare(
    `INSERT INTO step_traces (
       seq, run_id, batch_no, step_id, action_kind, status,
       started_at, finished_at, duration_ms, operator, recorded_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.seq,
    opts.run_id,
    opts.batch_no ?? '旧批次甲',
    opts.step_id,
    'check_catalog',
    'done',
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:01.000Z',
    1000,
    '医保办对账岗·旧经办人',
    '2026-01-01T00:00:01.000Z',
  );
}

/**
 * 把一个库**退回到版本 3 的形态**（模拟上一版建出来的库）。
 *
 * 退的方式是「把版本 5 的产物摘掉、把账本改回去」，不是重建库——
 * 真实升级现场正是「旧库躺在那儿，数据都在」。
 */
function downgradeToVersion3(db: DatabaseSync): void {
  db.exec('DROP INDEX IF EXISTS idx_step_traces_run_step');
  db.exec('DROP TABLE IF EXISTS batches');
  db.exec('ALTER TABLE audit DROP COLUMN payload');
  db.prepare('DELETE FROM schema_migrations WHERE version IN (4, 5)').run();
}

/* ------------------------------------------------------------------ *
 * 1. 升级路径：旧库 → 新版，数据一条不少
 * ------------------------------------------------------------------ */

test('升级路径：旧库（版本 3 形态）打开后补跑迁移，旧行一条不少', () => {
  const root = tempDir('waiver-upgrade-');
  try {
    const dbPath = join(root, 'waiver.db');

    // ── 上一版建出来的库：跑到版本 3，写进真实的历史数据 ──
    const legacy = openStoreDatabase(dbPath);
    assert.deepEqual(applyMigrations(legacy), [], '库已经是最新版本，不该再跑迁移');
    legacy
      .prepare(
        `INSERT INTO runs (run_id, batch_no, file_path, started_at, operator, credential_source, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'run-old-0001',
        '旧批次甲',
        '/data/inbox/waiver/旧批次甲/waiver.xlsx',
        '2026-01-01T00:00:00.000Z',
        '医保办对账岗·旧经办人',
        'none',
        '2026-01-01T00:00:00.000Z',
      );
    insertTrace(legacy, { run_id: 'run-old-0001', step_id: 'catalog_check', seq: 1 });
    insertTrace(legacy, { run_id: 'run-old-0001', step_id: 'entity_bind', seq: 2 });
    legacy
      .prepare(
        `INSERT INTO audit (seq, run_id, batch_no, at, kind, action, action_kind, step_id, status, error_code, message, operator, credential_source, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        1,
        'run-old-0001',
        '旧批次甲',
        '2026-01-01T00:00:01.000Z',
        'run_started',
        null,
        'run',
        null,
        'running',
        null,
        '运行开始',
        '医保办对账岗·旧经办人',
        'none',
        '2026-01-01T00:00:01.000Z',
      );

    const legacyState = inspectMigrationState(legacy);
    assert.equal(legacyState.current_version, 5, '刚建好的库就是最新版本');

    downgradeToVersion3(legacy);
    const downgraded = inspectMigrationState(legacy);
    assert.equal(downgraded.current_version, 3, '退回到版本 3 的形态');
    assert.deepEqual(downgraded.pending_versions, [4, 5], '待应用的迁移就是 4 与 5');
    assert.ok(!indexExists(legacy, 'idx_step_traces_run_step'), '唯一索引已随版本 5 一起摘掉');
    assert.ok(!listTables(legacy).includes('batches'), '批次表已随版本 5 一起摘掉');
    legacy.close();

    // ── 新版本启动：补跑迁移 ──
    const upgraded = openStoreDatabase(dbPath);
    const state = inspectMigrationState(upgraded);
    assert.equal(state.current_version, MIGRATIONS.length, '升级后应到最新版本');
    assert.deepEqual(state.pending_versions, [], '升级后不该还有待应用的迁移');

    // 旧数据一条不少。
    assert.equal(upgraded.prepare('SELECT COUNT(*) AS n FROM runs').get()!.n, 1, '运行行还在');
    assert.equal(upgraded.prepare('SELECT COUNT(*) AS n FROM step_traces').get()!.n, 2, '轨迹行还在');
    assert.equal(upgraded.prepare('SELECT COUNT(*) AS n FROM audit').get()!.n, 1, '审计行还在');
    assert.equal(
      upgraded.prepare('SELECT operator FROM step_traces WHERE step_id = ?').get('catalog_check')!.operator,
      '医保办对账岗·旧经办人',
      '旧行的操作人没被改写',
    );
    // 旧轨迹仍然受「只增不改」保护（触发器随旧库一起带过来了）。
    assert.throws(
      () => upgraded.prepare("UPDATE step_traces SET status = 'done' WHERE step_id = 'catalog_check'").run(),
      (err: Error) => {
        assert.match(err.message, /append_only_violation/);
        return true;
      },
      '升级不得把只增不改的约束弄丢',
    );

    // 新结构到位：批次表 + 唯一索引 + 版本 5 的迁移账本。
    assert.ok(listTables(upgraded).includes('batches'), '批次表已补上');
    assert.ok(indexExists(upgraded, 'idx_step_traces_run_step'), '唯一索引已补上');
    assert.equal(
      upgraded.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 5').get()!.n,
      1,
      '版本 5 记进了迁移账本',
    );
    // 升级后唯一约束真的生效（旧库里补一条重复轨迹应当被拒）。
    assert.throws(
      () => insertTrace(upgraded, { run_id: 'run-old-0001', step_id: 'catalog_check', seq: 3 }),
      (err: Error) => {
        assert.match(err.message, /UNIQUE constraint failed/i);
        return true;
      },
      '升级后同键二次插入被数据库拒绝',
    );
    upgraded.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('升级路径：升级后的库与全新库结构一致（不是「能跑就行」）', () => {
  const root = tempDir('waiver-upgrade-shape-');
  try {
    const legacyPath = join(root, 'legacy.db');
    const freshPath = join(root, 'fresh.db');

    const legacy = openStoreDatabase(legacyPath);
    insertTrace(legacy, { run_id: 'run-old-0001', step_id: 'catalog_check', seq: 1 });
    downgradeToVersion3(legacy);
    legacy.close();

    const upgraded = openStoreDatabase(legacyPath);
    const fresh = openStoreDatabase(freshPath);

    assert.deepEqual(listTables(upgraded), listTables(fresh), '表集合应当一致');
    assert.deepEqual(listTriggers(upgraded), listTriggers(fresh), '触发器集合应当一致');
    const indexNames = (db: DatabaseSync) =>
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
    assert.deepEqual(indexNames(upgraded), indexNames(fresh), '索引集合应当一致');

    upgraded.close();
    fresh.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 2. 迁移冲突：旧库里的重复轨迹 → 指名到行，不半途、不删行
 * ------------------------------------------------------------------ */

test('迁移冲突：旧库有重复轨迹时迁移拒绝推进，并指名运行号与步骤', () => {
  const root = tempDir('waiver-upgrade-conflict-');
  try {
    const dbPath = join(root, 'waiver.db');
    const legacy = openStoreDatabase(dbPath);
    downgradeToVersion3(legacy);
    // 唯一索引存在之前写下的重复轨迹（同一运行号 + 同一步骤两行）。
    insertTrace(legacy, { run_id: 'run-old-0007', step_id: 'catalog_check', seq: 1 });
    insertTrace(legacy, { run_id: 'run-old-0007', step_id: 'catalog_check', seq: 2 });
    insertTrace(legacy, { run_id: 'run-old-0008', step_id: 'entity_bind', seq: 3 });
    legacy.close();

    assert.throws(
      () => openStoreDatabase(dbPath),
      (err: Error & { code?: string; details?: Record<string, unknown> }) => {
        assert.ok(err instanceof MigrationConflictError, '应当抛迁移冲突错误');
        assert.equal(err.code, MIGRATION_CONFLICT_CODE, '错误码固定');
        // 指名到具体运行号与步骤——运维得知道改哪一批。
        assert.match(err.message, /run-old-0007/);
        assert.match(err.message, /catalog_check/);
        // 说清怎么办：轨迹只增不改，程序不会替运维删行。
        assert.match(err.message, /归档/);
        assert.equal(err.details?.conflict, 'duplicate_step_traces');
        assert.equal(err.details?.duplicate_groups, 1, '一组重复（run-old-0008 的 entity_bind 只有一行，不算重复）');
        return true;
      },
    );

    // 迁移是**逐条提交**的：版本 4（给 audit 加 payload 列）与版本 5 无关，
    // 已正常落账；版本 5 整条回滚——账本里没有它，它的产物也没建出来。
    // 「不留半截」指的是版本 5 自己没留下半张表、半个索引。
    const after = new DatabaseSync(dbPath);
    const versionRows = after
      .prepare('SELECT version FROM schema_migrations ORDER BY version')
      .all() as Array<{ version: number | bigint }>;
    assert.deepEqual(
      versionRows.map((row) => Number(row.version)),
      [1, 2, 3, 4],
      '版本 4 已落账、版本 5 未落账（逐条提交，冲突的那条整条回滚）',
    );
    assert.ok(!indexExists(after, 'idx_step_traces_run_step'), '唯一索引没建出来（不半途）');
    assert.ok(!listTables(after).includes('batches'), '批次表没建出来（不半途）');
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM step_traces').get()!.n, 3, '旧行一条不少');
    after.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('迁移冲突：重复行不会被迁移悄悄删掉（举证链一条不丢）', () => {
  const root = tempDir('waiver-upgrade-nodelete-');
  try {
    const dbPath = join(root, 'waiver.db');
    const legacy = openStoreDatabase(dbPath);
    downgradeToVersion3(legacy);
    insertTrace(legacy, { run_id: 'run-old-0007', step_id: 'catalog_check', seq: 1 });
    insertTrace(legacy, { run_id: 'run-old-0007', step_id: 'catalog_check', seq: 2 });
    legacy.close();

    assert.throws(() => openStoreDatabase(dbPath), /重复的步骤轨迹/);

    // 用底层句柄直接查库（不再走迁移）：重复行还在，且 DELETE 仍被拒。
    const db = new DatabaseSync(dbPath);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM step_traces').get()!.n, 2, '重复行一条没少');
    assert.throws(
      () => db.prepare('DELETE FROM step_traces').run(),
      (err: Error) => {
        assert.match(err.message, /append_only_violation/);
        return true;
      },
      '只增不改的约束不受迁移失败影响',
    );
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('迁移冲突：重复分组的查询与说明都能指名到行号', () => {
  const db = openStoreDatabase(':memory:');
  // 重复行只可能出现在唯一索引建立之前的库里——先把索引摘掉再写。
  downgradeToVersion3(db);
  insertTrace(db, { run_id: 'run-x', step_id: 'catalog_check', seq: 1 });
  insertTrace(db, { run_id: 'run-x', step_id: 'catalog_check', seq: 2 });
  insertTrace(db, { run_id: 'run-y', step_id: 'entity_bind', seq: 3 });

  const duplicates = findDuplicateStepTraces(db);
  assert.equal(duplicates.length, 1, '只有一组重复');
  assert.equal(duplicates[0].run_id, 'run-x');
  assert.equal(duplicates[0].step_id, 'catalog_check');
  assert.equal(duplicates[0].row_ids.length, 2, '重复行有两行');

  const description = describeDuplicateTraces(duplicates);
  assert.match(description, /run-x/);
  assert.match(description, /catalog_check/);
  assert.match(description, /共 1 组/);
  db.close();
});

/* ------------------------------------------------------------------ *
 * 3. 迁移状态快照
 * ------------------------------------------------------------------ */

test('迁移状态快照：当前版本与待应用版本都报得出来', () => {
  const db = openStoreDatabase(':memory:');
  const state = inspectMigrationState(db);
  assert.equal(state.current_version, MIGRATIONS.length);
  assert.deepEqual(state.pending_versions, []);
  assert.equal(state.applied.length, MIGRATIONS.length);
  for (const migration of MIGRATIONS) {
    assert.ok(
      state.applied.some((row) => row.version === migration.version && row.name === migration.name),
      `迁移账本里应当有版本 ${migration.version}`,
    );
  }
  db.close();
});

test('迁移状态快照：还没迁移过的空库报当前版本 0', () => {
  const db = new DatabaseSync(':memory:');
  const state = inspectMigrationState(db);
  assert.equal(state.current_version, 0);
  assert.deepEqual(state.pending_versions, MIGRATIONS.map((m) => m.version));
  assert.deepEqual(state.applied, []);
  db.close();
});

/* ------------------------------------------------------------------ *
 * 4. 运维通道：库起不来时给的是可处置的中文说明，不是堆栈
 * ------------------------------------------------------------------ */

test('运维通道：库起不来时非零退出并给出可读提示（不甩堆栈）', () => {
  const root = tempDir('waiver-upgrade-cli-');
  try {
    const dbPath = join(root, 'waiver.db');
    const legacy = openStoreDatabase(dbPath);
    downgradeToVersion3(legacy);
    insertTrace(legacy, { run_id: 'run-old-0007', step_id: 'catalog_check', seq: 1 });
    insertTrace(legacy, { run_id: 'run-old-0007', step_id: 'catalog_check', seq: 2 });
    legacy.close();

    let stdout = '';
    let stderr = '';
    let exitCode = 0;
    try {
      stdout = execFileSync(
        process.execPath,
        [join(PROJECT_ROOT, 'src', 'cli.ts'), 'workflow', '--root', PROJECT_ROOT, '--db', dbPath],
        { encoding: 'utf8', cwd: PROJECT_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (err) {
      const failure = err as { stdout?: string; stderr?: string; status?: number };
      stdout = failure.stdout ?? '';
      stderr = failure.stderr ?? '';
      exitCode = failure.status ?? 1;
    }
    assert.notEqual(exitCode, 0, '库起不来必须非零退出');
    assert.match(stderr, /留痕库起不来/, '要说清是库起不来');
    assert.match(stderr, /重复的步骤轨迹/, '要说清撞的是什么');
    assert.match(stderr, /migration_conflict/, '错误码要带出来，便于对账');
    assert.doesNotMatch(stderr, /at Object\.|at Module\./, '不该甩 Node 堆栈');
    assert.equal(stdout.trim(), '', '出错时不往 stdout 吐半截 JSON');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
