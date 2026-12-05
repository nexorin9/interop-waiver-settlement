/**
 * 步骤动作处理器：把《互认减免核对流程》八步的「业务动作」接到引擎上。
 *
 * 引擎（`engine.ts`）只管**顺序**与**轨迹**，不懂业务；本文件管业务。
 * 两者的分工线就是源产品那条线：源侧 `executor` 负责推进步骤，
 * `ActionSink` 负责把动作执行出去；本侧对应「引擎负责顺序」与
 * 「处理器负责业务」。
 *
 * 处理器可以返回两种结论：
 * - `done` —— 这一步做完了；
 * - `skipped` —— 这一步**按流程定义不适用**（跳过 ≠ 失败）。
 *
 * 处理器抛 `WorkflowError` 时，该步判 `failed` 并带上固定错误码；
 * 抛其它异常时归到 `step_failed`（固定词表内新增的一个码，用来兜住
 * 「没归类」的失败，不让自由文本混进状态里）。
 *
 * 源产品对应实现：`<工作流 crate>/src/schema.rs:95` 的 `ActionDef`
 * （动作是声明式的，引擎不认识具体动作，只认识「动作 → 执行器」的映射）。
 */
import type { WaiverRecord } from '../adapters/waiver-record.ts';
import { centsToYuan } from '../adapters/waiver-record.ts';
import {
  groupDegradedReason,
  selectChargesForRecord,
  type HisChargeGroup,
} from '../adapters/his-db.ts';
import type { ActionKind, StepDefinition } from './definition.ts';
import { WorkflowError, isKnownErrorCode, type ErrorCode } from './errors.ts';
import {
  claimTargetFor,
  idempotencyKeyFor,
  type IdempotencyClaimStore,
} from './idempotency.ts';
import {
  decideTimeoutRecovery,
  isOutboundTimeout,
  verifyReceiptEnvelope,
  type PlatformRejectedItem,
  type ReceiptVerification,
  type SettlementReceiptEnvelope,
  type SettlementReceiptStore,
} from './receipt.ts';
import {
  CONFIRMATION_ROLES,
  decideBatchConfirmation,
  normalizeConfirmationRecords,
} from './state.ts';
import { assessEntity, markDuplicateEntities, type EntityAssessment } from '../rules/entity.ts';
import type { CatalogSnapshot } from '../rules/catalog.ts';
import { assessPayable, type PayableAssessment } from '../rules/payable.ts';
import { judgeRecord, VERDICT_LABELS, type Verdict } from '../rules/verdict.ts';
import { formatYuan, parseYuanToCents, sumCentsStrict } from '../rules/money.ts';
import {
  decideWritebackDisposition,
  type HisWritebackPort,
  type HisWritebackRecord,
  type HisWritebackResult,
  type HisWritebackStatus,
  type HisWritebackStore,
  type HisWritebackSummary,
} from '../outbound/his-writeback.ts';
import type { AuditSink } from '../store/audit-store.ts';

/** 一次运行的上下文：引擎交给处理器的全部输入与累积状态。 */
export interface StepContext {
  run_id: string;
  /** 批次号（投递目录名）。 */
  batch_no: string;
  /** 批次文件路径。 */
  file_path: string;
  /** 文件内自带的批次号（与投递目录名不一致时要留痕）。 */
  batch_no_in_file: string | null;
  /** 实际读取编码（ooxml / utf-8 / gb18030）。 */
  encoding: string;
  /** 取数归一后的条目。 */
  records: WaiverRecord[];
  /** 前序步骤累积下来的产出。 */
  state: Record<string, unknown>;
}

/** 处理器结论。 */
export interface StepOutcome {
  status: 'done' | 'skipped';
  /** 产出（进步骤轨迹，可被后续步骤与界面读取）。 */
  output?: unknown;
  /** 跳过原因（`skipped` 时必填，写清楚为什么跳过而不是失败）。 */
  reason?: string;
}

export type StepHandler = (
  ctx: StepContext,
  step: StepDefinition,
) => StepOutcome | Promise<StepOutcome>;

/** 动作 → 处理器 的映射。 */
export type StepHandlerRegistry = ReadonlyMap<ActionKind, StepHandler>;

/**
 * 互认目录解析器：按版本号取目录快照。
 *
 * **取不到就是取不到**——解析器不得返回「当前最新版本」那份。
 * 目录版本被清理时整批不可判定（国卫医发〔2022〕6号 第十三条），
 * 拿别的版本代算等于用错的依据判减免。
 */
export interface CatalogResolver {
  resolve(version: string): CatalogSnapshot | null;
  /**
   * 远端目录要先取回来（区域平台 HTTP GET，见取数适配层③）。
   *
   * 给了这一步就在第一步「目录版本核对」之前先把本批引用的版本取回来：
   * HTTP 是异步的，而本地快照是同步可读的，两条路走同一个解析器口子，
   * 区别只在这里多一次预取。
   *
   * 预取失败（401 / 404 / 5xx 退避耗尽）→ 第一步直接失败并带**固定错误码**，
   * 批次挂起等来源恢复后重取，**不**换版本继续算。
   */
  prefetch?(versions: readonly string[]): Promise<CatalogPrefetchOutcome>;
}

/** 目录预取失败的一条（逐个版本指名）。 */
export interface CatalogPrefetchFailure {
  /** 取不到的版本。 */
  version: string;
  /** 流程引擎错误码（批次按这个挂起）。 */
  error_code: string;
  /** 中文原因。 */
  reason_zh: string;
}

/** 目录预取结果。 */
export interface CatalogPrefetchOutcome {
  /** 全部取到才为 true。 */
  ok: boolean;
  /** 失败明细。 */
  failures: readonly CatalogPrefetchFailure[];
}

