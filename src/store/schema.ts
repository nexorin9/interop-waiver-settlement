/**
 * 存储①（流程引擎⑤）：SQLite 单文件落库、迁移骨架与「只增不改」的数据库层约束。
 *
 * ## 为什么要在数据库层拦，而不是只靠应用层自觉
 *
 * 步骤轨迹与审计记录是**举证链**：医保办拿着《互认减免核对表》去跟区域平台
 * 对账、跟院内财务科对账时，说的是「这批为什么这么判」。一旦有人事后改过
 * 一条轨迹（或者一个数据修复脚本顺手 UPDATE 了一下），整条举证链就废了，
 * 而且**事后查不出来**——因为改过之后看上去跟没改过一样。
 *
 * 所以这里的纪律是：**轨迹与审计只能追加，不能改、不能删，而且这个拒绝必须
 * 发生在数据库层**（BEFORE UPDATE / BEFORE DELETE 触发器直接 RAISE(ABORT)）。
 * 只在应用层做校验是不够的——绕过应用的一次手工导入就能写进脏状态，这正是
 * 状态词表 CHECK 约束要解决���同一类问题。
 *
 * 依据：国卫医发〔2022〕6号《医疗机构检查检验结果互认管理办法》第三十二条
 * （监督检查，不得隐瞒）与第三十四条（实时监测）——落到工程上就是「执行
 * 事实与人的操作事实都要留痕，且留痕本身不可被抹掉」。逐条摘录见
 * `docs/basis/`。
 *
 * ## 本条建哪些表
 *
 * - `runs`：一次运行的开头（谁、何时、从哪个文件起跑）。
 * - `step_traces`：步骤轨迹（执行事实），**只增不改**。
 * - `audit`：审计轨迹（运行事件与人的操作事实），**只增不改**。
 *
 * `batches`（批次状态机）在**迁移版本 5** 建好（存储① 的落点）：它与上面
 * 三张的性质不同——它记的是**批次当前状态**（状态机推进就是 UPDATE），
 * 状态词表同样用 CHECK 约束钉死，而每次迁移都会往 `audit` 追加一条
 * `batch_state_changed`，所以状态怎么变成的始终有据可查。
 * `idempotency_claims`（幂等 claim）已在迁移版本 2 建好
 * （流程引擎⑦ 的落点）：它不是只增不改的举证链，而是「当前占用状态」，
 * 状态词表同样用 CHECK 约束钉死。
 *
 * ## 为什么用内置 `node:sqlite` 而不是原生扩展
 *
 * 院内内网单机部署，SQLite 单文件随服务自启、零运维。`node:sqlite` 是 Node
 * 内置模块（Node ≥ 22.5 起提供，Node 24 起免 flag），**不需要编译原生扩展**——
 * 内网机器上 `npm ci` 不装编译工具链也能跑起来，这对信息科是实打实的差别。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/**
 * 触发器拒绝变更时抛出的固定标记。
 *
 * 每次被拒绝的 UPDATE / DELETE，错误消息里都一定含这串——错误码不随表名
 * 与场景变化，排查时能一眼认出「这是被只增不改约束挡下来的」。
 */
export const APPEND_ONLY_MARK = 'append_only_violation';

/**
 * 迁移冲突的固定错误码。
 *
 * 升级撞上「旧库里已经有违反新不变量的数据」时，有三条路：硬把库改坏、
 * 悄悄放过、或者**指名到具体行并说清怎么处置**。本产品选第三条——迁移失败
 * 是运维事件，不是业务事件，运维要的是「哪一行、怎么办」，不是一句
 * `UNIQUE constraint failed`。
 */
export const MIGRATION_CONFLICT_CODE = 'migration_conflict';

/**
 * 步骤轨迹的重复分组：同一运行号 + 同一步骤出现了多行。
 *
 * 这是迁移版本 5 建立 `(run_id, step_id)` 唯一索引时**唯一**会撞上的情形。
 */
