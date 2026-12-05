/**
 * 固定错误码词表（流程引擎层）。
 *
 * 一句话原则：**状态与错误码没有自由文本**。医保办看到的每个码都能在
 * 这张表里查到一句话处置说明，不需要去读日志猜发生了什么。
 *
 * 源产品对应实现：`<工作流 crate>/src/error.rs:19-66` 的 `WorkflowError`
 * 枚举 + `:70-83` 的 `code()` 方法。源侧把「诊断信息」（Display 文本）与
 * 「稳定分类」（code）分开：`code()` 返回的字符串是稳定的、机器可读的，
 * 详细信息留在 `Display` 输出里。这里保留同一条分界线：
 *
 * - `WorkflowError.code` = 稳定分类，只能取自 `ERROR_CODES`；
 * - `WorkflowError.message` = 给人看的诊断文本，可以变；
 * - `WorkflowError.details` = 结构化上下文（如违反了哪条不变量、哪个步骤）。
 *
 * 源侧十个码（invalid_yaml / invalid_definition / condition_evaluation_failed /
 * template_resolution_failed / step_timeout / webhook_failed / capacity_exceeded /
 * database_error / owner_unauthorized / action_not_implemented）语义原样保留，
 * 只把「频道」语义换成「结算批次」语义；另加九个本轮业务码
 * （catalog_not_found / credentials_expired / partial_accepted /
 * source_unreachable / receipt_mismatch / receipt_missing / orphan_entity /
 * illegal_state_transition / confirmation_incomplete）——
 * 这九个在源仓库里没有对应物，是本产品在「区域平台互认减免结算」这条
 * 业务线上新建的，用于把「取不到目录」「凭据失效」「部分成功」
 * 「回执对不上」「没有回执」「实体键缺失」「状态迁移不合法」
 * 「双人确认未成立」这些**结算日真会遇到的失败**从自由文本里固定下来。
 *
 * 再加五个读模型码（流程引擎⑩）：invalid_pagination / batch_not_found /
 * run_not_found / route_not_found / method_not_allowed——实时页读接口的五种
 * 「取不到」：分页参数不合法、批次号不存在、运行号不存在、路径不存在、
 * 方法不对。读接口的失败也得是**固定码**，否则实时页只能靠猜 HTTP 状态码
 * 来显示提示。
 *
 * 再加两个取数适配层③（区域平台互认目录 HTTP GET）的码：
 * platform_credentials_expired（区域平台令牌失效或被拒 401）——与经办人侧的
 * `credentials_expired` 分开：一个是**平台不认令牌**，一个是**人没权限**，
 * 两者的处置完全不同（前者找信息科换令牌，后者找科室换经办人）；
 * integration_config_invalid（对接基址 / 端点不合规）——配置写错了，
 * 重试没有意义。
 *
 * 再加三个出站写①（区域平台减免结算提交）的码：settlement_rejected
 * （平台拒收本次结算提交，4xx——报文或批次被平台拒绝，重试没有意义）、
 * regional_receipt_invalid（平台回的不是合法结算回执——**不静默改数**，
 * 整批挂起等人工核对）、idempotency_key_mismatch（幂等键与批次号对不上——
 * 键一旦漂移就等于换了一笔结算，因此在外发之前就挡住）。
 *
 * 再加四个出站写②（院内医保结算台账回写）的码：his_credentials_expired
 * （院内 HIS 令牌失效或被拒 401）、his_writeback_rejected（院内明确拒收回写，
 * 4xx——重投没有意义）、his_writeback_failed（院内回写未完成：5xx / 超时 /
 * 连接失败，**主提交不受影响**，待同一幂等键重投）、his_writeback_invalid_response
 * （院内回的不是合法回写应答——不静默改数，置 `pending_writeback` 等人工核对）。
 *
 * 这四个码与出站写① 的三个码是**分开**的：两条出站写要的处置完全不同。
 * 区域平台提交失败 = 这笔结算还没出去，批次要挂起等人处理；院内回写失败
 * = 这笔结算**已经出去了**，批次必须留在 `submitted` 不回滚，只是回写
 * 状态置 `pending_writeback` 等重投。混成一个码，界面就会把「钱没出去」
 * 和「钱出去了但台账没写」显示成同一句话——而这两件事的紧急程度恰恰相反。
 */

