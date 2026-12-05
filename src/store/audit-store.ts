/**
 * 存储②（流程引擎⑤）：审计只增不改 + **凭据来源审计（记变量名不记值）**。
 *
 * ## 这一层补的是哪块空
 *
 * 存储① 把 `audit` 表建起来了、也挂了只增不改的触发器，但**还没有人往里写
 * 「人的操作事实」**。此前落库的审计行都是引擎自己写的事件（`run_started` /
 * `step_finished` / `batch_state_changed` …），它们回答的是「程序跑到哪一步
 * 了」；医保办与信息科事后真正要问的是另一类问题：
 *
 * - **谁**把这笔减免提交出去了？
 * - **哪个人、哪个岗位**确认了哪一条差异？
 * - 院内台账那次回写**重投了几次**、还失败着吗？
 * - 这一批**是用哪套凭据跑的**（令牌过期要换的是哪一把）？
 *
 * 这四个问题属于**人的操作事实**，与步骤轨迹（执行事实）是两回事：
 *
 * | | 步骤轨迹 `step_traces` | 审计 `audit` |
 * |---|---|---|
 * | 记的是 | 程序执行到哪一步、结果是什么 | 谁做了什么操作、用哪套凭据 |
 * | 追加时机 | 每步结束时 | 提交 / 确认 / 回写重投发生的那一刻 |
 * | 典型读者 | 排查流程卡在哪一步 | 事后追责与对账举证 |
 *
 * 所以本模块提供的是**独立的审计写入接口**（`AuditSink`）与**独立的审计读
 * 接口**（按批次 / 按操作人 / 按时间窗筛选），不与步骤轨迹混在一起。
 *
 * ## 凭据来源：记变量名，不记值
 *
 * 这是本模块最要紧的一条纪律。审计要能事后回答「这批是用哪套凭据跑的」，
 * 记**环境变量名**（`REGIONAL_PLATFORM_TOKEN`）就够回答；记**值**就等于把
 * 密钥抄进日志与数据库——而这个数据库是要被备份、被复制、被塞进工单附件
 * 带到院外的。
 *
 * 因此「记名不记值」不是靠自觉，而是靠**结构**：
 *
 * 1. `credential_source` 这一列**只接受本产品读取的环境变量名**（多个用 `+`
 *    连接），名字不在白名单里直接拒写——想写值都写不进去；
 * 2. 落库前把任何**恰好等于凭据值**的片段从消息与载荷里抹掉（兜底闸：
 *    万一某个错误消息里带了 token，落库前就被挡住，而不是等事后审计才发现）；
 * 3. 审计行不含凭据值这件事由测试**扫描整库字节**守住，而不是靠人看。
 *
 * ## 为什么动作是固定词表
 *
 * `AUDIT_ACTION_VOCABULARY` 是固定词表，没有自由文本。理由与批次状态机、
 * 步骤状态一个样：事后要按「提交 / 确认 / 回写」筛记录，筛不动的审计等于
 * 没有审计。中文说明放在 `message` 里给人看，机器筛选用固定词表。
 *
 * ## 与上游可观测模块的对应关系
 *
 * 上游的连接可观测模块把指标标签限制在**固定词表**（连接阶段 × 终态），
 * 且明确**标签里不放敏感值**（`connection_observability.rs` 的标签集合里没有
 * 任何自由文本或连接串）。本模块把同一纪律搬到审计侧：动作是固定词表，
 * 凭据来源只记变量名。逐条对照见 `docs/reference-ground.md`。
 */
import type { DatabaseSync } from 'node:sqlite';

import {
  CREDENTIAL_ENV_VARS,
  NO_CREDENTIAL_SOURCE,
  containsCredentialValue,
  credentialSourceFor,
  redactCredentialValues,
} from './credentials.ts';

