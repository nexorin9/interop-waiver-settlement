/**
 * 流程引擎⑧：回执核对 + 部分成功按条落库。
 *
 * 一句话：**平台回了什么，就逐条记什么；对不上的整批挂起，不静默改数。**
 *
 * 为什么回执核对不能省，也不能糊弄：
 *
 * - 结算的钱是**按条**走的。平台可能受理 12 条、驳回 3 条。如果回执只给
 *   一个总数（「受理 12 条」），剩下那 3 条去了哪儿只能靠猜。猜错的后果是
 *   本院台账与平台侧**对不上账**——这种差异比单条减免差异更难查，因为它
 *   同时涉及金额与「已受理」这个状态。
 * - 回执**对不上批次**比回执缺失更危险：回执缺失是「没收到」，可以重投；
 *   回执对不上是「收到的是别人的回执」，照单全收就是把别人的结算记到本院
 *   头上。因此这一条一律**整批挂起**（固定错误码 `receipt_mismatch`），
 *   一条条目状态都不落——落了就等于承认这批的钱算清了。
 * - **超时 ≠ 失败**。客户端超时只说明「我们没等到」，不说明「平台没收到」。
 *   直接换个批次号重投 = 二次结算；正确做法是**用同一个幂等键**先查回执，
 *   查不到再重投，平台侧按键去重，最终只产生一笔结算。
 *
 * 源产品对应实现与改写（详见 `docs/reference-ground.md` 与 `spec.md` 的
 * `## 开源对照`）：
 *
 * - `github_ref/buzz/crates/buzz-workflow/src/error.rs:47/77`
 *   （`WebhookError` → 稳定码 `webhook_failed`）：外发调用失败的**固定码**
 *   形状保留，本侧的「外发超时」也走这个码（带 `details.timeout` 标记）。
 * - `github_ref/buzz/crates/buzz-workflow/src/error.rs:10-15`
 *   （`PartialProgress`，注释原文「persist whatever trace was accumulated
 *   before the error」）：**已受理的条目不回滚**这条纪律与它同源——出错时
 *   把已经拿到的结果留住，而不是把整批作废。
 * - `github_ref/buzz/crates/buzz-workflow/src/lib.rs:482-626`（持久 claim 行
 *   做的 at-most-once，注释原文「at-most-once is preserved over exactly-once
 *   on transient run-insert failures」）：**超时重投只产生一次结算**的技术
 *   保证保留——同一个幂等键重投，源侧的 claim 行让它只生效一次。
 *
 * 改写与新建：源侧没有「结算回执」这件事（没有逐条受理结果、没有回执号与
 * 批次的归属核对），因此本文件的**回执信封模型、逐条受理状态、归属核对
 * 规则**是本产品新建的业务口径；保留的是源侧的「固定码 + 显式失败 +
 * at-most-once + 不丢已得结果」四条范式。
 */
import { WorkflowError, type ErrorCode } from './errors.ts';

/* ------------------------------------------------------------------ *
 * 固定词表
 * ------------------------------------------------------------------ */

/**
 * 条目级受理状态词表（固定，不允许自由文本）。
 *
 * 只有两个取值，因为回执要回答的问题只有一个：**这条被平台受理了没有**。
 * 「待确认」不是受理状态——那属于批次级状态（`held`），由流程引擎⑨管。
 */
export const ITEM_RECEIPT_STATUSES = ['accepted', 'rejected'] as const;
export type ItemReceiptStatus = (typeof ITEM_RECEIPT_STATUSES)[number];

/**
 * 平台逐条驳回的原因码词表（固定，不允许自由文本）。
 *
 * 平台的驳回原因码由**平台侧**产生，本院不能替它造词，但可以把它收敛到
 * 一个固定词表里：词表内的原样记，词表外的归到 `platform_rejected` 并把
 * 原始码留在 `reason_code_raw` 里（不丢信息，也不让自由文本混进状态列）。
 *
 * - `not_in_catalog`：项目不在本批引用的互认目录版本内；
 * - `entity_unbound`：机构 × 项目 × 目录版本绑不上（平台侧也绑不上）；
 * - `amount_mismatch`：金额不平（勾稽或 14 类合计口径）；
 * - `duplicate`：平台侧判为重复提交；
 * - `policy_not_accepted`：政策原因未受理（目录有效但政策不适用）；
 * - `platform_rejected`：其它原因，或原因码不在本词表内。
 */
