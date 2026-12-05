#!/usr/bin/env node
/**
 * 双人独立标注复核器（医保办对账岗 × 财务科结算岗）。
 *
 * 为什么要有这个脚本：夹具里写着 `conflict_flag`，但那只是**结论**。
 * 「双人独立标注」这件事本身必须能被机器验一遍，否则它只是一句口号——
 * 夹具里标了冲突，究竟是**两个人真的标出了分歧**，还是**有人手填了标志**，
 * 从外部看不出来。本脚本按 `annotator` 字段把一份标注拆成**两组互不相干的标注结果**，
 * 再逐条比对两人的结论与依据，独立推出冲突集，与夹具预置标志做交叉核对。
 *
 * 三条纪律：
 *   1. 冲突结论**只从两人的标注记录推导**，脚本不读夹具的 `conflict_flag` / `agreement`；
 *      预置标志只在最后作为交叉核对项出现（`fixture_flag_crosscheck`），不参与推导。
 *   2. 结论一致但**依据条款号**不同，同样算冲突——两个人看着同一行数据得出同一个结论，
 *      却援引了不同条款，说明其中一个人判错依据（或两者都判错），必须回科室复核。
 *   3. 复核前，冲突样例**不计入通过判定集**（即不参与 precision / recall / 拒判率统计）。
 *
 * 用法：
 *   node scripts/annotate-review.mjs [--cases <路径>] [--conflicts-out <路径>] [--report-out <路径>] [--strict]
 *
 *   --strict   存在未复核冲突时以退出码 2 结束（供 CI 把「冲突未清零」当失败）。
 *
 * 退出码：0 正常；2 --strict 且存在冲突；1 参数或输入错误。
 *
 * 本模块同时导出 `reviewGoldAnnotations()`，供后续的混淆矩阵脚本（scripts/gold-matrix.mjs）
 * 复用同一套「冲突样例剔除」逻辑，避免两处各写一份口径。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

/** 两个标注岗位（院内实际存在的两个角色，不是泛指「两个人」）。 */
export const PRIMARY_ROLE = '医保办对账岗';
export const SECONDARY_ROLE = '财务科结算岗';

/** 冲突类型固定词表（不写自由文本，便于机器统计与状态机消费）。 */
export const CONFLICT_TYPES = Object.freeze({
  VERDICT_DISAGREEMENT: 'verdict_disagreement',
  BASIS_DISAGREEMENT: 'basis_disagreement',
  BASIS_INCOMPLETE: 'basis_incomplete',
});

/** 冲突样例的复核状态（尚未复核 = pending）。 */
export const REVIEW_STATUS = 'pending_department_review';

/** 复核责任方：医保办与财务科共同复核，不由信息科代劳。 */
export const REVIEW_DEPARTMENT = '医保办 + 财务科';

function sortBasis(basis) {
  return [...new Set(basis)].sort();
}

function sameBasis(a, b) {
  return sortBasis(a).join('|') === sortBasis(b).join('|');
}

/** 逐行解析 JSONL；行号出现在错误里，便于直接回指夹具。 */
export function parseCases(text) {
  const rows = [];
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    try {
      rows.push(JSON.parse(line));
    } catch (err) {
      throw new Error(`cases.jsonl 第 ${i + 1} 行不是合法 JSON：${err.message}`);
    }
  });
  return rows;
}

/**
 * 按岗位把一份标注拆成两组独立标注结果。
 * 返回 Map<岗位, Map<case_id, {role, verdict, basis}>>。
 */
export function buildAnnotationGroups(rows) {
  const groups = new Map();
  const push = (role, caseId, record) => {
    if (!role) throw new Error(`${caseId} 缺标注人岗位`);
    if (!groups.has(role)) groups.set(role, new Map());
    groups.get(role).set(caseId, record);
  };
  for (const row of rows) {
    const a = row.annotator ?? {};
    push(a.primary, row.case_id, {
      role: a.primary,
      verdict: a.primary_verdict ?? null,
      basis: Array.isArray(a.primary_basis) ? [...a.primary_basis] : null,
    });
    push(a.secondary, row.case_id, {
      role: a.secondary,
      verdict: a.secondary_verdict ?? null,
      basis: Array.isArray(a.secondary_basis) ? [...a.secondary_basis] : null,
    });
  }
  return groups;
}

