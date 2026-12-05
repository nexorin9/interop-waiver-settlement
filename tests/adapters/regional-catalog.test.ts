/**
 * 取数适配层③：区域平台互认目录 HTTP GET 适配器的单测。
 *
 * 这条取数路最要紧的一条是 **404 的语义**：
 *
 * > 该版本已被平台清理 → **整批不可判定**，绝不拿当前版本代算。
 *
 * 拿今天的目录去算上个月的减免，结论看着像样但依据是错的；而依据错在互认
 * 减免这个场景下，等于把真金白银的错减免提交上去。所以本轮用四组断言把这条
 * 纪律钉死：快照为 null、实际用到的版本为 null、`used_other_version` 恒为
 * false、解析器请求过的版本集合里只有本批交付的那一个。
 *
 * 其余三类失败各有各的处置：
 *
 *   1. **401 凭据失效**——显式报错并**停该批**，**一次都不重试**（重试一百次
 *      也是 401），reason 指名要核对哪个环境变量；
 *   2. **5xx / 超时**——指数退避 **≤3 次**，仍失败则挂起并留固定 error_code；
 *   3. **响应不合法**——显式报错并指名哪一项不对（含「平台回带的版本与请求
 *      版本不符」这一种最容易被忽略的）。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  DEFAULT_REGIONAL_MAX_ATTEMPTS,
  DEFAULT_REGIONAL_TIMEOUT_MS,
  REGIONAL_BASE_URL_ENV_VAR,
  REGIONAL_CATALOG_ERROR_CODES,
  REGIONAL_CATALOG_ERROR_SPECS,
  REGIONAL_CATALOG_OUTCOMES,
  REGIONAL_CATALOG_PATH,
  REGIONAL_CATALOG_VERSIONS_PATH,
  REGIONAL_REQUEST_OUTCOMES,
  REGIONAL_REQUEST_STEPS,
  REGIONAL_TOKEN_ENV_VAR,
  buildCatalogUrl,
  classifyCatalogStatus,
  createRegionalCatalogResolver,
  fetchRegionalCatalog,
  listRegionalCatalogVersions,
  parseRegionalBaseUrl,
  regionalWorkflowErrorCode,
  resolveRegionalCredentials,
  type RegionalCatalogResult,
} from '../../src/adapters/regional-catalog.ts';
import type { RegionalHttpClient, RegionalHttpRequest } from '../../src/adapters/regional-http.ts';
import { readWaiverBatch } from '../../src/adapters/xlsx-waiver.ts';
import { judgeRecord } from '../../src/rules/verdict.ts';
import { loadWorkflowDefinition } from '../../src/workflow/definition.ts';
import { WorkflowEngine } from '../../src/workflow/engine.ts';
import { createBusinessHandlers } from '../../src/workflow/handlers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(HERE, '..', '..');
const { definition } = loadWorkflowDefinition(join(PROJECT_ROOT, 'config', 'waiver-flow.yaml'));

/* ------------------------------------------------------------------ *
 * 测试替身（只在 tests/ 里出现）
 * ------------------------------------------------------------------ */

/** 假 HTTP 客户端：按脚本回响应，并记录每次请求实际发了什么。 */
class FakeHttpClient implements RegionalHttpClient {
  /** 按调用次序回应的脚本。 */
  script: Array<
    | { kind: 'status'; status: number; body?: string }
    | { kind: 'network'; message?: string }
    | { kind: 'hang' }
  > = [];
  /** 默认响应（脚本用完后的兜底）。 */
  fallback: { kind: 'status'; status: number; body?: string } = { kind: 'status', status: 200, body: '{}' };

  requests: RegionalHttpRequest[] = [];

  get(request: RegionalHttpRequest): Promise<{ status: number; body: string }> {
    this.requests.push(request);
    const next = this.script.shift() ?? this.fallback;
    if (next.kind === 'hang') {
      // 永不返回：由超时兜底。
      return new Promise(() => {
        /* 永不返回 */
      });
    }
    if (next.kind === 'network') {
      return Promise.reject(new Error(next.message ?? '网络请求失败（Error）'));
    }
    return Promise.resolve({ status: next.status, body: next.body ?? '' });
  }

