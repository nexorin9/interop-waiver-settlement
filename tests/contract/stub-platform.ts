/**
 * 契约测试的本地替身（区域平台结算服务 + 院内医保结算台账）。
 *
 * **替身不是最终集成面。** 这里的两个服务是按 `docs/interop-spec.md` 写的
 * 最小实现，只出现在 `tests/contract/` 里；产品的集成面永远是规范第 1 节
 * 列的真实端点（区域平台 `POST /api/v1/interop/waiver-settlements` 与院内
 * `POST /api/v1/settlement/waiver-batches`），凭据从环境变量读。
 *
 * 替身与「假客户端」的区别很重要：假客户端只验本进程内的函数调用，
 * 替身是**真起一个 HTTP 服务**，用**真实 `fetch` 客户端**去请求。因此
 * 契约测试验的是真实协议路径——路径、方法、请求头、报文字节、回执结构——
 * 而不是本产品对着自己假想的报文自我循环。
 *
 * 替身同时**执行规范里的硬要求**，不合规的请求直接被拒：
 *
 * - 路径不对 → 404；
 * - `Authorization` 不是 `Bearer <令牌>` → 401；
 * - 缺 `Idempotency-Key` → 400（没有键就没有去重，不是合规请求）；
 * - 报文字段缺键 → 400（键齐备是 §3 填报硬规则第 3 条在报文上的落法）。
 *
 * 平台侧按 `Idempotency-Key` 去重：同一个键第二次到达时**返回第一次的回执**，
 * 不再受理一次——这正是规范第 3 节「一次提交只对应一笔结算」的平台侧实现。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

/** 替身收到的一次请求。 */
export interface StubHit {
  method: string;
  url: string;
  authorization: string;
  idempotency_key: string;
  content_type: string;
  body: string;
}

/** 替身行为配置。 */
export interface RegionalStubOptions {
  /** 期望的令牌（校验 `Authorization: Bearer <令牌>`）。 */
  token: string;
  /**
   * 要驳回的条目（模拟平台部分受理）。
   *
   * 驳回的条目仍会被平台受理为「驳回」，其余条目受理——于是
   * `accepted_count + rejected.length === items.length`，回执自洽。
   */
  reject_case_ids?: readonly string[];
  /** 驳回原因码。 */
  reject_reason_code?: string;
  /** 回执号流水（每次受理 +1；同一键重投不 +1）。 */
  receipt_serial?: number;
}

export interface RegionalStub {
  url: string;
  hits: StubHit[];
  /** 平台侧真正受理的结算笔数（按幂等键去重后）。 */
  settlements: Map<string, { receipt_no: string; accepted_count: number; rejected: unknown[] }>;
  close: () => Promise<void>;
}

