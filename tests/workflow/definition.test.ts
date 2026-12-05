/**
 * 流程引擎①：声明式定义模型 + YAML 流程定义 + 固定错误码词表 的单测。
 *
 * 覆盖三条线：
 *
 * 1. YAML 子集解析器（自己写的，零依赖）—— 注释、引号、数字、布尔、
 *    嵌套映射、同缩进序列与多缩进序列、流式写法，以及**不支持的语法
 *    必须报错而不是静默吞掉**；
 * 2. 《互认减免核对流程定义》这份真实文件——8 步、id 唯一、每步有超时、
 *    必填步骤不可跳过、规范 JSON 逐字节可复现；
 * 3. 不变量逐条拒绝——每条不变量各一例，且**必须指名违反的是哪一条**
 *    （`details.invariant`），否则信息科拿到报错也不知道改哪儿。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  canonicalJsonString,
  CONDITION_OPERATORS,
  DEFAULT_TIMEOUT_SECS,
  DEFINITION_INVARIANTS,
  loadWorkflowDefinition,
  MAX_STEP_TIMEOUT_SECS,
  parseStepCondition,
  parseWorkflowDefinition,
  requiresElevatedAuthority,
  validateWorkflowDefinition,
  type WorkflowDefinition,
} from '../../src/workflow/definition.ts';
import {
  assertKnownErrorCode,
  describeErrorCode,
  ERROR_CODES,
  errorCategory,
  isKnownErrorCode,
  isRetryable,
  WorkflowError,
} from '../../src/workflow/errors.ts';
import { parseYamlMapping, parseYamlSubset } from '../../src/workflow/yaml.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(HERE, '..', '..');
const FLOW_PATH = join(PROJECT_ROOT, 'config', 'waiver-flow.yaml');

/** 一份最小可用定义，用来做「改一处 → 应当被拒」的用例。 */
const MINIMAL_YAML = [
  'name: 测试流程',
  'description: 定义层单测用',
  'enabled: true',
  'trigger:',
  '  on: inbox_file',
  '  inbox: inbox/waiver',
  'steps:',
  '  - id: only_step',
  '    name: 唯一步骤',
  '    timeout_secs: 60',
  '    required: true',
  '    action:',
  '      kind: archive_batch',
].join('\n');

/** 期望被拒的定义：跑一遍，返回抛出的 WorkflowError。 */
function expectRejected(yaml: string): WorkflowError {
  try {
    parseWorkflowDefinition(yaml);
  } catch (err) {
    assert.ok(err instanceof WorkflowError, `期望 WorkflowError，实际：${String(err)}`);
    return err;
  }
  throw new Error('期望流程定义被拒绝，但它通过了校验');
}

/* ------------------------------------------------------------------ *
 * YAML 子集解析器
 * ------------------------------------------------------------------ */

test('YAML 子集：注释、引号与标量类型', () => {
  const value = parseYamlMapping(
    [
      '# 整行注释',
      'name: 互认减免核对流程   # 行尾注释',
      "quoted: '单引号内 # 不是注释'",
      'number: 300',
      'ratio: 0.25',
      'enabled: true',
      'disabled: false',
      'missing: ~',
    ].join('\n'),
  );
  assert.equal(value['name'], '互认减免核对流程');
  assert.equal(value['quoted'], '单引号内 # 不是注释');
  assert.equal(value['number'], 300);
  assert.equal(value['ratio'], 0.25);
  assert.equal(value['enabled'], true);
  assert.equal(value['disabled'], false);
  assert.equal(value['missing'], null);
});

test('YAML 子集：嵌套映射、同缩进序列与多缩进序列', () => {
  const value = parseYamlMapping(
    [
      'steps:',
      '- id: a',
      '  name: 甲',
      '- id: b',
      '  name: 乙',
      'nested:',
      '  inner:',
      '    deep: 1',
      '    list:',
      '      - x',
      '      - y',
    ].join('\n'),
  );
  const steps = value['steps'] as Array<Record<string, unknown>>;
  assert.equal(steps.length, 2);
  assert.deepEqual(steps[0], { id: 'a', name: '甲' });
  assert.deepEqual(steps[1], { id: 'b', name: '乙' });
  const nested = value['nested'] as Record<string, Record<string, unknown>>;
  assert.deepEqual(nested['inner'], { deep: 1, list: ['x', 'y'] });
});

