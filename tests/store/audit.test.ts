/**
 * 存储②：审计只增不改 + 凭据来源审计（记变量名不记值）的单测。
 *
 * 这一层要证明的是四件事，缺一件都不算落地：
 *
 * 1. **凭据来源只记变量名**——审计行里出现的是 `REGIONAL_PLATFORM_TOKEN`
 *    这样的**环境变量名**，不是令牌本身；整库扫一遍，一个凭据值都搜不到。
 *    「想写值都写不进去」是结构性保证：白名单只认变量名，值写不进去。
 * 2. **只增不改**——追加之后改不动、删不掉（数据库层触发器），应用层
 *    也没有任何 update / delete 方法可调。
 * 3. **读接口能筛**——按批次 / 按操作人 / 按时间窗筛，筛出来的结果**按时间
 *    有序**（审计是给人事后顺着时间线看的，顺序乱了就没法看）。
 * 4. **三类人的操作各留一行**——提交、确认、回写重投，各产生一条审计记录，
 *    且走的是**真实产品路径**（引擎的提交步、引擎的确认入口、引擎的回写步），
 *    不是手搓的假数据。
 *
 * 另外钉住两条纪律：审计与步骤轨迹**分表**（执行事实与操作事实不混），
 * 以及引擎的 `RUN_EVENT_KINDS` 与存储层的审计 kind **对拍一致**。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  AUDIT_ACTION_LABELS_ZH,
  AUDIT_ACTION_VOCABULARY,
  AUDIT_ACTION_WORKFLOW_ACTION,
  AUDIT_ERROR_CODES,
  AUDIT_OPERATOR_ACTION_KIND,
  AuditStoreError,
  SqliteAuditStore,
  isAuditAction,
  parseCredentialSource,
  scanDatabaseForCredentialValues,
} from '../../src/store/audit-store.ts';
import { openStoreDatabase } from '../../src/store/schema.ts';
import { SqliteRunStore } from '../../src/store/sqlite-store.ts';
import { CREDENTIAL_ENV_VARS } from '../../src/store/credentials.ts';
import { createBusinessHandlers, type StepContext } from '../../src/workflow/handlers.ts';
import { WorkflowEngine, InMemoryRunStore } from '../../src/workflow/engine.ts';
import { RUN_EVENT_KINDS } from '../../src/workflow/engine.ts';
import { assertConfirmationRecord, decideCaseConfirmation } from '../../src/workflow/state.ts';
import { loadWorkflowDefinition } from '../../src/workflow/definition.ts';
import {
  HisPostError,
  resolveHisWritebackCredentials,
  writebackWaiverBatch,
  type HisPostClient,
} from '../../src/outbound/his-writeback.ts';
import type { ActionKind, StepDefinition } from '../../src/workflow/definition.ts';
import type { WaiverRecord } from '../../src/adapters/waiver-record.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(HERE, '..', '..');

/** 假凭据（只在本测试的进程内存在，不连任何真实系统）。 */
const ENV = {
  REGIONAL_PLATFORM_TOKEN: 'tok-regional-0123456789abcdef',
  HIS_BASE_URL: 'https://his.example.gov.cn',
  HIS_TOKEN: 'tok-his-0123456789abcdef',
  HIS_DB_HOST: 'his-db.internal',
  HIS_DB_PORT: '1521',
  HIS_DB_USER: 'his_reader',
  HIS_DB_PASSWORD: 'pw-his-0123456789abcdef',
} as NodeJS.ProcessEnv;

const OPERATOR = '医保办对账岗·占位经办人';
const BATCH_NO = 'DEMO-BATCH-0001';
const BATCH_NO_2 = 'DEMO-BATCH-0002';
const CATALOG_VERSION = 'CAT-DEMO-A';
const IDEMPOTENCY_KEY = `${BATCH_NO}-${CATALOG_VERSION}`;
const RECEIPT_NO = 'DEMO-BATCH-0001-0001';

/** 固定时钟（让审计行的时间可复现）。 */
const FIXED_NOW = new Date('2026-11-29T02:00:00.000Z');

