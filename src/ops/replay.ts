/**
 * 运维通道的 `replay`：按**同一幂等键**重投，不新开批次。
 *
 * ## 这个命令解决什么
 *
 * 结算日最难受的一种情况：提交那一步**超时了**。客户端超时只说明「我们没
 * 等到」，不说明「平台没收到」——钱可能已经出去了，也可能没动。这时候
 * 医保办只有两个选择，两个都有问题：
 *
 * - 再投一次 → 万一平台已经受理，就是**二次结算**（本轮不提供冲正与撤回，
 *   钱要不回来）；
 * - 不投 → 万一平台没收到，这批就永远结不了。
 *
 * `replay` 把这两难拆开，顺序是**先查回执，再决定要不要重投**：
 *
 * 1. **查回执**（本院落库的回执记录，按幂等键查）——查到了说明平台当时
 *    其实受理了，**一次都不多发**，直接把回执号报出来；
 * 2. **查不到才重投**，而且重投的三样东西**一个都不改**：
 *    - 批次号不变（批次号是本院台账的主键，换一个等于新开一笔结算）；
 *    - 幂等键不变（`<批次号>-<互认目录版本>`，平台按这个键去重）；
 *    - 报文不变（同一份批次文件、同一份目录版本重新组装）。
 *
 * 平台侧按键去重，所以「首次提交 + 超时重投」最终仍然只产生**一笔**结算。
 *
 * ## 没有 claim 就不许重投
 *
 * 幂等键来自**落库的 claim 行**（`(批次号, 互认目录版本)` 唯一约束）。没
 * 有 claim 行 = 这批从没提交过 = 没有可重投的幂等键 → 报错退出，让经办人
 * 先跑一次核对并确认，而不是让命令替他想一个键发出去。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { centsToYuan } from '../adapters/waiver-record.ts';
import { readWaiverBatch } from '../adapters/xlsx-waiver.ts';
import {
  idempotencyKeyMatchesBatch,
  submitWaiverSettlement,
} from '../outbound/regional-submit.ts';
import { judge, type CatalogSnapshot } from '../rules/verdict.ts';
import { openStoreDatabase } from '../store/schema.ts';
import { SqliteSettlementReceiptStore } from '../store/receipt-store.ts';
import { SqliteRunReadSource } from '../store/run-read-source.ts';
import { SqliteIdempotencyClaimStore, type ClaimRecord } from '../workflow/idempotency.ts';
import { verifyReceiptEnvelope, type SettlementReceiptEnvelope } from '../workflow/receipt.ts';

import { assertScopeCredentials } from './credentials.ts';
import { OpsError, paramString, requireParam, writeJson, type OpsArgs } from './protocol.ts';
import type { OpsContext } from './commands.ts';

/** 默认互认目录快照。 */
const DEFAULT_CATALOG = 'tests/samples/catalog-snapshot.json';

/** 重投的结局词表（固定，不与其它失败混在一起）。 */
export const REPLAY_OUTCOMES = [
  /** 回执已在本院：平台当时就受理了，本次一次都没多发。 */
  'already_receipted',
  /** 用同一幂等键重投，平台受理了。 */
  'resubmitted',
  /** 重投了，但平台这回没受理（拒收 / 凭据 / 端点 / 回执不合法）。 */
  'resubmit_failed',
] as const;

export type ReplayOutcome = (typeof REPLAY_OUTCOMES)[number];

/**
 * `replay`：按同一幂等键重投。
 *
 * 凭据闸门在这里是**硬闸**：重投必须真的发到区域平台，没有令牌就发不出去，
 * 这种情况下宁可拒绝执行，也不要让命令「跑成功」却什么也没发。
 */
