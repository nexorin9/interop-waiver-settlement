/**
 * 运维通道的子命令：`batches` / `rerun` / `export` / `verify-creds`。
 *
 * 四个子命令共用一条纪律：**stdout 恰好一个 JSON 文档，失败也是 JSON**。
 * 协议层在 `src/ops/protocol.ts`，凭据口径在 `src/ops/credentials.ts`，
 * 重投在 `src/ops/replay.ts`。
 *
 * ## 这四个子命令各答一句话
 *
 * | 子命令 | 答的是 |
 * |---|---|
 * | `batches` | 「现在有几批、每批卡在谁那儿」 |
 * | `rerun` | 「这批再跑一遍核对，结果是什么」 |
 * | `export` | 「把某一批的核对表导出来给财务科」 |
 * | `verify-creds` | 「凭据齐不齐、缺哪几个变量」 |
 *
 * `CLI` 是运维与排障通道，**不是交付面**（交付面是常驻服务 + 实时页）。
 * 因此这里不再加第二套 Web 框架——排障要的是一条能进管道的命令，不是一个
 * 只能点着用的页面。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { readWaiverBatch } from '../adapters/xlsx-waiver.ts';
import { createRegionalCatalogResolver } from '../adapters/regional-catalog.ts';
import { buildLedgerTable, summarizeLedger, applyLedgerFilter } from '../export/ledger.ts';
import { writeCsvFile } from '../export/csv.ts';
import { writeXlsxFile } from '../export/xlsx.ts';
import { judge, type CatalogSnapshot } from '../rules/verdict.ts';
import { SqliteAuditStore } from '../store/audit-store.ts';
import { SqliteBatchStore } from '../store/batch-store.ts';
import { openStoreDatabase } from '../store/schema.ts';
import { SqliteSettlementReceiptStore } from '../store/receipt-store.ts';
import { SqliteRunReadSource } from '../store/run-read-source.ts';
import { SqliteRunStore } from '../store/sqlite-store.ts';
import { createRegionalSettlementOutbound } from '../outbound/regional-submit.ts';
import { createHisWritebackPort } from '../outbound/his-writeback.ts';
import { assertLogDirOutsideProject, PROJECT_ROOT, resolveLogDir } from '../observability/log.ts';
import { readBatchSummaries, type BatchRunSummary } from '../observability/summary.ts';
import {
  AuthorityGate,
  createSnapshotAuthorityResolver,
  loadAuthoritySnapshot,
} from '../workflow/authority.ts';
import { loadWorkflowDefinition } from '../workflow/definition.ts';
import { WorkflowEngine } from '../workflow/engine.ts';
import { createBusinessHandlers } from '../workflow/handlers.ts';
import { SqliteIdempotencyClaimStore } from '../workflow/idempotency.ts';
import type { InboxCandidate } from '../workflow/inbox.ts';
import { listBatchPage, listRunPage, parsePageQuery } from '../workflow/runs.ts';

import { checkCredentials, type CredentialCheckScope } from './credentials.ts';
import {
  OpsError,
  paramString,
  requireParam,
  writeJson,
  type OpsArgs,
} from './protocol.ts';

/** 默认互认目录快照（本地；走区域平台时用 `--catalog-from-platform true`）。 */
const DEFAULT_CATALOG = 'tests/samples/catalog-snapshot.json';

/** 没说经办人时的占位：留痕必须知道是谁跑的，不知道也要写明「不知道」。 */
const DEFAULT_OPERATOR = '未署名经办人';

/** 运维通道的运行上下文。 */
export interface OpsContext {
  args: OpsArgs;
  /** JSON 入参（已解析）。 */
  payload: Record<string, unknown>;
  env: NodeJS.ProcessEnv;
  /** 项目根（相对路径都相对它解析）。 */
  root: string;
  /** 经办人（写进留痕）。 */
  operator: string;
}

/** 造运维上下文。 */
export function createOpsContext(
  args: OpsArgs,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): OpsContext {
  return {
    args,
    payload,
    env,
    root: resolve(args.flags.get('root') ?? '.'),
    operator: args.flags.get('operator') ?? env.WAIVER_OPERATOR ?? DEFAULT_OPERATOR,
  };
}

/* ------------------------------------------------------------------ *
 * 引擎装配（rerun 与 replay 共用）
 * ------------------------------------------------------------------ */

