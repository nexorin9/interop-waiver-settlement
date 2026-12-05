/**
 * 流程定义模型：YAML → 规范 JSON + 字段校验。
 *
 * 这一层只回答一件事：**《互认减免核对流程》是怎么被声明出来的**。
 * 触发是什么、几步、每步超时上限多少、什么条件下这步跳过、这步失败
 * 可能报哪个固定错误码——全部写在 `config/waiver-flow.yaml` 里，
 * 代码不硬编码流程。改流程改 YAML，不改代码。
 *
 * 源产品对应实现：`<工作流 crate>/src/schema.rs` 的 `WorkflowDef`(:14) /
 * `TriggerDef`(:38) / `Step`(:75，含 `if_expr`(:83) 与 `timeout_secs`(:86)) /
 * `ActionDef`(:95)、`validate()`(:173-278) 与 `parse_yaml()`(:311-317)。
 * 保留的形状：
 *
 * - **YAML  authored，canonical JSON stored**——两种格式无损往返
 *   （源侧 schema.rs:3-4 的注释原话：「All types must round-trip through
 *   both formats without loss」）；
 * - **校验在定义期完成**，不是运行期（源侧 `parse_yaml` 先 `validate()`
 *   再序列化）；违反不变量报 `invalid_definition` 并点名是哪一条；
 * - **步骤 id 唯一 + id 字符集受限**（源侧 :189-214：id 会拼成变量名，
 *   所以只允许字母数字下划线）；
 * - **外发动作要求高权限**（源侧 `requires_elevated_authority` :165-169：
 *   含 `call_webhook` 的定义要求 owner/admin 角色）——本产品改写成
 *   「含外发结算提交的定义要求外发权限位」，Task 10 的授权闸门直接用。
 *
 * 改写的地方：源侧的 `evalexpr` 任意表达式换成**有限算子集**
 * （`field_exists` / `verdict_is` / `count_gt` / `count_lt` /
 * `batch_attr_eq`）。结算批次上跑任意表达式没有必要，也危险；
 * 算子白名单在**定义期**就拒掉非法写法（源侧对应位置是
 * `schema.rs:83` 的 `if_expr` 字段 + 运行期求值）。
 */
import { readFileSync } from 'node:fs';
import { VERDICT_LABELS, type Verdict } from '../rules/verdict.ts';
import { assertKnownErrorCode, invalidDefinition, type ErrorCode } from './errors.ts';
import { parseYamlMapping } from './yaml.ts';

/** 默认每步超时上限（秒）。源侧 `WorkflowConfig::default_timeout_secs`（lib.rs:62）同为 300。 */
export const DEFAULT_TIMEOUT_SECS = 300;

/** 每步超时上限的硬顶（秒）。超过就是「这一步不可能有结果」，宁可在定义期拒绝。 */
export const MAX_STEP_TIMEOUT_SECS = 7200;

/** 触发类型：批次文件投递 / 定时 / 手工重跑。 */
export type TriggerKind = 'inbox_file' | 'schedule' | 'manual';

export interface TriggerDefinition {
  on: TriggerKind;
  /** inbox_file：投递目录（相对项目根）。 */
  inbox?: string;
  /** inbox_file：文件名匹配规则（如 `*.xlsx`）。 */
  match?: string;
  /** schedule：定时表达式（分钟粒度，如 `0 6 * * *`）。 */
  cron?: string;
  /** manual：手工触发来源说明（如 `cli`）。 */
  by?: string;
}

/** 动作类型：八步核对流程的动作词表。 */
export type ActionKind =
  /** 目录版本核对：确认互认目录版本在平台上还在。 */
  | 'check_catalog'
  /** 三方绑定：明细 × 院内收费行 × 互认目录。 */
  | 'bind_entities'
  /** 减免复算：按第二十八条口径复算应收与减免。 */
  | 'recompute_waiver'
  /** 差异分类：归入四态结论。 */
  | 'classify_diffs'
  /** 挂起确认：双人逐条确认差异项。 */
  | 'await_confirmation'
  /** 幂等提交：向区域平台提交结算（外发写，需高权限）。 */
  | 'submit_settlement'
  /** 回执核对：核对回执号与逐条受理结果。 */
  | 'verify_receipt'
  /** 归档：批次收尾并落审计。 */
  | 'archive_batch';

