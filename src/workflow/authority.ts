/**
 * 流程引擎⑥：运行前 fail-closed 授权闸门。
 *
 * 一句话：**钱往外走之前，重查经办人此刻在院内医保结算系统里的授权位；
 * 查不到就拒绝**——不落库、不发送、零外发调用。
 *
 * 为什么这道闸门值得单独占一条主线：
 *
 * - 《互认减免核对流程》的最后两步是**真金白银**：把减免结算提交到区域平台，
 *   钱与医保基金就动��。前面七步算得再对，这一步发出去的请求一旦是错的，
 *   追不回来（区域平台冲正与撤回本轮不实现）。
 * - 结算日是**人不在岗也要跑**的场景：授权位是人身上的属性，会被撤、
 *   会过期、会在人休假时被顶替。批次是昨天排好的，今天跑的时候人已经
 *   没有外发权了——这时候必须重查，不能拿「入队时的授权」当成「现在的授权」。
 * - 「查不到」与「查到了但是没有」在结算场景里**必须一样处理**：都拒绝。
 *   查询报错就当成有权限，等于把网络抖动当成通行证。
 *
 * 源产品对应实现：`<工作流 crate>/src/lib.rs:135-171` 的 `check_owner_authority`
 * （注释原文：「Any lookup error denies (fail-closed): a removed owner must never
 * keep exfiltration authority because a membership read happened to fail」）、
 * `:1018-1035` 的纯判定函数 `owner_authority_allows`（`:1029`）、以及
 * `:387-402` / `:601-612` 两处 **SEC-006** 调用点（事件触发与定时触发
 * 各查一次）。另见 `schema.rs:165` 的 `requires_elevated_authority`
 * （含外发动作的定义要求 owner/admin 角色）。
 *
 * 保留的形状：
 *
 * - **纯判定函数**：授权位 → 允许/拒绝，与查询实现解耦，可逐条穷举测试；
 * - **fail-closed**：查询本身出错（抛异常、返回空、没接通道）一律拒绝；
 * - **高权限要求**：外发类动作额外要求「对外提交结算权」，缺哪一项就指名哪一项；
 * - **判定与诊断分离**：`error_code` 是固定词表里的稳定分类，`message_zh` 是
 *   给医保办看的一句话，`details` 里带结构化原因。
 *
 * 改写的地方：源侧的「角色」（owner / admin / member）换成本业务的
 * **授权位**（`waiver_review` 互认减免核对权 / `waiver_submit` 对外提交结算权）；
 * 源侧把高权限判定放在**运行创建处**（整个定义只要含外发动作，owner 就必须是
 * admin/owner），本侧同样在运行前查，但把「对外提交结算权」的最终判定**下沉到
 * 提交步之前**——这一层多查一次是刻意的：批次从入队到提交可能隔着一整个
 * 结算日，跑的过程中授权位可能已经被撤掉了。
 */
import { readFileSync } from 'node:fs';

import { WorkflowError, type ErrorCode } from './errors.ts';

/* ------------------------------------------------------------------ *
 * 固定词表
 * ------------------------------------------------------------------ */

/** 授权位词表（固定，不允许自由文本）。 */
export const AUTHORITY_BITS = ['waiver_review', 'waiver_submit'] as const;
export type AuthorityBit = (typeof AUTHORITY_BITS)[number];

/** 授权位的院内说法。 */
export const AUTHORITY_BIT_LABELS: Record<AuthorityBit, string> = {
  waiver_review: '互认减免核对权',
  waiver_submit: '对外提交结算权',
};

/** 基础授权位：任何一次核对运行都要有（没有它连核对的资格都没有）。 */
export const BASE_AUTHORITY_BIT: AuthorityBit = 'waiver_review';

/** 外发授权位：提交类步骤额外要求——这一步是钱往外走的那一步。 */
export const ELEVATED_AUTHORITY_BIT: AuthorityBit = 'waiver_submit';

/** 外发动作要求的授权位集合（基础位 + 外发位）。 */
export const ELEVATED_AUTHORITY_BITS: readonly AuthorityBit[] = [
  BASE_AUTHORITY_BIT,
  ELEVATED_AUTHORITY_BIT,
];

/** 授权状态词表（对应源侧的「是否仍是活跃成员」）。 */
export const AUTHORITY_STATUSES = ['active', 'revoked', 'unknown'] as const;
export type AuthorityStatus = (typeof AUTHORITY_STATUSES)[number];

/**
 * 拒绝原因的固定词表。
 *
 * 医保办看到的每一条拒绝都要能落在这张表里的一行上，不需要去读日志猜
 * 「到底是没权限、还是查不到、还是令牌过期了」——这三种的处置完全不同：
 * 没权限要找人授权，查不到要查接口，令牌过期要换令牌。
 */
