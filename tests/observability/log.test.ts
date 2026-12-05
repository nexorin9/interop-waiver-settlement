/**
 * 可观测性①：结构化日志 + 每批一行运行摘要 的单测。
 *
 * 这一组测试守六条线，缺一条都不算落地：
 *
 * 1. **日志行可 JSON.parse**——一行一个 JSON 文档，固定字段（时间 / 级别 /
 *    事件 / 批次号 / 步骤 id / 错误码 / 说明）每行都有。格式随人变就不叫日志。
 * 2. **级别与事件是固定词表**——越界即报固定错误码（`log_level_unknown` /
 *    `log_event_unknown`），不静默改写。「这批是超时了还是失败了」不能靠
 *    读句子猜。
 * 3. **凭据值一律不出现**——日志里搜不到任何凭据**值**；凭据**来源变量名**
 *    保留（事后要说得清这批用的哪套凭据）。
 * 4. **摘要四态分布之和等于批内条目数**——走**真实引擎**跑一批真实形态的
 *    样例，摘要的 tally 之和必须等于这批的条目数；对不上就不许写出去。
 * 5. **每批一行摘要写进日志并可被 `cli.ts batches` 读回来**——真起子进程跑
 *    `workflow`，再跑 `batches`，摘要在批次列表里挂得上。
 * 6. **日志落盘路径在项目子目录之外**——默认落在 round 根 `logs/`；落在项目
 *    子目录里要被拒（固定码 `log_dir_invalid`）：运行期数据不得进发布目录。
 *
 * 另外钉住两条纪律：**缺失 ≠ 零**（差异分类步没跑到时，条目数与四态分布
 * 都是 null 而不是 0）与**引擎事件词表 ⊆ 日志事件词表**（两处各写一份叫法，
 * 改了一处忘了另一处，日志与轨迹就对不上了）。
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';

import {
  FileLogSink,
  LOG_DIR_ENV_VAR,
  LOG_EVENTS,
  LOG_FIXED_FIELDS,
  LOG_LEVELS,
  MemoryLogSink,
  PROJECT_ROOT,
  StructuredLogger,
  assertLogDirOutsideProject,
  logFileName,
  redactLogRecord,
  resolveLogDir,
} from '../../src/observability/log.ts';
import {
  VERDICT_TALLY_KEYS,
  assertSummaryConsistent,
  emptyVerdictTally,
  readBatchSummaries,
  summaryFromLogRecord,
  summaryInvariants,
  summaryLineZh,
  summarizeRun,
} from '../../src/observability/summary.ts';
import {
  createRunObserver,
  logEventForEngineEvent,
  writeRunSummary,
} from '../../src/observability/run-logger.ts';
import { RUN_EVENT_KINDS, WorkflowEngine } from '../../src/workflow/engine.ts';
import { loadWorkflowDefinition } from '../../src/workflow/definition.ts';
import { createBusinessHandlers } from '../../src/workflow/handlers.ts';
import { WorkflowError } from '../../src/workflow/errors.ts';

const execFileAsync = promisify(execFile);

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT_DIR = join(HERE, '..', '..');
const CLI = join(PROJECT_ROOT_DIR, 'src', 'cli.ts');
const SAMPLE_XLSX = join(PROJECT_ROOT_DIR, 'tests', 'samples', 'waiver_batch_sample.xlsx');
const CATALOG = join(PROJECT_ROOT_DIR, 'tests', 'samples', 'catalog-snapshot.json');

/** 批次号用 ASCII：幂等键要放进 `Idempotency-Key` 请求头，值只能是可打印 ASCII。 */
const BATCH_NO = 'BATCH-EX-001';
const OPERATOR = '医保办对账岗·占位经办人';

/** 假凭据（只在本测试进程内存在，不连任何真实系统）。 */
const FAKE_ENV = {
  REGIONAL_PLATFORM_TOKEN: 'tok-regional-0123456789abcdef',
  HIS_TOKEN: 'tok-his-0123456789abcdef',
  HIS_DB_PASSWORD: 'pw-his-0123456789abcdef',
} as NodeJS.ProcessEnv;

const { definition } = loadWorkflowDefinition(join(PROJECT_ROOT_DIR, 'config', 'waiver-flow.yaml'));

/* ------------------------------------------------------------------ *
 * 临时目录
 * ------------------------------------------------------------------ */