/** 起一个区域平台结算替身。 */
export function startRegionalStub(options: RegionalStubOptions): Promise<RegionalStub> {
  const hits: StubHit[] = [];
  const settlements = new Map<string, { receipt_no: string; accepted_count: number; rejected: unknown[] }>();
  let serial = options.receipt_serial ?? 1;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const authorization = req.headers['authorization'] ?? '';
      const idempotencyKey = req.headers['idempotency-key'] ?? '';
      const url = req.url ?? '';
      hits.push({
        method: req.method ?? '',
        url,
        authorization,
        idempotency_key: idempotencyKey,
        content_type: req.headers['content-type'] ?? '',
        body: bodyText,
      });

      const reject = (status: number, message: string): void => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: message }));
      };

      if ((req.method ?? '') !== 'POST' || url !== '/api/v1/interop/waiver-settlements') {
        reject(404, '端点不存在');
        return;
      }
      if (authorization !== `Bearer ${options.token}`) {
        reject(401, '令牌无效');
        return;
      }
      if (idempotencyKey.trim() === '') {
        reject(400, '缺 Idempotency-Key');
        return;
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(bodyText) as Record<string, unknown>;
      } catch {
        reject(400, '报文不是合法 JSON');
        return;
      }

      // 规范第 3 节：同一个键只受理一次，返回第一次的回执。
      const existing = settlements.get(idempotencyKey);
      if (existing) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            receipt_no: existing.receipt_no,
            batch_no: parsed['batch_no'] ?? null,
            idempotency_key: idempotencyKey,
            accepted_count: existing.accepted_count,
            rejected: existing.rejected,
          }),
        );
        return;
      }

      // 规范第 2.1 节：顶层与 items[] 的键一律齐备。
      const topFields = ['batch_no', 'catalog_version', 'items', 'totals'];
      for (const field of topFields) {
        if (!(field in parsed)) {
          reject(400, `报文缺顶层字段 ${field}`);
          return;
        }
      }
      const items = Array.isArray(parsed['items']) ? (parsed['items'] as Record<string, unknown>[]) : [];
      const itemFields = [
        'case_id',
        'institution_code',
        'project_code',
        'patient_ref',
        'original_amount',
        'waiver_amount',
        'payable_amount',
        'basis_clause',
      ];
      for (const [index, item] of items.entries()) {
        for (const field of itemFields) {
          if (!(field in item)) {
            reject(400, `报文第 ${index + 1} 条缺字段 ${field}`);
            return;
          }
        }
      }

      const rejectIds = new Set(options.reject_case_ids ?? []);
      const rejected = items
        .filter((item) => rejectIds.has(String(item['case_id'])))
        .map((item) => ({
          case_id: String(item['case_id']),
          reason_code: options.reject_reason_code ?? 'project_not_in_catalog',
          reason_zh: '项目不在本批互认目录范围内',
        }));
      const acceptedCount = items.length - rejected.length;
      const receiptNo = `${String(parsed['batch_no'])}-${serial}`;
      serial += 1;
      settlements.set(idempotencyKey, {
        receipt_no: receiptNo,
        accepted_count: acceptedCount,
        rejected,
      });

      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          receipt_no: receiptNo,
          batch_no: parsed['batch_no'] ?? null,
          idempotency_key: idempotencyKey,
          accepted_count: acceptedCount,
          rejected,
        }),
      );
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        hits,
        settlements,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

/* ------------------------------------------------------------------ *
 * 院内医保结算台账替身
 * ------------------------------------------------------------------ */

export interface HisLedgerStubOptions {
  /** 期望的令牌（校验 `Authorization: Bearer <令牌>`）。 */
  token: string;
  /** 强制失败（模拟院内不可用：500）。 */
  force_status?: number;
}

export interface HisLedgerStub {
  url: string;
  hits: StubHit[];
  /** 台账里真正记下的批次（按幂等键去重）。 */
  ledgers: Map<string, { ledger_no: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}

/** 起一个院内医保结算台账替身。 */
export function startHisLedgerStub(options: HisLedgerStubOptions): Promise<HisLedgerStub> {
  const hits: StubHit[] = [];
  const ledgers = new Map<string, { ledger_no: string; body: Record<string, unknown> }>();
  let serial = 1;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const authorization = req.headers['authorization'] ?? '';
      const idempotencyKey = req.headers['idempotency-key'] ?? '';
      hits.push({
        method: req.method ?? '',
        url: req.url ?? '',
        authorization,
        idempotency_key: idempotencyKey,
        content_type: req.headers['content-type'] ?? '',
        body: bodyText,
      });

      const fail = (status: number, message: string): void => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: message }));
      };

      if ((req.method ?? '') !== 'POST' || (req.url ?? '') !== '/api/v1/settlement/waiver-batches') {
        fail(404, '端点不存在');
        return;
      }
      if (authorization !== `Bearer ${options.token}`) {
        fail(401, '令牌无效');
        return;
      }
      if (idempotencyKey.trim() === '') {
        fail(400, '缺 Idempotency-Key');
        return;
      }
      if (options.force_status && options.force_status >= 400) {
        fail(options.force_status, '院内台账服务异常');
        return;
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(bodyText) as Record<string, unknown>;
      } catch {
        fail(400, '报文不是合法 JSON');
        return;
      }
      for (const field of ['batch_no', 'catalog_version', 'receipt_no', 'summary']) {
        if (!(field in parsed)) {
          fail(400, `报文缺顶层字段 ${field}`);
          return;
        }
      }

      // 同一个键 → 台账里只有一条；第二次回 `duplicate`。
      if (ledgers.has(idempotencyKey)) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ack: 'duplicate', ledger_no: null, written_count: 0 }));
        return;
      }
      const ledgerNo = `LEDGER-${String(parsed['batch_no'])}-${serial}`;
      serial += 1;
      ledgers.set(idempotencyKey, { ledger_no: ledgerNo, body: parsed });

      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ack: 'ok', ledger_no: ledgerNo, written_count: 1 }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        hits,
        ledgers,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
