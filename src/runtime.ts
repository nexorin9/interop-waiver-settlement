/**
 * 运行时装配（实时工作台① 抽出）。
 *
 * ## 这一层解决什么
 *
 * 「把一个批次跑完」需要的东西只有这一套：流程定义、互认目录、留痕库、
 * 幂等 claim、回执落库、批次状态落库、授权闸门、院内取数通道、结构化日志、
 * 最后是引擎本身。
 *
 * 这套接线原先长在 `src/cli.ts` 的 `workflow` 子命令里。实时工作台①要起
 * 一个**常驻进程**（静态页 + REST + SSE + 投递目录监听），它需要的是**同
 * 一套接线**——如果工作台另写一份，两边的「提交步在哪、授权闸门在哪、
 * 留痕落在哪」就会分叉，分叉之后最典型的事故是：工作台跑出来的批次状态
 * 与运维命令 `batches` 看到的对不上，而且没人知道该信哪个。
 *
 * 所以这里把它抽成一个**单一真源**：`createWaiverRuntime()` 造出全部部件，
 * CLI 与工作台都从这里取。CLI 只多打印一份 JSON，工作台只多挂几条 HTTP
 * 通道——**业务接线只有一处**。
 *
 * ## 失败口径
 *
 * 装配期的失败分两类：
 *
 * - **配置不齐**（流程定义读不了、留痕库起不来、凭据通道缺环境变量）→
 *   抛 `RuntimeConfigError`，调用方打印中文说明并**拒绝启动**；
 * - **运行期取不到**（院内库连不上、平台 5xx）→ **降级**，不阻断本批。
 *
 * 这两件事不混：起不来的东西早说，取不到的东西当场降级并挂起。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  createHisChargeSource,
  HIS_CREDENTIAL_ENV_VARS,
  type HisChargeSource,
} from './adapters/his-db.ts';
import {
  createRegionalCatalogResolver,
  type RegionalCatalogResolver,
} from './adapters/regional-catalog.ts';
import {
  AuthorityGate,
  createSnapshotAuthorityResolver,
  loadAuthoritySnapshot,
} from './workflow/authority.ts';
import { loadWorkflowDefinition, type WorkflowDefinition } from './workflow/definition.ts';
import { WorkflowEngine, InMemoryRunStore, type RunObserver, type RunStore } from './workflow/engine.ts';
import { createBusinessHandlers } from './workflow/handlers.ts';
import { SqliteIdempotencyClaimStore } from './workflow/idempotency.ts';
import { openStoreDatabase } from './store/schema.ts';
import { SqliteRunStore } from './store/sqlite-store.ts';
import { SqliteBatchStore } from './store/batch-store.ts';
import { SqliteSettlementReceiptStore } from './store/receipt-store.ts';
import { SqliteAuditStore } from './store/audit-store.ts';
import { checkCredentials } from './ops/credentials.ts';
import { createRegionalSettlementOutbound } from './outbound/regional-submit.ts';
import { createHisWritebackPort } from './outbound/his-writeback.ts';
import {
  FileLogSink,
  PROJECT_ROOT,
  StructuredLogger,
  assertLogDirOutsideProject,
  logFileName,
  resolveLogDir,
} from './observability/log.ts';
import { createRunObserver } from './observability/run-logger.ts';
import type { CatalogSnapshot } from './rules/verdict.ts';

/** 默认互认目录快照（相对项目根）。 */
export const DEFAULT_CATALOG_PATH = 'tests/samples/catalog-snapshot.json';

/** 默认流程定义（相对项目根）。 */
export const DEFAULT_DEFINITION_PATH = 'config/waiver-flow.yaml';

/** 没指定经办人时的占位：留痕必须知道是谁跑的，不知道也要写明「不知道」。 */
export const DEFAULT_OPERATOR = '未署名经办人';

/**
 * 装配期配置错误。
 *
 * 单独一个类型，是为了让调用方能区分「配置不齐，起不来」（该拒绝启动）
 * 与「业务跑起来了但某条数据不对」（该降级或挂起）。两类混在一起处理，
 * 最常见的后果是把「库起不来」当成「这批没数据」——于是空跑一轮，
 * 结算日还是交不了。
 */
export class RuntimeConfigError extends Error {
  /** 失败原因分类（固定词表内的短码，便于脚本分支）。 */
  readonly reason: string;