export interface DuplicateStepTraceGroup {
  /** 运行号。 */
  run_id: string;
  /** 步骤 id。 */
  step_id: string;
  /** 重复行的行号（`step_traces.id`），升序。 */
  row_ids: number[];
}

/**
 * 迁移冲突错误：升级撞上旧库里的脏数据时抛出。
 *
 * 与流程层的 `WorkflowError` 同一条分界线：`code` 是稳定分类（可机检、可
 * 写进运维手册），`message` 是给人看的诊断文本，`details` 是结构化上下文。
 */
export class MigrationConflictError extends Error {
  readonly code = MIGRATION_CONFLICT_CODE;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'MigrationConflictError';
    this.details = Object.freeze({ ...details });
  }

  toJSON(): { code: string; message: string; details: Record<string, unknown> } {
    return { code: this.code, message: this.message, details: { ...this.details } };
  }
}

/**
 * 步骤状态固定词表（数据库层 CHECK 约束用）。
 *
 * 与流程引擎的 `STEP_STATUSES` 一致；两处不一致由
 * `tests/store/append-only.test.ts` 的对拍断言守住。
 */
export const STEP_STATUS_VOCABULARY = ['done', 'skipped', 'failed', 'timeout'] as const;

/**
 * claim 状态固定词表（数据库层 CHECK 约束用）。
 *
 * 与流程引擎的 `CLAIM_STATUSES` 一致；两处不一致由
 * `tests/workflow/idempotency.test.ts` 的对拍断言守住。
 */
export const CLAIM_STATUS_VOCABULARY = ['claimed', 'submitted', 'receipted', 'released'] as const;

/**
 * 条目级受理状态固定词表（数据库层 CHECK 约束用）。
 *
 * 与流程引擎的 `ITEM_RECEIPT_STATUSES` 一致；两处不一致由
 * `tests/workflow/receipt.test.ts` 的对拍断言守住。
 */
export const ITEM_RECEIPT_STATUS_VOCABULARY = ['accepted', 'rejected'] as const;

/**
 * 回执核对结论固定词表（数据库层 CHECK 约束用）。
 *
 * 与流程引擎的 `RECEIPT_VERDICTS` 一致；两处不一致由
 * `tests/workflow/receipt.test.ts` 的对拍断言守住。
 */
export const RECEIPT_VERDICT_VOCABULARY = ['matched', 'partial', 'mismatched', 'missing'] as const;

/**
 * 批次状态固定词表（数据库层 CHECK 约束用）。
 *
 * 与流程引擎的 `BATCH_STATES`（`src/workflow/batch-state.ts`）一致；两处
 * 不一致由 `tests/store/schema.test.ts` 的对拍断言守住。
 *
 * 这七个词就是《互认减免核对流程》的批次状态机：
 * `pending → running → held → submitted → receipted → archived`，另有
 * `failed`。**没有第八个状态**——「先挂着回头再说」不是状态，是 `held` 加
 * 一个挂起原因。
 */
export const BATCH_STATUS_VOCABULARY = [
  'pending',
  'running',
  'held',
  'submitted',
  'receipted',
  'archived',
  'failed',
] as const;

/**
 * 挂起原因固定词表（数据库层 CHECK 约束用）。
 *
 * 与流程引擎的 `HOLD_REASONS`（`src/workflow/state.ts`）一致。
 *
 * 挂起必须带原因，否则医保办看到「停住了」也不知道该找谁：待确认要人
 * 补签、授权被撤要找信息科、回执对不上要找区域平台。所以原因进数据库时
 * 也用固定词表，不放自由文本。
 */
export const HOLD_REASON_VOCABULARY = [
  'awaiting_confirmation',
  'step_failed',
  'step_timeout',
  'authority_denied',
  'receipt_mismatch',
  'receipt_missing',
  'partial_accepted',
  'source_unavailable',
  'catalog_unavailable',
  'platform_credentials_expired',
] as const;

/**
 * 院内台账回写状态固定词表（数据库层 CHECK 约束用）。
 *
 * 与 `HIS_WRITEBACK_STATUSES`（`src/outbound/his-writeback.ts`）一致。
 */