/** 业务处理器的依赖。 */
export interface BusinessHandlerDeps {
  catalog: CatalogResolver;
  /**
   * 结算外发端口（真实 HTTP 协议随出站写任务落地）。
   *
   * 没给 = 本轮没接外发通道：提交步会**跳过**并写明原因，绝不假装提交过。
   */
  outbound?: SettlementOutbound | null;
  /**
   * 持久幂等 claim 存储（流程引擎⑦）。
   *
   * 给了 = 提交步在**外发之前**先落一条 `(批次号, 互认目录版本)` claim，
   * 命中既有 claim 就不外发（已提交过就复用既有回执号，正在提交就等）。
   * 这条是「同一批次不产生第二次外发」的技术保证。
   *
   * 没给 = 退回到外发端口自带的 claim（本轮未接持久库时的兼容路径，
   * 进程一重启就失忆）。**主路径必须给。**
   */
  claims?: IdempotencyClaimStore | null;
  /**
   * 回执与逐条受理状态存储（流程引擎⑧）。
   *
   * 给了 = 回执核对步把回执信封与**逐条**受理状态落库（部分成功时已受理
   * 的条目按条落、不整批回滚），复用既有提交时也能把上一轮的回执找回来核对。
   *
   * 没给 = 回执核对只在内存里做，落库能力缺失（本轮尚未接库时的兼容路径）。
   * **主路径必须给。**
   */
  receipts?: SettlementReceiptStore | null;
  /**
   * 院内医保结算台账回写通道（出站写②）。
   *
   * 给了 = 回执核对通过后，把本批结论与回执号回写院内台账，供财务科入账。
   * **回写失败不阻断主提交**：区域平台那边已经受理的结算不回滚，批次状态
   * 留在 `submitted`，只是回写状态置 `pending_writeback` 等重投。
   *
   * 没给 = 本轮没接回写通道：回写步**跳过**并写明原因，绝不假装回写过。
   */
  writeback?: HisWritebackPort | null;
  /**
   * 回写状态存储（出站写②）。
   *
   * 给了 = 待回写的批次落库（`pending_writeback` 的那些），院内恢复后按
   * 同一幂等键重投、不新开批次。
   */
  writebacks?: HisWritebackStore | null;
  /**
   * 审计写入口（存储②）。
   *
   * 给了 = 这两个步骤留下**操作事实**的审计行：
   *
   * - 「提交」步外发成功 → 一行，带回执号、幂等键、受理条数；
   * - 「回写」步每次尝试（含重投）→ 一行，带第几次尝试、结局、错误码。
   *
   * 步骤轨迹记的是「这一步跑完没有」，审计行记的是「这一笔钱发出去了没、
   * 用的哪把令牌」——两回事。没给（默认）= 不写，既有行为不变。
   */
  audit?: AuditSink | null;
}

/* ------------------------------------------------------------------ *
 * 外发端口（提交类步骤）
 * ------------------------------------------------------------------ */

/** 幂等 claim 的结果。 */
export interface IdempotencyClaim {
  /** 幂等键（`<批次号>-<互认目录版本>`）。 */
  key: string;
  /** true = 本次取得；false = 已存在（命中既有 claim，不得重复外发）。 */
  claimed: boolean;
}

/** 外发提交请求里的一条结算明细。 */
export interface OutboundSettlementItem {
  case_id: string;
  institution_code: string | null;
  project_code: string | null;
  patient_ref: string | null;
  /** 金额单位为元（两位小数字符串），与《互认减免核对表》导出口径一致。 */
  original_amount: string;
  waiver_amount: string;
  payable_amount: string;
  /** 依据条款号（逐条写出，逗号分隔）。 */
  basis_clause: string;
}

/** 外发提交请求。 */
export interface OutboundSettlementRequest {
  batch_no: string;
  catalog_version: string;
  idempotency_key: string;
  items: OutboundSettlementItem[];
}

/** 平台回执。 */
export interface OutboundSettlementReceipt {
  receipt_no: string;
  accepted_count: number;
  rejected: unknown[];
  /**
   * 平台回带的批次号（对接规范建议回带）。
   *
   * 回带时以它为准核对回执归属；不回带时用回执号按规范回指本批次。
   */
  batch_no?: string | null;
  /** 平台回带的幂等键（对接规范建议回带）。 */
  idempotency_key?: string | null;
}

/**
 * 结算外发端口。
 *
 * 端口里把**幂等 claim 的取得**和**外发提交**放在一起，因为它们是一件事的
 * 两面：「同一个幂等键只允许产生一次外发调用」这个保证，是在 claim 这一步
 * 落地的，不是在外发那一步。授权闸门拒绝时这一段整体不执行——因此既没有
 * claim 行，也没有外发调用。
 */
export interface SettlementOutbound {
  /** 取得幂等 claim：同一幂等键只允许取得一次；已存在则复用既有 claim。 */
  claim(key: string): Promise<IdempotencyClaim>;
  /** 外发提交（向区域平台 POST 结算批次）。 */
  submit(request: OutboundSettlementRequest): Promise<OutboundSettlementReceipt>;
  /**
   * 按幂等键查既有回执（流程引擎⑧ 的超时重投用）。
   *
   * 提交超时时**先查回执再决定重不重投**：查到了说明平台其实已经受理，
   * 直接用那份回执，一次结算都不多；查不到才用**同一个幂等键**重投。
   *
   * 没实现这个方法 = 超时后只能重投（仍用同一幂等键），平台侧按键去重，
   * 但本院拿不到「平台到底收没收」的权威答案。
   */
  lookupReceipt?(idempotency_key: string): Promise<OutboundSettlementReceipt | null>;
}

/**
 * 批次的幂等键：`<批次号>-<互认目录版本>`。
 *
 * 多目录版本的批次用版本号排序拼接，保证同一批次每次算出来的键一样
 * （键变了就等于换了一笔提交，幂等就失效了）。
 *
 * 口径的唯一真源在 `idempotency.ts`（流程引擎⑦）——键与 claim 目标必须
 * 永远一致，否则会出现「键一样但目标不一样」的幽灵重复。
 */
export function batchIdempotencyKey(batchNo: string, catalogVersions: readonly string[]): string {
  return idempotencyKeyFor(batchNo, catalogVersions);
}

/* ------------------------------------------------------------------ *
 * 上下文里的共享产出
 * ------------------------------------------------------------------ */

interface CatalogSnapshots {
  [version: string]: CatalogSnapshot;
}

interface ClassificationEntry {
  case_id: string;
  source_line_no: number;
  verdict: Verdict;
  basis_clauses: string[];
  /** 院内侧降级说明（该条依赖院内侧的口径算不出来时给出原因）。 */
  his_side_note: string | null;
}

interface Classification {
  tally: Record<Verdict, number>;
  entries: ClassificationEntry[];
  pending: ClassificationEntry[];
}

function getCatalogSnapshots(ctx: StepContext): CatalogSnapshots {
  return (ctx.state['catalog_snapshots'] ?? {}) as CatalogSnapshots;
}

function getClassification(ctx: StepContext): Classification | null {
  return (ctx.state['classification'] ?? null) as Classification | null;
}

/* ------------------------------------------------------------------ *
 * 八步处理器
 * ------------------------------------------------------------------ */