  constructor(message: string, reason: string) {
    super(message);
    this.name = 'RuntimeConfigError';
    this.reason = reason;
  }
}

/** 装配选项。 */
export interface RuntimeOptions {
  /** 项目根（所有相对路径都按它解析）。 */
  root: string;
  /** 流程定义路径（相对项目根）。 */
  definitionPath?: string;
  /** 互认目录快照路径（相对项目根）。 */
  catalogPath?: string;
  /** 覆盖投递目录（相对项目根）；不给就用定义文件里的。 */
  inboxOverride?: string | null;
  /** 留痕库路径（相对项目根）；不给就不落库（内存模式）。 */
  dbPath?: string | null;
  /** 经办人。 */
  operator?: string;
  /** 授权快照路径（相对项目根）；不给则提交步的授权闸门一律拒绝。 */
  authorityPath?: string | null;
  /** 是否启用院内 HIS 只读视图取数。 */
  hisEnabled?: boolean;
  /** 互认目录是否改从区域平台 HTTP GET 取。 */
  platformCatalogEnabled?: boolean;
  /** 结构化日志目录（相对项目根）；不给用默认（round 根 logs/）。 */
  logDir?: string | null;
  /** 额外的引擎事件观察者（工作台的 SSE 桥挂在这里）。 */
  observer?: RunObserver | null;
  /**
   * 环境变量表（凭据来源比对用；不给用 `process.env`）。
   *
   * 审计行记的是**凭据来源变量名**，不含凭据值——写审计时要把环境变量里的
   * 值扫一遍，确认没有混进审计行，所以这里要拿到同一份 env。
   */
  env?: NodeJS.ProcessEnv;
}

/** 装配出来的运行时。 */
export interface WaiverRuntime {
  /** 流程引擎。 */
  engine: WorkflowEngine;
  /** 流程定义（投递目录从这里取）。 */
  definition: WorkflowDefinition;
  /** 互认目录快照（本地模式；走平台时为 null）。 */
  catalog: CatalogSnapshot | null;
  /** 留痕库句柄（不给 `--db` 时为 null）。 */
  db: ReturnType<typeof openStoreDatabase> | null;
  /** 步骤轨迹与事件存储。 */
  store: RunStore;
  /** 幂等 claim 落库口。 */
  claims: SqliteIdempotencyClaimStore | null;
  /** 回执与逐条受理状态落库口。 */
  receipts: SqliteSettlementReceiptStore | null;
  /** 批次状态落库口。 */
  batchStore: SqliteBatchStore | null;
  /** 结构化日志器（落不了盘时为 null，不阻断业务）。 */
  logger: StructuredLogger | null;
  /** 经办人。 */
  operator: string;
  /** 区域平台互认目录通道（走平台时非 null）。 */
  platformResolver: RegionalCatalogResolver | null;
  /** 院内侧取数通道（启用时非 null）。 */
  his: HisChargeSource | null;
  /** 收尾：关库。 */
  close(): void;
}

/** 读互认目录快照（读不到就是 null——不编造版本）。 */
function loadCatalog(path: string): CatalogSnapshot | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as CatalogSnapshot;
  } catch {
    return null;
  }
}

/**
 * 造一个结构化日志器。
 *
 * 日志目录必须在**项目子目录之外**（默认 round 根 `logs/`）：项目子目录
 * 是要发布到 GitHub 的，运行期数据留在里面等于把结算日的批次数据混进
 * 代码仓库。
 *
 * 目录不合法或写不进去时返回 null（本轮核对照跑，只是没有日志）——
 * **可观测性不该拖垮业务路径**。写不进去会在 stderr 说明一句，运维自己
 * 看得见；这比让一整批结算因为日志目录没权限而失败强。
 */
export function createRunLogger(
  root: string,
  logDirFlag: string | undefined | null,
  operator: string,
): StructuredLogger | null {
  try {
    const logDir =
      logDirFlag !== undefined && logDirFlag !== null && logDirFlag.trim() !== ''
        ? resolve(root, logDirFlag)
        : resolveLogDir({ env: process.env, projectRoot: PROJECT_ROOT });
    assertLogDirOutsideProject(logDir, PROJECT_ROOT);
    const sink = new FileLogSink(resolve(logDir, logFileName()));
    return new StructuredLogger({ sink, context: { operator } });
  } catch (err) {
    process.stderr.write(
      `结构化日志落不了盘：${(err as Error).message}\n` +
        '（不影响本轮核对结果；日志写不进去只是少了事后可查的凭据）\n',
    );
    return null;
  }
}

