/**
 * 实时工作台①：服务装配。
 *
 * ## 一个进程，四件事
 *
 * 交付形态硬锁在「常驻服务 + 实时界面」：医保办打开浏览器就能看，
 * 批次投进投递目录后页面自己刷新。**不是一个跑完就退出的脚本**。
 *
 * 所以这里把四件事装进**同一个 Node 进程**：
 *
 * | 通道 | 干什么 | 谁在用 |
 * |---|---|---|
 * | 静态页 | 发 `src/web/` 与设计令牌 | 浏览器 |
 * | REST 读接口 | `GET /api/v1/batches` 等（流程引擎⑩ 的读模型） | 浏览器 / 运维脚本 |
 * | SSE | 批次状态与步骤轨迹变化即推送 | 浏览器 |
 * | 投递目录监听 | `inbox/waiver/` 落稳即触发一次核对运行 | 后台 |
 *
 * 装在一个进程里而不是四个，是因为结算日最怕「页面在、服务没起」这种
 * 半开状态：浏览器能连上页面却拿不到数据，排查起来比服务干脆没起还费劲。
 *
 * ## 目录监听为什么是「轮询」而不是「文件系统事件」
 *
 * `fs.watch` 在 macOS / Linux / Windows 上的语义差别很大（macOS 默认走
 * FSEvents，Linux 走 inotify 且队列会溢出），而且**文件还在写的时候就会
 * 触发**——读到半张表，这一批结论整体作废。所以这里用固定间隔轮询 +
 * 「连续两次大小与修改时间未变才算落稳」的判定（`src/workflow/inbox.ts`）：
 * 判定口径与命令行那条路径**完全一致**，同��批文件不会因为「谁先发现」
 * 而走出两种结果。
 *
 * ## 凭据闸门
 *
 * 启动时按 `docs/interop-spec.md` 第 7 节逐把检查凭据位，缺哪把指名哪把，
 * **拒绝启动**。没有 mock 开关：替身只在 `tests/` 里。
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import { basename, resolve } from 'node:path';
import { existsSync, statSync } from 'node:fs';

import { createApiRouter, type ApiResponse } from '../api/router.ts';
import { createWriteApiRouter, type ConfirmationWriteApi } from '../api/confirm.ts';
import { createDestructiveApiRouter, type DestructiveWriteApi } from '../api/destructive.ts';
import type { LedgerSource } from '../api/ledger.ts';
import { assertServiceCredentials } from '../ops/credentials.ts';
import { createWaiverRuntime, RuntimeConfigError, type RuntimeOptions, type WaiverRuntime } from '../runtime.ts';
import { summarizeFlowSteps } from '../workflow/definition.ts';
import { SqliteRunReadSource } from '../store/run-read-source.ts';
import { WorkflowError } from '../workflow/errors.ts';
import {
  assertSubmittable,
  SETTLED_BATCH_STATES,
  type ConfirmationRecord,
  type ConfirmationRole,
} from '../workflow/state.ts';
import {
  BATCH_STATE_LABELS,
  BATCH_STATE_SHORT_LABELS,
} from '../workflow/batch-state.ts';
import { RunStoreReadSource, type BatchProjection, type RunReadSource } from '../workflow/runs.ts';
import { readWaiverBatch } from '../adapters/xlsx-waiver.ts';
import { judge } from '../rules/verdict.ts';
import type { VerdictResult } from '../rules/verdict.ts';
import type { WaiverRecord } from '../adapters/waiver-record.ts';
import { buildLedgerTable, type LedgerRow } from '../export/ledger.ts';
import { buildCaseDetail } from '../api/case-detail.ts';
import { toWorkbenchEvent, WorkbenchEventBus } from './event-bus.ts';
import { formatSseComment, formatSseEvent, formatSseRetry, SSE_HEADERS, SSE_RETRY_MS } from './sse.ts';
import {
  contentTypeFor,
  defaultStaticMounts,
  readStaticFile,
  resolveStaticFile,
  type StaticMount,
} from './static-files.ts';

/** 工作台选项（在运行时选项上加服务相关的几项）。 */
export interface WorkbenchOptions extends RuntimeOptions {
  /** 监听端口；0 表示由系统分配（测试用）。 */
  port?: number;
  /** 监听地址；默认只听本机（内网部署由反向代理对外）。 */
  host?: string;
  /** 投递目录轮询间隔（毫秒）。 */
  pollIntervalMs?: number;
  /** SSE 心跳间隔（毫秒）。 */
  heartbeatMs?: number;
  /** 启动凭据闸门用的环境变量表（默认 `process.env`）。 */
  env?: NodeJS.ProcessEnv;
  /** 是否执行启动凭据闸门（默认 true）。 */
  enforceCredentials?: boolean;
}

