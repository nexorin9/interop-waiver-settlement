/**
 * 真实协议探针：院内医保结算台账回写（出站写②）。
 *
 * 单测里的假客户端证明的是「纪律」（幂等键在不在、重试换不换键、失败会不会
 * 回滚），**证明不了「协议真的通」**。本探针用**真实的 fetch 客户端**打一个
 * 本地起的院内台账替身，验四件事：
 *
 * 1. **200**：请求真的带上了 `Authorization: Bearer` 与 `Idempotency-Key`，
 *    报文顶层四个字段齐备，院内回的 `ack` 被正确解析；
 * 2. **401**：令牌失效 → 一次都不重试，报固定码 `his_credentials_expired`，
 *    且**主提交状态仍是 `submitted`**（不回滚）；
 * 3. **500**：退避重试，每次的幂等键与报文**逐字节相同**；
 * 4. **连不上**：连接失败 → 置 `pending_writeback`，主提交同样不受影响。
 *
 * 替身只在**本脚本**里（127.0.0.1 的本地 HTTP 服务），产品代码不认它；
 * 凭据仍然从环境变量读（`HIS_BASE_URL` / `HIS_TOKEN`），脚本只是把这两个
 * 变量指向本地替身。
 *
 * 跑法：`node scripts/probe-his-writeback.mts`
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  createHisFetchPostClient,
  decideWritebackDisposition,
  writebackWaiverBatch,
  type HisWritebackSummary,
} from '../src/outbound/his-writeback.ts';

/** 替身收到的请求（用于断言请求头与报文）。 */
interface Received {
  method: string;
  url: string;
  authorization: string | undefined;
  idempotencyKey: string | undefined;
  body: string;
}

const received: Received[] = [];

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let text = '';
    req.on('data', (chunk) => {
      text += String(chunk);
    });
    req.on('end', () => resolve(text));
  });
}