/**
 * 装配运行时。
 *
 * 配置不齐一律抛 `RuntimeConfigError`——**不静默降级**：起不来的东西早说，
 * 比跑一轮空的好。
 */
export function createWaiverRuntime(options: RuntimeOptions): WaiverRuntime {
  const root = resolve(options.root);
  const operator = options.operator ?? process.env.WAIVER_OPERATOR ?? DEFAULT_OPERATOR;

  /* ---- 流程定义 ---- */
  const definitionPath = options.definitionPath ?? DEFAULT_DEFINITION_PATH;
  let definition: WorkflowDefinition;
  try {
    definition = loadWorkflowDefinition(resolve(root, definitionPath)).definition;
  } catch (err) {
    throw new RuntimeConfigError(
      `流程定义读不了：${definitionPath}（${(err as Error).message}）`,
      'definition_unreadable',
    );
  }
  if (options.inboxOverride) {
    definition = {
      ...definition,
      trigger: { ...definition.trigger, inbox: options.inboxOverride },
    };
  }

  /* ---- 互认目录 ---- */
  const catalogPath = options.catalogPath ?? DEFAULT_CATALOG_PATH;
  const catalog = loadCatalog(resolve(root, catalogPath));

  let platformResolver: RegionalCatalogResolver | null = null;
  if (options.platformCatalogEnabled === true) {
    try {
      platformResolver = createRegionalCatalogResolver();
    } catch (err) {
      throw new RuntimeConfigError(
        `区域平台互认目录通道起不来：${(err as Error).message}`,
        'platform_catalog_unavailable',
      );
    }
  }

  /* ---- 留痕库 ---- */
  const dbPath = options.dbPath ?? null;
  let db: ReturnType<typeof openStoreDatabase> | null = null;
  if (dbPath !== null) {
    try {
      db = openStoreDatabase(resolve(root, dbPath));
    } catch (err) {
      const failure = err as { code?: string; message?: string };
      throw new RuntimeConfigError(
        `留痕库起不来：${failure.message ?? String(err)}` +
          (failure.code ? `（错误码 ${failure.code}）` : ''),
        'store_unavailable',
      );
    }
  }
  // 留痕存储：给了 `--db` 落 SQLite（只增不改），不给就走内存（进程一退就
  // 失忆，但本轮核对照跑不碍事）。两条路的对外接口是同一个 `RunStore`。
  const store: RunStore = db ? new SqliteRunStore(db, { operator }) : new InMemoryRunStore();

  return buildRuntime({
    root,
    operator,
    definition,
    catalog,
    catalogPath,
    platformResolver,
    db,
    dbPath,
    store,
    authorityPath: options.authorityPath ?? null,
    hisEnabled: options.hisEnabled === true,
    logDir: options.logDir ?? null,
    extraObserver: options.observer ?? null,
    env: options.env ?? process.env,
  });
}