export interface ActionDefinition {
  kind: ActionKind;
  /** 动作参数（原样进规范 JSON；键序由规范化器统一）。 */
  params: Record<string, string | number | boolean>;
}

/** 条件表达式允许的算子（有限集，白名单外的算子在定义期即被拒）。 */
export type ConditionOperator =
  /** 批次上下文字段存在（如 `his_charge_lines`）。 */
  | 'field_exists'
  /** 本批结论等于某态。 */
  | 'verdict_is'
  /** 需人工处置条目数大于阈值。 */
  | 'count_gt'
  /** 需人工处置条目数小于阈值。 */
  | 'count_lt'
  /** 批次属性匹配（`batch_attr_eq:key:value`）。 */
  | 'batch_attr_eq';

export const CONDITION_OPERATORS: readonly ConditionOperator[] = [
  'field_exists',
  'verdict_is',
  'count_gt',
  'count_lt',
  'batch_attr_eq',
];

export interface ConditionTerm {
  op: ConditionOperator;
  operand: string;
}

export interface StepCondition {
  /** 原始表达式（保留原文，便于审计与界面回显）。 */
  raw: string;
  /** 项之间的连接词。 */
  join: 'and' | 'or';
  terms: ConditionTerm[];
}

export interface StepDefinition {
  id: string;
  name?: string;
  /** 条件表达式；求值为假 → 该步 **skipped**（不是 failed）。 */
  if?: StepCondition;
  /** 每步超时上限（秒）。 */
  timeout_secs: number;
  /** 必填步骤：不可被条件跳过。 */
  required: boolean;
  /** 该步可能产生的错误码（须在固定词表内）。 */
  on_error: ErrorCode[];
  /** 依赖的前序步骤 id（用于顺序无环校验）。 */
  depends_on: string[];
  action: ActionDefinition;
}

export interface WorkflowDefinition {
  name: string;
  description?: string;
  /** 定义版本号，便于规范 JSON 比对。 */
  version?: number;
  enabled: boolean;
  trigger: TriggerDefinition;
  steps: StepDefinition[];
}

/* ------------------------------------------------------------------ *
 * 不变量清单
 * ------------------------------------------------------------------ */

export interface DefinitionInvariant {
  id: string;
  label_zh: string;
  detail_zh: string;
}

/**
 * 定义不变量的**显式清单**——校验失败时指名违反哪一条，
 * 信息科不用对着报错猜。顺序即校验顺序。
 */
export const DEFINITION_INVARIANTS: readonly DefinitionInvariant[] = [
  {
    id: 'name_required',
    label_zh: '流程名称非空',
    detail_zh: 'name 不能为空或全空白',
  },
  {
    id: 'steps_required',
    label_zh: '至少一个步骤',
    detail_zh: 'steps 不能为空数组',
  },
  {
    id: 'step_id_unique',
    label_zh: '步骤 id 唯一',
    detail_zh: '同一个流程内不能出现两个同名步骤 id',
  },
  {
    id: 'step_id_charset',
    label_zh: '步骤 id 字符集受限',
    detail_zh: '步骤 id 只能是字母、数字与下划线，且长度不超过 64',
  },
  {
    id: 'step_order_acyclic',
    label_zh: '步骤依赖无环',
    detail_zh: '步骤之间的依赖关系不得构成环',
  },
  {
    id: 'step_dependency_earlier',
    label_zh: '步骤依赖只指向前序步骤',
    detail_zh: 'depends_on 只能指向定义文件里排在它前面的步骤',
  },
  {
    id: 'step_timeout_bounded',
    label_zh: '每步有超时上限',
    detail_zh: `每个步骤必须声明 timeout_secs，且不超过 ${MAX_STEP_TIMEOUT_SECS} 秒`,
  },
  {
    id: 'required_step_not_skippable',
    label_zh: '必填步骤不可被条件跳过',
    detail_zh: 'required 为 true 的步骤不得带 if 条件',
  },
  {
    id: 'error_code_in_vocabulary',
    label_zh: '错误码在固定词表内',
    detail_zh: '步骤声明的错误码必须已登记在 ERROR_CODES 中',
  },
  {
    id: 'condition_operator_allowed',
    label_zh: '条件算子在白名单内',
    detail_zh: `条件表达式只允许 ${CONDITION_OPERATORS.join(' / ')} 五种算子`,
  },
  {
    id: 'trigger_kind_valid',
    label_zh: '触发类型合法且参数齐备',
    detail_zh: 'inbox_file 需带 inbox；schedule 需带 cron；manual 无额外要求',
  },
  {
    id: 'action_kind_valid',
    label_zh: '动作类型合法',
    detail_zh: '步骤的 action.kind 必须在动作词表内',
  },
] as const;