/**
 * 审计表里「人的操作事实」那一类行的 `kind` 取值。
 *
 * 与引擎自己写的事件（`run_started` / `step_finished` / `batch_state_changed`
 * …）分开：引擎事件是**执行事实**，本值是**操作事实**。两者同表但不同类，
 * 读接口按 `kind` 分流。
 *
 * 与 `src/workflow/engine.ts` 的 `RUN_EVENT_KINDS` 保持一致（那一列也落在
 * 同一张 `audit` 表上），两侧一致性由 `tests/store/audit.test.ts` 的对拍
 * 断言守住。
 */
export const AUDIT_OPERATOR_ACTION_KIND = 'operator_action';

/** 撤回确认的审计内容。 */
export interface ConfirmationWithdrawalAuditInput {
  batch_no: string;
  /** 操作人；不给时用存储上下文的默认经办人。 */
  operator?: string;
  /** 以什么岗位发起的撤回。 */
  role: string;
  /** 被作废的确认条数（撤回前已完成双确认的条目数）。 */
  withdrawn_count?: number;
  run_id?: string | null;
  at?: string | null;
}

/**
 * 审计动作固定词表（**人的操作事实**）。
 *
 * - `settlement_submitted`：幂等提交区域平台结算——这笔钱已经出去了，
 *   回执号是多少、受理了几条，都得留痕；
 * - `confirmation_signed`：双人确认——谁、以什么岗位、确认了哪一条、
 *   同意还是驳回；
 * - `ledger_writeback`：院内医保结算台账回写——第几次尝试、成没成、
 *   还需不需要重投。
 *
 * 固定词表而非自由文本：事后要按动作筛记录，筛不动的审计等于没有审计。
 */
export const AUDIT_ACTION_VOCABULARY = [
  'settlement_submitted',
  'confirmation_signed',
  'confirmation_withdrawn',
  'ledger_writeback',
] as const;

export type AuditAction = (typeof AUDIT_ACTION_VOCABULARY)[number];

/** 动作的中文说明（给人看；机器筛选用词表本身）。 */
export const AUDIT_ACTION_LABELS_ZH: Record<AuditAction, string> = {
  settlement_submitted: '幂等提交区域平台结算',
  confirmation_signed: '双人确认签署',
  confirmation_withdrawn: '撤回本批双人确认',
  ledger_writeback: '院内医保结算台账回写',
};

/**
 * 审计动作 → 流程动作类型。
 *
 * 流程动作类型是凭据来源的取数键（`credentialSourceFor()` 按它取环境变量
 * 名）：提交走区域平台令牌、确认不碰凭据、回写走院内令牌。
 */
export const AUDIT_ACTION_WORKFLOW_ACTION: Record<AuditAction, string> = {
  settlement_submitted: 'submit_settlement',
  confirmation_signed: 'await_confirmation',
  confirmation_withdrawn: 'await_confirmation',
  ledger_writeback: 'writeback_ledger',
};

/** 审计侧的固定错误码（存储层自有，不进流程引擎的全局词表）。 */
export const AUDIT_ERROR_CODES = {
  /** 凭据来源不是白名单里的环境变量名（多半是想写值）。 */
  credentialSourceInvalid: 'audit_credential_source_invalid',
  /** 动作不在固定词表内。 */
  actionUnknown: 'audit_action_unknown',
  /** 审计行本身不合格（缺操作人、缺批次号、时间窗不合法等）。 */
  recordInvalid: 'audit_record_invalid',
} as const;

/**
 * 审计写入错误。
 *
 * 与流程层的 `WorkflowError` 同一条分界线：`code` 是稳定分类（可机检、可写
 * 进运维手册），`message` 是给人看的诊断文本，`details` 是结构化上下文。
 */
export class AuditStoreError extends Error {
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'AuditStoreError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }

  toJSON(): { code: string; message: string; details: Record<string, unknown> } {
    return { code: this.code, message: this.message, details: { ...this.details } };
  }
}

/** 某个值是不是固定词表里的审计动作。 */
export function isAuditAction(value: unknown): value is AuditAction {
  return typeof value === 'string' && (AUDIT_ACTION_VOCABULARY as readonly string[]).includes(value);
}