  /** 收到过几次请求。 */
  get callCount(): number {
    return this.requests.length;
  }
}

/** 一份合法的目录快照响应体。 */
function catalogBody(version = 'CAT-EX-A'): string {
  return JSON.stringify({
    version,
    effective_date: '2026-01-01',
    items: [
      {
        project_code: 'PRJ-EX-001',
        name: '示例胸部CT平扫',
        hr_flag: true,
        scope: ['H-EXEMPLAR-01'],
        waiver_ratio: 1.0,
        mapped_insurance_code: 'EX-INS-001',
      },
    ],
  });
}

/** 造一份凭据（令牌是占位串，**不写死任何真实密钥**）。 */
function credentials(baseUrl = 'https://platform.example.invalid') {
  return resolveRegionalCredentials({
    [REGIONAL_BASE_URL_ENV_VAR]: baseUrl,
    [REGIONAL_TOKEN_ENV_VAR]: 'probe-token-abc123',
  });
}

/* ------------------------------------------------------------------ *
 * 词表与端点
 * ------------------------------------------------------------------ */

test('词表：错误码 / 结局 / 步骤 / 终态都是固定词表，没有自由文本', () => {
  assert.equal(new Set(Object.values(REGIONAL_CATALOG_ERROR_CODES)).size, 10);
  for (const code of Object.values(REGIONAL_CATALOG_ERROR_CODES)) {
    const spec = REGIONAL_CATALOG_ERROR_SPECS[code];
    assert.ok(spec.label_zh.length > 0, `错误码 ${code} 缺少中文说明`);
    assert.equal(typeof spec.retryable, 'boolean');
  }
  assert.equal(new Set(REGIONAL_CATALOG_OUTCOMES).size, REGIONAL_CATALOG_OUTCOMES.length);
  assert.ok(REGIONAL_CATALOG_OUTCOMES.includes('timed_out'), '超时要单独成一类');
  assert.equal(new Set(REGIONAL_REQUEST_STEPS).size, REGIONAL_REQUEST_STEPS.length);
  assert.equal(new Set(REGIONAL_REQUEST_OUTCOMES).size, REGIONAL_REQUEST_OUTCOMES.length);
  assert.ok(REGIONAL_REQUEST_OUTCOMES.includes('timed_out'));

  // 401 / 404 一律不可重试；5xx 可重试。
  assert.equal(REGIONAL_CATALOG_ERROR_SPECS[REGIONAL_CATALOG_ERROR_CODES.credentialsExpired].retryable, false);
  assert.equal(REGIONAL_CATALOG_ERROR_SPECS[REGIONAL_CATALOG_ERROR_CODES.versionNotFound].retryable, false);
  assert.equal(REGIONAL_CATALOG_ERROR_SPECS[REGIONAL_CATALOG_ERROR_CODES.unreachable].retryable, true);
  assert.equal(REGIONAL_CATALOG_ERROR_SPECS[REGIONAL_CATALOG_ERROR_CODES.timeout].retryable, true);
});

test('端点：按版本取目录 / 取版本清单，两个 URL 都在同一个源上', () => {
  const endpoint = parseRegionalBaseUrl('https://platform.example.invalid/interop');
  assert.equal(endpoint.scheme, 'https');
  assert.equal(endpoint.host, 'platform.example.invalid');
  assert.equal(endpoint.path_prefix, '/interop');
  const catalogUrl = buildCatalogUrl(endpoint, 'CAT-EX-A');
  assert.ok(catalogUrl.startsWith('https://platform.example.invalid/interop' + REGIONAL_CATALOG_PATH));
  assert.ok(catalogUrl.includes('version=CAT-EX-A'));
  const versionsUrl = buildCatalogUrl(endpoint, 'CAT EX-A/特殊');
  assert.ok(versionsUrl.includes('version=CAT%20EX-A%2F%E7%89%B9%E6%AE%8A'), '版本号要转义');
  assert.equal(
    `${endpoint.base_url}${REGIONAL_CATALOG_VERSIONS_PATH}`,
    'https://platform.example.invalid/interop/api/v1/interop/mutual-recognition/catalog/versions',
  );
});