/**
 * 第一步 · 目录版本核对。
 *
 * 本批引用的互认目录版本必须逐个取到快照。取不到 → 抛
 * `catalog_not_found`，该步判失败并指名缺哪个版本。
 *
 * 远端目录（区域平台 HTTP GET）时先**预取**：预取失败按固定错误码挂起，
 * 批次停在这一步等平台恢复后重取，**不**换版本继续算——拿今天的目录算
 * 上个月的减免，依据是错的。
 */
function checkCatalog(deps: BusinessHandlerDeps): StepHandler {
  return async (ctx) => {
    const versions = [
      ...new Set(
        ctx.records
          .map((record) => (record.catalog_version ?? '').trim())
          .filter((version) => version !== ''),
      ),
    ];
    if (versions.length === 0) {
      throw new WorkflowError(
        'catalog_not_found',
        '本批没有取到互认目录版本，无法核对目录版本，整批不可判定',
        { batch_no: ctx.batch_no },
      );
    }

    if (deps.catalog.prefetch) {
      const prefetch = await deps.catalog.prefetch(versions);
      if (!prefetch.ok && prefetch.failures.length > 0) {
        const failure = prefetch.failures[0];
        const code: ErrorCode = isKnownErrorCode(failure.error_code)
          ? failure.error_code
          : 'source_unreachable';
        throw new WorkflowError(code, failure.reason_zh, {
          batch_no: ctx.batch_no,
          catalog_version: failure.version,
          failed_versions: prefetch.failures.map((item) => item.version),
        });
      }
    }

    const snapshots: CatalogSnapshots = {};
    for (const version of versions) {
      const snapshot = deps.catalog.resolve(version);
      if (!snapshot) {
        throw new WorkflowError(
          'catalog_not_found',
          `互认目录版本 ${version} 取不到快照（版本已被清理或未落到本地），整批不可判定，不拿当前版本代算`,
          { batch_no: ctx.batch_no, catalog_version: version },
        );
      }
      snapshots[version] = snapshot;
    }
    ctx.state['catalog_snapshots'] = snapshots;

    return {
      status: 'done',
      output: {
        versions,
        item_counts: versions.map((version) => ({
          version,
          items: snapshots[version].items.length,
        })),
      },
    };
  };
}

/**
 * 第二步 · 三方绑定：明细 × 院内收费行 × 互认目录。
 *
 * 实体键 = 机构 H 码 × 项目编码 × 目录版本；键缺失即孤儿记录并指名缺哪个键
 * （源产品那份 `effective_config` 的「解不开就返回孤儿记录」范式）。
 */
function bindEntities(): StepHandler {
  return (ctx) => {
    const snapshots = getCatalogSnapshots(ctx);
    const assessments: EntityAssessment[] = ctx.records.map((record) => {
      const snapshot = record.catalog_version ? (snapshots[record.catalog_version] ?? null) : null;
      return assessEntity(record, snapshot);
    });
    const duplicates = markDuplicateEntities(assessments);

    const orphans = assessments.filter((item) => item.status === 'orphan');
    const unmapped = assessments.filter((item) => item.status === 'undetermined');
    ctx.state['entity_assessments'] = assessments;

    return {
      status: 'done',
      output: {
        total: assessments.length,
        bound: assessments.length - orphans.length - unmapped.length,
        orphan: orphans.length,
        orphan_cases: orphans.map((item) => ({
          case_id: item.case_id,
          source_line_no: item.source_line_no,
          missing: item.missing,
        })),
        unmapped: unmapped.length,
        duplicate_groups: duplicates.length,
      },
    };
  };
}

/**
 * 第三步 · 减免复算（第二十八条应收口径）。
 *
 * 院内侧收费行是这一步的前提。《流程定义》里这一步带
 * `if: field_exists:his_charge_lines`——院内侧没取到时**跳过**，
 * 不是失败。医保办看到的是「这一步没核，因为院内数据没到」，
 * 而不是「这一步失败了」。
 *
 * 院内侧取到时（本步真的跑起来）：逐条按第二十八条复算应收口径，
 * 产出一份**逐条**的复算结论（相符 / 不符 / 算不出来），并把
 * 「院内侧未取到 / 口径不完整」的条目单独点名——这批条目在差异分类步
 * 会被判成「不可判定」，等院内侧修好后重取。
 */
function recomputeWaiver(): StepHandler {
  return (ctx) => {
    const hisLines = ctx.state['his_charge_lines'];
    if (!Array.isArray(hisLines)) {
      return {
        status: 'skipped',
        reason:
          '院内侧收费行未取到（field_exists:his_charge_lines 不成立），按《流程定义》本步跳过，不是失败',
        output: { his_side_available: false, assessed: 0 },
      };
    }

    const groups = hisLines as HisChargeGroup[];
    const snapshots = getCatalogSnapshots(ctx);
    const assessments: Array<{ case_id: string; assessment: PayableAssessment }> = [];
    let matched = 0;
    let mismatch = 0;
    let undetermined = 0;

    for (const record of ctx.records) {
      const snapshot = record.catalog_version ? (snapshots[record.catalog_version] ?? null) : null;
      const item = snapshot?.items.find((entry) => entry.project_code === record.project_code);
      const charges = selectChargesForRecord(groups, record);
      const degraded = groupDegradedReason(groups, record);
      const assessment = assessPayable({
        record,
        waiver_ratio: item?.waiver_ratio ?? null,
        charges,
        // 口径不完整的组按「院内侧未取到」处理：取不到 ≠ 没有。
        his_side_available: degraded ? false : true,
      });
      assessments.push({ case_id: record.case_id, assessment });
      if (assessment.status === 'matched') matched += 1;
      else if (assessment.status === 'mismatch') mismatch += 1;
      else undetermined += 1;
    }

    ctx.state['waiver_assessments'] = assessments;

    return {
      status: 'done',
      output: {
        his_side_available: true,
        assessed: ctx.records.length,
        matched,
        mismatch,
        undetermined,
        // 逐条结论（差异分类步据此判四态；归档摘要据此留痕）。
        items: assessments.map((item) => ({
          case_id: item.case_id,
          status: item.assessment.status,
          rule: item.assessment.rule,
          expected_payable_cents: item.assessment.expected_payable_cents,
          actual_payable_cents: item.assessment.actual_payable_cents,
          diff_cents: item.assessment.diff_cents,
          reasons: item.assessment.reasons,
        })),
      },
    };
  };
}

