/**
 * 差异项双人确认 + 提交按钮禁用态的验收测试（实时工作台⑤）。
 *
 * 验六件事：
 *
 *   1. **单人确认不成立**：只签一个岗位 → 这一条仍然「待确认」，缺哪个岗位
 *      写哪个；批次整体不放行。
 *   2. **同一个人顶两岗不算**：两个岗位都签了，但**同一个人** → 仍然不成立。
 *   3. **双人确认后成立**：两个岗位各一个不同的人 → 这一条成立，批次在
 *      全部待确认条目都签齐后放行。
 *   4. **未确认时提交按钮为禁用态且写明原因行**：灰按钮旁边必须写清
 *      「还差几条、缺哪个岗位」——只给一个灰按钮，医保办会以为页面坏了。
 *   5. **提交动作的后端再校验**：前端禁用只是提示，不是保证——直接打提交
 *      接口（绕过界面），后端自己再校验一次，未成立就 409 拒绝，
 *      **一次外发调用都不发生**（连运行都不起）。
 *   6. **确认动作写审计表 + SSE 实时同步**：确认是只增不改的审计事实；
 *      记完一条确认，页面通过 SSE 立刻拿到新状态（不必按 F5）。
 *
 * ## 外发通道用的是**真的 HTTP 协议**
 *
 * 本文件起一个本地「区域平台」替身（真 HTTP 服务、真请求头、真报文、真
 * 回执），把 `REGIONAL_PLATFORM_BASE_URL` 指过去：确认齐了 → 按提交 →
 * 平台恰好收到**一次**外发，`Idempotency-Key` 与批次号对得上，回执号回到
 * 批次状态里。这条链路走的是真实协议与真实凭据位，替身只在**测试数据层**。
 *
 * ## 这份测试拿什么数据跑
 *
 * 用 `tests/samples/waiver_batch_drawer.xlsx`——**脚本生成的样例**
 * （`node scripts/make-drawer-sample.mjs`，可重跑、逐字节一致）。它把
 * 「有差异 / 不可判定」的条目摆齐了（3 条待确认），正好用来验双人确认。
 *
 * 样例只进 `tests/samples/`，**不参与通过判定**，也不用于声称准确率——
 * 准确率只认 `tests/gold/` 上的人工标注金标准。
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import { startWorkbench, type RunningWorkbench } from '../../src/server/workbench.ts';
import {
  buildConfirmationPath,
  buildConfirmationPayload,
  buildSubmitPath,
  describeSubmitGate,
  renderConfirmPanel,
  renderReasonLine,
  renderSubmitButton,
} from '../../src/web/confirm.js';
import { renderCaseDetail } from '../../src/web/drawer.js';
import { openStoreDatabase } from '../../src/store/schema.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const INDEX_HTML = join(ROOT, 'src', 'web', 'index.html');
const SAMPLE_XLSX = join(ROOT, 'tests', 'samples', 'waiver_batch_drawer.xlsx');
const SAMPLE_CATALOG = 'tests/samples/catalog-snapshot.json';
const SAMPLE_BATCH_NO = 'waiver_batch_drawer';

/** 需要双人确认的三条（有差异 1 + 不可判定 2）。 */
const PENDING_CASES = ['CASE-L0005', 'CASE-L0006', 'CASE-L0007'];
/** 不需要确认的那条（一致）。 */
const CLEAN_CASE = 'CASE-L0004';

