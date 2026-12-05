/**
 * 取数适配层④：三形态 conformance 一致性测试。
 *
 * 这一层证明的是**适配层统一内部结构**——厂商私有字段的差异只落在适配层，
 * 规则层看到的永远是同一种结构。怎么证明？拿同一份事实，走三条真实取数路
 * （区域平台 xlsx 文件投递 / 院内 HIS 只读视图 / 区域平台互认目录 HTTP GET），
 * 各走各的适配器解析，归一到 WaiverRecord 之后**逐字段比对**。
 *
 * 四组断言：
 *
 *   1. 正例——三条路在共有字段上逐字段相等，且单源字段记清楚是谁给的；
 *   2. 负例·键不一致——HIS 侧居民标识错一位，报告指名字段与两侧取值；
 *   3. 负例·金额口径差——HIS 侧实收差一分，报告指名字段与两侧取值，且归类为
 *      **业务差异**而不是取数层违反（这是这个产品要给人看的结论，不是 bug）；
 *   4. 负例·目录版本/目录缺项——拿别的版本代算、目录外项目，各指名一次。
 *
 * 三条路读的东西**不是同一种东西**（交付明细是记录级、HIS 是收费行、目录是
 * 项目级），所以「三条路产出同一条记录」是错的，能证明的是「两条路都给的字段
 * 逐字段必须相等；只给一条路的字段，记清楚是谁给的」。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  catalogViewFromSnapshot,
  runConformance,
  subjectsFromHisChargeGroups,
  subjectsFromWaiverRecords,
  valuesEqual,
  CONFORMANCE_FIELDS,
  type CatalogView,
  type ConformanceFinding,
  type ConformanceReport,
} from '../../src/adapters/conformance.ts';
import {
  fetchHisCharges,
  HIS_REQUIRED_COLUMNS,
  type HisDriver,
  type HisDriverConnectOptions,
  type HisDriverQuery,
} from '../../src/adapters/his-db.ts';
import { readWaiverBatch } from '../../src/adapters/xlsx-waiver.ts';
import {
  fetchRegionalCatalog,
  type RegionalCredentials,
  type RegionalHttpClient,
  type RegionalHttpRequest,
  type RegionalHttpResponse,
} from '../../src/adapters/regional-catalog.ts';
import {
  loadCanonicalBatch,
  renderCatalogSnapshot,
  renderDeliveryXlsx,
  renderHisRows,
  HIS_VIEW_COLUMNS,
} from '../../scripts/lib/conformance-fixture.mjs';

/* ------------------------------------------------------------------ *
 * 测试替身（只在本文件里出现）
 * ------------------------------------------------------------------ */

/** 假 Oracle 驱动：按语句前缀返回结果，绑定值真的参与过滤。 */
class FakeOracleDriver implements HisDriver {
  readonly rows: Record<string, unknown>[];
  readonly columns: string[];

  constructor(rows: Record<string, unknown>[], columns: string[] = [...HIS_VIEW_COLUMNS]) {
    this.rows = rows;
    this.columns = columns;
  }

  async connect(_options: HisDriverConnectOptions): Promise<void> {
    /* 连接成功 */
  }

  async query(sql: string, binds?: Record<string, unknown>): Promise<HisDriverQuery> {
    if (sql.includes('nls_database_parameters')) {
      return { columns: ['VALUE'], rows: [{ VALUE: 'AL32UTF8' }] };
    }
    if (sql.startsWith('ALTER SESSION')) {
      return { columns: [], rows: [] };
    }
    if (sql.startsWith('SELECT *')) {
      return { columns: this.columns, rows: [] };
    }
    // 数据查询：WHERE patient_ref IN (:patient_ref_0, …) —— 绑定值真的参与过滤。
    const names = [...sql.matchAll(/:([a-z_]+[0-9]*)/g)].map((m) => m[1]);
    const filters = names
      .map((name) => (binds ?? {})[name])
      .filter((value): value is string => typeof value === 'string');
    const rows = filters.length
      ? this.rows.filter((row) =>
          filters.includes(String(row.PATIENT_REF ?? row.patient_ref ?? '')),
        )
      : this.rows;
    return { columns: this.columns, rows };
  }

  async close(): Promise<void> {
    /* 关闭 */
  }
}

/** 假区域平台 HTTP 客户端：按请求路径回目录快照或版本清单。 */
class FakeRegionalClient implements RegionalHttpClient {
  readonly requests: RegionalHttpRequest[] = [];
  readonly snapshot: unknown;

  constructor(snapshot: unknown) {
    this.snapshot = snapshot;
  }

  async get(request: RegionalHttpRequest): Promise<RegionalHttpResponse> {
    this.requests.push(request);
    if (request.url.includes('/catalog/versions')) {
      return { status: 200, body: JSON.stringify({ versions: ['CAT-EX-B'] }) };
    }
    return { status: 200, body: JSON.stringify(this.snapshot) };
  }
}