/** 供错误详情引用不变量说明。 */
export function describeInvariant(id: string): string {
  const spec = DEFINITION_INVARIANTS.find((item) => item.id === id);
  if (!spec) return id;
  return `${spec.label_zh}（${spec.detail_zh}）`;
}

/* ------------------------------------------------------------------ *
 * 规范化（原始 YAML → 类型化定义）
 * ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(
  raw: Record<string, unknown>,
  key: string,
  where: string,
  invariant: string,
): string {
  const value = raw[key];
  if (typeof value !== 'string') {
    throw invalidDefinition(invariant, `${where}的「${key}」必须是字符串`, { where, field: key });
  }
  return value;
}

function optionalString(raw: Record<string, unknown>, key: string, where: string): string | undefined {
  const value = raw[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw invalidDefinition('action_kind_valid', `${where}的「${key}」必须是字符串`, { where, field: key });
  }
  return value;
}

const ACTION_KINDS: readonly ActionKind[] = [
  'check_catalog',
  'bind_entities',
  'recompute_waiver',
  'classify_diffs',
  'await_confirmation',
  'submit_settlement',
  'verify_receipt',
  'archive_batch',
];

const TRIGGER_KINDS: readonly TriggerKind[] = ['inbox_file', 'schedule', 'manual'];

/**
 * 解析条件表达式。
 *
 * 语法：`算子:操作数`，多个项用 `and` / `or` 连接。算子不在白名单 → 定义期报错。
 */
export function parseStepCondition(raw: string, where: string): StepCondition {
  const text = raw.trim();
  if (text === '') {
    throw invalidDefinition('condition_operator_allowed', `${where}的条件表达式为空`, { where });
  }
  const tokens = text.split(/\s+/);
  const terms: ConditionTerm[] = [];
  let join: 'and' | 'or' = 'and';
  let expectTerm = true;

  for (const token of tokens) {
    if (!expectTerm) {
      if (token !== 'and' && token !== 'or') {
        throw invalidDefinition(
          'condition_operator_allowed',
          `${where}的条件表达式里「${token}」不是连接词（只能用 and / or）`,
          { where, token },
        );
      }
      join = token;
      expectTerm = true;
      continue;
    }
    const sep = token.indexOf(':');
    if (sep <= 0) {
      throw invalidDefinition(
        'condition_operator_allowed',
        `${where}的条件项「${token}」不是「算子:操作数」形式`,
        { where, token, operator: token },
      );
    }
    const op = token.slice(0, sep);
    const operand = token.slice(sep + 1);
    if (!CONDITION_OPERATORS.includes(op as ConditionOperator)) {
      throw invalidDefinition(
        'condition_operator_allowed',
        `${where}的条件用了非法算子「${op}」，只允许 ${CONDITION_OPERATORS.join(' / ')}`,
        { where, operator: op },
      );
    }
    if (operand === '') {
      throw invalidDefinition(
        'condition_operator_allowed',
        `${where}的条件项「${token}」缺少操作数`,
        { where, token },
      );
    }
    if (op === 'verdict_is' && !Object.prototype.hasOwnProperty.call(VERDICT_LABELS, operand)) {
      throw invalidDefinition(
        'condition_operator_allowed',
        `${where}的条件结论态「${operand}」不合法，只允许 ${Object.keys(VERDICT_LABELS).join(' / ')}`,
        { where, operand },
      );
    }
    if ((op === 'count_gt' || op === 'count_lt') && !/^\d+$/.test(operand)) {
      throw invalidDefinition(
        'condition_operator_allowed',
        `${where}的条件阈值「${operand}」必须是非负整数`,
        { where, operand },
      );
    }
    if (op === 'batch_attr_eq') {
      // 批次属性必须是「键:值」两段，键名限字母数字下划线——写成
      // 「confirm_ok」这种单段，跑起来才知道是条件写错了。
      const sep = operand.indexOf(':');
      if (sep <= 0 || sep === operand.length - 1) {
        throw invalidDefinition(
          'condition_operator_allowed',
          `${where}的条件项「${token}」的 batch_attr_eq 必须写成「键:值」两段`,
          { where, token, operand },
        );
      }
      if (!/^[A-Za-z0-9_]+$/.test(operand.slice(0, sep))) {
        throw invalidDefinition(
          'condition_operator_allowed',
          `${where}的条件项「${token}」的属性名只能包含字母、数字与下划线`,
          { where, token, operand },
        );
      }
    }
    if (op === 'field_exists' && !/^[A-Za-z0-9_]+$/.test(operand)) {
      throw invalidDefinition(
        'condition_operator_allowed',
        `${where}的条件项「${token}」的字段名只能包含字母、数字与下划线`,
        { where, token, operand },
      );
    }
    terms.push({ op: op as ConditionOperator, operand });
    expectTerm = false;
  }

  if (expectTerm) {
    throw invalidDefinition(
      'condition_operator_allowed',
      `${where}的条件表达式以连接词结尾，缺最后一项`,
      { where },
    );
  }
  return { raw: text, join, terms };
}