export const REJECT_REASON_CODES = [
  'not_in_catalog',
  'entity_unbound',
  'amount_mismatch',
  'duplicate',
  'policy_not_accepted',
  'platform_rejected',
] as const;
export type RejectReasonCode = (typeof REJECT_REASON_CODES)[number];

/**
 * 回执核对结论词表（固定）。
 *
 * - `matched`：回执与本批完全对得上，全部受理；
 * - `partial`：回执对得上，但平台只受理了一部分（逐条落库，不整批回滚）；
 * - `mismatched`：回执与本批**对不上**（归属不符 / 计数不自洽）→ 整批挂起；
 * - `missing`：平台没给出可核对的回执（缺回执号）→ 整批挂起。
 */
export const RECEIPT_VERDICTS = ['matched', 'partial', 'mismatched', 'missing'] as const;
export type ReceiptVerdict = (typeof RECEIPT_VERDICTS)[number];

/* ------------------------------------------------------------------ *
 * 回执信封与逐条状态
 * ------------------------------------------------------------------ */

/** 平台逐条驳回项。 */
export interface PlatformRejectedItem {
  case_id: string;
  /** 平台给的原因码（可能不在本产品的词表内）。 */
  reason_code: string;
  /** 平台给的中文说明（自由文本，只作展示，不进状态列）。 */
  reason_zh?: string | null;
}

/**
 * 区域平台回执信封。
 *
 * 对接规范（本产品要求平台回带，见 `docs/interop-spec.md`）：
 *
 * - `receipt_no`：回执号，格式 `<批次号>-<流水号>`，必须回指本批次；
 * - `batch_no`：平台回带的批次号（可选但强烈建议；回带时与本批不一致即对不上）；
 * - `idempotency_key`：平台回带的幂等键（可选；回带时与本批不一致即对不上）；
 * - `accepted_count`：受理条数；
 * - `rejected[]`：逐条驳回明细（`case_id` + 原因码）。
 */
export interface SettlementReceiptEnvelope {
  receipt_no: string;
  batch_no: string | null;
  idempotency_key: string | null;
  accepted_count: number;
  rejected: PlatformRejectedItem[];
}

/** 一条明细的受理状态（落库的粒度）。 */
export interface ReceiptItemStatus {
  case_id: string;
  status: ItemReceiptStatus;
  /**
   * 归一后的驳回原因码（固定词表）。
   *
   * **受理的条目为 null**——受理没有原因，硬塞一个原因码只会让「已受理」
   * 与「因某原因被驳回」在导出表里长得一样。
   */
  reason_code: RejectReasonCode | null;
  /** 平台给的中文说明（自由文本，仅展示）。 */
  reason_zh: string | null;
  /** 平台给的原始原因码（归一前的原样保留，词表外时有用）。 */
  reason_code_raw: string | null;
  /** 该条在来源文件里的行号（能对上就带上，对账时能直接点回原文）。 */
  source_line_no: number | null;
}

/** 本批提交时的期望（核对回执的对照物）。 */
export interface ReceiptExpectation {
  batch_no: string;
  catalog_version: string;
  idempotency_key: string;
  /** 本次提交的明细条目的 case_id（顺序即提交顺序）。 */
  submitted_case_ids: readonly string[];
}

