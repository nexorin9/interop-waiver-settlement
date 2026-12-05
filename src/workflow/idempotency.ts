/**
 * 流程引擎⑦：幂等 claim（同一批次不产生第二次外发）。
 *
 * 一句话：**同一个幂等键只允许取得一次 claim，也就只允许产生一次外发调用。**
 *
 * 为什么这是结算场景里最贵的一条纪律：
 *
 * - 结算日**重投一次 xlsx 是家常便饭**——医保办以为没投上又投一次、信息科
 *   手工补投一次、平台那边超时了医保办再投一次。没有幂等，每一次重投都是
 *   一次真金白银的二次结算，事后冲不回来（区域平台冲正与撤回本轮不实现）。
 * - 幂等必须在**提交之前**落地，而不是提交之后查重：查重是「事后发现已经
 *   提交过」，但钱已经动过一次了。claim 的作用是把「同键第二次提交」挡在
 *   外发之前。
 * - claim 必须是**持久的**：常驻服务重启、运维 CLI 另起一个进程、结算日
 *   中途换机器——这些情况下「内存里记着已提交过」都不算数，只有落库的
 *   claim 行算数。
 *
 * 源产品对应实现：`<工作流 crate>/src/lib.rs:482-488` 与 `:617-626` 的持久
 * claim 行 `(community_id, workflow_id, scheduled_for)`。源侧的三条纪律原样
 * 保留：
 *
 * 1. **先落 claim 再执行**：claim 是跨实例 at-most-once 的边界，不是事后
 *    的去重日志；命中既有 claim 的那一方（源侧 `Ok(None)`）**在产生任何副作用
 *    之前**就退出（本侧：不外发、不提交）。
 * 2. **授权闸门在 claim 之前**（源侧 SEC-006 段的注释原文：「Placing the gate
 *    after the claim would let a revoked owner's workflow consume the
 *    at-most-once fire slot」）：被撤权的经办人不该把这一次的提交名额占掉。
 *    本产品的对应顺序是**引擎的授权硬闸 → 处理器取 claim → 外发**，
 *    `handlers.ts` 里的注释已把这条顺序写死。
 * 3. **claim 行在运行创建失败时仍然留着**（源侧注释原文：「at-most-once is
 *    preserved over exactly-once on transient run-insert failures」）：宁可漏
 *    一次（人工可查、可释放），不可多一次（二次扣款）。本侧对应：claim 取得
 *    后若外发失败，claim **不自动释放**，批次停在待重投；要重投必须由人
 *    显式 `release()` 并写明原因。
 *
 * 改写的地方：源侧的 claim 键是 `(community_id, workflow_id, scheduled_for)`
 * （社区 + 工作流 + 计划时刻），本侧换成业务键 `(batch_no, catalog_version)`
 * ——批次号 × 互认目录版本。外发的 `Idempotency-Key` 请求头用同一个键，
 * 平台侧与本院侧说的是同一件事。
 *
 * 固定词表：`claimed`（已占坑，提交未回执）/ `submitted`（已提交，回执已到）/
 * `receipted`（回执已核对）/ `released`（人工释放，可重新取得）。
 */
import type { DatabaseSync } from 'node:sqlite';

import { WorkflowError } from './errors.ts';

/* ------------------------------------------------------------------ *
 * 固定词表
 * ------------------------------------------------------------------ */

/** claim 状态词表（固定，不允许自由文本）。 */
export const CLAIM_STATUSES = ['claimed', 'submitted', 'receipted', 'released'] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

/**
 * claim 的三种判定结局（纯函数产物，可穷举测试）。
 *
 * - `acquired`：本次取得了 claim，可以外发；
 * - `in_progress`：同一键的提交**正在进行中**，本方不并发外发；
 * - `duplicate_submitted`：同一键**已经提交过**，本方不外发，复用既有回执号。
 */
export type ClaimOutcome = 'acquired' | 'in_progress' | 'duplicate_submitted';

/* ------------------------------------------------------------------ *
 * 键与目标
 * ------------------------------------------------------------------ */

/**
 * claim 的业务键：批次号 × 互认目录版本。
 *
 * 用**二元组**而不是一个字符串做唯一性约束：对外发的 `Idempotency-Key` 请求头
 * 用的是 `${批次号}-${目录版本}` 这个字符串，但那个字符串在理论上可能撞
 * （批次号本身带 `-` 时），所以库里的唯一性落在二元组上，字符串只作展示与
 * 报头用。
 */