export const WRITEBACK_STATUS_VOCABULARY = [
  'not_started',
  'written',
  'pending_writeback',
  'rejected',
] as const;

/**
 * 批次级双人确认状态固定词表（数据库层 CHECK 约束用）。
 *
 * - `not_required`：本批没有需要人工处置的条目（无差异、无不可判定）；
 * - `pending`：有差异 / 不可判定条目，双人确认还没成立；
 * - `confirmed`：双人确认成立；
 * - `rejected`：有一方明确驳回。
 *
 * 与批次状态**分列**：批次是 `submitted` 不等于双人确认走过——确认成立
 * 是提交的前置条件，不是提交的结果。
 */
export const CONFIRMATION_STATUS_VOCABULARY = [
  'not_required',
  'pending',
  'confirmed',
  'rejected',
] as const;

/**
 * 把固定词表渲染成 SQL 的 `IN (...)` 片段。
 *
 * 词表是**唯一真源**：CHECK 约束里的枚举由词表生成，而不是另抄一份
 * 字面量——两处各抄一份，改了一处忘了另一处，数据库就会拒掉一个应用层
 * 认为合法的状态。
 */
function sqlEnum(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(',');
}

/** 迁移单元：有版本号、有名字、有建表动作。 */
export interface Migration {
  version: number;
  name: string;
  up: (db: DatabaseSync) => void;
}

/** 版本 1：运行表 + 步骤轨迹表 + 审计表，以及四个只增不改触发器。 */
const MIGRATION_1_DDL = `
CREATE TABLE IF NOT EXISTS runs (
  run_id           TEXT PRIMARY KEY,
  batch_no         TEXT NOT NULL,
  file_path        TEXT NOT NULL,
  started_at       TEXT NOT NULL,
  operator         TEXT NOT NULL,
  credential_source TEXT,
  recorded_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS step_traces (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  seq               INTEGER NOT NULL,
  run_id            TEXT NOT NULL,
  batch_no          TEXT NOT NULL,
  step_id           TEXT NOT NULL,
  step_name         TEXT,
  action_kind       TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('done','skipped','failed','timeout')),
  condition_raw     TEXT,
  condition_result  INTEGER,
  condition_reason  TEXT,
  started_at        TEXT NOT NULL,
  finished_at       TEXT NOT NULL,
  duration_ms       INTEGER NOT NULL,
  error_code        TEXT,
  error_message     TEXT,
  output            TEXT,
  operator          TEXT NOT NULL,
  credential_source TEXT,
  recorded_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  seq               INTEGER NOT NULL,
  run_id            TEXT,
  batch_no          TEXT,
  at                TEXT NOT NULL,
  kind              TEXT NOT NULL,
  action            TEXT,
  action_kind       TEXT,
  step_id           TEXT,
  status            TEXT,
  error_code        TEXT,
  message           TEXT,
  operator          TEXT NOT NULL,
  credential_source TEXT,
  recorded_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS step_traces_by_run ON step_traces (run_id, id);
CREATE INDEX IF NOT EXISTS audit_by_run ON audit (run_id, id);

-- 只增不改：轨迹与审计的 UPDATE / DELETE 一律在数据库层被拒绝。
CREATE TRIGGER IF NOT EXISTS step_traces_no_update BEFORE UPDATE ON step_traces
BEGIN
  SELECT RAISE(ABORT, '${APPEND_ONLY_MARK}:step_traces');
END;

CREATE TRIGGER IF NOT EXISTS step_traces_no_delete BEFORE DELETE ON step_traces
BEGIN
  SELECT RAISE(ABORT, '${APPEND_ONLY_MARK}:step_traces');
END;

CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
BEGIN
  SELECT RAISE(ABORT, '${APPEND_ONLY_MARK}:audit');
END;

CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
BEGIN
  SELECT RAISE(ABORT, '${APPEND_ONLY_MARK}:audit');
END;
`;