export async function cmdReplay(ctx: OpsContext): Promise<number> {
  assertScopeCredentials(ctx.env, 'regional_platform');

  const dbPath = requireParam(ctx.args, ctx.payload, 'db');
  const batchNo = requireParam(ctx.args, ctx.payload, 'batch-no');
  const db = openStoreDatabase(resolve(ctx.root, dbPath));
  try {
    const claims = new SqliteIdempotencyClaimStore(db, { operator: ctx.operator });
    const receipts = new SqliteSettlementReceiptStore(db, { operator: ctx.operator });

    const claim = pickClaim(ctx.args, ctx.payload, await claims.list(), batchNo);
    const key = claim.idempotency_key;
    if (!idempotencyKeyMatchesBatch(key, batchNo)) {
      throw new OpsError(
        'ops_batch_not_settled',
        `幂等键「${key}」与批次号「${batchNo}」对不上：键漂移等于换了一笔结算，本次不重投`,
        { batch_no: batchNo, idempotency_key: key },
      );
    }

    // ① 先查回执：本院落库的回执是「平台当时受理了没」的权威答案。
    const existing = await receipts.findByKey(key);
    if (existing !== null) {
      writeJson({
        ok: true,
        command: 'replay',
        outcome: 'already_receipted',
        batch_no: batchNo,
        catalog_version: claim.catalog_version,
        idempotency_key: key,
        receipt_no: existing.receipt_no,
        receipt_verdict: existing.verdict,
        accepted_count: existing.accepted_count,
        rejected_count: existing.rejected_count,
        outbound_calls: 0,
        message_zh:
          `本院已落库这批的回执（回执号 ${existing.receipt_no}）：平台当时就受理了，本次一次都没多发`,
      });
      return 0;
    }

    // ② 查不到回执才重投。报文从同一份批次文件、同一份目录版本重建。
    const filePath = resolveBatchFile(ctx, db, batchNo);
    const catalogPath = ctx.args.flags.get('catalog') ?? DEFAULT_CATALOG;
    const catalog = loadCatalog(resolve(ctx.root, catalogPath));
    if (catalog === null) {
      throw new OpsError('ops_receipt_missing', `互认目录快照不可用：${catalogPath}`, {
        catalog: catalogPath,
      });
    }
    if (catalog.version !== claim.catalog_version) {
      throw new OpsError(
        'ops_receipt_missing',
        `互认目录版本对不上：要重投的是 ${claim.catalog_version}，本地快照是 ${catalog.version}（不拿别的版本代算）`,
        { expected: claim.catalog_version, actual: catalog.version },
      );
    }

    const batch = readWaiverBatch(filePath);
    if (batch.batch_held) {
      throw new OpsError('ops_receipt_missing', batch.batch_held.reason, { file_path: filePath });
    }
    const items = batch.records.map((record) => {
      const verdict = judge(record, catalog);
      return {
        case_id: record.case_id,
        institution_code: record.institution_code ?? null,
        project_code: record.project_code ?? null,
        patient_ref: record.patient_ref ?? null,
        original_amount: centsToYuan(record.original_amount ?? null),
        waiver_amount: centsToYuan(record.waiver_amount ?? null),
        payable_amount: centsToYuan(record.payable_amount ?? null),
        basis_clause: verdict.basis_clauses.join('；'),
      };
    });

    const result = await submitWaiverSettlement({
      batch_no: batchNo,
      catalog_version: claim.catalog_version,
      idempotency_key: key,
      items,
      env: ctx.env,
    });

    if (!result.ok || result.receipt === null) {
      writeJson({
        ok: false,
        command: 'replay',
        outcome: 'resubmit_failed',
        batch_no: batchNo,
        catalog_version: claim.catalog_version,
        idempotency_key: key,
        receipt_no: null,
        outbound_calls: result.attempts,
        error_code: result.error_code,
        message: result.reason_zh,
        hold_reason_zh: result.hold_reason_zh,
        trace: result.trace,
      });
      return 2;
    }

    // ③ 回执落库：重投拿到的那份回执也要按条落，账才查得回去。
    const envelope: SettlementReceiptEnvelope = result.receipt;
    const verification = verifyReceiptEnvelope(envelope, {
      batch_no: batchNo,
      catalog_version: claim.catalog_version,
      idempotency_key: key,
      submitted_case_ids: items.map((item) => item.case_id),
    });
    await receipts.recordReceipt(envelope, verification, {
      catalog_version: claim.catalog_version,
      operator: ctx.operator,
    });
    await claims.markSubmitted(
      { batch_no: batchNo, catalog_version: claim.catalog_version },
      envelope.receipt_no,
    );

    writeJson({
      ok: verification.verdict !== 'mismatched',
      command: 'replay',
      outcome: 'resubmitted',
      batch_no: batchNo,
      catalog_version: claim.catalog_version,
      idempotency_key: key,
      receipt_no: envelope.receipt_no,
      receipt_verdict: verification.verdict,
      accepted_count: verification.accepted_count,
      rejected_count: verification.rejected_count,
      outbound_calls: result.attempts,
      error_code: verification.error_code,
      message: result.reason_zh,
      note: '重投用的是同一批次号与同一幂等键，平台按幂等键去重，不会产生第二笔结算',
    });
    return verification.verdict === 'mismatched' ? 2 : 0;
  } finally {
    db.close();
  }
}

