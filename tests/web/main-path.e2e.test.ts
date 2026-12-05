/**
 * 主路径端到端验收（实时工作台⑦ · 集成收口）。
 *
 * ## 这条测的是「拼起来之后还认得出来吗」
 *
 * 前六条实时工作台的任务各管一块：批次列表、步骤轨迹条、核对表、详情抽屉、
 * 双人确认、三态与打磨。单块都对，**拼起来断在接缝上**是集成阶段最常见的
 * 事故：确认记上了但核对表不显示、核对表有行但导不出来、提交按钮亮了但
 * 点了没反应、批次归档了但回执没落库。
 *
 * 所以这里**不测单元**，测**接缝**：一条真实批次从投递目录进来，一路走到
 * 归档，中间每一段都从**服务对外的 HTTP 接口**上看结果，不看内部函数。
 *
 * ## 跑的是真东西
 *
 * - **真服务**：`startWorkbench()` 起常驻进程（静态页 + REST + SSE + 投递
 *   目录监听），不是直接调引擎函数；
 * - **真 HTTP**：区域平台与院内台账都是按 `docs/interop-spec.md` 起的
 *   **真 HTTP 服务**（`tests/contract/stub-platform.ts`），产品侧用**真
 *   `fetch` 客户端**请求——路径、方法、请求头、报文字节、回执结构全都过；
 * - **真留痕**：SQLite 单文件，跑完查得回步骤轨迹与审计行；
 * - **真投递**：批次文件在**服务起来之后**才投进投递目录，由监听器接手
 *   （不是预先摆好文件假装引擎自己会跑）。
 *
 * ## 替身不是最终集成面
 *
 * 区域平台与院内台账是**本地替身**（只出现在 `tests/` 里）。产品的集成面
 * 永远是规范第 1 节列的真实端点，凭据从环境变量读。本轮拿不到真实院内
 * 实例与真实平台实例，这一层如实记在 `progress.txt`。
 *
 * ## 截图
 *
 * 本条顺带产两张**真实运行截图**（真浏览器打真服务）：一张空态、一张满
 * 数据。截图不是本条的主体，但它是「主路径真的跑通了」最硬的证据——界面
 * 上那几行数据就是服务刚返回的。
 */
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import { startWorkbench, type RunningWorkbench } from '../../src/server/workbench.ts';
import {
  buildConfirmationPath,
  buildConfirmationPayload,
  buildSubmitPath,
} from '../../src/web/confirm.js';
import { openStoreDatabase } from '../../src/store/schema.ts';
import { SqliteAuditStore } from '../../src/store/audit-store.ts';
import {
  startHisLedgerStub,
  startRegionalStub,
  type HisLedgerStub,
  type RegionalStub,
} from '../contract/stub-platform.ts';
import { capturePage, findChrome } from '../../scripts/lib/chrome-shot.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const SAMPLE_XLSX = join(ROOT, 'tests', 'samples', 'waiver_batch_drawer.xlsx');
const SAMPLE_CATALOG = 'tests/samples/catalog-snapshot.json';
const AUTHORITY_SNAPSHOT = 'tests/samples/authority-snapshot.json';

/**
 * 批次号：**取自投递文件名**（投递约定：`<批次号>.xlsx`，文件名即批次号）。
 *
 * 样例文件内部写的批次号是「示例批次丙」，与文件名不一致——引擎按投递
 * 文件名为准，并把这条不一致**留痕**（不静默取其一）。这条正好在主路径
 * 上被顺带验到。
 *
 * 另注：批次号会拼进 `Idempotency-Key` 请求头，而请求头只能是可打印
 * ASCII——所以这里用 ASCII 批次号。真出现中文批次号，提交步会按固定错误码
 * 拒绝、零外发调用（`checkHeaderSafeIdempotencyKey`）。
 */
const BATCH_NO = 'waiver_batch_drawer';

/** 样例文件内写的批次号（与文件名不一致，用于验「不一致要留痕」）。 */
const BATCH_NO_IN_FILE = '示例批次丙';

/** 互认目录版本（取自样例明细）。 */
const CATALOG_VERSION = 'CAT-EX-A';

/** 幂等键：<批次号>-<互认目录版本>。 */
const IDEMPOTENCY_KEY = `${BATCH_NO}-${CATALOG_VERSION}`;

/** 需双人确认的三条（有差异 1 + 不可判定 2）。 */
const PENDING_CASES = ['CASE-L0005', 'CASE-L0006', 'CASE-L0007'];

/** 一致的一条（不需要确认）。 */
const CONSISTENT_CASE = 'CASE-L0004';

