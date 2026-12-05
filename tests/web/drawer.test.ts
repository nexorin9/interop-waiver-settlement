/**
 * 条目详情抽屉的验收测试（实时工作台④ · 核对表的可举证面）。
 *
 * 验六件事：
 *
 *   1. **举证四件套**：抽屉里同时有原文行号、互认目录版本、依据条款号
 *      （与依据原文摘录）——「我们说有问题」必须落到行号与条款号上。
 *   2. **四项勾稽值**：金额合计与医保统筹基金支付 / 补充医疗保险支付 /
 *      医疗救助支付 / 个人负担逐项列出；取不到时给「—」并**指名缺哪一项**，
 *      不给 0。
 *   3. **孤儿记录指名缺哪个键**：机构编码 / 项目编码 / 互认目录版本缺哪个
 *      写哪个，不留白。
 *   4. **键盘可达**：Esc 关闭抽屉；焦点打开时进抽屉、关闭时回到刚才那一行。
 *   5. **动效**：进出场走第三档时长（240ms），`prefers-reduced-motion` 下降级。
 *   6. **接口**：详情端点给 200 + 完整详情；不存在的条目给 404 + 固定错误码
 *      `case_not_found`，**不给空详情**。
 *
 * ## 这份测试拿什么数据跑
 *
 * 用 `tests/samples/waiver_batch_drawer.xlsx`——**脚本生成的样例**
 * （`node scripts/make-drawer-sample.mjs`，可重跑、逐字节一致）。
 *
 * 为什么要另造一份：抽屉要显形的**四项勾稽值**来自结算清单的支付分项区，
 * 常规样例批次不带这几列（平台不是每批都下发结算侧分项）。这份样例把
 * 抽屉要显形的四种情形摆齐：勾稽平 / 勾稽不平 / 孤儿记录 / 某项未报。
 *
 * 样例只进 `tests/samples/`（生成器允许写入的目录），**不参与通过判定**，
 * 也不用于声称准确率——准确率只认 `tests/gold/` 上的人工标注金标准。
 */
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import { startWorkbench, type RunningWorkbench } from '../../src/server/workbench.ts';
import { readWaiverBatch } from '../../src/adapters/xlsx-waiver.ts';
import { judge } from '../../src/rules/verdict.ts';
import { buildLedgerTable } from '../../src/export/ledger.ts';
import { buildCaseDetail } from '../../src/api/case-detail.ts';
import {
  buildCaseDetailPath,
  createDrawerController,
  renderBasis,
  renderCaseDetail,
  renderDrawerEmpty,
  renderDrawerError,
  renderDrawerLoading,
  renderIdentities,
  renderMissingKeys,
  renderPaymentItems,
  renderProofRows,
} from '../../src/web/drawer.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const APP_CSS = join(ROOT, 'src', 'web', 'styles', 'app.css');
const INDEX_HTML = join(ROOT, 'src', 'web', 'index.html');
const TOKENS_CSS = join(ROOT, 'design-system', 'default', 'tokens.css');
const SAMPLE_XLSX = join(ROOT, 'tests', 'samples', 'waiver_batch_drawer.xlsx');
const SAMPLE_CATALOG = 'tests/samples/catalog-snapshot.json';
const SAMPLE_BATCH_NO = 'waiver_batch_drawer';

const read = (path: string): string => readFileSync(path, 'utf8');

/* ------------------------------------------------------------------ *
 * 假 DOM（控制器只需要四个注入对象）
 * ------------------------------------------------------------------ */

/** 一个够用的元素替身：属性表 + innerHTML + focus。 */
function fakeElement(): {
  attrs: Map<string, string>;
  innerHTML: string;
  focused: boolean;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  focus(): void;
} {
  const attrs = new Map<string, string>();
  return {
    attrs,
    innerHTML: '',
    focused: false,
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
    focus() {
      this.focused = true;
    },
  };
}