/** 造一个内存库 + 一个审计存储。 */
function makeStore(operator = OPERATOR) {
  const db = openStoreDatabase(':memory:');
  const store = new SqliteAuditStore(db, { operator, now: () => FIXED_NOW, env: ENV });
  return { db, store };
}

/** 造一条脱敏样例记录（金额单位：分）。 */
const SAMPLE_RECORDS: WaiverRecord[] = [
  {
    case_id: 'CASE-0001',
    batch_no: BATCH_NO,
    institution_code: 'H000000000000010',
    project_code: 'PRJ-LAB-URATE',
    project_name: '尿常规',
    patient_ref: '脱敏居民-001',
    catalog_version: CATALOG_VERSION,
    original_amount: 22000,
    waiver_amount: 22000,
    payable_amount: 0,
    basis_clause: '第二十八条',
    source_line_no: 2,
    source_encoding: 'ooxml',
    row_status: 'ok',
    held_reason: null,
  },
];

/* ------------------------------------------------------------------ *
 * ① 凭据来源：只记变量名，不记值
 * ------------------------------------------------------------------ */

test('凭据来源只记环境变量名：三类动作各取到对应变量名，整库搜不到凭据值', () => {
  const { db, store } = makeStore();

  const submitted = store.recordSubmission({
    batch_no: BATCH_NO,
    receipt_no: RECEIPT_NO,
    idempotency_key: IDEMPOTENCY_KEY,
    catalog_version: CATALOG_VERSION,
    accepted_count: 1,
    rejected_count: 0,
  });
  const confirmed = store.recordConfirmation({
    batch_no: BATCH_NO,
    operator: '财务科结算岗·占位复核人',
    role: '财务科结算岗',
    case_id: 'CASE-0001',
    approved: true,
  });
  const written = store.recordWritebackRetry({
    batch_no: BATCH_NO,
    receipt_no: RECEIPT_NO,
    idempotency_key: IDEMPOTENCY_KEY,
    attempt: 2,
    is_retry: true,
    outcome: 'server_error',
    status: 'pending_writeback',
    error_code: 'his_writeback_failed',
  });

  // ① 记的是**变量名**，而且是各自动作真正用到的那把：
  assert.equal(submitted.credential_source, 'REGIONAL_PLATFORM_TOKEN');
  assert.equal(confirmed.credential_source, 'none');
  assert.equal(written.credential_source, 'HIS_TOKEN');

  // ② 库里一个凭据值都搜不到（扫的是整库所有 TEXT 列，不只是审计行）。
  const hits = scanDatabaseForCredentialValues(db, ENV);
  assert.deepEqual(hits, [], `库里出现了凭据值：${JSON.stringify(hits)}`);

  // ③ 变量名本身确实在白名单里（记的是本产品真读的那几把）。
  for (const row of [submitted, confirmed, written]) {
    const names = parseCredentialSource(row.credential_source);
    for (const name of names) {
      assert.ok(
        (CREDENTIAL_ENV_VARS as readonly string[]).includes(name),
        `凭据来源里的 ${name} 不在本产品读取的环境变量内`,
      );
    }
  }
});

test('错误消息里混进了令牌：落库前被抹成 ***，库里不留值', () => {
  const { db, store } = makeStore();
  const row = store.appendAudit({
    batch_no: BATCH_NO,
    action: 'settlement_submitted',
    operator: OPERATOR,
    message: `外发失败，令牌 ${ENV.REGIONAL_PLATFORM_TOKEN} 已被拒绝`,
    payload: { header: `Authorization: Bearer ${ENV.REGIONAL_PLATFORM_TOKEN}` },
  });

  assert.ok(row.message !== null);
  assert.ok(!row.message.includes(ENV.REGIONAL_PLATFORM_TOKEN), '消息里仍留着凭据值');
  assert.match(row.message, /\*\*\*/);
  assert.deepEqual(scanDatabaseForCredentialValues(db, ENV), []);
});