/**
 * 解析凭据来源：**只接受环境变量名**（多个用 `+` 连接）或 `none`。
 *
 * 解析失败一律拒写，而不是「先写进去再说」：
 *
 * - 空串 → 拒（没用凭据就写 `none`）；
 * - 含 `=` → 拒（那形状是 `NAME=value`，是要把值写进去）；
 * - 名字不在 `CREDENTIAL_ENV_VARS` 白名单里 → 拒，并列出允许的名字。
 *
 * 返回值是解析出的变量名数组（`none` 返回空数组）。
 */
export function parseCredentialSource(source: string): string[] {
  const text = (source ?? '').trim();
  if (text === '') {
    throw new AuditStoreError(
      AUDIT_ERROR_CODES.credentialSourceInvalid,
      '凭据来源不能为空：审计只记环境变量名，没用到凭据时写 none',
      { source },
    );
  }
  if (text === NO_CREDENTIAL_SOURCE) return [];
  if (text.includes('=')) {
    throw new AuditStoreError(
      AUDIT_ERROR_CODES.credentialSourceInvalid,
      `凭据来源「${text}」看起来是「变量名=值」的形状：审计只记变量名，不记值`,
      { source: text },
    );
  }
  const names = text.split('+').map((name) => name.trim());
  for (const name of names) {
    if (name === '') {
      throw new AuditStoreError(
        AUDIT_ERROR_CODES.credentialSourceInvalid,
        '凭据来源里有空的名字（多个变量名之间用 + 连接，不留空段）',
        { source: text },
      );
    }
    if (!(CREDENTIAL_ENV_VARS as readonly string[]).includes(name)) {
      throw new AuditStoreError(
        AUDIT_ERROR_CODES.credentialSourceInvalid,
        `凭据来源「${name}」不是本产品读取的环境变量名（允许：${CREDENTIAL_ENV_VARS.join(
          ' / ',
        )}）。审计只记变量名，不记值`,
        { source: text, name, allowed: [...CREDENTIAL_ENV_VARS] },
      );
    }
  }
  return names;
}

/* ------------------------------------------------------------------ *
 * 写入接口
 * ------------------------------------------------------------------ */

/** 一条审计行的写入内容。 */
export interface AuditRecordInput {
  /** 批次号（必填）。 */
  batch_no: string;
  /** 动作（固定词表）。 */
  action: AuditAction;
  /** 操作人（必填；不给时用存储上下文的默认操作人）。 */
  operator?: string | null;
  /** 动作发生时间（ISO）；不给时用存储上下文的时钟。 */
  at?: string | null;
  /** 所属运行号（可空：手工操作没有运行）。 */
  run_id?: string | null;
  /** 步骤 id（可空）。 */
  step_id?: string | null;
  /** 流程动作类型（不给时按动作推导）。 */
  action_kind?: string | null;
  /** 凭据来源变量名（不给时按流程动作类型推导）。 */
  credential_source?: string | null;
  /** 结果状态（如 `submitted` / `approved` / `pending_writeback`）。 */
  status?: string | null;
  /** 固定错误码。 */
  error_code?: string | null;
  /** 一句话说明（给人看；落库前会抹掉凭据值）。 */
  message?: string | null;
  /** 结构化载荷（落库前会抹掉凭据值）。 */
  payload?: unknown;
}

/** 提交动作的审计内容。 */
export interface SubmissionAuditInput {
  batch_no: string;
  /** 操作人；不给时用存储上下文的默认经办人。 */
  operator?: string;
  /** 区域平台回执号。 */
  receipt_no: string;
  /** 幂等键（`<批次号>-<互认目录版本>`）。 */
  idempotency_key: string;
  catalog_version?: string | null;
  /** 受理条数；取不到就是 null（缺失 ≠ 零）。 */
  accepted_count?: number | null;
  /** 驳回条数；取不到就是 null。 */
  rejected_count?: number | null;
  run_id?: string | null;
  at?: string | null;
}