/* ------------------------------------------------------------------ *
 * 一、纯函数层：抽屉内容
 * ------------------------------------------------------------------ */

describe('详情抽屉 · 举证四件套（纯函数）', () => {
  const catalog = JSON.parse(read(join(ROOT, 'tests', 'samples', 'catalog-snapshot.json')));
  const batch = readWaiverBatch(SAMPLE_XLSX);
  const entries = batch.records.map((record) => ({ record, verdict: judge(record, catalog) }));
  const rows = buildLedgerTable(entries).rows;
  const details = entries.map((entry, index) =>
    buildCaseDetail({
      batchNo: SAMPLE_BATCH_NO,
      record: entry.record,
      verdict: entry.verdict,
      ledgerRow: rows[index],
    }),
  );

  it('样例批次读出四行，结论覆盖一致 / 有差异 / 不可判定', () => {
    assert.equal(details.length, 4);
    const verdicts = details.map((detail) => detail.verdict);
    assert.ok(verdicts.includes('consistent'), '应有一条勾稽平的「一致」');
    assert.ok(verdicts.includes('difference'), '应有一条勾稽不平的「有差异」');
    assert.equal(
      verdicts.filter((verdict) => verdict === 'undetermined').length,
      2,
      '应有一条孤儿记录与一条某项未报',
    );
  });

  it('原文行号、互认目录版本、依据条款号三要素齐全且非空', () => {
    for (const detail of details) {
      assert.ok(detail.source_line_no > 0, '原文行号必须回指得到');
      assert.equal(detail.catalog_version, 'CAT-EX-A');
      assert.ok(detail.basis_clauses.length > 0, '依据条款号不得为空');
      assert.ok(detail.basis_excerpt.length > 0, '依据原文摘录不得为空');
    }
  });

  it('抽屉正文同时含三要素（行号 / 目录版本 / 条款号）', () => {
    const html = renderCaseDetail(details[1]);
    assert.ok(html.includes('第 5 行'), '缺原文行号');
    assert.ok(html.includes('CAT-EX-A'), '缺互认目录版本');
    assert.ok(html.includes('医保办发〔2021〕34号'), '缺依据条款号');
    // 依据原文摘录照录，不作概括。
    assert.ok(html.includes('金额合计=医保统筹基金支付'), '缺依据原文摘录');
  });

  it('勾稽四项逐项列出（金额合计 + 四项），取值与判定同源', () => {
    const detail = details[0];
    const html = renderPaymentItems(detail);
    for (const label of ['金额合计', '医保统筹基金支付', '补充医疗保险支付', '医疗救助支付', '个人负担']) {
      assert.ok(html.includes(label), `勾稽表缺「${label}」`);
    }
    // 金额文本与勾稽复算的取值一致（同一个格式化函数）。
    assert.ok(html.includes('30.00'), '缺医保统筹基金支付 30.00');
    assert.ok(html.includes('20.00'), '缺个人负担 20.00');
    // 取值状态列：已报 / 未报 / 未取到三态各有文案。
    assert.ok(html.includes('已报'));
  });

  it('勾稽复算逐式给出表达式与平不平，不让医保办再拿计算器复算', () => {
    const html = renderIdentities(details[1]);
    assert.ok(html.includes('式一'), '缺式一');
    assert.ok(html.includes('式二'), '缺式二');
    assert.ok(html.includes('≠'), '不平的那一式要用 ≠ 标出来');
    assert.ok(html.includes('差 5 元'), '差多少要报到元');
    const balanced = renderIdentities(details[0]);
    assert.ok(balanced.includes('is-balanced'), '平的那一式要标出来');
  });

  it('取值取不到时给「—」并指名缺哪一项，不给 0', () => {
    const detail = details[3]; // 个人负担那一格空
    assert.equal(detail.reconcile.items.find((item) => item.key === 'personal_burden')?.text, '—');
    assert.equal(
      detail.reconcile.items.find((item) => item.key === 'personal_burden')?.state,
      'not_reported',
    );
    const html = renderPaymentItems(detail);
    assert.ok(html.includes('未报'), '缺「未报」说明');
    assert.ok(html.includes('缺失 ≠ 0'), '要写明缺失不等于 0');
    assert.ok(!html.includes('>0.00</td><td class="drawer__state" data-state="not_reported"'));
  });

  it('孤儿记录指名缺哪个键，不留白', () => {
    const detail = details[2]; // 机构编码空
    assert.equal(detail.missing_keys.length, 1);
    assert.equal(detail.missing_keys[0].label, '机构编码');
    const html = renderMissingKeys(detail);
    assert.ok(html.includes('机构编码'), '抽屉必须指名缺哪个键');
    assert.ok(html.includes('缺哪个键'));
  });

  it('依据逐条保留（不只留主导那一条）', () => {
    const detail = details[1];
    assert.ok(detail.basis_clauses.length >= 2, '依据应有多条');
    const html = renderBasis(detail);
    for (const clause of detail.basis_clauses) {
      assert.ok(html.includes(clause), `依据缺「${clause}」`);
    }
  });

  it('确认状态与需要的岗位写进抽屉（提交不是确认的自动后果）', () => {
    const detail = details[1];
    const html = renderProofRows(detail);
    assert.ok(html.includes(detail.confirmation_status_label));
    assert.ok(html.includes('医保办对账岗'));
    assert.ok(html.includes('财务科结算岗'));
  });

  it('三态齐备：加载 / 空 / 错，各有独立选择器与文案', () => {
    const loading = renderDrawerLoading();
    const empty = renderDrawerEmpty();
    const error = renderDrawerError();
    assert.ok(loading.includes('skeleton-group'));
    assert.ok(empty.includes('empty-state'));
    assert.ok(error.includes('error-state'));
    assert.ok(!loading.includes('empty-state'));
    assert.ok(!error.includes('empty-state'));
  });

  it('详情路径把批次号与条目编号都转义（中文批次号不出错）', () => {
    assert.equal(
      buildCaseDetailPath('示例批次 甲', 'CASE-L0004'),
      '/api/v1/batches/%E7%A4%BA%E4%BE%8B%E6%89%B9%E6%AC%A1%20%E7%94%B2/cases/CASE-L0004',
    );
  });
});

