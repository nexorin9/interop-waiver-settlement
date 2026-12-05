/**
 * YAML 子集解析器（零外部依赖）。
 *
 * 为什么要自己写：源侧用 `serde_yaml` 解析流程定义（`schema.rs:311`），
 * 本产品改成 TypeScript 后有两条路——引一个 YAML 库，或者写一个只覆盖
 * 「流程定义用得到的语法」的子集解析器。选后者，理由是本产品的部署形态是
 * **院内内网离线安装**（见 spec.md「部署与集成」）：整包零运行时依赖，
 * `npm ci` 不需要连外网；现有 `src/adapters/xml.ts`、`zip.ts`、`ooxml.ts`
 * 已经是同一条路（自己解 OOXML，而不是引 xlsx 库）。
 *
 * 覆盖的语法（够写《互认减免核对流程定义》，且多出来的语法一律**报错**，
 * 不静默吞掉）：
 *
 * - 缩进式映射与序列（序列可与父键同缩进，也可多缩进两格）；
 * - 标量：普通串 / 单引号 / 双引号 / 整数 / 浮点 / 布尔 / null；
 * - 行内流式序列 `[a, b]` 与流式映射 `{a: 1}`；
 * - `#` 注释（整行与行尾，须在引号外）；
 * - 空行。
 *
 * **不支持**（解析到即报 `invalid_yaml`）：锚点 `&` / 别名 `*` / 标签 `!!` /
 * 多文档 `---` / 块标量 `|` `>` / 复杂键 `? :`。
 * 流程定义不该用到这些；真用上了就报清楚，而不是猜。
 */
import { invalidYaml } from './errors.ts';

interface RawLine {
  /** 缩进空格数。 */
  indent: number;
  /** 去掉缩进后的内容（已去行尾注释）。 */
  content: string;
  /** 原始行号（1 起），报错时指给人看。 */
  line_no: number;
}

/** 解析深度上限：防止畸形文件把递归撑爆。 */
const MAX_DEPTH = 32;

function stripComment(text: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) {
      // 行尾注释必须前面是空白或行首，否则 `a#b` 是一个普通串。
      if (i === 0 || /\s/.test(text[i - 1])) return text.slice(0, i);
    }
  }
  return text;
}

function tokenize(text: string): RawLine[] {
  const lines: RawLine[] = [];
  const source = text.split(/\r\n|\r|\n/);
  for (let i = 0; i < source.length; i += 1) {
    const raw = source[i];
    const withoutComment = stripComment(raw);
    if (withoutComment.trim() === '') continue;
    const indent = withoutComment.length - withoutComment.trimStart().length;
    if (/\t/.test(withoutComment.slice(0, indent))) {
      throw invalidYaml(`第 ${i + 1} 行使用了制表符缩进（本产品要求空格缩进）`, { line_no: i + 1 });
    }
    lines.push({ indent, content: withoutComment.trim(), line_no: i + 1 });
  }
  return lines;
}

/** 去掉引号包裹并处理转义。 */
function parseQuoted(raw: string, line_no: number): string {
  const quote = raw[0];
  const body = raw.slice(1, raw.length - 1);
  if (quote === "'") return body.replace(/''/g, "'");
  if (quote === '"') {
    try {
      return JSON.parse(raw) as string;
    } catch {
      throw invalidYaml(`第 ${line_no} 行的双引号字符串不是合法转义序列`, { line_no });
    }
  }
  return raw;
}

const INT_RE = /^[+-]?\d+$/;
const FLOAT_RE = /^[+-]?(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?$/;

/** 解析标量（含流式序列 / 流式映射）。 */
function parseScalar(raw: string, line_no: number): unknown {
  const text = raw.trim();
  if (text === '') return null;
  if (text === '~' || text === 'null' || text === 'Null' || text === 'NULL') return null;
  if (text === 'true' || text === 'True' || text === 'TRUE') return true;
  if (text === 'false' || text === 'False' || text === 'FALSE') return false;
  if (text[0] === '"' || text[0] === "'") {
    if (text.length < 2 || text[text.length - 1] !== text[0]) {
      throw invalidYaml(`第 ${line_no} 行的引号没有闭合`, { line_no });
    }
    return parseQuoted(text, line_no);
  }
  if (text[0] === '[') return parseFlowSequence(text, line_no);
  if (text[0] === '{') return parseFlowMapping(text, line_no);
  if (text[0] === '&' || text[0] === '*' || text[0] === '!') {
    throw invalidYaml(`第 ${line_no} 行使用了不支持的 YAML 语法（锚点/别名/标签）`, { line_no });
  }
  if (text === '|' || text === '>' || text.startsWith('|-') || text.startsWith('>-')) {
    throw invalidYaml(`第 ${line_no} 行使用了不支持的块标量（| / >）`, { line_no });
  }
  if (INT_RE.test(text)) return Number.parseInt(text, 10);
  if (FLOAT_RE.test(text)) return Number.parseFloat(text);
  return text;
}

/** 把 `[a, b]` 拆成元素（引号内的逗号不算分隔符）。 */
function splitFlowItems(body: string, line_no: number): string[] {
  const items: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  for (const ch of body) {
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === '[' || ch === '{') depth += 1;
      else if (ch === ']' || ch === '}') depth -= 1;
      else if (ch === ',' && depth === 0) {
        items.push(current.trim());
        current = '';
        continue;
      }
    }
    current += ch;
  }
  if (current.trim() !== '') items.push(current.trim());
  if (items.some((item) => item === '')) {
    throw invalidYaml(`第 ${line_no} 行的流式序列里有空元素`, { line_no });
  }
  return items;
}