/** 起好的工作台。 */
export interface RunningWorkbench {
  server: Server;
  /** 实际监听的端口。 */
  port: number;
  /** 实际监听的地址。 */
  host: string;
  /** 基地址（不带尾斜杠）。 */
  url: string;
  /** 运行时（引擎与各落库口）。 */
  runtime: WaiverRuntime;
  /** 推送事件总线。 */
  bus: WorkbenchEventBus;
  /** 当前打开的 SSE 连接数。 */
  subscriberCount(): number;
  /** 关服务（测试收尾用）。 */
  close(): Promise<void>;
}

/** SSE 通道路径。 */
export const BATCH_STREAM_PATH = '/api/v1/batches/stream';

/** 默认轮询间隔（毫秒）。 */
export const DEFAULT_POLL_INTERVAL_MS = 500;

/** 默认心跳间隔（毫秒）。 */
export const DEFAULT_HEARTBEAT_MS = 15000;

/**
 * 起一个工作台。
 *
 * 端口被占用时**直接抛错**，不静默退到别的端口——端口号是运维约定，
 * 悄悄换端口等于让「连不上」变成一个查不出原因的问题。
 */
export async function startWorkbench(options: WorkbenchOptions): Promise<RunningWorkbench> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 0;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const root = resolve(options.root);

  // 启动凭据闸门：缺哪把指名哪把，**拒绝启动**（不提供 mock 旁路）。
  if (options.enforceCredentials !== false) {
    try {
      assertServiceCredentials(options.env ?? process.env);
    } catch (err) {
      const failure = err as { code?: string; message?: string; details?: { missing_env_vars?: string[] } };
      throw new RuntimeConfigError(
        `${failure.message ?? String(err)}` +
          (failure.details?.missing_env_vars && failure.details.missing_env_vars.length > 0
            ? `（缺 ${failure.details.missing_env_vars.join('、')}）`
            : ''),
        'credentials_incomplete',
      );
    }
  }

  const bus = new WorkbenchEventBus();
  const runtime = createWaiverRuntime({
    ...options,
    root,
    // 审计行要记凭据来源变量名（不含值），所以把同一份 env 交给运行时。
    env: options.env ?? process.env,
    // 引擎事件 → 推送事件 → SSE。
    observer: (event) => {
      const pushed = toWorkbenchEvent(event);
      if (pushed !== null) bus.publish(pushed);
    },
  });

  // 读来源：给了留痕库就读库（跨进程可见），没给就读引擎内存里的存储。
  const source = runtime.db
    ? new SqliteRunReadSource(runtime.db)
    : new RunStoreReadSource(runtime.store);

  const router = createApiRouter(source, {
    enrichBatch: (batch) => enrichBatch(runtime, batch),
    // 轨迹条要显示全部八步（含还没跑到的），靠的是流程定义而不是轨迹。
    flow: {
      name: runtime.definition.name,
      version: runtime.definition.version ?? null,
      steps: summarizeFlowSteps(runtime.definition),
    },
    // 核对表页：屏幕与导出走同一份列定义与单元格口径。
    ledger: createLedgerSource(runtime, source),
  });

  // 写入侧（实时工作台⑤）：双人确认与结算提交。
  // 读接口是同步纯函数，写入侧要 await 引擎跑一轮——两者形状不同，
  // 所以服务入口按「是不是写入路径」分流，失败口径仍是同一套固定错误码。
  const writeApi = createWriteApi(runtime, source);
  // 破坏性操作（实时工作台⑥）：撤回确认 / 重跑批次。这两条路径在写入侧
  // **之外**——它们把已经做过的事往回收，所以自己再校验一次业务状态，
  // 不靠界面的二次确认当保证。
  const destructiveApi = createDestructiveApi(runtime, source);
  const dispatch = createDestructiveApiRouter({
    destructive: destructiveApi,
    fallback: createWriteApiRouter({ write: writeApi, fallback: router }),
  });

  const mounts: StaticMount[] = defaultStaticMounts(
    resolve(root, 'src', 'web'),
    root,
  );

  /** 打开的 SSE 连接（用于心跳与关服时收尾）。 */
  const streams = new Set<ServerResponse>();

  const server = createServer((req, res) => {
    void handleRequest(req, res, {
      host,
      requestedPort,
      dispatch,
      router,
      mounts,
      heartbeatMs,
      streams,
      bus,
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(requestedPort, host, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : requestedPort;

  /* ---- 投递目录监听（后台轮询） ---- */
  let polling = false;
  const timer = setInterval(() => {
    if (polling) return; // 上一轮还没跑完（本批可能还在算），不叠第二轮。
    polling = true;
    void runtime.engine
      .pollInbox(root)
      .catch(() => {
        /* 投递目录监听失败不拖垮服务：下一轮自然重试。 */
      })
      .finally(() => {
        polling = false;
      });
  }, pollIntervalMs);
  // 定时器不该拖住进程退出。
  timer.unref?.();

  return {
    server,
    port,
    host,
    url: `http://${host}:${port}`,
    runtime,
    bus,
    subscriberCount: () => streams.size,
    close: async () => {
      clearInterval(timer);
      for (const stream of streams) {
        try {
          stream.end();
        } catch {
          /* 连接已经断了就算了。 */
        }
      }
      streams.clear();
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
      runtime.close();
    },
  };
}

/**
 * 核对表数据来源（实时工作台③）。
 *
 * ## 为什么是「重新读批次文件再判一遍」，而不是从库里捞现成的行
 *
 * 引擎跑完一批时并不把逐条判定结果留在库里——留痕库存的是**执行事实**
 * （步骤轨迹、批次状态、幂等 claim），不是**判定明细**。而核对表需要每一
 * 条的结论、依据条款号与原文行号。
 *
 * 与其另建一张判定明细表（多一份要同步、要迁移、还要保证与引擎判的
 * 一致），不如**用同一条路径重算一遍**：读批次文件 → 逐条判定 → 拼核对表。
 * 这正是运维通道 `export` 子命令走的路径（`src/ops/commands.ts`），所以
 * 屏幕上的核对表与导出的核对表**必然一致**——不是靠对齐维护的，是同一段
 * 代码跑出来的。
 *
 * 代价是每次请求重读一遍文件（1500 行约 30 毫秒，结算日可接受）。
 *
 * ## 取不到时返回 null，不给空表
 *
 * 批次没跑过、批次文件已不在盘上、这批被挂起（缺列）——这三种都返回
 * null，由接口层转 404。**绝不用空表顶替**：空表与「这批真的一条都没有」
 * 在界面上长得一样，医保办会以为核对完了、可以提交了。
 */
function createLedgerSource(runtime: WaiverRuntime, source: RunReadSource): LedgerSource {
  /**
   * 把某一批读出来并**判一遍**（核对表与详情抽屉共用这一份）。
   *
   * 取不到时返回 null（批次没跑过 / 文件已不在盘上 / 这批被挂起）。
   */
  function loadJudgedBatch(batchNo: string): {
    records: WaiverRecord[];
    verdicts: VerdictResult[];
    rows: LedgerRow[];
  } | null {
    // 批次文件路径从留痕库反查：结算日看的是**已经跑过的那一批**，
    // 不是磁盘上随便一个文件。
    const runRows = source.listRunRows(null, 1, batchNo);
    const last = runRows[0];
    if (last === undefined) return null;
    if (!existsSync(last.file_path)) return null;

    const batch = readWaiverBatch(last.file_path);
    // 这批被挂起（缺列 / 编码坏了）：读不出可核对的条目，不给半张表。
    if (batch.batch_held) return null;

    const entries = batch.records.map((record) => ({
      record,
      verdict: judge(record, runtime.catalog),
    }));
    return {
      records: batch.records,
      verdicts: entries.map((entry) => entry.verdict),
      // 确认状态列跟着本批的**确认台账**走：确认过的条目要显示「已确认」，
      // 否则页面上写着「待确认」、后端却已经放行，两边说法不一致。
      rows: buildLedgerTable(entries, {
        confirmations: runtime.engine.listConfirmations(batchNo),
      }).rows,
    };
  }

  return {
    listLedgerRows(batchNo: string) {
      const judged = loadJudgedBatch(batchNo);
      return judged === null ? null : judged.rows;
    },

    /**
     * 条目详情（详情抽屉）。
     *
     * 与核对表**同源**：同一批、同一遍判定，只是多给了几条逐条信息
     * （原文行号 / 目录版本 / 四项勾稽值 / 依据条款号与原文）。
     *
     * 「批次没有」与「这一条没有」分开报：批次没跑过与条目不存在，
     * 排查时要去的地方不一样。
     */
    getCaseDetail(batchNo: string, caseId: string) {
      const judged = loadJudgedBatch(batchNo);
      if (judged === null) return { found: false, reason: 'batch_not_found' };
      const index = judged.records.findIndex((record) => record.case_id === caseId);
      if (index < 0) return { found: false, reason: 'case_not_found' };
      return {
        found: true,
        detail: buildCaseDetail({
          batchNo,
          record: judged.records[index],
          verdict: judged.verdicts[index],
          ledgerRow: judged.rows[index],
          // 逐条确认明细与核对表的确认状态列**同源**（同一份确认台账）。
          confirmations: runtime.engine.listConfirmations(batchNo),
        }),
      };
    },
  };
}

/**
 * 批次投影的补充字段。
 *
 * 读模型（`src/workflow/runs.ts`）给的是**执行事实**（状态、轨迹、错误码）；
 * 界面上还要「这批多少条、四态各多少、挂在谁那儿」——这些在引擎的批次
 * 投影里，补进来，页面就不用再开一个接口。
 *
 * **缺失 ≠ 零**：四态分布与条目数取不到时给 null，不给 0。
 */
function enrichBatch(runtime: WaiverRuntime, batch: BatchProjection): Record<string, unknown> {
  const tallies = runtime.engine.batchVerdictTally(batch.batch_no);
  const confirmation = runtime.engine.batchConfirmationStatus(batch.batch_no);
  return {
    // 状态的中文说法由后端给（前端不另写一套）：徽标用短说法，详情用完整解释。
    status_label: BATCH_STATE_SHORT_LABELS[batch.status] ?? batch.status,
    status_detail: BATCH_STATE_LABELS[batch.status] ?? batch.status,
    record_count: tallies?.record_count ?? null,
    verdict_tally:
      tallies === null
        ? null
        : {
            consistent: tallies.tally.consistent,
            difference: tallies.tally.difference,
            undetermined: tallies.tally.undetermined,
            refuse: tallies.tally.refuse,
          },
    hold_reason: runtime.engine.batchHoldReason(batch.batch_no),
    confirmation_status: confirmation.status,
    /**
     * 双人确认的**明细**（实时工作台⑤）。
     *
     * 提交按钮的禁用态与原因行要写「12 条待确认，其中 3 条缺财务科结算岗
     * 确认」——只有 `confirmation_status`（一个四态词）写不出这句话，
     * 所以把未确认条数、缺哪个岗位、缺几条一并给出。
     */
    confirmation: {
      pending_count: confirmation.pending_count,
      confirmed_count: confirmation.confirmed_count,
      unconfirmed_count: confirmation.unconfirmed_count,
      unconfirmed_case_ids: [...confirmation.unconfirmed_case_ids],
      confirmed: confirmation.confirmed,
      confirmed_roles: [...confirmation.confirmed_roles],
      missing_roles: [...confirmation.missing_roles],
      missing_counts: { ...confirmation.missing_counts },
      denial_reason: confirmation.denial_reason,
      reason_zh: confirmation.reason_zh,
      can_submit: confirmation.can_submit,
    },
    writeback_status: runtime.engine.batchWritebackStatus(batch.batch_no),
  };
}

/**
 * 写入侧接线（实时工作台⑤）：双人确认与结算提交。
 *
 * 两条纪律在这一层落地：
 *
 *  1. **确认只增不改**：确认记录交给引擎（`recordConfirmation`），引擎写
 *     审计表；本层不另存一份，页面刷新后确认状态仍从引擎的确认台账读。
 *  2. **提交前再校验一次**：`submitBatch` 先用引擎的判定口径
 *     （`assertSubmittable`）查一次双人确认是否成立，不成立就抛
 *     `confirmation_incomplete`——**一次外发调用都不发生**。页面上的禁用
 *     按钮只是提示，这里才是保证。
 *
 * 提交的实现是**触发一次运行**（状态机允许 `held → running`）：
 * 结算日把同一批再跑一遍是常事，确认补齐后这一轮就会走到提交步，
 * 幂等 claim 保证同一批次重投只产生一次外发调用。
 */
function createWriteApi(runtime: WaiverRuntime, source: RunReadSource): ConfirmationWriteApi {
  return {
    recordConfirmation(batchNo: string, record: ConfirmationRecord) {
      runtime.engine.recordConfirmation(batchNo, record);
      return runtime.engine.batchConfirmationStatus(batchNo);
    },

    async submitBatch(batchNo: string) {
      // ① 后端再校验一次：前端禁用只是提示，不是保证。
      assertSubmittable(runtime.engine.batchConfirmationStatus(batchNo));

      // ② 找到这一批的文件并触发一次运行：确认补齐后，这一轮会走到提交步。
      const outcome = await triggerBatchRun(runtime, source, batchNo);

      return {
        batch_no: batchNo,
        accepted: outcome.accepted,
        run_id: outcome.run_id,
        run_status: outcome.run_status,
        error_code: outcome.error_code,
        message:
          outcome.run_status === 'completed'
            ? `批次 ${batchNo} 本轮已跑完，提交结果看步骤轨迹`
            : `批次 ${batchNo} 本轮跑完但未提交成功：${outcome.message}`,
      };
    },
  };
}

/**
 * 破坏性操作写入侧（实时工作台⑥ · 撤回确认 / 重跑批次）。
 *
 * 两条纪律：
 *
 *  1. **已结算的批次撤不了也重跑不了**：钱已经出去、回执已经回来，
 *     这时候「撤回确认」或「重跑」都不是补救而是制造新的不一致，一律
 *     按 `illegal_state_transition` 拒绝。
 *  2. **重跑不绕过幂等**：重跑走的是同一个批次号与同一个幂等键，平台
 *     侧仍然只认一次结算。
 */
function createDestructiveApi(runtime: WaiverRuntime, source: RunReadSource): DestructiveWriteApi {
  return {
    withdrawConfirmations(batchNo: string, input: { role: ConfirmationRole; approver: string }) {
      const state = runtime.engine.batchState(batchNo);
      if (state === null) {
        throw new WorkflowError('batch_not_found', `批次不存在或尚未跑完：${batchNo}`, {
          batch_no: batchNo,
        });
      }
      if (SETTLED_BATCH_STATES.includes(state)) {
        throw new WorkflowError(
          'illegal_state_transition',
          `批次 ${batchNo} 已结算（${BATCH_STATE_LABELS[state]}），确认已随结算生效，撤不回来`,
          { batch_no: batchNo, state },
        );
      }
      const withdrawnCount = runtime.engine.withdrawConfirmations(batchNo, input);
      return {
        withdrawn_count: withdrawnCount,
        confirmation: runtime.engine.batchConfirmationStatus(batchNo),
      };
    },

    async rerunBatch(batchNo: string) {
      const state = runtime.engine.batchState(batchNo);
      if (state === null) {
        throw new WorkflowError('batch_not_found', `批次不存在或尚未跑完：${batchNo}`, {
          batch_no: batchNo,
        });
      }
      if (SETTLED_BATCH_STATES.includes(state)) {
        throw new WorkflowError(
          'illegal_state_transition',
          `批次 ${batchNo} 已结算（${BATCH_STATE_LABELS[state]}），重跑没有业务意义`,
          { batch_no: batchNo, state },
        );
      }
      const outcome = await triggerBatchRun(runtime, source, batchNo);
      return {
        batch_no: batchNo,
        accepted: outcome.accepted,
        run_id: outcome.run_id,
        run_status: outcome.run_status,
        error_code: outcome.error_code,
        message:
          outcome.run_status === 'completed'
            ? `批次 ${batchNo} 已重跑一遍，结论与轨迹看步骤轨迹`
            : `批次 ${batchNo} 重跑未完成：${outcome.message}`,
      };
    },
  };
}

/**
 * 触发一次运行（提交与重跑共用一条路径）。
 *
 * 找到这一批的文件 → 用同一份文件再触发一轮。带真实修改时间：投递目录
 * 监听靠「文件变没变」判断要不要重跑，少了这一项，触发之后监听会以为
 * 文件没变、却又跑一遍。
 */
async function triggerBatchRun(
  runtime: WaiverRuntime,
  source: RunReadSource,
  batchNo: string,
): Promise<{
  accepted: boolean;
  run_id: string | null;
  run_status: string | null;
  error_code: string | null;
  message: string;
}> {
  const runRows = source.listRunRows(null, 1, batchNo);
  const last = runRows[0];
  if (last === undefined) {
    throw new WorkflowError('batch_not_found', `批次不存在或尚未跑完：${batchNo}`, {
      batch_no: batchNo,
    });
  }
  if (!existsSync(last.file_path)) {
    throw new WorkflowError(
      'batch_not_found',
      `批次文件已不在盘上，无法继续处理：${batchNo}（${last.file_path}）`,
      { batch_no: batchNo, file_path: last.file_path },
    );
  }

  const stat = statSync(last.file_path);
  const outcome = await runtime.engine.trigger({
    batch_no: batchNo,
    file_path: last.file_path,
    file_name: basename(last.file_path),
    size_bytes: stat.size,
    mtime_ms: stat.mtimeMs,
    stable: true,
    sibling_files: 1,
  });

  return {
    accepted: outcome.outcome === 'executed',
    run_id: outcome.run_id,
    run_status: outcome.run_status,
    error_code: outcome.error_code,
    message: outcome.outcome !== 'executed' ? outcome.message : `本轮 ${outcome.run_status}`,
  };
}

/**
 * 一次 HTTP 请求的处理（静态页 / 读接口 / 写入侧 / SSE）。
 *
 * 写入侧要 await（提交会跑一轮八步），所以这一层是 async；读接口本身仍是
 * 同步纯函数，两者由 `dispatch`（写入路由 + 读路由兜底）分流。
 */
async function handleRequest(
  req: import('node:http').IncomingMessage,
  res: ServerResponse,
  context: {
    host: string;
    requestedPort: number;
    dispatch: (request: {
      method: string;
      path: string;
      query: Record<string, string>;
      body?: unknown;
    }) => Promise<ApiResponse>;
    router: (request: { method: string; path: string; query: Record<string, string> }) => ApiResponse;
    mounts: StaticMount[];
    heartbeatMs: number;
    streams: Set<ServerResponse>;
    bus: WorkbenchEventBus;
  },
): Promise<void> {
  const { host, requestedPort, dispatch, router, mounts, heartbeatMs, streams, bus } = context;
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${host}:${requestedPort}`}`);
  const path = url.pathname;

  // SSE 通道：必须在 REST 路由**之前**拦下来——它不是「返回一个 JSON」，
  // 而是一条一直挂着的响应。
  if (path === BATCH_STREAM_PATH) {
    openStream(req, res, { bus, router, heartbeatMs, streams });
    return;
  }

  if (path.startsWith('/api/')) {
    const query: Record<string, string> = {};
    for (const [key, value] of url.searchParams) query[key] = value;
    const method = (req.method ?? 'GET').toUpperCase();
    let body: unknown = undefined;
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      body = await readJsonBody(req);
    }
    const response: ApiResponse = await dispatch({ method, path, query, body });
    res.writeHead(response.status, response.headers);
    // `raw` 响应体原样写出去（导出 CSV 用）；没有就 JSON 序列化。
    res.end(response.raw === undefined ? JSON.stringify(response.body) : response.raw);
    return;
  }

  // 静态页。
  const file = resolveStaticFile(mounts, path);
  if (file === null) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('页面不存在');
    return;
  }
  res.writeHead(200, {
    'content-type': contentTypeFor(file),
    'cache-control': 'no-cache',
  });
  res.end(readStaticFile(file));
}

/**
 * 读请求体（JSON）。
 *
 * 读不出来时给一个**标记对象**而不是抛错——由写入路由转成 400 +
 * `invalid_request_body`。请求体解析失败不该让连接直接断掉：页面要能
 * 看到一句「请求体不是合法 JSON」，而不是一个网络错误。
 */
async function readJsonBody(req: import('node:http').IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of req) chunks.push(chunk as Buffer);
  } catch {
    return { __parse_error: '请求体读取失败' };
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    return { __parse_error: '请求体不是合法 JSON' };
  }
}