export const AUTHORITY_DENIAL_REASONS = [
  /** 授权查询本身失败（抛异常 / 返回空 / 没接查询通道）。 */
  'authority_lookup_failed',
  /** 院内令牌已过期。 */
  'authority_token_expired',
  /** 授权已被撤销（撤权）。 */
  'authority_revoked',
  /** 查无此人（该经办人在院内结算系统里没有有效身份）。 */
  'authority_unknown_operator',
  /** 缺某一项授权位（缺哪一项会指名）。 */
  'authority_bit_missing',
] as const;
export type AuthorityDenialReason = (typeof AUTHORITY_DENIAL_REASONS)[number];

/** 拒绝原因的中文说明（界面与核对表直接用这句）。 */
export const AUTHORITY_DENIAL_LABELS: Record<AuthorityDenialReason, string> = {
  authority_lookup_failed: '授权查询未取得结果，按 fail-closed 拒绝',
  authority_token_expired: '院内授权令牌已过期',
  authority_revoked: '经办人授权已被撤销',
  authority_unknown_operator: '查不到该经办人的有效身份',
  authority_bit_missing: '缺少所需授权位',
};

/* ------------------------------------------------------------------ *
 * 授权记录与查询端口
 * ------------------------------------------------------------------ */

/**
 * 院内医保结算系统里的一条授权记录。
 *
 * 一次查询返回**此刻**的状态，不是入队时缓存的那份——这一点是本闸门的
 * 全部意义所在。
 */
export interface AuthorityRecord {
  /** 经办人标识（与结算留痕里的 operator 同一个口径）。 */
  operator: string;
  /** 授权状态：`active` 有效 / `revoked` 已撤权 / `unknown` 查无此人。 */
  status: AuthorityStatus;
  /** 持有的授权位。 */
  authorities: readonly string[];
  /** 院内授权令牌到期时间（ISO 8601）；null 表示不设到期。 */
  token_expires_at: string | null;
}

/**
 * 授权查询端口。
 *
 * 真实实现（向院内医保结算系统查经办人的当前授权位）随取数适配层②的
 * HIS 只读视图落地；本轮先用**离线替身**（快照解析器）把闸门行为守住，
 * 替身不作为最终集成面。
 */
export interface AuthorityResolver {
  /** 查经办人此刻的授权记录；查不到就抛错（由闸门按 fail-closed 拒绝）。 */
  resolve(operator: string): Promise<AuthorityRecord>;
}

/* ------------------------------------------------------------------ *
 * 判定
 * ------------------------------------------------------------------ */

/** 一次授权判定的结论。 */
export interface AuthorityDecision {
  /** 是否放行。 */
  allowed: boolean;
  /** 被查的经办人。 */
  operator: string;
  /** 本次要求的授权位。 */
  required_bits: AuthorityBit[];
  /** 经办人当前持有的授权位（按词表过滤后）。 */
  held_bits: AuthorityBit[];
  /** 缺少的授权位（逐项可指认）。 */
  missing_bits: AuthorityBit[];
  /** 拒绝原因（放行时为 null）。 */
  denial_reason: AuthorityDenialReason | null;
  /** 稳定错误码（放行时为 null；取自固定错误码词表）。 */
  error_code: ErrorCode | null;
  /** 给医保办看的一句话。 */
  message_zh: string;
  /** 判定时刻。 */
  checked_at: string;
}

function isAuthorityBit(value: string): value is AuthorityBit {
  return (AUTHORITY_BITS as readonly string[]).includes(value);
}

/**
 * 纯判定函数：授权记录 + 所需授权位 → 允许 / 拒绝。
 *
 * 与源侧 `owner_authority_allows` 同一条纪律：**不是有效身份，一律拒绝**；
 * 有效身份再看授权位够不够。判定顺序固定为
 * 「查无此人 → 已撤权 → 令牌过期 → 缺授权位」——
 * 越靠前的原因越贴近「人」的问题，越靠后越贴近「权限配置」的问题，
 * 医保办拿到提示后知道该找谁。
 *
 * 本函数**不做任何 IO**，因此可以被穷举测试：把每一种拒绝情形都造一遍，
 * 逐条断言拒绝原因与缺失授权位。
 */