test('基址校验：缺协议 / 带用户名口令 / 带查询串 / 非回环明文 http 一律被拒', () => {
  const bad = [
    ['platform.example.invalid', '缺协议'],
    ['https://user:pw@platform.example.invalid', '带用户名口令'],
    ['https://platform.example.invalid?a=1', '带查询串'],
    ['https://platform.example.invalid#frag', '带片段'],
    ['http://platform.example.invalid', '非回环明文 http'],
    ['', '空'],
  ] as const;
  for (const [raw, why] of bad) {
    assert.throws(
      () => parseRegionalBaseUrl(raw),
      (err: unknown) => {
        assert.equal((err as { code?: string }).code, REGIONAL_CATALOG_ERROR_CODES.baseUrlInvalid, why);
        return true;
      },
      `基址「${raw}」应当被拒（${why}）`,
    );
  }
  // 回环主机允许 http（本地联调用的平台）。
  assert.equal(parseRegionalBaseUrl('http://127.0.0.1:8080').scheme, 'http');
  // 尾斜杠规范化掉。
  assert.equal(parseRegionalBaseUrl('https://platform.example.invalid/').base_url, 'https://platform.example.invalid');
});

test('凭据：从环境变量读，缺任一项指名缺哪个变量', () => {
  assert.throws(
    () => resolveRegionalCredentials({}),
    (err: unknown) => {
      const e = err as { code?: string; reason_zh?: string; details?: Record<string, unknown> };
      assert.equal(e.code, REGIONAL_CATALOG_ERROR_CODES.credentialsIncomplete);
      assert.match(e.reason_zh ?? '', /REGIONAL_PLATFORM_BASE_URL/);
      assert.match(e.reason_zh ?? '', /REGIONAL_PLATFORM_TOKEN/);
      assert.deepEqual(e.details?.['missing_env_vars'], [
        REGIONAL_BASE_URL_ENV_VAR,
        REGIONAL_TOKEN_ENV_VAR,
      ]);
      return true;
    },
  );
  // 只缺令牌时，只指名令牌。
  assert.throws(
    () => resolveRegionalCredentials({ [REGIONAL_BASE_URL_ENV_VAR]: 'https://platform.example.invalid' }),
    (err: unknown) => {
      assert.match((err as Error).message, /REGIONAL_PLATFORM_TOKEN/);
      assert.doesNotMatch((err as Error).message, /REGIONAL_PLATFORM_BASE_URL/);
      return true;
    },
  );
});

test('令牌校验：含 CR/LF（请求头注入）或非 ASCII 一律被拒，发包前就拦下', () => {
  const bad = [
    ['tok\r\nX-Injected: 1', 'CR/LF 请求头注入'],
    ['tok\nX-Injected: 1', 'LF 请求头注入'],
    ['占位令牌-中文', '非 ASCII 字符'],
    ['has space', '含空格'],
  ] as const;
  for (const [token, why] of bad) {
    assert.throws(
      () =>
        resolveRegionalCredentials({
          [REGIONAL_BASE_URL_ENV_VAR]: 'https://platform.example.invalid',
          [REGIONAL_TOKEN_ENV_VAR]: token,
        }),
      (err: unknown) => {
        assert.equal(
          (err as { code?: string }).code,
          REGIONAL_CATALOG_ERROR_CODES.credentialsInvalid,
          why,
        );
        assert.match((err as Error).message, /REGIONAL_PLATFORM_TOKEN/);
        return true;
      },
      `令牌「${token}」应当被拒（${why}）`,
    );
  }
});

/* ------------------------------------------------------------------ *
 * 正常取数
 * ------------------------------------------------------------------ */