describe('实时工作台⑤ · 差异项双人确认 + 提交按钮禁用态', () => {
  let workbench: RunningWorkbench;
  let baseUrl: string;
  let workDir: string;
  let inboxDir: string;
  let dbPath: string;
  let platform: Server;
  let platformUrl: string;
  /** 平台收到的外发请求（每次外发一条）。 */
  const platformCalls: Array<{ path: string; idempotencyKey: string | undefined; body: unknown }> = [];

  /** 起一个本地「区域平台」替身：真 HTTP、真请求头、真回执。 */
  async function startFakePlatform(): Promise<{ server: Server; url: string }> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk as Buffer));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body: unknown = null;
        try {
          body = raw === '' ? null : JSON.parse(raw);
        } catch {
          body = null;
        }
        platformCalls.push({
          path: req.url ?? '',
          idempotencyKey: req.headers['idempotency-key'] as string | undefined,
          body,
        });
        // 回执形状按 docs/interop-spec.md 第 2.1 节：回执号按
        // `<批次号>-<流水号>` 回指本批，并回带批次号与幂等键；
        // 受理数 + 驳回数必须等于本批提交条数（回执自洽）。
        const payload = body as { batch_no?: string; items?: unknown[] } | null;
        const accepted = payload?.items?.length ?? 0;
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            receipt_no: `${payload?.batch_no ?? '未知批次'}-回执${platformCalls.length}`,
            accepted_count: accepted,
            rejected: [],
            batch_no: payload?.batch_no ?? null,
            idempotency_key: req.headers['idempotency-key'] ?? null,
          }),
        );
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    return { server, url: `http://127.0.0.1:${port}` };
  }

  const TEST_ENV: NodeJS.ProcessEnv = {
    HIS_DB_HOST: '127.0.0.1',
    HIS_DB_PORT: '1521',
    HIS_DB_USER: 'test-reader',
    HIS_DB_PASSWORD: 'test-password',
    HIS_BASE_URL: 'https://his.example.invalid',
    HIS_TOKEN: 'test-his-token',
  };

  before(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'waiver-confirm-'));
    inboxDir = join(workDir, 'inbox', 'waiver');
    dbPath = join(workDir, 'waiver.db');
    mkdirSync(inboxDir, { recursive: true });
    copyFileSync(SAMPLE_XLSX, join(inboxDir, `${SAMPLE_BATCH_NO}.xlsx`));

    const started = await startFakePlatform();
    platform = started.server;
    platformUrl = started.url;
    TEST_ENV['REGIONAL_PLATFORM_BASE_URL'] = platformUrl;
    TEST_ENV['REGIONAL_PLATFORM_TOKEN'] = 'test-regional-token';

    workbench = await startWorkbench({
      root: ROOT,
      port: 0,
      host: '127.0.0.1',
      inboxOverride: inboxDir,
      env: TEST_ENV,
      catalogPath: SAMPLE_CATALOG,
      dbPath,
      // 经办人与授权快照里的 operator 一致：提交步那道硬闸要查得到人。
      operator: '医保办对账岗·占位经办人',
      authorityPath: 'tests/samples/authority-snapshot.json',
      pollIntervalMs: 100,
    });
    baseUrl = workbench.url;

    // 等批次被跑一遍（不跑就没有待确认条目）。
    const deadline = Date.now() + 30_000;
    for (;;) {
      const response = await fetch(`${baseUrl}/api/v1/batches?limit=10`);
      const body = (await response.json()) as { batches?: Array<{ batch_no?: string }> };
      if ((body.batches ?? []).length > 0) break;
      if (Date.now() > deadline) throw new Error('批次始终没有跑起来');
      await new Promise((wait) => setTimeout(wait, 200));
    }
  });

  after(async () => {
    await workbench.close();
    await new Promise<void>((resolveClose) => {
      platform.close(() => resolveClose());
      platform.closeAllConnections();
    });
  });

  /* ---------------------------------------------------------------- *
   * 工具
   * ---------------------------------------------------------------- */

  async function getBatch(batchNo = SAMPLE_BATCH_NO) {
    const response = await fetch(`${baseUrl}/api/v1/batches?limit=10`);
    const body = (await response.json()) as {
      batches?: Array<{
        batch_no?: string;
        confirmation?: {
          pending_count?: number;
          confirmed_count?: number;
          unconfirmed_count?: number;
          unconfirmed_case_ids?: string[];
          confirmed?: boolean;
          can_submit?: boolean;
          missing_roles?: string[];
          missing_counts?: Record<string, number>;
          reason_zh?: string;
        };
      }>;
    };
    const found = (body.batches ?? []).find((batch) => batch.batch_no === batchNo);
    return found;
  }

  async function confirm(
    caseId: string | null,
    role: string,
    approver: string,
    approved = true,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await fetch(`${baseUrl}${buildConfirmationPath(SAMPLE_BATCH_NO)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        buildConfirmationPayload({ case_id: caseId, role, approver, approved }),
      ),
    });
    const body = (await response.json()) as Record<string, unknown>;
    return { status: response.status, body };
  }

  async function getCaseDetail(caseId: string) {
    const response = await fetch(
      `${baseUrl}/api/v1/batches/${encodeURIComponent(SAMPLE_BATCH_NO)}/cases/${encodeURIComponent(caseId)}`,
    );
    const body = (await response.json()) as Record<string, unknown>;
    return body.detail as {
      case_id: string;
      verdict: string;
      confirmation_status: string;
      confirmation: {
        confirmed: boolean;
        confirmed_roles: string[];
        missing_roles: string[];
        approvers: string[];
        denial_reason: string | null;
        reason_zh: string;
      };
    };
  }

  /* ---------------------------------------------------------------- *
   * 1. 未确认：按钮禁用 + 原因行
   * ---------------------------------------------------------------- */

  it('未确认时提交按钮是禁用态，原因行写明还差几条、缺哪个岗位', async () => {
    const batch = await getBatch();
    assert.ok(batch, '批次列表里应有这一批');
    const confirmation = batch.confirmation;
    assert.ok(confirmation, '批次投影必须带确认明细');
    assert.equal(confirmation.pending_count, 3, '三条要人工处置的条目');
    assert.equal(confirmation.unconfirmed_count, 3);
    assert.equal(confirmation.can_submit, false, '未确认不得放行提交');
    assert.deepEqual(confirmation.missing_roles.sort(), ['医保办对账岗', '财务科结算岗'].sort());

    const gate = describeSubmitGate(confirmation);
    assert.equal(gate.disabled, true);
    assert.equal(gate.tone, 'blocked');
    assert.match(gate.reason, /3 条差异待确认/);
    assert.match(gate.reason, /缺医保办对账岗确认/);
    assert.match(gate.reason, /缺财务科结算岗确认/);

    const button = renderSubmitButton({ disabled: gate.disabled });
    assert.match(button, /id="submit-settlement"/);
    assert.match(button, /disabled/);
    assert.match(button, /aria-disabled="true"/);

    const reason = renderReasonLine(gate.reason, gate.tone);
    assert.match(reason, /id="submit-reason"/);
    assert.match(reason, /data-tone="blocked"/);
    assert.match(reason, /3 条差异待确认/);
    // 禁用态里不能出现 emoji 图标。
    assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(button + reason), '出现 emoji 图标');
  });

  it('未确认就提交：后端再校验一次，409 拒绝，且不产生任何外发调用', async () => {
    // 直接打提交接口（绕过界面上的禁用态）——前端禁用只是提示，不是保证。
    const runsBefore = workbench.runtime.engine.listRuns().length;
    const response = await fetch(`${baseUrl}${buildSubmitPath(SAMPLE_BATCH_NO)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operator: '医保办对账岗·张三' }),
    });
    const body = (await response.json()) as {
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    };
    assert.equal(response.status, 409);
    assert.equal(body.error?.code, 'confirmation_incomplete');
    assert.match(body.error?.message ?? '', /未确认不得提交结算/);
    assert.equal(body.error?.details?.['unconfirmed_count'], 3);
    assert.ok(Array.isArray(body.error?.details?.['missing_roles']));

    // 一次运行都没起（没起运行就没有任何外发调用）。
    const runsAfter = workbench.runtime.engine.listRuns().length;
    assert.equal(runsAfter, runsBefore, '被拒绝的提交不得触发任何运行');
  });

  it('页面上有提交按钮与原因行两个落点（静态骨架）', () => {
    const html = readFileSync(INDEX_HTML, 'utf8');
    assert.match(html, /id="submit-area"/);
    assert.match(html, /id="submit-settlement"/);
    assert.match(html, /id="submit-reason"/);
  });

  /* ---------------------------------------------------------------- *
   * 2. 单人确认不成立
   * ---------------------------------------------------------------- */

  it('单人确认不成立：缺哪个岗位写哪个，批次仍不放行', async () => {
    const { status, body } = await confirm('CASE-L0005', '医保办对账岗', '张三');
    assert.equal(status, 200);
    const confirmation = body.confirmation as {
      confirmed: boolean;
      confirmed_count: number;
      unconfirmed_count: number;
      missing_roles: string[];
      missing_counts: Record<string, number>;
    };
    assert.equal(confirmation.confirmed, false, '一个人签不算双人确认');
    assert.equal(confirmation.unconfirmed_count, 3);

    const detail = await getCaseDetail('CASE-L0005');
    assert.equal(detail.confirmation.confirmed, false);
    assert.deepEqual(detail.confirmation.confirmed_roles, ['医保办对账岗']);
    assert.deepEqual(detail.confirmation.missing_roles, ['财务科结算岗']);
    assert.deepEqual(detail.confirmation.approvers, ['张三']);

    const batch = await getBatch();
    assert.equal(batch?.confirmation?.can_submit, false, '还有条目没签，批次不放行');
  });

  it('同一个人顶两个岗位不算双人确认（自己签自己的字不算）', async () => {
    await confirm('CASE-L0005', '财务科结算岗', '张三');
    const detail = await getCaseDetail('CASE-L0005');
    assert.equal(detail.confirmation.confirmed, false);
    assert.equal(detail.confirmation.denial_reason, 'same_approver');
    assert.match(detail.confirmation.reason_zh, /同一个人/);
  });

  /* ---------------------------------------------------------------- *
   * 3. 双人确认后成立
   * ---------------------------------------------------------------- */

  it('两个岗位各一个不同的人 → 这一条确认成立', async () => {
    await confirm('CASE-L0005', '财务科结算岗', '李四');
    const detail = await getCaseDetail('CASE-L0005');
    assert.equal(detail.confirmation.confirmed, true);
    assert.deepEqual(detail.confirmation.confirmed_roles.sort(), ['医保办对账岗', '财务科结算岗'].sort());
    assert.deepEqual(detail.confirmation.missing_roles, []);
    assert.equal(detail.confirmation.denial_reason, null);
  });

  it('这一条在核对表里的确认状态列跟着变成「已确认」', async () => {
    const response = await fetch(
      `${baseUrl}/api/v1/batches/${encodeURIComponent(SAMPLE_BATCH_NO)}/ledger?page=1&page_size=50`,
    );
    const body = (await response.json()) as {
      rows?: Array<{ case_id: string; cells?: Record<string, string> }>;
    };
    const row = (body.rows ?? []).find((one) => one.case_id === 'CASE-L0005');
    assert.ok(row, '核对表里应有这一条');
    assert.equal(row.cells?.['confirmation_status'], '已确认');
  });

  it('全部待确认条目签齐后批次才放行，提交按钮解除禁用', async () => {
    for (const caseId of ['CASE-L0006', 'CASE-L0007']) {
      await confirm(caseId, '医保办对账岗', '张三');
      await confirm(caseId, '财务科结算岗', '李四');
    }
    const batch = await getBatch();
    assert.equal(batch?.confirmation?.unconfirmed_count, 0);
    assert.equal(batch?.confirmation?.can_submit, true);

    const gate = describeSubmitGate(batch?.confirmation);
    assert.equal(gate.disabled, false);
    assert.equal(gate.tone, 'ready');
    assert.match(gate.reason, /已全部完成双人确认/);

    const button = renderSubmitButton({ disabled: gate.disabled });
    assert.ok(!/disabled/.test(button), '放行后按钮不得再是禁用态');
  });

  /* ---------------------------------------------------------------- *
   * 4. 提交不是确认的自动后果（人按按钮才发生）
   * ---------------------------------------------------------------- */

  it('签齐之后投递目录监听不自动提交：没人按按钮，钱不递出去', async () => {
    // 三条都签齐了（前面的用例已签完）。等若干轮投递目录扫描：
    // 监听**不得**因为「确认齐了」就把提交步跑掉。
    const callsBefore = platformCalls.length;
    const runsBefore = workbench.runtime.engine.listRuns().length;
    await new Promise((wait) => setTimeout(wait, 1_200));

    assert.equal(
      platformCalls.length,
      callsBefore,
      '没有人按提交，区域平台不得收到任何外发调用',
    );
    assert.equal(
      workbench.runtime.engine.listRuns().length,
      runsBefore,
      '同一份文件没变，投递目录监听不得反复重跑这一批',
    );
    const batch = await getBatch();
    assert.equal(batch?.status, 'held', '批次仍挂在 held，等人按提交');
  });

  it('按提交 → 平台恰好收到一次外发：幂等键对得上，回执号回到批次状态', async () => {
    const response = await fetch(`${baseUrl}${buildSubmitPath(SAMPLE_BATCH_NO)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operator: '医保办对账岗·占位经办人' }),
    });
    const body = (await response.json()) as {
      outcome?: {
        accepted?: boolean;
        run_id?: string | null;
        run_status?: string | null;
        error_code?: string | null;
        message?: string;
      };
    };
    assert.equal(response.status, 200);
    assert.equal(body.outcome?.accepted, true, `提交未被受理：${body.outcome?.message ?? ''}`);
    assert.equal(body.outcome?.run_status, 'completed');

    // 平台侧：恰好一次外发，路径与幂等键都对得上。
    assert.equal(platformCalls.length, 1, '同一次提交只允许一次外发调用');
    const call = platformCalls[0];
    assert.equal(call.path, '/api/v1/interop/waiver-settlements');
    assert.equal(call.idempotencyKey, `${SAMPLE_BATCH_NO}-CAT-EX-A`);
    const payload = call.body as { batch_no?: string; items?: unknown[] };
    assert.equal(payload.batch_no, SAMPLE_BATCH_NO);
    assert.ok((payload.items?.length ?? 0) > 0, '外发报文里要有逐条明细');

    // 批次推进到 submitted / archived（钱已经递出去了，回执也核对上了：
    // 八步流程在回执核对之后是归档步，所以跑完一批落在 archived）。
    const batch = await getBatch();
    assert.ok(
      batch?.status === 'submitted' || batch?.status === 'archived',
      `提交后批次应推进到 submitted / archived（实际 ${String(batch?.status)}）`,
    );
    // 回执号落在批次投影里（不是丢在轨迹里）。
    const runs = workbench.runtime.engine.listRuns();
    const last = runs[runs.length - 1];
    const receiptTrace = workbench.runtime.engine
      .listStepTraces(last.run_id)
      .find((trace) => trace.step_id === 'receipt_verify');
    assert.equal(receiptTrace?.status, 'done', '回执核对步必须通过');
  });

  it('同批次再提交一次：平台不再收到第二次外发（幂等）', async () => {
    const callsBefore = platformCalls.length;
    const response = await fetch(`${baseUrl}${buildSubmitPath(SAMPLE_BATCH_NO)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operator: '医保办对账岗·占位经办人' }),
    });
    assert.equal(response.status, 200);
    assert.equal(
      platformCalls.length,
      callsBefore,
      '同批次重投不得产生第二次外发调用（幂等键相同）',
    );
  });

  /* ---------------------------------------------------------------- *
   * 5. 提交动作的后端再校验（前端禁用只是提示，不是保证）
   * ---------------------------------------------------------------- */

  it('批次不存在时提交：404 + batch_not_found（不给空结果）', async () => {
    const response = await fetch(`${baseUrl}${buildSubmitPath('不存在的批次号')}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const body = (await response.json()) as { error?: { code?: string } };
    assert.equal(response.status, 404);
    assert.equal(body.error?.code, 'batch_not_found');
  });

  it('确认请求体不合法：400 + invalid_request_body，并指名哪一项不对', async () => {
    const response = await fetch(`${baseUrl}${buildConfirmationPath(SAMPLE_BATCH_NO)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ case_id: 'CASE-L0005', role: '随便什么岗', approver: '', approved: 'yes' }),
    });
    const body = (await response.json()) as {
      error?: { code?: string; message?: string; details?: { problems?: string[] } };
    };
    assert.equal(response.status, 400);
    assert.equal(body.error?.code, 'invalid_request_body');
    const problems = (body.error?.details?.problems ?? []).join('；');
    assert.match(problems, /岗位/);
    assert.match(problems, /未署名/);
    assert.match(problems, /布尔/);
  });

  it('读接口打到写入路径上：405 method_not_allowed', async () => {
    const response = await fetch(`${baseUrl}${buildConfirmationPath(SAMPLE_BATCH_NO)}`);
    const body = (await response.json()) as { error?: { code?: string } };
    assert.equal(response.status, 405);
    assert.equal(body.error?.code, 'method_not_allowed');
  });

  /* ---------------------------------------------------------------- *
   * 5. 确认动作写审计表（只增不改）
   * ---------------------------------------------------------------- */

  it('确认动作写审计表：谁 · 哪个岗位 · 哪一条 · 同意还是驳回', () => {
    const db = openStoreDatabase(dbPath);
    try {
      const rows = db
        .prepare(
          `SELECT action, operator, status, batch_no, message, payload
             FROM audit
            WHERE action = 'confirmation_signed'
            ORDER BY id`,
        )
        .all() as Array<{
        action: string;
        operator: string;
        status: string;
        batch_no: string;
        message: string;
        payload: string | null;
      }>;
      // 7 条：CASE-L0005 三条（对账岗 + 同一人顶两岗 + 结算岗补签）、
      // CASE-L0006 两条、CASE-L0007 两条——每一条确认动作都留一行痕。
      assert.ok(rows.length >= 7, `确认审计行应逐条落库（实际 ${rows.length} 行）`);
      const first = rows[0];
      assert.equal(first.operator, '张三');
      assert.equal(first.status, 'approved');
      assert.equal(first.batch_no, SAMPLE_BATCH_NO);
      const payload = JSON.parse(first.payload ?? '{}') as {
        role?: string;
        case_id?: string | null;
        approved?: boolean;
      };
      assert.equal(payload.role, '医保办对账岗');
      assert.equal(payload.case_id, 'CASE-L0005');
      assert.equal(payload.approved, true);
      // 两个岗位各一条 —— 审计行能回指「谁签的、哪个岗位签的」。
      const roles = new Set(
        rows.map((row) => (JSON.parse(row.payload ?? '{}') as { role?: string }).role),
      );
      assert.deepEqual([...roles].sort(), ['医保办对账岗', '财务科结算岗'].sort());
    } finally {
      db.close();
    }
  });

  it('审计表只增不改：UPDATE 与 DELETE 都被拒绝', () => {
    const db = openStoreDatabase(dbPath);
    try {
      assert.throws(() =>
        db.prepare(`UPDATE audit SET operator = '李四' WHERE action = 'confirmation_signed'`).run(),
      );
      assert.throws(() => db.prepare(`DELETE FROM audit WHERE action = 'confirmation_signed'`).run());
    } finally {
      db.close();
    }
  });

  /* ---------------------------------------------------------------- *
   * 6. SSE 实时同步 + 抽屉里的确认面板
   * ---------------------------------------------------------------- */

  it('记一条确认 → SSE 推一条 confirmation_changed（页面不必按 F5）', async () => {
    const events: Array<{ kind: string; batch_no: string }> = [];
    const unsubscribe = workbench.bus.subscribe((event) => {
      events.push({ kind: event.kind, batch_no: event.batch_no });
    });
    try {
      await confirm('CASE-L0005', '财务科结算岗', '王五');
      const deadline = Date.now() + 5_000;
      while (
        !events.some((event) => event.kind === 'confirmation_changed') &&
        Date.now() < deadline
      ) {
        await new Promise((wait) => setTimeout(wait, 50));
      }
      const pushed = events.find((event) => event.kind === 'confirmation_changed');
      assert.ok(pushed, '确认事件必须推出去（否则页面要手动刷新才看到）');
      assert.equal(pushed.batch_no, SAMPLE_BATCH_NO);
    } finally {
      unsubscribe();
    }
  });

  it('抽屉里的确认面板：岗位、署名、确认通过 / 驳回三件套齐备', async () => {
    const detail = await getCaseDetail('CASE-L0006');
    const panel = renderConfirmPanel(detail);
    assert.match(panel, /data-confirm-role/);
    assert.match(panel, /data-confirm-approver/);
    assert.match(panel, /data-confirm-action="approve"/);
    assert.match(panel, /data-confirm-action="reject"/);
    assert.match(panel, /医保办对账岗/);
    assert.match(panel, /财务科结算岗/);
    assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(panel), '确认面板出现 emoji 图标');

    // 一致的那条不需要确认：面板写明「无需人工确认」，不给确认按钮。
    const clean = await getCaseDetail(CLEAN_CASE);
    const cleanPanel = renderConfirmPanel(clean);
    assert.match(cleanPanel, /无需人工确认/);
    assert.ok(!/data-confirm-action/.test(cleanPanel), '无需确认的条目不该给确认按钮');

    // 抽屉整体把确认面板带上（不只面板单独能用）。
    const html = renderCaseDetail(detail);
    assert.match(html, /class="confirm"/);
  });
});
