/**
 * 运维通道测试（`cli.ts` 的五个子命令）。
 *
 * ## 这组测试守什么
 *
 * 运维通道的契约只有一条：**stdout 恰好一个 JSON 文档**。机器接得住
 * （`jq` 直接管道），人读得懂（失败也是 JSON，带固定错误码）。因此：
 *
 * - 五个子命令的 stdout 都必须能被 `JSON.parse` 解析；
 * - 失败时 stdout 仍是 JSON 文档，退出码非零，stderr 另给一行中文摘要；
 * - `verify-creds` 缺变量时非零退出并**指名变量名**，报告里**只有名字没有值**；
 * - 凭据不齐时**拒绝启动**并指名缺哪个变量，且**没有任何 mock 旁路开关**；
 * - `replay` **先查回执**、查不到才用**同一幂等键**重投，**不新开批次**。
 *
 * ## 为什么用真 HTTP 替身验 `replay`
 *
 * `replay` 的要害是「重投的那一笔和第一次是同一笔」。这件事只有在**真的
 * 发过一次 HTTP**、平台侧真的按幂等键去重之后才验得动：替身按
 * `Idempotency-Key` 去重，同一个键第二次到达时返回第一次的回执、不再受理
 * 一次——平台侧「只有一笔结算」这件事因此是可以被数出来的。
 *
 * 替身只在 `tests/` 里（`tests/contract/stub-platform.ts`），产品的集成面
 * 永远是真实端点。
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';

import { startRegionalStub, type RegionalStub } from '../contract/stub-platform.ts';
import { openStoreDatabase } from '../../src/store/schema.ts';
import { SqliteIdempotencyClaimStore } from '../../src/workflow/idempotency.ts';
import { assertServiceCredentials, checkCredentials } from '../../src/ops/credentials.ts';
import { OPS_COMMANDS } from '../../src/ops/index.ts';
import { OPS_ERROR_CODES } from '../../src/ops/protocol.ts';

const execFileAsync = promisify(execFile);

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = join(PROJECT_ROOT, 'src', 'cli.ts');
const SAMPLE_XLSX = join(PROJECT_ROOT, 'tests', 'samples', 'waiver_batch_sample.xlsx');
const CATALOG = join(PROJECT_ROOT, 'tests', 'samples', 'catalog-snapshot.json');
const AUTHORITY = join(PROJECT_ROOT, 'tests', 'samples', 'authority-snapshot.json');

/**
 * 批次号用 ASCII。
 *
 * 幂等键 `<批次号>-<互认目录版本>` 要放进 `Idempotency-Key` 请求头，值只能是
 * 可打印 ASCII——批次号带中文时 `fetch` 会在发包之前就抛 TypeError。结算
 * 清单的批次流水号本来就是 ASCII 的，因此测试也用 ASCII 批次号。
 */
