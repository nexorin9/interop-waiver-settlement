#!/usr/bin/env node
/**
 * 图标本地打包：把 Lucide 的 SVG 从 node_modules 取出来，落到 src/web/icons/。
 *
 * 为什么要有这一步：院内网通常出不去，图标不能走 CDN，也不能在运行时
 * 去 node_modules 里找（部署包里不保证带 node_modules）。所以图标在
 * 构建期一次性拷进项目目录，页面只引用本地文件。
 *
 * 产出三样：
 *   1. src/web/icons/<name>.svg      —— 单个图标，保留 lucide 的 license 注释
 *   2. src/web/icons/sprite.svg      —— 全部图标的 <symbol> 汇总，页面用 <use> 引用
 *   3. src/web/icons/LICENSE.txt      —— Lucide 的 ISC 许可，随图标一起分发
 *
 * 用法：npm run icons:bundle
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SRC = join(ROOT, 'node_modules', 'lucide-static');
const OUT = join(ROOT, 'src', 'web', 'icons');

/**
 * 本产品实际用到的图标。少一个就报缺，多余的图标不进包（目录不塞无用资源）。
 * 命名即文件名，页面里用 <use href="icons/sprite.svg#icon-<name>">。
 */
const ICON_NAMES = [
  // 空态 / 导航
  'inbox',
  'list-checks',
  'file-spreadsheet',
  'file-text',
  'table-properties',
  'panel-right',
  'chevron-right',
  'chevron-down',
  'search',
  'filter',
  'eye',
  // 外部系统来源
  'database',
  'globe',
  'shield-check',
  // 动作
  'send',
  'download',
  'refresh-cw',
  // 轨迹五态 + 未开始
  'circle-check-big',
  'loader-circle',
  'circle-minus',
  'circle-x',
  'timer',
  'circle',
  // 提示
  'triangle-alert',
  'info',
];

const SVG_OPEN_RE = /<svg\b([\s\S]*?)>\s*([\s\S]*?)\s*<\/svg>\s*$/;

function fail(message) {
  console.error(`[bundle-icons] ${message}`);
  process.exit(1);
}

if (!existsSync(join(SRC, 'icons'))) {
  fail('找不到 node_modules/lucide-static，先跑 `npm install`（lucide-static 是 devDependency）');
}

mkdirSync(OUT, { recursive: true });

const symbols = [];
const missing = [];

for (const name of ICON_NAMES) {
  const srcFile = join(SRC, 'icons', `${name}.svg`);
  if (!existsSync(srcFile)) {
    missing.push(name);
    continue;
  }
  const raw = readFileSync(srcFile, 'utf8');
  const match = raw.match(SVG_OPEN_RE);
  if (!match) fail(`图标 ${name}.svg 结构不是预期的 <svg>…</svg>`);

  // 单个图标原样落盘（保留 license 注释行，便于溯源）
  writeFileSync(join(OUT, `${name}.svg`), raw, 'utf8');

  // sprite：把外层 <svg> 的绘制属性搬到 <symbol> 上，页面用 <use> 引用
  const inner = match[2]
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n      ');

  symbols.push(
    `  <symbol id="icon-${name}" viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
      `stroke-width="2" stroke-linecap="round" stroke-linejoin="round">\n      ${inner}\n    </symbol>`,
  );
}

if (missing.length > 0) {
  fail(`lucide-static 里没有这些图标：${missing.join(', ')}`);
}

const sprite =
  '<!-- @license lucide-static v1.83.0 - ISC -->\n' +
  '<!-- 本文件由 scripts/bundle-icons.mjs 生成，请勿手工编辑；改图标请改 ICON_NAMES 后重跑 npm run icons:bundle -->\n' +
  '<svg xmlns="http://www.w3.org/2000/svg" style="display:none" aria-hidden="true">\n' +
  `${symbols.join('\n')}\n` +
  '</svg>\n';

writeFileSync(join(OUT, 'sprite.svg'), sprite, 'utf8');
copyFileSync(join(SRC, 'LICENSE'), join(OUT, 'LICENSE.txt'));

console.log(
  `[bundle-icons] 已打包 ${symbols.length} 个图标 → src/web/icons/（sprite.svg + 单文件 + LICENSE.txt）`,
);