/**
 * 第四步 · 差异分类：归入四态结论。
 *
 * 判定内核（`judgeRecord`）逐条给出「一致 / 有差异 / 不可判定 / 命中第十九条」，
 * 并带依据条款号与来源行号；本步只做归拢与计数。
 *
 * **院内侧取数失败时的降级**：只有依赖院内侧的口径降级（第二十八条应收
 * 口径、第十九条实际发生费用 → 不可判定），平台侧的口径（互认目录
 * 符合性、必填非空）照判。整批**不报废**——这是「只把院内侧未取到标到
 * 受影响的子判定上」的落点。
 */
function classifyDiffs(): StepHandler {
  return (ctx) => {
    const snapshots = getCatalogSnapshots(ctx);
    const hisLines = ctx.state['his_charge_lines'];
    const groups = Array.isArray(hisLines) ? (hisLines as HisChargeGroup[]) : null;
    const hisUnavailable = ctx.state['his_side_available'] === false;

    const entries: ClassificationEntry[] = ctx.records.map((record) => {
      const snapshot = record.catalog_version ? (snapshots[record.catalog_version] ?? null) : null;
      const charges = groups ? selectChargesForRecord(groups, record) : undefined;
      const degraded = groups ? groupDegradedReason(groups, record) : null;
      // 院内侧整体未取到 → 该条按「院内侧未取到」降级；
      // 本条所在的组口径不完整（未识别类目 / 金额取不到）→ 同样降级；
      // 本轮根本没接院内侧 → 不传这个标志（沿用「取到了，且本条没有院内
      // 收费行」的既有口径，不凭空把整批判成不可判定）。
      const hisSideAvailable = hisUnavailable ? false : degraded ? false : groups ? true : undefined;

      const result = judgeRecord({
        record,
        catalog: snapshot,
        charges,
        // 结算支付分项：取数适配层带了才参与勾稽（R5）与必填（R7），
        // 没带就是「整块未取到」，本层不表态——屏幕上的核对表与
        // 批次列表的四态分布因此用的是同一份判定。
        payment_breakdown: record.payment_breakdown ?? null,
        his_side_available: hisSideAvailable,
      });
      return {
        case_id: record.case_id,
        source_line_no: result.source_line_no,
        verdict: result.verdict,
        basis_clauses: result.basis_clauses,
        his_side_note:
          hisUnavailable || degraded
            ? (degraded ?? '院内侧未取到：本条依赖院内侧的口径算不出来，待院内恢复后重取')
            : null,
      };
    });

    const tally: Record<Verdict, number> = {
      consistent: 0,
      difference: 0,
      undetermined: 0,
      refuse: 0,
    };
    for (const entry of entries) tally[entry.verdict] += 1;

    // 「需人工处置」= 有差异 + 不可判定；命中第十九条是法定情形，不占人工队列。
    const pending = entries.filter(
      (entry) => entry.verdict === 'difference' || entry.verdict === 'undetermined',
    );
    const classification: Classification = { tally, entries, pending };
    ctx.state['classification'] = classification;

    return {
      status: 'done',
      output: {
        total: entries.length,
        tally,
        tally_zh: {
          consistent: VERDICT_LABELS.consistent,
          difference: VERDICT_LABELS.difference,
          undetermined: VERDICT_LABELS.undetermined,
          refuse: VERDICT_LABELS.refuse,
        },
        pending_count: pending.length,
      },
    };
  };
}

/**
 * 第五步 · 挂起确认：双人逐条确认差异项。
 *
 * 本步负责把「哪些条目需要人看」摆清楚并把提交闸门关住——确认动作本身
 * （双人授权、逐条签认、放行）属于人工确认闭环，由独立的确认任务落地。
 * 在确认闭环接上之前，本步如实报告「待确认 N 条、已确认 0 条、闸门关闭」。
 *
 * **「双人」的判定口径在状态机里**（流程引擎⑨）：`医保办对账岗` 与
 * `财务科结算岗` 各一人、且是**不同的人**才算成立——只数条数的话，
 * 一个人录两条就成了「双人确认」。本步只取状态机的结论，不另写一套。
 *
 * 本步同时把结论**发布成批次属性**（`ctx.state['batch_attrs']`）：后续步骤的
 * 条件 `batch_attr_eq:confirm_ok:true` 就是读这里的 `confirm_ok`。
 * 属性是流程与步骤之间唯一的交接面——条件读属性，属性写步骤产出，
 * 两边不各写一份。
 */
function awaitConfirmation(): StepHandler {
  return (ctx) => {
    const classification = getClassification(ctx);
    const pending = classification?.pending ?? [];
    const pendingCaseIds = pending
      .map((item) => (typeof item?.case_id === 'string' ? item.case_id : null))
      .filter((value): value is string => value !== null);
    const confirmations = normalizeConfirmationRecords(ctx.state['confirmations']);
    const status = decideBatchConfirmation(ctx.batch_no, confirmations, pendingCaseIds);

    const attrs = (
      typeof ctx.state['batch_attrs'] === 'object' && ctx.state['batch_attrs'] !== null
        ? ctx.state['batch_attrs']
        : {}
    ) as Record<string, string | number | boolean>;
    attrs['confirm_ok'] = status.can_submit;
    attrs['confirmed_count'] = status.confirmed_count;
    attrs['pending_count'] = status.pending_count;
    attrs['unconfirmed_count'] = status.unconfirmed_count;
    ctx.state['batch_attrs'] = attrs;
    ctx.state['confirmation_status'] = status;

    return {
      status: 'done',
      output: {
        pending_count: status.pending_count,
        pending_cases: pendingCaseIds,
        confirmed_count: status.confirmed_count,
        unconfirmed_count: status.unconfirmed_count,
        unconfirmed_cases: status.unconfirmed_case_ids,
        missing_roles: status.missing_roles,
        required_roles: [...CONFIRMATION_ROLES],
        gate: status.can_submit ? 'open' : 'closed',
        reason_zh: status.reason_zh,
      },
    };
  };
}

/**
 * 本批的提交记录（核对回执时的对照物）。
 *
 * 「对照物」三个字很要紧：回执核对不是看回执自己说了什么，而是看**回执说的
 * 与我们提交的是不是同一批、同一个键、同样的条数**。没有这份对照物，
 * 回执核对就退化成「看看有没有 receipt_no」。
 */
interface SettlementSubmission {
  batch_no: string;
  catalog_version: string;
  idempotency_key: string;
  items: OutboundSettlementItem[];
}