const BATCH_NO = 'BATCH-EX-001';
const CATALOG_VERSION = 'CAT-EX-A';
const OPERATOR = '医保办对账岗·占位经办人';
const TOKEN = 'placeholder-token';

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** 跑一条 CLI 命令（异步——替身服务器要在同一进程里接着响应）。 */
async function runCli(
  args: string[],
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<CliResult> {
  const env = options.env ?? process.env;
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      cwd: PROJECT_ROOT,
      env,
      encoding: 'utf8',
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const failure = err as { stdout?: string; stderr?: string; code?: number };
    return {
      code: failure.code ?? 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
}

/** 解析 stdout（必须是一个 JSON 文档）。 */
function parseJson(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout) as Record<string, unknown>;
}

let workspace = '';
let dbPath = '';

before(async () => {
  workspace = join(tmpdir(), `waiver-ops-${process.pid}-${Date.now()}`);
  const inbox = join(workspace, 'inbox', 'waiver', BATCH_NO);
  mkdirSync(inbox, { recursive: true });
  copyFileSync(SAMPLE_XLSX, join(inbox, '明细.xlsx'));
  dbPath = join(workspace, 'waiver.db');

  // 先跑一轮核对，把留痕库、批次状态与运行轨迹落下来。
  const seeded = await runCli([
    'workflow',
    '--root',
    '.',
    '--inbox',
    join(workspace, 'inbox', 'waiver'),
    '--db',
    dbPath,
    '--catalog',
    CATALOG,
    '--authority',
    AUTHORITY,
    '--operator',
    OPERATOR,
  ]);
  assert.equal(seeded.code, 0, `预置批次失败：${seeded.stderr}`);
});

after(() => {
  if (workspace !== '') rmSync(workspace, { recursive: true, force: true });
});

/* ================================================================== *
 * 一、五个子命令的 stdout 都是一个 JSON 文档
 * ================================================================== */

test('五个子命令的 stdout 都能被 JSON.parse 解析（stdout 恰好一个 JSON 文档）', async () => {
  const calls: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [
    { command: 'batches', args: ['batches', '--db', dbPath] },
    { command: 'rerun', args: ['rerun', '--db', dbPath, '--batch-no', BATCH_NO] },
    {
      command: 'export',
      args: [
        'export',
        '--db',
        dbPath,
        '--batch-no',
        BATCH_NO,
        '--out',
        join(workspace, 'ledger.csv'),
        '--catalog',
        CATALOG,
      ],
    },
    { command: 'verify-creds', args: ['verify-creds'] },
    {
      command: 'replay',
      args: ['replay', '--db', dbPath, '--batch-no', BATCH_NO, '--catalog', CATALOG],
      env: {
        ...process.env,
        REGIONAL_PLATFORM_BASE_URL: 'https://placeholder.invalid',
        REGIONAL_PLATFORM_TOKEN: TOKEN,
      },
    },
  ];

  assert.equal(calls.length, OPS_COMMANDS.length, '五个子命令都要过一遍');

  for (const call of calls) {
    const result = await runCli(call.args, { env: call.env });
    let parsed: Record<string, unknown>;
    // 关键断言：stdout **整体**就是一个 JSON 文档（后面没有半截文本）。
    assert.doesNotThrow(() => {
      parsed = parseJson(result.stdout);
    }, `${call.command} 的 stdout 不是合法 JSON：${result.stdout.slice(0, 200)}`);
    assert.equal(parsed!['command'], call.command, `${call.command} 的 JSON 文档没有自报命令名`);
    assert.equal(typeof parsed!['ok'], 'boolean', `${call.command} 的 JSON 文档没有 ok 字段`);
  }
});

test('子命令的 stdout 能直接管道给 jq（本机装了 jq 才验这一条）', async (t) => {
  const probe = await runCli(['batches', '--db', dbPath]);
  assert.equal(probe.code, 0);
  let jq: string;
  try {
    // 用管道把 stdout 交给 jq：jq 解析失败会非零退出。
    const { stdout } = await execFileAsync(
      '/bin/sh',
      ['-c', `"${process.execPath}" "${CLI}" batches --db "${dbPath}" | jq -r '.batches[0].batch_no'`],
      { cwd: PROJECT_ROOT, encoding: 'utf8' },
    );
    jq = stdout.trim();
  } catch (err) {
    const failure = err as { stderr?: string };
    // 本机没有 jq：跳过这一条，不假装通过。
    t.skip(`本机没有 jq（${failure.stderr ?? '未知原因'}），跳过管道验证`);
    return;
  }
  assert.equal(jq, BATCH_NO, 'jq 从 stdout 里取到的批次号不对');
  assert.ok(probe.stdout.length > 0);
});

test('失败也是 JSON：参数不全时 stdout 仍是 JSON 文档，退出码非零，stderr 有一行摘要', async () => {
  const result = await runCli(['batches']);
  assert.notEqual(result.code, 0, '缺 --db 必须非零退出');
  const parsed = parseJson(result.stdout);
  assert.equal(parsed['ok'], false);
  const error = parsed['error'] as { code: string; message: string; details: Record<string, unknown> };
  assert.equal(error.code, 'ops_bad_request');
  assert.ok((OPS_ERROR_CODES as readonly string[]).includes(error.code), '错误码必须在固定词表内');
  assert.equal(error.details['missing_param'], 'db');
  assert.match(result.stderr, /ops_bad_request/, 'stderr 要带固定错误码，便于对账');
});

/* ================================================================== *
 * 二、凭据自检与服务启动闸门
 * ================================================================== */

test('verify-creds：缺变量时非零退出并指名变量名', async () => {
  const result = await runCli(['verify-creds', '--scope', 'regional_platform'], {
    env: { PATH: process.env.PATH ?? '' },
  });
  assert.notEqual(result.code, 0, '缺凭据必须非零退出');
  const parsed = parseJson(result.stdout);
  assert.equal(parsed['ok'], false);
  const missing = parsed['missing'] as string[];
  assert.ok(missing.includes('REGIONAL_PLATFORM_BASE_URL'), '要指名缺哪个变量');
  assert.ok(missing.includes('REGIONAL_PLATFORM_TOKEN'), '要指名缺哪个变量');
  assert.match(String(parsed['message_zh']), /REGIONAL_PLATFORM_TOKEN/);
});

test('verify-creds：报告里只有变量名，没有凭据值', async () => {
  const secret = 'super-secret-token-value-987654';
  const result = await runCli(['verify-creds', '--scope', 'regional_platform'], {
    env: {
      PATH: process.env.PATH ?? '',
      REGIONAL_PLATFORM_BASE_URL: 'https://placeholder.invalid',
      REGIONAL_PLATFORM_TOKEN: secret,
    },
  });
  assert.equal(result.code, 0, '凭据齐了应当零退出');
  assert.ok(!result.stdout.includes(secret), '报告里不许出现凭据值');
  assert.ok(result.stdout.includes('REGIONAL_PLATFORM_TOKEN'), '报告里要有变量名');
  const parsed = parseJson(result.stdout);
  assert.equal(parsed['ok'], true);
});

test('缺凭据时服务启动被拒并指名变量（assertServiceCredentials 抛固定码）', () => {
  assert.throws(
    () => assertServiceCredentials({}),
    (err: unknown) => {
      const failure = err as { code?: string; message?: string; details?: Record<string, unknown> };
      assert.equal(failure.code, 'ops_credentials_incomplete');
      const missing = failure.details?.['missing_env_vars'] as string[];
      assert.ok(missing.includes('REGIONAL_PLATFORM_BASE_URL'));
      assert.ok(missing.includes('REGIONAL_PLATFORM_TOKEN'));
      assert.match(String(failure.message), /拒绝启动/);
      return true;
    },
  );
  // 区域平台凭据齐了、院内侧还没配 → 仍然拒绝启动（对接规范第 7 节：八把凭据
  // 逐条都要有，缺哪一把指名哪一把）。
  assert.throws(
    () =>
      assertServiceCredentials({
        REGIONAL_PLATFORM_BASE_URL: 'https://placeholder.invalid',
        REGIONAL_PLATFORM_TOKEN: 't',
      }),
    (err: unknown) => {
      const failure = err as { details?: Record<string, unknown> };
      const missing = failure.details?.['missing_env_vars'] as string[];
      assert.ok(missing.includes('HIS_DB_HOST'), '院内侧缺的那几把也要逐条点名');
      assert.ok(!missing.includes('REGIONAL_PLATFORM_TOKEN'), '齐了的不该再被点名');
      return true;
    },
  );
  // 八把都齐了才过得去。
  assert.doesNotThrow(() =>
    assertServiceCredentials({
      REGIONAL_PLATFORM_BASE_URL: 'https://placeholder.invalid',
      REGIONAL_PLATFORM_TOKEN: 't',
      HIS_DB_HOST: 'h',
      HIS_DB_PORT: '1521',
      HIS_DB_USER: 'u',
      HIS_DB_PASSWORD: 'p',
      HIS_BASE_URL: 'https://his.invalid',
      HIS_TOKEN: 'tok',
    }),
  );
  const report = checkCredentials({}, { scope: 'service' });
  assert.equal(report.ok, false);
  assert.equal(report.missing.length, 8, '八把凭据逐条点名');
});

test('没有 mock 旁路开关：伪造的放行开关一律不生效', async () => {
  // 环境变量里塞各种「放行」开关。
  const bypassEnv = {
    PATH: process.env.PATH ?? '',
    WAIVER_ALLOW_MISSING_CREDENTIALS: '1',
    WAIVER_MOCK: 'true',
    WAIVER_SKIP_CREDENTIALS: 'true',
  };
  const result = await runCli(
    ['verify-creds', '--scope', 'regional_platform', '--allow-missing', 'true', '--mock', 'true'],
    { env: bypassEnv },
  );
  assert.notEqual(result.code, 0, '旁路开关不许放行');
  const parsed = parseJson(result.stdout);
  assert.equal(parsed['ok'], false);
  assert.ok((parsed['missing'] as string[]).includes('REGIONAL_PLATFORM_TOKEN'));

  // 重投这条路上同样没有旁路：缺凭据直接拒绝执行。
  const replay = await runCli(['replay', '--db', dbPath, '--batch-no', BATCH_NO], {
    env: bypassEnv,
  });
  assert.notEqual(replay.code, 0, '重投缺凭据必须拒绝执行');
  const replayDoc = parseJson(replay.stdout);
  const error = replayDoc['error'] as { code: string; details: Record<string, unknown> };
  assert.equal(error.code, 'ops_credentials_incomplete');
  assert.ok((error.details['missing_env_vars'] as string[]).includes('REGIONAL_PLATFORM_TOKEN'));
});

test('源码里没有「跳过凭据检查」的开关（去掉注释后扫）', () => {
  const files = [
    'src/cli.ts',
    'src/ops/protocol.ts',
    'src/ops/credentials.ts',
    'src/ops/commands.ts',
    'src/ops/replay.ts',
    'src/ops/index.ts',
  ];
  const code = files
    .map((file) => readFileSync(join(PROJECT_ROOT, file), 'utf8'))
    .join('\n')
    // 去掉块注释的星号行与行注释，只扫真正的代码。
    .replace(/^\s*\*.*$/gm, '')
    .replace(/^\s*\/\/.*$/gm, '');
  assert.equal(
    /mock|bypass|allow_missing|skip_credential|insecure/i.test(code),
    false,
    '产品代码里不许出现跳过凭据检查的开关',
  );
});

/* ================================================================== *
 * 三、batches / rerun / export
 * ================================================================== */

test('batches：批次列表带批次状态与挂起原因', async () => {
  const result = await runCli(['batches', '--db', dbPath]);
  assert.equal(result.code, 0);
  const parsed = parseJson(result.stdout);
  const batches = parsed['batches'] as Array<Record<string, unknown>>;
  assert.equal(batches.length, 1);
  const batch = batches[0];
  assert.equal(batch['batch_no'], BATCH_NO);
  assert.equal(batch['status'], 'held', '这批有待确认条目，应停在 held');
  assert.equal(batch['hold_reason'], 'awaiting_confirmation');
  assert.equal(batch['run_status'], 'completed');
  assert.equal(parsed['limit'], 20, '默认页大小');
});

test('batches：单批详情把批次状态与运行状态分开（两件事不撞键）', async () => {
  const result = await runCli(['batches', '--db', dbPath, '--batch-no', BATCH_NO]);
  assert.equal(result.code, 0);
  const parsed = parseJson(result.stdout);
  const batch = parsed['batch'] as Record<string, unknown>;
  assert.equal(batch['status'], 'held', '批次状态是 held');
  const run = batch['run'] as Record<string, unknown>;
  assert.equal(run['status'], 'completed', '运行状态是 completed');
  assert.notEqual(batch['status'], run['status'], '批次状态与运行状态不能混成同一个键');
  const runs = parsed['runs'] as unknown[];
  assert.ok(runs.length >= 1);
});

test('batches：批次不存在时报固定码', async () => {
  const result = await runCli(['batches', '--db', dbPath, '--batch-no', '不存在的批次']);
  assert.notEqual(result.code, 0);
  const parsed = parseJson(result.stdout);
  const error = parsed['error'] as { code: string };
  assert.equal(error.code, 'ops_batch_not_found');
});

test('rerun：用同一批次号再跑一轮，前一轮的轨迹一条不少', async () => {
  const before = parseJson((await runCli(['batches', '--db', dbPath, '--batch-no', BATCH_NO])).stdout);
  const runsBefore = (before['runs'] as unknown[]).length;
  const tracesBefore = countTraces(dbPath);

  const result = await runCli([
    'rerun',
    '--db',
    dbPath,
    '--batch-no',
    BATCH_NO,
    '--catalog',
    CATALOG,
    '--authority',
    AUTHORITY,
    '--operator',
    OPERATOR,
  ]);
  assert.equal(result.code, 0);
  const parsed = parseJson(result.stdout);
  assert.equal(parsed['outcome'], 'executed');
  assert.equal(parsed['batch_no'], BATCH_NO, '重跑不换批次号');
  const steps = parsed['steps'] as Array<Record<string, unknown>>;
  assert.equal(steps.length, 8, '八步都要跑');
  assert.equal(steps[0]['step_id'], 'catalog_check');

  const after = parseJson((await runCli(['batches', '--db', dbPath, '--batch-no', BATCH_NO])).stdout);
  const runsAfter = (after['runs'] as unknown[]).length;
  assert.equal(runsAfter, runsBefore + 1, '重跑是新一轮运行');

  // 轨迹只增不改：重跑**追加**一轮八步，前面几轮的一条都没少。
  assert.equal(
    countTraces(dbPath),
    tracesBefore + 8,
    '重跑是追加轨迹，前一轮的轨迹一条不少',
  );
});

/** 库里有多少条步骤轨迹。 */
function countTraces(path: string): number {
  const db = openStoreDatabase(path);
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM step_traces').get() as { n: number };
    return Number(row.n);
  } finally {
    db.close();
  }
}