/**
 * 版本 2：幂等 claim 表。
 *
 * 这张表与上面三张**性质不同**：它是「当前占用状态」而不是「执行事实」。
 *
 * - `step_traces` / `audit` 是举证链，只增不改（四个触发器直接拒绝改与删）；
 * - `idempotency_claims` 是**资源占用记录**：回执号要回填进来、人工释放要
 *   改状态、重新取得也要改状态——它天生是可变的。
 *
 * 唯一性落在 `UNIQUE (batch_no, catalog_version)` 上：同一批次 + 同一互认
 * 目录版本**只允许一行 claim**。「同一键只有一行」由数据库保证，而不是由
 * 应用层先查后插保证——先查后插在并发下会插出两行，唯一约束不会。
 *
 * 状态列用 CHECK 约束钉死固定词表，与 `step_traces.status` 同一套纪律：
 * 绕过应用的一次脚本导入也写不进脏状态。
 */
const MIGRATION_2_DDL = `
CREATE TABLE IF NOT EXISTS idempotency_claims (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key  TEXT NOT NULL,
  batch_no         TEXT NOT NULL,
  catalog_version  TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('claimed','submitted','receipted','released')),
  receipt_no       TEXT,
  run_id           TEXT,
  operator         TEXT,
  claimed_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  release_reason   TEXT,
  UNIQUE (batch_no, catalog_version)
);

CREATE INDEX IF NOT EXISTS idempotency_claims_by_key ON idempotency_claims (idempotency_key);
`;

/**
 * 版本 3：回执与逐条受理状态表（流程引擎⑧ 的落点）。
 *
 * 这两张表与上面三张的性质**又不一样**：
 *
 * - `step_traces` / `audit` 是举证链，只增不改（触发器直接拒绝改与删）；
 * - `idempotency_claims` 是资源占用记录（回执号要回填、释放要改状态）；
 * - `settlement_receipts` / `settlement_receipt_items` 是**结算事实的当前状态**：
 *   同一份回执重放时覆盖（不新增行），但**永不删除**。
 *
 * 「已受理条不回滚」落到存储层有两条硬保证：
 *
 * 1. 表上**没有**任何删除路径（应用层无 delete 口子，库里也无 DELETE 触发器
 *    之外的「清理」任务）；
 * 2. 条目状态的覆盖值**只来自平台给的 `rejected[]`**——本院没有任何代码路径
 *    能自己把一条 `accepted` 改成 `rejected`，因为覆盖用的是同一份回执重放。
 *
 * 唯一性落在 `(idempotency_key, receipt_no)` 与
 * `(idempotency_key, receipt_no, case_id)` 上：同一幂等键下的同一份回执
 * 重放不会插出第二行，也不会插出第二条同条目行。
 */
const MIGRATION_3_DDL = `
CREATE TABLE IF NOT EXISTS settlement_receipts (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_no         TEXT NOT NULL,
  catalog_version  TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  receipt_no       TEXT NOT NULL,
  verdict          TEXT NOT NULL CHECK (verdict IN ('matched','partial','mismatched','missing')),
  error_code       TEXT,
  submitted_count  INTEGER NOT NULL,
  accepted_count   INTEGER NOT NULL,
  rejected_count   INTEGER NOT NULL,
  operator         TEXT,
  recorded_at      TEXT NOT NULL,
  UNIQUE (idempotency_key, receipt_no)
);

CREATE TABLE IF NOT EXISTS settlement_receipt_items (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_no         TEXT NOT NULL,
  catalog_version  TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  receipt_no       TEXT NOT NULL,
  case_id          TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('accepted','rejected')),
  reason_code      TEXT,
  reason_zh        TEXT,
  reason_code_raw  TEXT,
  source_line_no   INTEGER,
  recorded_at      TEXT NOT NULL,
  UNIQUE (idempotency_key, receipt_no, case_id)
);

CREATE INDEX IF NOT EXISTS settlement_receipt_items_by_batch
  ON settlement_receipt_items (batch_no, id);
`;