/**
 * 挑出要重投的那条 claim。
 *
 * 一个批次可能有多个 claim（互认目录升过版 → 键变了）。这时**必须**由人
 * 指名目录版本：猜错版本 = 重投了另一笔结算。
 */
function pickClaim(
  args: OpsArgs,
  payload: Record<string, unknown>,
  claims: readonly ClaimRecord[],
  batchNo: string,
): ClaimRecord {
  const scoped = claims.filter((claim) => claim.batch_no === batchNo);
  if (scoped.length === 0) {
    throw new OpsError(
      'ops_batch_not_settled',
      `批次 ${batchNo} 没有提交记录（没有幂等 claim）：这批还没提交过，没有可重投的幂等键`,
      { batch_no: batchNo },
    );
  }
  const version = paramString(args, payload, 'catalog-version');
  if (version !== undefined && version.trim() !== '') {
    const found = scoped.find((claim) => claim.catalog_version === version.trim());
    if (found === undefined) {
      throw new OpsError(
        'ops_batch_not_settled',
        `批次 ${batchNo} 没有目录版本为 ${version} 的提交记录`,
        { batch_no: batchNo, catalog_version: version },
      );
    }
    return found;
  }
  if (scoped.length > 1) {
    throw new OpsError(
      'ops_bad_request',
      `批次 ${batchNo} 有 ${scoped.length} 条提交记录，请用 --catalog-version 指名要重投哪一条（${scoped
        .map((claim) => claim.catalog_version)
        .join(' / ')}）`,
      {
        batch_no: batchNo,
        candidates: scoped.map((claim) => claim.catalog_version),
      },
    );
  }
  return scoped[0];
}

/** 从留痕库里按批次号反查批次文件路径。 */
function resolveBatchFile(ctx: OpsContext, db: ReturnType<typeof openStoreDatabase>, batchNo: string): string {
  const rows = new SqliteRunReadSource(db).listRunRows(null, 1, batchNo);
  const last = rows[0];
  if (last === undefined) {
    throw new OpsError('ops_batch_not_found', `批次不存在：${batchNo}`, { batch_no: batchNo });
  }
  if (!existsSync(last.file_path)) {
    throw new OpsError(
      'ops_batch_not_found',
      `批次 ${batchNo} 的批次文件找不到了：${last.file_path}`,
      { batch_no: batchNo, file_path: last.file_path },
    );
  }
  return last.file_path;
}

/** 读本地互认目录快照；读不到返回 null（不猜、不代算）。 */
function loadCatalog(path: string): CatalogSnapshot | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as CatalogSnapshot;
  } catch {
    return null;
  }
}
