/**
 * 静态页服务（实时工作台①）。
 *
 * ## 挂载表：为什么不是「把项目根当文档根」
 *
 * 页面 `src/web/index.html` 里的资源引用是**相对路径**：
 *
 * ```html
 * <link rel="stylesheet" href="../../design-system/default/tokens.css" />
 * <link rel="stylesheet" href="styles/app.css" />
 * <script src="app.js" type="module"></script>
 * ```
 *
 * 如果把项目根当文档根、页面放在 `/src/web/index.html`，这些相对路径会
 * 原样落到 `/src/web/` 下——`../../design-system/...` 正好指到
 * `/design-system/...`，`styles/app.css` 指到 `/src/web/styles/app.css`，
 * **一条都不用改**。这是最省事也最不容易错的挂法。
 *
 * 但用户打开的地址应该是 `http://127.0.0.1:8787/`，不是
 * `.../src/web/index.html`。所以这里用一张**显式挂载表**：
 *
 * | 请求路径 | 实际文件 |
 * |---|---|
 * | `/` | `src/web/index.html` |
 * | `/styles/*` | `src/web/styles/*` |
 * | `/icons/*` | `src/web/icons/*` |
 * | `/app.js` | `src/web/app.js` |
 * | `/design-system/default/tokens.css` | `design-system/default/tokens.css` |
 *
 * 页面在 `/` 上时，浏览器把 `../../design-system/default/tokens.css` 解析成
 * `/design-system/default/tokens.css`（根目录上多余的 `..` 被规范化掉），
 * `styles/app.css` 解析成 `/styles/app.css`，`icons/sprite.svg` 解析成
 * `/icons/sprite.svg`——与上表一一对应。
 *
 * ## 路径穿越
 *
 * 静态服务最容易被钻的地方是 `../../etc/passwd`。本文件**先规范化再判前缀**：
 * 解析后的绝对路径必须仍落在该挂载点的基准目录内，否则一律 404。规范化
 * 之后再判，编码过的 `%2e%2e%2f` 与明文 `../` 走的是同一条路径，不会
 * 出现「明文被拦、编码放行」。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';

/** 一个挂载点：前缀 → 基准目录。 */
export interface StaticMount {
  /** URL 前缀（必须以 `/` 开头；`/` 表示首页）。 */
  prefix: string;
  /** 基准目录（绝对路径）。 */
  baseDir: string;
  /** 目录内的首页文件名（只有 `prefix === '/'` 时有意义）。 */
  indexFile?: string;
}

/** 扩展名 → MIME 类型。 */
const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

/** 猜 MIME 类型（未知类型按二进制流发，浏览器自己按内容处理）。 */
export function contentTypeFor(filePath: string): string {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * 默认挂载表。
 *
 * `webDir` 与 `projectRoot` 都是绝对路径，由调用方给——本文件不猜
 * 「项目根在哪」，因为进程的工作目录可能是任意位置（运维从别处敲
 * `npm start` 是常事）。
 */
export function defaultStaticMounts(webDir: string, projectRoot: string): StaticMount[] {
  return [
    { prefix: '/', baseDir: webDir, indexFile: 'index.html' },
    { prefix: '/styles', baseDir: join(webDir, 'styles') },
    { prefix: '/icons', baseDir: join(webDir, 'icons') },
    { prefix: '/design-system/default', baseDir: join(projectRoot, 'design-system', 'default') },
  ];
}

/**
 * 把 URL 路径解析成一个真实文件。
 *
 * 解析不出来（没挂上 / 路径穿越 / 文件不存在）返回 null——调用方转成 404。
 */
export function resolveStaticFile(
  mounts: readonly StaticMount[],
  urlPath: string,
): string | null {
  // 先把百分号编码解掉（%2e%2e%2f 就是 ../），再规范化。
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  // 反斜杠也当分隔符处理（Windows 上有人会拿 %5c 绕）。
  const normalized = normalize(decoded.replace(/\\/g, '/')).replace(/\\/g, sep);

  for (const mount of mounts) {
    if (mount.prefix === '/') {
      // 首页挂载点：`/` 与 `/index.html` 给首页，其余路径按目录下的相对路径取
      // （`/app.js`、`/styles/app.css`、`/icons/sprite.svg` 都落在这里）。
      const relative =
        normalized === '/' || normalized === sep ? (mount.indexFile ?? 'index.html') : normalized.replace(/^\/+/, '');
      if (relative === '') continue;
      const file = safeJoin(mount.baseDir, relative);
      if (file !== null && isReadableFile(file)) return file;
      continue;
    }

    const prefix = mount.prefix.endsWith(sep) ? mount.prefix : mount.prefix + sep;
    if (!normalized.startsWith(prefix)) continue;
    const relative = normalized.slice(prefix.length);
    if (relative === '') continue;
    const file = safeJoin(mount.baseDir, relative);
    if (file !== null && isReadableFile(file)) return file;
  }
  return null;
}

/**
 * 拼一个**保证落在基准目录内**的路径。
 *
 * 拼完再判前缀：先拼后判比先判后拼更严——`..` 在 `normalize` 里就被吃掉了，
 * 不会留下「看起来在目录内、实际在外面」的机会。
 */
function safeJoin(baseDir: string, relative: string): string | null {
  const base = resolve(baseDir);
  const file = resolve(join(base, relative));
  if (file !== base && !file.startsWith(base + sep)) return null;
  return file;
}

/** 是不是一个能读的普通文件。 */
function isReadableFile(file: string): boolean {
  try {
    if (!existsSync(file)) return false;
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** 读一个静态文件（调用方负责 404 分支）。 */
export function readStaticFile(file: string): Buffer {
  return readFileSync(file);
}
