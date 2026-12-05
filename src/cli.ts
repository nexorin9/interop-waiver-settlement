#!/usr/bin/env node
/**
 * 运维通道 CLI。
 *
 * 这一层是**排障通道**，不是交付面——交付面是常驻服务 + 实时页。这里
 * 只保证一件事：医保办或信息科在结算日出了问题时，能用一条命令把
 * 「这批到底判成什么、依据哪一条、原文第几行」打出来，stdout 可直接
 * 管道给 jq，不用人眼看表格。
 *
 * 子命令分两族：
 *
 * - **人看的**：`verify`（读批次 → 逐条判定 → 落核对表）、`workflow`
 *   （扫投递目录 → 触发流程运行 → 打印步骤轨迹）。这两条是竖切与运维演示
 *   用的，输出是给人读的文本。
 * - **机器接的**：`batches` / `rerun` / `export` / `verify-creds` /
 *   `replay`（`src/ops/`）。这五条是**运维通道本体**：stdout 恰好一个
 *   JSON 文档，成功与失败都是，可以直接管道给 jq。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readWaiverBatch } from './adapters/xlsx-waiver.ts';
import { HIS_CREDENTIAL_ENV_VARS } from './adapters/his-db.ts';
import { buildLedgerTable, summarizeLedger } from './export/ledger.ts';
import { writeCsvFile } from './export/csv.ts';
import { writeXlsxFile } from './export/xlsx.ts';
import { judge, VERDICT_LABELS, type CatalogSnapshot } from './rules/verdict.ts';
import { describePartialProgress } from './workflow/partial-progress.ts';
import {
  createWaiverRuntime,
  DEFAULT_CATALOG_PATH,
  RuntimeConfigError,
} from './runtime.ts';
import { writeRunSummary } from './observability/run-logger.ts';
import { OPS_COMMANDS, opsUsage, runOpsCommand } from './ops/index.ts';
import { parseArgs, type OpsArgs } from './ops/protocol.ts';

const DEFAULT_CATALOG = DEFAULT_CATALOG_PATH;

/** 没指定经办人时的占位：留痕必须知道是谁跑的，不知道也要写明「不知道」。 */
const DEFAULT_OPERATOR = '未署名经办人';

type Args = OpsArgs;

function usage(): string {
  return [
    '用法：node src/cli.ts <子命令> [参数]',
    '',
    '子命令：',
    '  verify   读一个互认减免批次文件，逐条判定并落《互认减免核对表》',
    '          --input <文件>    批次文件路径（xlsx 或 GB18030 文本载荷）',
    '          --out <文件>      核对表输出路径（CSV；带 UTF-8 BOM，Excel 打开不乱码）',
    '          --xlsx <文件>     核对表输出路径（xlsx；金额列是真数值，给财务科做账）',
    '          --catalog <文件>  互认目录快照（默认 ' + DEFAULT_CATALOG + '）',
    '',
    '  workflow 扫投递目录，文件落稳即触发一次核对运行，打印步骤轨迹（JSON 出）',
    '          --root <目录>     项目根（投递目录相对它解析，默认当前目录）',
    '          --definition <文件> 流程定义（默认 config/waiver-flow.yaml）',
    '          --inbox <目录>    覆盖投递目录（默认取流程定义里的 inbox）',
    '          --wait <毫秒>     等文件落稳的最长等待（默认 3000）',
    '          --catalog <文件>  互认目录快照（默认 ' + DEFAULT_CATALOG + '）',
    '          --catalog-from-platform true  互认目录改从区域平台 HTTP GET 取（凭据从环境变量读）',
    '          --db <文件>       SQLite 单文件（留痕落库；步骤轨迹与审计只增不改；幂等 claim 落库）',
    '          --operator <人>   经办人（写进留痕；也可用环境变量 WAIVER_OPERATOR）',
    '          --authority <文件> 授权快照（经办人此刻的授权位；不给则提交步的授权闸门一律拒绝）',
    '          --his true      启用院内侧取数（HIS 只读视图 v_waiver_charge；凭据从环境变量读）',
    '          --log-dir <目录> 结构化日志落盘目录（默认 round 根 logs/；不得落在项目子目录内）',
    '',
    '运维通道（stdout 恰好一个 JSON 文档，可直接管道给 jq）：',
    ...OPS_COMMANDS.map((name) => `  ${name.padEnd(14, ' ')}见「node src/cli.ts ' + name + ' --help」`),
    '',
    '示例：',
    '  node src/cli.ts verify --input tests/samples/waiver_batch_sample.xlsx --out out/verdicts.csv',
    '  node src/cli.ts verify --input tests/samples/waiver_batch_sample.xlsx --out out/verdicts.csv --xlsx out/verdicts.xlsx',
    '  node src/cli.ts workflow --root .',
    '  node src/cli.ts workflow --root . --db data/waiver.db --operator 医保办对账岗·张三',
    '  node src/cli.ts workflow --root . --authority tests/samples/authority-snapshot.json',
    '  HIS_DB_HOST=… HIS_DB_PORT=… HIS_DB_USER=… HIS_DB_PASSWORD=… node src/cli.ts workflow --root . --his true',
    '  node src/cli.ts batches --db data/waiver.db | jq \'.batches[] | select(.status=="held")\'',
    '  node src/cli.ts verify-creds --scope regional_platform',
  ].join('\n');
}