test('正常取数：200 → 拿到目录快照；请求带 Bearer 头；轨迹是固定词表', async () => {
  const client = new FakeHttpClient();
  client.fallback = { kind: 'status', status: 200, body: catalogBody() };

  const result = await fetchRegionalCatalog({
    version: 'CAT-EX-A',
    client,
    credentials: credentials(),
    backoff_ms: 0,
  });

  assert.equal(result.ok, true);
  assert.equal(result.outcome, 'succeeded');
  assert.equal(result.error_code, null);
  assert.equal(result.snapshot?.version, 'CAT-EX-A');
  assert.equal(result.snapshot?.effective_date, '2026-01-01');
  assert.equal(result.snapshot?.items.length, 1);
  assert.equal(result.snapshot?.items[0].hr_flag, true);
  assert.equal(result.snapshot?.items[0].mapped_insurance_code, 'EX-INS-001');
  assert.equal(result.used_version, 'CAT-EX-A');
  assert.equal(result.used_other_version, false);
  assert.equal(result.attempts, 1);

  // 请求确实带了 Authorization: Bearer
  assert.equal(client.callCount, 1);
  const request = client.requests[0];
  assert.equal(request.method, 'GET');
  assert.equal(request.headers['Authorization'], 'Bearer probe-token-abc123');
  assert.ok(request.url.includes('version=CAT-EX-A'));
  assert.equal(request.timeout_ms, DEFAULT_REGIONAL_TIMEOUT_MS);

  // 轨迹：步骤与终态都在固定词表内，且不含令牌
  assert.ok(result.trace.length > 0);
  for (const entry of result.trace) {
    assert.ok(REGIONAL_REQUEST_STEPS.includes(entry.step));
    assert.ok(REGIONAL_REQUEST_OUTCOMES.includes(entry.outcome));
    assert.ok(!JSON.stringify(entry).includes('占位令牌'));
  }
});

/* ------------------------------------------------------------------ *
 * 401：凭据失效，停该批，一次都不重试
 * ------------------------------------------------------------------ */