function normalizeAction(raw: unknown, where: string): ActionDefinition {
  if (!isPlainObject(raw)) {
    throw invalidDefinition('action_kind_valid', `${where}的 action 必须是映射`, { where });
  }
  const kind = raw['kind'];
  if (typeof kind !== 'string' || !ACTION_KINDS.includes(kind as ActionKind)) {
    throw invalidDefinition(
      'action_kind_valid',
      `${where}的 action.kind「${String(kind)}」不在动作词表内（允许：${ACTION_KINDS.join(' / ')}）`,
      { where, kind: String(kind) },
    );
  }
  const params: Record<string, string | number | boolean> = {};
  const rawParams = raw['params'];
  if (isPlainObject(rawParams)) {
    for (const [key, value] of Object.entries(rawParams)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        params[key] = value;
      } else {
        throw invalidDefinition(
          'action_kind_valid',
          `${where}的 action.params.${key} 只允许字符串、数字或布尔`,
          { where, field: key },
        );
      }
    }
  } else if (rawParams !== undefined && rawParams !== null) {
    throw invalidDefinition('action_kind_valid', `${where}的 action.params 必须是映射`, { where });
  }
  return { kind: kind as ActionKind, params };
}

function normalizeStep(raw: unknown, index: number): StepDefinition {
  if (!isPlainObject(raw)) {
    throw invalidDefinition('steps_required', `第 ${index + 1} 个步骤不是映射`, { index });
  }
  const id = raw['id'];
  if (typeof id !== 'string') {
    throw invalidDefinition('step_id_charset', `第 ${index + 1} 个步骤的 id 必须是字符串`, { index });
  }
  const where = `步骤「${id}」`;

  const timeoutRaw = raw['timeout_secs'];
  if (typeof timeoutRaw !== 'number' || !Number.isInteger(timeoutRaw) || timeoutRaw <= 0) {
    throw invalidDefinition(
      'step_timeout_bounded',
      `${where}必须显式声明正整数 timeout_secs（秒）`,
      { step_id: id, index },
    );
  }
  if (timeoutRaw > MAX_STEP_TIMEOUT_SECS) {
    throw invalidDefinition(
      'step_timeout_bounded',
      `${where}的 timeout_secs（${timeoutRaw}）超过上限 ${MAX_STEP_TIMEOUT_SECS}`,
      { step_id: id, index, timeout_secs: timeoutRaw },
    );
  }

  const required = raw['required'] === true;
  const ifRaw = raw['if'];
  const condition = typeof ifRaw === 'string' ? parseStepCondition(ifRaw, where) : undefined;
  if (required && condition) {
    throw invalidDefinition(
      'required_step_not_skippable',
      `${where}是必填步骤，不得带 if 条件（必填步骤不能被跳过）`,
      { step_id: id },
    );
  }

  const onErrorRaw = raw['on_error'];
  const onError: ErrorCode[] = [];
  if (Array.isArray(onErrorRaw)) {
    for (const item of onErrorRaw) {
      if (typeof item !== 'string') {
        throw invalidDefinition('error_code_in_vocabulary', `${where}的 on_error 只能放错误码字符串`, {
          step_id: id,
        });
      }
      onError.push(assertKnownErrorCode(item, id));
    }
  } else if (onErrorRaw !== undefined && onErrorRaw !== null) {
    throw invalidDefinition('error_code_in_vocabulary', `${where}的 on_error 必须是数组`, { step_id: id });
  }

  const dependsRaw = raw['depends_on'];
  const dependsOn: string[] = [];
  if (Array.isArray(dependsRaw)) {
    for (const item of dependsRaw) {
      if (typeof item !== 'string') {
        throw invalidDefinition('step_order_acyclic', `${where}的 depends_on 只能放步骤 id`, { step_id: id });
      }
      dependsOn.push(item);
    }
  } else if (dependsRaw !== undefined && dependsRaw !== null) {
    throw invalidDefinition('step_order_acyclic', `${where}的 depends_on 必须是数组`, { step_id: id });
  }

  const name = optionalString(raw, 'name', where);
  const action = normalizeAction(raw['action'], where);

  return {
    id,
    ...(name === undefined ? {} : { name }),
    ...(condition === undefined ? {} : { if: condition }),
    timeout_secs: timeoutRaw,
    required,
    on_error: onError,
    depends_on: dependsOn,
    action,
  };
}