/** 一次回执核对的结论。 */
export interface ReceiptVerification {
  verdict: ReceiptVerdict;
  /** 固定错误码：`receipt_mismatch` / `receipt_missing` / `partial_accepted`。 */
  error_code: ErrorCode | null;
  receipt_no: string | null;
  batch_no: string;
  idempotency_key: string;
  submitted_count: number;
  accepted_count: number;
  rejected_count: number;
  /** 逐条受理状态（长度等于提交条数；对不上时为空数组）。 */
  items: ReceiptItemStatus[];
  /** 一句话结论（给经办人看的）。 */
  message_zh: string;
  /** 需要整批挂起时写明原因；不需要时为 null。 */
  hold_reason_zh: string | null;
}

/** 落库的回执记录（信封 + 核对结论 + 逐条状态）。 */
export interface ReceiptRecord {
  batch_no: string;
  catalog_version: string;
  idempotency_key: string;
  receipt_no: string;
  verdict: ReceiptVerdict;
  error_code: ErrorCode | null;
  submitted_count: number;
  accepted_count: number;
  rejected_count: number;
  items: ReceiptItemStatus[];
  operator: string | null;
  recorded_at: string;
}

/* ------------------------------------------------------------------ *
 * 归属核对
 * ------------------------------------------------------------------ */

/**
 * 回执号是否回指本批次号。
 *
 * 回执号按对接规范写成 `<批次号>-<流水号>`。判定用「独立段」而不是简单
 * 的 `includes`：批次号本身可能带 `-`（如 `JS-20260301`），而别的批次号
 * 也可能把它当子串（`JS-202603010` ≠ `JS-20260301`）。因此要求批次号在
 * 回执号里是**独立的一段**：左边是串首或分隔符，右边是串尾或分隔符。
 *
 * 回执号不带批次段时返回 false —— 对不上就是��不上，不猜。
 */
export function receiptReferencesBatch(receipt_no: string, batch_no: string): boolean {
  const receipt = receipt_no.trim();
  const batch = batch_no.trim();
  if (receipt === '' || batch === '') return false;

  let from = 0;
  for (;;) {
    const index = receipt.indexOf(batch, from);
    if (index < 0) return false;
    const before = index === 0 ? '' : receipt[index - 1];
    const afterIndex = index + batch.length;
    const after = afterIndex >= receipt.length ? '' : receipt[afterIndex];
    const beforeOk = before === '' || before === '-' || before === '_';
    const afterOk = after === '' || after === '-' || after === '_';
    if (beforeOk && afterOk) return true;
    from = index + 1;
  }
}

/**
 * 把平台给的原因码归一到本产品的固定词表。
 *
 * 词表内的原样返回；词表外的归到 `platform_rejected`，原始码由调用方留在
 * `reason_code_raw` 里——信息不丢，但状态列里没有自由文本。
 */
export function normalizeRejectReason(code: string): RejectReasonCode {
  const trimmed = code.trim();
  return (REJECT_REASON_CODES as readonly string[]).includes(trimmed)
    ? (trimmed as RejectReasonCode)
    : 'platform_rejected';
}

/* ------------------------------------------------------------------ *
 * 核对：纯函数
 * ------------------------------------------------------------------ */

/**
 * 回执核对（纯函数，不做 IO）。
 *
 * 核对顺序是有讲究的——**先确认这份回执是不是本批的，再谈受理了几条**：
 *
 * 1. 没有回执 / 回执号为空 → `missing`（`receipt_missing`），整批挂起；
 * 2. 回执回带的批次号或幂等键与本批不符 → `mismatched`（`receipt_mismatch`），
 *    整批挂起，**一条都不落**；
 * 3. 回执既没回带批次号/幂等键、回执号也没回指本批次 → 归属无法核对，
 *    同样 `mismatched`（fail-closed：不确认就不落状态）；
 * 4. 受理数 + 驳回数 ≠ 提交条数 → 回执自身不自洽 → `mismatched`；
 * 5. 驳回明细里有本批没提交的 case_id → 回执与提交对不上 → `mismatched`；
 * 6. 全部受理 → `matched`；
 * 7. 部分受理 → `partial`（`partial_accepted`）：逐条落库，**已受理条不回滚**。
 */