/** 错误码的分类，用于界面上分组显示与「能不能重试」的处置判断。 */
export type ErrorCategory =
  /** 定义期：流程定义本身不合法，服务起不来也不该起。 */
  | 'definition'
  /** 运行期：某一步执行失败，批次停在失败/挂起。 */
  | 'runtime'
  /** 集成期：与区域平台或院内 HIS 交互时的失败。 */
  | 'integration'
  /** 状态期：授权、状态迁移、幂等等「不该发生却发生了」的失败。 */
  | 'state'
  /** 完整性期：回执、逐条落库、勾稽这类「对不上」的失败。 */
  | 'integrity';

export interface ErrorCodeSpec {
  code: string;
  /** 院内说法：这个码对经办人意味着什么。 */
  label_zh: string;
  category: ErrorCategory;
  /** 是否可以用同一幂等键重投（true 表示重投安全）。 */
  retryable: boolean;
}

/**
 * 错误码单一真源。新增码必须先在这里登记，并给出处置说明。
 *
 * 顺序即展示顺序：定义期 → 运行期 → 集成期 → 状态期 → 完整性期。
 */
export const ERROR_CODES: readonly ErrorCodeSpec[] = [
  {
    code: 'invalid_yaml',
    label_zh: '流程定义文件语法不合法',
    category: 'definition',
    retryable: false,
  },
  {
    code: 'invalid_definition',
    label_zh: '流程定义违反不变量',
    category: 'definition',
    retryable: false,
  },
  {
    code: 'condition_evaluation_failed',
    label_zh: '步骤条件表达式求值失败',
    category: 'runtime',
    retryable: false,
  },
  {
    code: 'template_resolution_failed',
    label_zh: '模板变量替换失败',
    category: 'runtime',
    retryable: false,
  },
  {
    code: 'step_timeout',
    label_zh: '步骤超时',
    category: 'runtime',
    retryable: true,
  },
  {
    code: 'webhook_failed',
    label_zh: '外部调用失败',
    category: 'integration',
    retryable: true,
  },
  {
    code: 'capacity_exceeded',
    label_zh: '并发上限已满',
    category: 'runtime',
    retryable: true,
  },
  {
    code: 'database_error',
    label_zh: '本地存储写入失败',
    category: 'runtime',
    retryable: true,
  },
  {
    code: 'owner_unauthorized',
    label_zh: '经办人当前无授权',
    category: 'state',
    retryable: false,
  },
  {
    code: 'action_not_implemented',
    label_zh: '动作尚未实现',
    category: 'definition',
    retryable: false,
  },
  {
    code: 'step_failed',
    label_zh: '步骤执行失败（未归类）',
    category: 'runtime',
    retryable: false,
  },
  {
    code: 'catalog_not_found',
    label_zh: '互认目录版本在区域平台已被清理',
    category: 'integration',
    retryable: false,
  },
  {
    code: 'credentials_expired',
    label_zh: '对接凭据失效',
    category: 'integration',
    retryable: false,
  },
  {
    code: 'partial_accepted',
    label_zh: '平台部分受理（逐条落库）',
    category: 'integrity',
    retryable: false,
  },
  {
    code: 'source_unreachable',
    label_zh: '取数来源不可达',
    category: 'integration',
    retryable: true,
  },
  {
    code: 'receipt_mismatch',
    label_zh: '回执号与批次对不上',
    category: 'integrity',
    retryable: false,
  },
  {
    code: 'receipt_missing',
    label_zh: '平台未返回可核对的回执',
    category: 'integrity',
    retryable: true,
  },
  {
    code: 'orphan_entity',
    label_zh: '实体键缺失（孤儿记录）',
    category: 'integrity',
    retryable: false,
  },
  {
    code: 'illegal_state_transition',
    label_zh: '批次状态迁移不合法',
    category: 'state',
    retryable: false,
  },
  {
    code: 'confirmation_incomplete',
    label_zh: '双人确认未成立（未确认不得提交结算）',
    category: 'state',
    retryable: false,
  },
  {
    code: 'invalid_batch_state',
    label_zh: '批次状态不在固定词表内（拒绝写入）',
    category: 'state',
    retryable: false,
  },
  {
    code: 'invalid_pagination',
    label_zh: '分页参数不合法（limit 越界或游标不成对）',
    category: 'runtime',
    retryable: false,
  },
  {
    code: 'batch_not_found',
    label_zh: '批次不存在',
    category: 'state',
    retryable: false,
  },
  {
    code: 'run_not_found',
    label_zh: '运行不存在',
    category: 'state',
    retryable: false,
  },
  {
    code: 'case_not_found',
    label_zh: '条目不存在（该批次里没有这一条）',
    category: 'state',
    retryable: false,
  },
  {
    code: 'route_not_found',
    label_zh: '接口路径不存在',
    category: 'definition',
    retryable: false,
  },
  {
    code: 'method_not_allowed',
    label_zh: '接口方法不允许（读接口只接受 GET）',
    category: 'definition',
    retryable: false,
  },
  {
    code: 'invalid_request_body',
    label_zh: '请求体形状不合法（写入侧：确认 / 提交的入参没过校验）',
    category: 'definition',
    retryable: false,
  },
  {
    code: 'platform_credentials_expired',
    label_zh: '区域平台对接令牌失效或被拒（401）',
    category: 'integration',
    retryable: false,
  },
  {
    code: 'integration_config_invalid',
    label_zh: '对接配置不合法（基址 / 端点不合规）',
    category: 'definition',
    retryable: false,
  },
  {
    code: 'settlement_rejected',
    label_zh: '区域平台拒收本次结算提交（4xx，报文或批次被平台拒绝）',
    category: 'integration',
    retryable: false,
  },
  {
    code: 'regional_receipt_invalid',
    label_zh: '区域平台回的不是合法结算回执（字段缺失或类型不对）',
    category: 'integrity',
    retryable: false,
  },
  {
    code: 'idempotency_key_mismatch',
    label_zh: '幂等键与批次号对不上（键与 claim 目标不一致，禁止外发）',
    category: 'state',
    retryable: false,
  },
  {
    code: 'his_credentials_expired',
    label_zh: '院内 HIS 对接令牌失效或被拒（401），主提交不受影响，待回写',
    category: 'integration',
    retryable: false,
  },
  {
    code: 'his_writeback_rejected',
    label_zh: '院内 HIS 拒收本次回写（4xx，报文被拒；重投没有意义）',
    category: 'integration',
    retryable: false,
  },
  {
    code: 'his_writeback_failed',
    label_zh: '院内回写未完成（5xx / 超时 / 连接失败），主提交不受影响，待重投',
    category: 'integration',
    retryable: true,
  },
  {
    code: 'his_writeback_invalid_response',
    label_zh: '院内台账回的不是合法回写应答（字段缺失或类型不对）',
    category: 'integrity',
    retryable: false,
  },
  // 再加三个可观测性①（结构化日志）的码：
  // log_level_unknown（日志级别不在固定词表内）——级别是机器读的那一档，
  // 自由文本级别等于让下游脚本去猜；log_event_unknown（事件名不在固定词表内）
  // 同理，「这批到底超时了还是失败了」不能靠读句子猜；
  // log_dir_invalid（日志目录落在项目子目录内）——运行期数据不得进发布目录，
  // 处置是改 WAIVER_LOG_DIR 指到项目子目录之外。
  {
    code: 'log_level_unknown',
    label_zh: '日志级别不在固定词表内',
    category: 'definition',
    retryable: false,
  },
  {
    code: 'log_event_unknown',
    label_zh: '日志事件名不在固定词表内',
    category: 'definition',
    retryable: false,
  },
  {
    code: 'log_dir_invalid',
    label_zh: '日志目录不合法（落在项目子目录内）',
    category: 'definition',
    retryable: false,
  },
  {
    code: 'batch_summary_inconsistent',
    label_zh: '运行摘要对不上（四态分布之和与批内条目数不等）',
    category: 'integrity',
    retryable: false,
  },
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number]['code'];