test('YAML 子集：流式序列与流式映射', () => {
  const value = parseYamlMapping(
    ['flow_list: [a, b, c]', 'flow_map: {x: 1, y: two}', 'empty: []'].join('\n'),
  );
  assert.deepEqual(value['flow_list'], ['a', 'b', 'c']);
  assert.deepEqual(value['flow_map'], { x: 1, y: 'two' });
  assert.deepEqual(value['empty'], []);
});

test('YAML 子集：不支持的语法必须报错而不是静默吞掉', () => {
  for (const bad of [
    'name: "未闭合',
    'anchor: &a 1',
    'block: |',
    'steps:\n\t- tab',
  ]) {
    assert.throws(
      () => parseYamlSubset(bad),
      (err: unknown) => err instanceof WorkflowError && err.code === 'invalid_yaml',
      `这段 YAML 应当报 invalid_yaml：${bad}`,
    );
  }
});

/* ------------------------------------------------------------------ *
 * 真实流程定义文件
 * ------------------------------------------------------------------ */

test('《互认减免核对流程定义》：8 步、id 唯一、每步有超时上限', () => {
  const { definition } = loadWorkflowDefinition(FLOW_PATH);
  assert.equal(definition.name, '互认减免核对流程');
  assert.equal(definition.enabled, true);
  assert.equal(definition.trigger.on, 'inbox_file');
  assert.equal(definition.trigger.inbox, 'inbox/waiver');

  assert.deepEqual(
    definition.steps.map((s) => s.id),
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
  );
  assert.equal(new Set(definition.steps.map((s) => s.id)).size, definition.steps.length);

  for (const step of definition.steps) {
    assert.ok(
      Number.isInteger(step.timeout_secs) && step.timeout_secs > 0,
      `步骤「${step.id}」必须有超时上限`,
    );
    assert.ok(step.timeout_secs <= MAX_STEP_TIMEOUT_SECS);
    assert.ok(step.name && step.name.length > 0, `步骤「${step.id}」应带中文名`);
  }
});

test('《互认减免核对流程定义》：条件步骤与必填步骤的约束成立', () => {
  const { definition } = loadWorkflowDefinition(FLOW_PATH);
  const byId = new Map(definition.steps.map((s) => [s.id, s]));

  // 条件步骤：院内侧未取到 → 复算步骤跳过；无差异项 → 确认步骤跳过；
  // 未双人确认 → 不提交。这三条是「跳过 ≠ 失败」的落点。
  assert.equal(byId.get('waiver_recompute')?.if?.terms[0]?.op, 'field_exists');
  assert.equal(byId.get('human_confirm')?.if?.terms[0]?.op, 'count_gt');
  assert.equal(byId.get('idempotent_submit')?.if?.terms[0]?.op, 'batch_attr_eq');
  assert.equal(byId.get('idempotent_submit')?.if?.terms[0]?.operand, 'confirm_ok:true');

  // 必填步骤一律不带条件。
  for (const step of definition.steps) {
    if (step.required) assert.equal(step.if, undefined, `必填步骤「${step.id}」不得带条件`);
  }

  // 依赖只指向前序步骤。
  const order = definition.steps.map((s) => s.id);
  for (const step of definition.steps) {
    for (const dep of step.depends_on) {
      assert.ok(order.indexOf(dep) < order.indexOf(step.id), `步骤「${step.id}」的依赖顺序不对`);
    }
  }
});

test('《互认减免核对流程定义》：外发写步骤触发高权限要求', () => {
  const { definition } = loadWorkflowDefinition(FLOW_PATH);
  assert.equal(requiresElevatedAuthority(definition), true);

  // 去掉幂等提交这步后，不再需要外发权限位。
  const withoutSubmit: WorkflowDefinition = {
    ...definition,
    steps: definition.steps.filter((s) => s.action.kind !== 'submit_settlement'),
  };
  assert.equal(requiresElevatedAuthority(withoutSubmit), false);
});