/** 装配好的引擎与它的接线说明。 */
export interface OpsEngineAssembly {
  engine: WorkflowEngine;
  /** 互认目录快照（本地模式）。 */
  catalog: CatalogSnapshot | null;
  /** 目录来源说明（本地快照 / 区域平台）。 */
  catalog_source: string;
  /** 外发通道是否接上（没接上时提交步会跳过并写明原因）。 */
  outbound_enabled: boolean;
  outbound_reason_zh: string;
  /** 院内回写通道是否接上。 */
  writeback_enabled: boolean;
  writeback_reason_zh: string;
  /** 授权查询通道是否接上。 */
  authority_configured: boolean;
}

/**
 * 装一套引擎。
 *
 * 与 `src/cli.ts` 的 `workflow` 子命令**故意不共用**：那一路是「扫投递目录
 * 触发一次」，这一路是「按批次号精确驱动」（重跑 / 重投）。两者的入口与
 * 默认值不同（运维这一路 `--db` 必填、目录快照默认本地），合并成一个函数
 * 会让两边都长出对方不需要的开关。
 *
 * **外发通道是软接的**：区域平台凭据齐了才接。凭据不齐时提交步会**跳过**
 * 并写明原因——绝不假装提交过。院内回写同理。
 */
export function buildOpsEngine(ctx: OpsContext, db: DatabaseSync): OpsEngineAssembly {
  const definitionPath = ctx.args.flags.get('definition') ?? 'config/waiver-flow.yaml';
  let definition;
  try {
    definition = loadWorkflowDefinition(resolve(ctx.root, definitionPath)).definition;
  } catch (err) {
    throw new OpsError('ops_bad_request', `流程定义读不了（${definitionPath}）：${(err as Error).message}`, {
      definition: definitionPath,
    });
  }

  // 互认目录：本地快照或区域平台 HTTP GET。
  const catalogPath = ctx.args.flags.get('catalog') ?? DEFAULT_CATALOG;
  const catalog = loadCatalog(resolve(ctx.root, catalogPath));
  let platformResolver = null;
  let catalogSource = `本地快照 ${catalogPath}`;
  if (ctx.args.flags.get('catalog-from-platform') === 'true') {
    try {
      platformResolver = createRegionalCatalogResolver({ env: ctx.env });
    } catch (err) {
      throw new OpsError(
        'ops_credentials_incomplete',
        `区域平台互认目录通道起不来：${(err as Error).message}`,
        { scope: 'regional_platform' },
      );
    }
    catalogSource = '区域平台 HTTP GET';
  }

  // 外发通道（区域平台结算提交）：凭据齐了才接。
  const platformCreds = checkCredentials(ctx.env, { scope: 'regional_platform' });
  const outboundEnabled = platformCreds.ok;
  const outbound = outboundEnabled
    ? createRegionalSettlementOutbound({ env: ctx.env })
    : null;

  // 院内回写通道：凭据齐了才接。
  const writebackCreds = checkCredentials(ctx.env, { scope: 'his_writeback' });
  const writebackEnabled = writebackCreds.ok;
  const writeback = writebackEnabled ? createHisWritebackPort({ env: ctx.env }) : null;

  // 授权查询通道：给了快照才启用；不给时提交步那道硬闸照常拒绝。
  const authorityPath = ctx.args.flags.get('authority');
  let authority: AuthorityGate | null = null;
  if (authorityPath !== undefined) {
    const snapshot = loadAuthoritySnapshot(resolve(ctx.root, authorityPath));
    authority = new AuthorityGate({ resolver: createSnapshotAuthorityResolver(snapshot) });
  }

  const claims = new SqliteIdempotencyClaimStore(db, { operator: ctx.operator });
  const receipts = new SqliteSettlementReceiptStore(db, { operator: ctx.operator });
  const batchStore = new SqliteBatchStore(db, { operator: ctx.operator });
  const audit = new SqliteAuditStore(db, { operator: ctx.operator, env: ctx.env });

  const engine = new WorkflowEngine({
    definition,
    handlers: createBusinessHandlers({
      catalog: platformResolver
        ? platformResolver
        : { resolve: (version: string) => (catalog && catalog.version === version ? catalog : null) },
      claims,
      receipts,
      outbound,
      writeback,
      audit,
    }),
    store: new SqliteRunStore(db, { operator: ctx.operator }),
    authority,
    operator: ctx.operator,
    batch_sink: batchStore,
  });

  return {
    engine,
    catalog,
    catalog_source: catalogSource,
    outbound_enabled: outboundEnabled,
    outbound_reason_zh: outboundEnabled
      ? '区域平台外发通道已接上'
      : `区域平台凭据不齐（缺 ${platformCreds.missing.join('、')}）：提交步会跳过并写明原因`,
    writeback_enabled: writebackEnabled,
    writeback_reason_zh: writebackEnabled
      ? '院内台账回写通道已接上'
      : `院内回写凭据不齐（缺 ${writebackCreds.missing.join('、')}）：回写步会跳过并写明原因`,
    authority_configured: authority !== null,
  };
}