export function verifyReceiptEnvelope(
  envelope: SettlementReceiptEnvelope | null,
  expectation: ReceiptExpectation,
): ReceiptVerification {
  const submitted = expectation.submitted_case_ids;
  const submittedCount = submitted.length;
  const base = {
    batch_no: expectation.batch_no,
    idempotency_key: expectation.idempotency_key,
    submitted_count: submittedCount,
  };

  if (envelope === null) {
    return {
      ...base,
      verdict: 'missing',
      error_code: 'receipt_missing',
      receipt_no: null,
      accepted_count: 0,
      rejected_count: 0,
      items: [],
      message_zh: '平台没有返回可核对的回执，本批整批挂起，等人工确认后再决定是否重投',
      hold_reason_zh:
        '平台未返回回执（receipt_missing）：无法确认本批是否已被平台受理，' +
        '本批整批挂起，不落任何条目状态',
    };
  }

  const receiptNo = envelope.receipt_no.trim();
  if (receiptNo === '') {
    return {
      ...base,
      verdict: 'missing',
      error_code: 'receipt_missing',
      receipt_no: null,
      accepted_count: 0,
      rejected_count: 0,
      items: [],
      message_zh: '平台回了回执但回执号为空，本批整批挂起，等人工确认',
      hold_reason_zh:
        '平台回执的 receipt_no 为空（receipt_missing）：无法确认回执归属，' +
        '本批整批挂起，不落任何条目状态',
    };
  }

  // ① 回带字段核对：平台明说了是哪一批，就以它为准。
  if (envelope.batch_no !== null && envelope.batch_no.trim() !== expectation.batch_no) {
    return {
      ...base,
      verdict: 'mismatched',
      error_code: 'receipt_mismatch',
      receipt_no: receiptNo,
      accepted_count: 0,
      rejected_count: 0,
      items: [],
      message_zh:
        `回执 ${receiptNo} 回带的批次号是 ${envelope.batch_no}，本批是 ${expectation.batch_no}，` +
        '不是本批的回执，整批挂起',
      hold_reason_zh:
        `回执号与批次号不匹配（receipt_mismatch）：回执 ${receiptNo} 属于批次 ` +
        `${envelope.batch_no}，本批是 ${expectation.batch_no}；本批整批挂起，不落任何条目状态`,
    };
  }
  if (
    envelope.idempotency_key !== null &&
    envelope.idempotency_key.trim() !== expectation.idempotency_key
  ) {
    return {
      ...base,
      verdict: 'mismatched',
      error_code: 'receipt_mismatch',
      receipt_no: receiptNo,
      accepted_count: 0,
      rejected_count: 0,
      items: [],
      message_zh:
        `回执 ${receiptNo} 回带的幂等键是 ${envelope.idempotency_key}，` +
        `本批是 ${expectation.idempotency_key}，不是本批的回执，整批挂起`,
      hold_reason_zh:
        `回执号与批次号不匹配（receipt_mismatch）：回执 ${receiptNo} 回带的幂等键 ` +
        `${envelope.idempotency_key} 与本批 ${expectation.idempotency_key} 不符；` +
        '本批整批挂起，不落任何条目状态',
    };
  }

  // ② 归属核对：没有回带字段时，回执号必须按对接规范回指本批次。
  const attributed = envelope.batch_no !== null || envelope.idempotency_key !== null;
  if (!attributed && !receiptReferencesBatch(receiptNo, expectation.batch_no)) {
    return {
      ...base,
      verdict: 'mismatched',
      error_code: 'receipt_mismatch',
      receipt_no: receiptNo,
      accepted_count: 0,
      rejected_count: 0,
      items: [],
      message_zh:
        `回执 ${receiptNo} 既未回带批次号与幂等键，回执号也没有回指本批次 ${expectation.batch_no}，` +
        '无法核对回执归属，整批挂起',
      hold_reason_zh:
        `回执号与批次号不匹配（receipt_mismatch）：回执 ${receiptNo} 未回带批次号与幂等键，` +
        `且回执号未按对接规范回指本批次 ${expectation.batch_no}；本批整批挂起，不落任何条目状态`,
    };
  }

  // ③ 计数自洽：受理 + 驳回 必须等于提交条数。
  const rejected = Array.isArray(envelope.rejected) ? envelope.rejected : [];
  const acceptedCount = Number.isFinite(envelope.accepted_count) ? envelope.accepted_count : -1;
  if (acceptedCount < 0 || acceptedCount + rejected.length !== submittedCount) {
    return {
      ...base,
      verdict: 'mismatched',
      error_code: 'receipt_mismatch',
      receipt_no: receiptNo,
      accepted_count: Math.max(acceptedCount, 0),
      rejected_count: rejected.length,
      items: [],
      message_zh:
        `回执 ${receiptNo} 的受理数 ${acceptedCount} + 驳回数 ${rejected.length} ` +
        `与本批提交条数 ${submittedCount} 对不上，回执不自洽，整批挂起`,
      hold_reason_zh:
        `回执号与批次号不匹配（receipt_mismatch）：回执 ${receiptNo} 计数不自洽` +
        `（受理 ${acceptedCount} + 驳回 ${rejected.length} ≠ 提交 ${submittedCount}）；` +
        '本批整批挂起，不落任何条目状态',
    };
  }

  // ④ 驳回明细必须落在本批提交的条目里，且不重复。
  const submittedSet = new Set(submitted);
  const seenRejected = new Set<string>();
  for (const item of rejected) {
    const caseId = (item?.case_id ?? '').trim();
    if (!submittedSet.has(caseId)) {
      return {
        ...base,
        verdict: 'mismatched',
        error_code: 'receipt_mismatch',
        receipt_no: receiptNo,
        accepted_count: acceptedCount,
        rejected_count: rejected.length,
        items: [],
        message_zh:
          `回执 ${receiptNo} 驳回了本批没提交的条目 ${caseId || '(空 case_id)'}，` +
          '回执与提交对不上，整批挂起',
        hold_reason_zh:
          `回执号与批次号不匹配（receipt_mismatch）：回执 ${receiptNo} 的驳回明细含本批未提交的条目 ` +
          `${caseId || '(空 case_id)'}；本批整批挂起，不落任何条目状态`,
      };
    }
    if (seenRejected.has(caseId)) {
      return {
        ...base,
        verdict: 'mismatched',
        error_code: 'receipt_mismatch',
        receipt_no: receiptNo,
        accepted_count: acceptedCount,
        rejected_count: rejected.length,
        items: [],
        message_zh: `回执 ${receiptNo} 的驳回明细里条目 ${caseId} 出现两次，回执不自洽，整批挂起`,
        hold_reason_zh:
          `回执号与批次号不匹配（receipt_mismatch）：回执 ${receiptNo} 的驳回明细含重复条目 ${caseId}；` +
          '本批整批挂起，不落任何条目状态',
      };
    }
    seenRejected.add(caseId);
  }

  // ⑤ 逐条状态：被驳回的按驳回落，其余按受理落。条数恒等于提交条数。
  const items: ReceiptItemStatus[] = submitted.map((caseId) => {
    const rejectedItem = rejected.find((item) => (item?.case_id ?? '').trim() === caseId);
    if (rejectedItem) {
      const raw = (rejectedItem.reason_code ?? '').trim();
      return {
        case_id: caseId,
        status: 'rejected',
        reason_code: normalizeRejectReason(raw),
        reason_zh: rejectedItem.reason_zh ?? null,
        reason_code_raw: raw === '' ? null : raw,
        source_line_no: null,
      };
    }
    return {
      case_id: caseId,
      status: 'accepted',
      reason_code: null,
      reason_zh: null,
      reason_code_raw: null,
      source_line_no: null,
    };
  });

  if (acceptedCount === submittedCount) {
    return {
      ...base,
      verdict: 'matched',
      error_code: null,
      receipt_no: receiptNo,
      accepted_count: acceptedCount,
      rejected_count: rejected.length,
      items,
      message_zh: `回执 ${receiptNo} 与本批对得上：${submittedCount} 条全部受理`,
      hold_reason_zh: null,
    };
  }

  return {
    ...base,
    verdict: 'partial',
    error_code: 'partial_accepted',
    receipt_no: receiptNo,
    accepted_count: acceptedCount,
    rejected_count: rejected.length,
    items,
    message_zh:
      `回执 ${receiptNo} 与本批对得上，但平台只受理了 ${acceptedCount} 条、` +
      `驳回 ${rejected.length} 条；已受理的 ${acceptedCount} 条按条落库不回滚，` +
      `驳回的 ${rejected.length} 条带原因留给人工处理`,
    hold_reason_zh: null,
  };
}

