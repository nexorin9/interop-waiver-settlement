#!/usr/bin/env node
/**
 * 三形态取数一致性核对（QA 通道）：把一份事实渲染成三种物理形态，各走各的
 * 适配器解析，归一到 WaiverRecord 之后逐字段比对，落一份可复核的报告。
 *
 * 产物：
 *   reports/conformance-report.json —— 机器可读（逐字段比对结果 + 发现清单）
 *   reports/conformance-report.md   —— 给人看的一页纸
 *
 * 退出码：0 = 无违反级发现；1 = 有违反级发现（两条取数路没对上，先查取数口径）；
 *         2 = 输入或运行错误。
 *
 * 用法：
 *   node scripts/conformance-check.mjs [--facts <路径>] [--out-dir <目录>]
 *
 * 说明：这里的平台替身与院内库替身是**开发期验证替身**（脚本自带的本地
 * HTTP 响应与 Oracle 行），不是产品运行路径——产品路径上的凭据与协议见
 * `docs/interop-spec.md` 与环境变量。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  catalogViewFromSnapshot,
  renderConformanceMarkdown,
  runConformance,
  subjectsFromHisChargeGroups,
  subjectsFromWaiverRecords,
} from '../src/adapters/conformance.ts';
import { fetchHisCharges, HIS_REQUIRED_COLUMNS } from '../src/adapters/his-db.ts';
import { fetchRegionalCatalog } from '../src/adapters/regional-catalog.ts';
import { readWaiverBatch } from '../src/adapters/xlsx-waiver.ts';
import {
  loadCanonicalBatch,
  renderCatalogSnapshot,
  renderDeliveryXlsx,
  renderHisRows,
  HIS_VIEW_COLUMNS,
} from './lib/conformance-fixture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function parseArgs(argv) {
  const opts = {
    facts: join(ROOT, 'tests', 'fixtures', 'conformance', 'batch.json'),
    outDir: join(ROOT, 'reports'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--facts') opts.facts = resolve(argv[++i]);
    else if (arg === '--out-dir') opts.outDir = resolve(argv[++i]);
    else throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

/** 开发期替身：Oracle 只读视图的假驱动。 */
class ProbeDriver {
  constructor(rows, columns) {
    this.rows = rows;
    this.columns = columns;
  }
  async connect() {}
  async query(sql) {
    if (sql.includes('nls_database_parameters')) {
      return { columns: ['VALUE'], rows: [{ VALUE: 'AL32UTF8' }] };
    }
    if (sql.startsWith('ALTER SESSION')) return { columns: [], rows: [] };
    if (sql.startsWith('SELECT *')) return { columns: this.columns, rows: [] };
    return { columns: this.columns, rows: this.rows };
  }
  async close() {}
}

/** 开发期替身：区域平台互认目录的本地响应。 */
class ProbeRegionalClient {
  constructor(snapshot) {
    this.snapshot = snapshot;
  }
  async get(request) {
    if (request.url.includes('/catalog/versions')) {
      return { status: 200, body: JSON.stringify({ versions: [this.snapshot.version] }) };
    }
    return { status: 200, body: JSON.stringify(this.snapshot) };
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const facts = loadCanonicalBatch(opts.facts);
  const dir = mkdtempSync(join(tmpdir(), 'waiver-conformance-'));
  try {
    // ① 区域平台 xlsx 文件投递。
    const deliveryPath = join(dir, 'delivery.xlsx');
    writeFileSync(deliveryPath, renderDeliveryXlsx(facts));
    const delivery = readWaiverBatch(deliveryPath);

    // ② 院内 HIS 只读视图。
    const his = await fetchHisCharges({
      batch_no: facts.batch_no,
      driver: new ProbeDriver(renderHisRows(facts), [...HIS_VIEW_COLUMNS]),
      credentials: {
        host: '127.0.0.1',
        port: 1521,
        user: 'probe',
        password: 'probe',
        connect_string: '127.0.0.1:1521',
        source_env_vars: ['HIS_DB_HOST', 'HIS_DB_PORT', 'HIS_DB_USER', 'HIS_DB_PASSWORD'],
      },
      charset: {
        charset: 'AL32UTF8',
        nls_lang: 'SIMPLIFIED CHINESE_CHINA.AL32UTF8',
        source: 'default',
      },
      connect_timeout_ms: 1000,
      max_attempts: 1,
      backoff_ms: 0,
    });

    // ③ 区域平台互认目录 HTTP GET。
    const catalog = await fetchRegionalCatalog({
      version: facts.catalog_version,
      client: new ProbeRegionalClient(renderCatalogSnapshot(facts)),
      credentials: {
        endpoint: {
          base_url: 'https://interop.example.invalid',
          scheme: 'https',
          host: 'interop.example.invalid',
          path_prefix: '',
        },
        token: 'probe-token',
        source_env_vars: ['REGIONAL_PLATFORM_BASE_URL', 'REGIONAL_PLATFORM_TOKEN'],
      },
      timeout_ms: 1000,
      max_attempts: 1,
      backoff_ms: 0,
    });

    const report = runConformance({
      subjects: [
        ...subjectsFromWaiverRecords(delivery.records),
        ...subjectsFromHisChargeGroups(his.groups),
      ],
      catalog: catalog.snapshot ? catalogViewFromSnapshot(catalog.snapshot) : null,
    });

    mkdirSync(opts.outDir, { recursive: true });
    const jsonPath = join(opts.outDir, 'conformance-report.json');
    const mdPath = join(opts.outDir, 'conformance-report.md');
    writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    writeFileSync(mdPath, renderConformanceMarkdown(report), 'utf8');

    process.stdout.write(
      [
        `三形态一致性核对：${report.ok ? '通过' : '不通过'}`,
        `记录 ${report.summary.subjects} 条｜对齐比对 ${report.summary.compared_pairs} 对｜逐字段比对 ${report.summary.compared_fields} 项`,
        `违反 ${report.summary.violations}｜业务差异 ${report.summary.business_differences}｜备注 ${report.summary.notes}`,
        `报告：${jsonPath}`,
        `报告：${mdPath}`,
        '',
      ].join('\n'),
    );
    process.exitCode = report.ok ? 0 : 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  process.stderr.write(`三形态一致性核对失败：${err?.message ?? err}\n`);
  process.exitCode = 2;
});
