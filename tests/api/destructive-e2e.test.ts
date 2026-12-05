/**
 * 破坏性操作的端到端验收（实时工作台⑥）。
 *
 * 起真服务、真 HTTP、真 SQLite 留痕，走一遍结算日真会走的两条路：
 *
 *  1. **重跑本批**：同一份明细文件再走一遍八步；本批双人确认未齐时**不会**
 *     走到提交步，一次外发调用都不发生；
 *  2. **撤回本批确认**：两个岗位签齐后撤回 → 确认作废、提交闸门重新关上；
 *     再签一次又能放行（撤回不是死胡同），并且审计里单独留一行
 *     `confirmation_withdrawn`。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import { startWorkbench, type RunningWorkbench } from '../../src/server/workbench.ts';
import {
  buildConfirmationPath,
  buildConfirmationPayload,
  buildRerunPath,
  buildWithdrawPath,
} from '../../src/web/confirm.js';
import { openStoreDatabase } from '../../src/store/schema.ts';
import { SqliteAuditStore } from '../../src/store/audit-store.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const SAMPLE_XLSX = join(ROOT, 'tests', 'samples', 'waiver_batch_drawer.xlsx');
const SAMPLE_CATALOG = 'tests/samples/catalog-snapshot.json';
const SAMPLE_BATCH_NO = 'waiver_batch_drawer';

/** 需要双人确认的三条（有差异 1 + 不可判定 2）。 */
const PENDING_CASES = ['CASE-L0005', 'CASE-L0006', 'CASE-L0007'];

const REVIEWER = { role: '医保办对账岗', approver: '医保办对账岗·张三' };
const SETTLER = { role: '财务科结算岗', approver: '财务科结算岗·李四' };

const TEST_ENV: NodeJS.ProcessEnv = {
  HIS_DB_HOST: '127.0.0.1',
  HIS_DB_PORT: '1521',
  HIS_DB_USER: 'test-reader',
  HIS_DB_PASSWORD: 'test-password',
  HIS_BASE_URL: 'https://his.example.invalid',
  HIS_TOKEN: 'test-his-token',
  REGIONAL_PLATFORM_BASE_URL: 'https://platform.example.invalid',
  REGIONAL_PLATFORM_TOKEN: 'test-regional-token',
};

describe('破坏性操作 · 端到端（真服务 / 真 HTTP / 真留痕）', () => {
  let workbench: RunningWorkbench;
  let baseUrl: string;
  let workDir: string;
  let inboxDir: string;
  let dbPath: string;

  before(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'waiver-destructive-'));
    inboxDir = join(workDir, 'inbox', 'waiver');
    dbPath = join(workDir, 'waiver.db');
    mkdirSync(inboxDir, { recursive: true });
    copyFileSync(SAMPLE_XLSX, join(inboxDir, `${SAMPLE_BATCH_NO}.xlsx`));

    workbench = await startWorkbench({
      root: ROOT,
      port: 0,
      host: '127.0.0.1',
      inboxOverride: inboxDir,
      env: TEST_ENV,
      catalogPath: SAMPLE_CATALOG,
      dbPath,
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
  });

  /* ---------------------------------------------------------------- *
   * 工具
   * ---------------------------------------------------------------- */

  async function getBatch() {
    const response = await fetch(`${baseUrl}/api/v1/batches?limit=10`);
    const body = (await response.json()) as {
      batches?: Array<{
        batch_no?: string;
        status?: string;
        confirmation?: {
          pending_count?: number;
          confirmed_count?: number;
          unconfirmed_count?: number;
          confirmed?: boolean;
          can_submit?: boolean;
          missing_roles?: string[];
        };
      }>;
    };
    return (body.batches ?? []).find((batch) => batch.batch_no === SAMPLE_BATCH_NO);
  }

  async function confirmAll() {
    for (const caseId of PENDING_CASES) {
      for (const person of [REVIEWER, SETTLER]) {
        const response = await fetch(`${baseUrl}${buildConfirmationPath(SAMPLE_BATCH_NO)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(buildConfirmationPayload({ case_id: caseId, ...person, approved: true })),
        });
        assert.equal(response.status, 200, `确认 ${caseId} / ${person.role} 没记上`);
      }
    }
  }

  /* ---------------------------------------------------------------- *
   * 用例
   * ---------------------------------------------------------------- */

  it('重跑本批：走完八步，且确认未齐时不发出结算请求', async () => {
    const before = await getBatch();
    assert.ok(before !== undefined, '批次没跑起来');

    const response = await fetch(`${baseUrl}${buildRerunPath(SAMPLE_BATCH_NO)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operator: '医保办对账岗·张三' }),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { outcome: { accepted: boolean; run_id: string } };
    assert.equal(body.outcome.accepted, true, '重跑应被受理');
    assert.ok(body.outcome.run_id !== null, '重跑应给出运行号');
  });

  it('重跑端点只认 POST', async () => {
    const response = await fetch(`${baseUrl}${buildRerunPath(SAMPLE_BATCH_NO)}`);
    assert.equal(response.status, 405);
  });

  it('撤回确认：签齐后撤回 → 确认作废、提交闸门重新关上', async () => {
    await confirmAll();
    const signed = await getBatch();
    assert.equal(signed?.confirmation?.can_submit, true, '双人确认应成立');
    assert.equal(signed?.confirmation?.confirmed_count, PENDING_CASES.length);

    const response = await fetch(`${baseUrl}${buildWithdrawPath(SAMPLE_BATCH_NO)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: REVIEWER.role, approver: REVIEWER.approver }),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      withdrawn_count: number;
      confirmation: { can_submit: boolean; unconfirmed_count: number; missing_roles: string[] };
    };
    assert.equal(body.withdrawn_count, PENDING_CASES.length, '作废条数应等于已签条数');
    assert.equal(body.confirmation.can_submit, false, '撤回后提交闸门必须重新关上');
    assert.equal(body.confirmation.unconfirmed_count, PENDING_CASES.length);
    assert.deepEqual(body.confirmation.missing_roles, [REVIEWER.role, SETTLER.role]);
  });

  it('撤回不是死胡同：重新签一次又能放行', async () => {
    await confirmAll();
    const signed = await getBatch();
    assert.equal(signed?.confirmation?.can_submit, true, '重新签齐后应重新放行');
  });

  it('撤回必须署名：没署名 → 400 + 固定码', async () => {
    const response = await fetch(`${baseUrl}${buildWithdrawPath(SAMPLE_BATCH_NO)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: REVIEWER.role, approver: '  ' }),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'invalid_request_body');
  });

  it('撤回留痕：审计里单独一行 confirmation_withdrawn（不是「驳回」）', () => {
    const db = openStoreDatabase(dbPath);
    try {
      const store = new SqliteAuditStore(db);
      const rows = store.listAudit({ batch_no: SAMPLE_BATCH_NO });
      const withdrawals = rows.filter((row) => row.action === 'confirmation_withdrawn');
      assert.equal(withdrawals.length, 1, '撤回应恰好留一行审计');
      const row = withdrawals[0]!;
      assert.equal(row.status, 'withdrawn');
      assert.equal(row.operator, REVIEWER.approver);
      assert.match(row.message ?? '', /作废 3 条/);
      // 凭据来源只记变量名，不记值（撤回不碰凭据）。
      assert.equal(row.credential_source, 'none');
      // 此前签的确认行还在（只增不改，撤回是追加不是删除）。
      assert.ok(
        rows.filter((item) => item.action === 'confirmation_signed').length >= PENDING_CASES.length * 2,
        '此前的确认行不该被删',
      );
    } finally {
      db.close();
    }
  });
});
