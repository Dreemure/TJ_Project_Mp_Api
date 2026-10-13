/**
 * MySQL 访问层：mysql2 连接池 + 极小的参数化查询助手。
 *
 * ── 为什么**存量**不用 ORM（这是用户拍板的决策，这里说明理由以备后人质疑）──
 * ⚠️ **2026-10 修订**：项目负责人已确定「存量手写 SQL 不迁移；**以后新增的持久化代码用
 * Drizzle ORM**」。所以下面的理由解释的是"当初为什么这么写、以及为什么不去重写存量"，
 * **不是**"以后也不要用 ORM"。新增持久化代码请照
 * docs/architecture.md 第 3.5 节（复用本文件的连接池、BIGINT 用 mode:'string'、
 * 迁移仍只走 db/migrations/*.sql、逻辑删除自己带）来写。
 *
 * Java 侧用 MyBatis-Plus，它有三条**隐式约定**：逻辑删除（自动加 `deleted = 0`）、
 * 字段自动填充（create_time/updater）、主键自动生成（雪花）。
 * 在 Node 侧复刻这些约定，只要有一处和 MyBatis-Plus 的版本行为对不上
 * （例如它把 `deleted = 0` 加在 JOIN 的哪一侧、`update_time` 是数据库还是应用赋值），
 * 就会产生"看起来跑了、数据却不对"的问题 —— 而这类问题不报错，最难查。
 * 所以存量代码选择**显式写 SQL**：`deleted = 0` 由人写在每条 SQL 里（见 docs/architecture.md
 * 的"SQL 清单"逐条核对过），字段填充由 SQL 显式赋值。
 *
 * ── 注入防护 ──
 * 所有外部输入**只允许**通过 `?` 占位符传入，由驱动做参数化。
 * 唯一被拼进 SQL 文本的是：
 *   1. 库名 —— 来自 env 且用 DBS 白名单约束（见下）；
 *   2. 分页的 LIMIT/OFFSET —— 先 `Number.isInteger` 校验 + 夹紧到合法区间再拼。
 *      （不用 `LIMIT ?` 的原因见 `paging()` 的注释。）
 * 禁止任何形式的字符串拼接构造 WHERE 子句。
 */