/**
 * 版本 4：审计表加 `payload` 列（流程引擎⑨）。
 *
 * 批次状态迁移与双人确认记录要落库时，光有一句中文说明不够——事后没法按
 * 「哪个条目、哪个岗位、谁签的、从哪个状态迁到哪个状态」查，而那正是审计
 * 要回答的问题。所以给 `audit` 加一列结构化载荷（JSON 文本）。
 *
 * `audit` 的**只增不改**性质不变：四个 BEFORE UPDATE / BEFORE DELETE 触发器
 * 原样留着，加列不动它们。`ALTER TABLE ADD COLUMN` 在 SQLite 里是原地加列，
 * 不触发 UPDATE 触发器，因此迁移本身不会被「只增不改」拦下。
 *
 * 迁移写成**可重复执行**的样子（先看列在不在）：版本号已经能保证只跑一次，
 * 这里再兜一层，是为了让「拿一个旧库手工补一次迁移」也不会报错。
 */
const MIGRATION_4_DDL = `
ALTER TABLE audit ADD COLUMN payload TEXT;
`;

/**
 * 版本 5：批次表（`batches`）+ 步骤轨迹的 `(run_id, step_id)` 唯一性。
 *
 * ## `batches` 表：批次状态机落库
 *
 * 前四张表里，`runs` / `step_traces` / `audit` 记的是**执行事实**，
 * `idempotency_claims` 记的是**资源占用**；`batches` 记的是**批次当前状态**
 * ——「这批现在算什么、接下来该谁动手」。三者的可变性不同：
 *
 * - `step_traces` / `audit`：只增不改（触发器直接拒绝改与删）；
 * - `idempotency_claims`：可改（回执号回填、释放要改状态）；
 * - `batches`：**当前状态投影**，可改（状态机推进就是 UPDATE），
 *   但每一次迁移都会往 `audit` 追加一条 `batch_state_changed`，
 *   所以「为什么变成这样」始终有据可查。
 *
 * 状态列用 CHECK 约束钉死在固定词表内，与步骤状态同一套纪律：
 * 绕过应用的一次脚本导入也写不进脏状态。
 *
 * CHECK 表达式写成**带表名限定**的（`batches.status IN (...)`）是有意的：
 * SQLite 的报错只会把约束表达式原样带出来，带表名的话，运维看到的就是
 * `CHECK constraint failed: batches.status IN (...)`——一眼知道是哪张表的
 * 哪个列被拒了，而不是去猜「status 是什么表上的」。
 *
 * ## 为什么要给 `step_traces` 补唯一索引
 *
 * 语义是「一次运行里，每个步骤只留一条轨迹」——同一步跑两遍要么是重复
 * 记录（轨迹被撑脏），要么是重试（该另起一次运行，而不是同一运行里塞
 * 两行）。这个唯一性必须由数据库保证：应用层「先查后插」在并发下会插出
 * 两行，唯一索引不会。
 *
 * 用**唯一索引**而不是重建表加表级 UNIQUE 约束：SQLite 不支持
 * `ALTER TABLE ... ADD CONSTRAINT`，给既有表补唯一性只有两条路——重建表
 * （要复制数据、要重挂只增不改触发器、要处理历史重复行）或建唯一索引。
 * 唯一索引与表级 UNIQUE 约束的**强制语义完全一致**（同样的拒绝行为、
 * 同样的 `UNIQUE constraint failed: step_traces.run_id, step_traces.step_id`
 * 报错），风险却小得多。
 *
 * 迁移写成幂等的样子：`CREATE UNIQUE INDEX IF NOT EXISTS`，反复执行不重建。
 */