test('想写凭据值写不进去：白名单只认变量名，越界的两种写法都被拒且不落库', () => {
  const { db, store } = makeStore();
  const before = store.listAudit().length;

  // ① 「变量名=值」的形状。
  assert.throws(
    () =>
      store.appendAudit({
        batch_no: BATCH_NO,
        action: 'settlement_submitted',
        operator: OPERATOR,
        credential_source: `REGIONAL_PLATFORM_TOKEN=${ENV.REGIONAL_PLATFORM_TOKEN}`,
      }),
    (err: unknown) => {
      assert.ok(err instanceof AuditStoreError);
      assert.equal(err.code, AUDIT_ERROR_CODES.credentialSourceInvalid);
      assert.match(err.message, /只记变量名，不记值/);
      return true;
    },
  );

  // ② 白名单外的变量名（哪怕它确实是个环境变量，但不是本产品读的那几把）。
  assert.throws(
    () =>
      store.appendAudit({
        batch_no: BATCH_NO,
        action: 'settlement_submitted',
        operator: OPERATOR,
        credential_source: 'SOME_OTHER_SERVICE_TOKEN',
      }),
    (err: unknown) => {
      assert.ok(err instanceof AuditStoreError);
      assert.equal(err.code, AUDIT_ERROR_CODES.credentialSourceInvalid);
      assert.match(err.message, /不是本产品读取的环境变量名/);
      return true;
    },
  );

  // 被拒的行一行都没落库。
  assert.equal(store.listAudit().length, before);
  assert.deepEqual(scanDatabaseForCredentialValues(db, ENV), []);
});

test('动作不在固定词表内被拒（审计不许出现自由文本动作）', () => {
  const { store } = makeStore();
  assert.throws(
    () =>
      store.appendAudit({
        batch_no: BATCH_NO,
        action: '随便记点什么' as never,
        operator: OPERATOR,
      }),
    (err: unknown) => {
      assert.ok(err instanceof AuditStoreError);
      assert.equal(err.code, AUDIT_ERROR_CODES.actionUnknown);
      return true;
    },
  );
  assert.equal(store.listAudit().length, 0);
  assert.equal(isAuditAction('settlement_submitted'), true);
  assert.equal(isAuditAction('随便记点什么'), false);
});

/* ------------------------------------------------------------------ *
 * ② 只增不改
 * ------------------------------------------------------------------ */

test('审计行追加后改不动、删不掉：数据库层触发器直接拒绝', () => {
  const { db, store } = makeStore();
  const row = store.recordSubmission({
    batch_no: BATCH_NO,
    receipt_no: RECEIPT_NO,
    idempotency_key: IDEMPOTENCY_KEY,
    accepted_count: 1,
  });

  assert.throws(
    () => db.prepare('UPDATE audit SET operator = ? WHERE id = ?').run('换个人', row.id),
    /append_only_violation/,
    '审计行不允许被改写',
  );
  assert.throws(
    () => db.prepare('DELETE FROM audit WHERE id = ?').run(row.id),
    /append_only_violation/,
    '审计行不允许被删除',
  );

  // 改不动：原行还在。
  const after = store.listAudit();
  assert.equal(after.length, 1);
  assert.equal(after[0].operator, OPERATOR);
});

test('审计存储只暴露追加与读取：没有 update / delete 之类的方法', () => {
  const { store } = makeStore();
  const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(store)).filter(
    (name) => name !== 'constructor',
  );
  for (const method of methods) {
    assert.ok(
      !/^(update|delete|remove|patch|set|truncate|clear|drop|rewrite)/i.test(method),
      `审计存储不应暴露可改写的方法：${method}`,
    );
  }
  assert.ok(methods.includes('appendAudit'));
  assert.ok(methods.includes('listAudit'));
});

/* ------------------------------------------------------------------ *
 * ③ 读接口：筛选与时间有序
 * ------------------------------------------------------------------ */