/** 提交结果（含超时重投的处置痕迹）。 */
interface SubmitOutcome {
  receipt: OutboundSettlementReceipt;
  /** 本次共产生了几次外发调用（超时重投算两次）。 */
  outbound_calls: number;
  /** 超时处置：`none` / `use_existing_receipt` / `resubmit_same_key`。 */
  timeout_recovery: 'none' | 'use_existing_receipt' | 'resubmit_same_key';
  /** 超时处置的说明（没发生超时时为 null）。 */
  message_zh: string | null;
}

/**
 * 提交（含**超时重投**）。
 *
 * 超时不是失败：客户端超时只说明「我们没等到」，不说明「平台没收到」。
 * 处理办法固定为三步：
 *
 * 1. **先查回执**——按同一个幂等键问平台「你到底收没收」：
 *    - 查到了 → 平台其实已经受理，直接用那份回执，**一次都不多发**；
 *    - 查不到 → 平台多半没受理，用**同一个幂等键**重投；
 *    - 查回执这一步本身报错 → **不重投**，整批挂起等人工核对（宁可漏发，
 *      不可二次结算）。
 * 2. 重投**绝不换批次号**——批次号是本院台账的主键，换一个就等于新开一笔
 *    结算，平台侧还可能当成两笔都受理。
 * 3. 幂等键全程不变——`<批次号>-<互认目录版本>`。平台按这个键去重，因此
 *    「首次提交 + 超时重投」最终只产生**一笔**结算。
 */
async function submitWithTimeoutRecovery(
  outbound: SettlementOutbound,
  request: OutboundSettlementRequest,
): Promise<SubmitOutcome> {
  try {
    const receipt = await outbound.submit(request);
    return { receipt, outbound_calls: 1, timeout_recovery: 'none', message_zh: null };
  } catch (err) {
    if (!isOutboundTimeout(err)) throw err;

    // 超时：先查回执。查回执本身出错 → 不重投（fail-closed）。
    let outcome: 'found' | 'not_found' | 'unavailable' | 'error';
    let found: OutboundSettlementReceipt | null = null;
    if (!outbound.lookupReceipt) {
      outcome = 'unavailable';
    } else {
      try {
        found = await outbound.lookupReceipt(request.idempotency_key);
        outcome = found ? 'found' : 'not_found';
      } catch {
        outcome = 'error';
      }
    }

    const decision = decideTimeoutRecovery(outcome);
    if (decision.recovery === 'failed') {
      throw new WorkflowError('receipt_missing', decision.message_zh, {
        idempotency_key: request.idempotency_key,
        batch_no: request.batch_no,
        phase: 'submit_timeout',
        lookup: outcome,
      });
    }
    if (decision.recovery === 'use_existing_receipt' && found) {
      return {
        receipt: found,
        outbound_calls: 1,
        timeout_recovery: 'use_existing_receipt',
        message_zh: decision.message_zh,
      };
    }

    // 重投：同一个批次号、同一个幂等键，一个字都不改。
    const receipt = await outbound.submit(request);
    return {
      receipt,
      outbound_calls: 2,
      timeout_recovery: 'resubmit_same_key',
      message_zh: decision.message_zh,
    };
  }
}

/**
 * 提交的外层包装：把「超时且查不到权威状态」这类结论翻译成**批次挂起**。
 *
 * 挂起是批次级结论：钱可能已经出去了（本院不知道），这批就还没了结，
 * 必须留在 `held` 等人工核对，而不是让它以「失败」的样子静静地过去。
 */
async function submitGuarded(
  ctx: StepContext,
  outbound: SettlementOutbound,
  request: OutboundSettlementRequest,
): Promise<SubmitOutcome> {
  try {
    return await submitWithTimeoutRecovery(outbound, request);
  } catch (err) {
    if (err instanceof WorkflowError && err.details['phase'] === 'submit_timeout') {
      ctx.state['batch_hold_reason'] = err.message;
    }
    throw err;
  }
}

/**
 * 第六步 · 幂等提交：向区域平台提交结算（外发写）。
 *
 * 提交的前置条件是双人确认放行（批次属性 `confirm_ok`）。确认闭环未接上时
 * 闸门是关的，因此本步**跳过且不产生任何外发调用**——这一步的纪律恰恰是
 * 「没确认不外发」，跳过比失败更准确。
 *
 * 正常路径下，引擎会先按条件 `batch_attr_eq:confirm_ok:true` 求值，条件
 * 不成立时直接跳过本步（连处理器都不调用）。这里的检查是**第二道闸**：
 * 万一条件被改写或属性被旁路写坏，提交步仍会自己把闸门关上。
 *
 * 第三道闸在引擎里（流程引擎⑥）：提交前重查经办人此刻的授权位，查不到
 * 就拒绝——处理器根本不执行，因此既不落幂等 claim，也不产生外发调用。
 * 本函数只在**三道都放行**之后才去取 claim、发请求。
 *
 * 第四道是**幂等 claim**（流程引擎⑦）：外发之前先落一条
 * `(批次号, 互认目录版本)` claim。
 *
 * - 取得 claim → 本次可以外发一次，外发成功后把回执号回填到 claim 行；
 * - 命中既有 claim 且状态是 `submitted` / `receipted` → **不外发**，
 *   直接复用既有回执号（下面那道「回执核对」步骤因此仍能跑）；
 * - 命中既有 claim 且状态是 `claimed`（上一次提交进行中）→ **不并发外发**，
 *   等前一次的结果。
 *
 * 第五道是**超时重投**（流程引擎⑧）：提交超时先查回执，查不到才用同一
 * 幂等键重投，绝不新开批次号。
 */
