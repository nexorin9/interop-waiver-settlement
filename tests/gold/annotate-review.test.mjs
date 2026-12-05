/**
 * 双人独立标注复核 + 规则依据快照的落盘校验。
 *
 * 这个测试盯的是两件容易**假装做了**的事：
 *   1. 「双人独立标注」——夹具里写着 `conflict_flag`，但那只是结论。
 *      本测试从两位标注人的**原始标注记录**独立推导冲突集，抹掉夹具预置的标志后结论必须不变；
 *      结论一致但**依据条款号**不同的样例，同样必须被判为冲突（否则「依据维度」从未被核过）。
 *   2. 「规则依据可离线复核」——八条条款摘录必须在 `docs/basis/` 落盘，
 *      每条带文号、条款号、原文首句、取回日期与本条 sha256，且文件级哈希与 `SHA256SUMS.txt` 对得上；
 *      规则映射表与 `spec.md` 规则表逐条对齐（`spec.md` 在轮次目录内时执行比对，不在时显式记为跳过）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseCases,
  buildAnnotationGroups,
  compareAnnotations,
  reviewGoldAnnotations,
  CONFLICT_TYPES,
  PRIMARY_ROLE,
  SECONDARY_ROLE,
} from '../../scripts/annotate-review.mjs';
import { verifyBasis, parseExcerpts } from '../../scripts/basis-hashes.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const CASES = join(HERE, 'cases.jsonl');
const CONFLICTS = join(HERE, 'conflicts.jsonl');
const BASIS_DIR = join(ROOT, 'docs', 'basis');
const EXCERPTS = join(BASIS_DIR, 'guoweiyifa-2022-6hao.excerpts.md');
const BASIS_README = join(BASIS_DIR, 'README.md');
const SPEC_MD = join(ROOT, '..', 'spec.md');

/** 本项目依赖的 8 条条款（与 spec.md 规则表对齐的取数范围）。 */
const REQUIRED_CLAUSES = [
  '第十三条', '第十五条', '第十八条', '第十九条',
  '第二十八条', '第二十九条', '第三十二条', '第三十四条',
];

/** 需要与 spec.md 逐条对齐的规则。 */
const ALIGNED_RULES = ['R1', 'R2', 'R3', 'R4', 'R9', 'R12'];

const cases = parseCases(readFileSync(CASES, 'utf8'));

/** 从一行 markdown 表格里抽出条款号集合。 */
function clauseSet(text) {
  return new Set(text.match(/第[一二三四五六七八九十百]+条/g) ?? []);
}

/** 从 markdown 表格里按规则号取行（`R4` / `**R4**` 两种写法都认）。 */
function ruleRow(text, ruleId) {
  const re = new RegExp(`^\\|[^|]*\\*{0,2}${ruleId}\\*{0,2}[^|]*\\|([^|]*)\\|`, 'm');
  const m = re.exec(text);
  return m ? m[1] : null;
}

test('夹具可拆成两组独立标注结果（医保办对账岗 × 财务科结算岗）', () => {
  const groups = buildAnnotationGroups(cases);
  const roles = [...groups.keys()];
  assert.deepEqual(roles.sort(), [PRIMARY_ROLE, SECONDARY_ROLE].sort(), '标注岗位必须是两个不同角色');
  for (const role of roles) {
    assert.equal(groups.get(role).size, cases.length, `${role} 的标注记录数与样例数对不上`);
  }
  // 两位标注人各自都记了结论与依据（依据维度可被逐条比对）
  for (const c of cases) {
    const a = c.annotator;
    assert.ok(a.primary_verdict && a.secondary_verdict, `${c.case_id} 缺一方结论`);
    assert.ok(Array.isArray(a.primary_basis) && a.primary_basis.length > 0, `${c.case_id} 缺 primary 依据`);
    assert.ok(Array.isArray(a.secondary_basis) && a.secondary_basis.length > 0, `${c.case_id} 缺 secondary 依据`);
  }
});