export function decideAuthority(
  record: AuthorityRecord,
  requiredBits: readonly AuthorityBit[],
  now: Date = new Date(),
): AuthorityDecision {
  const required = [...requiredBits];
  const held = record.authorities.filter(isAuthorityBit);
  const base = {
    operator: record.operator,
    required_bits: required,
    held_bits: held,
    checked_at: now.toISOString(),
  };

  if (record.status === 'unknown') {
    return {
      ...base,
      allowed: false,
      missing_bits: required,
      denial_reason: 'authority_unknown_operator',
      error_code: 'owner_unauthorized',
      message_zh: `经办人「${record.operator}」在院内医保结算系统里查不到有效身份，本批拒绝提交（不落库、不发送）`,
    };
  }

  if (record.status === 'revoked') {
    return {
      ...base,
      allowed: false,
      missing_bits: required,
      denial_reason: 'authority_revoked',
      error_code: 'owner_unauthorized',
      message_zh: `经办人「${record.operator}」的授权已被撤销，本批拒绝提交（不落库、不发送）`,
    };
  }

  if (record.token_expires_at !== null) {
    const expiresAt = Date.parse(record.token_expires_at);
    if (Number.isFinite(expiresAt) && expiresAt <= now.getTime()) {
      return {
        ...base,
        allowed: false,
        missing_bits: required,
        denial_reason: 'authority_token_expired',
        error_code: 'credentials_expired',
        message_zh: `经办人「${record.operator}」的院内授权令牌已于 ${record.token_expires_at} 过期，本批拒绝提交（不落库、不发送）`,
      };
    }
  }

  const missing = required.filter((bit) => !held.includes(bit));
  if (missing.length > 0) {
    const names = missing.map((bit) => `${AUTHORITY_BIT_LABELS[bit]}（${bit}）`).join('、');
    return {
      ...base,
      allowed: false,
      missing_bits: missing,
      denial_reason: 'authority_bit_missing',
      error_code: 'owner_unauthorized',
      message_zh: `经办人「${record.operator}」缺少授权位：${names}，本批拒绝提交（不落库、不发送）`,
    };
  }

  return {
    ...base,
    allowed: true,
    missing_bits: [],
    denial_reason: null,
    error_code: null,
    message_zh: `经办人「${record.operator}」授权齐备（${required
      .map((bit) => AUTHORITY_BIT_LABELS[bit])
      .join('、')}）`,
  };
}

/**
 * 授权查询失败时的判定（fail-closed）。
 *
 * 源侧把「查询出错」与「没有权限」都归到同一个 Unauthorized，本产品沿用
 * 这条分界线：稳定码都是 `owner_unauthorized`，但 `denial_reason` 会把
 * 「查不到」与「没权限」分开——两者的处置完全不同（前者查接口，后者找人授权）。
 */
export function authorityLookupFailed(
  operator: string,
  requiredBits: readonly AuthorityBit[],
  cause: unknown,
  now: Date = new Date(),
): AuthorityDecision {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return {
    operator,
    required_bits: [...requiredBits],
    held_bits: [],
    missing_bits: [...requiredBits],
    allowed: false,
    denial_reason: 'authority_lookup_failed',
    error_code: 'owner_unauthorized',
    message_zh: `授权查询失败（${detail}），按 fail-closed 拒绝本批（不落库、不发送）`,
    checked_at: now.toISOString(),
  };
}

/* ------------------------------------------------------------------ *
 * 闸门
 * ------------------------------------------------------------------ */

export interface AuthorityGateOptions {
  /** 授权查询端口；null = 未接入授权查询通道（提交步一律拒绝）。 */
  resolver?: AuthorityResolver | null;
  /** 时间源（测试可注入固定时钟）。 */
  now?: () => Date;
}

export interface AuthorityGateStats {
  /** 判定次数。 */
  checked: number;
  /** 放行次数。 */
  granted: number;
  /** 拒绝次数。 */
  denied: number;
}

/**
 * 授权闸门。
 *
 * 只有一件��：`check()` —— 拿经办人此刻的授权位去判，**永不抛错**。
 * 抛错一律变成拒绝（fail-closed）。闸门不持有任何状态，因此可以被两个
 * 调用点共用（运行前的预检、提交步前的硬闸）。
 */
export class AuthorityGate {
  private readonly resolver: AuthorityResolver | null;
  private readonly now: () => Date;
  private checked = 0;
  private granted = 0;
  private denied = 0;

  constructor(options: AuthorityGateOptions = {}) {
    this.resolver = options.resolver ?? null;
    this.now = options.now ?? (() => new Date());
  }

  /** 是否接了授权查询通道（没接时运行前预检跳过，提交步硬闸照常拒绝）。 */
  get configured(): boolean {
    return this.resolver !== null;
  }