function normalizeTrigger(raw: unknown): TriggerDefinition {
  if (!isPlainObject(raw)) {
    throw invalidDefinition('trigger_kind_valid', 'trigger 必须是映射', {});
  }
  const on = raw['on'];
  if (typeof on !== 'string' || !TRIGGER_KINDS.includes(on as TriggerKind)) {
    throw invalidDefinition(
      'trigger_kind_valid',
      `trigger.on「${String(on)}」不合法（允许：${TRIGGER_KINDS.join(' / ')}）`,
      { on: String(on) },
    );
  }
  const trigger: TriggerDefinition = { on: on as TriggerKind };
  const inbox = optionalString(raw, 'inbox', 'trigger');
  const match = optionalString(raw, 'match', 'trigger');
  const cron = optionalString(raw, 'cron', 'trigger');
  const by = optionalString(raw, 'by', 'trigger');
  if (inbox !== undefined) trigger.inbox = inbox;
  if (match !== undefined) trigger.match = match;
  if (cron !== undefined) trigger.cron = cron;
  if (by !== undefined) trigger.by = by;

  if (trigger.on === 'inbox_file' && !trigger.inbox) {
    throw invalidDefinition('trigger_kind_valid', 'trigger.on=inbox_file 必须带 inbox 投递目录', {});
  }
  if (trigger.on === 'schedule' && !trigger.cron) {
    throw invalidDefinition('trigger_kind_valid', 'trigger.on=schedule 必须带 cron 表达式', {});
  }
  return trigger;
}

/** 原始 YAML 映射 → 类型化定义（补默认值，不做语义校验）。 */
export function normalizeDefinition(raw: Record<string, unknown>): WorkflowDefinition {
  const name = requireString(raw, 'name', '流程定义', 'name_required');
  const description = optionalString(raw, 'description', '流程定义');
  const versionRaw = raw['version'];
  let version: number | undefined;
  if (typeof versionRaw === 'number') version = versionRaw;
  else if (typeof versionRaw === 'string' && versionRaw.trim() !== '') version = Number.parseInt(versionRaw, 10);

  const stepsRaw = raw['steps'];
  if (!Array.isArray(stepsRaw)) {
    throw invalidDefinition('steps_required', 'steps 必须是数组', {});
  }
  const steps = stepsRaw.map((item, index) => normalizeStep(item, index));

  return {
    name,
    ...(description === undefined ? {} : { description }),
    ...(version === undefined ? {} : { version }),
    enabled: raw['enabled'] === undefined ? true : raw['enabled'] !== false,
    trigger: normalizeTrigger(raw['trigger']),
    steps,
  };
}