function submitSettlement(deps: BusinessHandlerDeps): StepHandler {
  return async (ctx) => {
    const attrs = (
      typeof ctx.state['batch_attrs'] === 'object' && ctx.state['batch_attrs'] !== null
        ? ctx.state['batch_attrs']
        : {}
    ) as Record<string, unknown>;
    const confirmation = ctx.state['confirmation_result'];
    // 三道闸共用同一份确认口径（流程引擎⑨ 的状态机结论）：
    // 批次属性 `confirm_ok`、状态机发布的 `confirmation_status`、
    // 以及调用方直接给的确认结果。哪一道说「没确认」，就不提交。
    const confirmationStatus = ctx.state['confirmation_status'];
    const ok =
      attrs['confirm_ok'] === true ||
      (confirmationStatus !== null &&
        typeof confirmationStatus === 'object' &&
        (confirmationStatus as { can_submit?: boolean }).can_submit === true) ||
      (confirmation !== null &&
        typeof confirmation === 'object' &&
        (confirmation as { confirmed?: boolean }).confirmed === true);
    if (!ok) {
      return {
        status: 'skipped',
        reason:
          '提交闸门关闭：双人确认未放行（confirm_ok 未置位），本步跳过，未产生任何外发调用',
        output: { outbound_calls: 0, idempotency_key: null, claim_taken: false },
      };
    }

    const outbound = deps.outbound;
    if (!outbound) {
      return {
        status: 'skipped',
        reason:
          '本轮未接入区域平台外发通道（真实协议随出站写任务落地），本步跳过，未产生任何外发调用',
        output: { outbound_calls: 0, idempotency_key: null, claim_taken: false },
      };
    }

    const catalogVersions = ctx.records
      .map((record) => (record.catalog_version ?? '').trim())
      .filter((version) => version !== '');
    const idempotencyKey = batchIdempotencyKey(ctx.batch_no, catalogVersions);
    const target = claimTargetFor(ctx.batch_no, catalogVersions);
    const items = outboundItems(ctx);
    const submission: SettlementSubmission = {
      batch_no: ctx.batch_no,
      catalog_version: catalogVersions[0] ?? '',
      idempotency_key: idempotencyKey,
      items,
    };

    // ① 持久 claim（主路径）：同一幂等键只允许取得一次。
    if (deps.claims) {
      const decision = await deps.claims.claim(target, { run_id: ctx.run_id });
      if (!decision.acquired) {
        // 命中既有提交 → 把既有回执号交出去，下游「回执核对」仍能跑；
        // 正在提交中 → 没有回执号可复用，下游那一步照常跳过。
        if (decision.receipt_no) ctx.state['receipt_no'] = decision.receipt_no;
        ctx.state['settlement_submission'] = submission;
        return {
          status: 'skipped',
          reason: decision.message_zh,
          output: {
            outbound_calls: 0,
            idempotency_key: idempotencyKey,
            claim_taken: false,
            claim_outcome: decision.outcome,
            claim_status: decision.status,
            reused_receipt_no: decision.receipt_no,
          },
        };
      }

      const outcome = await submitGuarded(ctx, outbound, {
        batch_no: ctx.batch_no,
        catalog_version: submission.catalog_version,
        idempotency_key: idempotencyKey,
        items,
      });
      // 回执号回填到 claim 行：下次重投时才能复用它，而不是再发一次。
      await deps.claims.markSubmitted(target, outcome.receipt.receipt_no, { run_id: ctx.run_id });
      ctx.state['receipt_no'] = outcome.receipt.receipt_no;
      ctx.state['settlement_receipt'] = toEnvelope(outcome.receipt);
      ctx.state['settlement_submission'] = submission;
      // 存储②：留下「这笔结算已经出去了」的操作事实（带回执号与幂等键）。
      deps.audit?.recordSubmission({
        batch_no: ctx.batch_no,
        receipt_no: outcome.receipt.receipt_no,
        idempotency_key: idempotencyKey,
        catalog_version: submission.catalog_version,
        accepted_count: outcome.receipt.accepted_count,
        rejected_count: outcome.receipt.rejected.length,
        run_id: ctx.run_id,
      });

      return {
        status: 'done',
        output: {
          outbound_calls: outcome.outbound_calls,
          idempotency_key: idempotencyKey,
          claim_taken: true,
          claim_outcome: decision.outcome,
          claim_status: 'submitted',
          receipt_no: outcome.receipt.receipt_no,
          accepted_count: outcome.receipt.accepted_count,
          rejected_count: outcome.receipt.rejected.length,
          timeout_recovery: outcome.timeout_recovery,
          timeout_message_zh: outcome.message_zh,
        },
      };
    }

    // ② 兼容路径：外发端口自带 claim（未接持久库时的兜底）。
    // 进程一重启就失忆，因此只在本轮尚未落库时用；主路径请接 `deps.claims`。
    const claim = await outbound.claim(idempotencyKey);
    if (!claim.claimed) {
      return {
        status: 'skipped',
        reason: `幂等键 ${idempotencyKey} 已有 claim，命中既有提交，本步跳过，未产生新的外发调用`,
        output: { outbound_calls: 0, idempotency_key: idempotencyKey, claim_taken: false },
      };
    }

    const outcome = await submitWithTimeoutRecovery(outbound, {
      batch_no: ctx.batch_no,
      catalog_version: submission.catalog_version,
      idempotency_key: idempotencyKey,
      items,
    });
    ctx.state['receipt_no'] = outcome.receipt.receipt_no;
    ctx.state['settlement_receipt'] = toEnvelope(outcome.receipt);
    ctx.state['settlement_submission'] = submission;
    // 存储②：留下「这笔结算已经出去了」的操作事实（带回执号与幂等键）。
    deps.audit?.recordSubmission({
      batch_no: ctx.batch_no,
      receipt_no: outcome.receipt.receipt_no,
      idempotency_key: idempotencyKey,
      catalog_version: submission.catalog_version,
      accepted_count: outcome.receipt.accepted_count,
      rejected_count: outcome.receipt.rejected.length,
      run_id: ctx.run_id,
    });

    return {
      status: 'done',
      output: {
        outbound_calls: outcome.outbound_calls,
        idempotency_key: idempotencyKey,
        claim_taken: true,
        receipt_no: outcome.receipt.receipt_no,
        accepted_count: outcome.receipt.accepted_count,
        rejected_count: outcome.receipt.rejected.length,
        timeout_recovery: outcome.timeout_recovery,
        timeout_message_zh: outcome.message_zh,
      },
    };
  };
}

/** 把外发端口的回执整形成回执信封（补齐回带字段的缺省值）。 */
function toEnvelope(receipt: OutboundSettlementReceipt): SettlementReceiptEnvelope {
  return {
    receipt_no: receipt.receipt_no,
    batch_no: receipt.batch_no ?? null,
    idempotency_key: receipt.idempotency_key ?? null,
    accepted_count: receipt.accepted_count,
    rejected: (receipt.rejected ?? []) as PlatformRejectedItem[],
  };
}

/** 把本批条目整理成外发报文的明细（金额单位：元）。 */
function outboundItems(ctx: StepContext): OutboundSettlementItem[] {
  const classification = getClassification(ctx);
  const byCase = new Map(ctx.records.map((record) => [record.case_id, record]));
  return (classification?.entries ?? []).map((entry) => {
    const record = byCase.get(entry.case_id);
    return {
      case_id: entry.case_id,
      institution_code: record?.institution_code ?? null,
      project_code: record?.project_code ?? null,
      patient_ref: record?.patient_ref ?? null,
      original_amount: centsToYuan(record?.original_amount ?? null),
      waiver_amount: centsToYuan(record?.waiver_amount ?? null),
      payable_amount: centsToYuan(record?.payable_amount ?? null),
      basis_clause: entry.basis_clauses.join('；'),
    };
  });
}