let workDir: string;

before(() => {
  workDir = mkdtempSync(join(tmpdir(), 'waiver-observability-'));
});

after(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/** 造一个落盘到临时目录的日志器。 */
function makeLogger(dir: string, env: NodeJS.ProcessEnv = process.env): StructuredLogger {
  return new StructuredLogger({
    sink: new FileLogSink(join(dir, logFileName())),
    env,
    context: { operator: OPERATOR },
  });
}

/* ------------------------------------------------------------------ *
 * 1. 日志行可 JSON.parse
 * ------------------------------------------------------------------ */

test('日志行可 JSON.parse：固定字段每行都有，级别与事件落在固定词表内', () => {
  const sink = new MemoryLogSink();
  const logger = new StructuredLogger({ sink, env: FAKE_ENV });
  logger.info('run_started', { batch_no: 'BATCH-EX-001', message: '运行开始' });
  logger.debug('step_started', { batch_no: 'BATCH-EX-001', step_id: 'catalog_check' });
  logger.warn('step_finished', {
    batch_no: 'BATCH-EX-001',
    step_id: 'waiver_recompute',
    status: 'skipped',
    message: '院内侧未取到，本步跳过（不是失败）',
  });
  logger.error('step_finished', {
    batch_no: 'BATCH-EX-001',
    step_id: 'diff_classify',
    status: 'failed',
    error_code: 'catalog_not_found',
    message: '互认目录版本取不到',
  });

  assert.equal(sink.lines.length, 4, '每写一条就落一行');
  for (const line of sink.lines) {
    const record = JSON.parse(line) as Record<string, unknown>;
    for (const field of LOG_FIXED_FIELDS) {
      assert.ok(field in record, `固定字段 ${field} 每行都必须有`);
    }
    assert.ok((LOG_LEVELS as readonly string[]).includes(record['level'] as string));
    assert.ok((LOG_EVENTS as readonly string[]).includes(record['event'] as string));
    assert.match(String(record['ts']), /^\d{4}-\d{2}-\d{2}T/);
  }
});

test('级别与事件越界即报固定错误码，不静默改写', () => {
  const logger = new StructuredLogger({ sink: new MemoryLogSink(), env: FAKE_ENV });
  assert.throws(
    () => logger.log('trace' as never, 'run_started'),
    (err: unknown) => err instanceof WorkflowError && err.code === 'log_level_unknown',
  );
  assert.throws(
    () => logger.log('info', 'whatever_happened' as never),
    (err: unknown) => err instanceof WorkflowError && err.code === 'log_event_unknown',
  );
});

test('引擎事件词表是日志事件词表的子集（两处各写一份叫法会漏）', () => {
  for (const kind of RUN_EVENT_KINDS) {
    assert.ok(
      (LOG_EVENTS as readonly string[]).includes(kind),
      `引擎事件 ${kind} 必须在日志事件词表内`,
    );
    assert.equal(logEventForEngineEvent(kind), kind, '同名即同义，不另造叫法');
  }
  assert.equal(logEventForEngineEvent('some_future_engine_event'), 'engine_event');
});

/* ------------------------------------------------------------------ *
 * 2. 凭据值一律不出现
 * ------------------------------------------------------------------ */

test('凭据值一律不出现：日志行里搜不到值，凭据来源变量名保留', () => {
  const sink = new MemoryLogSink();
  const logger = new StructuredLogger({ sink, env: FAKE_ENV });
  logger.info('run_started', {
    batch_no: 'BATCH-EX-001',
    // 错误消息里混进了令牌——这正是要挡住的情形
    message: `提交失败：令牌 ${FAKE_ENV.REGIONAL_PLATFORM_TOKEN} 无效`,
    credential_source: 'REGIONAL_PLATFORM_TOKEN',
    nested: { detail: `密码是 ${FAKE_ENV.HIS_DB_PASSWORD}` },
    list: [`HIS_TOKEN=${FAKE_ENV.HIS_TOKEN}`],
  });

  const text = sink.lines.join('\n');
  assert.ok(!text.includes(FAKE_ENV.REGIONAL_PLATFORM_TOKEN!), '令牌值不得出现在日志里');
  assert.ok(!text.includes(FAKE_ENV.HIS_DB_PASSWORD!), '口令值不得出现在日志里');
  assert.ok(!text.includes(FAKE_ENV.HIS_TOKEN!), '令牌值不得出现在日志里');
  assert.ok(
    text.includes('REGIONAL_PLATFORM_TOKEN'),
    '凭据来源变量名要留着：事后要说得清这批用的哪套凭据',
  );

  const record = JSON.parse(sink.lines[0]) as Record<string, unknown>;
  const redacted = record['redacted_fields'];
  assert.ok(Array.isArray(redacted) && redacted.length > 0, '被抹过的字段要留痕');
});

test('抹除只动「恰好等于凭据值」的片段，普通文本不受影响', () => {
  const { record } = redactLogRecord(
    { note: '这是一句普通说明', cred: FAKE_ENV.REGIONAL_PLATFORM_TOKEN },
    FAKE_ENV,
  );
  assert.equal(record['note'], '这是一句普通说明');
  assert.equal(record['cred'], '***');
});

/* ------------------------------------------------------------------ *
 * 3. 摘要：四态之和等于批内条目数
 * ------------------------------------------------------------------ */

/** 跑一批真实形态的样例，返回引擎与运行号。 */
async function runSampleBatch(
  logger: StructuredLogger,
  options: { catalogAvailable?: boolean } = {},
): Promise<{ engine: WorkflowEngine; runId: string; batchNo: string }> {
  const snapshot = JSON.parse(readFileSync(CATALOG, 'utf8'));
  const inboxRoot = mkdtempSync(join(workDir, 'inbox-'));
  const batchDir = join(inboxRoot, 'inbox', 'waiver', BATCH_NO);
  mkdirSync(batchDir, { recursive: true });
  const filePath = join(batchDir, 'waiver_batch_sample.xlsx');
  rmSync(filePath, { force: true });
  copyFileSync(SAMPLE_XLSX, filePath);

  const engine = new WorkflowEngine({
    definition,
    handlers: createBusinessHandlers({
      catalog: {
        resolve: (version: string) =>
          options.catalogAvailable === false
            ? null
            : snapshot.version === version
              ? snapshot
              : null,
      },
    }),
    observer: createRunObserver(logger),
  });

  const candidate = {
    batch_no: BATCH_NO,
    file_path: filePath,
    file_name: 'waiver_batch_sample.xlsx',
    size_bytes: 1,
    stable: true,
    sibling_files: 0,
  };
  const outcome = await engine.trigger(candidate);
  assert.equal(outcome.outcome, 'executed', '这一批应当真的跑起来');
  assert.ok(outcome.run_id !== null);
  return { engine, runId: outcome.run_id!, batchNo: BATCH_NO };
}

test('摘要四态分布之和等于批内条目数（走真实引擎跑真实形态样例）', async () => {
  const logger = makeLogger(mkdtempSync(join(workDir, 'log-')));
  const { engine, runId } = await runSampleBatch(logger);
  const summary = writeRunSummary(logger, engine, runId);

  assert.equal(summary.record_count, 8, '样例批一共 8 条');
  assert.ok(summary.tally_total !== null);
  assert.equal(
    summary.tally_total,
    summary.record_count,
    '四态分布之和必须等于批内条目数',
  );
  const sum = VERDICT_TALLY_KEYS.reduce(
    (total, key) => total + (summary.verdict_tally?.[key] ?? 0),
    0,
  );
  assert.equal(sum, summary.record_count, '逐项相加也要等于条目数');
  assert.deepEqual(summaryInvariants(summary), [], '摘要不变量全过');
  assertSummaryConsistent(summary);
  assert.match(summaryLineZh(summary), /批次 BATCH-EX-001：8 条/);
});

test('摘要对不上时不写出去（四态之和 ≠ 条目数就报错）', () => {
  const bad = summarizeRun({
    batch_no: 'BATCH-EX-001',
    run_id: 'run-0001',
    record_count: 8,
    verdict_tally: { ...emptyVerdictTally(), consistent: 2 },
    steps: [{ status: 'done', error_code: null }],
  });
  const problems = summaryInvariants(bad);
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /四态分布之和 2 与批内条目数 8 不相等/);
  assert.throws(
    () => assertSummaryConsistent(bad),
    (err: unknown) => err instanceof WorkflowError && err.code === 'batch_summary_inconsistent',
  );
});