export interface IdempotencyTarget {
  batch_no: string;
  catalog_version: string;
}

/**
 * 幂等键能不能放进 HTTP 请求头。
 *
 * `Idempotency-Key` 是 HTTP 请求头，值只能是**可打印 ASCII**。批次号里
 * 出现中文（或任何非 ASCII 字符、或空格）时，`fetch` 会在**发包之前**就抛
 * `TypeError: Cannot convert argument to a ByteString`：请求根本没出去，报文
 * 也没错，报错信息却与「网络失败」长得一样——排查时最容易走错路的那一类。
 *
 * 所以这件事在**外发之前**就要挑明：键不合法 → 报固定错误码
 * `integration_config_invalid`（对接配置不合法）、整批挂起、**零外发调用**。
 *
 * 批次号是结算清单的流水号口径（§1 基本信息），现场本来就是 ASCII 流水号；
 * 真出现非 ASCII，那是配置问题——该让人改配置，不是让程序硬把一个发不出去的
 * 请求递出去。
 */
export function checkHeaderSafeIdempotencyKey(key: string): {
  /** 能不能放进请求头。 */
  ok: boolean;
  /** 不能放时的一句话原因（能放时为 null）。 */
  reason_zh: string | null;
  /** 第一个不合法字符的位置（-1 表示都合法）。 */
  bad_index: number;
} {
  const chars = [...key];
  const bad = chars.findIndex((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    // 可打印 ASCII：0x21（!）到 0x7E（~）。空格与控制字符同样不行。
    return code < 0x21 || code > 0x7e;
  });
  if (bad < 0) return { ok: true, reason_zh: null, bad_index: -1 };
  return {
    ok: false,
    reason_zh:
      `幂等键含不能放进 HTTP 请求头的字符（第 ${bad + 1} 个字符「${chars[bad]}」）：` +
      'Idempotency-Key 只能是可打印 ASCII，批次号与互认目录版本都不能带中文或空格',
    bad_index: bad,
  };
}

/**
 * 幂等键字符串：`<批次号>-<互认目录版本>`。
 *
 * 多目录版本的批次用版本号排序拼接，保证同一批次每次算出来的键一样
 * （键变了就等于换了一笔提交，幂等就失效了）。
 */
export function idempotencyKeyFor(
  batchNo: string,
  catalogVersions: readonly string[],
): string {
  const versions = [...new Set(catalogVersions.map((v) => v.trim()).filter((v) => v !== ''))].sort();
  const versionPart = versions.length === 1 ? versions[0] : versions.join('+');
  return `${batchNo}-${versionPart}`;
}

/**
 * 由批次号与目录版本列表算出 claim 目标。
 *
 * 与 {@link idempotencyKeyFor} 用同一套版本归并口径——键与目标必须永远一致，
 * 否则会出现「键一样但目标不一样」的幽灵重复。
 */
export function claimTargetFor(
  batchNo: string,
  catalogVersions: readonly string[],
): IdempotencyTarget {
  const versions = [...new Set(catalogVersions.map((v) => v.trim()).filter((v) => v !== ''))].sort();
  const versionPart = versions.length === 1 ? versions[0] : versions.join('+');
  return { batch_no: batchNo, catalog_version: versionPart };
}

/* ------------------------------------------------------------------ *
 * 记录与判定
 * ------------------------------------------------------------------ */

/** 一条 claim 记录（库里的一行 / 内存里的一条）。 */
export interface ClaimRecord {
  idempotency_key: string;
  batch_no: string;
  catalog_version: string;
  status: ClaimStatus;
  /** 平台回执号（提交成功后回填；复用既有提交时靠它省掉第二次外发）。 */
  receipt_no: string | null;
  /** 取得这个 claim 的运行号。 */
  run_id: string | null;
  /** 取得这个 claim 的经办人。 */
  operator: string | null;
  claimed_at: string;
  updated_at: string;
  /** 释放原因（`released` 时必填）。 */
  release_reason: string | null;
}

