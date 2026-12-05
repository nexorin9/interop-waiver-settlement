#!/usr/bin/env node
/**
 * `npm start` 的入口：起常驻工作台。
 *
 * 这是**交付面**的启动命令，不是运维命令。运维命令在 `src/cli.ts`。
 *
 * 起完之后：
 *
 * - 浏览器打开提示里的地址，就是实时工作台；
 * - 批次文件投进投递目录，服务自动接手跑完八步；
 * - 页面上批次列表与步骤轨迹**自己变**，不用刷新；
 * - Ctrl-C 收尾（先把 SSE 连接收干净，再关库）。
 *
 * 凭据不齐时**拒绝启动**并指名缺哪个环境变量——起不来的东西早说，
 * 比跑到提交那一步才失败强（那时已经有人加班到半夜）。
 */
import { parseArgs } from '../ops/protocol.ts';
import { RuntimeConfigError } from '../runtime.ts';
import { startWorkbench } from './workbench.ts';

/** 端口从环境变量读（部署时不用改代码）。 */
const DEFAULT_PORT = Number.parseInt(process.env.WAIVER_PORT ?? '8787', 10);

function usage(): string {
  return [
    '用法：npm start -- [参数]',
    '',
    '参数：',
    '  --port <端口>     监听端口（默认 8787，或环境变量 WAIVER_PORT）',
    '  --host <地址>     监听地址（默认 127.0.0.1；内网对外请交给反向代理）',
    '  --root <目录>     项目根（默认当前目录）',
    '  --db <文件>       留痕库（SQLite 单文件；不给则只在内存里留痕）',
    '  --catalog <文件>  互认目录快照（默认 tests/samples/catalog-snapshot.json）',
    '  --inbox <目录>    投递目录（默认取流程定义里的 inbox/waiver）',
    '  --operator <人>   经办人（写进留痕；也可用环境变量 WAIVER_OPERATOR）',
    '  --authority <文件>  授权快照（经办人此刻的授权位；不给则提交步的授权闸门一律拒绝）',
    '  --his true        启用院内侧取数（HIS 只读视图；凭据从环境变量读）',
    '  --log-dir <目录>  结构化日志落盘目录（默认 round 根 logs/）',
    '',
    '凭据（全部来自环境变量，缺任一项即拒绝启动并指名）：',
    '  REGIONAL_PLATFORM_BASE_URL / REGIONAL_PLATFORM_TOKEN',
    '  HIS_DB_HOST / HIS_DB_PORT / HIS_DB_USER / HIS_DB_PASSWORD',
    '  HIS_BASE_URL / HIS_TOKEN',
  ].join('\n');
}

async function main(): Promise<number> {
  // `parseArgs` 把第一个词当子命令名；这里补一个占位子命令，让后面的
  // `--port 8799` 之类都落到 flags 里（否则第一个参数会被吃掉当命令名）。
  const { flags } = parseArgs(['serve', ...process.argv.slice(2)]);

  if (flags.has('help')) {
    process.stdout.write(usage() + '\n');
    return 0;
  }

  const portFlag = flags.get('port');
  const port = portFlag !== undefined ? Number.parseInt(portFlag, 10) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    process.stderr.write(`端口不合法：${portFlag}\n`);
    return 2;
  }

  try {
    const workbench = await startWorkbench({
      root: flags.get('root') ?? '.',
      port,
      host: flags.get('host'),
      dbPath: flags.get('db') ?? null,
      catalogPath: flags.get('catalog'),
      inboxOverride: flags.get('inbox') ?? null,
      operator: flags.get('operator'),
      authorityPath: flags.get('authority') ?? null,
      hisEnabled: flags.get('his') === 'true',
      logDir: flags.get('log-dir') ?? null,
    });

    const inbox = workbench.runtime.definition.trigger.inbox ?? 'inbox/waiver';
    process.stdout.write(
      [
        '互认减免结算 · 实时工作台已启动',
        `  打开地址：${workbench.url}/`,
        `  投递目录：${inbox}/（批次文件落稳即自动接手）`,
        `  留痕方式：${workbench.runtime.db === null ? '内存（进程退出即失忆）' : 'SQLite 单文件'}`,
        `  经办人：${workbench.runtime.operator}`,
        '  收尾：Ctrl-C',
        '',
      ].join('\n'),
    );

    await new Promise<void>((resolveStop) => {
      const stop = () => {
        void workbench.close().then(
          () => resolveStop(),
          () => resolveStop(),
        );
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    });
    return 0;
  } catch (err) {
    if (err instanceof RuntimeConfigError) {
      process.stderr.write(`${err.message}\n`);
      return 2;
    }
    const failure = err as { code?: string; message?: string };
    process.stderr.write(`工作台起不来：${failure.message ?? String(err)}\n`);
    if (failure.code) process.stderr.write(`（错误码 ${failure.code}）\n`);
    return 2;
  }
}

process.exitCode = await main();