test('读接口能按批次 / 操作人 / 时间窗筛，筛出来的结果按时间有序', () => {
  const { store } = makeStore('未署名经办人');

  // 故意**乱序**追加：审计的顺序必须由时间决定，不由写入顺序决定。
  const rows = [
    { at: '2026-11-28T23:00:00.000Z', batch: BATCH_NO, op: '医保办对账岗·甲', action: 'settlement_submitted' as const },
    { at: '2026-11-29T01:00:00.000Z', batch: BATCH_NO_2, op: '财务科结算岗·乙', action: 'confirmation_signed' as const },
    { at: '2026-11-29T02:00:00.000Z', batch: BATCH_NO, op: '财务科结算岗·乙', action: 'ledger_writeback' as const },
    { at: '2026-11-29T00:30:00.000Z', batch: BATCH_NO, op: '医保办对账岗·甲', action: 'confirmation_signed' as const },
    { at: '2026-11-29T03:00:00.000Z', batch: BATCH_NO_2, op: '医保办对账岗·甲', action: 'settlement_submitted' as const },
  ];
  for (const row of rows) {
    store.appendAudit({
      batch_no: row.batch,
      action: row.action,
      operator: row.op,
      at: row.at,
    });
  }

  // ① 全量：按时间升序。
  const all = store.listAudit();
  assert.equal(all.length, 5);
  assert.deepEqual(
    all.map((row) => row.at),
    [...rows.map((row) => row.at)].sort(),
    '筛选结果必须按时间有序',
  );
  for (let i = 1; i < all.length; i += 1) {
    assert.ok(all[i - 1].at <= all[i].at, '相邻两行的时间必须非递减');
  }

  // ② 按批次筛。
  const byBatch = store.listByBatch(BATCH_NO);
  assert.equal(byBatch.length, 3);
  assert.ok(byBatch.every((row) => row.batch_no === BATCH_NO));

  // ③ 按操作人筛。
  const byOperator = store.listByOperator('医保办对账岗·甲');
  assert.equal(byOperator.length, 3);
  assert.ok(byOperator.every((row) => row.operator === '医保办对账岗·甲'));

  // ④ 按时间窗筛（起点含、终点不含）。
  const window = store.listByTimeWindow('2026-11-29T00:30:00.000Z', '2026-11-29T02:00:00.000Z');
  assert.equal(window.length, 2);
  assert.deepEqual(
    window.map((row) => row.at),
    ['2026-11-29T00:30:00.000Z', '2026-11-29T01:00:00.000Z'],
  );

  // ⑤ 按动作筛。
  const submitted = store.listAudit({ action: 'settlement_submitted' });
  assert.equal(submitted.length, 2);
  assert.ok(submitted.every((row) => row.action === 'settlement_submitted'));

  // ⑥ 分页：limit + 游标（keyset）。游标是**行号**，所以用一批按时间顺序
  // 写入的行来验——乱序写入时「按时间取前两条」与「按行号取前两条」不是
  // 同两行，游标语义就说不清了。
  const paged = makeStore('未署名经办人');
  for (let index = 0; index < 5; index += 1) {
    paged.store.appendAudit({
      batch_no: BATCH_NO,
      action: 'settlement_submitted',
      operator: '医保办对账岗·甲',
      at: `2026-11-29T0${index}:00:00.000Z`,
    });
  }
  const firstPage = paged.store.listAudit({ limit: 2 });
  assert.equal(firstPage.length, 2);
  const nextPage = paged.store.listAudit({ limit: 2, cursor: firstPage[1].id });
  assert.equal(nextPage.length, 2);
  assert.ok(nextPage[0].id > firstPage[1].id, '游标之后的行必须更大');
  assert.deepEqual(
    [...firstPage, ...nextPage].map((row) => row.at),
    ['2026-11-29T00:00:00.000Z', '2026-11-29T01:00:00.000Z', '2026-11-29T02:00:00.000Z', '2026-11-29T03:00:00.000Z'],
    '两页拼起来必须还是按时间连续的',
  );
});