test('规范 JSON：两次解析逐字节一致，且能原样解析回定义', () => {
  const first = loadWorkflowDefinition(FLOW_PATH);
  const second = loadWorkflowDefinition(FLOW_PATH);
  assert.equal(first.canonicalJson, second.canonicalJson, '同一份定义两次解析必须逐字节一致');

  // 键序固定：steps 的键按字典序排列。
  const parsed = JSON.parse(first.canonicalJson) as Record<string, unknown>;
  const stepKeys = Object.keys((parsed['steps'] as Array<Record<string, unknown>>)[0]);
  assert.deepEqual(stepKeys, [...stepKeys].sort());

  // 规范 JSON 反序列化后与定义对象逐字段相等（无损往返）。
  assert.deepEqual(parsed, JSON.parse(JSON.stringify(first.definition)));

  // 步骤顺序在规范 JSON 里保留（顺序有业务含义，不能被排序冲掉）。
  const ids = (parsed['steps'] as Array<{ id: string }>).map((s) => s.id);
  assert.equal(ids[0], 'catalog_check');
  assert.equal(ids[ids.length - 1], 'archive');
});

/* ------------------------------------------------------------------ *
 * 不变量逐条拒绝
 * ------------------------------------------------------------------ */

test('不变量：名称为空 → 报 name_required', () => {
  const err = expectRejected(MINIMAL_YAML.replace('name: 测试流程', "name: '   '"));
  assert.equal(err.code, 'invalid_definition');
  assert.equal(err.details['invariant'], 'name_required');
  assert.ok(err.message.includes('name_required'));
});

test('不变量：步骤为空 → 报 steps_required', () => {
  const err = expectRejected(MINIMAL_YAML.replace(/steps:[\s\S]*$/, 'steps: []\n'));
  assert.equal(err.details['invariant'], 'steps_required');
});

test('不变量：步骤 id 重复 → 报 step_id_unique', () => {
  const err = expectRejected(
    MINIMAL_YAML.replace(
      'steps:\n  - id: only_step',
      [
        'steps:',
        '  - id: only_step',
        '    timeout_secs: 60',
        '    action:',
        '      kind: archive_batch',
        '  - id: only_step',
        '    timeout_secs: 60',
        '    action:',
        '      kind: archive_batch',
      ].join('\n'),
    ),
  );
  assert.equal(err.details['invariant'], 'step_id_unique');
  assert.equal(err.details['step_id'], 'only_step');
});

test('不变量：步骤 id 字符集越界 → 报 step_id_charset', () => {
  const err = expectRejected(MINIMAL_YAML.replace('id: only_step', 'id: only-step'));
  assert.equal(err.details['invariant'], 'step_id_charset');
});

test('不变量：步骤依赖成环 → 报 step_order_acyclic', () => {
  const err = expectRejected(
    [
      'name: 成环流程',
      'trigger:',
      '  on: manual',
      'steps:',
      '  - id: a',
      '    timeout_secs: 60',
      '    depends_on: [b]',
      '    action:',
      '      kind: archive_batch',
      '  - id: b',
      '    timeout_secs: 60',
      '    depends_on: [a]',
      '    action:',
      '      kind: archive_batch',
    ].join('\n'),
  );
  assert.equal(err.details['invariant'], 'step_order_acyclic');
});

test('不变量：步骤依赖指向后序步骤 → 报 step_dependency_earlier', () => {
  const err = expectRejected(
    [
      'name: 逆序依赖',
      'trigger:',
      '  on: manual',
      'steps:',
      '  - id: a',
      '    timeout_secs: 60',
      '    depends_on: [b]',
      '    action:',
      '      kind: archive_batch',
      '  - id: b',
      '    timeout_secs: 60',
      '    action:',
      '      kind: archive_batch',
    ].join('\n'),
  );
  assert.equal(err.details['invariant'], 'step_dependency_earlier');
});

test('不变量：缺超时上限 / 超上限 → 报 step_timeout_bounded', () => {
  const missing = expectRejected(MINIMAL_YAML.replace('    timeout_secs: 60\n', ''));
  assert.equal(missing.details['invariant'], 'step_timeout_bounded');

  const tooBig = expectRejected(
    MINIMAL_YAML.replace('timeout_secs: 60', `timeout_secs: ${MAX_STEP_TIMEOUT_SECS + 1}`),
  );
  assert.equal(tooBig.details['invariant'], 'step_timeout_bounded');
});