/* ------------------------------------------------------------------ *
 * 三条取数路（真适配器 + 测试替身驱动）
 * ------------------------------------------------------------------ */

/** 院内侧凭据（测试替身；产品代码里凭据只从环境变量读）。 */
const HIS_CREDENTIALS = {
  host: '127.0.0.1',
  port: 1521,
  user: '只读账号占位',
  password: '占位口令',
  connect_string: '127.0.0.1:1521',
  source_env_vars: ['HIS_DB_HOST', 'HIS_DB_PORT', 'HIS_DB_USER', 'HIS_DB_PASSWORD'],
};

const HIS_CHARSET = {
  charset: 'AL32UTF8',
  nls_lang: 'SIMPLIFIED CHINESE_CHINA.AL32UTF8',
  source: 'default' as const,
};

const REGIONAL_CREDENTIALS: RegionalCredentials = {
  endpoint: {
    base_url: 'https://interop.example.invalid',
    scheme: 'https',
    host: 'interop.example.invalid',
    path_prefix: '',
  },
  token: 'placeholder-token',
  source_env_vars: ['REGIONAL_PLATFORM_BASE_URL', 'REGIONAL_PLATFORM_TOKEN'],
};

interface ThreePaths {
  report: ConformanceReport;
  deliveryCount: number;
  hisGroupCount: number;
  catalogVersion: string;
}

/**
 * 跑一次三形态核对。
 *
 * `mutate` 钩子用来造负例：可以改 HIS 侧的行、改目录快照、改目录视图，从而验证
 * 「差异报告能指名是哪个字段、两边的值分别是什么」。
 */