/* ------------------------------------------------------------------ *
 * 超时重投
 * ------------------------------------------------------------------ */

/**
 * 外发超时的**规范构造器**。
 *
 * 出站写实现（真实 HTTP 客户端）遇到超时时用这个构造器抛错：固定错误码
 * `webhook_failed` + `details.timeout = true`。这样「超时」在引擎侧是可判定的
 * 固定信号，而不是靠错误消息里的文字去猜。
 */
export function outboundTimeout(detail_zh: string, extra: Record<string, unknown> = {}): WorkflowError {
  return new WorkflowError('webhook_failed', `外发调用超时：${detail_zh}`, {
    timeout: true,
    ...extra,
  });
}

/**
 * 这个异常是不是「外发超时」。
 *
 * 只认两种：出站端口用 {@link outboundTimeout} 构造的（`webhook_failed` +
 * `details.timeout`），以及引擎级超时（`step_timeout`）。其它错误一律
 * **不是**超时——把连接失败当超时去重投，会把「平台明确拒收」变成重投风暴。
 */
export function isOutboundTimeout(err: unknown): boolean {
  if (!(err instanceof WorkflowError)) return false;
  if (err.code === 'step_timeout') return true;
  return err.code === 'webhook_failed' && err.details['timeout'] === true;
}