/* ------------------------------------------------------------------ *
 * 校验
 * ------------------------------------------------------------------ */

/** 校验流程定义；违反不变量即抛 `invalid_definition` 并指名哪一条。 */
export function validateWorkflowDefinition(def: WorkflowDefinition): void {
  if (def.name.trim() === '') {
    throw invalidDefinition('name_required', '流程名称不能为空或全空白', { field: 'name' });
  }
  if (!Array.isArray(def.steps) || def.steps.length === 0) {
    throw invalidDefinition('steps_required', '至少要有一个步骤', {});
  }

  const seen = new Set<string>();
  for (const step of def.steps) {
    if (step.id.trim() === '') {
      throw invalidDefinition('step_id_charset', '步骤 id 不能为空', { step_id: step.id });
    }
    if (!/^[A-Za-z0-9_]{1,64}$/.test(step.id)) {
      throw invalidDefinition(
        'step_id_charset',
        `步骤 id「${step.id}」只能包含字母、数字与下划线，且长度不超过 64`,
        { step_id: step.id },
      );
    }
    if (seen.has(step.id)) {
      throw invalidDefinition('step_id_unique', `步骤 id「${step.id}」重复`, { step_id: step.id });
    }
    seen.add(step.id);
  }

  // 依赖无环 + 依赖必须指向已存在的步骤 + 依赖只指向前序步骤。
  const byId = new Map(def.steps.map((s) => [s.id, s]));
  const indexById = new Map(def.steps.map((s, index) => [s.id, index]));
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string, path: string[]): void => {
    const current = state.get(id);
    if (current === 'done') return;
    if (current === 'visiting') {
      throw invalidDefinition(
        'step_order_acyclic',
        `步骤依赖构成环：${[...path, id].join(' → ')}`,
        { cycle: [...path, id] },
      );
    }
    const step = byId.get(id);
    if (!step) {
      throw invalidDefinition(
        'step_order_acyclic',
        `步骤依赖指向不存在的步骤「${id}」`,
        { step_id: id, path },
      );
    }
    state.set(id, 'visiting');
    for (const dep of step.depends_on) visit(dep, [...path, id]);
    state.set(id, 'done');
  };
  for (const step of def.steps) visit(step.id, []);

  for (const [index, step] of def.steps.entries()) {
    for (const dep of step.depends_on) {
      const depIndex = indexById.get(dep);
      if (depIndex !== undefined && depIndex >= index) {
        throw invalidDefinition(
          'step_dependency_earlier',
          `步骤「${step.id}」依赖了排在它后面的步骤「${dep}」`,
          { step_id: step.id, depends_on: dep },
        );
      }
    }
  }

  for (const step of def.steps) {
    if (!Number.isInteger(step.timeout_secs) || step.timeout_secs <= 0) {
      throw invalidDefinition('step_timeout_bounded', `步骤「${step.id}」缺少有效的 timeout_secs`, {
        step_id: step.id,
      });
    }
    if (step.timeout_secs > MAX_STEP_TIMEOUT_SECS) {
      throw invalidDefinition(
        'step_timeout_bounded',
        `步骤「${step.id}」的 timeout_secs（${step.timeout_secs}）超过上限 ${MAX_STEP_TIMEOUT_SECS}`,
        { step_id: step.id },
      );
    }
    if (step.required && step.if) {
      throw invalidDefinition(
        'required_step_not_skippable',
        `步骤「${step.id}」是必填步骤，不得带 if 条件`,
        { step_id: step.id },
      );
    }
    for (const code of step.on_error) assertKnownErrorCode(code, step.id);
  }
}