/** 码 → 规格的索引（构建期一次性建好，运行期 O(1) 查表）。 */
const ERROR_CODE_INDEX: ReadonlyMap<string, ErrorCodeSpec> = new Map(
  ERROR_CODES.map((spec) => [spec.code, spec]),
);

/** 这个字符串是不是词表内的错误码。 */
export function isKnownErrorCode(value: string): value is ErrorCode {
  return ERROR_CODE_INDEX.has(value);
}

/** 错误码的中文处置说明；未知码返回固定兜底文案（不把未知码当已知码用）。 */
export function describeErrorCode(code: string): string {
  const spec = ERROR_CODE_INDEX.get(code);
  if (!spec) return `未知错误码（${code}）`;
  return `${code}：${spec.label_zh}`;
}

/** 错误码的分类；未知码归到 definition（最保守：当作不许继续）。 */
export function errorCategory(code: string): ErrorCategory {
  return ERROR_CODE_INDEX.get(code)?.category ?? 'definition';
}

/** 该错误码能不能用同一幂等键重投。未知码一律 false。 */
export function isRetryable(code: string): boolean {
  return ERROR_CODE_INDEX.get(code)?.retryable ?? false;
}

/**
 * 流程引擎的错误类型。
 *
 * `code` 只能取自 `ERROR_CODES`（构造时校验，越界即抛错）；`message` 是
 * 诊断文本，可以变；`details` 是结构化上下文，例如
 * `{ invariant: 'step_id_unique', step_id: 'catalog_check' }`。
 */
