/**
 * 运维通道的协议层：JSON 进 / JSON 出 + 固定错误码词表。
 *
 * ## 这一层是什么
 *
 * 交付面是常驻服务 + 实时页；这一层是**排障通道**——结算日医保办在群里问
 * 「这批到底判成什么、依据哪一条、卡在谁那儿」，信息科要能在自己电脑上
 * 敲一条命令把答案打出来，不用登服务、不用开页面。
 *
 * 通道的契约只有一条：**stdout 恰好是一个 JSON 文档**。
 *
 * - 输出能被 `jq` 直接管道接住：
 *   `node src/cli.ts batches --db data/waiver.db | jq '.batches[] | select(.status=="held")'`；
 * - 失败**也是** JSON（`{"ok":false,"error":{...}}`），退出码非零。失败不吐
 *   半截文本——半截 JSON 比没有 JSON 更难用，管道接住的人还得自己判断截断；
 * - 入参**也是** JSON：`--payload <文件|->`（`-` 读 stdin）或
 *   `--payload-json '<字面量>'`，命令行参数覆盖 JSON 里的同名键。
 *
 * 源产品对应实现：`github_ref/buzz/crates/buzz-cli/src/commands/workflows.rs:13-224`
 * ——每个子命令只做一件事，然后把结果 `println!("{json}")` 打出来（`:33`、`:54`、
 * `:77`、`:114`、`:147`、`:197`、`:223`）；`read_or_stdin` 让参数既能来自文件
 * 也能来自管道（`:104`）。本产品保留这个形状：机器接得住，人也读得懂。
 */
import { readFileSync } from 'node:fs';

/* ------------------------------------------------------------------ *
 * 固定错误码词表
 * ------------------------------------------------------------------ */

/**
 * 运维通道的固定错误码词表。
 *
 * 与流程引擎的 `src/workflow/errors.ts` **分开**：引擎的码说明「这一步为什么
 * 没跑成」，运维通道的码说明「这条命令为什么没跑成」。两套码混在一处，排障
 * 时会分不清「批次挂起了」还是「命令参数写错了」。
 *
 * 词表外的码一律不许出现——运维通道的失败也是固定词表，脚本据此分支。
 */
export const OPS_ERROR_CODES = [
  /** 参数不全或参数不合法。 */
  'ops_bad_request',
  /** JSON 入参不是合法对象。 */
  'ops_input_invalid',
  /** 凭据不齐（details.missing_env_vars 指名缺哪个变量）。 */
  'ops_credentials_incomplete',
  /** 留痕库起不来（迁移冲突、文件不可写等）。 */
  'ops_db_unavailable',
  /** 批次不存在。 */
  'ops_batch_not_found',
  /** 这批还没提交过，没有可重投的幂等键。 */
  'ops_batch_not_settled',
  /** 查不到回执。 */
  'ops_receipt_missing',
  /** 导出失败。 */
  'ops_export_failed',
  /** 归不到上列任何一类的失败（兜底；不允许自由文本状态）。 */
  'ops_internal_error',
] as const;

export type OpsErrorCode = (typeof OPS_ERROR_CODES)[number];

/** 运维通道的错误：固定码 + 一句中文 + 结构化上下文。 */
export class OpsError extends Error {
  readonly code: OpsErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: OpsErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'OpsError';
    this.code = code;
    this.details = details;
  }
}

/* ------------------------------------------------------------------ *
 * 参数
 * ------------------------------------------------------------------ */

/** 解析好的命令行参数。 */
export interface OpsArgs {
  /** 子命令名。 */
  command: string;
  /** `--key value` 与 `--key`（无值时记为 `true`）。 */
  flags: Map<string, string>;
}

/**
 * 解析命令行参数。
 *
 * `--key value` 与 `--key`（无值，记为 `true`）都认；`--key=value` 也认。
 * 非 `--` 开头的词一律忽略（位置参数在这套通道里没有意义）。
 */
export function parseArgs(argv: string[]): OpsArgs {
  const [command = 'help', ...rest] = argv;
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('--')) continue;
    const body = token.slice(2);
    const eq = body.indexOf('=');
    if (eq >= 0) {
      flags.set(body.slice(0, eq), body.slice(eq + 1));
      continue;
    }
    const next = rest[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags.set(body, 'true');
    } else {
      flags.set(body, next);
      i += 1;
    }
  }
  return { command, flags };
}