  /**
   * 判定一次授权。
   *
   * - 查询出错 / 返回空 / 没接通道 → 拒绝（fail-closed）；
   * - 查到了但授权位不够 → 拒绝，并指名缺哪一项。
   */
  async check(input: {
    operator: string;
    required_bits: readonly AuthorityBit[];
  }): Promise<AuthorityDecision> {
    this.checked += 1;
    const now = this.now();

    if (!this.resolver) {
      this.denied += 1;
      return authorityLookupFailed(
        input.operator,
        input.required_bits,
        new Error('未接入院内授权查询通道'),
        now,
      );
    }

    let record: AuthorityRecord;
    try {
      record = await this.resolver.resolve(input.operator);
    } catch (err) {
      this.denied += 1;
      return authorityLookupFailed(input.operator, input.required_bits, err, now);
    }

    if (!record || typeof record !== 'object') {
      this.denied += 1;
      return authorityLookupFailed(
        input.operator,
        input.required_bits,
        new Error('授权查询返回了空结果'),
        now,
      );
    }

    const decision = decideAuthority(record, input.required_bits, now);
    if (decision.allowed) this.granted += 1;
    else this.denied += 1;
    return decision;
  }

  /**
   * 判定一次授权，拒绝就抛错（供处理器内部做第二道闸时使用）。
   *
   * 抛出的 `WorkflowError` 带固定错误码与结构化 `details`，引擎会把它
   * 归到该步的失败结局上。
   */
  async assertAuthorized(input: {
    operator: string;
    required_bits: readonly AuthorityBit[];
  }): Promise<AuthorityDecision> {
    const decision = await this.check(input);
    if (!decision.allowed) {
      throw new WorkflowError(
        decision.error_code ?? 'owner_unauthorized',
        decision.message_zh,
        {
          operator: decision.operator,
          denial_reason: decision.denial_reason,
          missing_bits: decision.missing_bits,
          required_bits: decision.required_bits,
        },
      );
    }
    return decision;
  }

  /** 闸门统计（查了几次、放行几次、拒绝几次）。 */
  stats(): AuthorityGateStats {
    return { checked: this.checked, granted: this.granted, denied: this.denied };
  }
}

/** 把判定结论写成一句话（界面与 CLI 直接用）。 */
export function describeAuthorityDecision(decision: AuthorityDecision): string {
  if (decision.allowed) return decision.message_zh;
  const reason = decision.denial_reason
    ? AUTHORITY_DENIAL_LABELS[decision.denial_reason]
    : '授权未通过';
  return `${reason}：${decision.message_zh}`;
}

/* ------------------------------------------------------------------ *
 * 离线替身：授权快照
 * ------------------------------------------------------------------ */

/**
 * 授权快照（离线替身的数据形态）。
 *
 * 字段与院内医保结算系统的授权视图一一对应，替身与真实查询的差别只在
 * 「数据从哪来」：替身从本地 JSON 读，真实实现从 HIS 只读视图查。
 */
export interface AuthoritySnapshot {
  /** 经办人标识。 */
  operator: string;
  /** 授权状态。 */
  status: AuthorityStatus;
  /** 持有的授权位。 */
  authorities: string[];
  /** 院内授权令牌到期时间（ISO 8601）；null 表示不设到期。 */
  token_expires_at: string | null;
}

/**
 * 快照解析器（**离线替身**，不是最终集成面）。
 *
 * 用途：院内授权查询接口落地之前，运维通道仍能把闸门跑起来、把三条拒绝
 * 路径演练一遍。真实实现（向院内医保结算系统查当前授权位）随取数适配层②
 * 的 HIS 只读视图落地，届时只需换掉本解析器，闸门本身不动。
 */
export function createSnapshotAuthorityResolver(snapshot: AuthoritySnapshot): AuthorityResolver {
  return {
    async resolve(operator: string): Promise<AuthorityRecord> {
      if (snapshot.operator !== operator) {
        // 查无此人：**不**返回空数组式的「空授权」，而是明确报「查不到」，
        // 让闸门按 `authority_unknown_operator` 拒绝。
        return {
          operator,
          status: 'unknown',
          authorities: [],
          token_expires_at: null,
        };
      }
      return {
        operator: snapshot.operator,
        status: snapshot.status,
        authorities: snapshot.authorities,
        token_expires_at: snapshot.token_expires_at,
      };
    },
  };
}

/** 从 JSON 文件读一份授权快照（运维通道用）。 */
export function loadAuthoritySnapshot(path: string): AuthoritySnapshot {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<AuthoritySnapshot>;
  if (typeof raw.operator !== 'string' || raw.operator.trim() === '') {
    throw new Error(`授权快照不合法（${path}）：缺 operator`);
  }
  if (!AUTHORITY_STATUSES.includes(raw.status as AuthorityStatus)) {
    throw new Error(
      `授权快照不合法（${path}）：status 必须是 ${AUTHORITY_STATUSES.join(' / ')}`,
    );
  }
  return {
    operator: raw.operator,
    status: raw.status as AuthorityStatus,
    authorities: Array.isArray(raw.authorities) ? raw.authorities : [],
    token_expires_at: typeof raw.token_expires_at === 'string' ? raw.token_expires_at : null,
  };
}
