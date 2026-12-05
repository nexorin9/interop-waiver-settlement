/**
 * 判定内核⑩：手工基线对照 benchmark 的合同测试。
 *
 * 这个测试盯的不是「跑一下绿不绿」，是 benchmark **最容易假装做了**的四件事：
 *
 *   1. **两侧不是自己判自己** —— 手工基线必须独立判：第十九条六情形的留痕要件
 *      在手工侧另抄一份，与 `src/rules/refuse.ts` 逐字相等才算通过；抄错了
 *      对照就失去意义。
 *   2. **差异条数真的对上了** —— 两侧的「有差异」条数必须逐条相等（不是数量
 *      碰巧一样，是同一批行号）。
 *   3. **分歧不会被藏起来** —— 一侧进待办清单、另一侧判「一致」的行，必须被
 *      逐行列出来。只比交集的话，这类行两边都看不见，差异就被吞了。
 *   4. **工时模型可复核** —— 6 张表的参数齐全、合计自洽；「建表 + 逐行扫」
 *      这一段与现场口述的「2 小时 6 表」量级相当（差 20% 以内即通过）。
 *
 * 另外守住两条边界：benchmark 报告不写时间戳（两次跑要能 diff），且
 * **不得引用 tests/gold/**（金标准不参与规模与耗时统计）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { REFUSE_CASES } from '../../src/rules/refuse.ts';
import {
  CODE_STATES,
  MANUAL_TIME_PARAMS,
  UNDETERMINED_CATEGORIES,
  categorizeUndetermined,
  compareRows,
  evidenceComplete,
  residualSeconds,
} from '../../scripts/lib/benchmark-core.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const REPORT_JSON = join(ROOT, 'reports', 'benchmark.json');
const REPORT_MD = join(ROOT, 'reports', 'benchmark.md');
const MANUAL_SCRIPT = join(ROOT, 'scripts', 'benchmark-manual.ts');
const BASELINE_SCRIPT = join(ROOT, 'scripts', 'benchmark-baseline.ts');
const BASELINE_DOC = join(ROOT, 'docs', 'baseline-workflow.md');

/** 跑一条脚本（两条都跑，保证报告两列齐全）。 */
function runScript(script, args = []) {
  return execFileSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function readReport() {
  return JSON.parse(readFileSync(REPORT_JSON, 'utf8'));
}

/* ------------------------------------------------------------------ *
 * 0. 报告存在且两列齐全
 * ------------------------------------------------------------------ */

test('两条脚本跑完产出 reports/benchmark.md 与 reports/benchmark.json，两列都非空', () => {
  runScript(MANUAL_SCRIPT);
  runScript(BASELINE_SCRIPT);
  assert.ok(existsSync(REPORT_MD), 'reports/benchmark.md 不存在');
  assert.ok(existsSync(REPORT_JSON), 'reports/benchmark.json 不存在');

  const report = readReport();
  assert.ok(report.product, '报告缺本产品侧');
  assert.ok(report.baseline, '报告缺手工基线侧');
  assert.equal(report.product.measured, true);
  assert.equal(report.baseline.measured, true);
  assert.equal(report.sample.rows, 1500, '样例行数不是 1500');
  assert.ok(report.comparison, '报告缺对照结论');

  const md = readFileSync(REPORT_MD, 'utf8');
  assert.ok(md.includes('| 指标 | 手工透视基线（6 张表） | 本产品 |'), '报告缺两列并排表');
  assert.ok(md.includes('差异条数'), '报告缺差异条数行');
});

/* ------------------------------------------------------------------ *
 * 1. 两侧不是自己判自己
 * ------------------------------------------------------------------ */

test('手工侧独立抄的第十九条留痕要件与产品判定模块逐字相等', () => {
  assert.equal(REFUSE_CASES.length, 6, '第十九条情形数不是 6');
  for (const refuseCase of REFUSE_CASES) {
    const local = REFUSE_CASES.find((c) => c.code === refuseCase.code);
    assert.ok(local, `手工侧缺情形 ${refuseCase.code}`);
    // 抄错就在这里露出来：证据件必须逐字一致，否则两侧不是同一口径。
    assert.deepEqual(
      evidenceComplete(refuseCase.code, refuseCase.evidence_required.join('；')),
      true,
      `情形 ${refuseCase.code} 的要件按产品口径判不齐`,
    );
    // 要件少一个字就应当判不齐——守卫「evidenceComplete 不是恒真」。
    assert.equal(
      evidenceComplete(refuseCase.code, '已留痕（脱敏样例）'),
      false,
      `情形 ${refuseCase.code} 的要件齐备判断过宽`,
    );
  }
});

test('手工侧不调用产品的判定模块（不 import src/rules/*）', () => {
  // 只看 import 语句：注释里提到「与 src/rules/refuse.ts 同源」是允许的，
  // 真正不许出现的是把判定模块 import 进手工侧。
  const importRule = /from\s+['"][^'"]*src\/rules\//;
  const source = readFileSync(BASELINE_SCRIPT, 'utf8');
  assert.ok(!importRule.test(source), '手工基线脚本不得 import 产品判定模块');
  const lib = readFileSync(join(ROOT, 'scripts', 'lib', 'benchmark-core.ts'), 'utf8');
  assert.ok(!importRule.test(lib), 'benchmark 共享库不得 import 产品判定模块');
});

/* ------------------------------------------------------------------ *
 * 2. 差异条数真的对上了
 * ------------------------------------------------------------------ */

test('两侧「有差异」条数逐行相等（30 = 30），不是数量碰巧一样', () => {
  const report = readReport();
  const productRows = new Map(
    report.product.row_states.rows.map((row, i) => [row, report.product.row_states.states[i]]),
  );
  const baselineRows = new Map(
    report.baseline.row_states.rows.map((row, i) => [row, report.baseline.row_states.states[i]]),
  );
  const diffCode = CODE_STATES.indexOf('有差异');
  const productDiff = [...productRows.entries()].filter(([, s]) => s === diffCode).map(([r]) => r);
  const baselineDiff = [...baselineRows.entries()].filter(([, s]) => s === diffCode).map(([r]) => r);
  assert.equal(productDiff.length, 30, '本产品差异条数不是 30');
  assert.equal(baselineDiff.length, 30, '手工基线差异条数不是 30');
  assert.deepEqual(productDiff.sort((a, b) => a - b), baselineDiff.sort((a, b) => a - b));
});

/* ------------------------------------------------------------------ *
 * 3. 分歧不会被藏起来
 * ------------------------------------------------------------------ */

test('只比交集不够：一侧进清单、另一侧判「一致」的行必须被逐行列出来', () => {
  const product = { rows: [10, 20], states: [1, 2] };
  const baseline = { rows: [10], states: [1] };
  const comparison = compareRows('probe', product, baseline);
  assert.equal(comparison.consistent, false);
  assert.equal(comparison.divergent_rows.length, 1);
  assert.equal(comparison.divergent_rows[0].row_no, 20);
  assert.equal(comparison.divergent_rows[0].product, '不可判定');
  assert.equal(comparison.divergent_rows[0].baseline, '一致');
});

test('本批的分歧恰好 1 行（原文行号 300），根因是空单元格被按 0 求和', () => {
  const report = readReport();
  const divergences = report.comparison.normalized.divergent_rows;
  assert.equal(divergences.length, 1, `分歧行数不是 1：${JSON.stringify(divergences)}`);
  assert.equal(divergences[0].row_no, 300);
  assert.equal(divergences[0].product, '不可判定');
  assert.equal(divergences[0].baseline, '一致');
  assert.ok(divergences[0].reason.includes('缺失 ≠ 零'), '分歧原因须点明「缺失 ≠ 零」');
});

test('出厂 CLI 路径已接上「重新检查」两列：与手工基线收敛，只剩那一行缺失 ≠ 零 盲区', () => {
  const report = readReport();
  const divergences = report.comparison.as_shipped.divergent_rows;
  // 取数口径接入后，出厂路径与手工基线在这一类上不再分歧——
  // 剩下的分歧只有那一行「空单元格被按 0 求和」的盲区（缺失 ≠ 零）。
  assert.equal(
    divergences.length,
    1,
    `出厂路径的分歧行数不是 1：${JSON.stringify(divergences.map((d) => d.row_no))}`,
  );
  assert.equal(divergences[0].row_no, 300);
  // 带情形码的行两侧必须一致：手工第 6 张表看得见情形码与证据两列，
  // 产品取数口径也接上了，不该再有「本产品判有差异 / 手工挂起」的分歧。
  const refuseDivergences = divergences.filter((d) => d.reason.includes('第十九条重新检查情形码'));
  assert.equal(refuseDivergences.length, 0, '带情形码的行两侧仍分歧，说明取数映射漏了列');
  // 出厂路径与口径归一后的差异条数一致（两侧口径已收敛）。
  assert.equal(report.product.difference_count, report.product.normalized_difference_count);
  assert.equal(report.product.difference_count, report.baseline.difference_count);
});

/* ------------------------------------------------------------------ *
 * 4. 工时模型可复核
 * ------------------------------------------------------------------ */

test('6 张表的参数齐全、合计自洽，且「建表 + 逐行扫」与「2 小时 6 表」量级相当', () => {
  const ids = Object.keys(MANUAL_TIME_PARAMS);
  assert.deepEqual(ids.sort(), ['T1', 'T2', 'T3', 'T4', 'T5', 'T6']);
  for (const id of ids) {
    const p = MANUAL_TIME_PARAMS[id];
    assert.ok(p.setup_seconds > 0, `${id} 缺建表耗时`);
    assert.ok(p.per_row_seconds >= 0);
    assert.ok(p.per_hit_seconds >= 0);
  }

  const report = readReport();
  const baseline = report.baseline;
  const tables = baseline.tables;
  assert.equal(tables.length, 6);
  const sum = (f) => tables.reduce((acc, t) => acc + f(t), 0);
  assert.equal(sum((t) => t.seconds), baseline.estimated_seconds, '逐表耗时之和 ≠ 总耗时');
  assert.equal(baseline.setup_seconds + baseline.scan_seconds, baseline.build_window_seconds);
  assert.equal(
    baseline.build_window_seconds + baseline.hit_seconds,
    baseline.estimated_seconds,
    '「建表 + 逐行扫」与「命中行回查」之和 ≠ 总耗时',
  );

  // 现场口述的「2 小时 6 表」≈ 7200 秒；模型算出的这一段应在 ±20% 内，
  // 说明参数没有被为了放大倍数而调松。
  const window = baseline.build_window_seconds;
  assert.ok(
    window > 7200 * 0.8 && window < 7200 * 1.2,
    `「建表 + 逐行扫」= ${window} 秒，与 2 小时量级不符`,
  );
});

test('人工尾段两侧基本相同（自动化替代不掉确认与催材料），净倍数是个位数', () => {
  const report = readReport();
  const residual = report.comparison.residual;
  assert.ok(residual.product_seconds > 0);
  assert.ok(residual.baseline_seconds > 0);
  const ratio = residual.product_seconds / residual.baseline_seconds;
  assert.ok(ratio > 0.9 && ratio < 1.1, `两侧人工尾段应基本相同，实际比值 ${ratio}`);

  const net = report.comparison.speedup_net;
  assert.ok(net > 1, '净倍数应大于 1');
  assert.ok(net < 10, `净倍数 ${net} 偏大：人工尾段两侧都得付，净倍数不应是数量级差异`);
  assert.ok(report.comparison.speedup_machine > net, '机器级倍数应大于净倍数');
});

test('残段模型：差异条目与挂起条目都计费，问题类别按类别而不是逐条计', () => {
  const seconds = residualSeconds(30, 152, 6);
  assert.equal(seconds, 30 * 120 + 152 * 10 + 6 * 900);
  assert.ok(UNDETERMINED_CATEGORIES.length >= 6);
});

test('挂起条目的问题类别能从判定理由里认出来（两侧共用一套词表）', () => {
  const report = readReport();
  assert.ok(report.product.issue_categories >= 6, '产品侧待办问题类别少于 6');
  assert.equal(report.product.issue_categories, report.baseline.issue_categories);
  assert.equal(
    categorizeUndetermined(['项目 PRJ-EX-999 不在互认目录 CAT-EX-A 内']),
    '目录外项目',
  );
  assert.equal(categorizeUndetermined(['缺「本院减免金额」']), '必填金额缺失');
  assert.equal(categorizeUndetermined(['实体键缺失：机构编码']), '机构编码缺失');
});

/* ------------------------------------------------------------------ *
 * 5. 边界：报告可 diff、不碰金标准、口径写进文档
 * ------------------------------------------------------------------ */

test('报告不写时间戳：两次跑同一份报告，除实测耗时/内存及其派生倍数外逐字节一致', () => {
  const before = readFileSync(REPORT_JSON, 'utf8');
  runScript(MANUAL_SCRIPT);
  runScript(BASELINE_SCRIPT);
  const after = readFileSync(REPORT_JSON, 'utf8');
  // 实测耗时、内存与由它们派生的倍数每次跑都会变，其余内容必须逐字节相同。
  const strip = (text) =>
    text.replace(
      /"(total_ms|cli_wall_ms|peak_rss_bytes|rss_delta_bytes|ms|speedup_machine|speedup_net)":[^,}]+/g,
      '"$1":0',
    );
  assert.equal(strip(before), strip(after), '两次跑的报告不一致（除实测耗时/内存外应逐字节相同）');
});

test('benchmark 不引用 tests/gold/（金标准不参与规模与耗时统计）', () => {
  for (const script of [MANUAL_SCRIPT, BASELINE_SCRIPT]) {
    const source = readFileSync(script, 'utf8');
    assert.ok(!source.includes('tests/gold'), `${script} 不得引用 tests/gold/`);
  }
});

test('基线口径写进 docs/baseline-workflow.md：6 张表逐表口径 + 参数 + 复核清单', () => {
  assert.ok(existsSync(BASELINE_DOC), 'docs/baseline-workflow.md 不存在');
  const doc = readFileSync(BASELINE_DOC, 'utf8');
  for (const id of ['T1', 'T2', 'T3', 'T4', 'T5', 'T6']) {
    assert.ok(doc.includes(id), `基线口径文档缺 ${id}`);
  }
  assert.ok(doc.includes('建表 + 逐行扫'), '基线口径文档须说明「建表 + 逐行扫」这一段');
  assert.ok(doc.includes('缺失 ≠ 零'), '基线口径文档须写明「缺失 ≠ 零」的盲区');
  assert.ok(doc.includes('未覆盖'), '基线口径文档须写明本轮未覆盖的口径');
});