/**
 * 第七步 · 回执核对：核对回执归属、逐条受理结果，并按条落库。
 *
 * 这一步是**钱出去之后的最后一道关**，三种结局：
 *
 * 1. **全部受理**（`matched`）→ 回执核对通过，claim 置 `receipted`，
 *    批次可以往下走（归档）；
 * 2. **部分受理**（`partial`）→ 平台只受理了一部分：逐条落库，**已受理的条
 *    不回滚**（平台已经受理的条如果本院也丢掉，平台侧与本院侧就对不上账，
 *    这种差异比单条减免差异更难查）；被驳回的条带原因留给人工处理，批次
 *    挂起等人工处置；
 * 3. **对不上 / 没有回执**（`mismatched` / `missing`）→ **整批挂起**，
 *    **一条条目状态都不落**，不静默改数。收到不是本批的回执比没收到更危险，
 *    照单全收就是把别人的结算记到本院头上。
 */
function verifyReceipt(deps: BusinessHandlerDeps): StepHandler {
  return async (ctx) => {
    const submission = (ctx.state['settlement_submission'] ?? null) as SettlementSubmission | null;
    if (!submission) {
      return {
        status: 'skipped',
        reason: '本批没有提交记录（尚未提交或提交被跳过），本步跳过',
        output: { receipt_no: null, verified: false },
      };
    }

    // 回执信封：优先用本次提交拿到的那份；复用既有提交时从落库的回执
    // 记录里找回来（同一个幂等键）。
    let envelope = (ctx.state['settlement_receipt'] ?? null) as SettlementReceiptEnvelope | null;
    if (!envelope && deps.receipts) {
      const stored = await deps.receipts.findByKey(submission.idempotency_key);
      if (stored) {
        envelope = {
          receipt_no: stored.receipt_no,
          batch_no: stored.batch_no,
          idempotency_key: stored.idempotency_key,
          accepted_count: stored.accepted_count,
          rejected: stored.items
            .filter((item) => item.status === 'rejected')
            .map((item) => ({
              case_id: item.case_id,
              reason_code: item.reason_code_raw ?? item.reason_code ?? 'platform_rejected',
              reason_zh: item.reason_zh,
            })),
        };
      }
    }

    if (!envelope) {
      return {
        status: 'skipped',
        reason:
          '本批复用了既有回执号，但没有可核对的回执信封（未接回执落库通道），本步跳过',
        output: { receipt_no: ctx.state['receipt_no'] ?? null, verified: false },
      };
    }

    const verification = verifyReceiptEnvelope(envelope, {
      batch_no: submission.batch_no,
      catalog_version: submission.catalog_version,
      idempotency_key: submission.idempotency_key,
      submitted_case_ids: submission.items.map((item) => item.case_id),
    });

    // 落库：回执信封 + **逐条**受理状态。
    // 对不上时 items 为空——落进去的只有「这份回执对不上」这条证据，
    // 没有任何一条明细的受理状态被改写。
    if (deps.receipts) {
      await deps.receipts.recordReceipt(envelope, verification, {
        catalog_version: submission.catalog_version,
      });
    }
    ctx.state['receipt_verification'] = verification;

    if (verification.verdict === 'mismatched' || verification.verdict === 'missing') {
      // 整批挂起：写明原因，引擎据此把批次置 `held`。
      ctx.state['batch_hold_reason'] = verification.hold_reason_zh;
      throw new WorkflowError(verification.error_code ?? 'receipt_mismatch', verification.message_zh, {
        batch_no: verification.batch_no,
        idempotency_key: verification.idempotency_key,
        receipt_no: verification.receipt_no,
        verdict: verification.verdict,
        hold_reason_zh: verification.hold_reason_zh,
      });
    }

    if (verification.verdict === 'partial') {
      // 部分受理：逐条已落库，已受理的条不回滚；批次挂起等人工处理驳回项。
      const rejectedItems = verification.items.filter((item) => item.status === 'rejected');
      ctx.state['batch_hold_reason'] =
        `平台部分受理：${verification.accepted_count} 条已受理（按条落库、不回滚），` +
        `${rejectedItems.length} 条被驳回（${rejectedItems
          .map((item) => `${item.case_id}:${item.reason_code}`)
          .join('、')}），批次挂起等人工处理驳回项`;
      throw new WorkflowError('partial_accepted', verification.message_zh, {
        batch_no: verification.batch_no,
        idempotency_key: verification.idempotency_key,
        receipt_no: verification.receipt_no,
        accepted_count: verification.accepted_count,
        rejected_count: verification.rejected_count,
        rejected_case_ids: rejectedItems.map((item) => item.case_id),
      });
    }

    // 全部受理：claim 从 `submitted` 推进到 `receipted`——这行 claim 是
    // 「这批结算已经核对完成」的权威答案，此后不允许被释放（释放 = 二次结算）。
    if (deps.claims) {
      const target = claimTargetFor(submission.batch_no, [submission.catalog_version]);
      await deps.claims.markReceipted(target, verification.receipt_no ?? '', {
        run_id: ctx.run_id,
      });
    }

    // 回写院内医保结算台账（出站写②）。
    //
    // 放在回执核对**之后**：没核对过的回执不能写进院内台账——写进去的可能是
    // 别人的回执。
    //
    // 回写失败**不抛错、不阻断**：区域平台那边已经受理的结算不能因为台账
    // 没写上而回滚（回滚 = 居民多扣一次钱，比少一条台账记录严重得多）。
    // 处置是置 `pending_writeback`，等院内恢复后用同一幂等键重投。
    const writeback = await runHisWriteback(deps, ctx, submission, verification.receipt_no);

    return {
      status: 'done',
      output: {
        receipt_no: verification.receipt_no,
        verified: true,
        verdict: verification.verdict,
        submitted_count: verification.submitted_count,
        accepted_count: verification.accepted_count,
        rejected_count: verification.rejected_count,
        message_zh: verification.message_zh,
        writeback_status: writeback.status,
        writeback_reason_zh: writeback.reason_zh,
      },
    };
  };
}

/**
 * 回写院内医保结算台账（出站写② 的引擎侧落点）。
 *
 * 三条纪律：
 *
 * 1. **没有回执号就不外发**——回执号是「这笔记的是哪笔结算」的凭据，没有
 *    它就没有「哪笔」可写；
 * 2. **回写失败不抛异常**——失败被翻译成 `pending_writeback` 状态，回调方
 *    （引擎）据此把回写状态显示出来，而不是把整批挂起；
 * 3. **主提交状态一个字都不改**——本函数只写回写状态，不碰批次状态机。
 */