test('读接口的边界：limit 与时间窗不合法时指名报错，不静默返回空', () => {
  const { store } = makeStore();
  assert.throws(
    () => store.listAudit({ limit: 0 }),
    (err: unknown) => {
      assert.ok(err instanceof AuditStoreError);
      assert.equal(err.code, AUDIT_ERROR_CODES.recordInvalid);
      assert.match(err.message, /limit 必须是正整数/);
      return true;
    },
  );
  assert.throws(
    () => store.listAudit({ from: '昨天' }),
    (err: unknown) => {
      assert.ok(err instanceof AuditStoreError);
      assert.equal(err.code, AUDIT_ERROR_CODES.recordInvalid);
      assert.match(err.message, /不是可解析的时间戳/);
      return true;
    },
  );
});

/* ------------------------------------------------------------------ *
 * ④ 三类人的操作各留一行（走真实产品路径）
 * ------------------------------------------------------------------ */

/** 提交步的步骤定义（处理器不看它，只为接口完整）。 */
const SUBMIT_STEP = {
  id: 'idempotent_submit',
  name: '幂等提交',
  action: { kind: 'submit_settlement' },
  timeout_secs: 60,
} as unknown as StepDefinition;

const VERIFY_STEP = {
  id: 'verify_receipt',
  name: '回执核对',
  action: { kind: 'verify_receipt' },
  timeout_secs: 60,
} as unknown as StepDefinition;

/** 造一个能跑提交步 / 回写步的上下文。 */
function makeContext(batchNo = BATCH_NO): StepContext {
  const state: Record<string, unknown> = {
    batch_attrs: { confirm_ok: true },
    settlement_submission: {
      batch_no: batchNo,
      catalog_version: CATALOG_VERSION,
      idempotency_key: `${batchNo}-${CATALOG_VERSION}`,
      items: [
        {
          case_id: 'CASE-0001',
          institution_code: 'H000000000000010',
          project_code: 'PRJ-LAB-URATE',
          patient_ref: '脱敏居民-001',
          original_amount: '220.00',
          waiver_amount: '220.00',
          payable_amount: '0.00',
          basis_clause: '第二十八条',
        },
      ],
    },
    settlement_receipt: {
      receipt_no: RECEIPT_NO,
      batch_no: batchNo,
      idempotency_key: `${batchNo}-${CATALOG_VERSION}`,
      accepted_count: 1,
      rejected: [],
    },
    classification: {
      tally: { consistent: 1, difference: 0, undetermined: 0, refuse: 0 },
      entries: [
        {
          case_id: 'CASE-0001',
          source_line_no: 2,
          verdict: 'consistent',
          basis_clauses: ['第二十八条'],
          his_side_note: null,
        },
      ],
      pending: [],
    },
  };
  return {
    run_id: 'RUN-AUDIT-0001',
    batch_no: batchNo,
    file_path: `/srv/settlement/inbox/waiver/${batchNo}/明细.xlsx`,
    batch_no_in_file: batchNo,
    encoding: 'ooxml',
    records: SAMPLE_RECORDS,
    state,
  };
}

test('提交：引擎的提交步外发成功后留一条「提交」审计（带回执号与幂等键）', async () => {
  const { store } = makeStore();
  const handlers = createBusinessHandlers({
    catalog: { resolve: () => null },
    outbound: {
      async claim() {
        return { key: IDEMPOTENCY_KEY, claimed: true };
      },
      async submit() {
        return {
          receipt_no: RECEIPT_NO,
          accepted_count: 1,
          rejected: [],
          batch_no: BATCH_NO,
          idempotency_key: IDEMPOTENCY_KEY,
        };
      },
    },
    audit: store,
  });
  const handler = handlers.get('submit_settlement' as ActionKind);
  assert.ok(handler, '提交步必须注册');

  const outcome = await handler(makeContext(), SUBMIT_STEP);
  assert.equal(outcome.status, 'done');

  const submitted = store.listAudit({ action: 'settlement_submitted' });
  assert.equal(submitted.length, 1, '提交动作必须恰好留一条审计');
  const row = submitted[0];
  assert.equal(row.batch_no, BATCH_NO);
  assert.equal(row.credential_source, 'REGIONAL_PLATFORM_TOKEN');
  const payload = row.payload as { receipt_no?: string; idempotency_key?: string };
  assert.equal(payload.receipt_no, RECEIPT_NO);
  assert.equal(payload.idempotency_key, IDEMPOTENCY_KEY);
});