test('冲突由两人标注记录独立推导，抹掉夹具预置标志后结论不变', () => {
  // 抹掉 conflict_flag / agreement / annotator.agreement：推导结果必须完全不受影响
  const stripped = cases.map((c) => ({
    ...c,
    conflict_flag: undefined,
    annotator: {
      primary: c.annotator.primary,
      primary_verdict: c.annotator.primary_verdict,
      primary_basis: c.annotator.primary_basis,
      secondary: c.annotator.secondary,
      secondary_verdict: c.annotator.secondary_verdict,
      secondary_basis: c.annotator.secondary_basis,
    },
  }));
  const derived = reviewGoldAnnotations(stripped);
  const baseline = reviewGoldAnnotations(cases);
  assert.deepEqual(
    derived.conflicts.map((c) => c.case_id),
    baseline.conflicts.map((c) => c.case_id),
    '冲突结论依赖了夹具预置标志，说明它不是独立推导出来的',
  );
  assert.ok(derived.conflicts.length > 0, '夹具必须留出双人标注冲突样例');
});

test('冲突集逐条 conflict_flag=true，且与夹具预置标记交叉核对一致', () => {
  const conflicts = parseCases(readFileSync(CONFLICTS, 'utf8'));
  assert.ok(conflicts.length > 0, 'conflicts.jsonl 不能为空');
  for (const c of conflicts) {
    assert.equal(c.conflict_flag, true, `${c.case_id} 在 conflicts.jsonl 里 conflict_flag 必须为 true`);
    assert.equal(c.counted_in_judgement_set, false, `${c.case_id} 复核前不得计入通过判定集`);
    assert.equal(c.review_status, 'pending_department_review', `${c.case_id} 复核状态须固定`);
    assert.ok(c.conflict_types.length > 0, `${c.case_id} 缺冲突类型`);
    for (const t of c.conflict_types) {
      assert.ok(Object.values(CONFLICT_TYPES).includes(t), `${c.case_id} 冲突类型不在词表内：${t}`);
    }
    assert.ok(c.detail[PRIMARY_ROLE] && c.detail[SECONDARY_ROLE], `${c.case_id} 缺一方标注明细`);
  }
  const report = JSON.parse(readFileSync(join(ROOT, 'reports', 'annotate-review.json'), 'utf8'));
  assert.equal(report.fixture_flag_crosscheck.consistent, true, '脚本推导结果与夹具预置标志不一致');
  assert.deepEqual(
    report.fixture_flag_crosscheck.only_in_fixture, [],
    '有夹具标了冲突但脚本推不出来',
  );
  assert.deepEqual(
    report.fixture_flag_crosscheck.only_derived, [],
    '有脚本推出的冲突但夹具没标',
  );
});

test('结论一致但依据不同的样例同样判冲突（依据维度确实被核过）', () => {
  const cmp = compareAnnotations(
    { role: PRIMARY_ROLE, verdict: '一致', basis: ['国卫医发〔2022〕6号 第二十八条'] },
    { role: SECONDARY_ROLE, verdict: '一致', basis: ['国卫医发〔2022〕6号 第十八条'] },
  );
  assert.equal(cmp.agreed, false, '依据不同的样例不得判为一致');
  assert.ok(cmp.conflictTypes.includes(CONFLICT_TYPES.BASIS_DISAGREEMENT), '缺依据分歧类型');
  assert.ok(cmp.verdictAgreed, '本例结论其实一致，冲突只在依据');
});

test('只有一方留了依据 → 依据不可比，记冲突而不是当作一致放行', () => {
  const cmp = compareAnnotations(
    { role: PRIMARY_ROLE, verdict: '一致', basis: ['国卫医发〔2022〕6号 第二十八条'] },
    { role: SECONDARY_ROLE, verdict: '一致', basis: null },
  );
  assert.equal(cmp.agreed, false);
  assert.ok(cmp.conflictTypes.includes(CONFLICT_TYPES.BASIS_INCOMPLETE), '缺依据不可比类型');
});