function parseFlowSequence(text: string, line_no: number): unknown[] {
  if (!text.endsWith(']')) throw invalidYaml(`第 ${line_no} 行的流式序列没有闭合`, { line_no });
  const body = text.slice(1, -1).trim();
  if (body === '') return [];
  return splitFlowItems(body, line_no).map((item) => parseScalar(item, line_no));
}

function parseFlowMapping(text: string, line_no: number): Record<string, unknown> {
  if (!text.endsWith('}')) throw invalidYaml(`第 ${line_no} 行的流式映射没有闭合`, { line_no });
  const body = text.slice(1, -1).trim();
  const out: Record<string, unknown> = {};
  if (body === '') return out;
  for (const item of splitFlowItems(body, line_no)) {
    const idx = item.indexOf(':');
    if (idx <= 0) throw invalidYaml(`第 ${line_no} 行的流式映射项「${item}」不是 key: value`, { line_no });
    out[parseScalar(item.slice(0, idx), line_no) as string] = parseScalar(item.slice(idx + 1), line_no);
  }
  return out;
}

/** 找到 key 与 value 的分界冒号（跳过引号内的冒号）。 */
function splitKey(content: string, line_no: number): { key: string; rest: string } | null {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === ':' && !inSingle && !inDouble) {
      const after = content[i + 1];
      if (after === undefined || after === ' ' || after === '\t') {
        return { key: content.slice(0, i).trim(), rest: content.slice(i + 1).trim() };
      }
    }
  }
  return null;
}

class Parser {
  private readonly lines: RawLine[];
  private pos = 0;

  constructor(lines: RawLine[]) {
    this.lines = lines;
  }

  private peek(): RawLine | undefined {
    return this.lines[this.pos];
  }

  parseDocument(): unknown {
    if (this.lines.length === 0) return null;
    if (this.lines[0].content === '---') this.pos += 1;
    const value = this.parseBlock(this.lines[0].indent, 0);
    const leftover = this.peek();
    if (leftover) {
      throw invalidYaml(`第 ${leftover.line_no} 行的缩进与上文对不上`, { line_no: leftover.line_no });
    }
    return value;
  }

  /** 解析一个缩进层级：序列或映射。 */
  private parseBlock(indent: number, depth: number): unknown {
    if (depth > MAX_DEPTH) throw invalidYaml('YAML 嵌套层级过深', { depth });
    const head = this.peek();
    if (!head) return null;
    if (head.content.startsWith('- ') || head.content === '-') return this.parseSequence(indent, depth);
    return this.parseMapping(indent, depth);
  }

  private parseMapping(indent: number, depth: number): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (;;) {
      const line = this.peek();
      if (!line || line.indent !== indent) break;
      if (line.content.startsWith('- ')) break;
      if (line.content === '---' || line.content === '...') break;

      const split = splitKey(line.content, line.line_no);
      if (!split) {
        throw invalidYaml(`第 ${line.line_no} 行不是合法的 key: value（缺少冒号）`, { line_no: line.line_no });
      }
      const key = String(parseScalar(split.key, line.line_no));
      if (key === '') {
        throw invalidYaml(`第 ${line.line_no} 行的 key 为空`, { line_no: line.line_no });
      }
      this.pos += 1;

      if (split.rest !== '') {
        out[key] = parseScalar(split.rest, line.line_no);
        continue;
      }

      // 值在下一层：多缩进 → 嵌套块；同缩进且以 '- ' 开头 → 同级序列。
      const next = this.peek();
      if (next && next.indent > indent) {
        out[key] = this.parseBlock(next.indent, depth + 1);
      } else if (next && next.indent === indent && next.content.startsWith('- ')) {
        out[key] = this.parseSequence(indent, depth + 1);
      } else {
        out[key] = null;
      }
    }
    return out;
  }

  private parseSequence(indent: number, depth: number): unknown[] {
    const out: unknown[] = [];
    for (;;) {
      const line = this.peek();
      if (!line || line.indent !== indent) break;
      if (!(line.content.startsWith('- ') || line.content === '-')) break;

      const rest = line.content === '-' ? '' : line.content.slice(2).trim();
      if (rest === '') {
        this.pos += 1;
        const next = this.peek();
        if (next && next.indent > indent) out.push(this.parseBlock(next.indent, depth + 1));
        else out.push(null);
        continue;
      }

      // `- key: value` —— 序列项本身是映射：把 "- " 换成两个空格，
      // 后续同层的键自然落在同一个缩进上（YAML 的标准做法）。
      const inline = splitKey(rest, line.line_no);
      if (inline) {
        // 续行键的实际缩进以紧邻的下一行为准（对齐 2 格或 4 格都支持）。
        const next = this.lines[this.pos + 1];
        const contIndent = next && next.indent > indent ? next.indent : indent + 2;
        this.lines.splice(this.pos, 1, { indent: contIndent, content: rest, line_no: line.line_no });
        out.push(this.parseMapping(contIndent, depth + 1));
        continue;
      }

      this.pos += 1;
      out.push(parseScalar(rest, line.line_no));
    }
    return out;
  }
}

/**
 * 解析 YAML 子集为普通 JS 值（对象 / 数组 / 标量）。
 *
 * 语法错误一律抛 `invalid_yaml`（带行号），不返回半成品。
 */
export function parseYamlSubset(text: string): unknown {
  if (typeof text !== 'string') throw invalidYaml('输入不是字符串');
  const lines = tokenize(text);
  if (lines.length === 0) return null;
  return new Parser(lines).parseDocument();
}

/** 解析并要求结果是映射（流程定义顶层必须是映射）。 */
export function parseYamlMapping(text: string): Record<string, unknown> {
  const value = parseYamlSubset(text);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidYaml('顶层必须是一个映射（key: value 结构）');
  }
  return value as Record<string, unknown>;
}