test('401：显式报凭据失效并停该批，一次都不重试（重试一百次也是 401）', async () => {
  const client = new FakeHttpClient();
  client.fallback = { kind: 'status', status: 401, body: '{"message":"token expired"}' };

  const result = await fetchRegionalCatalog({
    version: 'CAT-EX-A',
    client,
    credentials: credentials(),
    backoff_ms: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'credentials_expired');
  assert.equal(result.error_code, REGIONAL_CATALOG_ERROR_CODES.credentialsExpired);
  assert.equal(result.retryable, false);
  assert.equal(result.attempts, 1, '401 一次都不重试');
  assert.equal(client.callCount, 1, '不得发出第二次请求');
  assert.match(result.reason_zh ?? '', /401/);
  assert.match(result.reason_zh ?? '', new RegExp(REGIONAL_TOKEN_ENV_VAR));
  assert.equal(result.snapshot, null);
  assert.equal(result.used_version, null);
  assert.equal(result.used_other_version, false);
});

/* ------------------------------------------------------------------ *
 * 404：版本已被清理 → 整批不可判定，不拿当前版本代算
 * ------------------------------------------------------------------ */

test('404：该版本已被平台清理 → 整批不可判定，绝不拿当前版本代算', async () => {
  const client = new FakeHttpClient();
  client.fallback = { kind: 'status', status: 404, body: '{"message":"version purged"}' };

  const result = await fetchRegionalCatalog({
    version: 'CAT-EX-A',
    client,
    credentials: credentials(),
    backoff_ms: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'version_not_found');
  assert.equal(result.error_code, REGIONAL_CATALOG_ERROR_CODES.versionNotFound);
  assert.equal(result.retryable, false);
  assert.equal(result.attempts, 1, '404 一次都不重试');
  assert.equal(client.callCount, 1);
  assert.match(result.reason_zh ?? '', /不可判定/);
  assert.match(result.reason_zh ?? '', /不拿当前版本代算/);

  // 三条「不许代算」的硬断言
  assert.equal(result.snapshot, null, '404 不得返回任何快照');
  assert.equal(result.used_version, null, '404 不得声称用到了某个版本');
  assert.equal(result.used_other_version, false, '404 不得用别的版本代算');
});

test('404（引擎级）：目录版本核对步失败 → 批次挂起，本批每一条都判「不可判定」', async () => {
  const root = makeInbox();
  try {
    const client = new FakeHttpClient();
    client.fallback = { kind: 'status', status: 404, body: '{}' };
    const resolver = createRegionalCatalogResolver({
      client,
      credentials: credentials(),
      backoff_ms: 0,
    });

    const engine = new WorkflowEngine({
      definition,
      handlers: createBusinessHandlers({ catalog: resolver }),
    });

    await engine.pollInbox(root);
    const outcomes = await engine.pollInbox(root);
    assert.equal(outcomes[0].outcome, 'executed');

    // 第一步就停住：目录取不到，后面几步不跑
    const traces = engine.listStepTraces(outcomes[0].run_id!);
    const checkCatalog = traces.find((trace) => trace.step_id === 'catalog_check')!;
    assert.equal(checkCatalog.status, 'failed');
    assert.equal(checkCatalog.error_code, 'catalog_not_found');
    assert.match(checkCatalog.error_message ?? '', /不拿当前版本代算/);

    // 批次挂起，挂起原因是固定词表里的那一条
    assert.equal(engine.batchState('示例批次甲'), 'held');
    assert.equal(engine.batchHoldReason('示例批次甲'), 'catalog_unavailable');

    // **没有拿别的版本代算**：解析器只请求过本批交付的那一个版本
    assert.deepEqual(resolver.requestedVersions(), ['CAT-EX-A']);
    assert.equal(resolver.resolve('CAT-EX-A'), null);
    assert.equal(resolver.detail('CAT-EX-A')?.used_other_version, false);

    // **整批不可判定**：本批每一条在没有目录的情况下都判「不可判定」
    const batch = readWaiverBatch(join(PROJECT_ROOT, 'tests', 'samples', 'waiver_batch_sample.xlsx'));
    for (const record of batch.records) {
      const verdict = judgeRecord({ record, catalog: resolver.resolve(record.catalog_version ?? '') });
      assert.equal(
        verdict.verdict,
        'undetermined',
        `目录取不到时 ${record.case_id} 不得判成一致或有差异`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 5xx / 超时：指数退避 ≤3 次
 * ------------------------------------------------------------------ */

test('5xx：指数退避 ≤3 次，仍失败则挂起并留固定 error_code', async () => {
  const client = new FakeHttpClient();
  client.fallback = { kind: 'status', status: 503, body: '{"message":"upstream down"}' };

  const result = await fetchRegionalCatalog({
    version: 'CAT-EX-A',
    client,
    credentials: credentials(),
    backoff_ms: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'unreachable');
  assert.equal(result.error_code, REGIONAL_CATALOG_ERROR_CODES.unreachable);
  assert.equal(result.retryable, true);
  assert.equal(result.attempts, DEFAULT_REGIONAL_MAX_ATTEMPTS, '退避次数封顶 3 次');
  assert.equal(client.callCount, DEFAULT_REGIONAL_MAX_ATTEMPTS);
  assert.match(result.notes.join(' '), /重试 3\/3/);
  assert.equal(result.snapshot, null);
  assert.equal(result.used_other_version, false);
});

test('5xx 退避耗尽（引擎级）：目录步失败 → 批次挂起，错误码是「取数来源不可达」', async () => {
  const root = makeInbox();
  try {
    const client = new FakeHttpClient();
    client.fallback = { kind: 'status', status: 500, body: '{}' };
    const resolver = createRegionalCatalogResolver({
      client,
      credentials: credentials(),
      backoff_ms: 0,
    });

    const engine = new WorkflowEngine({
      definition,
      handlers: createBusinessHandlers({ catalog: resolver }),
    });

    await engine.pollInbox(root);
    const outcomes = await engine.pollInbox(root);
    const traces = engine.listStepTraces(outcomes[0].run_id!);
    const checkCatalog = traces.find((trace) => trace.step_id === 'catalog_check')!;
    assert.equal(checkCatalog.status, 'failed');
    assert.equal(checkCatalog.error_code, 'source_unreachable');
    assert.equal(engine.batchState('示例批次甲'), 'held');
    assert.equal(client.callCount, DEFAULT_REGIONAL_MAX_ATTEMPTS);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('超时：超时单独成一类，退避 ≤3 次后挂起', async () => {
  const client = new FakeHttpClient();
  client.fallback = { kind: 'hang' };

  const result = await fetchRegionalCatalog({
    version: 'CAT-EX-A',
    client,
    credentials: credentials(),
    timeout_ms: 30,
    backoff_ms: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'timed_out');
  assert.equal(result.error_code, REGIONAL_CATALOG_ERROR_CODES.timeout);
  assert.equal(result.retryable, true);
  assert.equal(result.attempts, DEFAULT_REGIONAL_MAX_ATTEMPTS);
  assert.equal(client.callCount, DEFAULT_REGIONAL_MAX_ATTEMPTS);
  // 超时在轨迹里也是独立终态，不与其它失败混在一起
  const send = result.trace.filter((entry) => entry.step === 'send_request');
  assert.ok(send.length >= 1);
  assert.ok(send.every((entry) => entry.outcome === 'timed_out'));
  assert.equal(result.snapshot, null);
});

test('网络不可达（连接被拒）：按「来源不可达」归类并退避重试', async () => {
  const client = new FakeHttpClient();
  client.fallback = { kind: 'network', message: 'ECONNREFUSED' };

  const result = await fetchRegionalCatalog({
    version: 'CAT-EX-A',
    client,
    credentials: credentials(),
    backoff_ms: 0,
  });

  assert.equal(result.outcome, 'unreachable');
  assert.equal(result.error_code, REGIONAL_CATALOG_ERROR_CODES.unreachable);
  assert.equal(result.attempts, DEFAULT_REGIONAL_MAX_ATTEMPTS);
});

/* ------------------------------------------------------------------ *
 * 响应不合法
 * ------------------------------------------------------------------ */

test('响应不是合法 JSON：显式报错并指名（不重试）', async () => {
  const client = new FakeHttpClient();
  client.fallback = { kind: 'status', status: 200, body: '<html>网关错误页</html>' };

  const result = await fetchRegionalCatalog({
    version: 'CAT-EX-A',
    client,
    credentials: credentials(),
    backoff_ms: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'invalid_response');
  assert.equal(result.error_code, REGIONAL_CATALOG_ERROR_CODES.invalidResponse);
  assert.equal(result.attempts, 1, '响应不合法不重试');
  assert.equal(result.snapshot, null);
  assert.equal(result.used_other_version, false);
});

test('平台回带的目录版本与请求版本不符：按「版本不符即不可判定」处理，不用回带的版本', async () => {
  const client = new FakeHttpClient();
  // 平台回的是「当前版本」，而本批交付的是 CAT-EX-A。
  client.fallback = { kind: 'status', status: 200, body: catalogBody('CAT-EX-B') };

  const result = await fetchRegionalCatalog({
    version: 'CAT-EX-A',
    client,
    credentials: credentials(),
    backoff_ms: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, REGIONAL_CATALOG_ERROR_CODES.invalidResponse);
  assert.equal(result.snapshot, null);
  assert.equal(result.used_version, null);
  assert.equal(result.used_other_version, false, '不得使用平台回带的版本');
  assert.match(result.reason_zh ?? '', /CAT-EX-B/);
  assert.match(result.reason_zh ?? '', /不拿平台回带的版本代算/);
});

test('3xx 重定向：不跟随（令牌不外带），按失败处理', async () => {
  const client = new FakeHttpClient();
  client.fallback = { kind: 'status', status: 302, body: '' };

  const result = await fetchRegionalCatalog({
    version: 'CAT-EX-A',
    client,
    credentials: credentials(),
    backoff_ms: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, REGIONAL_CATALOG_ERROR_CODES.redirectRejected);
  assert.equal(result.attempts, 1);
  assert.equal(client.callCount, 1);
});

test('状态码归类：401 / 404 / 4xx 不可重试，5xx 可重试，200 不算失败', () => {
  assert.equal(classifyCatalogStatus(401).error_code, REGIONAL_CATALOG_ERROR_CODES.credentialsExpired);
  assert.equal(classifyCatalogStatus(401).retryable, false);
  assert.equal(classifyCatalogStatus(404).error_code, REGIONAL_CATALOG_ERROR_CODES.versionNotFound);
  assert.equal(classifyCatalogStatus(404).retryable, false);
  assert.equal(classifyCatalogStatus(403).error_code, REGIONAL_CATALOG_ERROR_CODES.requestRejected);
  assert.equal(classifyCatalogStatus(403).retryable, false);
  assert.equal(classifyCatalogStatus(503).error_code, REGIONAL_CATALOG_ERROR_CODES.unreachable);
  assert.equal(classifyCatalogStatus(503).retryable, true);
  assert.equal(classifyCatalogStatus(200).error_code, null);
});

/* ------------------------------------------------------------------ *
 * 解析器：预取 + 负缓存 + 「没有拿别的版本代算」
 * ------------------------------------------------------------------ */

test('解析器：预取成功后 resolve 返回快照；请求过的版本只有本批交付的那些', async () => {
  const client = new FakeHttpClient();
  client.fallback = { kind: 'status', status: 200, body: catalogBody() };
  const resolver = createRegionalCatalogResolver({ client, credentials: credentials(), backoff_ms: 0 });

  const prefetch = await resolver.prefetch(['CAT-EX-A']);
  assert.equal(prefetch.ok, true);
  assert.deepEqual(prefetch.failures, []);
  assert.deepEqual(prefetch.requested_versions, ['CAT-EX-A']);
  assert.deepEqual(resolver.requestedVersions(), ['CAT-EX-A']);
  assert.equal(resolver.resolve('CAT-EX-A')?.version, 'CAT-EX-A');
  // 没请求过的版本：返回 null，**不会**去请求当前版本顶替
  assert.equal(resolver.resolve('CAT-EX-B'), null);
  assert.deepEqual(resolver.requestedVersions(), ['CAT-EX-A']);
});

test('解析器：404 之后负缓存生效——再问也不请求，更不会换版本', async () => {
  const client = new FakeHttpClient();
  client.fallback = { kind: 'status', status: 404, body: '{}' };
  const resolver = createRegionalCatalogResolver({ client, credentials: credentials(), backoff_ms: 0 });

  const first = await resolver.prefetch(['CAT-EX-A']);
  assert.equal(first.ok, false);
  assert.equal(first.failures.length, 1);
  assert.equal(first.failures[0].version, 'CAT-EX-A');
  assert.equal(first.failures[0].error_code, 'catalog_not_found');
  assert.equal(first.failures[0].adapter_error_code, REGIONAL_CATALOG_ERROR_CODES.versionNotFound);
  assert.equal(client.callCount, 1);

  // 再问一次同一个版本：不发新请求，负缓存直接生效
  const second = await resolver.prefetch(['CAT-EX-A']);
  assert.equal(second.ok, false);
  assert.equal(client.callCount, 1, '负缓存命中后不得再发请求');
  assert.deepEqual(resolver.requestedVersions(), ['CAT-EX-A'], '没有请求过别的版本');
  assert.equal(resolver.resolve('CAT-EX-A'), null);
});

test('解析器：缺凭据时拒绝启动并指名缺哪个环境变量', () => {
  assert.throws(
    () => createRegionalCatalogResolver({ env: {} }),
    (err: unknown) => {
      assert.equal(
        (err as { code?: string }).code,
        REGIONAL_CATALOG_ERROR_CODES.credentialsIncomplete,
      );
      assert.match((err as Error).message, /REGIONAL_PLATFORM_BASE_URL/);
      return true;
    },
  );
});

test('401（引擎级）：批次挂起，挂起原因是「区域平台令牌失效」', async () => {
  const root = makeInbox();
  try {
    const client = new FakeHttpClient();
    client.fallback = { kind: 'status', status: 401, body: '{}' };
    const resolver = createRegionalCatalogResolver({ client, credentials: credentials(), backoff_ms: 0 });

    const engine = new WorkflowEngine({
      definition,
      handlers: createBusinessHandlers({ catalog: resolver }),
    });

    await engine.pollInbox(root);
    const outcomes = await engine.pollInbox(root);
    const traces = engine.listStepTraces(outcomes[0].run_id!);
    const checkCatalog = traces.find((trace) => trace.step_id === 'catalog_check')!;
    assert.equal(checkCatalog.status, 'failed');
    assert.equal(checkCatalog.error_code, 'platform_credentials_expired');
    assert.equal(engine.batchState('示例批次甲'), 'held');
    assert.equal(engine.batchHoldReason('示例批次甲'), 'platform_credentials_expired');
    assert.equal(client.callCount, 1, '401 一次都不重试');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 版本清单端点
 * ------------------------------------------------------------------ */

test('版本清单端点：200 → 拿到平台仍留着的版本清单；401 → 报凭据失效', async () => {
  const ok = new FakeHttpClient();
  ok.fallback = { kind: 'status', status: 200, body: JSON.stringify({ versions: ['CAT-EX-A', 'CAT-EX-B'] }) };
  const listed = await listRegionalCatalogVersions({ client: ok, credentials: credentials(), backoff_ms: 0 });
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.versions, ['CAT-EX-A', 'CAT-EX-B']);

  const bad = new FakeHttpClient();
  bad.fallback = { kind: 'status', status: 401, body: '{}' };
  const denied = await listRegionalCatalogVersions({ client: bad, credentials: credentials(), backoff_ms: 0 });
  assert.equal(denied.ok, false);
  assert.equal(denied.error_code, REGIONAL_CATALOG_ERROR_CODES.credentialsExpired);
  assert.equal(bad.callCount, 1);
});

/* ------------------------------------------------------------------ *
 * 错误码投影
 * ------------------------------------------------------------------ */

test('错误码投影：404 → catalog_not_found；401 → platform_credentials_expired；5xx → source_unreachable', () => {
  assert.equal(regionalWorkflowErrorCode(REGIONAL_CATALOG_ERROR_CODES.versionNotFound), 'catalog_not_found');
  assert.equal(
    regionalWorkflowErrorCode(REGIONAL_CATALOG_ERROR_CODES.credentialsExpired),
    'platform_credentials_expired',
  );
  assert.equal(regionalWorkflowErrorCode(REGIONAL_CATALOG_ERROR_CODES.unreachable), 'source_unreachable');
  assert.equal(regionalWorkflowErrorCode(REGIONAL_CATALOG_ERROR_CODES.timeout), 'source_unreachable');
  assert.equal(regionalWorkflowErrorCode(REGIONAL_CATALOG_ERROR_CODES.invalidResponse), 'webhook_failed');
});

test('令牌不出现在任何结果字段与轨迹里', async () => {
  const client = new FakeHttpClient();
  client.fallback = { kind: 'status', status: 500, body: '{"detail":"probe-token-abc123"}' };
  const result: RegionalCatalogResult = await fetchRegionalCatalog({
    version: 'CAT-EX-A',
    client,
    credentials: credentials(),
    backoff_ms: 0,
  });
  const dumped = JSON.stringify({
    outcome: result.outcome,
    error_code: result.error_code,
    reason_zh: result.reason_zh,
    notes: result.notes,
    trace: result.trace,
  });
  assert.ok(!dumped.includes('probe-token-abc123'), '令牌不得出现在结果或轨迹里');
});

/* ------------------------------------------------------------------ *
 * 引擎接线
 * ------------------------------------------------------------------ */

/** 造一个投递目录：inbox/waiver/<批次号>/<明细文件>。 */
function makeInbox(batchNo = '示例批次甲'): string {
  const root = mkdtempSync(join(tmpdir(), 'waiver-regional-catalog-'));
  const batchDir = join(root, 'inbox', 'waiver', batchNo);
  mkdirSync(batchDir, { recursive: true });
  copyFileSync(
    join(PROJECT_ROOT, 'tests', 'samples', 'waiver_batch_sample.xlsx'),
    join(batchDir, 'waiver_batch_sample.xlsx'),
  );
  return root;
}