test('缺失 ≠ 零：差异分类步没跑到时条目数与四态分布都是 null，不是 0', async () => {
  const logger = makeLogger(mkdtempSync(join(workDir, 'log-')));
  // 目录取不到 → 第一步就挂 → 差异分类步根本没跑到
  const { engine, runId } = await runSampleBatch(logger, { catalogAvailable: false });
  const summary = writeRunSummary(logger, engine, runId);

  assert.equal(summary.record_count, null, '没归拢出分布就不能报条目数');
  assert.equal(summary.verdict_tally, null);
  assert.equal(summary.tally_total, null);
  assert.match(summaryLineZh(summary), /差异分类未跑到，四态分布未知/);
  assert.deepEqual(summaryInvariants(summary), []);
});

test('错误码按码计数：同一码多次只记一条，次数累加', () => {
  const summary = summarizeRun({
    batch_no: 'BATCH-EX-001',
    run_id: 'run-0001',
    record_count: null,
    verdict_tally: null,
    steps: [
      { status: 'failed', error_code: 'catalog_not_found' },
      { status: 'failed', error_code: 'catalog_not_found' },
      { status: 'timeout', error_code: 'step_timeout' },
      { status: 'skipped', error_code: null },
      { status: 'done', error_code: null },
    ],
  });
  assert.deepEqual(summary.error_counts, { catalog_not_found: 2, step_timeout: 1 });
  assert.deepEqual(summary.step_counts, { done: 1, skipped: 1, failed: 2, timeout: 1 });
});