/** 读本地互认目录快照；读不到返回 null（不猜、不代算）。 */
function loadCatalog(path: string): CatalogSnapshot | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as CatalogSnapshot;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * batches：这批卡在谁那儿
 * ------------------------------------------------------------------ */

/**
 * `batches`：批次列表（keyset 分页）或单批详情。
 *
 * 列表走流程引擎⑩ 的读模型（`SqliteRunReadSource` + `listBatchPage`）——游标
 * 两元组、页大小上下界、多取一行判断还有没有下一页，这些都在读模型里守过
 * 对拍测试；这里只做**投影**。
 *
 * 每条再补上 `batches` 表里的状态行（挂起原因、确认状态、回写状态、回执号）：
 * 读模型给的是「跑到哪一步」，批次表给的是「卡在谁那儿」，两样都要有。
 */
export async function cmdBatches(ctx: OpsContext): Promise<number> {
  const dbPath = requireParam(ctx.args, ctx.payload, 'db');
  const db = openStoreDatabase(resolve(ctx.root, dbPath));
  try {
    const source = new SqliteRunReadSource(db);
    const batchStore = new SqliteBatchStore(db, { operator: ctx.operator });
    const states = new Map(batchStore.listBatches().map((row) => [row.batch_no, row]));

    // 每批一行运行摘要（可观测性①）：摘要落在**项目子目录之外**的日志目录
    // 里（默认 round 根 logs/），这里读回来挂到批次上——「这批多少条、
    // 四态各多少、跑了多久」不必再翻核对表。
    const summaries = readSummaries(ctx);

    const batchNo = paramString(ctx.args, ctx.payload, 'batch-no');
    if (batchNo !== undefined && batchNo.trim() !== '') {
      const runs = listRunPage(source, parsePageQuery({ limit: '100' }), batchNo);
      const state = states.get(batchNo) ?? null;
      if (state === null && runs.items.length === 0) {
        throw new OpsError('ops_batch_not_found', `批次不存在：${batchNo}`, { batch_no: batchNo });
      }
      writeJson({
        ok: true,
        command: 'batches',
        // 批次状态（held / submitted …）与运行状态（completed / failed …）是
        // 两回事，键名不能撞：批次状态摊在顶层，运行投影另起一层。
        batch: {
          batch_no: batchNo,
          ...(state ?? {}),
          run: runs.items[0] ?? null,
          summary: summaries.find((item) => item.batch_no === batchNo) ?? null,
        },
        runs: runs.items,
        next: runs.next,
      });
      return 0;
    }

    const query = parsePageQuery({
      limit: paramString(ctx.args, ctx.payload, 'limit'),
      before: paramString(ctx.args, ctx.payload, 'before'),
      before_id: paramString(ctx.args, ctx.payload, 'before_id'),
    });
    const page = listBatchPage(source, query);
    writeJson({
      ok: true,
      command: 'batches',
      db: dbPath,
      batches: page.items.map((item) => ({
        ...item,
        ...(states.get(item.batch_no) ?? {}),
        summary: summaries.find((entry) => entry.batch_no === item.batch_no) ?? null,
      })),
      summaries,
      next: page.next,
      limit: query.limit,
      count: page.items.length,
    });
    return 0;
  } finally {
    db.close();
  }
}

/**
 * 从日志目录读回每批摘要。
 *
 * 日志目录读不到（没写过日志 / 目录不存在）时返回空数组——**不是**报错：
 * 批次列表本身是完整的，摘要只是附加的一层，缺了不该让整个命令失败。
 */