const MIGRATION_5_DDL = `
CREATE TABLE IF NOT EXISTS batches (
  batch_no            TEXT PRIMARY KEY,
  status              TEXT NOT NULL CHECK (batches.status IN (${sqlEnum(BATCH_STATUS_VOCABULARY)})),
  hold_reason         TEXT CHECK (batches.hold_reason IS NULL OR batches.hold_reason IN (${sqlEnum(HOLD_REASON_VOCABULARY)})),
  hold_reason_zh      TEXT,
  writeback_status    TEXT NOT NULL DEFAULT 'not_started' CHECK (batches.writeback_status IN (${sqlEnum(WRITEBACK_STATUS_VOCABULARY)})),
  confirmation_status TEXT NOT NULL DEFAULT 'not_required' CHECK (batches.confirmation_status IN (${sqlEnum(CONFIRMATION_STATUS_VOCABULARY)})),
  catalog_version     TEXT,
  idempotency_key     TEXT,
  receipt_no          TEXT,
  source_file         TEXT,
  last_run_id         TEXT,
  operator            TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS batches_by_status ON batches (status, updated_at);
CREATE INDEX IF NOT EXISTS batches_by_catalog ON batches (catalog_version);

CREATE UNIQUE INDEX IF NOT EXISTS idx_step_traces_run_step ON step_traces (run_id, step_id);
`;

/** 审计表的列名（用于迁移前的存在性检查）。 */
function auditColumns(db: DatabaseSync): string[] {
  return (db.prepare('PRAGMA table_info(audit)').all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

/**
 * 迁移清单（按版本号升序执行）。
 *
 * 迁移是**幂等**的：已执行的版本不会重跑，所以同一个库反复打开不会重建
 * 表、不会重挂触发器。
 */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'append_only_trail', up: (db) => db.exec(MIGRATION_1_DDL) },
  { version: 2, name: 'idempotency_claims', up: (db) => db.exec(MIGRATION_2_DDL) },
  { version: 3, name: 'settlement_receipts', up: (db) => db.exec(MIGRATION_3_DDL) },
  {
    version: 4,
    name: 'audit_payload',
    up: (db) => {
      if (auditColumns(db).includes('payload')) return;
      db.exec(MIGRATION_4_DDL);
    },
  },
  {
    version: 5,
    name: 'batch_state_and_trace_uniqueness',
    up: (db) => {
      // 旧库里若已有 (run_id, step_id) 重复行，唯一索引建不出来。
      // 这里**提前**查一遍并指名到具体行，而不是让 SQLite 原生错误冒出来——
      // 运维看到「UNIQUE constraint failed: step_traces.run_id」根本不知道
      // 哪一批、哪一步重了，更不知道下一步该做什么。
      if (!indexExists(db, 'idx_step_traces_run_step')) {
        const duplicates = findDuplicateStepTraces(db);
        if (duplicates.length > 0) {
          throw new MigrationConflictError(
            `旧库里有重复的步骤轨迹（同一运行号 + 同一步骤出现多行），无法建立唯一索引：${describeDuplicateTraces(
              duplicates,
            )}。轨迹表是只增不改的举证链，程序不会替你删行——请先把旧库归档留档，再让服务新建库重跑这一批核对。`,
            {
              conflict: 'duplicate_step_traces',
              migration_version: 5,
              duplicate_groups: duplicates.length,
              duplicates: duplicates.slice(0, 20),
            },
          );
        }
      }
      db.exec(MIGRATION_5_DDL);
    },
  },
];

/**
 * 执行待应用的迁移，返回本次实际执行的版本号列表。
 *
 * 幂等：同一库第二次调用返回空数组，已建的表与触发器原样保留。
 */
export function applyMigrations(db: DatabaseSync): number[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set(
    db
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((row) => Number((row as { version: number | bigint }).version)),
  );

  const executed: number[] = [];
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    db.exec('BEGIN');
    try {
      migration.up(db);
      db
        .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, new Date().toISOString());
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    executed.push(migration.version);
  }
  return executed;
}

/**
 * 打开（或建）一个 SQLite 库并把迁移跑到最新。
 *
 * `:memory:` 表示内存库（测试用）；文件路径的父目录会自动建好。
 */