async function runHisWriteback(
  deps: BusinessHandlerDeps,
  ctx: StepContext,
  submission: SettlementSubmission,
  receiptNo: string | null,
): Promise<{ status: HisWritebackStatus; reason_zh: string; result: HisWritebackResult | null }> {
  if (!deps.writeback) {
    const reason = '本轮未接入院内回写通道（真实协议随出站写任务落地），本批未回写院内台账';
    ctx.state['writeback_status'] = 'not_started';
    ctx.state['writeback_reason_zh'] = reason;
    return { status: 'not_started', reason_zh: reason, result: null };
  }

  const receipt = (receiptNo ?? '').trim();
  if (receipt === '') {
    const reason = '没有可回写的回执号（平台未返回回执），本批未外发回写';
    ctx.state['writeback_status'] = 'not_started';
    ctx.state['writeback_reason_zh'] = reason;
    return { status: 'not_started', reason_zh: reason, result: null };
  }

  const result = await deps.writeback.writeback({
    batch_no: submission.batch_no,
    catalog_version: submission.catalog_version,
    idempotency_key: submission.idempotency_key,
    receipt_no: receipt,
    summary: buildWritebackSummary(ctx),
  });

  const disposition = decideWritebackDisposition(result);
  ctx.state['writeback_status'] = disposition.writeback_status;
  ctx.state['writeback_reason_zh'] = disposition.reason_zh;

  // 存储②：每一次回写尝试（含重投）留一行操作事实——第几次尝试、成没成、
  // 还需不需要重投。主提交不受影响，这条只是留痕。
  deps.audit?.recordWritebackRetry({
    batch_no: submission.batch_no,
    receipt_no: receipt,
    idempotency_key: submission.idempotency_key,
    attempt: result.attempts,
    is_retry: result.attempts > 1,
    outcome: result.outcome,
    status: disposition.writeback_status,
    error_code: result.error_code,
    run_id: ctx.run_id,
  });

  if (deps.writebacks && result.body && result.body_text) {
    const now = new Date().toISOString();
    const record: HisWritebackRecord = {
      batch_no: submission.batch_no,
      catalog_version: submission.catalog_version,
      idempotency_key: submission.idempotency_key,
      receipt_no: receipt,
      body: result.body,
      body_text: result.body_text,
      status: disposition.writeback_status,
      outcome: result.outcome,
      error_code: result.error_code,
      reason_zh: result.reason_zh,
      ack: result.ack,
      attempts: result.attempts,
      first_attempt_at: now,
      last_attempt_at: now,
      operator: null,
      credential_source: 'HIS_TOKEN',
    };
    await deps.writebacks.recordWriteback(record);
  }

  return { status: disposition.writeback_status, reason_zh: disposition.reason_zh, result };
}

/**
 * 结论摘要（回写给财务科入账用）。
 *
 * 四态分布取自分类结果，金额合计取自本批明细；**任一项取不到则合计为
 * null**（缺失 ≠ 零），不按 0 补齐。
 */
function buildWritebackSummary(ctx: StepContext): HisWritebackSummary {
  const classification = getClassification(ctx);
  const tally = classification?.tally;
  const items = outboundItems(ctx);
  const totalCents = sumCentsStrict(items.map((item) => parseYuanToCents(item.original_amount)));
  const waiverCents = sumCentsStrict(items.map((item) => parseYuanToCents(item.waiver_amount)));
  const payableCents = sumCentsStrict(items.map((item) => parseYuanToCents(item.payable_amount)));
  return {
    item_count: items.length,
    consistent_count: tally?.consistent ?? 0,
    difference_count: tally?.difference ?? 0,
    undetermined_count: tally?.undetermined ?? 0,
    refuse_count: tally?.refuse ?? 0,
    total_amount: totalCents === null ? null : formatYuan(totalCents),
    waiver_amount_total: waiverCents === null ? null : formatYuan(waiverCents),
    payable_amount_total: payableCents === null ? null : formatYuan(payableCents),
  };
}

/**
 * 第八步 · 归档：批次收尾，产出归档摘要。
 *
 * 归档摘要是这一轮跑完留下来的东西：批次号、条目数、四态分布、待人工处置
 * 条目数。它进步骤轨迹，也进只增不改的审计轨迹（存储落库在存储任务接上后
 * 生效，本轮以步骤轨迹承载）。
 */
function archiveBatch(): StepHandler {
  return (ctx) => {
    const classification = getClassification(ctx);
    const receipt = (ctx.state['receipt_verification'] ?? null) as ReceiptVerification | null;
    const summary = {
      batch_no: ctx.batch_no,
      batch_no_in_file: ctx.batch_no_in_file,
      file_path: ctx.file_path,
      encoding: ctx.encoding,
      record_count: ctx.records.length,
      verdict_tally: classification?.tally ?? null,
      pending_count: classification?.pending.length ?? 0,
      // 回执侧的结论也进归档摘要：这批结算在平台侧到底被受理了几条。
      receipt_no: receipt?.receipt_no ?? (ctx.state['receipt_no'] ?? null),
      receipt_verdict: receipt?.verdict ?? null,
      receipt_accepted_count: receipt?.accepted_count ?? null,
      receipt_rejected_count: receipt?.rejected_count ?? null,
      archived_at: new Date().toISOString(),
    };
    ctx.state['archive'] = summary;
    return { status: 'done', output: summary };
  };
}

/* ------------------------------------------------------------------ *
 * 注册表
 * ------------------------------------------------------------------ */

/**
 * 构造八步的业务处理器注册表。
 *
 * 注册表**只装已落地的动作实现**：动作 → 处理器的对应关系是引擎的扩展点，
 * 未接入的动作在引擎侧以固定错误码 `action_not_implemented` 显式失败，
 * 不会静默跳过。
 */
export function createBusinessHandlers(deps: BusinessHandlerDeps): StepHandlerRegistry {
  return new Map<ActionKind, StepHandler>([
    ['check_catalog', checkCatalog(deps)],
    ['bind_entities', bindEntities()],
    ['recompute_waiver', recomputeWaiver()],
    ['classify_diffs', classifyDiffs()],
    ['await_confirmation', awaitConfirmation()],
    ['submit_settlement', submitSettlement(deps)],
    ['verify_receipt', verifyReceipt(deps)],
    ['archive_batch', archiveBatch()],
  ]);
}
