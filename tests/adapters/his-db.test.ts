/**
 * 取数适配层②：院内 HIS 收费只读视图适配器（Oracle）的单测。
 *
 * 这条取数路的失败不是「文件坏了」，而是**连不上 / 列改名了 / 账号没权限 /
 * 字符集不对**——四种失败各有各的处置，其中一半重试一百次也是错的：
 *
 *   1. **连接超时**——3 秒上限；可重试，但**只重试可重试的失败**；
 *   2. **列改名**——按列名探测，缺列即挂起并**指名缺哪一列**；
 *   3. **无 SELECT 权限**——显式报错，**一次都不重试**（重试是白等）；
 *   4. **字符集**——**显式指定**（不靠客户端默认），库端字符集读出来核对；
 *
 * 外加两条纪律：
 *
 *   - **凭据从环境变量读**，缺任一项指名缺哪个变量，代码里不出现硬编码；
 *   - **取数失败是降级不是报废**：只把依赖院内侧的口径标成「不可判定」，
 *     平台侧能判的照判，批次挂起等院内恢复后重取。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  DEFAULT_HIS_CONNECT_TIMEOUT_MS,
  DEFAULT_HIS_MAX_ATTEMPTS,
  HIS_CHARSET_ENV_VAR,
  HIS_CONNECTION_OUTCOMES,
  HIS_CONNECTION_STEPS,
  HIS_DB_ERROR_CODES,
  HIS_DB_ERROR_SPECS,
  HIS_REQUIRED_COLUMNS,
  HIS_VIEW_NAME,
  createHisChargeSource,
  fetchHisCharges,
  groupDegradedReason,
  resolveHisCharset,
  resolveHisCredentials,
  selectChargesForRecord,
  type HisChargeLine,
  type HisChargeSource,
  type HisDriver,
  type HisDriverConnectOptions,
  type HisDriverQuery,
  type HisFetchResult,
} from '../../src/adapters/his-db.ts';
import { readWaiverBatch } from '../../src/adapters/xlsx-waiver.ts';
import { judgeRecord, type CatalogSnapshot } from '../../src/rules/verdict.ts';
import { loadWorkflowDefinition } from '../../src/workflow/definition.ts';
import { WorkflowEngine, type EngineOptions } from '../../src/workflow/engine.ts';
import { createBusinessHandlers, type BusinessHandlerDeps } from '../../src/workflow/handlers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(HERE, '..', '..');
const { definition } = loadWorkflowDefinition(join(PROJECT_ROOT, 'config', 'waiver-flow.yaml'));

/* ------------------------------------------------------------------ *
 * 测试替身（只在 tests/ 里出现）
 * ------------------------------------------------------------------ */

/** Oracle 风格错误：带 errorNum（ORA-xxxxx）。 */
class OracleError extends Error {
  readonly errorNum: number;
  constructor(errorNum: number, message: string) {
    super(message);
    this.name = 'OracleError';
    this.errorNum = errorNum;
  }
}

/** 假驱动：按 SQL 前缀返回不同结果，并记录驱动实际收到的东西。 */
class FakeDriver implements HisDriver {
  /** 探测到的列（默认给全）。 */
  columns: string[] = [...HIS_REQUIRED_COLUMNS];
  /** 数据行。 */
  rows: Record<string, unknown>[] = [];
  /** connect 抛出的错误。 */
  connectError: unknown = null;
  /** connect 永不返回（测超时）。 */
  hangConnect = false;
  /** 数据查询抛出的错误。 */
  queryError: unknown = null;
  /** ALTER SESSION 抛出的错误。 */
  charsetError: unknown = null;
  /** 库端字符集。 */
  serverCharset = 'ZHS16GBK';

  connectCalls = 0;
  queryCalls: string[] = [];
  /** 每次查询收到的绑定（值在这里，不在 SQL 文本里）。 */
  binds: Record<string, unknown>[] = [];
  connectOptions: HisDriverConnectOptions[] = [];
  closed = false;

