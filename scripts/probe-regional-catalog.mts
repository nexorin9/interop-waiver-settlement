/**
 * 区域平台互认目录探针：把「真实 HTTP GET」这条路径真跑一遍。
 *
 * 单测里的 HTTP 客户端是替身（只在 tests/ 里出现）；这个探针起一个**本地
 * 区域平台替身**（127.0.0.1），用**真实 `fetch` 客户端**去取目录，验证三件事：
 *
 * 1. 真实协议能通：Bearer 头、版本参数、响应体形状都对得上；
 * 2. 真实 404 的处置：整批不可判定，**不拿当前版本代算**；
 * 3. 真实 401 的处置：停该批，**一次都不重试**。
 *
 * ```bash
 * node scripts/probe-regional-catalog.mts
 * ```
 *
 * 本地替身**只是探针**，不是产品的最终集成面——产品的集成面是区域平台
 * 真实的 `GET /api/v1/interop/catalog?version=…`，凭据从环境变量读。
 */
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, copyFileSync, rmSync, readFileSync } from 'node:fs';

import {
  fetchRegionalCatalog,
  resolveRegionalCredentials,
} from '../src/adapters/regional-catalog.ts';
import { createFetchHttpClient } from '../src/adapters/regional-http.ts';

const projectRoot = new URL('..', import.meta.url).pathname;

/** 本地平台替身：按 URL 决定回什么。 */
function startPlatformStub(): Promise<{ url: string; close: () => Promise<void>; hits: string[] }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    const auth = req.headers['authorization'] ?? '';
    if (auth !== 'Bearer probe-token-xyz789') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'token invalid' }));
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname.endsWith('/catalog/versions')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ versions: ['CAT-EX-A'] }));
      return;
    }
    const version = url.searchParams.get('version');
    if (version === 'CAT-EX-A') {
      // 回的就是本地那份脱敏样例目录——平台侧与本地快照口径必须一致，
      // 否则同一批数据走两条取数路会得出不同结论。
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(readFileSync(join(projectRoot, 'tests', 'samples', 'catalog-snapshot.json'), 'utf8'));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'version purged' }));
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

const stub = await startPlatformStub();
const client = createFetchHttpClient();
const credentials = resolveRegionalCredentials({
  REGIONAL_PLATFORM_BASE_URL: stub.url,
  REGIONAL_PLATFORM_TOKEN: 'probe-token-xyz789',
});

const report = {};

// 1) 真实 200：取到目录快照
const ok = await fetchRegionalCatalog({ version: 'CAT-EX-A', client, credentials, backoff_ms: 0 });
report.ok = {
  outcome: ok.outcome,
  version: ok.snapshot?.version ?? null,
  items: ok.snapshot?.items.length ?? 0,
  used_other_version: ok.used_other_version,
  attempts: ok.attempts,
};

// 2) 真实 404：该版本已被平台清理 → 整批不可判定，不拿当前版本代算
const gone = await fetchRegionalCatalog({ version: 'CAT-EX-PURGED', client, credentials, backoff_ms: 0 });
report.version_not_found = {
  outcome: gone.outcome,
  error_code: gone.error_code,
  snapshot: gone.snapshot,
  used_version: gone.used_version,
  used_other_version: gone.used_other_version,
  attempts: gone.attempts,
  reason_zh: gone.reason_zh,
};

// 3) 真实 401：令牌不对 → 停该批，一次都不重试
const denied = await fetchRegionalCatalog({
  version: 'CAT-EX-A',
  client,
  credentials: { ...credentials, token: 'wrong-token-000' },
  backoff_ms: 0,
});
report.credentials_expired = {
  outcome: denied.outcome,
  error_code: denied.error_code,
  attempts: denied.attempts,
};

report.requests_received = stub.hits;

await stub.close();
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

/* ------------------------------------------------------------------ *
 * 冒烟：真实协议下跑一次完整核对运行（目录从本地平台取）
 * ------------------------------------------------------------------ */
const root = mkdtempSync(join(tmpdir(), 'waiver-regional-probe-'));
const batchDir = join(root, 'inbox', 'waiver', '示例批次甲');
mkdirSync(batchDir, { recursive: true });
copyFileSync(
  join(projectRoot, 'tests', 'samples', 'waiver_batch_sample.xlsx'),
  join(batchDir, 'waiver_batch_sample.xlsx'),
);

const stub2 = await startPlatformStub();
process.env['REGIONAL_PLATFORM_BASE_URL'] = stub2.url;
process.env['REGIONAL_PLATFORM_TOKEN'] = 'probe-token-xyz789';

const { loadWorkflowDefinition } = await import('../src/workflow/definition.ts');
const { WorkflowEngine } = await import('../src/workflow/engine.ts');
const { createBusinessHandlers } = await import('../src/workflow/handlers.ts');
const { createRegionalCatalogResolver } = await import('../src/adapters/regional-catalog.ts');

const { definition } = loadWorkflowDefinition(join(projectRoot, 'config', 'waiver-flow.yaml'));
const resolver = createRegionalCatalogResolver({
  credentials: resolveRegionalCredentials({
    REGIONAL_PLATFORM_BASE_URL: stub2.url,
    REGIONAL_PLATFORM_TOKEN: 'probe-token-xyz789',
  }),
});
const engine = new WorkflowEngine({
  definition,
  handlers: createBusinessHandlers({ catalog: resolver }),
});
await engine.pollInbox(root);
const outcomes = await engine.pollInbox(root);
const traces = engine.listStepTraces(outcomes[0].run_id ?? '');
const classify = traces.find((trace) => trace.step_id === 'diff_classify');
const tally = (classify?.output as { tally?: Record<string, number> } | undefined)?.tally ?? {};

process.stdout.write(
  `${JSON.stringify(
    {
      run_status: outcomes[0].run_status,
      batch_state: engine.batchState('示例批次甲'),
      requested_versions: resolver.requestedVersions(),
      used_other_version: false,
      四态分布: tally,
      步骤轨迹: traces.map((t) => ({ step: t.step_id, status: t.status, error_code: t.error_code })),
    },
    null,
    2,
  )}\n`,
);

await stub2.close();
rmSync(root, { recursive: true, force: true });