/* ------------------------------------------------------------------ *
 * 4. 每批一行摘要写进日志并可被 cli.ts batches 读回来
 * ------------------------------------------------------------------ */

test('每批一行摘要：写进日志文件，cli.ts batches 读回来挂到批次上', async () => {
  const logDir = mkdtempSync(join(workDir, 'logdir-'));
  const dbPath = join(mkdtempSync(join(workDir, 'db-')), 'waiver.db');
  const inboxRoot = mkdtempSync(join(workDir, 'inbox-'));
  const batchDir = join(inboxRoot, BATCH_NO);
  mkdirSync(batchDir, { recursive: true });
  copyFileSync(SAMPLE_XLSX, join(batchDir, 'waiver_batch_sample.xlsx'));

  const run = await execFileAsync(
    process.execPath,
    [
      CLI,
      'workflow',
      '--root',
      PROJECT_ROOT_DIR,
      '--inbox',
      inboxRoot,
      '--db',
      dbPath,
      '--operator',
      OPERATOR,
      '--log-dir',
      logDir,
    ],
    { cwd: PROJECT_ROOT_DIR, encoding: 'utf8' },
  );
  const payload = JSON.parse(run.stdout) as {
    summaries: Array<{ batch_no: string; record_count: number; tally_total: number }>;
  };
  assert.equal(payload.summaries.length, 1, '一批一次运行 = 摘要一行');
  assert.equal(payload.summaries[0]!.batch_no, BATCH_NO);
  assert.equal(payload.summaries[0]!.tally_total, payload.summaries[0]!.record_count);

  // 日志文件里恰好一行 batch_summary
  const logFiles = readdirSyncLogFiles(logDir);
  assert.equal(logFiles.length, 1, '日志目录里落一个按日轮转的日志文件');
  const lines = readFileSync(logFiles[0]!, 'utf8').split('\n').filter((line) => line.trim() !== '');
  const summaryLines = lines.filter((line) => {
    const record = JSON.parse(line) as Record<string, unknown>;
    return record['event'] === 'batch_summary';
  });
  assert.equal(summaryLines.length, 1, '每批一行摘要');
  for (const line of lines) {
    JSON.parse(line); // 每行都得是合法 JSON
  }

  // 读回来
  const readBack = readBatchSummaries(logDir);
  assert.equal(readBack.length, 1);
  assert.equal(readBack[0]!.batch_no, BATCH_NO);
  assert.equal(readBack[0]!.tally_total, readBack[0]!.record_count);

  // cli.ts batches 读得到
  const batches = await execFileAsync(
    process.execPath,
    [CLI, 'batches', '--db', dbPath, '--log-dir', logDir],
    { cwd: PROJECT_ROOT_DIR, encoding: 'utf8' },
  );
  const list = JSON.parse(batches.stdout) as {
    batches: Array<{ batch_no: string; summary: { record_count: number; tally_total: number } | null }>;
    summaries: Array<{ batch_no: string }>;
  };
  const row = list.batches.find((item) => item.batch_no === BATCH_NO);
  assert.ok(row !== undefined, '批次列表里应有这一批');
  assert.ok(row!.summary !== null, '批次上要挂得上摘要');
  assert.equal(row!.summary!.tally_total, row!.summary!.record_count);
  assert.equal(list.summaries.length, 1);
});

