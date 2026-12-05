/**
 * 运维通道的凭据自检与服务启动闸门。
 *
 * ## 一句话纪律
 *
 * **凭据只从环境变量读，缺了就指名缺哪个变量并拒绝启动**——不静默用默认值、
 * 不拿空串当令牌、不提供「先跑起来再说」的旁路开关。
 *
 * 为什么这么严：结算日最耗时间的一句话是「为什么提交不出去」。如果服务能
 * 在令牌缺失的情况下起来，症状会推迟到**提交那一步**才爆，那时已经有人
 * 加班到半夜了。宁可起不来，也不要起来之后到结算那一步才失败。
 *
 * 依据：`docs/interop-spec.md` 第 7 节《凭据来源与读取方式》——
 * 「凭据缺失时的启动行为：拒绝启动并指名变量」，八把凭据（除字符集外）
 * 逐条列明缺失时的行为。
 *
 * ## 两条闸门，不是一条
 *
 * | 闸门 | 管谁 | 缺了会怎样 |
 * |---|---|---|
 * | `assertServiceCredentials` | **常驻服务启动** | 全部凭据位都必须齐（与对接规范第 7 节同口径）；缺哪个指名哪个 |
 * | `assertScopeCredentials` | 单条出站动作（如 `replay` 要真的发到区域平台） | 只管这一组；别的组缺了不影响这条命令 |
 *
 * 分成两条是因为**服务与单条命令的职责不同**：服务要把八步流程整个跑起来，
 * 少一把HIS 只读账号就意味着第二十八条的院内侧口径永远算不出来；单条命令
 * （重投）只碰区域平台，院内侧配没配与它无关。
 *
 * ## 运行期还有第三种状态：降级
 *
 * 凭据**配齐了但临时取不到**（HIS 库连不上、平台 5xx），走的是**降级**，
 * 不是启动闸门：取数适配层②的纪律是「取不到只降级依赖院内侧的口径，不整批
 * 报废」。**启动期缺配置 → 拒绝启动；运行期取不到 → 降级**，这两件事不混。
 *
 * ## 没有 mock 开关
 *
 * 替身只在 `tests/` 里。产品代码里**没有**任何「跳过凭据检查」的开关：
 * 搜遍 `src/` 也不会找到 `WAIVER_ALLOW_MISSING_CREDENTIALS` 这类变量。要验
 * 证「缺凭据确实起不来」，测试就带着空环境变量去调它。
 */
import {
  HIS_BASE_URL_ENV_VAR,
  HIS_TOKEN_ENV_VAR,
} from '../outbound/his-writeback.ts';
import {
  REGIONAL_BASE_URL_ENV_VAR,
  REGIONAL_TOKEN_ENV_VAR,
} from '../adapters/regional-catalog.ts';
import { HIS_CREDENTIAL_ENV_VARS } from '../adapters/his-db.ts';

import { OpsError } from './protocol.ts';

/* ------------------------------------------------------------------ *
 * 凭据清单
 * ------------------------------------------------------------------ */

/** 凭据分组（固定词表）。 */
export const CREDENTIAL_SCOPES = [
  'regional_platform',
  'his_db',
  'his_writeback',
] as const;

export type CredentialScope = (typeof CREDENTIAL_SCOPES)[number];

/** 自检范围：`service` = 服务启动那一档（全部凭据）；某个组 = 只看这一组。 */
export type CredentialCheckScope = 'service' | 'all' | CredentialScope;

/** 一条凭据位的说明。 */
export interface CredentialSpec {
  /** 环境变量名（**只有名字**，值永远不进报告）。 */
  name: string;
  /** 归属哪一组。 */
  scope: CredentialScope;
  /** 这把凭据干什么用（给信息科看的中文说法）。 */
  label_zh: string;
  /** 缺了它，哪些动作做不成。 */
  required_for: string[];
}

/**
 * 本产品读取的全部凭据位。
 *
 * 变量名从各自的适配器模块 import 过来（**单一真源**）：适配器读哪个变量，
 * 这里就列哪个变量，两边不会各写一份而写岔。
 *
 * 与 `docs/interop-spec.md` 第 7 节的表逐条对应（字符集 `HIS_DB_CHARSET`
 * 不在其中——它有默认值，缺了不报错）。
 */
export const CREDENTIAL_SPECS: readonly CredentialSpec[] = [
  {
    name: REGIONAL_BASE_URL_ENV_VAR,
    scope: 'regional_platform',
    label_zh: '区域平台互认目录与结算提交端点基址',
    required_for: ['互认目录取数', '结算提交'],
  },
  {
    name: REGIONAL_TOKEN_ENV_VAR,
    scope: 'regional_platform',
    label_zh: '区域平台访问令牌',
    required_for: ['互认目录取数', '结算提交'],
  },
  ...HIS_CREDENTIAL_ENV_VARS.map((name) => ({
    name,
    scope: 'his_db' as const,
    label_zh: '院内 HIS 只读视图账号',
    required_for: ['院内只读视图取数（第二十八条院内侧口径）'],
  })),
  {
    name: HIS_BASE_URL_ENV_VAR,
    scope: 'his_writeback',
    label_zh: '院内医保结算台账回写端点基址',
    required_for: ['院内结算台账回写'],
  },
  {
    name: HIS_TOKEN_ENV_VAR,
    scope: 'his_writeback',
    label_zh: '院内医保结算台账回写令牌',
    required_for: ['院内结算台账回写'],
  },
];