/** 打开一条 SSE 连接。 */
function openStream(
  req: import('node:http').IncomingMessage,
  res: ServerResponse,
  context: {
    bus: WorkbenchEventBus;
    router: (request: { method: string; path: string; query: Record<string, string> }) => ApiResponse;
    heartbeatMs: number;
    streams: Set<ServerResponse>;
  },
): void {
  res.writeHead(200, { ...SSE_HEADERS });
  context.streams.add(res);
  // 告诉浏览器隔多久重连一次（浏览器自己按这个间隔退避重连）。
  res.write(formatSseRetry(SSE_RETRY_MS));

  // 首帧给一份快照：刚打开的页面不用等下一次事件就能画出来。
  const snapshot = context.router({ method: 'GET', path: '/api/v1/batches', query: { limit: '100' } });
  res.write(
    formatSseEvent('snapshot', {
      batches: (snapshot.body as { batches?: unknown[] }).batches ?? [],
      next: (snapshot.body as { next?: unknown }).next ?? null,
    }),
  );

  const unsubscribe = context.bus.subscribe((event) => {
    try {
      res.write(formatSseEvent(event.kind, event));
    } catch {
      /* 连接已经断了：下面的 close 事件会收尾。 */
    }
  });

  // 心跳：代理会掐掉长时间不吐字节的连接。
  const heartbeat = setInterval(() => {
    try {
      res.write(formatSseComment('keep-alive'));
    } catch {
      /* 写不进去就等 close 事件收尾。 */
    }
  }, context.heartbeatMs);
  heartbeat.unref?.();

  const cleanup = () => {
    clearInterval(heartbeat);
    unsubscribe();
    context.streams.delete(res);
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
}