/** 一次 claim 判定的结论。 */
export interface ClaimDecision {
  outcome: ClaimOutcome;
  /** 本次是否取得 claim（只有 `acquired` 为 true）。 */
  acquired: boolean;
  idempotency_key: string;
  batch_no: string;
  catalog_version: string;
  /** 命中既有 claim 时的状态（本次取得时为 `claimed`）。 */
  status: ClaimStatus | null;
  /** 可复用的回执号（命中已提交/已回执的 claim 时有值）。 */
  receipt_no: string | null;
  /** 给医保办看的一句话（不用去看日志就知道发生了什么）。 */
  message_zh: string;
  /** 命中的既有记录（本次取得时为 null）。 */
  existing: ClaimRecord | null;
}

/**
 * 纯判定函数：既有 claim 记录 + 目标 → 判定结论。
 *
 * 不做 IO，因此三种结局可以逐条穷举测试：
 *
 * - 没有既有记录 → `acquired`（本方取得，可以外发）；
 * - 既有记录是 `claimed` → `in_progress`（坑已被占，提交进行中，不并发外发）；
 * - 既有记录是 `submitted` / `receipted` → `duplicate_submitted`
 *   （已经提交过，**不外发**，并把既有回执号带出去供下游复用）；
 * - 既有记录是 `released` → `acquired`（人工已释放，可以重新取得）。
 */
export function decideClaim(
  existing: ClaimRecord | null,
  target: IdempotencyTarget,
): ClaimDecision {
  const idempotency_key = `${target.batch_no}-${target.catalog_version}`;

  if (existing === null) {
    return {
      outcome: 'acquired',
      acquired: true,
      idempotency_key,
      batch_no: target.batch_no,
      catalog_version: target.catalog_version,
      status: 'claimed',
      receipt_no: null,
      message_zh: `幂等键 ${idempotency_key} 本次取得 claim，允许发起一次外发`,
      existing: null,
    };
  }

  if (existing.status === 'claimed') {
    return {
      outcome: 'in_progress',
      acquired: false,
      idempotency_key,
      batch_no: target.batch_no,
      catalog_version: target.catalog_version,
      status: 'claimed',
      receipt_no: existing.receipt_no,
      message_zh:
        `幂等键 ${idempotency_key} 的提交正在进行中（claim 已占坑、尚未拿到回执），` +
        '本方不并发外发，等待前一次提交的结果',
      existing,
    };
  }

  if (existing.status === 'submitted' || existing.status === 'receipted') {
    return {
      outcome: 'duplicate_submitted',
      acquired: false,
      idempotency_key,
      batch_no: target.batch_no,
      catalog_version: target.catalog_version,
      status: existing.status,
      receipt_no: existing.receipt_no,
      message_zh:
        `幂等键 ${idempotency_key} 已有提交记录（状态 ${existing.status}` +
        (existing.receipt_no ? `，回执号 ${existing.receipt_no}` : '') +
        '），命中既有提交，本方不再发起外发',
      existing,
    };
  }

  // released：人工已释放该幂等键，可以重新取得。
  return {
    outcome: 'acquired',
    acquired: true,
    idempotency_key,
    batch_no: target.batch_no,
    catalog_version: target.catalog_version,
    status: 'claimed',
    receipt_no: null,
    message_zh:
      `幂等键 ${idempotency_key} 此前已由人工释放，本方重新取得 claim，允许发起一次外发`,
    existing,
  };
}

/* ------------------------------------------------------------------ *
 * 存储端口
 * ------------------------------------------------------------------ */

/** claim 操作的上下文（留痕用）。 */
export interface ClaimContext {
  /** 取得 claim 的运行号。 */
  run_id?: string | null;
}

/** 释放结果（释放可能因业务规则被拒，不抛错）。 */
export interface ReleaseResult {
  released: boolean;
  record: ClaimRecord | null;
  reason_zh: string;
}

/**
 * 幂等 claim 存储端口。
 *
 * 只有五个方法：取得、标记已提交、标记已回执、释放、查。
 * **没有**「按回执号反查」「批量删除」这类口子——claim 的用途就是钉死
 * 「这个键只能提交一次」，多给一个口子就多一条二次扣款的路。
 */