  async connect(options: HisDriverConnectOptions): Promise<void> {
    this.connectCalls += 1;
    this.connectOptions.push(options);
    if (this.hangConnect) {
      await new Promise(() => {
        /* 永不返回：由超时兜底 */
      });
    }
    if (this.connectError) throw this.connectError;
  }

  async query(sql: string, binds?: Record<string, unknown>): Promise<HisDriverQuery> {
    this.queryCalls.push(sql);
    this.binds.push(binds ?? {});
    if (sql.includes('nls_database_parameters')) {
      return { columns: ['VALUE'], rows: [{ VALUE: this.serverCharset }] };
    }
    if (sql.startsWith('ALTER SESSION')) {
      if (this.charsetError) throw this.charsetError;
      return { columns: [], rows: [] };
    }
    if (sql.startsWith('SELECT *')) {
      return { columns: this.columns, rows: [] };
    }
    if (this.queryError) throw this.queryError;
    return { columns: this.columns, rows: this.rows };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/** 满配的院内凭据环境变量（值是脱敏占位，不是真实口令）。 */
function fullEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    HIS_DB_HOST: 'db.example.invalid',
    HIS_DB_PORT: '1521',
    HIS_DB_USER: 'readonly_user',
    HIS_DB_PASSWORD: 'example-password',
    ...overrides,
  };
}

/** 一条收费行（金额单位为元，视图里的原始形态）。 */
function chargeRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    CHARGE_ID: 'CHG-EX-0001',
    PATIENT_REF: '脱敏居民-001',
    PROJECT_CODE: 'PRJ-EX-001',
    CHARGE_CLASS: '检查',
    AMOUNT: 120,
    SERVICE_DATE: '2026-01-05',
    ...overrides,
  };
}

/* ------------------------------------------------------------------ *
 * 1. 凭据与字符集
 * ------------------------------------------------------------------ */

test('凭据从环境变量读：缺任一项就指名缺哪个变量', () => {
  const credentials = resolveHisCredentials(fullEnv());
  assert.equal(credentials.host, 'db.example.invalid');
  assert.equal(credentials.port, 1521);
  assert.equal(credentials.user, 'readonly_user');
  assert.equal(credentials.connect_string, 'db.example.invalid:1521');
  // 留痕只记变量名，不记值
  assert.deepEqual(credentials.source_env_vars, [
    'HIS_DB_HOST',
    'HIS_DB_PORT',
    'HIS_DB_USER',
    'HIS_DB_PASSWORD',
  ]);
  assert.ok(!JSON.stringify(credentials.source_env_vars).includes('example-password'));

  assert.throws(
    () => resolveHisCredentials(fullEnv({ HIS_DB_PASSWORD: undefined })),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /HIS_DB_PASSWORD/);
      assert.match(err.message, /凭据不齐/);
      return true;
    },
  );

  // 缺多个时逐个指名，不只说一个
  assert.throws(
    () => resolveHisCredentials(fullEnv({ HIS_DB_HOST: undefined, HIS_DB_USER: undefined })),
    (err: unknown) => {
      assert.match((err as Error).message, /HIS_DB_HOST/);
      assert.match((err as Error).message, /HIS_DB_USER/);
      return true;
    },
  );

  // 端口不合法也算凭据不齐
  assert.throws(
    () => resolveHisCredentials(fullEnv({ HIS_DB_PORT: 'abc' })),
    /HIS_DB_PORT/,
  );
});

test('代码里不出现硬编码凭据：口令只从环境变量读', () => {
  const source = readFileSync(join(PROJECT_ROOT, 'src', 'adapters', 'his-db.ts'), 'utf8');
  assert.ok(!/HIS_DB_PASSWORD\s*=\s*['"][^'"]+['"]/.test(source), '口令不得硬编码');
  assert.ok(!/password\s*[:=]\s*['"][^'"]+['"]/.test(source), '连接参数里不得带明文口令');
  // 凭据只以变量名出现在代码里
  assert.match(source, /HIS_DB_USER/);
  assert.match(source, /HIS_DB_PASSWORD/);
});