function loadCatalog(path: string): CatalogSnapshot | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as CatalogSnapshot;
  } catch {
    return null;
  }
}

function runVerify(flags: Map<string, string>): number {
  const input = flags.get('input');
  const out = flags.get('out');
  if (!input || !out) {
    process.stderr.write('参数不全：verify 需要 --input 与 --out\n\n' + usage() + '\n');
    return 1;
  }
  const catalogPath = flags.get('catalog') ?? DEFAULT_CATALOG;

  const batch = readWaiverBatch(resolve(input));
  const catalog = loadCatalog(resolve(catalogPath));

  process.stdout.write(`批次文件：${input}\n`);
  process.stdout.write(`读取方式：${batch.source_kind}（实际编码 ${batch.encoding}）\n`);
  process.stdout.write(`表头行号：${batch.header_row ?? '未识别'}\n`);
  for (const note of batch.notes) process.stdout.write(`提示：${note}\n`);

  if (batch.batch_held) {
    process.stderr.write(`\n${batch.batch_held.reason}\n`);
    return 2;
  }
  if (!catalog) {
    process.stderr.write(`\n互认目录快照不可用：${catalogPath}（读不到或不是合法 JSON），本批不判\n`);
    return 2;
  }

  process.stdout.write(`互认目录版本：${catalog.version}（生效日 ${catalog.effective_date}）\n`);
  process.stdout.write(`批次号：${batch.batch_no ?? '未取到'}\n`);
  process.stdout.write(`条目数：${batch.records.length}\n\n`);

  const entries = batch.records.map((record) => ({ record, verdict: judge(record, catalog) }));
  const unevaluated = new Set<string>();
  for (const entry of entries) {
    for (const layer of entry.verdict.unevaluated_layers) unevaluated.add(layer);
    process.stdout.write(
      `[${VERDICT_LABELS[entry.verdict.verdict]}] ${entry.record.case_id} | 原文行号 ${entry.verdict.source_line_no} | 依据 ${entry.verdict.basis_clauses.join('；')}\n`,
    );
    for (const reason of entry.verdict.reasons) process.stdout.write(`    ${reason}\n`);
  }

  // 核对表：CSV 版（贴邮件与工单）与 xlsx 版（财务科做账）从**同一份**内部
  // 结构导出，列序与内容逐项相等——屏幕一套、导出另一套，医保办就对照不上。
  const table = buildLedgerTable(entries);
  const tally = summarizeLedger(table.rows);

  const outPath = resolve(out);
  writeCsvFile(outPath, table);

  // 给了 --xlsx 就再落一份 xlsx（同一张表，两种格式）。
  const xlsxOut = flags.get('xlsx');
  if (xlsxOut) {
    writeXlsxFile(resolve(xlsxOut), table);
    process.stdout.write(`核对表（xlsx）已写入：${xlsxOut}\n`);
  }

  process.stdout.write(
    `\n结论分布：一致 ${tally.consistent} · 有差异 ${tally.difference} · 不可判定 ${tally.undetermined} · 命中第十九条 ${tally.refuse}\n`,
  );
  // 没核的那几层必须说出来——「没取到数据」不等于「核过了没问题」。
  if (unevaluated.size > 0) {
    process.stdout.write(`本次未核的口径层：${[...unevaluated].join('；')}\n`);
  }
  process.stdout.write(`核对表已写入：${out}\n`);
  return 0;
}

/**
 * 扫投递目录 → 落稳的批次触发一次核对运行 → 打印步骤轨迹（JSON 出）。
 *
 * 这一条是流程引擎的运维入口：结算日信息科想知道「这批跑到第几步了、
 * 哪一步跳过、哪一步失败」，用一条命令就能看到，不用翻日志。
 */