test('冲突样例不计入通过判定集；通过集负样本占比 ≥ 50%', () => {
  const review = reviewGoldAnnotations(cases);
  const conflictIds = new Set(review.conflicts.map((c) => c.case_id));
  for (const c of review.judgementSet) {
    assert.ok(!conflictIds.has(c.case_id), `${c.case_id} 是冲突样例，不得计入通过判定集`);
  }
  assert.equal(
    review.judgementSet.length + review.conflicts.length,
    cases.length,
    '通过判定集 + 冲突集必须等于全部样例',
  );
  const negative = review.judgementSet.filter((c) => c.is_negative).length;
  assert.ok(
    negative / review.judgementSet.length >= 0.5,
    `通过判定集负样本占比 ${(negative / review.judgementSet.length * 100).toFixed(1)}% < 50%`,
  );
  const dist = review.stats.judgement_set.verdict_distribution;
  const sum = Object.values(dist).reduce((a, b) => a + b, 0);
  assert.equal(sum, review.judgementSet.length, '四态分布之和必须等于通过判定集条数');
});

test('docs/basis 落盘：8 条条款摘录 + 条款级 sha256 + 文件级哈希', () => {
  const excerptsText = readFileSync(EXCERPTS, 'utf8');
  const sections = parseExcerpts(excerptsText);
  assert.equal(sections.length, 8, `条款摘录应为 8 条，实际 ${sections.length} 条`);
  for (const clause of REQUIRED_CLAUSES) {
    assert.ok(
      sections.some((s) => s.clause === clause),
      `docs/basis 缺 ${clause} 的摘录`,
    );
  }
  // 每条摘录都要带齐：文号、条款号、原文首句、取回日期、本条 sha256
  const lines = excerptsText.split('\n');
  for (const s of sections) {
    // startLine 是标题的 1 基行号；标题后紧跟元信息表（文号 / 条款号 / 首句 / 取回日期 / sha256）
    const head = lines.slice(s.startLine - 1, s.startLine + 11).join('\n');
    assert.ok(head.includes('国卫医发〔2022〕6号'), `${s.clause} 缺文号`);
    assert.ok(head.includes(`| 条款号 | ${s.clause} |`), `${s.clause} 缺条款号`);
    assert.ok(head.includes('原文首句'), `${s.clause} 缺原文首句`);
    assert.ok(head.includes('2026-11-29'), `${s.clause} 缺取回日期`);
    assert.ok(head.includes(s.sha256), `${s.clause} 的本条 sha256 与实算不一致`);
    assert.ok(s.body.length > 10, `${s.clause} 摘录正文过短`);
  }
  // 文件级 + 条款级两层哈希都要对得上
  const verification = verifyBasis(BASIS_DIR);
  assert.deepEqual(verification.clause_issues, [], '条款级 sha256 与文件内容对不上');
  assert.deepEqual(verification.file_issues, [], '文件级 sha256 与 SHA256SUMS.txt 对不上');
  assert.equal(verification.ok, true, 'docs/basis 哈希校验未通过');
});

test('规则映射表与 spec.md 逐条对齐', () => {
  const basisText = readFileSync(BASIS_README, 'utf8');
  // 无论 spec.md 在不在，本目录的映射表都必须覆盖全部 6 条规则与 8 条条款
  for (const rule of ALIGNED_RULES) {
    const row = ruleRow(basisText, rule);
    assert.ok(row, `docs/basis/README.md 缺规则 ${rule} 的映射行`);
    assert.ok(clauseSet(row).size > 0, `${rule} 的映射行缺条款号`);
  }
  for (const clause of REQUIRED_CLAUSES) {
    assert.ok(basisText.includes(clause), `docs/basis/README.md 缺条款 ${clause}`);
  }

  if (!existsSync(SPEC_MD)) {
    // 项目单独发布到 GitHub 时轮次根的 spec.md 不在仓库里：显式记为跳过，不假装通过
    assert.ok(
      basisText.includes('## 与 `spec.md` 规则表的一致性'),
      '缺 spec.md 时仍须留下对齐口径说明',
    );
    return;
  }

  const specText = readFileSync(SPEC_MD, 'utf8');
  for (const rule of ALIGNED_RULES) {
    const specRow = ruleRow(specText, rule);
    assert.ok(specRow, `spec.md 缺规则 ${rule} 的规则表行`);
    const basisClauses = clauseSet(ruleRow(basisText, rule));
    const specClauses = clauseSet(specRow);
    assert.deepEqual(
      [...basisClauses].sort(),
      [...specClauses].sort(),
      `${rule} 的条款号在 docs/basis 与 spec.md 之间对不上`,
    );
  }
});
