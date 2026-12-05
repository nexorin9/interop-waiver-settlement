/**
 * 把读接口挂成真正的 HTTP 服务（流程引擎⑩）。
 *
 * 用 Node 内置 `node:http`，不引 Web 框架：院内内网单机部署，
 * `npm ci` 不装一堆传递依赖，信息科少一份升级负担。
 *
 * 这一层只做三件事：**解析请求 → 交给路由函数 → 写 JSON 响应**。
 * 读接口的语义（分页、投影、错误码）全在 `src/api/router.ts` 里，
 * 这里不重复一份。
 *
 * 实时工作台（实时工作台①）会在这个服务上再挂 SSE 与静态页，
 * 所以端口、地址、关闭方式都从这里暴露成一个小接口。
 */
import { createServer, type Server } from 'node:http';

import { createApiRouter } from './router.ts';
import type { RunReadSource } from '../workflow/runs.ts';

export interface ApiServerOptions {
  /** 数据来源（SQLite 读来源或内存读来源）。 */
  source: RunReadSource;
  /** 监听端口；0 表示由系统分配一个空闲端口（测试用）。 */
  port?: number;
  /** 监听地址；默认只听本机（内网部署时由反向代理对外）。 */
  host?: string;
}

export interface RunningApiServer {
  server: Server;
  /** 实际监听的端口。 */
  port: number;
  /** 实际监听的地址。 */
  host: string;
  /** 基地址（带尾斜杠）。 */
  url: string;
  /** 关服务（测试收尾用）。 */
  close(): Promise<void>;
}

/**
 * 起一个读接口服务。
 *
 * 端口被占用时**直接抛错**，不静默退到别的端口——端口号是运维约定，
 * 悄悄换端口等于让「连不上」变成一个查不出原因的问题。
 */
export async function startApiServer(options: ApiServerOptions): Promise<RunningApiServer> {
  const router = createApiRouter(options.source);
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 0;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${host}:${requestedPort}`}`);
    const query: Record<string, string> = {};
    for (const [key, value] of url.searchParams) query[key] = value;

    const response = router({
      method: req.method ?? 'GET',
      path: url.pathname,
      query,
    });

    res.writeHead(response.status, response.headers);
    // `raw` 响应体原样写出去（导出 CSV 用）；没有就 JSON 序列化。
    res.end(response.raw === undefined ? JSON.stringify(response.body) : response.raw);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : requestedPort;

  return {
    server,
    port,
    host,
    url: `http://${host}:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