async function runWorkflow(flags: Map<string, string>): Promise<number> {
  const root = resolve(flags.get('root') ?? '.');
  const catalogPath = flags.get('catalog') ?? DEFAULT_CATALOG;
  const dbPath = flags.get('db') ?? null;
  const operator = flags.get('operator') ?? process.env.WAIVER_OPERATOR ?? DEFAULT_OPERATOR;
  const authorityPath = flags.get('authority') ?? null;
  const hisEnabled = flags.get('his') === 'true';
  const platformCatalogEnabled = flags.get('catalog-from-platform') === 'true';

  // 运行时装配（`src/runtime.ts`）：流程定义、互认目录、留痕库、幂等 claim、
  // 回执落库、批次状态落库、授权闸门、院内取数通道、结构化日志、引擎——
  // **这一套接线只有一处**，实时工作台（常驻进程）用的是同一个装配函数。
  // 两处各写一份的话，「提交步在哪、授权闸门在哪、留痕落在哪」迟早分叉，
  // 分叉之后最典型的事故是：工作台跑出来的批次状态与运维命令看到的对不上。
  let runtime;
  try {
    runtime = createWaiverRuntime({
      root,
      definitionPath: flags.get('definition'),
      catalogPath,
      inboxOverride: flags.get('inbox') ?? null,
      dbPath,
      operator,
      authorityPath,

      hisEnabled,
      platformCatalogEnabled,
      logDir: flags.get('log-dir') ?? null,
    });
  } catch (err) {
    // 装配失败是**运维事件**：打印可处置的中文说明并指名下一步，
    // 而不是甩一串 Node 堆栈给信息科看。
    if (err instanceof RuntimeConfigError) {
      process.stderr.write(`${err.message}\n`);
      return 2;
    }
    throw err;
  }

  const { engine, db, claims, receipts, logger, platformResolver } = runtime;
  const catalog = runtime.catalog;

  // 投递文件是「一段一段落盘」的：一次扫描看到的是还没落稳的文件。
  // 命令行是单次调用，所以这里短时轮询，等文件大小稳住再触发——
  // 宁可多等两秒，也不能读到半张表就下结论。
  const waitMs = Number.parseInt(flags.get('wait') ?? '3000', 10);
  const deadline = Date.now() + (Number.isFinite(waitMs) ? waitMs : 3000);
  const latest = new Map<string, (typeof outcomes)[number]>();
  for (;;) {
    const batch = await engine.pollInbox(root);
    for (const outcome of batch) latest.set(outcome.batch_no, outcome);
    if (batch.length === 0) break;
    if (batch.some((outcome) => outcome.outcome !== 'not_ready')) break;
    if (Date.now() >= deadline) break;
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
  }
  const outcomes = [...latest.values()];
  // 每批一行运行摘要（可观测性①）：从引擎读模型归拢，落进结构化日志。
  // 摘要对不上（四态之和 ≠ 条目数）时报错**不写**——一份对不上的摘要
  // 比没有摘要更危险，因为它看起来是权威数字。
  const summaries: unknown[] = [];
  if (logger !== null) {
    for (const run of engine.listRuns()) {
      try {
        summaries.push(writeRunSummary(logger, engine, run.run_id));
      } catch (err) {
        process.stderr.write(
          `运行摘要归拢失败（${run.run_id}）：${(err as Error).message}\n`,
        );
      }
    }
  }
  const runs = engine.listRuns();
  const payload = {
    inbox: engine.matchTrigger(root)?.inbox_dir ?? null,
    catalog: catalog ? { version: catalog.version, source: catalogPath } : null,
    // 互认目录取数通道（取数适配层③）：走区域平台时把请求过的版本与
    // 「有没有拿别的版本代算」一起报出来，便于事后追溯依据。
    platform_catalog: platformResolver
      ? {
          enabled: true,
          requested_versions: platformResolver.requestedVersions(),
          used_other_version: false,
          note: '互认目录取自区域平台 HTTP GET；取不到的版本整批不可判定，不拿当前版本代算',
        }
      : { enabled: false, requested_versions: [], used_other_version: false },
    store: dbPath
      ? { kind: 'sqlite_append_only', path: dbPath, operator }
      : { kind: 'in_memory', operator },
    // 授权闸门：来源、查了几次、放行几次、拒绝几次。
    authority: {
      source: authorityPath ?? null,
      operator,
      note: authorityPath
        ? '运行前预检已启用；提交步前仍会再查一次'
        : '未接授权查询通道：运行前预检跳过，提交步的授权闸门一律拒绝',
      stats: engine.authorityStats(),
    },
    batch_states: engine.listBatchStates(),
    // 每批一行运行摘要（条目数 / 四态分布 / 耗时 / 错误码计数 / 卡在谁那儿）。
    summaries,
    // 院内侧取数通道（取数适配层②）：启用了没有、取数失败时挂在哪里。
    his_side: {
      enabled: hisEnabled,
      note: hisEnabled
        ? '院内侧已接入：取数失败只降级依赖院内侧的口径，批次挂起等院内恢复后重取'
        : '未启用院内侧：第二十八条应收口径按平台侧数据复算，院内收费行未核',
      credential_source: hisEnabled ? HIS_CREDENTIAL_ENV_VARS.join('+') : 'none',
    },
    // 幂等 claim（流程引擎⑦）：同一批次只允许一条 claim，claim 行就是
    // 「这批有没有提交过」的权威答案。
    claims: claims
      ? await claims.list()
      : [],
    claim_store: claims
      ? { kind: 'sqlite_durable', path: dbPath, note: 'claim 落库：同一批次重投不产生第二次外发' }
      : { kind: 'none', note: '未指定 --db：claim 未落库（进程一重启就失忆）' },
    // 回执与逐条受理状态（流程引擎⑧）：部分成功时逐条落库，已受理的条
    // 不回滚；回执对不上批次时整批挂起，一条都不落。
    receipts: receipts
      ? await receipts.listByBatch(outcomes[0]?.batch_no ?? '')
      : [],
    receipt_store: receipts
      ? {
          kind: 'sqlite_durable',
          path: dbPath,
          note: '回执与逐条受理状态落库：部分成功按条落，已受理条不回滚',
        }
      : { kind: 'none', note: '未指定 --db：回执未落库（复用既有提交时无法取回回执信封）' },
    triggers: outcomes.map((outcome) => ({
      batch_no: outcome.batch_no,
      outcome: outcome.outcome,
      run_id: outcome.run_id,
      run_status: outcome.run_status,
      error_code: outcome.error_code,
      message: outcome.message,
    })),
    runs: runs.map((run) => ({
      run_id: run.run_id,
      batch_no: run.batch_no,
      file_path: run.file_path,
      status: run.status,
      started_at: run.started_at,
      finished_at: run.finished_at,
      step_count: run.step_count,
      error_code: run.error_code,
      failed_step_id: run.failed_step_id,
      timeout_step_id: run.timeout_step_id,
      error_step_id: run.error_step_id,
      skipped_count: run.skipped_count,
      // 失败/超时留下的部分结果：前面几步算出来的东西还在，可查。
      partial_progress: (() => {
        const progress = engine.getPartialProgress(run.run_id);
        if (!progress) return null;
        return {
          step_index: progress.step_index,
          step_id: progress.step_id,
          error_code: progress.error_code,
          error_message: progress.error_message,
          completed_step_count: progress.completed_step_count,
          completed_state_keys: Object.keys(progress.state),
          trace_step_ids: progress.trace.map((trace) => trace.step_id),
          summary_zh: describePartialProgress(progress),
        };
      })(),
      steps: engine.listStepTraces(run.run_id).map((trace) => ({
        seq: trace.seq,
        step_id: trace.step_id,
        name: trace.step_name,
        action: trace.action_kind,
        status: trace.status,
        condition: trace.condition_raw,
        condition_result: trace.condition_result,
        error_code: trace.error_code,
        message: trace.error_message,
        duration_ms: trace.duration_ms,
      })),
    })),
  };
  process.stdout.write(JSON.stringify(payload, null, 2) + '\n');

  runtime.close();

  const failed = outcomes.some(
    (outcome) => outcome.outcome === 'executed' && outcome.run_status === 'failed',
  );
  return failed ? 2 : 0;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const { command, flags } = args;
  // 运维通道的五个子命令：stdout 恰好一个 JSON 文档。
  if ((OPS_COMMANDS as readonly string[]).includes(command)) {
    return await runOpsCommand(args);
  }
  switch (command) {
    case 'verify':
      return runVerify(flags);
    case 'workflow':
      return runWorkflow(flags);
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(usage() + '\n');
      process.stdout.write('\n' + opsUsage() + '\n');
      return 0;
    default:
      process.stderr.write(`未知子命令：${command}\n\n` + usage() + '\n');
      return 1;
  }
}

process.exitCode = await main();