test('确认：引擎的确认入口留一条「确认」审计（谁 · 哪个岗位 · 哪一条）', () => {
  const { store } = makeStore();
  const { definition } = loadWorkflowDefinition(join(PROJECT_ROOT, 'config', 'waiver-flow.yaml'));
  const engine = new WorkflowEngine({
    definition,
    handlers: createBusinessHandlers({ catalog: { resolve: () => null } }),
    store: new InMemoryRunStore(),
    audit: store,
  });

  // 真实确认语义：岗位在词表内、署名、时间非空，且两个岗位是两个人。
  const record = {
    case_id: 'CASE-0001',
    role: '医保办对账岗' as const,
    approver: '医保办对账岗·甲',
    approved: true,
    at: '2026-11-29T01:00:00.000Z',
  };
  assertConfirmationRecord(record);
  const decision = decideCaseConfirmation([record], 'CASE-0001');
  assert.equal(decision.confirmed, false, '只有一个岗位时双人确认不成立');
  assert.deepEqual(decision.missing_roles, ['财务科结算岗']);

  engine.recordConfirmation(BATCH_NO, record);

  const confirmed = store.listAudit({ action: 'confirmation_signed' });
  assert.equal(confirmed.length, 1, '确认动作必须恰好留一条审计');
  const row = confirmed[0];
  assert.equal(row.batch_no, BATCH_NO);
  assert.equal(row.operator, '医保办对账岗·甲');
  assert.equal(row.status, 'approved');
  assert.equal(row.credential_source, 'none');
  const payload = row.payload as { role?: string; approver?: string; case_id?: string };
  assert.equal(payload.role, '医保办对账岗');
  assert.equal(payload.approver, '医保办对账岗·甲');
  assert.equal(payload.case_id, 'CASE-0001');
});

test('回写重投：回写步失败重试后留一条「回写」审计（第几次尝试、结局、错误码）', async () => {
  const { store } = makeStore();
  // 院内台账一直连不上：重试到上限仍失败 → 这正是「待重投」的形态。
  const failingClient: HisPostClient = {
    async post() {
      throw new HisPostError('network', '院内回写网络失败（测试替身）');
    },
  };
  const handlers = createBusinessHandlers({
    catalog: { resolve: () => null },
    writeback: {
      async writeback(request) {
        return await writebackWaiverBatch({
          batch_no: request.batch_no,
          catalog_version: request.catalog_version,
          receipt_no: request.receipt_no,
          idempotency_key: request.idempotency_key,
          summary: request.summary,
          client: failingClient,
          credentials: resolveHisWritebackCredentials(ENV),
          env: ENV,
          max_attempts: 3,
          backoff_ms: 0,
          sleep: async () => {},
          now: () => FIXED_NOW,
        });
      },
    },
    audit: store,
  });
  const handler = handlers.get('verify_receipt' as ActionKind);
  assert.ok(handler, '回执核对步必须注册');

  const ctx = makeContext();
  const outcome = await handler(ctx, VERIFY_STEP);
  assert.equal(outcome.status, 'done', '回写失败不判核对失败');
  assert.equal(ctx.state['writeback_status'], 'pending_writeback');

  const written = store.listAudit({ action: 'ledger_writeback' });
  assert.equal(written.length, 1, '回写动作必须恰好留一条审计');
  const row = written[0];
  assert.equal(row.credential_source, 'HIS_TOKEN');
  assert.equal(row.status, 'pending_writeback');
  const payload = row.payload as { attempt?: number; is_retry?: boolean; outcome?: string };
  assert.equal(payload.attempt, 3, '重试到上限应记第 3 次');
  assert.equal(payload.is_retry, true, '第 2 次起就是重投');
  assert.ok(payload.outcome !== undefined && payload.outcome !== null);
});