/**
 * 取一个参数：**命令行优先于 JSON 入参**。
 *
 * 顺序反过来（JSON 覆盖命令行）会让「先写好一份 JSON 配置，再临时改一个
 * 路径」这种最常见的用法失效——临时改动必须压得住配置文件。
 */
export function paramString(
  args: OpsArgs,
  payload: Record<string, unknown>,
  key: string,
): string | undefined {
  const fromFlag = args.flags.get(key);
  if (fromFlag !== undefined) return fromFlag;
  const value = payload[key];
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

/** 取一个必填参数；缺了就报 `ops_bad_request` 并指名参数名。 */
export function requireParam(
  args: OpsArgs,
  payload: Record<string, unknown>,
  key: string,
): string {
  const value = paramString(args, payload, key);
  if (value === undefined || value.trim() === '') {
    throw new OpsError('ops_bad_request', `参数不全：缺少 ${key}`, { missing_param: key });
  }
  return value;
}

/* ------------------------------------------------------------------ *
 * JSON 进
 * ------------------------------------------------------------------ */

/**
 * 读 JSON 入参。
 *
 * 两个来源：`--payload-json`（字面量）与 `--payload <文件|->`（`-` 读
 * stdin）。都没给时返回空对象——大部分子命令的参数都能从命令行拿，JSON
 * 入参是给「一整份配置」用的。
 *
 * 解析失败或不是对象一律报 `ops_input_invalid` 并指名来源：入参写错时，最
 * 费时间的就是不知道错在哪个文件。
 */
export function readPayload(args: OpsArgs): Record<string, unknown> {
  const inline = args.flags.get('payload-json');
  const path = args.flags.get('payload');
  let text: string | null = null;
  let source = '';

  if (inline !== undefined) {
    text = inline;
    source = '--payload-json';
  } else if (path !== undefined) {
    source = path === '-' ? 'stdin' : path;
    text = path === '-' ? readStdin() : readFileSafe(path);
  }
  if (text === null) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new OpsError(
      'ops_input_invalid',
      `JSON 入参解析不了（来源 ${source}）：${(err as Error).message}`,
      { source },
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new OpsError('ops_input_invalid', `JSON 入参必须是一个对象（来源 ${source}）`, { source });
  }
  return parsed as Record<string, unknown>;
}

/** 读 stdin（只在 `--payload -` 时才读，不会挂住交互式终端）。 */
function readStdin(): string {
  try {
    return readFileSync(0, 'utf8');
  } catch (err) {
    throw new OpsError('ops_input_invalid', `读 stdin 失败：${(err as Error).message}`, {
      source: 'stdin',
    });
  }
}

/** 读文件；读不到就报 `ops_input_invalid` 并指名路径。 */
function readFileSafe(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    throw new OpsError('ops_input_invalid', `JSON 入参文件读不了（${path}）：${(err as Error).message}`, {
      source: path,
    });
  }
}

/* ------------------------------------------------------------------ *
 * JSON 出
 * ------------------------------------------------------------------ */

/**
 * 打一个 JSON 文档到 stdout。
 *
 * 只打**一个**文档：运维通道的 stdout 是给人看、也给 `jq` 用的，混进任何
 * 一行提示文字都会让管道接不住。
 */
export function writeJson(payload: unknown): void {
  process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
}

/**
 * 失败时的 JSON 文档。
 *
 * 形状固定：`{"ok":false,"command":...,"error":{"code","message","details"}}`。
 * 未知异常归到 `ops_internal_error`——错误文本里不放内部堆栈（堆栈是给开发
 * 看的，运维通道的读者是信息科）。
 */
export function opsErrorDocument(command: string, err: unknown): Record<string, unknown> {
  if (err instanceof OpsError) {
    return {
      ok: false,
      command,
      error: { code: err.code, message: err.message, details: err.details },
    };
  }
  return {
    ok: false,
    command,
    error: {
      code: 'ops_internal_error',
      message: err instanceof Error ? err.message : String(err),
      details: {},
    },
  };
}