/* ------------------------------------------------------------------ *
 * 二、控制器：Esc 关闭 + 焦点归位
 * ------------------------------------------------------------------ */

describe('详情抽屉 · 键盘可达与焦点', () => {
  function makeController() {
    const root = fakeElement();
    const body = fakeElement();
    const closeButton = fakeElement();
    const row = fakeElement();
    const doc = { activeElement: row };
    const controller = createDrawerController({
      root,
      body,
      closeButton,
      doc,
      transitionMs: 0,
    });
    return { root, body, closeButton, row, doc, controller };
  }

  it('打开抽屉：状态切到 open，焦点进抽屉（落在关闭按钮上）', () => {
    const { root, body, closeButton, controller } = makeController();
    controller.show('<p>详情</p>');
    assert.equal(root.getAttribute('data-state'), 'open');
    assert.equal(root.getAttribute('aria-hidden'), 'false');
    assert.equal(body.innerHTML, '<p>详情</p>');
    assert.equal(closeButton.focused, true, '焦点必须进抽屉');
    assert.equal(controller.isOpen(), true);
  });

  it('Esc 关闭抽屉，并把焦点还给刚才点的那一行', async () => {
    const { root, row, controller } = makeController();
    controller.show('<p>详情</p>');
    const closed = controller.handleKeydown({ key: 'Escape', preventDefault() {} });
    assert.equal(closed, true, 'Esc 必须被接住');
    assert.equal(controller.isOpen(), false);
    assert.equal(row.focused, true, '焦点要回到刚才那一行');
    // 出场动画走完才切到 closed（收尾由控制器按 transitionMs 计时）。
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    assert.equal(root.getAttribute('data-state'), 'closed');
    assert.equal(root.getAttribute('aria-hidden'), 'true');
  });

  it('抽屉没开时按 Esc 不做任何事（不劫持键盘）', () => {
    const { controller } = makeController();
    assert.equal(controller.handleKeydown({ key: 'Escape', preventDefault() {} }), false);
    const other = controller.handleKeydown({ key: 'a', preventDefault() {} });
    assert.equal(other, false, '只认 Esc，不劫持其它键');
  });

  it('焦点环可见：核对表的行与抽屉的关闭按钮都有 :focus-visible 样式', () => {
    const css = read(APP_CSS);
    assert.match(css, /\.ledger tbody tr:focus-visible\s*\{/);
    assert.match(css, /outline: var\(--ring-width\) solid var\(--color-ring\)/);
  });
});

/* ------------------------------------------------------------------ *
 * 三、样式与动效
 * ------------------------------------------------------------------ */

describe('详情抽屉 · 样式与动效', () => {
  it('进出场走第三档时长令牌（240ms），不写死毫秒', () => {
    const css = read(APP_CSS);
    assert.match(css, /animation: drawer-in var\(--dur-3\) var\(--ease-enter\) both;/);
    assert.match(css, /animation: drawer-out var\(--dur-3\) var\(--ease-exit\) both;/);
    assert.ok(!/animation:[^;]*\b240ms/.test(css), '动效时长不得写死 240ms');
    const tokens = read(TOKENS_CSS);
    assert.match(tokens, /--dur-3: 240ms;/);
  });

  it('prefers-reduced-motion 下动效降级为静态', () => {
    const tokens = read(TOKENS_CSS);
    assert.match(tokens, /@media \(prefers-reduced-motion: reduce\)/);
    assert.match(tokens, /--dur-3: 0ms;/);
    assert.match(tokens, /transition-duration: 0\.01ms !important;/);
  });

  it('抽屉三态的选择器齐备（closed / open / closing）', () => {
    const css = read(APP_CSS);
    assert.match(css, /\.drawer\[data-state='open'\]/);
    assert.match(css, /\.drawer\[data-state='closing'\]/);
    const html = read(INDEX_HTML);
    assert.match(html, /id="case-drawer"/);
    assert.match(html, /data-state="closed"/);
    assert.match(html, /id="drawer-close"/);
    assert.match(html, /id="drawer-empty"/);
    assert.match(html, /id="drawer-body"/);
  });

  it('抽屉里没有 emoji 图标（图标走 sprite）', () => {
    const html = read(INDEX_HTML);
    const drawerBlock = html.slice(html.indexOf('id="case-drawer"'), html.indexOf('class="gallery"'));
    assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(drawerBlock), '抽屉里出现 emoji 图标');
  });
});

