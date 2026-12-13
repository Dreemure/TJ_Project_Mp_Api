/**
 * 健康报告和 Kubernetes 探针。
 * `/health` 通过响应体区分依赖正常、账号表检查失败和关键依赖不可用。
 * `/health/live` 只检查进程能否响应。MySQL、Redis 或 Java 网关不可用时，
 * `/health/ready` 返回 503，供负载均衡停止向实例转发流量。
 */
import { Elysia, t } from 'elysia';
import { env } from '../config/env.js';
import { pingMysql, type DependencyHealth } from '../db/mysql.js';
import { pingRedis, redisTarget } from '../db/redis.js';
import { contextPlugin } from '../middleware/context.js';
import { describeRateLimit } from '../middleware/ratelimit.js';
import { checkAccountTable } from '../services/auth.service.js';
import { payReadiness } from '../bff/pay.js';
import { searchBackend } from '../bff/search.js';
import { gatewayReadiness } from '../services/gateway.service.js';
import { gatewayDpopKeySource } from '../services/gateway-token.service.js';
import { snowflakeIdentity } from '../utils/snowflake.js';
import { isWxConfigured } from '../config/env.js';

/** 进程启动时刻，用来算 uptime。放在模块顶层 = 该 worker 被 fork 出来的时间 */
const startedAt = Date.now();

interface HealthReport {
  status: 'ok' | 'degraded' | 'down';
  /** 处理这个请求的 worker 进程 pid —— cluster 多进程验证就是看这个字段不只一个值 */
  pid: number;
  workerIndex: string | null;
  uptimeSeconds: number;
  node: string;
  portSharing: string;
  checks: {
    mysql: DependencyHealth;
    redis: DependencyHealth;
    gateway: { ok: boolean; url: string; error?: string };
    /** 我们自己的表是否已建好（迁移跑了没） */
    migrations: { ok: boolean; error?: string };
  };
  features: {
    wxLogin: boolean;
    wxPay: { configured: boolean; missing: string[]; signType: string; notifyUrlConfigured: boolean };
    search: ReturnType<typeof searchBackend>;
    /**
     * 限流当前**实际生效**的配置。
     * 为什么放进 /health 而不是只在启动日志里打一遍：
     * 启动日志是多进程各打一份、还会被后续日志淹没；
     * 而"限流到底开着没有、阈值多少、Redis 挂了会不会放行"是排障时
     * 第一个要看的东西（收到 429 的用户报障时，运维需要一个能直接查的入口）。
     */
    rateLimit: ReturnType<typeof describeRateLimit>;
    /** ephemeral = 每个进程临时 DPoP 密钥（多副本令牌缓存不共享）；shared = 共用挂载私钥 */
    dpopKey: 'ephemeral' | 'shared';
    /** token TTL（秒）—— 排查"为什么这么快就掉线"时要看它 */
    token: { accessExpireSeconds: number; refreshExpireSeconds: number };
  };
  snowflake: ReturnType<typeof snowflakeIdentity>;
}

async function buildReport(): Promise<HealthReport> {
  // 并发检查依赖，避免各自的超时叠加。
  const [mysql, redis, migrations, gateway] = await Promise.all([
    pingMysql('user'),
    pingRedis(),
    checkAccountTable(),
    gatewayReadiness(),
  ]);

  // BFF 自身仍依赖 MySQL(账号/迁移)、Redis(会话/限流) 与 Java 网关。
  const criticalDown = !mysql.ok || !redis.ok || !gateway.ok;
  // 关键依赖可用但账号表检查失败时，报告 degraded。
  const degraded = !migrations.ok;

  return {
    status: criticalDown ? 'down' : degraded ? 'degraded' : 'ok',
    pid: process.pid,
    workerIndex: process.env.MP_WORKER_INDEX ?? null,
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    node: process.version,
    portSharing: process.env.MP_ACTIVE_PORT_SHARING ?? env.portSharing,
    checks: { mysql, redis, gateway, migrations },
    features: {
      wxLogin: isWxConfigured(),
      wxPay: payReadiness(),
      search: searchBackend(),
      rateLimit: describeRateLimit(),
      dpopKey: gatewayDpopKeySource(),
      token: {
        accessExpireSeconds: env.auth.expireSeconds,
        refreshExpireSeconds: env.auth.refreshExpireSeconds,
      },
    },
    snowflake: snowflakeIdentity(),
  };
}

/**
 * ⚠️ 每个路由模块都必须自己 `.use(contextPlugin)`。
 * Elysia 的类型是**沿着 `.use()` 向下流**的：父实例上挂的 derive
 * 不会自动出现在"已经构建好的插件"的路由里。少了这一行，
 * handler 里的 `reply` 会退化成 unknown（编译期报错），运行期也拿不到。
 * contextPlugin 是具名插件，被多处 use 只会注册一次，不会重复执行。
 */
export const healthRoutes = new Elysia({ tags: ['运维'] })
  .use(contextPlugin)
  .get(
    '/health',
    async ({ reply }) => reply(await buildReport()),
    { detail: { summary: '健康检查（含 db/redis 连通性，返回处理请求的 worker pid）' } }
  )
  /**
   * 轻量存活探针：只证明"进程还在事件循环里"。
   * 与 /health 分开的意义：liveness 探针不该因为依赖抖动而重启容器 ——
   * 这是 K8s 里最常见的配置错误之一，所以这里提供一个**不碰任何依赖**的端点。
   */
  .get('/health/live', ({ reply }) => reply({ alive: true, pid: process.pid }), {
    detail: { summary: '存活探针（不检查依赖，供 livenessProbe 使用）' },
  })
  /**
   * 就绪探针：依赖不可用时返回 503，让负载均衡把流量摘走。
   * 与 /health 的区别正在于**状态码**：这个端点是专门给 LB 用的，
   * 需要机器可读的"能收流量/不能收流量"。
   */
  .get(
    '/health/ready',
    async ({ set, reply }) => {
      const [mysql, redis, gateway] = await Promise.all([
        pingMysql('user'),
        pingRedis(),
        gatewayReadiness(),
      ]);
      if (!mysql.ok || !redis.ok || !gateway.ok) {
        set.status = 503;
        // 信封的 code 必须跟着状态码走：HTTP 503 + code:200 会让
        // "只看 body 不看状态码"的探针误判成健康（实测踩过）。
        return reply(
          {
            ready: false,
            pid: process.pid,
            mysql: mysql.ok,
            redis: redis.ok,
            gateway: gateway.ok,
          },
          503,
          '依赖不可用，实例未就绪',
        );
      }
      return reply({ ready: true, pid: process.pid });
    },
    { detail: { summary: '就绪探针（依赖不可用返回 503，供 readinessProbe 使用）' } }
  )
  .get('/version', ({ reply }) => reply({ name: 'tj-mp-server', pid: process.pid, node: process.version, env: env.nodeEnv }), {
    detail: { summary: '版本与进程信息' },
  });

/** 供其它地方复用的探针查询参数 schema（预留：将来支持 ?deep=1 做更深的检查） */
export const healthQuerySchema = t.Object({ deep: t.Optional(t.Boolean({ default: false })) });