/** 超时后的处置方式（纯判定，可穷举测试）。 */
export type TimeoutRecovery = 'use_existing_receipt' | 'resubmit_same_key' | 'failed';

/** 查回执这一步的结果（四种，穷举）。 */
export type ReceiptLookupOutcome = 'found' | 'not_found' | 'unavailable' | 'error';

/**
 * 超时后的处置判定（纯函数）。
 *
 * - `found` → `use_existing_receipt`：平台其实已经收了，用那份回执，
 *   **不再发第二次**；
 * - `not_found` → `resubmit_same_key`：**用同一个幂等键**重投（绝不换批次号）。
 *   平台侧按键去重，因此最终只产生一笔结算；
 * - `unavailable` → `resubmit_same_key`：平台没提供查回执通道，只能靠幂等键
 *   去重。重投仍用**同一个**键，因此不产生第二笔结算；风险由对接规范兜住
 *   （平台必须按 `Idempotency-Key` 去重）；
 * - `error` → `failed`：查回执这一步本身报错，查不到权威状态就当「可能已收」，
 *   宁可不发（少发要人工补，发重了是二次结算）。
 */
export function decideTimeoutRecovery(
  outcome: ReceiptLookupOutcome,
): { recovery: TimeoutRecovery; message_zh: string } {
  if (outcome === 'error') {
    return {
      recovery: 'failed',
      message_zh:
        '提交超时后查询回执也失败：无法确认平台是否已受理，本批不重投、不落条目状态，' +
        '整批挂起等人工核对（宁可漏发，不可二次结算）',
    };
  }
  if (outcome === 'found') {
    return {
      recovery: 'use_existing_receipt',
      message_zh: '提交超时，但按同一幂等键查到了平台回执：平台已受理，直接用该回执，不重投',
    };
  }
  if (outcome === 'unavailable') {
    return {
      recovery: 'resubmit_same_key',
      message_zh:
        '提交超时，平台未提供查回执通道：按同一幂等键重投（不新开批次号），' +
        '由平台侧按 Idempotency-Key 去重，最终只产生一笔结算',
    };
  }
  return {
    recovery: 'resubmit_same_key',
    message_zh:
      '提交超时且按同一幂等键查不到回执：平台多半未受理，用同一幂等键重投，' +
      '不新开批次号（平台侧按键去重，最终只产生一笔结算）',
  };
}