export class WorkflowError extends Error {
  readonly code: ErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'WorkflowError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }

  toJSON(): { code: ErrorCode; message: string; details: Record<string, unknown> } {
    return { code: this.code, message: this.message, details: { ...this.details } };
  }
}

/**
 * 定义期错误：违反了哪条不变量必须**指名**。
 *
 * 源侧 `schema.rs:173-278` 的 `validate()` 逐条 `return Err(InvalidDefinition(...))`，
 * 文案里点明是哪条规则；这里把「哪条」结构化成 `details.invariant`，
 * 便于测试逐条断言，也便于界面把「哪条不变量」直接显示给信息科。
 */
export function invalidDefinition(
  invariant: string,
  detail_zh: string,
  extra: Record<string, unknown> = {},
): WorkflowError {
  return new WorkflowError(
    'invalid_definition',
    `流程定义违反不变量「${invariant}」：${detail_zh}`,
    { invariant, ...extra },
  );
}

/** YAML 语法错误（与「不变量违反」分开成两个码，与源侧一致）。 */
export function invalidYaml(detail_zh: string, extra: Record<string, unknown> = {}): WorkflowError {
  return new WorkflowError('invalid_yaml', `流程定义文件语法错误：${detail_zh}`, { ...extra });
}

/**
 * 分页参数不合法（流程引擎⑩）。
 *
 * 两种情形共用一个码，但 `details.reason` 分开说：
 *
 * - `limit_out_of_range`：limit 不在 1–100（越界或不是整数）；
 * - `cursor_not_paired`：`before` 与 `before_id` 只给了其一。
 *
 * **游标必须成对**是硬要求：只有一个时间戳的游标会在「同一时刻有多行」时
 * 指错位置——漏行或重行都是核对表上的错账。宁可拒掉这个请求，也不猜。
 */
export function invalidPagination(
  reason:
    | 'limit_out_of_range'
    | 'cursor_not_paired'
    | 'cursor_unparsable'
    // 核对表读侧（实时工作台③）：页码、页大小与筛选取值。
    | 'page_out_of_range'
    | 'page_size_not_allowed'
    | 'filter_value_unknown',
  detail_zh: string,
  extra: Record<string, unknown> = {},
): WorkflowError {
  return new WorkflowError('invalid_pagination', `分页参数不合法：${detail_zh}`, {
    reason,
    ...extra,
  });
}

/**
 * 词表守卫：把任意字符串收敛成合法错误码。
 *
 * 词表外的值一律落到 `invalid_definition`——**不**就地新增一个码，
 * 免得错误码词表被运行期数据悄悄撑大。
 */
export function assertKnownErrorCode(value: string, where: string): ErrorCode {
  if (isKnownErrorCode(value)) return value;
  throw invalidDefinition(
    'error_code_in_vocabulary',
    `步骤「${where}」声明的错误码「${value}」不在固定词表内`,
    { error_code: value, where },
  );
}