test('字符集显式指定：默认值也是明确的，不靠客户端默认', () => {
  const fallback = resolveHisCharset({});
  assert.equal(fallback.charset, 'AL32UTF8');
  assert.equal(fallback.source, 'default');
  assert.equal(fallback.nls_lang, 'SIMPLIFIED CHINESE_CHINA.AL32UTF8');

  const fromEnv = resolveHisCharset({ [HIS_CHARSET_ENV_VAR]: 'al16utf16' });
  assert.equal(fromEnv.charset, 'AL16UTF16');
  assert.equal(fromEnv.source, 'env');

  // 不支持的字符集：报错并列出支持哪些，不静默替换
  assert.throws(
    () => resolveHisCharset({ [HIS_CHARSET_ENV_VAR]: 'ZHS16GBK' }),
    (err: unknown) => {
      assert.match((err as Error).message, /ZHS16GBK/);
      assert.match((err as Error).message, /AL32UTF8/);
      return true;
    },
  );
});

/* ------------------------------------------------------------------ *
 * 2. 正常取数
 * ------------------------------------------------------------------ */

test('正常取数：列探测 → 显式指定字符集 → 取数 → 归一为统一内部结构', async () => {
  const driver = new FakeDriver();
  driver.rows = [
    chargeRow({ CHARGE_ID: 'CHG-EX-0001', PATIENT_REF: '脱敏居民-001', PROJECT_CODE: 'PRJ-EX-001', CHARGE_CLASS: '检查', AMOUNT: 120 }),
    chargeRow({ CHARGE_ID: 'CHG-EX-0002', PATIENT_REF: '脱敏居民-001', PROJECT_CODE: 'PRJ-EX-001', CHARGE_CLASS: '诊查费', AMOUNT: 15.5 }),
    chargeRow({ CHARGE_ID: 'CHG-EX-0003', PATIENT_REF: '脱敏居民-002', PROJECT_CODE: 'PRJ-EX-002', CHARGE_CLASS: '化验', AMOUNT: 35 }),
  ];

  const result = await fetchHisCharges({
    batch_no: '示例批次甲',
    driver,
    env: fullEnv(),
    backoff_ms: 0,
  });

  assert.equal(result.ok, true);
  assert.equal(result.his_side_available, true);
  assert.equal(result.view, HIS_VIEW_NAME);
  assert.equal(result.error_code, null);
  assert.equal(result.reason_zh, null);

  // 连接参数是**显式**的：超时、字符集、连接串都写在连接参数里
  assert.equal(driver.connectCalls, 1);
  assert.equal(driver.connectOptions[0].timeout_ms, DEFAULT_HIS_CONNECT_TIMEOUT_MS);
  assert.equal(driver.connectOptions[0].charset, 'AL32UTF8');
  assert.equal(driver.connectOptions[0].nls_lang, 'SIMPLIFIED CHINESE_CHINA.AL32UTF8');
  assert.equal(driver.connectOptions[0].connect_string, 'db.example.invalid:1521');

  // 字符集是**显式指定**的：驱动收到了带字符集的 ALTER SESSION
  const alterSession = driver.queryCalls.find((sql) => sql.startsWith('ALTER SESSION'));
  assert.ok(alterSession, '必须显式指定会话字符集（不靠客户端默认）');
  assert.match(alterSession, /NLS_LANG = 'SIMPLIFIED CHINESE_CHINA\.AL32UTF8'/);
  // 库端字符集读出来核对，不猜
  assert.ok(
    driver.queryCalls.some((sql) => sql.includes('nls_database_parameters')),
    '必须读库端字符集核对',
  );
  assert.equal(result.server_charset, 'ZHS16GBK');

  // 数据查询用的是真表真列
  const dataSql = driver.queryCalls.find((sql) => sql.startsWith('SELECT charge_id'));
  assert.ok(dataSql);
  assert.match(dataSql, /FROM v_waiver_charge/);
  assert.match(dataSql, /patient_ref/);
  assert.match(dataSql, /charge_class/);

  // 归一：类目别名归到 14 类；金额转「分」；按（居民 × 项目）归组
  assert.equal(result.groups.length, 2);
  const group = result.groups.find((item) => item.patient_ref === '脱敏居民-001')!;
  assert.equal(group.lines.length, 2);
  assert.equal(group.degraded, false);
  const exam = group.lines.find((line) => line.charge_class_raw === '检查')!;
  assert.equal(exam.charge_class, '检查');
  assert.equal(exam.amount, 12000);
  const consult = group.lines.find((line) => line.charge_class_raw === '诊查费')!;
  assert.equal(consult.charge_class, '诊察', '「诊查费」应归一到「诊察」');
  assert.equal(consult.amount, 1550);

  // 轨迹四步齐备，且结局都在固定词表内
  assert.deepEqual(
    result.trace.map((entry) => entry.step),
    [...HIS_CONNECTION_STEPS],
  );
  for (const entry of result.trace) {
    assert.ok(HIS_CONNECTION_OUTCOMES.includes(entry.outcome), `结局 ${entry.outcome} 不在词表内`);
  }
  assert.equal(driver.closed, true, '取数结束必须关连接');
});

