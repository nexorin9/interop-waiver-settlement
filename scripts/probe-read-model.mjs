/**
 * 读模型探针：把 SQLite 里的运行态读成 JSON（也能起 HTTP 服务给 curl 用）。
 *
 * 两个用法：
 *
 * ```bash
 * # 打印批次列表 + 某一批的运行历史（JSON 出，可直接管道给 jq）
 * node scripts/probe-read-model.mjs --db data/waiver.db --batch 批次甲
 *
 * # 起读接口服务（Ctrl-C 收工），实时页与排障都用它
 * node scripts/probe-read-model.mjs --db data/waiver.db --http 8787
 * ```
 *
 * 这个脚本**只读**：它不写库、不改状态。留痕与写入永远走
 * `src/cli.ts workflow`。
 */
import { resolve } from 'node:path';

import { startApiServer } from '../src/api/http-server.ts';
import { openStoreDatabase } from '../src/store/schema.ts';
import { SqliteRunReadSource } from '../src/store/run-read-source.ts';
import { listBatchPage, listRunPage, parsePageQuery } from '../src/workflow/runs.ts';

const args = process.argv.slice(2);
const flags = new Map();
for (let i = 0; i < args.length; i += 1) {
  const token = args[i];
  if (!token.startsWith('--')) continue;
  const key = token.slice(2);
  const next = args[i + 1];
  if (next === undefined || next.startsWith('--')) flags.set(key, 'true');
  else {
    flags.set(key, next);
    i += 1;
  }
}

const dbPath = flags.get('db');
if (!dbPath) {
  process.stderr.write('参数不全：需要 --db <SQLite 文件>\n');
  process.exit(1);
}

const db = openStoreDatabase(resolve(dbPath));
const source = new SqliteRunReadSource(db);
const limit = flags.get('limit') ?? '20';
const query = parsePageQuery({ limit });

if (flags.has('http')) {
  const port = Number.parseInt(flags.get('http') === 'true' ? '8787' : flags.get('http'), 10);
  const running = await startApiServer({ source, port });
  process.stdout.write(`读接口已起：${running.url}\n`);
  process.stdout.write(`  GET ${running.url}/api/v1/batches?limit=${limit}\n`);
  process.stdout.write(`  GET ${running.url}/api/v1/batches/<批次号>/runs?limit=${limit}\n`);
  process.stdout.write('Ctrl-C 收工。\n');
  const shutdown = () => {
    running.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} else {
  const batches = listBatchPage(source, query);
  const payload = {
    db: dbPath,
    limit: query.limit,
    batches: batches.items,
    next: batches.next,
  };
  const batchNo = flags.get('batch');
  if (batchNo) {
    payload.runs = listRunPage(source, query, batchNo).items;
  }
  process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  db.close();
}
