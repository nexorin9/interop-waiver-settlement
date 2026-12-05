/**
 * 凭据来源：**只记环境变量名，不记值**。
 *
 * 审计要能回答一句事后追责的话：「这批是用哪套凭据跑的？」——记变量名
 * （`REGIONAL_PLATFORM_TOKEN`）就够回答，记值就等于把密钥抄进日志与数据库，
 * 而数据库是要被备份、被复制、被塞进工单附件的。
 *
 * 因此这里有两层：
 *
 * 1. `CREDENTIAL_ENV_VARS` —— 本产品会读的全部凭据环境变量名；
 * 2. `redactCredentialValues()` —— 写入前把任何**恰好等于凭据值**的片段
 *    从要落库的文本里抹掉。这是一道兜底闸：万一某个错误消息里不小心带了
 *    token，落库前就被挡住，而不是等到事后审计才发现。
 */

/**
 * 本产品读取的凭据环境变量名（**只有名字**）。
 *
 * 与 spec「集成面」一节一致：区域平台与院内 HIS 两套凭据，各自独立。
 */
export const CREDENTIAL_ENV_VARS = [
  'REGIONAL_PLATFORM_TOKEN',
  'HIS_TOKEN',
  'HIS_DB_HOST',
  'HIS_DB_PORT',
  'HIS_DB_USER',
  'HIS_DB_PASSWORD',
] as const;

export type CredentialEnvVar = (typeof CREDENTIAL_ENV_VARS)[number];

/**
 * 动作 → 该动作实际依赖的凭据环境变量名。
 *
 * 一句话的依据：**这个动作出站到谁那儿，就用谁的凭据**。读互认目录与提交
 * 结算走区域平台；读院内收费行走 HIS 只读账号；纯计算与归档不碰凭据。
 */
export const ACTION_CREDENTIAL_SOURCES: Record<string, readonly string[]> = {
  check_catalog: ['REGIONAL_PLATFORM_TOKEN'],
  bind_entities: ['HIS_DB_USER', 'HIS_DB_PASSWORD'],
  recompute_waiver: ['HIS_DB_HOST', 'HIS_DB_PORT', 'HIS_DB_USER', 'HIS_DB_PASSWORD'],
  classify_diffs: [],
  await_confirmation: [],
  submit_settlement: ['REGIONAL_PLATFORM_TOKEN'],
  verify_receipt: ['REGIONAL_PLATFORM_TOKEN'],
  /** 院内医保结算台账回写（出站写②）用的是院内那套令牌。 */
  writeback_ledger: ['HIS_TOKEN'],
  archive_batch: [],
};

/** 没有用到凭据时的占位（固定词表，不是自由文本）。 */
export const NO_CREDENTIAL_SOURCE = 'none';

/**
 * 取某个动作的凭据来源变量名（多个用 `+` 连接；不用凭据则返回 `none`）。
 */
export function credentialSourceFor(actionKind: string): string {
  const names = ACTION_CREDENTIAL_SOURCES[actionKind] ?? [];
  if (names.length === 0) return NO_CREDENTIAL_SOURCE;
  return names.join('+');
}

/**
 * 抹掉文本里出现的凭据**值**。
 *
 * 只抹「确实等于某个凭据值」的片段，且凭据值短于 4 个字符时不抹——
 * 否则一个两位数的口令会把正常文本搅成一团 `***`。被抹掉的片段统一替换为
 * `***`（固定串，便于事后统计「这里曾经漏过一次凭据」）。
 */
export function redactCredentialValues(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const name of CREDENTIAL_ENV_VARS) {
    const value = env[name];
    if (typeof value !== 'string' || value.length < 4) continue;
    if (!out.includes(value)) continue;
    out = out.split(value).join('***');
  }
  return out;
}

/**
 * 文本里是否含有任何凭据**值**（测试与自检用）。
 *
 * 审计与轨迹落库前应当先过一遍 `redactCredentialValues()`；这个函数用来
 * 断言「落库之后库里确实没有凭据值」。
 */
export function containsCredentialValue(text: string, env: NodeJS.ProcessEnv = process.env): boolean {
  for (const name of CREDENTIAL_ENV_VARS) {
    const value = env[name];
    if (typeof value !== 'string' || value.length < 4) continue;
    if (text.includes(value)) return true;
  }
  return false;
}
