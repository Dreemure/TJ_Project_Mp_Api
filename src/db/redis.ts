/**
 * Redis 访问层（ioredis）。
 *
 * 用途：登出 token 黑名单、热门搜索词计数、微信凭据缓存。每一样都是
 * "Redis 挂了要能降级"的数据，**没有**任何强依赖 Redis 的关键路径。
 *
 * ── 这个文件的核心目标是"连不上时快速失败、绝不挂死" ──
 * 用户明确要求：MySQL/Redis 是 Docker 容器、当前未启动，代码必须在连不上时
 * 给出明确错误而不是挂住请求。ioredis 的**默认**行为恰好相反：
 *   - 断线后命令会进入 offine queue 一直排队（请求挂住直到超时）；
 *   - `maxRetriesPerRequest` 默认 20，一次调用要等 20 轮重连。
 * 所以下面把两个开关都显式关掉/调小。
 *
 * ⚠️ 还有一条必踩的坑：ioredis 实例会 emit `'error'`。**没有 error 监听者时，
 * EventEmitter 会把 'error' 当未捕获异常直接终止进程。** 容器没起来时
 * 每个 worker 都会因为这一条挂掉，表现为"服务起不来但看不出原因"。
 * 所以下面必须挂一个空转的 error 监听。
 */
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { toDependencyError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import type { DependencyHealth } from './mysql.js';

let client: Redis | null = null;

function createClient(): Redis {
  const common = {
    // 不在构造时立刻连接：让 worker 可以先启动 HTTP 监听，
    // 依赖不可用时服务仍然"活着"（/health 会报 degraded），而不是启动失败
    lazyConnect: true,
    connectTimeout: env.mysql.connectTimeoutMs,
    /**
     * ⚠️ 关掉离线队列：这是"快速失败"的关键。
     * 打开时（默认），断线期间发出的命令会排队等待，调用方看到的是**挂住**；
     * 关掉后立刻抛 "Stream isn't writeable and enableOfflineQueue options is false"，
     * 我们能把它翻译成"Redis 暂时不可用"。
     */
    enableOfflineQueue: false,
    /** 单条命令最多重试 1 次，避免一次 HTTP 请求等满 20 轮重连 */
    maxRetriesPerRequest: 1,
    /** 后台重连退避：200ms 起，最长 3s，避免刷屏与 CPU 空转 */
    retryStrategy(times: number) {
      return Math.min(times * 200, 3000);
    },
    reconnectOnError() {
      // 只在只读错误时重连（主从切换场景），其它错误交给上层处理
      return false;
    },
  } as const;

  /**
   * REDIS_URL 优先：云托管 Redis 通常只给一个带密码/TLS 的连接串，
   * 拆成 host/port/password 反而容易漏 TLS 参数。ioredis 的 URL 形态
   * 原生支持 `redis://` 与 `rediss://`。
   */
  const redis = env.redis.url !== ''
    ? new Redis(env.redis.url, common)
    : new Redis({
        ...common,
        host: env.redis.host,
        port: env.redis.port,
        password: env.redis.password === '' ? undefined : env.redis.password,
        db: env.redis.db,
      });

  // 见文件头注释：没有这个监听者，Redis 不可用会直接杀掉进程
  redis.on('error', (err) => {
    // 降级成 debug ：依赖不可用是**预期内**的运维状态，
    // 打到 error 级别会让"容器没启动"这种常见情况淹没真正的业务错误。
    logger.debug('Redis 连接异常', { err: err.message });
  });
  redis.on('connect', () => logger.info('Redis 已连接', { target: redisTarget() }));
  redis.on('end', () => logger.warn('Redis 连接已断开'));

  return redis;
}

export function getRedis(): Redis {
  if (!client) client = createClient();
  return client;
}

/**
 * 启动时使用 INFO 记录 Redis 版本，低于此主版本时输出会话存储兼容性告警。
 * INFO 查询或解析失败只写日志。
 */
const MIN_REDIS_MAJOR = 3;

async function logServerVersion(redis: Redis): Promise<void> {
  let raw: string;
  try {
    raw = await redis.info('server');
  } catch (e) {
    logger.debug('读取 Redis 版本失败（不影响使用）', { err: (e as Error).message });
    return;
  }
  const m = /redis_version:([0-9]+)\.([0-9]+)\.([0-9]+)/.exec(raw);
  if (!m) {
    logger.debug('无法从 INFO 解析 Redis 版本（不影响使用）');
    return;
  }
  const major = Number(m[1]);
  const version = `${m[1]}.${m[2]}.${m[3]}`;

  if (major < MIN_REDIS_MAJOR) {
    // 明确到"会坏哪一块"，否则运维看到版本号也不知道该不该管
    logger.warn('Redis 版本过低，部分会话功能可能不可用', {
      version,
      required: `>= ${MIN_REDIS_MAJOR}.0`,
      impact: 'refresh 轮换与登出吊销依赖 Redis 哈希与 Lua 脚本',
    });
    return;
  }
  logger.info('Redis 版本', { version });
}

/**
 * 主动建立连接（可选）。启动时调用一次，让日志里能立刻看到
 * "Redis 连上了/连不上"，而不是等第一个请求才暴露。
 * 失败**不抛**：Redis 不可用不应阻止服务启动。
 */
export async function initRedis(): Promise<boolean> {
  if (!env.redis.configured) {
    logger.warn('未配置 Redis（REDIS_URL 或 REDIS_HOST/REDIS_PORT），限流/令牌缓存/指标使用进程内存实现', {
      impact: '仅单进程有效；多副本部署会各自计数，必须配置 Redis',
    });
    return false;
  }
  const redis = getRedis();
  try {
    if (redis.status === 'wait') await redis.connect();
    await redis.ping();
    await logServerVersion(redis);
    return true;
  } catch (e) {
    logger.warn('Redis 当前不可用，相关功能将降级', {
      target: redisTarget(),
      reason: e instanceof Error ? e.message : String(e),
    });
    return false;
  }
}

/** 把 ioredis 的各种"连不上"错误统一翻译成依赖错误 */
export function wrapRedisError(e: unknown): Error {
  if (e instanceof Error && e.name === 'AppError') return e;
  const message = e instanceof Error ? e.message : String(e);
  if (/enableOfflineQueue|Stream isn't writeable|Connection is closed|ECONNREFUSED|ETIMEDOUT/i.test(message)) {
    return toDependencyError(e, 'Redis');
  }
  return e instanceof Error ? e : new Error(String(e));
}

/** Redis 是否处于可用（已连接）状态 —— 用于决定要不要走需要 Redis 的分支 */
export function isRedisReady(): boolean {
  return client?.status === 'ready';
}

/**
 * 带"连不上就返回降级值"语义的读取。
 *
 * 为什么需要它：热门搜索词这类**非关键**数据，Redis 挂了应该返回一个
 * 兜底列表而不是 500；token 吊销检查同理（见 auth.service 里 故障时放行 的取舍）。
 * 反之，任何"Redis 不可用就必须显式失败"的新功能，都应该直接用 `getRedis()`，
 * 不要用这个函数 —— 让调用方明确选择语义，而不是被默认值误导。
 */
export async function tryRedis<T>(fn: (redis: Redis) => Promise<T>, fallback: T, onError?: (e: Error) => void): Promise<T> {
  try {
    return await fn(getRedis());
  } catch (e) {
    const wrapped = wrapRedisError(e);
    if (onError) onError(wrapped);
    else logger.debug('Redis 操作降级', { reason: wrapped.message });
    return fallback;
  }
}

export async function pingRedis(): Promise<DependencyHealth> {
  const started = Date.now();
  try {
    const redis = getRedis();
    if (redis.status === 'wait') await redis.connect();
    await redis.ping();
    return { ok: true, latencyMs: Date.now() - started };
  } catch (e) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function closeRedis(): Promise<void> {
  if (!client) return;
  try {
    // quit() 会等命令执行完；连接已断时它会抛错，所以兜一层
    await client.quit();
  } catch {
    client.disconnect();
  } finally {
    client = null;
  }
}

export function redisTarget(): string {
  if (env.redis.url === '') return `${env.redis.host}:${env.redis.port}/${env.redis.db}`;
  try {
    const parsed = new URL(env.redis.url);
    // 连接串里可能带密码，日志/健康检查里只保留脱敏后的地址
    if (parsed.password !== '') parsed.password = '***';
    if (parsed.username !== '') parsed.username = '***';
    return parsed.toString();
  } catch {
    return '(REDIS_URL 已配置，但无法解析)';
  }
}