/**
 * 比对同一 case 的两份独立标注。
 * 返回 agreed / conflictTypes / verdictAgreed / basisComparable / basisAgreed。
 */
export function compareAnnotations(recA, recB) {
  const conflictTypes = [];
  const verdictAgreed = recA.verdict === recB.verdict;
  if (!verdictAgreed) conflictTypes.push(CONFLICT_TYPES.VERDICT_DISAGREEMENT);

  const basisComparable = recA.basis !== null && recB.basis !== null;
  const basisAgreed = basisComparable ? sameBasis(recA.basis, recB.basis) : null;
  if (basisComparable && !basisAgreed) conflictTypes.push(CONFLICT_TYPES.BASIS_DISAGREEMENT);
  // 只有一个岗位留了依据条款 → 无法判定依据是否一致，按「依据不可比」记冲突，
  // 不能当作一致放行（否则「依据维度」实际从未被核过）。
  if (!basisComparable) conflictTypes.push(CONFLICT_TYPES.BASIS_INCOMPLETE);

  return {
    agreed: conflictTypes.length === 0,
    conflictTypes,
    verdictAgreed,
    basisComparable,
    basisAgreed,
  };
}

function buildConflictRow(row, cmp, roleA, roleB, recA, recB) {
  return {
    case_id: row.case_id,
    category: row.category,
    conflict_flag: true,
    conflict_types: [...cmp.conflictTypes],
    detail: {
      [roleA]: { verdict: recA.verdict, basis: recA.basis },
      [roleB]: { verdict: recB.verdict, basis: recB.basis },
    },
    expected_verdict: row.expected_verdict,
    expected_basis: row.expected_basis,
    is_negative: row.is_negative,
    review_status: REVIEW_STATUS,
    review_department: REVIEW_DEPARTMENT,
    counted_in_judgement_set: false,
    note: row.note ?? '',
  };
}

