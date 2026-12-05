/**
 * 区域平台减免结算提交探针：把「真实 HTTP POST」这条路径真跑一遍。
 *
 * 单测里的 POST 客户端是替身（只在 tests/ 里出现）；这个探针起一个**本地
 * 区域平台替身**（127.0.0.1），用**真实 `fetch` 客户端**去提交，验证四件事：
 *
 * 1. **真实协议能通**：路径、方法、`Authorization: Bearer`、`Idempotency-Key`
 *    与报文字段都按对接规范发出去，平台侧收得下；
 * 2. **幂等键真的进了请求头**（且重试时一个字符都不换）——这是「同一批次
 *    重投只产生一笔结算」在传输层唯一能生效的地方；
 * 3. **真实 401 / 500 的处置**：401 一次都不重试；500 退避重试且**幂等键
 *    与报文逐字节不变**；
 * 4. **真实畸形回执的处置**：报固定错误码并整批挂起，**不静默改数**。
 *
 * ```bash
 * node scripts/probe-regional-submit.mts
 * ```
 *
 * 本地替身**只是探针**，不是产品的最终集成面——产品的集成面是区域平台
 * 真实的 `POST /api/v1/interop/waiver-settlements`，凭据从环境变量读
 * （`REGIONAL_PLATFORM_BASE_URL` / `REGIONAL_PLATFORM_TOKEN`）。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import {
  REGIONAL_SETTLEMENT_PATH,
  createFetchPostClient,
  submitWaiverSettlement,
  type RegionalSubmitResult,
} from '../src/outbound/regional-submit.ts';

const TOKEN = 'probe-submit-token-xyz789';
const BATCH_NO = 'PROBE-BATCH-0001';
const CATALOG_VERSION = 'CAT-PROBE-A';
const IDEMPOTENCY_KEY = `${BATCH_NO}-${CATALOG_VERSION}`;

/** 平台替身收到的一次请求。 */
interface StubHit {
  method: string;
  url: string;
  authorization: string;
  idempotency_key: string;
  content_type: string;
  body: string;
}

/** 平台替身的行为（按次序给不同响应）。 */
type StubPlan = {
  status: number;
  body: string;
}[];

/** 起一个本地平台替身。 */
function startPlatformStub(plan: StubPlan): Promise<{
  url: string;
  hits: StubHit[];
  close: () => Promise<void>;
}> {
  const hits: StubHit[] = [];
  let index = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      hits.push({
        method: req.method ?? '',
        url: req.url ?? '',
        authorization: req.headers['authorization'] ?? '',
        idempotency_key: req.headers['idempotency-key'] ?? '',
        content_type: req.headers['content-type'] ?? '',
        body,
      });
      const step = plan[Math.min(index, plan.length - 1)];
      index += 1;
      res.writeHead(step.status, { 'content-type': 'application/json' });
      res.end(step.body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        hits,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

const SAMPLE_ITEMS = [
  {
    case_id: 'PROBE-CASE-0001',
    institution_code: 'H000000000000010',
    project_code: 'PRJ-LAB-URATE',
    patient_ref: '脱敏居民-001',
    original_amount: '220.00',
    waiver_amount: '220.00',
    payable_amount: '0.00',
    basis_clause: '第十九条、第二十八条',
  },
];

const BASE_OPTIONS = {
  batch_no: BATCH_NO,
  catalog_version: CATALOG_VERSION,
  idempotency_key: IDEMPOTENCY_KEY,
  items: SAMPLE_ITEMS,
  backoff_ms: 0,
  sleep: async () => {},
};

const report: Record<string, unknown> = {};
const client = createFetchPostClient();

/* ① 真实 200：提交被受理，回执解析成功 -------------------------------- */
{
  const stub = await startPlatformStub([
    {
      status: 200,
      body: JSON.stringify({
        receipt_no: `${BATCH_NO}-0001`,
        batch_no: BATCH_NO,
        idempotency_key: IDEMPOTENCY_KEY,
        accepted_count: 1,
        rejected: [],
      }),
    },
  ]);
  const result: RegionalSubmitResult = await submitWaiverSettlement({
    ...BASE_OPTIONS,
    client,
    env: { REGIONAL_PLATFORM_BASE_URL: stub.url, REGIONAL_PLATFORM_TOKEN: TOKEN },
  });
  report['①真实200'] = {
    outcome: result.outcome,
    error_code: result.error_code,
    attempts: result.attempts,
    receipt_no: result.receipt?.receipt_no ?? null,
    accepted_count: result.receipt?.accepted_count ?? null,
    请求路径: stub.hits[0]?.url ?? null,
    请求方法: stub.hits[0]?.method ?? null,
    授权头: stub.hits[0]?.authorization ?? null,
    幂等键头: stub.hits[0]?.idempotency_key ?? null,
    报文顶层字段: Object.keys(JSON.parse(stub.hits[0]?.body ?? '{}') as object),
  };
  await stub.close();
}

/* ② 真实 401：令牌被拒，一次都不重试 ---------------------------------- */
{
  const stub = await startPlatformStub([
    { status: 401, body: JSON.stringify({ message: 'token invalid' }) },
  ]);
  const result = await submitWaiverSettlement({
    ...BASE_OPTIONS,
    client,
    env: { REGIONAL_PLATFORM_BASE_URL: stub.url, REGIONAL_PLATFORM_TOKEN: 'wrong-token-000' },
  });
  report['②真实401'] = {
    outcome: result.outcome,
    error_code: result.error_code,
    attempts: result.attempts,
    实际外发次数: stub.hits.length,
    幂等键头: stub.hits[0]?.idempotency_key ?? null,
  };
  await stub.close();
}

/* ③ 真实 500：退避重试，幂等键与报文逐字节不变 ------------------------ */
{
  const stub = await startPlatformStub([
    { status: 500, body: JSON.stringify({ message: 'boom' }) },
    { status: 500, body: JSON.stringify({ message: 'boom' }) },
  ]);
  const result = await submitWaiverSettlement({
    ...BASE_OPTIONS,
    client,
    env: { REGIONAL_PLATFORM_BASE_URL: stub.url, REGIONAL_PLATFORM_TOKEN: TOKEN },
  });
  report['③真实500'] = {
    outcome: result.outcome,
    error_code: result.error_code,
    attempts: result.attempts,
    实际外发次数: stub.hits.length,
    幂等键是否全程一致: new Set(stub.hits.map((h) => h.idempotency_key)).size === 1,
    报文是否逐字节一致: new Set(stub.hits.map((h) => h.body)).size === 1,
  };
  await stub.close();
}

/* ④ 真实畸形回执：固定错误码 + 整批挂起，不静默改数 -------------------- */
{
  const stub = await startPlatformStub([
    { status: 200, body: JSON.stringify({ accepted_count: 1 }) },
  ]);
  const result = await submitWaiverSettlement({
    ...BASE_OPTIONS,
    client,
    env: { REGIONAL_PLATFORM_BASE_URL: stub.url, REGIONAL_PLATFORM_TOKEN: TOKEN },
  });
  report['④真实畸形回执'] = {
    outcome: result.outcome,
    error_code: result.error_code,
    hold_batch: result.hold_batch,
    receipt: result.receipt,
    挂起原因: result.hold_reason_zh,
  };
  await stub.close();
}

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