/** 分组的中文名。 */
export const CREDENTIAL_SCOPE_LABELS_ZH: Record<CredentialScope, string> = {
  regional_platform: '区域平台（互认目录取数 + 结算提交）',
  his_db: '院内 HIS 只读视图（第二十八条院内侧口径）',
  his_writeback: '院内医保结算台账回写',
};

/* ------------------------------------------------------------------ *
 * 自检
 * ------------------------------------------------------------------ */

/** 一条凭据位的自检结果（**只有名字，没有值**）。 */
export interface CredentialItem {
  name: string;
  scope: CredentialScope;
  label_zh: string;
  /** 环境变量里有没有这个变量（非空即算有）。 */
  present: boolean;
  required_for: string[];
}

/** 一组凭据位的自检结果。 */
export interface CredentialGroupReport {
  scope: CredentialScope;
  label_zh: string;
  ok: boolean;
  missing: string[];
}

/** 自检报告。 */
export interface CredentialReport {
  /** 本次范围内有没有缺项。 */
  ok: boolean;
  /** 报告生成时刻（ISO）。 */
  checked_at: string;
  /** 本次检查的范围。 */
  scope: CredentialCheckScope;
  items: CredentialItem[];
  groups: CredentialGroupReport[];
  /** 缺项（本次范围内的）。 */
  missing: string[];
  /** 一句话结论（给经办人看）。 */
  message_zh: string;
}

/**
 * 凭据自检。
 *
 * `scope` 的语义：
 *
 * - `service`（默认）：**全部**凭据位——与对接规范第 7 节的启动闸门同口径，
 *   缺任何一把都不通过；
 * - 某个具体分组：该组内的凭据位（重投这类只碰一个端的动作用）；
 * - `all`：与 `service` 同（保留这个别名，脚本写 `--scope all` 也认）。
 *
 * 报告里**只有变量名，没有值**——这份报告是要贴到工单里的。
 */
export function checkCredentials(
  env: NodeJS.ProcessEnv = process.env,
  options: { scope?: CredentialCheckScope; now?: () => Date } = {},
): CredentialReport {
  const scope = options.scope ?? 'service';
  const now = options.now ?? (() => new Date());

  const inScope = (spec: CredentialSpec): boolean => {
    if (scope === 'all' || scope === 'service') return true;
    return spec.scope === scope;
  };

  const items: CredentialItem[] = CREDENTIAL_SPECS.filter(inScope).map((spec) => ({
    name: spec.name,
    scope: spec.scope,
    label_zh: spec.label_zh,
    present: (env[spec.name] ?? '').trim() !== '',
    required_for: [...spec.required_for],
  }));

  const missing = items.filter((item) => !item.present).map((item) => item.name);

  const groups: CredentialGroupReport[] = CREDENTIAL_SCOPES.filter((groupScope) =>
    items.some((item) => item.scope === groupScope),
  ).map((groupScope) => {
    const groupItems = items.filter((item) => item.scope === groupScope);
    const groupMissing = groupItems.filter((item) => !item.present).map((item) => item.name);
    return {
      scope: groupScope,
      label_zh: CREDENTIAL_SCOPE_LABELS_ZH[groupScope],
      ok: groupMissing.length === 0,
      missing: groupMissing,
    };
  });

  const ok = missing.length === 0;
  const message = ok
    ? '凭据齐备，可以跑结算'
    : `凭据不齐，缺 ${missing.join('、')}：请在启动环境里补上这几个环境变量`;

  return {
    ok,
    checked_at: now().toISOString(),
    scope,
    items,
    groups,
    missing,
    message_zh: message,
  };
}

/* ------------------------------------------------------------------ *
 * 启动闸门
 * ------------------------------------------------------------------ */

/**
 * 服务启动闸门：凭据不齐 → **拒绝启动**并指名缺哪个变量。
 *
 * 抛 `OpsError('ops_credentials_incomplete')`，`details.missing_env_vars`
 * 给出缺的那几把。**没有返回值形式的「软失败」**——调用方要么正常启动，
 * 要么拿到异常，不存在「起来了但可能不太对」的中间态。
 *
 * 口径与 `docs/interop-spec.md` 第 7 节一致：八把凭据（除字符集外）逐条
 * 都要有。服务装配（实时工作台①）调它。
 */
export function assertServiceCredentials(
  env: NodeJS.ProcessEnv = process.env,
  options: { now?: () => Date } = {},
): void {
  const report = checkCredentials(env, { scope: 'service', ...options });
  if (report.ok) return;
  throw new OpsError('ops_credentials_incomplete', `拒绝启动：${report.message_zh}`, {
    missing_env_vars: report.missing,
    scope: 'service',
  });
}

/**
 * 某一组凭据的闸门（只碰一个端的动作——例如 `replay` 要真的发到区域
 * 平台，缺平台令牌就得拒；院内 HIS 配没配与它无关）。
 */
export function assertScopeCredentials(
  env: NodeJS.ProcessEnv,
  scope: CredentialScope,
  options: { now?: () => Date } = {},
): void {
  const report = checkCredentials(env, { scope, ...options });
  if (report.ok) return;
  throw new OpsError('ops_credentials_incomplete', `拒绝执行：${report.message_zh}`, {
    missing_env_vars: report.missing,
    scope,
  });
}