function countBy(rows, pick) {
  const out = {};
  for (const r of rows) {
    const key = pick(r);
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

/**
 * 复核主函数：拆组 → 逐条比对 → 产出冲突集 / 通过判定集 / 统计。
 * 不读夹具的 conflict_flag 与 agreement，冲突结论只由两人的标注记录推导。
 */
export function reviewGoldAnnotations(rows) {
  const groups = buildAnnotationGroups(rows);
  const roles = [...groups.keys()];
  if (roles.length !== 2) {
    throw new Error(`双人独立标注必须恰好两个岗位角色，实际 ${roles.length} 个：${roles.join('、')}`);
  }
  if (!roles.includes(PRIMARY_ROLE) || !roles.includes(SECONDARY_ROLE)) {
    throw new Error(`标注岗位必须是「${PRIMARY_ROLE}」与「${SECONDARY_ROLE}」，实际：${roles.join('、')}`);
  }
  const [roleA, roleB] = roles;

  const conflicts = [];
  const perCase = [];
  for (const row of rows) {
    const recA = groups.get(roleA).get(row.case_id);
    const recB = groups.get(roleB).get(row.case_id);
    if (!recA || !recB) {
      throw new Error(`${row.case_id} 缺少其中一方的独立标注记录，双人标注不成立`);
    }
    const cmp = compareAnnotations(recA, recB);
    perCase.push({ case_id: row.case_id, ...cmp });
    if (!cmp.agreed) {
      conflicts.push(buildConflictRow(row, cmp, roleA, roleB, recA, recB));
    }
  }

  const conflictIds = new Set(conflicts.map((c) => c.case_id));
  const judgementSet = rows.filter((r) => !conflictIds.has(r.case_id));

  // 交叉核对：夹具里预置的标志与脚本独立推导的结论是否一致（只作核对，不参与推导）
  const fixtureFlagged = rows.filter((r) => r.conflict_flag === true).map((r) => r.case_id).sort();
  const derivedFlagged = conflicts.map((c) => c.case_id).sort();
  const crosscheck = {
    fixture_flagged: fixtureFlagged.length,
    derived: derivedFlagged.length,
    consistent:
      fixtureFlagged.length === derivedFlagged.length &&
      fixtureFlagged.every((id, i) => id === derivedFlagged[i]),
    only_in_fixture: fixtureFlagged.filter((id) => !conflictIds.has(id)),
    only_derived: derivedFlagged.filter((id) => !fixtureFlagged.includes(id)),
  };

  const basisCoverage = { both_recorded: 0, one_recorded: 0, neither_recorded: 0 };
  for (const p of perCase) {
    if (p.basisComparable) basisCoverage.both_recorded += 1;
    else if (p.conflictTypes.includes(CONFLICT_TYPES.BASIS_INCOMPLETE)) basisCoverage.one_recorded += 1;
    else basisCoverage.neither_recorded += 1;
  }

  const negativeCount = judgementSet.filter((r) => r.is_negative).length;

  const stats = {
    total_cases: rows.length,
    roles,
    annotation_group_sizes: Object.fromEntries(roles.map((r) => [r, groups.get(r).size])),
    agreement_rate: rows.length ? Number(((rows.length - conflicts.length) / rows.length).toFixed(4)) : 0,
    conflict_count: conflicts.length,
    conflict_breakdown: countBy(conflicts, (c) => c.conflict_types.join('+')),
    conflict_case_ids: derivedFlagged,
    basis_coverage: basisCoverage,
    judgement_set: {
      count: judgementSet.length,
      negative_count: negativeCount,
      negative_ratio: judgementSet.length ? Number((negativeCount / judgementSet.length).toFixed(4)) : 0,
      verdict_distribution: countBy(judgementSet, (r) => r.expected_verdict),
      case_ids: judgementSet.map((r) => r.case_id),
    },
    fixture_flag_crosscheck: crosscheck,
  };

  return { groups, roles, perCase, conflicts, judgementSet, stats };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--strict') {
      args.strict = true;
    } else if (a === '--cases') {
      args.cases = argv[++i];
    } else if (a === '--conflicts-out') {
      args.conflictsOut = argv[++i];
    } else if (a === '--report-out') {
      args.reportOut = argv[++i];
    } else {
      throw new Error(`未知参数：${a}`);
    }
  }
  return args;
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const casesPath = resolve(args.cases ?? join(ROOT, 'tests', 'gold', 'cases.jsonl'));
  const conflictsPath = resolve(args.conflictsOut ?? join(ROOT, 'tests', 'gold', 'conflicts.jsonl'));
  const reportPath = resolve(args.reportOut ?? join(ROOT, 'reports', 'annotate-review.json'));

  const rows = parseCases(readFileSync(casesPath, 'utf8'));
  const review = reviewGoldAnnotations(rows);

  mkdirSync(dirname(conflictsPath), { recursive: true });
  const body = review.conflicts.map((c) => JSON.stringify(c)).join('\n');
  writeFileSync(conflictsPath, review.conflicts.length ? `${body}\n` : '', 'utf8');

  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(
    reportPath,
    `${JSON.stringify({ generated_from: casesPath, ...review.stats }, null, 2)}\n`,
    'utf8',
  );

  // stdout 是 JSON，便于直接管道给 jq（与 cli.ts 的 JSON in / JSON out 契约一致）
  process.stdout.write(
    `${JSON.stringify(
      {
        cases: casesPath,
        conflicts_out: conflictsPath,
        report_out: reportPath,
        total_cases: review.stats.total_cases,
        conflict_count: review.stats.conflict_count,
        conflict_case_ids: review.stats.conflict_case_ids,
        agreement_rate: review.stats.agreement_rate,
        judgement_set_count: review.stats.judgement_set.count,
        judgement_set_negative_ratio: review.stats.judgement_set.negative_ratio,
        fixture_flag_crosscheck: review.stats.fixture_flag_crosscheck,
      },
      null,
      2,
    )}\n`,
  );

  if (args.strict && review.conflicts.length > 0) {
    process.exitCode = 2;
  }
  return review;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 1;
  }
}