export function openStoreDatabase(path: string): DatabaseSync {
  const isMemory = path === ':memory:';
  if (!isMemory) {
    mkdirSync(dirname(resolve(path)), { recursive: true });
  }
  const db = new DatabaseSync(path);
  // 并发写（WAL + busy_timeout）：常驻服务与运维 CLI 可能同时开同一个库。
  if (!isMemory) db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  try {
    applyMigrations(db);
  } catch (err) {
    // 迁移失败时不留着手柄：文件库还带着 WAL 句柄的话，运维接着用同一个
    // 库文件排查会撞上「database is locked」，把「迁移冲突」和「库被锁住」
    // 两件事混在一起。关掉再抛，错误信息才是干净的那一条。
    try {
      db.close();
    } catch {
      // 关库失败不掩盖原始错误——原始错误才是运维要处理的。
    }
    throw err;
  }
  return db;
}

/** 库里现有的表名（按字母序）。 */
export function listTables(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => String((row as { name: string }).name));
}

/** 某个索引是否已存在（迁移前置检查用）。 */
export function indexExists(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(name);
  return row !== undefined;
}

/**
 * 找出步骤轨迹里的重复分组：同一运行号 + 同一步骤出现多行。
 *
 * 查的是 `step_traces`——迁移版本 1 建的表。表还不存在时返回空数组
 * （迁移版本 5 一定在版本 1 之后，调用方不必先判断表在不在）。
 */
export function findDuplicateStepTraces(db: DatabaseSync): DuplicateStepTraceGroup[] {
  if (!listTables(db).includes('step_traces')) return [];
  const rows = db
    .prepare(
      `SELECT run_id, step_id, GROUP_CONCAT(id) AS ids
         FROM step_traces
        GROUP BY run_id, step_id
       HAVING COUNT(*) > 1
        ORDER BY run_id, step_id`,
    )
    .all() as Array<{ run_id: string; step_id: string; ids: string }>;
  return rows.map((row) => ({
    run_id: String(row.run_id),
    step_id: String(row.step_id),
    row_ids: String(row.ids)
      .split(',')
      .map((id) => Number(id))
      .sort((a, b) => a - b),
  }));
}

/** 把重复分组渲染成一句人能读的说明（指名运行号、步骤与行号）。 */
export function describeDuplicateTraces(groups: DuplicateStepTraceGroup[]): string {
  if (groups.length === 0) return '（无）';
  const head = groups
    .slice(0, 5)
    .map((group) => `运行 ${group.run_id} 的 ${group.step_id} 有 ${group.row_ids.length} 行（行号 ${group.row_ids.join('、')}）`)
    .join('；');
  const tail = groups.length > 5 ? `；另有 ${groups.length - 5} 组` : '';
  return `共 ${groups.length} 组，例如 ${head}${tail}`;
}

/**
 * 迁移状态快照（运维通道与升级自检用）。
 *
 * `current_version` 是**已应用的最高版本**——注意不是「已应用的最大版本号」：
 * 迁移是按版本号升序逐条应用的，已应用的版本必然是连续的 1..n。
 */
export interface MigrationState {
  /** 已应用的最高迁移版本；一个版本都没应用过时是 0。 */
  current_version: number;
  /** 待应用的迁移版本号（升序）。 */
  pending_versions: number[];
  /** 迁移账本（版本 → 名字）。 */
  applied: Array<{ version: number; name: string }>;
}

/** 读当前库的迁移状态（不施加任何迁移）。 */
export function inspectMigrationState(db: DatabaseSync): MigrationState {
  if (!listTables(db).includes('schema_migrations')) {
    return { current_version: 0, pending_versions: MIGRATIONS.map((m) => m.version), applied: [] };
  }
  const applied = (
    db
      .prepare('SELECT version, name FROM schema_migrations ORDER BY version')
      .all() as Array<{ version: number | bigint; name: string }>
  ).map((row) => ({ version: Number(row.version), name: String(row.name) }));
  const done = new Set(applied.map((row) => row.version));
  return {
    current_version: applied.length ? Math.max(...applied.map((row) => row.version)) : 0,
    pending_versions: MIGRATIONS.filter((m) => !done.has(m.version)).map((m) => m.version),
    applied,
  };
}

/** 库里现有的触发器名（按字母序）。 */
export function listTriggers(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
    .all()
    .map((row) => String((row as { name: string }).name));
}