import mysql, { type Pool, type PoolConnection, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import { env } from '../config/env.js';
import { AppError, toDependencyError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

/** 只允许访问这几个库 —— 类型上就是封闭集合，杜绝库名注入 */
export type DbName = 'user' | 'course' | 'learning' | 'trade' | 'pay';

const DBS: Record<DbName, string> = {
  user: env.mysql.database.user,
  course: env.mysql.database.course,
  learning: env.mysql.database.learning,
  trade: env.mysql.database.trade,
  pay: env.mysql.database.pay,
};

/** 运行期再兜一层：万一有人从环境变量塞进了带反引号的库名 */
function physicalDb(name: DbName): string {
  const resolved = DBS[name];
  if (!resolved || !/^[A-Za-z0-9_]+$/.test(resolved)) {
    throw AppError.internal(`数据库名配置非法：${JSON.stringify(resolved)}`);
  }
  return `\`${resolved}\``;
}

const pools = new Map<DbName, Pool>();

function getPool(name: DbName): Pool {
  const existing = pools.get(name);
  if (existing) return existing;

  const pool = mysql.createPool({
    host: env.mysql.host,
    port: env.mysql.port,
    user: env.mysql.user,
    password: env.mysql.password,
    database: DBS[name],
    waitForConnections: true,
    connectionLimit: env.mysql.poolSize,
    maxIdle: env.mysql.poolSize,
    idleTimeout: 60_000,
    queueLimit: 0,
    connectTimeout: env.mysql.connectTimeoutMs,
    charset: 'utf8mb4_general_ci',

    // ── 下面四项都是"不这么设就会静默出错"的开关 ──

    /**
     * BIGINT 一律返回**字符串**。
     * 雪花 id 是 19 位，超过 2^53；默认配置下 mysql2 会把它转成 number 而**丢精度**，
     * 表现为"刚插入的记录按 id 查不到"。字符串出、字符串进，全链路不碰 number。
     */
    supportBigNumbers: true,
    bigNumberStrings: true,

    /**
     * datetime/date 一律返回**原样字符串**。
     * 默认会转成 JS Date，而 Date 在 JSON.stringify 时会转成 UTC ISO
     * （`2024-01-01 10:00:00` → `2024-01-01T02:00:00.000Z`），前端显示的日期会差 8 小时。
     * 本项目所有时间字段都是"库里存什么就显示什么"，不做时区换算。
     */
    dateStrings: true,

    /**
     * 关闭多语句。默认就是 false，显式写出来是为了防止有人为了"方便执行迁移脚本"
     * 把它打开 —— 那会把参数化查询的一条注入路径重新打开。
     */
    multipleStatements: false,

    /** 让连接池里的连接不做 `SET time_zone` 之类的额外往返，行为更可预测 */
    timezone: 'local',
  });

  // ⚠️ 连接池的错误事件必须有监听者。没有的话 mysql2 在某些错误路径上
  // 会以 "Unhandled 'error' event" 的形式直接把进程干掉。
  // mysql2 的 Pool 类型只声明了 'enqueue' 事件，所以这里需要一次显式断言 ——
  // 运行期 Pool 继承自 EventEmitter，'error' 事件是真实存在的。
  (pool as unknown as NodeJS.EventEmitter).on('error', (err: unknown) => {
    logger.error('MySQL 连接池错误', { db: name, err });
  });

  pools.set(name, pool);
  return pool;
}

/**
 * 分页片段。
 *
 * ⚠️ 这里把 LIMIT/OFFSET 拼进 SQL 文本是**刻意的**，不是偷懒：
 * mysql2 的 `execute()` 走预处理协议，传 `LIMIT ?` 时驱动会把参数按字符串发过去，
 * MySQL 会回 `Incorrect arguments to mysqld_stmt_execute` ——
 * 这是 mysql2 的已知坑，报错信息完全指不到真正原因。
 * 安全性由"先强制转整数并夹紧范围"保证，外部无法注入任何字符。
 */
export function paging(pageNo: number, pageSize: number): { limit: number; offset: number } {
  const safePageNo = Number.isInteger(pageNo) && pageNo > 0 ? pageNo : 1;
  const safeSize = Number.isInteger(pageSize) && pageSize > 0 ? Math.min(pageSize, env.business.pageSizeMax) : env.business.pageSizeDefault;
  return { limit: safeSize, offset: (safePageNo - 1) * safeSize };
}

/**
 * 生成 `IN` 子句用的占位符串：`?,?,?`。
 * ⚠️ 不能用 `IN (?)` + 数组 —— 那个展开语法只在 `query()` 里有效，
 * `execute()`（预处理）**不支持**数组展开，会直接报参数个数不匹配。
 */
export function placeholders(count: number): string {
  if (!Number.isInteger(count) || count < 1) {
    throw AppError.internal('placeholders 需要正整数');
  }
  return new Array(count).fill('?').join(',');
}

function wrapError(e: unknown): AppError {
  if (AppError.isAppError(e)) return e;
  const raw = e instanceof Error ? e.message : String(e);
  // 把 SQL 报错也翻译成依赖错误，但原文进日志 —— 里面可能有表名/字段名，不该回给前端
  logger.error('MySQL 执行失败', { err: e });
  if (/ER_NO_SUCH_TABLE|ER_BAD_FIELD_ERROR|ER_PARSE_ERROR/i.test(raw)) {
    // 表/字段不存在属于**代码或迁移问题**，不是依赖抖动，明确区分开
    return AppError.internal('数据访问失败（表结构不匹配），请联系后端确认数据库版本', e);
  }
  return toDependencyError(e, 'MySQL');
}

/**
 * 绑定参数的类型。
 *
 * 刻意收窄成"驱动真的能绑定的类型"而不是 `unknown[]`：
 * 编译期就能挡住"把对象/数组直接当参数传"这类会在运行期变成
 * `[object Object]` 写进库里的错误（那种错不报错，只是数据悄悄坏掉）。
 */
export type SqlParam = string | number | boolean | bigint | Date | Buffer | null | undefined;

/** 查询多行 */
export async function query<T extends RowDataPacket>(
  db: DbName,
  sql: string,
  params: readonly SqlParam[] = []
): Promise<T[]> {
  try {
    const [rows] = await getPool(db).execute<T[]>(sql, params as never[]);
    return rows;
  } catch (e) {
    throw wrapError(e);
  }
}

/** 查询单行，没有则 null（比 `rows[0]` 更不容易踩到 undefined 下标） */
export async function queryOne<T extends RowDataPacket>(
  db: DbName,
  sql: string,
  params: readonly SqlParam[] = []
): Promise<T | null> {
  const rows = await query<T>(db, sql, params);
  return rows.length > 0 ? (rows[0] as T) : null;
}

/** 执行写语句，返回受影响行数等信息 */
export async function execute(
  db: DbName,
  sql: string,
  params: readonly SqlParam[] = []
): Promise<ResultSetHeader> {
  try {
    const [result] = await getPool(db).execute<ResultSetHeader>(sql, params as never[]);
    return result;
  } catch (e) {
    throw wrapError(e);
  }
}

/**
 * 在**同一连接**上跑一个事务。
 *
 * 为什么必须提供这个助手：`pool.query()` 每次可能取到不同连接，
 * 想"先 SELECT 再 UPDATE 再 INSERT"保持一致性，必须自己拿一条连接并
 * BEGIN/COMMIT/ROLLBACK。下单流程（写 order + order_detail + 可能的库存判断）
 * 就依赖它 —— 用池上的自动提交会出现"订单写了、明细没写"的半成品数据。
 */
export async function transaction<T>(db: DbName, fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
  let conn: PoolConnection;
  try {
    conn = await getPool(db).getConnection();
  } catch (e) {
    throw wrapError(e);
  }
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (e) {
    try {
      await conn.rollback();
    } catch (rollbackError) {
      // 回滚都失败通常意味着连接已断，记日志即可，不要把原始错误盖掉
      logger.error('事务回滚失败', { db, err: rollbackError });
    }
    throw wrapError(e);
  } finally {
    conn.release();
  }
}

export interface DependencyHealth {
  ok: boolean;
  latencyMs: number;
  error?: string;
}

/**
 * 健康检查：只做最轻的 `SELECT 1`，且带短超时。
 *
 * ⚠️ 不要在这里跑 `SHOW TABLES` 之类：健康检查会被探针高频调用，
 * 顺带做的任何"顺手检查"都会变成数据库的固定负载。
 */
export async function pingMysql(db: DbName = 'course'): Promise<DependencyHealth> {
  const started = Date.now();
  try {
    await getPool(db).query('SELECT 1 AS ok');
    return { ok: true, latencyMs: Date.now() - started };
  } catch (e) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/** 优雅关闭时释放连接池，避免 worker 退出后 MySQL 侧留着半开连接 */
export async function closeMysql(): Promise<void> {
  const closing = [...pools.entries()].map(async ([name, pool]) => {
    try {
      await pool.end();
    } catch (e) {
      logger.warn('关闭 MySQL 连接池失败', { db: name, err: e });
    }
  });
  pools.clear();
  await Promise.all(closing);
}

/** 仅供启动日志展示：当前进程连的是哪个地址 */
export function mysqlTarget(): string {
  return `${env.mysql.user}@${env.mysql.host}:${env.mysql.port}`;
}