/** 确认动作的审计内容。 */
export interface ConfirmationAuditInput {
  batch_no: string;
  /** 确认人；不给时用存储上下文的默认经办人。 */
  operator?: string;
  /** 确认岗位（医保办对账岗 / 财务科结算岗）。 */
  role: string;
  /** 条目号；null 表示「本批全部待确认条目」。 */
  case_id?: string | null;
  /** 同意还是驳回。 */
  approved: boolean;
  run_id?: string | null;
  at?: string | null;
}

/** 回写动作的审计内容。 */
export interface WritebackAuditInput {
  batch_no: string;
  /** 操作人；不给时用存储上下文的默认经办人。 */
  operator?: string;
  /** 区域平台回执号。 */
  receipt_no?: string | null;
  /** 幂等键。 */
  idempotency_key?: string | null;
  /** 第几次尝试（1 起始）。 */
  attempt: number;
  /** 是不是重投（attempt > 1 或显式重投）。 */
  is_retry: boolean;
  /** 回写结局（`HisWritebackOutcome` 词表内的值）。 */
  outcome: string;
  /** 回写状态（`pending_writeback` / `written` / `rejected` / `not_started`）。 */
  status: string;
  error_code?: string | null;
  /** 一句话说明；不给时按次数与结局自动拼。 */
  message?: string | null;
  run_id?: string | null;
  at?: string | null;
}

/**
 * 审计写入端口。
 *
 * 业务层只认这一个接口，不直接拼 SQL、不直接认表结构——这样「审计写什么、
 * 凭据来源怎么记、动作怎么归一」只有一处定义。
 */
export interface AuditSink {
  /** 追加一条审计行（人的操作事实）。只增不改。 */
  appendAudit(record: AuditRecordInput): AuditRow;
  /** 记一条「提交」审计。 */
  recordSubmission(input: SubmissionAuditInput): AuditRow;
  /** 记一条「确认」审计。 */
  recordConfirmation(input: ConfirmationAuditInput): AuditRow;
  /** 记一条「撤回确认」审计（作废此前的确认，留痕不删）。 */
  recordConfirmationWithdrawal(input: ConfirmationWithdrawalAuditInput): AuditRow;
  /** 记一条「回写（首投或重投）」审计。 */
  recordWritebackRetry(input: WritebackAuditInput): AuditRow;
}

/* ------------------------------------------------------------------ *
 * 读接口
 * ------------------------------------------------------------------ */

/** 审计读接口的筛选条件。 */
export interface AuditQuery {
  /** 按批次号筛。 */
  batch_no?: string;
  /** 按操作人筛。 */
  operator?: string;
  /** 按动作筛（固定词表）。 */
  action?: AuditAction;
  /** 按流程动作类型筛。 */
  action_kind?: string;
  /** 时间窗起点（含）。 */
  from?: string;
  /** 时间窗终点（不含）。 */
  to?: string;
  /** 取多少条（默认不限）。 */
  limit?: number;
  /** 游标：只取 `id` 大于它的行（keyset 分页）。 */
  cursor?: number;
}

/** 读出来的一条审计行。 */
export interface AuditRow {
  /** 行号（自增；keyset 分页的游标）。 */
  id: number;
  /** 行内序号。 */
  seq: number;
  run_id: string | null;
  batch_no: string | null;
  /** 动作发生时间（ISO）。 */
  at: string;
  /** 行类别：本模块写的行恒为 `operator_action`。 */
  kind: string;
  /**
   * 动作（固定词表）；**执行事件行为空串**。
   *
   * 审计表里两类行住在一起：
   *
   * - **操作事实**（`appendAudit` 写的）：谁 · 哪个岗位 · 哪一条 · 同意还是
   *   驳回，`action` 是词表内的一个值；
   * - **执行事实**（引擎事件行，`SqliteRunStore.appendEvent` 写的）：这一步
   *   跑没跑、批次状态怎么迁移，`action` 列是空的，动作在 `kind` 列上。
   *
   * 空串就是「这一行不是操作事实」。**不能**给执行事件行编一个词表内的
   * 动作名——那会让「按 action 筛提交记录」把 `run_started` 这类行也算成
   * 「钱已经出去了」，审计链上凭空多出一笔没发生的结算。
   */
  action: AuditAction | '';
  /** 流程动作类型。 */
  action_kind: string | null;
  step_id: string | null;
  status: string | null;
  error_code: string | null;
  message: string | null;
  /** 操作人。 */
  operator: string;
  /** 凭据来源**变量名**（不含值）。 */
  credential_source: string;
  /** 落库时间。 */
  recorded_at: string;
  /** 结构化载荷。 */
  payload: unknown;
}