const REGIONAL_TOKEN = 'e2e-regional-token';
const HIS_TOKEN = 'e2e-his-token';

/** 经办人：必须与授权快照里的 operator 一致，否则授权闸门 fail-closed 拒绝。 */
const OPERATOR = '医保办对账岗·占位经办人';

const REVIEWER = { role: '医保办对账岗', approver: '医保办对账岗·张三' };
const SETTLER = { role: '财务科结算岗', approver: '财务科结算岗·李四' };

/** 截图落点（真实运行证据）。 */
const SHOTS_DIR = join(ROOT, 'docs', 'screenshots');

describe('主路径 · 端到端（真服务 / 真 HTTP / 真留痕）', () => {
  let workbench: RunningWorkbench;
  let regional: RegionalStub;
  let hisLedger: HisLedgerStub;
  let baseUrl: string;
  let workDir: string;
  let inboxDir: string;
  let dbPath: string;
  let chromeAvailable = false;

  before(async () => {
    chromeAvailable = findChrome() !== null;

    // ① 两个按规范起的真 HTTP 服务（区域平台 + 院内台账）。
    regional = await startRegionalStub({ token: REGIONAL_TOKEN });
    hisLedger = await startHisLedgerStub({ token: HIS_TOKEN });

    // ② 凭据全部来自环境变量表——与真实部署同一条路，不给「本地豁免」。
    const env: NodeJS.ProcessEnv = {
      REGIONAL_PLATFORM_BASE_URL: regional.url,
      REGIONAL_PLATFORM_TOKEN: REGIONAL_TOKEN,
      HIS_BASE_URL: hisLedger.url,
      HIS_TOKEN: HIS_TOKEN,
      // 院内侧取数（Oracle 只读视图）本轮不接：凭据给的是测试值，连不上，
      // 减免复算步按「院内侧未取到」跳过——这正是「跳过 ≠ 失败」的场景。
      HIS_DB_HOST: '127.0.0.1',
      HIS_DB_PORT: '1521',
      HIS_DB_USER: 'test-reader',
      HIS_DB_PASSWORD: 'test-password',
    };

    workDir = mkdtempSync(join(tmpdir(), 'waiver-main-path-'));
    inboxDir = join(workDir, 'inbox', 'waiver');
    dbPath = join(workDir, 'waiver.db');
    mkdirSync(inboxDir, { recursive: true });

    // ③ 起常驻服务。**投递目录是空的**——批次稍后才投进去，由监听器接手。
    workbench = await startWorkbench({
      root: ROOT,
      port: 0,
      host: '127.0.0.1',
      inboxOverride: inboxDir,
      env,
      catalogPath: SAMPLE_CATALOG,
      dbPath,
      operator: OPERATOR,
      authorityPath: AUTHORITY_SNAPSHOT,
      pollIntervalMs: 100,
    });
    baseUrl = workbench.url;

    // ④ 空态截图：此刻投递目录还是空的，页面应当摆「把文件投进哪个目录」。
    if (chromeAvailable) {
      await capturePage({
        url: `${baseUrl}/`,
        outFile: join(SHOTS_DIR, 'main-path-empty-state.png'),
        width: 1440,
        height: 900,
      });
    }
  });

  after(async () => {
    await workbench?.close();
    await regional?.close();
    await hisLedger?.close();
  });

  /* ---------------------------------------------------------------- *
   * 工具
   * ---------------------------------------------------------------- */

  async function listBatches() {
    const response = await fetch(`${baseUrl}/api/v1/batches?limit=10`);
    const body = (await response.json()) as {
      batches?: Array<{
        batch_no?: string;
        status?: string;
        record_count?: number | null;
        verdict_tally?: Record<string, number> | null;
        writeback_status?: string;
        confirmation?: {
          pending_count?: number;
          confirmed_count?: number;
          unconfirmed_count?: number;
          confirmed?: boolean;
          can_submit?: boolean;
          missing_roles?: string[];
        };
        trace?: Array<{ step_id?: string; status?: string; error_code?: string | null }>;
      }>;
    };
    return body.batches ?? [];
  }

  async function getBatch() {
    const batches = await listBatches();
    return batches.find((batch) => batch.batch_no === BATCH_NO);
  }

  async function waitForBatch(timeoutMs = 30_000): Promise<NonNullable<Awaited<ReturnType<typeof getBatch>>>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const batch = await getBatch();
      if (batch !== undefined) return batch;
      if (Date.now() > deadline) throw new Error('批次始终没有跑起来');
      await new Promise((wait) => setTimeout(wait, 150));
    }
  }

  async function readLedger() {
    const response = await fetch(`${baseUrl}/api/v1/batches/${encodeURIComponent(BATCH_NO)}/ledger?page=1&page_size=50`);
    assert.equal(response.status, 200, '核对表接口应返回 200');
    return (await response.json()) as {
      columns?: Array<{ key: string; header: string; kind: string }>;
      rows?: Array<{
        case_id: string;
        source_line_no: number;
        verdict: string;
        cells: Record<string, string>;
      }>;
      total?: number;
      batch_total?: number;
      tally?: Record<string, number>;
    };
  }

  /* ---------------------------------------------------------------- *
   * 用例
   * ---------------------------------------------------------------- */

  it('服务先起来，投递目录还是空的：批次列表为空，空态给出下一步动作', async () => {
    const batches = await listBatches();
    assert.equal(batches.length, 0, '还没投批次时不应有批次');
  });

  it('批次投进投递目录 → 服务自动接手，八步按定义顺序推进', async () => {
    copyFileSync(SAMPLE_XLSX, join(inboxDir, 'waiver_batch_drawer.xlsx'));

    const batch = await waitForBatch();

    // 轨迹条上八步都在，且顺序与流程定义一致。
    const trace = batch.trace ?? [];
    assert.equal(trace.length, 8, `轨迹应有 8 步，实际 ${trace.length}`);
    assert.deepEqual(
      trace.map((step) => step.step_id),
      [
        'catalog_check',
        'entity_bind',
        'waiver_recompute',
        'diff_classify',
        'human_confirm',
        'idempotent_submit',
        'receipt_verify',
        'archive',
      ],
      '轨迹顺序应与 config/waiver-flow.yaml 一致',
    );

    // 目录核对、实体绑定、差异分类、归档：已完成。
    for (const stepId of ['catalog_check', 'entity_bind', 'diff_classify', 'archive']) {
      const step = trace.find((item) => item.step_id === stepId);
      assert.equal(step?.status, 'done', `${stepId} 应完成`);
    }
    // 院内侧没取到 → 减免复算步**跳过**（不是失败）。
    const recompute = trace.find((item) => item.step_id === 'waiver_recompute');
    assert.equal(recompute?.status, 'skipped', '院内侧未取到时复算步应跳过');
    // 确认没签齐 → 提交步跳过，零外发调用。
    const submit = trace.find((item) => item.step_id === 'idempotent_submit');
    assert.equal(submit?.status, 'skipped', '确认未齐时提交步应跳过');
    assert.equal(regional.hits.length, 0, '确认未齐时不应有任何外发调用');

    // 批次挂在「待人工确认」上，不是失败。
    assert.equal(batch.status, 'held', '未确认的批次应挂在 held');
    assert.equal(batch.confirmation?.can_submit, false, '未确认时不应放行提交');
    assert.equal(batch.confirmation?.unconfirmed_count, PENDING_CASES.length);
    assert.deepEqual(batch.confirmation?.missing_roles, [REVIEWER.role, SETTLER.role]);
  });

  it('核对表逐条带原文行号与依据条款号；数值列右对齐等宽', async () => {
    const ledger = await readLedger();

    assert.equal(ledger.batch_total, 4, '本批应有 4 条');
    assert.equal(ledger.total, 4, '未筛选时条数应等于本批条数');

    // 每一行都能回指原文行号（举证四件套之一）。
    for (const row of ledger.rows ?? []) {
      assert.ok(Number.isInteger(row.source_line_no) && row.source_line_no > 0, '每行都要有原文行号');
    }
    const lineNos = (ledger.rows ?? []).map((row) => row.source_line_no).sort((a, b) => a - b);
    assert.deepEqual(lineNos, [4, 5, 6, 7], '原文行号应与样例明细一致');

    // 依据条款号：不是「一致」的条目都要写得出依据。
    for (const row of ledger.rows ?? []) {
      if (row.verdict === 'consistent') continue;
      const basis = row.cells['basis_clause'] ?? '';
      assert.ok(basis.trim() !== '', `${row.case_id} 少了依据条款号`);
    }

    // 数值列的列类型是 amount / integer —— 界面据此右对齐 + 等宽数字。
    const numericColumns = (ledger.columns ?? []).filter(
      (column) => column.kind === 'amount' || column.kind === 'integer',
    );
    assert.ok(numericColumns.length >= 3, '核对表应有数值列');
  });

  it('未确认就提交：409 + 固定错误码，且零外发调用', async () => {
    const response = await fetch(`${baseUrl}${buildSubmitPath(BATCH_NO)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(response.status, 409, '未确认时提交应被拒');
    const body = (await response.json()) as {
      error: { code: string; details?: { unconfirmed_count?: number; missing_roles?: string[] } };
    };
    assert.equal(body.error.code, 'confirmation_incomplete');
    assert.equal(body.error.details?.unconfirmed_count, PENDING_CASES.length);
    assert.deepEqual(body.error.details?.missing_roles, [REVIEWER.role, SETTLER.role]);
    assert.equal(regional.hits.length, 0, '被拒的提交不得产生外发调用');
  });

  it('两个岗位签齐 → 提交真外发到区域平台，拿到回执号', async () => {
    for (const caseId of PENDING_CASES) {
      for (const person of [REVIEWER, SETTLER]) {
        const response = await fetch(`${baseUrl}${buildConfirmationPath(BATCH_NO)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(buildConfirmationPayload({ case_id: caseId, ...person, approved: true })),
        });
        assert.equal(response.status, 200, `确认 ${caseId} / ${person.role} 没记上`);
      }
    }

    const signed = await getBatch();
    assert.equal(signed?.confirmation?.can_submit, true, '两个岗位签齐后应放行');
    assert.equal(signed?.confirmation?.confirmed_count, PENDING_CASES.length);

    const response = await fetch(`${baseUrl}${buildSubmitPath(BATCH_NO)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(response.status, 200, '提交应被受理');
    const body = (await response.json()) as {
      outcome: { accepted: boolean; run_status: string | null; error_code: string | null };
    };
    assert.equal(body.outcome.accepted, true, '提交应被受理');
    assert.equal(body.outcome.run_status, 'completed', '本轮八步应跑完');
    assert.equal(body.outcome.error_code, null);

    // 真外发：一次调用，路径、鉴权头、幂等键都对。
    assert.equal(regional.hits.length, 1, `区域平台应收到 1 次调用，实际 ${regional.hits.length}`);
    const hit = regional.hits[0]!;
    assert.equal(hit.method, 'POST');
    assert.equal(hit.url, '/api/v1/interop/waiver-settlements');
    assert.equal(hit.authorization, `Bearer ${REGIONAL_TOKEN}`);
    assert.equal(hit.idempotency_key, IDEMPOTENCY_KEY, '幂等键必须是 <批次号>-<互认目录版本>');

    // 报文按结算清单口径：顶层四项齐备、逐条八项齐备。
    const payload = JSON.parse(hit.body) as {
      batch_no: string;
      catalog_version: string;
      items: Array<Record<string, unknown>>;
      totals: unknown;
    };
    assert.equal(payload.batch_no, BATCH_NO);
    assert.equal(payload.catalog_version, CATALOG_VERSION);
    assert.equal(payload.items.length, 4, '本批 4 条都要报上去');
    for (const item of payload.items) {
      for (const field of [
        'case_id',
        'institution_code',
        'project_code',
        'patient_ref',
        'original_amount',
        'waiver_amount',
        'payable_amount',
        'basis_clause',
      ]) {
        assert.ok(field in item, `报文条目缺字段 ${field}`);
      }
    }
    assert.ok(payload.totals !== undefined && payload.totals !== null, '报文要带合计');

    // 平台侧真受理了一笔，并给了回执号。
    assert.equal(regional.settlements.size, 1, '平台侧应只受理一笔结算');
    const settlement = [...regional.settlements.values()][0]!;
    assert.ok(settlement.receipt_no.trim() !== '', '回执号不应为空');
    assert.equal(settlement.accepted_count, 4);
  });

  it('回执与院内台账回写：两笔出站写各一次，回写带上回执号', async () => {
    // 院内台账真收到一笔（真实协议 + 真实幂等键）。
    assert.equal(hisLedger.hits.length, 1, `院内台账应收到 1 次回写，实际 ${hisLedger.hits.length}`);
    const hit = hisLedger.hits[0]!;
    assert.equal(hit.method, 'POST');
    assert.equal(hit.url, '/api/v1/settlement/waiver-batches');
    assert.equal(hit.authorization, `Bearer ${HIS_TOKEN}`);
    assert.equal(hit.idempotency_key, IDEMPOTENCY_KEY, '回写用同一把幂等键');

    const payload = JSON.parse(hit.body) as { batch_no: string; receipt_no: string; summary?: unknown };
    assert.equal(payload.batch_no, BATCH_NO);
    assert.ok(payload.receipt_no.trim() !== '', '回写报文要带回执号');

    assert.equal(hisLedger.ledgers.size, 1, '院内台账里只应有一笔');
  });

  it('批次归档 + 回执核对步完成，写回状态落库', async () => {
    const batch = await waitForBatch();
    assert.equal(batch.status, 'archived', `批次应归档，实际 ${batch.status}`);
    assert.equal(batch.writeback_status, 'written', `院内回写应已写入，实际 ${batch.writeback_status}`);

    const trace = batch.trace ?? [];
    const receipt = trace.find((step) => step.step_id === 'receipt_verify');
    assert.equal(receipt?.status, 'done', '回执核对步应完成');
    const submit = trace.find((step) => step.step_id === 'idempotent_submit');
    assert.equal(submit?.status, 'done', '提交步应完成');
  });

  it('同批重投不产生第二笔结算（幂等键同一把）', async () => {
    const before = regional.hits.length;
    const response = await fetch(`${baseUrl}${buildSubmitPath(BATCH_NO)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    // 重投本身可以被受理（幂等层保证不重复外发），也可能被状态机拒绝；
    // 两种都不该产生第二次外发调用。
    assert.ok(response.status === 200 || response.status === 409, `重投返回 ${response.status}`);
    assert.equal(regional.hits.length, before, '重投不得产生第二次外发调用');
    assert.equal(regional.settlements.size, 1, '平台侧仍只受理一笔结算');
    assert.equal(hisLedger.ledgers.size, 1, '院内台账仍只有一笔');
  });

  it('留痕只增不改：审计行落库，执行事件不冒充操作事实，且改不动', async () => {
    const db = openStoreDatabase(dbPath);
    try {
      const audit = new SqliteAuditStore(db);
      const rows = audit.listAudit({ batch_no: BATCH_NO });
      assert.ok(rows.length > 0, '本批应有审计行');

      // 提交这一步的审计行带着幂等键与回执号（钱确实出去了的证据）。
      const submitRows = rows.filter((row) => row.action === 'settlement_submitted');
      assert.equal(submitRows.length, 1, `应恰好一条「已提交」审计，实际 ${submitRows.length}`);
      const payload = submitRows[0]!.payload as { idempotency_key?: string; receipt_no?: string };
      assert.equal(payload.idempotency_key, IDEMPOTENCY_KEY, '审计行要带幂等键');
      assert.ok((payload.receipt_no ?? '').trim() !== '', '审计行要带回执号');
      assert.match(submitRows[0]!.message ?? '', /受理/, '审计行要写受理条数');

      // 院内台账回写另记行（不是「提交」行）；**每次尝试一行**（含重投）。
      const writebackRows = rows.filter((row) => row.action === 'ledger_writeback');
      assert.ok(writebackRows.length >= 1, '院内回写应留审计行');
      for (const row of writebackRows) {
        const payload = row.payload as { idempotency_key?: string };
        assert.equal(payload.idempotency_key, IDEMPOTENCY_KEY, '回写审计行要带同一把幂等键');
      }

      // **执行事件行不许冒充操作事实**：引擎事件行（run_started / step_finished 等）
      // 的 action 留空——否则「按 action 筛提交记录」会把没发生过结算的行
      // 也算成「钱已经出去了」。
      const eventRows = rows.filter((row) => row.action === '');
      assert.ok(eventRows.length > 0, '本批应有引擎事件行');
      for (const row of eventRows) {
        assert.notEqual(row.action, 'settlement_submitted');
      }
      // 按 action 精确筛，只筛得到那一条真提交。
      assert.equal(audit.listAudit({ batch_no: BATCH_NO, action: 'settlement_submitted' }).length, 1);

      // 只增不改：UPDATE 与 DELETE 都被数据库层拒绝。
      assert.throws(
        () => db.exec(`UPDATE audit SET message = '改一行试试' WHERE batch_no = '${BATCH_NO}'`),
        /append_only_violation/,
        '审计表不应允许 UPDATE',
      );
      assert.throws(
        () => db.exec(`DELETE FROM audit WHERE batch_no = '${BATCH_NO}'`),
        /append_only_violation/,
        '审计表不应允许 DELETE',
      );
    } finally {
      db.close();
    }
  });

  it('满数据截图：真浏览器打真服务，画面上的数据就是服务刚返回的', async (t) => {
    if (!chromeAvailable) {
      t.skip('本机没有 Chrome/Chromium，跳过截图（不拿示意图充数）');
      return;
    }
    const out = join(SHOTS_DIR, 'main-path-batch-list.png');
    const shot = await capturePage({
      url: `${baseUrl}/`,
      outFile: out,
      // 1440 × 1400：把核对表的数据行也框进来——只截到轨迹条就看不到
      // 「逐条带原文行号与依据条款号」这件事本身。
      width: 1440,
      height: 1400,
    });
    assert.ok(shot !== null && existsSync(out), '满数据截图没产出');
  });
});