test('不变量：必填步骤带条件 → 报 required_step_not_skippable', () => {
  const err = expectRejected(
    MINIMAL_YAML.replace('    required: true', "    required: true\n    if: 'count_gt:0'"),
  );
  assert.equal(err.details['invariant'], 'required_step_not_skippable');
});

test('不变量：错误码不在词表内 → 报 error_code_in_vocabulary', () => {
  const err = expectRejected(
    MINIMAL_YAML.replace('    required: true', '    required: true\n    on_error:\n      - 不存在的码'),
  );
  assert.equal(err.details['invariant'], 'error_code_in_vocabulary');
  assert.equal(err.details['error_code'], '不存在的码');
});

test('不变量：条件用了非法算子 → 报 condition_operator_allowed', () => {
  const err = expectRejected(
    MINIMAL_YAML.replace('    required: true', "    required: false\n    if: 'rm -rf /'"),
  );
  assert.equal(err.details['invariant'], 'condition_operator_allowed');
  assert.equal(err.details['operator'], 'rm');
});

test('不变量：条件的结论态不合法 → 报 condition_operator_allowed', () => {
  const err = expectRejected(
    MINIMAL_YAML.replace('    required: true', "    required: false\n    if: 'verdict_is:差不多'"),
  );
  assert.equal(err.details['invariant'], 'condition_operator_allowed');
});

test('不变量：条件的阈值不是整数 → 报 condition_operator_allowed', () => {
  const err = expectRejected(
    MINIMAL_YAML.replace('    required: true', "    required: false\n    if: 'count_gt:很多'"),
  );
  assert.equal(err.details['invariant'], 'condition_operator_allowed');
});

test('不变量：触发类型非法或缺参数 → 报 trigger_kind_valid', () => {
  const badKind = expectRejected(MINIMAL_YAML.replace('  on: inbox_file', '  on: 靠喊'));
  assert.equal(badKind.details['invariant'], 'trigger_kind_valid');

  const missingInbox = expectRejected(
    MINIMAL_YAML.replace('  inbox: inbox/waiver\n', ''),
  );
  assert.equal(missingInbox.details['invariant'], 'trigger_kind_valid');
});

test('不变量：动作类型非法 → 报 action_kind_valid', () => {
  const err = expectRejected(MINIMAL_YAML.replace('kind: archive_batch', 'kind: fly_to_moon'));
  assert.equal(err.details['invariant'], 'action_kind_valid');
});

test('YAML 语法错误与不变量违反是两个不同的码', () => {
  const err = expectRejected('name: "未闭合');
  assert.equal(err.code, 'invalid_yaml');
  assert.notEqual(err.code, 'invalid_definition');
});

test('最小定义本身必须合法', () => {
  const { definition, canonicalJson } = parseWorkflowDefinition(MINIMAL_YAML);
  assert.equal(definition.steps.length, 1);
  assert.equal(definition.steps[0].timeout_secs, 60);
  assert.equal(definition.steps[0].required, true);
  assert.deepEqual(definition.steps[0].on_error, []);
  assert.ok(canonicalJson.length > 0);
  // 默认超时上限常量与源侧一致（300 秒）。
  assert.equal(DEFAULT_TIMEOUT_SECS, 300);
});

test('条件表达式解析：算子白名单、连接词与操作数', () => {
  const cond = parseStepCondition('count_gt:0 and batch_attr_eq:confirm_ok:true', '步骤「x」');
  assert.equal(cond.join, 'and');
  assert.equal(cond.terms.length, 2);
  assert.deepEqual(cond.terms[0], { op: 'count_gt', operand: '0' });
  assert.deepEqual(cond.terms[1], { op: 'batch_attr_eq', operand: 'confirm_ok:true' });

  for (const op of CONDITION_OPERATORS) {
    assert.ok(CONDITION_OPERATORS.includes(op));
  }
});

/* ------------------------------------------------------------------ *
 * 固定错误码词表
 * ------------------------------------------------------------------ */