test('export：CSV 与 xlsx 两版都落盘，结论分布与判定内核一致', async () => {
  const csv = join(workspace, 'export-ledger.csv');
  const xlsx = join(workspace, 'export-ledger.xlsx');
  const result = await runCli([
    'export',
    '--db',
    dbPath,
    '--batch-no',
    BATCH_NO,
    '--out',
    csv,
    '--xlsx',
    xlsx,
    '--catalog',
    CATALOG,
  ]);
  assert.equal(result.code, 0);
  const parsed = parseJson(result.stdout);
  assert.equal(parsed['rows'], 8);
  assert.equal(parsed['batch_no'], BATCH_NO);
  const tally = parsed['tally'] as Record<string, number>;
  assert.equal(tally['consistent'], 2);
  assert.equal(tally['difference'], 1);
  assert.equal(tally['undetermined'], 5);
  assert.ok(existsSync(csv), 'CSV 要落盘');
  assert.ok(existsSync(xlsx), 'xlsx 要落盘');
  const text = readFileSync(csv, 'utf8');
  assert.match(text, /原文行号/, '核对表要有原文行号列');
  assert.match(text, /依据条款号/, '核对表要有依据条款号列');
  assert.match(text, /CASE-L0004/);
});

/* ================================================================== *
 * 四、JSON 入参
 * ================================================================== */