test('四类动作各留一行：提交 / 确认 / 撤回 / 回写重投互不串行、互不覆盖', () => {
  const { store } = makeStore();
  store.recordSubmission({
    batch_no: BATCH_NO,
    receipt_no: RECEIPT_NO,
    idempotency_key: IDEMPOTENCY_KEY,
    accepted_count: 1,
  });
  store.recordConfirmation({
    batch_no: BATCH_NO,
    operator: '财务科结算岗·乙',
    role: '财务科结算岗',
    case_id: 'CASE-0001',
    approved: true,
  });
  // 撤回是第四类动作：作废此前的确认（留痕不删），不能写成「驳回」。
  store.recordConfirmationWithdrawal({
    batch_no: BATCH_NO,
    operator: '医保办对账岗·甲',
    role: '医保办对账岗',
    withdrawn_count: 1,
  });
  store.recordWritebackRetry({
    batch_no: BATCH_NO,
    attempt: 2,
    is_retry: true,
    outcome: 'server_error',
    status: 'pending_writeback',
  });

  const byAction = new Map<string, number>();
  for (const row of store.listAudit()) {
    byAction.set(row.action, (byAction.get(row.action) ?? 0) + 1);
  }
  assert.equal(byAction.size, 4, '四类动作各一行');
  for (const action of AUDIT_ACTION_VOCABULARY) {
    assert.equal(byAction.get(action), 1, `动作 ${action} 必须恰好一行`);
  }
  // 撤回行要写清「谁撤的、撤了几条」，否则事后只剩一堆看不出所以然的
  // 「已确认」记录。
  const withdrawal = store.listAudit().find((row) => row.action === 'confirmation_withdrawn');
  assert.ok(withdrawal !== undefined, '撤回必须留一行审计');
  assert.equal(withdrawal.status, 'withdrawn');
  assert.equal(withdrawal.operator, '医保办对账岗·甲');
  assert.match(withdrawal.message ?? '', /作废 1 条/);
  // 撤回不碰凭据（与确认同一类：人不经手令牌）。
  assert.equal(withdrawal.credential_source, 'none');
  // 中文标签齐备（界面直接用）。
  for (const action of AUDIT_ACTION_VOCABULARY) {
    assert.ok(AUDIT_ACTION_LABELS_ZH[action].length > 0);
    assert.ok(AUDIT_ACTION_WORKFLOW_ACTION[action].length > 0);
  }
});

/* ------------------------------------------------------------------ *
 * ⑤ 审计与步骤轨迹分表；词表对拍
 * ------------------------------------------------------------------ */

test('审计与步骤轨迹分表：写审计不写轨迹，写轨迹不写审计', () => {
  const { db, store } = makeStore();
  const runStore = new SqliteRunStore(db, { operator: OPERATOR, now: () => FIXED_NOW, env: ENV });

  store.recordSubmission({
    batch_no: BATCH_NO,
    receipt_no: RECEIPT_NO,
    idempotency_key: IDEMPOTENCY_KEY,
    accepted_count: 1,
  });
  const tracesAfterAudit = (
    db.prepare('SELECT COUNT(*) AS n FROM step_traces').get() as { n: number }
  ).n;
  assert.equal(tracesAfterAudit, 0, '写审计不该顺手写一条步骤轨迹');

  runStore.appendRunStart({
    run_id: 'RUN-AUDIT-0001',
    batch_no: BATCH_NO,
    file_path: '/srv/settlement/inbox/waiver/明细.xlsx',
    started_at: '2026-11-29T01:00:00.000Z',
  });
  const auditsAfterTrace = (
    db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }
  ).n;
  assert.equal(auditsAfterTrace, 1, '写轨迹不该顺手写一条审计');
});

test('词表对拍：引擎的 RUN_EVENT_KINDS 与存储层的审计 kind 一致', () => {
  assert.ok(
    (RUN_EVENT_KINDS as readonly string[]).includes(AUDIT_OPERATOR_ACTION_KIND),
    '引擎的运行事件词表必须认得存储层写的操作事实行',
  );
  const rows = (
    openStoreDatabase(':memory:')
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
  assert.ok(rows.includes('audit'));
});