async function runThreePaths(
  facts: ReturnType<typeof loadCanonicalBatch>,
  mutate: {
    hisRows?: (rows: Record<string, unknown>[]) => Record<string, unknown>[];
    catalog?: (snapshot: ReturnType<typeof renderCatalogSnapshot>) => unknown;
    catalogView?: (view: CatalogView) => CatalogView;
  } = {},
): Promise<ThreePaths> {
  const dir = mkdtempSync(join(tmpdir(), 'waiver-conformance-'));
  try {
    // ① 区域平台 xlsx 文件投递（真适配器 + 真 OOXML 解析）。
    const deliveryPath = join(dir, 'delivery.xlsx');
    writeFileSync(deliveryPath, renderDeliveryXlsx(facts));
    const delivery = readWaiverBatch(deliveryPath);
    assert.equal(delivery.batch_held, null, '交付文件不应整批挂起');

    // ② 院内 HIS 只读视图（真适配器 + 假驱动）。
    const baseRows = renderHisRows(facts);
    const hisRows = mutate.hisRows ? mutate.hisRows([...baseRows]) : baseRows;
    const his = await fetchHisCharges({
      batch_no: facts.batch_no,
      driver: new FakeOracleDriver(hisRows),
      credentials: HIS_CREDENTIALS,
      charset: HIS_CHARSET,
      connect_timeout_ms: 1000,
      max_attempts: 1,
      backoff_ms: 0,
    });
    assert.equal(his.ok, true, `院内侧取数失败：${his.reason_zh ?? ''}`);

    // ③ 区域平台互认目录 HTTP GET（真适配器 + 假 HTTP 客户端）。
    const snapshot = mutate.catalog
      ? mutate.catalog(renderCatalogSnapshot(facts))
      : renderCatalogSnapshot(facts);
    const catalog = await fetchRegionalCatalog({
      version: facts.catalog_version,
      client: new FakeRegionalClient(snapshot),
      credentials: REGIONAL_CREDENTIALS,
      timeout_ms: 1000,
      max_attempts: 1,
      backoff_ms: 0,
    });
    assert.equal(catalog.ok, true, `互认目录取数失败：${catalog.reason_zh ?? ''}`);

    const report = runConformance({
      subjects: [
        ...subjectsFromWaiverRecords(delivery.records),
        ...subjectsFromHisChargeGroups(his.groups),
      ],
      catalog: mutate.catalogView
        ? mutate.catalogView(catalogViewFromSnapshot(catalog.snapshot!))
        : catalogViewFromSnapshot(catalog.snapshot!),
    });

    return {
      report,
      deliveryCount: delivery.records.length,
      hisGroupCount: his.groups.length,
      catalogVersion: catalog.used_version ?? '',
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 从报告里找某类发现。 */
function findingsOfKind(report: ConformanceReport, kind: ConformanceFinding['kind']): ConformanceFinding[] {
  return report.findings.filter((finding) => finding.kind === kind);
}

/* ------------------------------------------------------------------ *
 * ① 正例：三条路在共有字段上逐字段相等
 * ------------------------------------------------------------------ */

test('正例：同一份事实走三条取数路，共有字段逐字段相等', async () => {
  const facts = loadCanonicalBatch();
  const { report, deliveryCount, hisGroupCount, catalogVersion } = await runThreePaths(facts);

  assert.equal(deliveryCount, 4, '交付明细应读出 4 条');
  assert.equal(hisGroupCount, 4, '院内侧应归出 4 组');
  assert.equal(catalogVersion, 'CAT-EX-B', '目录版本应取到交付声明的那个版本');

  assert.equal(report.findings.length, 0, `不应有发现：${JSON.stringify(report.findings)}`);
  assert.equal(report.ok, true);
  assert.equal(report.summary.violations, 0);
  assert.equal(report.summary.business_differences, 0);

  // 4 条交付记录 ↔ 4 组院内收费行，一一对上。
  assert.equal(report.summary.compared_pairs, 4);
  assert.equal(report.records.length, 4);

  for (const comparison of report.records) {
    const compared = comparison.fields.filter((f) => f.status !== 'not_compared');
    // 两条路都给的字段：居民标识 / 项目编码 / 收费金额，逐字段相等。
    assert.deepEqual(
      compared.map((f) => f.field).sort(),
      ['patient_ref', 'payable_amount', 'project_code'],
      '两条路都产出的字段应恰好是这三个',
    );
    for (const field of compared) {
      assert.equal(field.status, 'consistent', `${field.field} 应逐字段相等`);
      assert.equal(field.left, field.right);
    }
    // 只产一条路的字段：不参与比对，但要写清楚是谁没给。
    for (const field of comparison.fields.filter((f) => f.status === 'not_compared')) {
      assert.match(field.note_zh ?? '', /不产出它/);
    }
  }

  // 覆盖矩阵：每个字段由哪条形态产出，记清楚。
  assert.deepEqual(report.coverage['case_id']?.observed_in, ['xlsx_file_drop']);
  assert.deepEqual(report.coverage['original_amount']?.observed_in, ['xlsx_file_drop']);
  assert.deepEqual(report.coverage['patient_ref']?.observed_in.sort(), [
    'his_readonly_view',
    'xlsx_file_drop',
  ]);
  assert.deepEqual(report.coverage['catalog_version']?.observed_in.sort(), [
    'regional_catalog_http',
    'xlsx_file_drop',
  ]);
  assert.deepEqual(report.coverage['basis_clause']?.observed_in, ['xlsx_file_drop']);

  // 产物元数据：每条记录带着来源形态。
  const provenance = report.records[0].provenance.map((p) => `${p.field}:${p.source}`);
  assert.ok(provenance.includes('patient_ref:xlsx_file_drop'));
  assert.ok(provenance.includes('patient_ref:his_readonly_view'));
});

test('正例：交付记录带来源形态，事后追溯得到「当初从哪来」', async () => {
  const facts = loadCanonicalBatch();
  const dir = mkdtempSync(join(tmpdir(), 'waiver-conformance-'));
  try {
    const path = join(dir, 'delivery.xlsx');
    writeFileSync(path, renderDeliveryXlsx(facts));
    const delivery = readWaiverBatch(path);
    assert.ok(delivery.records.length > 0);
    for (const record of delivery.records) {
      assert.equal(record.source_shape, 'xlsx_file_drop');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * ② 负例：键不一致（居民标识错一位）
 * ------------------------------------------------------------------ */

test('负例：HIS 侧居民标识错一位，差异报告指名字段与两侧取值', async () => {
  const facts = loadCanonicalBatch();
  const { report } = await runThreePaths(facts, {
    hisRows: (rows) => {
      const copy = rows.map((row) => ({ ...row }));
      copy[0].PATIENT_REF = '脱敏居民-901';
      return copy;
    },
  });

  assert.equal(report.ok, false, '键对不上必须判不通过');
  const keyMismatches = findingsOfKind(report, 'key_mismatch');
  assert.equal(keyMismatches.length, 1, `应指名一处键不一致：${JSON.stringify(report.findings)}`);

  const finding = keyMismatches[0];
  assert.equal(finding.field, 'patient_ref', '必须指名字段名');
  assert.equal(finding.severity, 'violation');
  assert.equal(finding.left?.source, 'xlsx_file_drop', '左侧是主源（交付文件）');
  assert.equal(finding.left?.value, '脱敏居民-201', '左侧取值（交付文件）');
  assert.equal(finding.right?.source, 'his_readonly_view');
  assert.equal(finding.right?.value, '脱敏居民-901', '右侧取值（HIS）');
  assert.match(finding.message_zh, /patient_ref/);
  assert.match(finding.message_zh, /脱敏居民-201/);
  assert.match(finding.message_zh, /脱敏居民-901/);
});

/* ------------------------------------------------------------------ *
 * ③ 负例：金额口径差（业务差异，不是取数层违反）
 * ------------------------------------------------------------------ */

test('负例：HIS 侧实收差一分，报告指名字段与两侧取值并归类为业务差异', async () => {
  const facts = loadCanonicalBatch();
  const { report } = await runThreePaths(facts, {
    hisRows: (rows) => {
      const copy = rows.map((row) => ({ ...row }));
      // 第一条：交付实收 0.00，HIS 侧改成 0.01（差一分）。
      copy[0].AMOUNT = '0.01';
      return copy;
    },
  });

  const mismatches = findingsOfKind(report, 'field_mismatch');
  assert.equal(mismatches.length, 1, `应指名一处金额差异：${JSON.stringify(report.findings)}`);

  const finding = mismatches[0];
  assert.equal(finding.field, 'payable_amount', '必须指名字段名');
  assert.equal(finding.severity, 'business_difference', '金额差异是业务差异，不是取数层违反');
  assert.equal(finding.left?.source, 'xlsx_file_drop');
  assert.equal(finding.left?.value, 0, '交付文件给的是 0 分');
  assert.equal(finding.right?.source, 'his_readonly_view');
  assert.equal(finding.right?.value, 1, 'HIS 给的是 1 分');
  assert.match(finding.message_zh, /payable_amount/);
  assert.match(finding.message_zh, /0/);
  assert.match(finding.message_zh, /1/);
  // 业务差异不算违反：报告仍然是「通过」，但差异必须留在报告里，不许静默。
  assert.equal(report.summary.violations, 0);
  assert.equal(report.summary.business_differences, 1);
  assert.equal(report.ok, true);
});

/* ------------------------------------------------------------------ *
 * ④ 负例：目录版本对不上 / 目录里没有这个项目
 * ------------------------------------------------------------------ */

test('负例：目录版本与交付声明不一致，按「不得拿别的版本代算」判违反', async () => {
  const facts = loadCanonicalBatch();
  // 目录适配器自己就挡住了「平台回带别的版本」（不回带、不代算）——
  // 这一条负例直接改**目录视图**，模拟「适配器层放行了错版本」的情形：
  // 核对层是第二道防线，不能因为上游已经挡过一道就不查。
  const { report } = await runThreePaths(facts, {
    catalogView: (view) => ({ ...view, version: 'CAT-EX-C' }),
  });

  assert.equal(report.ok, false);
  const mismatches = findingsOfKind(report, 'field_mismatch');
  const versionFinding = mismatches.find((f) => f.field === 'catalog_version');
  assert.ok(versionFinding, '必须指名目录版本字段');
  assert.equal(versionFinding.severity, 'violation');
  assert.equal(versionFinding.left?.value, 'CAT-EX-B');
  assert.equal(versionFinding.right?.value, 'CAT-EX-C');
  assert.match(versionFinding.message_zh, /catalog_version/);
});

test('负例：目录里没有这个项目，指名项目码', async () => {
  const facts = loadCanonicalBatch();
  const { report } = await runThreePaths(facts, {
    catalog: (snapshot) => ({
      ...snapshot,
      items: snapshot.items.filter((item) => item.project_code !== 'PRJ-EX-003'),
    }),
  });

  assert.equal(report.ok, false);
  const missing = findingsOfKind(report, 'catalog_missing_item');
  assert.ok(missing.length > 0, '目录缺项必须被发现');
  assert.match(missing[0].message_zh, /PRJ-EX-003/);
  assert.equal(missing[0].severity, 'violation');
});

/* ------------------------------------------------------------------ *
 * ⑤ 判据本身的边界
 * ------------------------------------------------------------------ */

test('缺失 ≠ 零：null 只与 null 相等，0 与 null 不相等', () => {
  assert.equal(valuesEqual(null, null), true);
  assert.equal(valuesEqual(0, null), false);
  assert.equal(valuesEqual(null, 0), false);
  assert.equal(valuesEqual(0, 0), true);
  // 类型不同（分 vs 元）一律判不等——不许靠解析蒙混过去。
  assert.equal(valuesEqual(12000, '120.00'), false);
  assert.equal(valuesEqual('120.00', ' 120.00 '), true);
});

test('字段清单与字段字典对齐：十个字段都是内部真实字段', async () => {
  const facts = loadCanonicalBatch();
  const { report } = await runThreePaths(facts);
  assert.deepEqual(
    [...CONFORMANCE_FIELDS].sort(),
    [
      'basis_clause',
      'case_id',
      'catalog_version',
      'institution_code',
      'original_amount',
      'patient_ref',
      'payable_amount',
      'project_code',
      'source_line_no',
      'waiver_amount',
    ],
  );
  assert.deepEqual(Object.keys(report.coverage).sort(), [...CONFORMANCE_FIELDS].sort());
});