test('JSON 入参：--payload-json 与 --payload 文件都能用，命令行覆盖 JSON', async () => {
  const fromInline = join(workspace, 'inline.csv');
  const inline = await runCli([
    'export',
    '--payload-json',
    JSON.stringify({ out: fromInline, catalog: CATALOG, db: dbPath, 'batch-no': BATCH_NO }),
  ]);
  assert.equal(inline.code, 0, inline.stderr);
  assert.ok(existsSync(fromInline), 'JSON 入参里的 out 要生效');

  // 命令行覆盖 JSON：两个 out 给了，以命令行的为准。
  const fromFlag = join(workspace, 'flag-wins.csv');
  const overridden = await runCli([
    'export',
    '--payload-json',
    JSON.stringify({ out: fromInline, catalog: CATALOG, db: dbPath, 'batch-no': BATCH_NO }),
    '--out',
    fromFlag,
  ]);
  assert.equal(overridden.code, 0);
  assert.ok(existsSync(fromFlag), '命令行覆盖 JSON 入参');
  assert.equal(parseJson(overridden.stdout)['out_csv'], fromFlag);

  // 从文件读 JSON 入参。
  const payloadFile = join(workspace, 'payload.json');
  const fromFile = join(workspace, 'from-file.csv');
  writeFileSync(
    payloadFile,
    JSON.stringify({ out: fromFile, catalog: CATALOG, db: dbPath, 'batch-no': BATCH_NO }),
    'utf8',
  );
  const fileRun = await runCli(['export', '--payload', payloadFile]);
  assert.equal(fileRun.code, 0, fileRun.stderr);
  assert.ok(existsSync(fromFile));
});