export interface IdempotencyClaimStore {
  /** 取得 claim；命中既有 claim 时不取得，并说明为什么。 */
  claim(target: IdempotencyTarget, context?: ClaimContext): Promise<ClaimDecision>;
  /** 外发成功后标记为 `submitted` 并回填回执号。 */
  markSubmitted(
    target: IdempotencyTarget,
    receipt_no: string,
    context?: ClaimContext,
  ): Promise<ClaimRecord | null>;
  /** 回执核对完成后标记为 `receipted`。 */
  markReceipted(
    target: IdempotencyTarget,
    receipt_no: string,
    context?: ClaimContext,
  ): Promise<ClaimRecord | null>;
  /** 人工释放（必须写明原因）。 */
  release(target: IdempotencyTarget, reason: string): Promise<ReleaseResult>;
  /** 查一条 claim（没有则 null）。 */
  get(target: IdempotencyTarget): Promise<ClaimRecord | null>;
  /** 全部 claim（按取得时间排序）。 */
  list(): Promise<ClaimRecord[]>;
}

/* ------------------------------------------------------------------ *
 * 内存实现（单进程内的替身）
 * ------------------------------------------------------------------ */

/** 内存实现：键 → 记录。判定口径与 SQLite 实现完全一致。 */
export class InMemoryIdempotencyClaimStore implements IdempotencyClaimStore {
  private readonly records = new Map<string, ClaimRecord>();
  private readonly now: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }

  private static slot(target: IdempotencyTarget): string {
    return `${target.batch_no}\0${target.catalog_version}`;
  }

  async claim(target: IdempotencyTarget, context: ClaimContext = {}): Promise<ClaimDecision> {
    const slot = InMemoryIdempotencyClaimStore.slot(target);
    const existing = this.records.get(slot) ?? null;
    const decision = decideClaim(existing, target);
    if (!decision.acquired) return decision;

    const at = this.now().toISOString();
    const record: ClaimRecord = {
      idempotency_key: decision.idempotency_key,
      batch_no: target.batch_no,
      catalog_version: target.catalog_version,
      status: 'claimed',
      receipt_no: null,
      run_id: context.run_id ?? null,
      operator: null,
      claimed_at: existing ? existing.claimed_at : at,
      updated_at: at,
      release_reason: null,
    };
    this.records.set(slot, record);
    return { ...decision, existing: null };
  }

  async markSubmitted(
    target: IdempotencyTarget,
    receipt_no: string,
    context: ClaimContext = {},
  ): Promise<ClaimRecord | null> {
    return this.transition(target, 'submitted', receipt_no, context);
  }

  async markReceipted(
    target: IdempotencyTarget,
    receipt_no: string,
    context: ClaimContext = {},
  ): Promise<ClaimRecord | null> {
    return this.transition(target, 'receipted', receipt_no, context);
  }

  private transition(
    target: IdempotencyTarget,
    status: ClaimStatus,
    receipt_no: string,
    context: ClaimContext,
  ): ClaimRecord | null {
    const slot = InMemoryIdempotencyClaimStore.slot(target);
    const existing = this.records.get(slot);
    if (!existing) return null;
    const updated: ClaimRecord = {
      ...existing,
      status,
      receipt_no,
      run_id: context.run_id ?? existing.run_id,
      updated_at: this.now().toISOString(),
    };
    this.records.set(slot, updated);
    return updated;
  }

  async release(target: IdempotencyTarget, reason: string): Promise<ReleaseResult> {
    const slot = InMemoryIdempotencyClaimStore.slot(target);
    const existing = this.records.get(slot);
    if (!existing) {
      return { released: false, record: null, reason_zh: '没有这条 claim，无需释放' };
    }
    if (existing.status === 'receipted') {
      return {
        released: false,
        record: existing,
        reason_zh:
          '这条 claim 已经回执核对完成（钱已结算），不允许释放——释放会让同一批次被二次提交',
      };
    }
    const updated: ClaimRecord = {
      ...existing,
      status: 'released',
      receipt_no: null,
      release_reason: reason,
      updated_at: this.now().toISOString(),
    };
    this.records.set(slot, updated);
    return { released: true, record: updated, reason_zh: `已释放幂等键，原因：${reason}` };
  }

  async get(target: IdempotencyTarget): Promise<ClaimRecord | null> {
    return this.records.get(InMemoryIdempotencyClaimStore.slot(target)) ?? null;
  }

  async list(): Promise<ClaimRecord[]> {
    return [...this.records.values()].sort((a, b) => a.claimed_at.localeCompare(b.claimed_at));
  }
}