/* ------------------------------------------------------------------ *
 * 5. 日志落盘路径
 * ------------------------------------------------------------------ */

test('日志落在项目子目录之外：默认 round 根 logs/，落在项目内要被拒', () => {
  const defaultDir = resolveLogDir({ env: {} });
  assert.ok(
    !defaultDir.startsWith(`${resolve(PROJECT_ROOT)}${sep}`),
    `默认日志目录 ${defaultDir} 不得落在项目子目录 ${PROJECT_ROOT} 内`,
  );
  assert.equal(defaultDir, resolve(PROJECT_ROOT, '..', 'logs'), '默认落在 round 根 logs/');

  const overridden = resolveLogDir({ env: { [LOG_DIR_ENV_VAR]: '/var/log/waiver' } as NodeJS.ProcessEnv });
  assert.equal(overridden, '/var/log/waiver', '环境变量可覆盖');

  assert.throws(
    () => assertLogDirOutsideProject(join(PROJECT_ROOT, 'logs')),
    (err: unknown) => err instanceof WorkflowError && err.code === 'log_dir_invalid',
  );
  assert.equal(
    assertLogDirOutsideProject('/var/log/waiver'),
    '/var/log/waiver',
    '项目子目录之外的目录放行',
  );
});

test('日志文件按日轮转，落在给定目录里', () => {
  const dir = mkdtempSync(join(workDir, 'logdir-'));
  const logger = makeLogger(dir);
  logger.info('run_started', { batch_no: BATCH_NO, message: 'x' });
  const expected = join(dir, logFileName());
  assert.ok(existsSync(expected), `日志文件应落在 ${expected}`);
  assert.match(logFileName(), /^waiver-\d{4}-\d{2}-\d{2}\.log$/, '按日轮转');
  assert.equal(
    logFileName(new Date('2026-11-30T09:00:00Z')),
    'waiver-2026-11-30.log',
    '文件名用 UTC 日期',
  );
});

/* ------------------------------------------------------------------ *
 * 辅助
 * ------------------------------------------------------------------ */

/** 日志目录里的日志文件（读回来时用）。 */
function readdirSyncLogFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name: string) => name.startsWith('waiver-') && name.endsWith('.log'))
    .sort()
    .map((name: string) => join(dir, name));
}

/** 摘要行还原（读模型侧）。 */
test('摘要行能原样还原成结构化摘要', () => {
  const summary = summarizeRun({
    batch_no: 'BATCH-EX-001',
    run_id: 'run-0001',
    record_count: 8,
    verdict_tally: { consistent: 2, difference: 1, undetermined: 5, refuse: 0 },
    steps: [{ status: 'done', error_code: null }],
    hold_reason: 'awaiting_confirmation',
    batch_state: 'held',
  });
  const sink = new MemoryLogSink();
  const logger = new StructuredLogger({ sink, env: FAKE_ENV });
  logger.info('batch_summary', {
    batch_no: summary.batch_no,
    message: summaryLineZh(summary),
    record_count: summary.record_count,
    tally_total: summary.tally_total,
    verdict_tally: summary.verdict_tally,
    step_counts: summary.step_counts,
    error_counts: summary.error_counts,
    duration_ms: summary.duration_ms,
    hold_reason: summary.hold_reason,
    catalog_version: summary.catalog_version,
    batch_state: summary.batch_state,
    run_id: summary.run_id,
  });
  const restored = summaryFromLogRecord(JSON.parse(sink.lines[0]!) as never);
  assert.ok(restored !== null);
  assert.deepEqual(restored!.verdict_tally, summary.verdict_tally);
  assert.equal(restored!.record_count, 8);
  assert.equal(restored!.hold_reason, 'awaiting_confirmation');
  assert.equal(restored!.batch_state, 'held');
});