test('JSON 入参不是对象时报固定码', async () => {
  const result = await runCli(['export', '--payload-json', '[1,2,3]']);
  assert.notEqual(result.code, 0);
  const parsed = parseJson(result.stdout);
  const error = parsed['error'] as { code: string };
  assert.equal(error.code, 'ops_input_invalid');
});

/* ================================================================== *
 * 五、replay：先查回执，同一幂等键重投，不新开批次
 * ================================================================== */

test('replay：先查回执，查不到才用同一幂等键重投，平台侧只结算一笔', async () => {
  // 另起一个库与批次：这一轮要专门验「重投」。
  const replayWorkspace = join(workspace, 'replay');
  const inbox = join(replayWorkspace, 'inbox', 'waiver', BATCH_NO);
  mkdirSync(inbox, { recursive: true });
  copyFileSync(SAMPLE_XLSX, join(inbox, '明细.xlsx'));
  const replayDb = join(replayWorkspace, 'waiver.db');

  const seeded = await runCli([
    'workflow',
    '--root',
    '.',
    '--inbox',
    join(replayWorkspace, 'inbox', 'waiver'),
    '--db',
    replayDb,
    '--catalog',
    CATALOG,
    '--authority',
    AUTHORITY,
    '--operator',
    OPERATOR,
  ]);
  assert.equal(seeded.code, 0, seeded.stderr);

  // 落一条 claim：这批提交过（超时了，回执没回来），但本院没落回执。
  const db = openStoreDatabase(replayDb);
  try {
    const claims = new SqliteIdempotencyClaimStore(db, { operator: OPERATOR });
    const decision = await claims.claim(
      { batch_no: BATCH_NO, catalog_version: CATALOG_VERSION },
      { run_id: 'run-replay-seed' },
    );
    assert.equal(decision.acquired, true);
    assert.equal(decision.idempotency_key, `${BATCH_NO}-${CATALOG_VERSION}`);
  } finally {
    db.close();
  }

  let stub: RegionalStub | null = null;
  try {
    stub = await startRegionalStub({ token: TOKEN });
    const env = {
      ...process.env,
      REGIONAL_PLATFORM_BASE_URL: stub.url,
      REGIONAL_PLATFORM_TOKEN: TOKEN,
    };

    // 第一次重投：查不到回执 → 用同一幂等键重投。
    const first = await runCli(
      ['replay', '--db', replayDb, '--batch-no', BATCH_NO, '--catalog', CATALOG],
      { env },
    );
    assert.equal(first.code, 0, first.stderr);
    const firstDoc = parseJson(first.stdout);
    assert.equal(firstDoc['outcome'], 'resubmitted');
    assert.equal(firstDoc['idempotency_key'], `${BATCH_NO}-${CATALOG_VERSION}`);
    assert.equal(firstDoc['batch_no'], BATCH_NO, '重投不换批次号');
    assert.equal(firstDoc['outbound_calls'], 1);
    assert.equal(firstDoc['receipt_verdict'], 'matched');

    // 平台侧：只有一笔结算，键就是那一个。
    assert.equal(stub.settlements.size, 1, '平台侧只应有一笔结算');
    assert.ok(stub.settlements.has(`${BATCH_NO}-${CATALOG_VERSION}`));
    assert.equal(stub.hits.length, 1);
    assert.equal(stub.hits[0].idempotency_key, `${BATCH_NO}-${CATALOG_VERSION}`);
    const body = JSON.parse(stub.hits[0].body) as { batch_no: string };
    assert.equal(body.batch_no, BATCH_NO, '报文里的批次号一个都没改');

    // 第二次重投：本院已有回执 → 一次都不多发。
    const second = await runCli(
      ['replay', '--db', replayDb, '--batch-no', BATCH_NO, '--catalog', CATALOG],
      { env },
    );
    assert.equal(second.code, 0, second.stderr);
    const secondDoc = parseJson(second.stdout);
    assert.equal(secondDoc['outcome'], 'already_receipted');
    assert.equal(secondDoc['outbound_calls'], 0, '已有回执就不该再发');
    assert.equal(stub.hits.length, 1, '第二次重投没有产生新的外发调用');
    assert.equal(stub.settlements.size, 1, '平台侧仍然只有一笔结算');
  } finally {
    await stub?.close();
  }
});

test('replay：没有 claim 的批次不许重投（没有幂等键就不许发）', async () => {
  const result = await runCli(['replay', '--db', dbPath, '--batch-no', '没提交过的批次'], {
    env: {
      ...process.env,
      REGIONAL_PLATFORM_BASE_URL: 'https://placeholder.invalid',
      REGIONAL_PLATFORM_TOKEN: TOKEN,
    },
  });
  assert.notEqual(result.code, 0);
  const parsed = parseJson(result.stdout);
  const error = parsed['error'] as { code: string };
  assert.equal(error.code, 'ops_batch_not_settled');
});
