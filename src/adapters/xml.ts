/**
 * 最小 XML 解析器（零依赖）。
 *
 * 只做 OOXML 表格需要的事：把一个 XML 文本解析成一棵可遍历的节点树，
 * 保留属性与文本。不用完整 XML 工具链，是因为本项目要能在院内信息科
 * 离线机器上「npm i 都不装」直接跑起来。
 *
 * 不支持：DTD、外部实体、命名空间前缀语义（只保留原名）。
 */

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const TAG_RE = /<([/!]?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>/g;
const ATTR_RE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: '#document', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  let lastIndex = 0;
  TAG_RE.lastIndex = 0;

  for (let match = TAG_RE.exec(xml); match !== null; match = TAG_RE.exec(xml)) {
    const between = xml.slice(lastIndex, match.index);
    if (between) stack[stack.length - 1].text += decodeEntities(between);
    lastIndex = TAG_RE.lastIndex;

    const [full, slash, name, attrText, selfClose, cdata] = match;
    if (full.startsWith('<!--') || full.startsWith('<?')) continue;
    if (cdata !== undefined) {
      stack[stack.length - 1].text += cdata;
      continue;
    }
    if (slash === '/') {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const node: XmlNode = { name, attrs: parseAttrs(attrText ?? ''), children: [], text: '' };
    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
  }
  return root;
}

function parseAttrs(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  for (let m = ATTR_RE.exec(attrText); m !== null; m = ATTR_RE.exec(attrText)) {
    attrs[m[1]] = decodeEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

/** 取得第一个同名子节点（没有则返回 undefined）。 */
export function child(node: XmlNode, name: string): XmlNode | undefined {
  return node.children.find((c) => c.name === name);
}

/** 取得全部同名子节点。 */
export function children(node: XmlNode, name: string): XmlNode[] {
  return node.children.filter((c) => c.name === name);
}

/** 递归拼接全部后代文本（`<si><r><t>a</t></r></si>` → "a"）。 */
export function textContent(node: XmlNode): string {
  let out = node.text;
  for (const c of node.children) out += textContent(c);
  return out;
}

export function decodeEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    switch (body) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: return whole;
    }
  });
}
