/**
 * SSE（Server-Sent Events）帧格式（实时工作台①）。
 *
 * ## 为什么用 SSE，不用 WebSocket
 *
 * 实时页需要的是「服务端 → 浏览器」单向推送：批次状态变了，浏览器知道
 * 就行，确认动作走的是普通 REST POST。SSE 正好是单向的，而且它是
 * **HTTP 原生**的——不需要额外协议、不需要握手帧、断线由浏览器自己重连。
 *
 * 院内网环境还有一条实在的好处：SSE 走的就是 80/443 端口的普通 HTTP，
 * 反向代理不用单独开 WebSocket 通道，信息科的运维心智负担小。
 *
 * ## 帧格式
 *
 * 一帧就是几行文本，行尾用**一对空行**结束：
 *
 * ```text
 * event: batch_state_changed
 * id: 42
 * data: {"kind":"batch_state_changed","batch_no":"…"}
 *
 * ```
 *
 * - `event:` 事件名（页面按名订阅，不用解析 data 才知道是什么）；
 * - `data:` 载荷（**单行** JSON——SSE 的 data 是按行拼的，多行 JSON
 *   得自己拆行，拆错了就是一条坏帧）；
 * - `id:` 事件序号（浏览器重连时带 `Last-Event-ID`，服务端可据此续传）；
 * - `: …` 是**注释帧**，用来发心跳。
 *
 * ## 心跳为什么必须有
 *
 * 反向代理与负载均衡默认有空闲超时（常见 60 秒）。八步流程跑一个 1500 行
 * 的批次要几十秒，中间如果页面一个字节都不吐，代理会把这条连接掐掉，
 * 页面于是「莫名其妙断了又自己连上」。发一行注释帧当心跳，连接就一直是
 * 热的。注释帧对浏览器不可见，不会污染 `onmessage`。
 */

/** SSE 响应头（固定）。 */
export const SSE_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'text/event-stream; charset=utf-8',
  // no-transform：有些代理会压缩/缓冲 SSE，压缩过的流浏览器解不了。
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  // 关掉 Nginx 的响应缓冲，否则事件会被攒着不发。
  'x-accel-buffering': 'no',
};

/** 浏览器重连间隔（毫秒）——写进 `retry:` 帧，浏览器按它退避重连。 */
export const SSE_RETRY_MS = 2000;

/**
 * 造一帧事件。
 *
 * 载荷序列化成**单行** JSON：SSE 的 data 行按换行拼接，多行 JSON 必须
 * 每行都加 `data:` 前缀再让客户端拼回来——自己拼容易拼错，
 * 干脆一行写完。
 */
export function formatSseEvent(event: string, data: unknown, id?: string | null): string {
  const lines: string[] = [];
  if (id !== undefined && id !== null) lines.push(`id: ${id}`);
  lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(data ?? null)}`);
  return lines.join('\n') + '\n\n';
}

/** 造一帧注释（心跳）。 */
export function formatSseComment(text: string): string {
  return `: ${text}\n\n`;
}

/** 造一帧重连指示。 */
export function formatSseRetry(retryMs: number): string {
  return `retry: ${retryMs}\n\n`;
}