/* ------------------------------------------------------------------ *
 * 存储端口
 * ------------------------------------------------------------------ */

/** 回执落库的上下文（留痕用）。 */
export interface ReceiptContext {
  /** 经办人。 */
  operator?: string | null;
  /** 目录版本。 */
  catalog_version?: string;
}

/**
 * 回执与逐条受理状态的存储端口。
 *
 * 端口只有「记」「查」，**没有删除**——已受理的条目不能因为后续某条被驳回
 * 而消失（「已受理条不回滚」这条纪律落到存储层就是没有 delete 口子）。
 */
export interface SettlementReceiptStore {
  /** 记一份回执（同一 (幂等键, 回执号) 重放时覆盖，不新增行）。 */
  recordReceipt(
    envelope: SettlementReceiptEnvelope,
    verification: ReceiptVerification,
    context?: ReceiptContext,
  ): Promise<ReceiptRecord>;
  /** 按幂等键取最近一份回执（复用既有提交时用来核对）。 */
  findByKey(idempotency_key: string): Promise<ReceiptRecord | null>;
  /** 某批次的全部回执（按记录时间排序）。 */
  listByBatch(batch_no: string): Promise<ReceiptRecord[]>;
  /** 某批次的逐条受理状态。 */
  listItems(batch_no: string): Promise<ReceiptItemStatus[]>;
}

/* ------------------------------------------------------------------ *
 * 内存实现（单进程内的替身）
 * ------------------------------------------------------------------ */

/** 内存实现：判定口径与 SQLite 实现完全一致。 */
export class InMemorySettlementReceiptStore implements SettlementReceiptStore {
  private readonly records = new Map<string, ReceiptRecord>();
  private readonly now: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }

  private static slot(idempotency_key: string, receipt_no: string): string {
    return `${idempotency_key} ${receipt_no}`;
  }

  async recordReceipt(
    envelope: SettlementReceiptEnvelope,
    verification: ReceiptVerification,
    context: ReceiptContext = {},
  ): Promise<ReceiptRecord> {
    const record: ReceiptRecord = {
      batch_no: verification.batch_no,
      catalog_version: context.catalog_version ?? '',
      idempotency_key: verification.idempotency_key,
      receipt_no: envelope.receipt_no.trim(),
      verdict: verification.verdict,
      error_code: verification.error_code,
      submitted_count: verification.submitted_count,
      accepted_count: verification.accepted_count,
      rejected_count: verification.rejected_count,
      items: verification.items.map((item) => ({ ...item })),
      operator: context.operator ?? null,
      recorded_at: this.now().toISOString(),
    };
    this.records.set(InMemorySettlementReceiptStore.slot(record.idempotency_key, record.receipt_no), record);
    return record;
  }

  async findByKey(idempotency_key: string): Promise<ReceiptRecord | null> {
    const matches = [...this.records.values()].filter(
      (record) => record.idempotency_key === idempotency_key,
    );
    if (matches.length === 0) return null;
    return matches.sort((a, b) => a.recorded_at.localeCompare(b.recorded_at)).at(-1) ?? null;
  }

  async listByBatch(batch_no: string): Promise<ReceiptRecord[]> {
    return [...this.records.values()]
      .filter((record) => record.batch_no === batch_no)
      .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
  }

  async listItems(batch_no: string): Promise<ReceiptItemStatus[]> {
    const items: ReceiptItemStatus[] = [];
    for (const record of await this.listByBatch(batch_no)) {
      items.push(...record.items.map((item) => ({ ...item })));
    }
    return items;
  }
}