test('错误码词表：码唯一、中文说明齐备、分类可查', () => {
  const codes = ERROR_CODES.map((c) => c.code);
  assert.equal(new Set(codes).size, codes.length, '错误码不得重复');
  for (const spec of ERROR_CODES) {
    assert.ok(spec.label_zh.length > 0, `错误码 ${spec.code} 缺少中文说明`);
    assert.ok(
      ['definition', 'runtime', 'integration', 'state', 'integrity'].includes(spec.category),
      `错误码 ${spec.code} 的分类不合法`,
    );
    assert.equal(typeof spec.retryable, 'boolean');
  }
  // 任务书点名的九个码必须都在词表内。
  for (const required of [
    'invalid_definition',
    'step_timeout',
    'owner_unauthorized',
    'catalog_not_found',
    'credentials_expired',
    'partial_accepted',
    'source_unreachable',
    'receipt_mismatch',
    'orphan_entity',
  ]) {
    assert.ok(isKnownErrorCode(required), `错误码 ${required} 应在词表内`);
  }
});

test('错误码词表：词表外的值一律被拒', () => {
  assert.equal(isKnownErrorCode('随便写的码'), false);
  assert.equal(describeErrorCode('随便写的码'), '未知错误码（随便写的码）');
  assert.equal(errorCategory('随便写的码'), 'definition');
  assert.equal(isRetryable('随便写的码'), false);
  assert.throws(
    () => assertKnownErrorCode('随便写的码', 'only_step'),
    (err: unknown) => err instanceof WorkflowError && err.code === 'invalid_definition',
  );
  assert.equal(assertKnownErrorCode('step_timeout', 'only_step'), 'step_timeout');
});

test('WorkflowError：诊断信息与稳定分类分开', () => {
  const err = new WorkflowError('step_timeout', '步骤 catalog_check 超时', { step_id: 'catalog_check' });
  assert.equal(err.code, 'step_timeout');
  assert.ok(err.message.includes('catalog_check'));
  assert.equal(err.details['step_id'], 'catalog_check');
  assert.deepEqual(err.toJSON(), {
    code: 'step_timeout',
    message: '步骤 catalog_check 超时',
    details: { step_id: 'catalog_check' },
  });
  // 详情对象冻结，防止运行期被人改写（审计凭据不许事后动）。
  assert.throws(() => {
    (err.details as Record<string, unknown>)['step_id'] = '改了';
  });
});

test('不变量清单：不重复，且代码里用到的每条都在清单内', () => {
  const ids = DEFINITION_INVARIANTS.map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length, '不变量 id 不得重复');
  for (const invariant of DEFINITION_INVARIANTS) {
    assert.ok(invariant.label_zh.length > 0);
    assert.ok(invariant.detail_zh.length > 0);
  }
  // 任务书点名的五条必须显式列出。
  for (const required of [
    'step_id_unique',
    'step_order_acyclic',
    'step_timeout_bounded',
    'required_step_not_skippable',
    'error_code_in_vocabulary',
  ]) {
    assert.ok(ids.includes(required), `不变量 ${required} 应在清单内`);
  }
  const source = readFileSync(join(PROJECT_ROOT, 'src', 'workflow', 'definition.ts'), 'utf8');
  const used = [...source.matchAll(/invalidDefinition\(\s*'([a-z_]+)'/g)].map((m) => m[1]);
  assert.ok(used.length > 0);
  for (const id of used) {
    assert.ok(ids.includes(id), `代码引用了不在清单内的不变量「${id}」`);
  }
});

test('校验函数可单独调用（不经过 YAML）', () => {
  const { definition } = parseWorkflowDefinition(MINIMAL_YAML);
  assert.doesNotThrow(() => validateWorkflowDefinition(definition));
  assert.throws(
    () => validateWorkflowDefinition({ ...definition, name: '  ' }),
    (err: unknown) => err instanceof WorkflowError && err.details['invariant'] === 'name_required',
  );
});

test('规范 JSON 工具：键序固定、数组顺序保留', () => {
  const json = canonicalJsonString({ b: 1, a: { d: 2, c: [3, 1, 2] } });
  assert.equal(json.indexOf('"a"') < json.indexOf('"b"'), true);
  assert.ok(json.includes('"c": [\n      3,\n      1,\n      2\n    ]'));
});