/** 起一个院内台账替身：按路径前缀决定回什么。 */
function startStandin(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req);
    received.push({
      method: req.method ?? '',
      url: req.url ?? '',
      authorization: req.headers.authorization,
      idempotencyKey: req.headers['idempotency-key'] as string | undefined,
      body,
    });

    if (req.url?.includes('/unauthorized')) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'token_expired' }));
      return;
    }
    if (req.url?.includes('/broken')) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'ledger_unavailable' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ack: 'ok', ledger_no: 'LEDGER-PROBE-0001', written_count: 2 }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve({
        port: address.port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

const SUMMARY: HisWritebackSummary = {
  item_count: 2,
  consistent_count: 1,
  difference_count: 1,
  undetermined_count: 0,
  refuse_count: 0,
  total_amount: '440.00',
  waiver_amount_total: '220.00',
  payable_amount_total: '220.00',
};

const BATCH_NO = 'PROBE-BATCH-0001';
const CATALOG_VERSION = 'CAT-PROBE-A';
const IDEMPOTENCY_KEY = `${BATCH_NO}-${CATALOG_VERSION}`;
const TOKEN = 'probe-his-token-0123456789';

const lines: string[] = [];
function log(line: string): void {
  lines.push(line);
  console.log(line);
}

async function main(): Promise<void> {
  const standin = await startStandin();
  const baseUrl = `http://127.0.0.1:${standin.port}`;
  const env = {
    HIS_BASE_URL: baseUrl,
    HIS_TOKEN: TOKEN,
  } as NodeJS.ProcessEnv;

  const common = {
    batch_no: BATCH_NO,
    catalog_version: CATALOG_VERSION,
    receipt_no: `${BATCH_NO}-0001`,
    idempotency_key: IDEMPOTENCY_KEY,
    summary: SUMMARY,
    env,
    backoff_ms: 1,
  };

  try {
    // ① 200：正常回写。
    received.length = 0;
    const ok = await writebackWaiverBatch({
      ...common,
      client: createHisFetchPostClient(),
    });
    const first = received[0];
    log(`[200] outcome=${ok.outcome} status=${ok.writeback_status} attempts=${ok.attempts}`);
    log(`[200] path=${first?.url}`);
    log(`[200] authorization=${first?.authorization}`);
    log(`[200] idempotency-key=${first?.idempotencyKey}`);
    log(`[200] body=${first?.body}`);
    log(`[200] ack=${JSON.stringify(ok.ack)}`);

    // ② 401：令牌失效。
    received.length = 0;
    const unauthorized = await writebackWaiverBatch({
      ...common,
      client: createHisFetchPostClient(),
      // 端点换到 401 分支：同一个基址，靠路径区分。
      idempotency_key: `${BATCH_NO}-CAT-PROBE-A`,
      env,
      credentials: {
        endpoint: { base_url: `${baseUrl}/api/v1/settlement/waiver-batches/unauthorized`, scheme: 'http', host: '127.0.0.1', path_prefix: '' },
        token: TOKEN,
        source_env_vars: ['HIS_BASE_URL', 'HIS_TOKEN'],
      },
    });
    const disposition = decideWritebackDisposition(unauthorized);
    log(`[401] outcome=${unauthorized.outcome} code=${unauthorized.error_code} attempts=${unauthorized.attempts}`);
    log(`[401] writeback_status=${unauthorized.writeback_status} main_submission_state=${unauthorized.main_submission_state}`);
    log(`[401] disposition.batch_state=${disposition.batch_state} needs_retry=${disposition.needs_retry}`);

    // ③ 500：退避重试，幂等键与报文逐字节相同。
    received.length = 0;
    const failing = await writebackWaiverBatch({
      ...common,
      client: createHisFetchPostClient(),
      credentials: {
        endpoint: { base_url: `${baseUrl}/api/v1/settlement/waiver-batches/broken`, scheme: 'http', host: '127.0.0.1', path_prefix: '' },
        token: TOKEN,
        source_env_vars: ['HIS_BASE_URL', 'HIS_TOKEN'],
      },
    });
    const keys = new Set(received.map((r) => r.idempotencyKey));
    const bodies = new Set(received.map((r) => r.body));
    log(`[500] outcome=${failing.outcome} code=${failing.error_code} attempts=${failing.attempts}`);
    log(`[500] writeback_status=${failing.writeback_status} main_submission_state=${failing.main_submission_state}`);
    log(`[500] 幂等键集合数=${keys.size} 报文集合数=${bodies.size}`);

    // ④ 连不上：端点指向一个没人监听的端口。
    received.length = 0;
    const unreachable = await writebackWaiverBatch({
      ...common,
      client: createHisFetchPostClient(),
      env: { HIS_BASE_URL: 'http://127.0.0.1:1', HIS_TOKEN: TOKEN },
      max_attempts: 2,
    });
    log(`[down] outcome=${unreachable.outcome} code=${unreachable.error_code} attempts=${unreachable.attempts}`);
    log(`[down] writeback_status=${unreachable.writeback_status} main_submission_state=${unreachable.main_submission_state}`);

    // 汇总断言（不通过即非零退出）。
    const problems: string[] = [];
    if (ok.outcome !== 'written' || ok.writeback_status !== 'written') problems.push('200 未判为已写入');
    if (first?.authorization !== `Bearer ${TOKEN}`) problems.push('请求头缺 Bearer 令牌');
    if (first?.idempotencyKey !== IDEMPOTENCY_KEY) problems.push('请求头缺幂等键');
    if (!first?.url.endsWith('/api/v1/settlement/waiver-batches')) problems.push('回写路径不对');
    if (unauthorized.attempts !== 1) problems.push('401 竟然重试了');
    if (unauthorized.error_code !== 'his_credentials_expired') problems.push('401 错误码不对');
    if (unauthorized.main_submission_state !== 'submitted') problems.push('401 后主提交状态被改了');
    if (failing.attempts !== 3) problems.push('500 重试次数不对');
    if (keys.size !== 1 || bodies.size !== 1) problems.push('500 重试时幂等键或报文变了');
    if (unreachable.writeback_status !== 'pending_writeback') problems.push('连不上时未置 pending_writeback');
    if (unreachable.main_submission_state !== 'submitted') problems.push('连不上时主提交状态被改了');

    if (problems.length > 0) {
      console.error(`探针不通过：\n- ${problems.join('\n- ')}`);
      process.exitCode = 2;
      return;
    }
    console.log('\n探针通过：真实 fetch 客户端 + 本地院内台账替身，四种结局均按规格处置。');
  } finally {
    await standin.close();
  }
}

await main();