/* ------------------------------------------------------------------ *
 * 实现
 * ------------------------------------------------------------------ */

/** 存储上下文的可选项。 */
export interface AuditStoreContext {
  /** 默认操作人（写入时不给 `operator` 就用它）。 */
  operator?: string;
  /** 时间源（测试可注入固定时钟）。 */
  now?: () => Date;
  /** 环境变量（凭据值比对用；测试可注入）。 */
  env?: NodeJS.ProcessEnv;
}

/**
 * SQLite 审计存储。
 *
 * 公开方法只有 `append*` 与 `listAudit`——**没有** update / delete / remove
 * 之类的方法可调（`tests/store/audit.test.ts` 对方法名做穷举断言）。
 * 数据库层的第二道保险在 `schema.ts`：BEFORE UPDATE / BEFORE DELETE 触发器
 * 直接 RAISE(ABORT)。
 */
export class SqliteAuditStore implements AuditSink {
  private readonly db: DatabaseSync;
  private readonly defaultOperator: string;
  private readonly now: () => Date;
  private readonly env: NodeJS.ProcessEnv;

  constructor(db: DatabaseSync, context: AuditStoreContext = {}) {
    this.db = db;
    this.defaultOperator = (context.operator ?? '').trim();
    this.now = context.now ?? (() => new Date());
    this.env = context.env ?? process.env;
  }

  /** 底层库句柄（只给只读查询与测试用）。 */
  get rawDatabase(): DatabaseSync {
    return this.db;
  }

  /* ---------------------------------------------------------------- *
   * 写（只有追加）
   * ---------------------------------------------------------------- */