/* ------------------------------------------------------------------ *
 * 规范 JSON
 * ------------------------------------------------------------------ */

/** 递归排序对象键（数组顺序保留——步骤顺序是有业务含义的）。 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

/**
 * 规范 JSON 字符串：键序固定、缩进 2 空格。
 *
 * 同一份定义两次解析必须得到**逐字节相同**的规范 JSON —— 否则「定义有没有
 * 被改过」就无从判断，规范 JSON 也就不能当审计凭据用。
 */
export function canonicalJsonString(value: unknown): string {
  return JSON.stringify(canonicalize(value), null, 2);
}

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

export interface ParsedWorkflowDefinition {
  definition: WorkflowDefinition;
  /** 规范 JSON（存库 / 比对 / 审计用）。 */
  canonicalJson: string;
}

/**
 * 解析流程定义：YAML → 校验 → 规范 JSON。
 *
 * 语法错误报 `invalid_yaml`；不变量违反报 `invalid_definition` 并指名哪一条。
 * 两个码分开，与源侧 `error.rs:70-83` 的 `code()` 映射一致。
 */
export function parseWorkflowDefinition(yamlText: string): ParsedWorkflowDefinition {
  const raw = parseYamlMapping(yamlText);
  const definition = normalizeDefinition(raw);
  validateWorkflowDefinition(definition);
  return { definition, canonicalJson: canonicalJsonString(definition) };
}

/** 从磁盘读一份流程定义并解析。 */
export function loadWorkflowDefinition(path: string): ParsedWorkflowDefinition {
  return parseWorkflowDefinition(readFileSync(path, 'utf8'));
}

/**
 * 这个定义是否含**外发写**动作 → 需要高权限位。
 *
 * 源侧 `schema.rs:165-169` 的 `requires_elevated_authority`：含
 * `call_webhook` 的定义要求 owner/admin。本产品把「会外发频道内容」换成
 * 「会向区域平台提交结算」——外发动作一旦发生，就是钱往外走。
 */
export function requiresElevatedAuthority(def: WorkflowDefinition): boolean {
  return def.steps.some((step) => step.action.kind === 'submit_settlement');
}

/** 结论态的中文名（条件里的 `verdict_is` 操作数用同一套说法）。 */
export function verdictLabel(verdict: Verdict): string {
  return VERDICT_LABELS[verdict];
}

/* ------------------------------------------------------------------ *
 * 步骤摘要（界面渲染轨迹条用）
 * ------------------------------------------------------------------ */

/**
 * 流程步骤摘要。
 *
 * 轨迹条要显示**全部八步**（含还没跑到的），所以界面需要知道步骤的
 * 顺序、名称与是否可被条件跳过——这些只有定义文件里有。
 *
 * 读模型给的轨迹是**只增不改**的：一步跑完才追加一条。只拿轨迹渲染，
 * 界面上会少显示「未开始」的那几步，医保办会以为流程只有五步。
 */
export interface FlowStepSummary {
  /** 步序（1 起始，与定义文件顺序一致）。 */
  seq: number;
  /** 步骤 id（与轨迹里的 `step_id` 对得上）。 */
  step_id: string;
  /** 步骤中文名。 */
  name: string;
  /** 是否必填步骤（必填步骤不可被条件跳过）。 */
  required: boolean;
  /** 是否带条件（条件不成立即跳过，不是失败）。 */
  conditional: boolean;
  /** 该步的超时上限（秒）。 */
  timeout_secs: number;
}

/**
 * 流程定义 → 步骤摘要清单（顺序即定义顺序）。
 *
 * 摘要**不含**动作参数与错误码清单：轨迹条只要知道「这一步叫什么、
 * 能不能被跳过、跑完要多久」，动作细节是详情抽屉与日志的事。
 */
export function summarizeFlowSteps(def: WorkflowDefinition): FlowStepSummary[] {
  return def.steps.map((step, index) => ({
    seq: index + 1,
    step_id: step.id,
    name: step.name ?? step.id,
    required: step.required === true,
    conditional: step.if !== undefined,
    timeout_secs: step.timeout_secs,
  }));
}