function readSummaries(ctx: OpsContext): BatchRunSummary[] {
  const flag = ctx.args.flags.get('log-dir');
  try {
    const logDir =
      flag !== undefined && flag.trim() !== ''
        ? resolve(ctx.root, flag)
        : resolveLogDir({ env: ctx.env, projectRoot: PROJECT_ROOT });
    assertLogDirOutsideProject(logDir, PROJECT_ROOT);
    return readBatchSummaries(logDir);
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ *
 * rerun：这批再跑一遍核对
 * ------------------------------------------------------------------ */

/**
 * `rerun`：用**同一个批次号、同一份批次文件**再跑一次八步流程。
 *
 * 三条纪律：
 *
 * 1. **批次号不变**——批次号是本院台账的主键，换一个就等于新开一笔结算；
 * 2. **幂等 claim 兜底**——这批若已提交过，提交步命中既有 claim 就短路，
 *    不会产生第二次外发；
 * 3. **轨迹只增不改**——重跑是**新的一轮运行**，前几轮的轨迹一条不少地
 *    留在库里（`step_traces` 有 BEFORE UPDATE / BEFORE DELETE 触发器）。
 */
export async function cmdRerun(ctx: OpsContext): Promise<number> {
  const dbPath = requireParam(ctx.args, ctx.payload, 'db');
  const batchNo = requireParam(ctx.args, ctx.payload, 'batch-no');
  const db = openStoreDatabase(resolve(ctx.root, dbPath));
  try {
    const source = new SqliteRunReadSource(db);
    const rows = source.listRunRows(null, 1, batchNo);
    const last = rows[0];
    if (last === undefined) {
      throw new OpsError('ops_batch_not_found', `批次不存在：${batchNo}`, { batch_no: batchNo });
    }
    const filePath = last.file_path;
    if (!existsSync(filePath)) {
      throw new OpsError(
        'ops_batch_not_found',
        `批次 ${batchNo} 的批次文件找不到了：${filePath}（库里记着这个路径，磁盘上没有）`,
        { batch_no: batchNo, file_path: filePath },
      );
    }

    const assembly = buildOpsEngine(ctx, db);
    const stat = statSync(filePath);
    const candidate: InboxCandidate = {
      batch_no: batchNo,
      file_path: filePath,
      file_name: basename(filePath),
      size_bytes: stat.size,
      // 带上修改时间：这样「人点名重跑」跑完之后，投递目录监听不会因为
      // 「文件没变」而又把这一批自动重跑一遍。
      mtime_ms: stat.mtimeMs,
      // 重跑是**人工点名**触发的：文件落没落稳由人负责确认，不等扫描器。
      stable: true,
      sibling_files: 0,
    };
    const outcome = await assembly.engine.trigger(candidate);

    writeJson({
      ok: outcome.outcome !== 'rejected',
      command: 'rerun',
      db: dbPath,
      batch_no: batchNo,
      file_path: filePath,
      outcome: outcome.outcome,
      run_id: outcome.run_id,
      run_status: outcome.run_status,
      error_code: outcome.error_code,
      message: outcome.message,
      catalog_source: assembly.catalog_source,
      outbound: {
        enabled: assembly.outbound_enabled,
        reason_zh: assembly.outbound_reason_zh,
      },
      writeback: {
        enabled: assembly.writeback_enabled,
        reason_zh: assembly.writeback_reason_zh,
      },
      authority_configured: assembly.authority_configured,
      steps:
        outcome.run_id === null
          ? []
          : assembly.engine.listStepTraces(outcome.run_id).map((trace) => ({
              seq: trace.seq,
              step_id: trace.step_id,
              name: trace.step_name,
              status: trace.status,
              condition: trace.condition_raw,
              condition_result: trace.condition_result,
              error_code: trace.error_code,
              message: trace.error_message,
              duration_ms: trace.duration_ms,
            })),
    });
    return outcome.outcome === 'rejected' ? 2 : 0;
  } finally {
    db.close();
  }
}

/* ------------------------------------------------------------------ *
 * export：把某一批的核对表导出来
 * ------------------------------------------------------------------ */

/**
 * `export`：导出《互认减免核对表》。
 *
 * 批次文件从两处来：`--input <文件>` 直接给；或 `--db` + `--batch-no` 从
 * 留痕库里按批次号反查（结算日导出的是**已经跑过的那一批**，不是磁盘上
 * 随便一个文件）。
 *
 * 表格从**同一份内部结构**导出 CSV 与 xlsx 两版（`src/export/ledger.ts`），
 * 两版逐格相等——屏幕一套、导出另一套，财务科就对照不上。
 */
export async function cmdExport(ctx: OpsContext): Promise<number> {
  const outCsv = requireParam(ctx.args, ctx.payload, 'out');
  const catalogPath = ctx.args.flags.get('catalog') ?? DEFAULT_CATALOG;
  const catalog = loadCatalog(resolve(ctx.root, catalogPath));

  const { filePath, batchNo } = resolveBatchFile(ctx);
  const batch = readWaiverBatch(filePath);
  if (batch.batch_held) {
    throw new OpsError('ops_export_failed', batch.batch_held.reason, {
      file_path: filePath,
    });
  }
  if (catalog === null) {
    throw new OpsError('ops_export_failed', `互认目录快照不可用：${catalogPath}`, {
      catalog: catalogPath,
    });
  }

  const entries = batch.records.map((record) => ({ record, verdict: judge(record, catalog) }));
  const filterVerdict = paramString(ctx.args, ctx.payload, 'verdict');
  const filtered =
    filterVerdict === undefined
      ? entries
      : applyLedgerFilter(entries, { verdict: filterVerdict as never });
  const table = buildLedgerTable(filtered);
  const tally = summarizeLedger(table.rows);

  const csvPath = resolve(ctx.root, outCsv);
  writeCsvFile(csvPath, table);
  const xlsxPath = ctx.args.flags.get('xlsx');
  if (xlsxPath !== undefined) {
    writeXlsxFile(resolve(ctx.root, xlsxPath), table);
  }

  writeJson({
    ok: true,
    command: 'export',
    batch_no: batchNo ?? batch.batch_no ?? null,
    file_path: filePath,
    catalog_version: catalog.version,
    out_csv: csvPath,
    out_xlsx: xlsxPath === undefined ? null : resolve(ctx.root, xlsxPath),
    rows: table.rows.length,
    filtered_by: filterVerdict === undefined ? null : { verdict: filterVerdict },
    tally: {
      consistent: tally.consistent,
      difference: tally.difference,
      undetermined: tally.undetermined,
      refuse: tally.refuse,
    },
    note: 'CSV 与 xlsx 两版从同一份内部结构导出，逐格相等',
  });
  return 0;
}

/**
 * 定位批次文件。
 *
 * `--input` 优先；否则要 `--db` + `--batch-no`，从留痕库按批次号反查最近
 * 一轮运行记的路径。
 */
function resolveBatchFile(ctx: OpsContext): { filePath: string; batchNo: string | null } {
  const input = paramString(ctx.args, ctx.payload, 'input');
  if (input !== undefined && input.trim() !== '') {
    const filePath = resolve(ctx.root, input);
    if (!existsSync(filePath)) {
      throw new OpsError('ops_export_failed', `批次文件不存在：${filePath}`, { file_path: filePath });
    }
    return { filePath, batchNo: null };
  }

  const dbPath = requireParam(ctx.args, ctx.payload, 'db');
  const batchNo = requireParam(ctx.args, ctx.payload, 'batch-no');
  const db = openStoreDatabase(resolve(ctx.root, dbPath));
  try {
    const rows = new SqliteRunReadSource(db).listRunRows(null, 1, batchNo);
    const last = rows[0];
    if (last === undefined) {
      throw new OpsError('ops_batch_not_found', `批次不存在：${batchNo}`, { batch_no: batchNo });
    }
    if (!existsSync(last.file_path)) {
      throw new OpsError(
        'ops_export_failed',
        `批次 ${batchNo} 的批次文件找不到了：${last.file_path}`,
        { batch_no: batchNo, file_path: last.file_path },
      );
    }
    return { filePath: last.file_path, batchNo };
  } finally {
    db.close();
  }
}

/* ------------------------------------------------------------------ *
 * verify-creds：凭据齐不齐
 * ------------------------------------------------------------------ */

/**
 * `verify-creds`：逐项报告凭据位齐不齐，缺了就非零退出。
 *
 * 报告里**只有变量名，没有值**——这份报告是要贴进工单、抄进交接单的，
 * 值一进去就等于把令牌抄了一遍。
 *
 * 范围：`--scope service`（默认，只看启动必需的那几把）/ `regional_platform`
 * / `his_db` / `his_writeback` / `all`（逐项核对用）。
 */
export async function cmdVerifyCreds(ctx: OpsContext): Promise<number> {
  const scopeRaw = paramString(ctx.args, ctx.payload, 'scope') ?? 'service';
  const scope = parseScope(scopeRaw);
  const report = checkCredentials(ctx.env, { scope });
  writeJson({
    ok: report.ok,
    command: 'verify-creds',
    ...report,
    note: '本报告只含环境变量名，不含任何凭据值',
  });
  return report.ok ? 0 : 1;
}

/** 解析自检范围；范围不合法直接拒（不猜）。 */
function parseScope(raw: string): CredentialCheckScope {
  const scopes: CredentialCheckScope[] = ['service', 'all', 'regional_platform', 'his_db', 'his_writeback'];
  if (!scopes.includes(raw as CredentialCheckScope)) {
    throw new OpsError('ops_bad_request', `自检范围不合法：${raw}（可选：${scopes.join(' / ')}）`, {
      scope: raw,
      allowed: scopes,
    });
  }
  return raw as CredentialCheckScope;
}