/** 内部：真正的装配（参数已经解析干净）。 */
function buildRuntime(input: {
  root: string;
  operator: string;
  definition: WorkflowDefinition;
  catalog: CatalogSnapshot | null;
  catalogPath: string;
  platformResolver: RegionalCatalogResolver | null;
  db: ReturnType<typeof openStoreDatabase> | null;
  dbPath: string | null;
  store: RunStore;
  authorityPath: string | null;
  hisEnabled: boolean;
  logDir: string | null;
  extraObserver: RunObserver | null;
  env: NodeJS.ProcessEnv;
}): WaiverRuntime {
  const { db, operator } = input;

  // 幂等 claim（流程引擎⑦）：跟留痕同一个 SQLite 单文件。claim 落库是
  // 「同一批次不产生第二次外发」的持久保证——服务重启、另起进程都在。
  const claims = db ? new SqliteIdempotencyClaimStore(db, { operator }) : null;
  // 回执与逐条受理状态（流程引擎⑧）：跟留痕、claim 同一个 SQLite 单文件。
  const receipts = db ? new SqliteSettlementReceiptStore(db, { operator }) : null;
  // 批次状态投影（存储①）：跟留痕、claim、回执同一个 SQLite 单文件。
  const batchStore = db ? new SqliteBatchStore(db, { operator }) : null;

  // 审计写入端口（存储②）：确认记录是**只增不改**的审计事实——
  // 「谁 · 哪个岗位 · 哪一条 · 同意还是驳回」必须留痕，且事后抹不掉。
  // 引擎的确认落痕与处理器的提交 / 回写落痕共用这一个端口。
  const audit = db ? new SqliteAuditStore(db, { operator, env: input.env }) : null;

  // 区域平台外发通道（结算提交）：凭据齐了才接。
  //
  // 实时工作台⑤ 的「提交区域平台」按钮要真能把钱递出去——按钮按下之后
  // 提交步如果因为「没接外发通道」而跳过，那按钮就等于点了没反应，
  // 正是这套系统最招骂的地方。凭据不齐时**不接**（提交步会跳过并写明
  // 原因），但绝不静默改数据。
  const platformCreds = checkCredentials(input.env, { scope: 'regional_platform' });
  const outbound = platformCreds.ok
    ? createRegionalSettlementOutbound({ env: input.env })
    : null;

  // 院内台账回写通道（出站写②）：凭据齐了才接。
  //
  // 这一条以前只接在运维通道（`src/ops/commands.ts`）上，工作台这条线没接——
  // 于是「实时工作台提交完，钱减到居民头上了，但院内结算台账里没有这笔」，
  // 闭环断在最后一米。集成收口（实时工作台⑦）把它补上：**交付形态**与
  // **运维形态**走同一套接线，不许一边有一边没有。
  const writebackCreds = checkCredentials(input.env, { scope: 'his_writeback' });
  const writeback = writebackCreds.ok ? createHisWritebackPort({ env: input.env }) : null;

  // 授权闸门（流程引擎⑥）：给了授权快照才启用运行前预检；没给时提交步那道
  // 硬闸照常拒绝——钱往外走的那一步不认「没查」。
  let authority: AuthorityGate | null = null;
  if (input.authorityPath) {
    const snapshot = loadAuthoritySnapshot(resolve(input.root, input.authorityPath));
    authority = new AuthorityGate({
      resolver: createSnapshotAuthorityResolver(snapshot),
    });
  }

  // 院内侧取数通道（取数适配层②）：凭据缺项直接拒绝启动并**指名缺哪个
  // 环境变量**——连不上库而不知道缺哪个变量，是结算日最耗时间的排查方式。
  let his: HisChargeSource | null = null;
  if (input.hisEnabled) {
    try {
      his = createHisChargeSource();
    } catch (err) {
      throw new RuntimeConfigError(
        `院内侧取数通道起不来：${(err as Error).message}`,
        'his_source_unavailable',
      );
    }
  }

  const logger = createRunLogger(input.root, input.logDir, operator);

  // 观察者：结构化日志 + 额外的观察者（工作台的 SSE 桥）。
  // 两个观察者都**不抛错**——日志写失败与推送失败都不该让一整批结算停摆。
  const observers: RunObserver[] = [];
  if (logger !== null) observers.push(createRunObserver(logger));
  if (input.extraObserver !== null) {
    observers.push((event) => {
      try {
        input.extraObserver?.(event);
      } catch {
        /* 观察者自己的问题不牵连业务运行。 */
      }
    });
  }
  const observer: RunObserver | null =
    observers.length === 0
      ? null
      : (event) => {
          for (const one of observers) one(event);
        };

  const engine = new WorkflowEngine({
    definition: input.definition,
    handlers: createBusinessHandlers({
      // 版本对不上就是取不到——不拿当前版本代算。
      // 走区域平台时由解析器自己预取（HTTP 是异步的），失败按固定错误码挂起。
      catalog: input.platformResolver
        ? input.platformResolver
        : {
            resolve: (version: string) =>
              input.catalog && input.catalog.version === version ? input.catalog : null,
          },
      claims,
      receipts,
      audit,
      outbound,
      writeback,
    }),
    store: input.store,
    authority,
    operator,
    his,
    batch_sink: batchStore,
    audit,
    observer,
  });

  return {
    engine,
    definition: input.definition,
    catalog: input.catalog,
    db,
    store: input.store,
    claims,
    receipts,
    batchStore,
    logger,
    operator,
    platformResolver: input.platformResolver,
    his,
    close: () => {
      db?.close();
    },
  };
}

/** 院内取数凭据的环境变量名（供启动闸门与文档引用）。 */
export { HIS_CREDENTIAL_ENV_VARS };
