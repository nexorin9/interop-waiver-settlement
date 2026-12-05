/**
 * 运维通道的入口：五个子命令的分发与用法说明。
 *
 * 契约：**stdout 恰好一个 JSON 文档**（成功与失败都是），失败时退出码非零，
 * stderr 另给一行中文摘要给人看。机器读 stdout，人读 stderr。
 *
 * 源产品对应实现：`github_ref/buzz/crates/buzz-cli/src/commands/workflows.rs:227-256`
 * 的 `dispatch` —— 子命令名 → 处理函数的固定映射，加一个未知子命令就走
 * 用法说明。本产品保留这个形状。
 */
import {
  cmdBatches,
  cmdExport,
  cmdRerun,
  cmdVerifyCreds,
  createOpsContext,
  type OpsContext,
} from './commands.ts';
import { cmdReplay } from './replay.ts';
import {
  OpsError,
  opsErrorDocument,
  readPayload,
  writeJson,
  type OpsArgs,
  type OpsErrorCode,
} from './protocol.ts';

/** 运维通道支持的子命令（固定词表）。 */
export const OPS_COMMANDS = [
  'batches',
  'rerun',
  'export',
  'verify-creds',
  'replay',
] as const;

export type OpsCommand = (typeof OPS_COMMANDS)[number];

/** 错误码 → 退出码。参数错是 1，执行失败是 2，没归类的是 3。 */
const EXIT_BY_CODE: Record<OpsErrorCode, number> = {
  ops_bad_request: 1,
  ops_input_invalid: 1,
  ops_credentials_incomplete: 2,
  ops_db_unavailable: 2,
  ops_batch_not_found: 2,
  ops_batch_not_settled: 2,
  ops_receipt_missing: 2,
  ops_export_failed: 2,
  ops_internal_error: 3,
};

/** 运维通道的用法说明。 */
export function opsUsage(): string {
  return [
    '用法：node src/cli.ts <子命令> [参数]',
    '',
    '运维通道（stdout 恰好一个 JSON 文档，可直接管道给 jq）：',
    '  batches      批次列表（keyset 分页）或单批详情',
    '               --db <文件>          留痕库（SQLite 单文件）',
    '               --batch-no <批次号>  只看这一批（不给则给列表）',
    '               --limit <n>          页大小（1–100，默认 20）',
    '               --before <时间> --before-id <id>  翻页游标（必须成对）',
    '               --log-dir <目录>     结构化日志目录（读每批一行运行摘要；默认 round 根 logs/）',
    '',
    '  rerun        用同一批次号、同一份批次文件再跑一次八步核对',
    '               --db <文件> --batch-no <批次号>',
    '               --catalog <文件>     互认目录快照（默认 tests/samples/catalog-snapshot.json）',
    '               --catalog-from-platform true   互认目录改从区域平台取',
    '               --authority <文件>   授权快照（经办人此刻的授权位）',
    '               --operator <人>      经办人（写进留痕）',
    '',
    '  export       导出《互认减免核对表》（CSV 与 xlsx 两版）',
    '               --out <文件.csv>     核对表输出路径（必填）',
    '               --xlsx <文件.xlsx>   同时导一份 xlsx',
    '               --input <文件>       批次文件（不给则用 --db + --batch-no 反查）',
    '               --db <文件> --batch-no <批次号>   从留痕库反查批次文件',
    '               --verdict <四态>     只导某一类结论（一致/有差异/不可判定/命中第十九条）',
    '',
    '  verify-creds 逐项报告凭据位齐不齐（只有变量名，没有值）',
    '               --scope <范围>       service（默认）/ regional_platform / his_db / his_writeback / all',
    '',
    '  replay       按同一幂等键重投（先查回执，查不到才重投；不新开批次）',
    '               --db <文件> --batch-no <批次号>',
    '               --catalog-version <版本>  一个批次有多条提交记录时指名哪一条',
    '',
    'JSON 入参（可选，命令行参数覆盖 JSON 里的同名键）：',
    '  --payload <文件|->   从文件或 stdin 读一份 JSON 对象',
    '  --payload-json <字面量>  直接给一份 JSON 对象',
    '',
    '示例：',
    '  node src/cli.ts batches --db data/waiver.db | jq \'.batches[] | select(.status=="held")\'',
    '  node src/cli.ts verify-creds --scope regional_platform',
    '  node src/cli.ts replay --db data/waiver.db --batch-no 示例批次甲',
  ].join('\n');
}

/**
 * 跑一个运维子命令。
 *
 * 成功返回 0；失败返回退出码，并把失败也写成一份 JSON 文档打到 stdout。
 */
export async function runOpsCommand(args: OpsArgs): Promise<number> {
  const command = args.command;
  let payload: Record<string, unknown> = {};
  try {
    payload = readPayload(args);
  } catch (err) {
    return fail(command, err);
  }

  const ctx: OpsContext = createOpsContext(args, payload);
  try {
    switch (command) {
      case 'batches':
        return await cmdBatches(ctx);
      case 'rerun':
        return await cmdRerun(ctx);
      case 'export':
        return await cmdExport(ctx);
      case 'verify-creds':
        return await cmdVerifyCreds(ctx);
      case 'replay':
        return await cmdReplay(ctx);
      default:
        throw new OpsError('ops_bad_request', `未知子命令：${command}`, {
          allowed: [...OPS_COMMANDS],
        });
    }
  } catch (err) {
    return fail(command, err);
  }
}

/** 失败：stdout 打 JSON 文档，stderr 打一行中文摘要。 */
function fail(command: string, err: unknown): number {
  const document = opsErrorDocument(command, err);
  writeJson(document);
  const error = document['error'] as { code: string; message: string };
  process.stderr.write(`[${error.code}] ${error.message}\n`);
  const exit = EXIT_BY_CODE[error.code as OpsErrorCode] ?? 2;
  return exit;
}