/* ------------------------------------------------------------------ *
 * SQLite 实现（持久 claim）
 * ------------------------------------------------------------------ */

/**
 * 持久幂等 claim 存储（SQLite 单文件）。
 *
 * 与内存实现的差别只有一处，但这一处是全部意义所在：**claim 落库**。
 * 常驻服务重启、运维 CLI 另起进程、结算日换机器——claim 都在。
 *
 * 「同一键只有一行」由数据库的唯一约束保证
 * （`UNIQUE (batch_no, catalog_version)`），不是由应用层的先查后插保证：
 * 先查后插在并发下会插出两行，唯一约束不会。取得 claim 用
 * `INSERT ... ON CONFLICT DO NOTHING` + 变更行数判定，因此**并发抢同一个键
 * 时只有一个能拿到**。
 *
 * 这张表**不是**只增不改的：claim 行承载的是「当前占用状态」，回执号要
 * 回填进来、释放也要改状态。只增不改的纪律针对的是**轨迹与审计**
 * （`step_traces` / `audit`）——那是举证链；claim 行是资源占用记录。
 * 每次状态变更都会落进步骤轨迹与审计（见 `handlers.ts` 的提交步产出）。
 */
export class SqliteIdempotencyClaimStore implements IdempotencyClaimStore {
  private readonly db: DatabaseSync;
  private readonly operator: string | null;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, options: { operator?: string | null; now?: () => Date } = {}) {
    this.db = db;
    this.operator = options.operator ?? null;
    this.now = options.now ?? (() => new Date());
  }

  async claim(target: IdempotencyTarget, context: ClaimContext = {}): Promise<ClaimDecision> {
    const idempotency_key = `${target.batch_no}-${target.catalog_version}`;
    const at = this.now().toISOString();

    try {
      const inserted = this.db
        .prepare(
          `INSERT INTO idempotency_claims (
             idempotency_key, batch_no, catalog_version, status,
             receipt_no, run_id, operator, claimed_at, updated_at, release_reason
           ) VALUES (?, ?, ?, 'claimed', NULL, ?, ?, ?, ?, NULL)
           ON CONFLICT (batch_no, catalog_version) DO NOTHING`,
        )
        .run(
          idempotency_key,
          target.batch_no,
          target.catalog_version,
          context.run_id ?? null,
          this.operator,
          at,
          at,
        );

      if (Number(inserted.changes) === 1) {
        return decideClaim(null, target);
      }

      // 已存在：先看是不是人工释放过的——释放过就重新取得（条件更新保证
      // 并发下只有一个能把 released 抢回来）。
      const existing = this.readRow(target);
      if (existing && existing.status === 'released') {
        const reactivated = this.db
          .prepare(
            `UPDATE idempotency_claims
                SET status = 'claimed', receipt_no = NULL, run_id = ?, operator = ?,
                    claimed_at = ?, updated_at = ?, release_reason = NULL
              WHERE batch_no = ? AND catalog_version = ? AND status = 'released'`,
          )
          .run(
            context.run_id ?? null,
            this.operator,
            at,
            at,
            target.batch_no,
            target.catalog_version,
          );
        if (Number(reactivated.changes) === 1) {
          return decideClaim(null, target);
        }
      }

      const current = this.readRow(target);
      return decideClaim(current, target);
    } catch (err) {
      // claim 落库失败 → **不外发**（fail-closed）：查不到权威状态就不当作
      // 「可以提交」。引擎会把这一步记为 failed + 固定错误码 database_error。
      throw claimStoreError(err);
    }
  }

  async markSubmitted(
    target: IdempotencyTarget,
    receipt_no: string,
    context: ClaimContext = {},
  ): Promise<ClaimRecord | null> {
    return this.transition(target, 'submitted', receipt_no, context);
  }

  async markReceipted(
    target: IdempotencyTarget,
    receipt_no: string,
    context: ClaimContext = {},
  ): Promise<ClaimRecord | null> {
    return this.transition(target, 'receipted', receipt_no, context);
  }

  private transition(
    target: IdempotencyTarget,
    status: ClaimStatus,
    receipt_no: string,
    context: ClaimContext,
  ): ClaimRecord | null {
    const at = this.now().toISOString();
    try {
      const result = this.db
        .prepare(
          `UPDATE idempotency_claims
              SET status = ?, receipt_no = ?, run_id = COALESCE(?, run_id), updated_at = ?
            WHERE batch_no = ? AND catalog_version = ?`,
        )
        .run(status, receipt_no, context.run_id ?? null, at, target.batch_no, target.catalog_version);
      if (Number(result.changes) === 0) return null;
      return this.readRow(target);
    } catch (err) {
      // 回执号回填失败要显式报错，不能静默吞掉——这一行是「这批提交过了、
      // 回执号是什么」的权威答案，吞掉它等于让下一轮重投去二次提交。
      throw claimStoreError(err);
    }
  }

  async release(target: IdempotencyTarget, reason: string): Promise<ReleaseResult> {
    const existing = this.readRow(target);
    if (!existing) {
      return { released: false, record: null, reason_zh: '没有这条 claim，无需释放' };
    }
    if (existing.status === 'receipted') {
      return {
        released: false,
        record: existing,
        reason_zh:
          '这条 claim 已经回执核对完成（钱已结算），不允许释放——释放会让同一批次被二次提交',
      };
    }
    const at = this.now().toISOString();
    const result = this.db
      .prepare(
        `UPDATE idempotency_claims
            SET status = 'released', receipt_no = NULL, release_reason = ?, updated_at = ?
          WHERE batch_no = ? AND catalog_version = ?`,
      )
      .run(reason, at, target.batch_no, target.catalog_version);
    if (Number(result.changes) === 0) {
      return { released: false, record: this.readRow(target), reason_zh: '这条 claim 没能释放' };
    }
    return {
      released: true,
      record: this.readRow(target),
      reason_zh: `已释放幂等键，原因：${reason}`,
    };
  }

  async get(target: IdempotencyTarget): Promise<ClaimRecord | null> {
    return this.readRow(target);
  }

  /**
   * 同步读一行 claim。
   *
   * 内部用同步读（而不是 `await this.get(...)`）：`claim()` 的判定必须在
   * **同一个同步片段**里完成，否则两次并发的 `claim()` 会各自拿到一个
   * 「还没落库的读」而双双认为自己是第一个。
   */
  private readRow(target: IdempotencyTarget): ClaimRecord | null {
    const row = this.db
      .prepare(
        `SELECT idempotency_key, batch_no, catalog_version, status, receipt_no,
                run_id, operator, claimed_at, updated_at, release_reason
           FROM idempotency_claims
          WHERE batch_no = ? AND catalog_version = ?`,
      )
      .get(target.batch_no, target.catalog_version) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      idempotency_key: String(row.idempotency_key),
      batch_no: String(row.batch_no),
      catalog_version: String(row.catalog_version),
      status: String(row.status) as ClaimStatus,
      receipt_no: row.receipt_no === null ? null : String(row.receipt_no),
      run_id: row.run_id === null ? null : String(row.run_id),
      operator: row.operator === null ? null : String(row.operator),
      claimed_at: String(row.claimed_at),
      updated_at: String(row.updated_at),
      release_reason: row.release_reason === null ? null : String(row.release_reason),
    };
  }

  async list(): Promise<ClaimRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT idempotency_key, batch_no, catalog_version, status, receipt_no,
                run_id, operator, claimed_at, updated_at, release_reason
           FROM idempotency_claims
          ORDER BY claimed_at, id`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      idempotency_key: String(row.idempotency_key),
      batch_no: String(row.batch_no),
      catalog_version: String(row.catalog_version),
      status: String(row.status) as ClaimStatus,
      receipt_no: row.receipt_no === null ? null : String(row.receipt_no),
      run_id: row.run_id === null ? null : String(row.run_id),
      operator: row.operator === null ? null : String(row.operator),
      claimed_at: String(row.claimed_at),
      updated_at: String(row.updated_at),
      release_reason: row.release_reason === null ? null : String(row.release_reason),
    }));
  }
}

/**
 * claim 取得失败时的落库错误（统一归到固定错误码 `database_error`）。
 *
 * claim 拿不到就**不能外发**——这是 fail-closed 的同一条纪律：查不到权威
 * 状态就不当作「可以提交」。
 */
export function claimStoreError(cause: unknown): WorkflowError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new WorkflowError('database_error', `幂等 claim 落库失败：${detail}`, { cause: detail });
}