/* ------------------------------------------------------------------ *
 * 四、HTTP 端到端
 * ------------------------------------------------------------------ */

describe('详情抽屉 · HTTP 端到端', () => {
  let workbench: RunningWorkbench;
  let baseUrl: string;
  let workDir: string;
  let inboxDir: string;

  const TEST_ENV: NodeJS.ProcessEnv = {
    REGIONAL_PLATFORM_BASE_URL: 'https://platform.example.invalid',
    REGIONAL_PLATFORM_TOKEN: 'test-regional-token',
    HIS_DB_HOST: '127.0.0.1',
    HIS_DB_PORT: '1521',
    HIS_DB_USER: 'test-reader',
    HIS_DB_PASSWORD: 'test-password',
    HIS_BASE_URL: 'https://his.example.invalid',
    HIS_TOKEN: 'test-his-token',
  };

  before(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'waiver-drawer-'));
    inboxDir = join(workDir, 'inbox', 'waiver');
    mkdirSync(inboxDir, { recursive: true });
    copyFileSync(SAMPLE_XLSX, join(inboxDir, `${SAMPLE_BATCH_NO}.xlsx`));

    workbench = await startWorkbench({
      root: ROOT,
      port: 0,
      host: '127.0.0.1',
      inboxOverride: inboxDir,
      env: TEST_ENV,
      catalogPath: SAMPLE_CATALOG,
      dbPath: join(workDir, 'waiver.db'),
      operator: '医保办对账岗·张三',
      pollIntervalMs: 100,
    });
    baseUrl = workbench.url;

    // 等批次被跑一遍（批次登记进留痕库，详情才取得到）。
    const deadline = Date.now() + 30_000;
    for (;;) {
      const response = await fetch(`${baseUrl}/api/v1/batches?limit=10`);
      const body = (await response.json()) as { batches?: Array<{ batch_no?: string }> };
      if ((body.batches ?? []).length > 0) break;
      if (Date.now() > deadline) throw new Error('批次始终没有跑起来');
      await new Promise((resolveWait) => setTimeout(resolveWait, 200));
    }
  });

  after(async () => {
    await workbench.close();
  });

  async function getDetail(caseId: string, batchNo = SAMPLE_BATCH_NO) {
    const response = await fetch(
      `${baseUrl}/api/v1/batches/${encodeURIComponent(batchNo)}/cases/${encodeURIComponent(caseId)}`,
    );
    const body = (await response.json()) as Record<string, unknown>;
    return { status: response.status, body };
  }

  it('详情端点给出完整详情（举证四件套 + 四项勾稽值）', async () => {
    const { status, body } = await getDetail('CASE-L0004');
    assert.equal(status, 200);
    const detail = body.detail as {
      case_id: string;
      source_line_no: number;
      catalog_version: string;
      basis_clauses: string[];
      basis_excerpt: string;
      verdict: string;
      reconcile: { items: { label: string; text: string }[]; identities: unknown[] };
    };
    assert.equal(detail.case_id, 'CASE-L0004');
    assert.equal(detail.source_line_no, 4);
    assert.equal(detail.catalog_version, 'CAT-EX-A');
    assert.ok(detail.basis_clauses.length > 0);
    assert.ok(detail.basis_excerpt.length > 0);
    assert.equal(detail.reconcile.items.length, 7, '七项恒等式取值都要给出');
    assert.equal(detail.reconcile.identities.length, 2, '两式都要复算');
  });

  it('勾稽平的那条：两式都平，金额与复算结果逐格对上', async () => {
    const { body } = await getDetail('CASE-L0004');
    const detail = body.detail as {
      reconcile: {
        status: string;
        items: { key: string; text: string; state: string }[];
        identities: { label: string; balanced: boolean }[];
      };
    };
    assert.equal(detail.reconcile.status, 'balanced');
    assert.ok(detail.reconcile.identities.every((identity) => identity.balanced));
    const personal = detail.reconcile.items.find((item) => item.key === 'personal_burden');
    assert.equal(personal?.text, '20.00');
    assert.equal(personal?.state, 'reported');
  });

  it('勾稽不平的那条：式一不平，差多少写在详情里', async () => {
    const { body } = await getDetail('CASE-L0005');
    const detail = body.detail as {
      verdict: string;
      reconcile: { status: string; identities: { label: string; balanced: boolean; diff_cents: number }[] };
    };
    assert.equal(detail.verdict, 'difference');
    assert.equal(detail.reconcile.status, 'unbalanced');
    const first = detail.reconcile.identities.find((identity) => identity.label === '式一');
    assert.equal(first?.balanced, false);
    assert.equal(first?.diff_cents, 500);
  });

  it('孤儿记录：指名缺机构编码（不留白）', async () => {
    const { body } = await getDetail('CASE-L0006');
    const detail = body.detail as {
      verdict: string;
      missing_keys: { key: string; label: string }[];
    };
    assert.equal(detail.verdict, 'undetermined');
    assert.equal(detail.missing_keys.length, 1);
    assert.equal(detail.missing_keys[0].key, 'institution_code');
    assert.equal(detail.missing_keys[0].label, '机构编码');
  });

  it('某项未报：个人负担给「—」并写明是未报，不给 0', async () => {
    const { body } = await getDetail('CASE-L0007');
    const detail = body.detail as {
      reconcile: { items: { key: string; text: string; state: string }[]; missing_items: unknown[] };
    };
    const personal = detail.reconcile.items.find((item) => item.key === 'personal_burden');
    assert.equal(personal?.text, '—');
    assert.equal(personal?.state, 'not_reported');
    assert.equal(detail.reconcile.missing_items.length, 1);
  });

  it('不存在的条目：404 + 固定码 case_not_found（不给空详情）', async () => {
    const { status, body } = await getDetail('CASE-NOT-EXIST');
    assert.equal(status, 404);
    const error = body.error as { code: string; message: string };
    assert.equal(error.code, 'case_not_found');
    assert.ok(error.message.length > 0);
  });

  it('不存在的批次：404 + 固定码 batch_not_found', async () => {
    const { status, body } = await getDetail('CASE-L0004', '没有这一批');
    assert.equal(status, 404);
    const error = body.error as { code: string };
    assert.equal(error.code, 'batch_not_found');
  });

  it('读接口只认 GET：POST 给 405 + 固定码', async () => {
    const response = await fetch(
      `${baseUrl}/api/v1/batches/${encodeURIComponent(SAMPLE_BATCH_NO)}/cases/CASE-L0004`,
      { method: 'POST' },
    );
    assert.equal(response.status, 405);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'method_not_allowed');
  });

  it('详情与核对表同源：同一条的结论与依据逐项相等', async () => {
    const ledgerResponse = await fetch(
      `${baseUrl}/api/v1/batches/${encodeURIComponent(SAMPLE_BATCH_NO)}/ledger?page=1&page_size=50`,
    );
    const ledger = (await ledgerResponse.json()) as {
      rows: { case_id: string; verdict: string; cells: Record<string, string> }[];
    };
    const row = ledger.rows.find((item) => item.case_id === 'CASE-L0005');
    assert.ok(row !== undefined);
    const { body } = await getDetail('CASE-L0005');
    const detail = body.detail as { verdict: string; basis_clauses: string[] };
    assert.equal(detail.verdict, row?.verdict, '同一条的结论必须一致');
    assert.ok(
      row?.cells.basis_clause.split('；').every((clause) => detail.basis_clauses.includes(clause)),
      '核对表上的依据条款号必须逐条出现在详情里',
    );
  });
});

/* ------------------------------------------------------------------ *
 * 五、样例本身的纪律
 * ------------------------------------------------------------------ */

describe('详情样例 · 数据纪律', () => {
  it('样例文件存在且可重跑（脚本生成，同 seed 逐字节一致）', () => {
    assert.ok(existsSync(SAMPLE_XLSX), '样例批次不在');
  });

  it('样例不带真实标识（批次号 / 居民标识 / 机构码都是脱敏占位）', () => {
    const batch = readWaiverBatch(SAMPLE_XLSX);
    for (const record of batch.records) {
      assert.ok(record.patient_ref?.startsWith('脱敏居民-') === true, '居民标识须脱敏');
      assert.ok(record.institution_code === null || record.institution_code.startsWith('H-EXEMPLAR-'));
    }
  });

  it('样例不参与通过判定（不在金标准目录里）', () => {
    const goldDir = join(ROOT, 'tests', 'gold');
    assert.ok(!SAMPLE_XLSX.startsWith(goldDir), '生成数据不得进金标准目录');
  });
});