test('取数按居民标识过滤：只取本批用到的居民', async () => {
  const driver = new FakeDriver();
  driver.rows = [chargeRow()];
  await fetchHisCharges({
    batch_no: '示例批次甲',
    driver,
    env: fullEnv(),
    patient_refs: ['脱敏居民-001', '脱敏居民-002'],
    backoff_ms: 0,
  });
  const dataSql = driver.queryCalls.find((sql) => sql.startsWith('SELECT charge_id'))!;
  assert.match(dataSql, /WHERE patient_ref IN \(:patient_ref_0, :patient_ref_1\)/);
});

/* ------------------------------------------------------------------ *
 * 3. 四类失败
 * ------------------------------------------------------------------ */

test('失败①连接超时：3 秒上限、可重试、结局记 timed_out（不是 failed）', async () => {
  const driver = new FakeDriver();
  driver.hangConnect = true;

  const result = await fetchHisCharges({
    batch_no: '示例批次甲',
    driver,
    env: fullEnv(),
    connect_timeout_ms: 40,
    max_attempts: 2,
    backoff_ms: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.his_side_available, false);
  assert.equal(result.error_code, HIS_DB_ERROR_CODES.sourceUnreachable);
  assert.equal(result.retryable, true);
  assert.match(result.reason_zh ?? '', /超时/);
  // 超时单独成一类，不与其它失败混在一起
  const connectTrace = result.trace.find((entry) => entry.step === 'connect')!;
  assert.equal(connectTrace.outcome, 'timed_out');
  assert.equal(connectTrace.error_code, HIS_DB_ERROR_CODES.sourceUnreachable);
  // 可重试的失败才重试：尝试 2 次
  assert.equal(driver.connectCalls, 2);
  assert.equal(result.attempts, 2);
});

test('失败②列改名：按列名探测，缺列即挂起并指名缺哪一列', async () => {
  const driver = new FakeDriver();
  // 视图把 charge_class 改名成了 fee_class
  driver.columns = [
    'CHARGE_ID',
    'PATIENT_REF',
    'PROJECT_CODE',
    'FEE_CLASS',
    'AMOUNT',
    'SERVICE_DATE',
  ];

  const result = await fetchHisCharges({
    batch_no: '示例批次甲',
    driver,
    env: fullEnv(),
    backoff_ms: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, HIS_DB_ERROR_CODES.columnMissing);
  assert.equal(result.retryable, false, '口径问题重试无效');
  assert.match(result.reason_zh ?? '', /charge_class/, '必须指名缺哪一列');
  assert.match(result.reason_zh ?? '', /v_waiver_charge/);
  // 缺列就不该再发数据查询
  assert.equal(
    driver.queryCalls.some((sql) => sql.startsWith('SELECT charge_id')),
    false,
    '缺列时不该继续取数',
  );
  assert.equal(driver.connectCalls, 1, '缺列不重试');
});

test('失败③只读账号无 SELECT 权限：显式报错、一次都不重试', async () => {
  const driver = new FakeDriver();
  driver.connectError = new OracleError(1031, 'ORA-01031: insufficient privileges');

  const result = await fetchHisCharges({
    batch_no: '示例批次甲',
    driver,
    env: fullEnv(),
    max_attempts: 3,
    backoff_ms: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, HIS_DB_ERROR_CODES.permissionDenied);
  assert.equal(result.retryable, false, '权限是配置问题，重试一百次也是错的');
  assert.match(result.reason_zh ?? '', /ORA-01031/);
  // **不重试**：驱动只被调用了一次
  assert.equal(driver.connectCalls, 1, '无权限不得重试');
  assert.equal(result.attempts, 1);
});

test('失败④字符集不一致：显式指定后仍失败就指名请求值与库端值', async () => {
  const driver = new FakeDriver();
  driver.charsetError = new OracleError(1274, 'ORA-12704: character set mismatch');
  driver.serverCharset = 'ZHS16GBK';

  const result = await fetchHisCharges({
    batch_no: '示例批次甲',
    driver,
    env: fullEnv(),
    backoff_ms: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, HIS_DB_ERROR_CODES.charsetMismatch);
  assert.equal(result.retryable, false);
  assert.match(result.reason_zh ?? '', /AL32UTF8/, '必须指名请求的字符集');
  assert.match(result.reason_zh ?? '', /ZHS16GBK/, '必须指名库端字符集');
  // 字符集是显式指定的（先 ALTER SESSION，再失败）
  assert.ok(driver.queryCalls.some((sql) => sql.startsWith('ALTER SESSION')));
});

test('失败⑤视图不存在：ORA-00942 单独归类', async () => {
  const driver = new FakeDriver();
  driver.queryError = new OracleError(942, 'ORA-00942: table or view does not exist');

  const result = await fetchHisCharges({
    batch_no: '示例批次甲',
    driver,
    env: fullEnv(),
    backoff_ms: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, HIS_DB_ERROR_CODES.viewNotFound);
  assert.match(result.reason_zh ?? '', /v_waiver_charge/);
});

test('失败分类：错误码词表固定，且「能不能重试」写死在词表里', () => {
  for (const code of Object.values(HIS_DB_ERROR_CODES)) {
    const spec = HIS_DB_ERROR_SPECS[code];
    assert.ok(spec, `错误码 ${code} 必须在词表内`);
    assert.ok(spec.label_zh.length > 0, `错误码 ${code} 缺少中文说明`);
    assert.equal(typeof spec.retryable, 'boolean');
  }
  // 权限与口径类一律不可重试；只有「连不上」可重试
  assert.equal(HIS_DB_ERROR_SPECS[HIS_DB_ERROR_CODES.permissionDenied].retryable, false);
  assert.equal(HIS_DB_ERROR_SPECS[HIS_DB_ERROR_CODES.columnMissing].retryable, false);
  assert.equal(HIS_DB_ERROR_SPECS[HIS_DB_ERROR_CODES.charsetMismatch].retryable, false);
  assert.equal(HIS_DB_ERROR_SPECS[HIS_DB_ERROR_CODES.sourceUnreachable].retryable, true);
});

test('默认取数口径：3 秒连接超时、至多 3 次尝试', () => {
  assert.equal(DEFAULT_HIS_CONNECT_TIMEOUT_MS, 3000);
  assert.equal(DEFAULT_HIS_MAX_ATTEMPTS, 3);
});

/* ------------------------------------------------------------------ *
 * 4. 数据归一纪律
 * ------------------------------------------------------------------ */

test('认不出的类目与取不到的金额：指名降级，不静默丢行', async () => {
  const driver = new FakeDriver();
  driver.rows = [
    chargeRow({ CHARGE_CLASS: '检查', AMOUNT: 120 }),
    chargeRow({ CHARGE_ID: 'CHG-EX-0002', CHARGE_CLASS: '不明费目', AMOUNT: 10 }),
    chargeRow({ CHARGE_ID: 'CHG-EX-0003', CHARGE_CLASS: '化验', AMOUNT: null }),
  ];

  const result = await fetchHisCharges({
    batch_no: '示例批次甲',
    driver,
    env: fullEnv(),
    backoff_ms: 0,
  });

  const group = result.groups[0];
  assert.equal(group.lines.length, 3, '行数一条都不能少');
  assert.deepEqual(group.unrecognized_classes, ['不明费目']);
  assert.equal(group.missing_amount_lines, 1);
  assert.equal(group.degraded, true);
  assert.match(group.degraded_reason ?? '', /不明费目/);
  assert.match(group.degraded_reason ?? '', /金额未取到/);

  // 降级的组不被当成「本条没有院内收费行」
  const record = { patient_ref: '脱敏居民-001', project_code: 'PRJ-EX-001' };
  assert.deepEqual(selectChargesForRecord(result.groups, record), []);
  assert.match(groupDegradedReason(result.groups, record) ?? '', /不明费目/);
});

/* ------------------------------------------------------------------ *
 * 4b. 真实驱动（不靠替身）
 * ------------------------------------------------------------------ */

test('真实驱动：oracledb 装上时能加载，连不上时按固定码归类', async (t) => {
  try {
    await import('oracledb');
  } catch {
    t.skip('oracledb 未安装（可选依赖），本条只在装了驱动的环境跑');
    return;
  }
  // 真连一次（连的是本机一个没人监听的端口，必然失败）——验证的是
  // **真实协议路径**：驱动加载 → 真发连接 → 失败被归到固定码。
  const result = await fetchHisCharges({
    batch_no: '示例批次甲',
    env: fullEnv({ HIS_DB_HOST: '127.0.0.1', HIS_DB_PORT: '1' }),
    connect_timeout_ms: 1500,
    max_attempts: 1,
    backoff_ms: 0,
  });
  assert.equal(result.ok, false);
  assert.equal(result.error_code, HIS_DB_ERROR_CODES.sourceUnreachable);
  assert.equal(result.retryable, true);
  assert.match(result.reason_zh ?? '', /127\.0\.0\.1/);
  // 凭据值不出现在原因里
  assert.ok(!(result.reason_zh ?? '').includes('example-password'));
});

/* ------------------------------------------------------------------ *
 * 5. 降级语义：只降级受影响的子判定，批次不整批报废
 * ------------------------------------------------------------------ */

/** 造一个投递目录：inbox/waiver/<批次号>/<明细文件>。 */
function makeInbox(batchNo = '示例批次甲'): string {
  const root = mkdtempSync(join(tmpdir(), 'waiver-his-adapter-'));
  const batchDir = join(root, 'inbox', 'waiver', batchNo);
  mkdirSync(batchDir, { recursive: true });
  copyFileSync(
    join(PROJECT_ROOT, 'tests', 'samples', 'waiver_batch_sample.xlsx'),
    join(batchDir, 'waiver_batch_sample.xlsx'),
  );
  return root;
}

/** 业务处理器依赖：目录快照解析器。 */
function makeDeps(): BusinessHandlerDeps {
  const snapshot = JSON.parse(
    readFileSync(join(PROJECT_ROOT, 'tests', 'samples', 'catalog-snapshot.json'), 'utf8'),
  );
  return {
    catalog: {
      resolve: (version: string) => (snapshot.version === version ? snapshot : null),
    },
  };
}

/** 假院内通道：按需返回成功或失败。 */
function fakeHisSource(result: Partial<HisFetchResult>): HisChargeSource {
  return {
    async fetch() {
      return {
        ok: false,
        his_side_available: false,
        view: HIS_VIEW_NAME,
        charset: 'AL32UTF8',
        charset_source: 'default',
        server_charset: null,
        groups: [],
        error_code: HIS_DB_ERROR_CODES.sourceUnreachable,
        reason_zh: '院内 HIS 连接超过 3000 毫秒仍未建立（连接超时）',
        retryable: true,
        attempts: 3,
        trace: [],
        columns: [],
        notes: [],
        ...result,
      };
    },
  };
}

test('降级：院内侧取不到 → 运行不失败、批次挂起、只降级依赖院内侧的口径', async () => {
  const root = makeInbox();
  try {
    const engine = new WorkflowEngine({
      definition,
      handlers: createBusinessHandlers(makeDeps()),
      his: fakeHisSource({}),
    });

    await engine.pollInbox(root);
    const outcomes = await engine.pollInbox(root);
    assert.equal(outcomes[0].outcome, 'executed');
    // **不整批报废**：运行照走完，只是批次挂起
    assert.equal(outcomes[0].run_status, 'completed');
    assert.equal(engine.batchState('示例批次甲'), 'held');
    assert.equal(engine.batchHoldReason('示例批次甲'), 'source_unavailable');

    const traces = engine.listStepTraces(outcomes[0].run_id!);
    const recompute = traces.find((trace) => trace.step_id === 'waiver_recompute')!;
    // 跳过 ≠ 失败
    assert.equal(recompute.status, 'skipped');
    assert.equal(recompute.error_code, null);
    assert.match(recompute.error_message ?? '', /不是失败/);

    // 差异分类步照跑（平台侧能判的照判）
    const classify = traces.find((trace) => trace.step_id === 'diff_classify')!;
    assert.equal(classify.status, 'done');
    const output = classify.output as { tally: Record<string, number>; pending_count: number };
    assert.equal(
      output.tally['consistent'] + output.tally['difference'] + output.tally['undetermined'] + output.tally['refuse'],
      8,
      '八条都得出结论，一条都没被丢掉',
    );
    // 依赖院内侧口径的条目降级成「不可判定」（不再判成「一致」）
    assert.equal(output.tally['consistent'], 0);
    assert.ok(output.tally['undetermined'] > 0);
    assert.ok(output.pending_count > 0, '不可判定条目进人工处置队列');

    // 事件流里留了一条「院内侧未取到」的痕
    const events = engine.listEvents(outcomes[0].run_id!);
    const hisEvent = events.find((event) => event.kind === 'his_side_unavailable');
    assert.ok(hisEvent, '必须留痕：哪一步因院内侧不可用而降级');
    assert.match(hisEvent!.message ?? '', /his_source_unreachable/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('降级的粒度：平台侧能判的照判，院内侧不可用只影响依赖它的口径', async () => {
  const root = makeInbox();
  try {
    const engine = new WorkflowEngine({
      definition,
      handlers: createBusinessHandlers(makeDeps()),
      his: fakeHisSource({}),
    });
    await engine.pollInbox(root);
    const outcomes = await engine.pollInbox(root);
    const traces = engine.listStepTraces(outcomes[0].run_id!);
    const classify = traces.find((trace) => trace.step_id === 'diff_classify')!;
    const output = classify.output as { tally: Record<string, number> };

    // 目录外项目那条仍然是「不可判定」，但依据仍是目录条款（平台侧口径没被带偏）
    assert.equal(output.tally['difference'], 0, '院内侧不可用时不得凭空判出差异');
    // 原本判「有差异」的那条（多收了钱）降级成「不可判定」——口径算不出来就不下结论
    assert.equal(output.tally['undetermined'], 8);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('院内侧取到时：复算步真的跑，院内收费行进判定（多收检查费判有差异）', async () => {
  const root = makeInbox();
  try {
    const lines: HisChargeLine[] = [
      {
        charge_id: 'CHG-EX-0001',
        patient_ref: '脱敏居民-001',
        project_code: 'PRJ-EX-001',
        charge_class: '检查',
        charge_class_raw: '检查',
        amount: 12000,
        service_date: '2026-01-05',
        item: null,
        consultation: false,
      },
    ];
    const engine = new WorkflowEngine({
      definition,
      handlers: createBusinessHandlers(makeDeps()),
      his: fakeHisSource({
        ok: true,
        his_side_available: true,
        groups: [
          {
            patient_ref: '脱敏居民-001',
            project_code: 'PRJ-EX-001',
            lines,
            unrecognized_classes: [],
            missing_amount_lines: 0,
            degraded: false,
            degraded_reason: null,
          },
        ],
        error_code: null,
        reason_zh: null,
      }),
    });

    await engine.pollInbox(root);
    const outcomes = await engine.pollInbox(root);
    assert.equal(outcomes[0].run_status, 'completed');
    const traces = engine.listStepTraces(outcomes[0].run_id!);
    const recompute = traces.find((trace) => trace.step_id === 'waiver_recompute')!;
    // 院内侧取到了 → 这一步真的跑（不再是 skipped）
    assert.equal(recompute.status, 'done');
    const recomputeOutput = recompute.output as { assessed: number; matched: number };
    assert.equal(recomputeOutput.assessed, 8);

    const classify = traces.find((trace) => trace.step_id === 'diff_classify')!;
    const output = classify.output as { tally: Record<string, number> };
    // 脱敏居民-001 的检查费还在收 → R1 命中 → 有差异
    assert.ok(output.tally['difference'] >= 1, '院内收费行必须真的进判定');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('降级的粒度（规则层逐条查）：只有依赖院内侧的口径降级，其余照判', () => {
  const batch = readWaiverBatch(
    join(PROJECT_ROOT, 'tests', 'samples', 'waiver_batch_sample.xlsx'),
  );
  const catalog = JSON.parse(
    readFileSync(join(PROJECT_ROOT, 'tests', 'samples', 'catalog-snapshot.json'), 'utf8'),
  ) as CatalogSnapshot;

  // 挑一条目录内、必填齐全的记录（CASE-L0004 → 脱敏居民-001 / PRJ-EX-001）
  const record = batch.records.find((item) => item.case_id === 'CASE-L0004')!;
  assert.ok(record, '样例批次里应有这条记录');

  // 院内侧未取到：只降级依赖院内侧的口径
  const degraded = judgeRecord({
    record,
    catalog,
    his_side_available: false,
  });
  assert.equal(degraded.verdict, 'undetermined');
  // 受影响的那层：不可判定，且理由指名「院内侧未取到」
  const payable = degraded.findings.find((item) => item.rule === 'R2')!;
  assert.ok(payable, '第二十八条那一层必须在 findings 里');
  assert.equal(payable.verdict, 'undetermined');
  assert.match(payable.reasons.join('；'), /院内侧.*未取到/);
  // **未受影响的那层照判**：目录符合性（R4）判了「一致」，必填（R7）也判了
  const catalogFinding = degraded.findings.find((item) => item.rule === 'R4')!;
  assert.equal(catalogFinding.verdict, 'consistent', '互认目录符合性不受院内侧影响');
  const requiredFinding = degraded.findings.find((item) => item.rule === 'R7')!;
  assert.equal(requiredFinding.verdict, 'consistent', '必填非空不受院内侧影响');

  // 院内侧取到时（收费行里没有检查费）：应收口径算得出来，结论回到「一致」
  const available = judgeRecord({
    record,
    catalog,
    charges: [],
    his_side_available: true,
  });
  assert.equal(available.verdict, 'consistent');
});

/* ------------------------------------------------------------------ *
 * 6. 通道与凭据位
 * ------------------------------------------------------------------ */

test('取数通道：凭据在构造时解析，缺项直接拒绝（指名缺哪个变量）', () => {
  assert.throws(
    () => createHisChargeSource({ env: fullEnv({ HIS_DB_USER: undefined }) }),
    /HIS_DB_USER/,
  );
  const source = createHisChargeSource({ env: fullEnv() });
  assert.ok(source, '凭据齐时通道建得起来');
});

test('取数通道：把本批用到的居民标识交给适配层过滤', async () => {
  const driver = new FakeDriver();
  const source = createHisChargeSource({ env: fullEnv(), driver });
  await source.fetch({
    batch_no: '示例批次甲',
    records: [{ patient_ref: '脱敏居民-001' }, { patient_ref: '脱敏居民-002' }],
  });
  const dataSql = driver.queryCalls.find((sql) => sql.startsWith('SELECT charge_id'))!;
  assert.match(dataSql, /WHERE patient_ref IN \(:patient_ref_0, :patient_ref_1\)/);
  const bound = driver.binds.find((item) => 'patient_ref_0' in item)!;
  assert.equal(bound['patient_ref_0'], '脱敏居民-001');
  assert.equal(bound['patient_ref_1'], '脱敏居民-002');
});