  appendAudit(record: AuditRecordInput): AuditRow {
    if (!isAuditAction(record.action)) {
      throw new AuditStoreError(
        AUDIT_ERROR_CODES.actionUnknown,
        `审计动作「${String(record.action)}」不在固定词表内（允许：${AUDIT_ACTION_VOCABULARY.join(
          ' / ',
        )}）`,
        { action: String(record.action), allowed: [...AUDIT_ACTION_VOCABULARY] },
      );
    }
    const action = record.action;

    const operator = (record.operator ?? this.defaultOperator).trim();
    if (operator === '') {
      throw new AuditStoreError(
        AUDIT_ERROR_CODES.recordInvalid,
        '审计行必须写明操作人：谁做的这件事，是事后追责的第一个问题',
        { batch_no: record.batch_no },
      );
    }

    const batchNo = (record.batch_no ?? '').trim();
    if (batchNo === '') {
      throw new AuditStoreError(
        AUDIT_ERROR_CODES.recordInvalid,
        '审计行必须写明批次号：没有批次号就挂不到那笔结算上',
        { action },
      );
    }

    // 凭据来源：优先用调用方给的，否则按流程动作类型推导。
    const actionKind = record.action_kind ?? AUDIT_ACTION_WORKFLOW_ACTION[action];
    const credentialSource = (
      record.credential_source ?? credentialSourceFor(actionKind)
    ).trim();
    // 白名单校验：名字不在本产品读取的环境变量里，一律拒写（值写不进去）。
    parseCredentialSource(credentialSource);

    const at = (record.at ?? this.now().toISOString()).trim();
    if (at === '' || Number.isNaN(Date.parse(at))) {
      throw new AuditStoreError(
        AUDIT_ERROR_CODES.recordInvalid,
        `审计时间「${at}」不是可解析的时间戳`,
        { at, action },
      );
    }

    const message = record.message === null || record.message === undefined
      ? null
      : this.clean(String(record.message));
    const payload =
      record.payload === null || record.payload === undefined
        ? null
        : this.clean(JSON.stringify(record.payload));
    const status = record.status === null || record.status === undefined
      ? null
      : this.clean(String(record.status));
    const errorCode = record.error_code === null || record.error_code === undefined
      ? null
      : this.clean(String(record.error_code));

    const seq = this.nextSeq();
    const recordedAt = this.now().toISOString();

    this.db
      .prepare(
        `INSERT INTO audit (
           seq, run_id, batch_no, at, kind, action, action_kind, step_id, status, error_code, message,
           operator, credential_source, recorded_at, payload
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        seq,
        record.run_id ?? null,
        batchNo,
        at,
        AUDIT_OPERATOR_ACTION_KIND,
        action,
        actionKind,
        record.step_id ?? null,
        status,
        errorCode,
        message,
        operator,
        credentialSource,
        recordedAt,
        payload,
      );

    return {
      id: this.lastInsertId(),
      seq,
      run_id: record.run_id ?? null,
      batch_no: batchNo,
      at,
      kind: AUDIT_OPERATOR_ACTION_KIND,
      action,
      action_kind: actionKind,
      step_id: record.step_id ?? null,
      status,
      error_code: errorCode,
      message,
      operator,
      credential_source: credentialSource,
      recorded_at: recordedAt,
      payload: record.payload === null || record.payload === undefined ? null : record.payload,
    };
  }

  recordSubmission(input: SubmissionAuditInput): AuditRow {
    const accepted =
      input.accepted_count === null || input.accepted_count === undefined
        ? null
        : input.accepted_count;
    const rejected =
      input.rejected_count === null || input.rejected_count === undefined
        ? null
        : input.rejected_count;
    const counts =
      accepted === null && rejected === null
        ? '受理条数未取到'
        : `受理 ${accepted ?? '未知'} 条、驳回 ${rejected ?? '未知'} 条`;
    return this.appendAudit({
      batch_no: input.batch_no,
      action: 'settlement_submitted',
      operator: input.operator,
      at: input.at ?? null,
      run_id: input.run_id ?? null,
      action_kind: AUDIT_ACTION_WORKFLOW_ACTION.settlement_submitted,
      status: 'submitted',
      message: `已幂等提交区域平台结算，回执号 ${input.receipt_no}（${counts}）`,
      payload: {
        receipt_no: input.receipt_no,
        idempotency_key: input.idempotency_key,
        catalog_version: input.catalog_version ?? null,
        accepted_count: accepted,
        rejected_count: rejected,
      },
    });
  }

  recordConfirmation(input: ConfirmationAuditInput): AuditRow {
    const scope =
      input.case_id === null || input.case_id === undefined || input.case_id === ''
        ? '本批全部待确认条目'
        : `条目 ${input.case_id}`;
    return this.appendAudit({
      batch_no: input.batch_no,
      action: 'confirmation_signed',
      operator: input.operator,
      at: input.at ?? null,
      run_id: input.run_id ?? null,
      action_kind: AUDIT_ACTION_WORKFLOW_ACTION.confirmation_signed,
      status: input.approved ? 'approved' : 'rejected',
      message: `${input.role} · ${input.operator} ${input.approved ? '确认通过' : '驳回'}（${scope}）`,
      payload: {
        role: input.role,
        approver: input.operator,
        case_id: input.case_id ?? null,
        approved: input.approved,
      },
    });
  }

  /**
   * 记一条「撤回确认」审计。
   *
   * 撤回**不删**此前的确认行——台账只增不改，撤回是**追加**一条标记，
   * 判定时以它为分界（见 `effectiveConfirmationRecords`）。所以审计里
   * 必须写清「谁撤的、撤了几条」，否则事后只剩一堆看不出所以然的
   * 「已确认」记录。
   */
  recordConfirmationWithdrawal(input: ConfirmationWithdrawalAuditInput): AuditRow {
    const count = input.withdrawn_count ?? 0;
    return this.appendAudit({
      batch_no: input.batch_no,
      action: 'confirmation_withdrawn',
      operator: input.operator,
      at: input.at ?? null,
      run_id: input.run_id ?? null,
      action_kind: AUDIT_ACTION_WORKFLOW_ACTION.confirmation_withdrawn,
      status: 'withdrawn',
      message:
        `${input.role} · ${input.operator} 撤回本批双人确认` +
        `（作废 ${count} 条已完成的确认；此前的确认记录保留在台账里，不再计入判定）`,
      payload: {
        role: input.role,
        approver: input.operator,
        withdrawn_count: count,
      },
    });
  }

  recordWritebackRetry(input: WritebackAuditInput): AuditRow {
    const attemptLabel = input.is_retry ? `第 ${input.attempt} 次重投` : `第 ${input.attempt} 次回写`;
    return this.appendAudit({
      batch_no: input.batch_no,
      action: 'ledger_writeback',
      operator: input.operator,
      at: input.at ?? null,
      run_id: input.run_id ?? null,
      action_kind: AUDIT_ACTION_WORKFLOW_ACTION.ledger_writeback,
      status: input.status,
      error_code: input.error_code ?? null,
      message:
        input.message ??
        `院内医保结算台账${attemptLabel}：${input.outcome}${
          input.error_code ? `（${input.error_code}）` : ''
        }`,
      payload: {
        attempt: input.attempt,
        is_retry: input.is_retry,
        outcome: input.outcome,
        receipt_no: input.receipt_no ?? null,
        idempotency_key: input.idempotency_key ?? null,
        error_code: input.error_code ?? null,
      },
    });
  }

  /* ---------------------------------------------------------------- *
   * 读模型
   * ---------------------------------------------------------------- */

  /**
   * 按条件读审计行。
   *
   * 排序固定为 **`at` 升序、同刻按 `id` 升序**——「筛选结果按时间有序」是
   * 硬要求：审计是给人事后顺着时间线看的，顺序乱了就没法看。
   */
  listAudit(query: AuditQuery = {}): AuditRow[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (query.batch_no !== undefined) {
      clauses.push('batch_no = ?');
      params.push(query.batch_no);
    }
    if (query.operator !== undefined) {
      clauses.push('operator = ?');
      params.push(query.operator);
    }
    if (query.action !== undefined) {
      clauses.push('action = ?');
      params.push(query.action);
    }
    if (query.action_kind !== undefined) {
      clauses.push('action_kind = ?');
      params.push(query.action_kind);
    }
    if (query.from !== undefined) {
      clauses.push('at >= ?');
      params.push(this.normalizeTime(query.from, 'from'));
    }
    if (query.to !== undefined) {
      clauses.push('at < ?');
      params.push(this.normalizeTime(query.to, 'to'));
    }
    if (query.cursor !== undefined) {
      clauses.push('id > ?');
      params.push(query.cursor);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    let sql = `SELECT * FROM audit ${where} ORDER BY at ASC, id ASC`;
    if (query.limit !== undefined) {
      if (!Number.isInteger(query.limit) || query.limit <= 0) {
        throw new AuditStoreError(
          AUDIT_ERROR_CODES.recordInvalid,
          `limit 必须是正整数，收到 ${String(query.limit)}`,
          { limit: query.limit },
        );
      }
      sql += ' LIMIT ?';
      params.push(query.limit);
    }

    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => mapAuditOperatorRow(row));
  }

  /** 某一批次、某个动作的审计行（便捷读法）。 */
  listByBatch(batch_no: string, action?: AuditAction): AuditRow[] {
    return this.listAudit(action === undefined ? { batch_no } : { batch_no, action });
  }

  /** 某个操作人的审计行（便捷读法）。 */
  listByOperator(operator: string, action?: AuditAction): AuditRow[] {
    return this.listAudit(
      action === undefined ? { operator } : { operator, action },
    );
  }

  /** 时间窗内的审计行（便捷读法；`to` 不含）。 */
  listByTimeWindow(from: string, to: string, action?: AuditAction): AuditRow[] {
    return this.listAudit(
      action === undefined ? { from, to } : { from, to, action },
    );
  }

  /* ---------------------------------------------------------------- *
   * 内部
   * ---------------------------------------------------------------- */

  /** 下一条行内序号（表内最大值 + 1；读接口一律按 `at, id` 排序，不依赖它）。 */
  private nextSeq(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM audit').get() as {
      max_seq: number | bigint;
    };
    return Number(row.max_seq) + 1;
  }

  /** 刚落库那行的行号。 */
  private lastInsertId(): number {
    const row = this.db.prepare('SELECT last_insert_rowid() AS id').get() as {
      id: number | bigint;
    };
    return Number(row.id);
  }

  /** 落库前的兜底：凭据值不进库。 */
  private clean(text: string): string {
    return redactCredentialValues(text, this.env);
  }

  /** 时间窗边界归一（统一成 ISO，字符串比较才可靠）。 */
  private normalizeTime(value: string, field: string): string {
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) {
      throw new AuditStoreError(
        AUDIT_ERROR_CODES.recordInvalid,
        `时间窗 ${field}「${value}」不是可解析的时间戳`,
        { [field]: value },
      );
    }
    return new Date(parsed).toISOString();
  }
}

/**
 * 审计行 → 结构化对象。
 *
 * 只认本模块写的 `operator_action` 行；引擎写的事件行（`run_started` 等）
 * 原样返回，但 `action` 字段留空——读审计的界面按 `action` 筛时会把它们
 * 排除掉，这正是「执行事实」与「操作事实」分开的用意。
 */
export function mapAuditOperatorRow(row: Record<string, unknown>): AuditRow {
  let payload: unknown = null;
  const rawPayload = row.payload;
  if (typeof rawPayload === 'string' && rawPayload.length > 0) {
    try {
      payload = JSON.parse(rawPayload);
    } catch {
      payload = null;
    }
  }
  const action = String(row.action ?? '');
  return {
    id: Number(row.id),
    seq: Number(row.seq),
    run_id: row.run_id === null || row.run_id === undefined ? null : String(row.run_id),
    batch_no: row.batch_no === null || row.batch_no === undefined ? null : String(row.batch_no),
    at: String(row.at),
    kind: String(row.kind),
    // 执行事件行（action 列为空）的 action 留空串——不编一个词表内的动作名
    // 冒充操作事实（否则「按 action 筛提交记录」会凭空多出没发生的结算）。
    action: isAuditAction(action) ? action : '',
    action_kind:
      row.action_kind === null || row.action_kind === undefined ? null : String(row.action_kind),
    step_id: row.step_id === null || row.step_id === undefined ? null : String(row.step_id),
    status: row.status === null || row.status === undefined ? null : String(row.status),
    error_code: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
    message: row.message === null || row.message === undefined ? null : String(row.message),
    operator: String(row.operator),
    credential_source: String(row.credential_source ?? NO_CREDENTIAL_SOURCE),
    recorded_at: String(row.recorded_at),
    payload,
  };
}

/**
 * 库里有没有任何一行含凭据**值**（自检与测试用）。
 *
 * 扫的是整库文本列，不是「审计行」——引擎写的轨迹行也算：凭据值同样不该
 * 出现在那里。
 */
export function scanDatabaseForCredentialValues(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
): { table: string; column: string; row_id: number }[] {
  const hits: { table: string; column: string; row_id: number }[] = [];
  const tables = (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>
  ).map((row) => row.name);

  for (const table of tables) {
    const columns = (
      db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string }>
    ).filter((column) => /TEXT/i.test(column.type));
    for (const column of columns) {
      // 用 `rowid` 而不是 `id`：迁移账本那张表的主键叫 `version`，没有 `id` 列。
      const rows = db
        .prepare(`SELECT rowid AS rid, ${column.name} AS value FROM ${table}`)
        .all() as Array<{ rid: number; value: unknown }>;
      for (const row of rows) {
        if (typeof row.value !== 'string') continue;
        if (containsCredentialValue(row.value, env)) {
          hits.push({ table, column: column.name, row_id: Number(row.rid) });
        }
      }
    }
  }
  return hits;
}
