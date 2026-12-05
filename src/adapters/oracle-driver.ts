/**
 * 真实 Oracle 驱动（`oracledb` 薄模式，不依赖 Oracle 客户端库）。
 *
 * 这一层**只负责连上库**：连接参数、连接超时、字符集都是显式传下去的。
 * 取数纪律（列探测、失败分类、降级、挂起与指名）全在 `his-db.ts` 里——
 * 驱动不做业务判断，业务判断也不写在驱动里。
 *
 * 为什么用薄模式：厚模式要在机器上装 Oracle Instant Client，院内信息科的
 * 服务器上常常没有；薄模式是纯 JS 走 TCP，pip / npm 装上就能连。
 *
 * 驱动是**可选依赖**（`optionalDependencies`）：装不上时产品照样起得来，
 * 只是院内侧取数会以固定错误码 `his_driver_unavailable` 明确报出来，
 * 而不是启动时崩掉。
 */
import {
  HIS_DB_ERROR_CODES,
  HisDbError,
  type HisDriver,
  type HisDriverConnectOptions,
  type HisDriverQuery,
} from './his-db.ts';

/** `oracledb` 的最小形状（只用到本驱动需要的几个成员）。 */
interface OracleDbLike {
  thin?: boolean;
  OUT_FORMAT_OBJECT: number;
  getConnection(options: Record<string, unknown>): Promise<OracleConnectionLike>;
}

interface OracleConnectionLike {
  execute(
    sql: string,
    binds?: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<{
    rows: Record<string, unknown>[];
    metaData: { name: string }[];
  }>;
  close(): Promise<void>;
}

/**
 * 构造真实 Oracle 驱动。
 *
 * 驱动不可用（未安装 `oracledb`）时抛固定错误码 `his_driver_unavailable`，
 * 并**指名 npm 包名**——信息科照着这条就能装上，不用猜是哪一层的问题。
 */
export async function createOracleDriver(): Promise<HisDriver> {
  let oracledb: OracleDbLike;
  try {
    const loaded = (await import('oracledb')) as unknown as { default?: OracleDbLike } & OracleDbLike;
    oracledb = (loaded.default ?? loaded) as OracleDbLike;
  } catch (err) {
    throw new HisDbError(
      HIS_DB_ERROR_CODES.driverUnavailable,
      `Oracle 客户端驱动不可用：未安装 npm 包 oracledb（安装命令：npm install oracledb）——` +
        `原始错误：${err instanceof Error ? err.message : String(err)}`,
      { package: 'oracledb' },
    );
  }

  let connection: OracleConnectionLike | null = null;

  return {
    async connect(options: HisDriverConnectOptions): Promise<void> {
      // 薄模式的连接超时单位是**毫秒**，厚模式是秒——写错一个数量级，
      // 「3 秒超时」会变成 3 毫秒（本院网络稍慢就全判超时）或 3000 秒
      // （超时形同虚设）。这里按驱动实际模式换算，不猜。
      const timeout = oracledb.thin
        ? options.timeout_ms
        : Math.max(1, Math.ceil(options.timeout_ms / 1000));
      connection = await oracledb.getConnection({
        user: options.user,
        password: options.password,
        connectString: options.connect_string,
        connectionTimeout: timeout,
      });
    },

    async query(sql: string, binds?: Record<string, unknown>): Promise<HisDriverQuery> {
      if (!connection) {
        throw new HisDbError(
          HIS_DB_ERROR_CODES.sourceUnreachable,
          'Oracle 连接尚未建立就发起了查询',
          { phase: 'query' },
        );
      }
      const result = await connection.execute(sql, binds, {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
      });
      const columns = (result.metaData ?? []).map((meta) => String(meta.name));
      const rows = (result.rows ?? []).map((row) => ({ ...row }));
      return { columns, rows };
    },

    async close(): Promise<void> {
      if (!connection) return;
      const current = connection;
      connection = null;
      await current.close();
    },
  };
}
