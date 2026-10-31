/**
 * 健康检查。
 *
 * ── 设计目标：一眼区分"服务挂了"和"依赖挂了" ──
 * 这是用户明确提出的要求。做法是把结论分成三层，且**永远返回 200 以外的判断信息**：
 *
 *   · `status: "ok"`        —— 服务与全部依赖都正常
 *   · `status: "degraded"`  —— **服务本身活着**（能接受请求、能返回这个 JSON），
 *                              但有依赖不可用（MySQL / Redis / 迁移未执行）
 *   · `status: "down"`      —— 关键依赖（MySQL）完全不可用，业务接口基本都不能用了
 *
 * 关键点：health 接口自己永远返回 HTTP 200（除非进程真的没起来）。
 * 为什么不用 503 表示退化：K8s/负载均衡/监控探针看到 5xx 通常会直接重启或摘掉实例，
 * 而"Redis 连不上"重启进程没有任何用（问题在 Redis 侧），
 * 反而会把一个还能提供大部分功能的实例打掉。所以**状态码交给探针配置去判断，
 * 我们只把事实说清楚**。真正需要"摘流量"的场景（MySQL 全挂）已由 status=down 表达。
 *
 * ⚠️ `/health` 不查 `mp_account` 表之外的东西，也不做写操作 ——
 * 探针会高频调用，健康检查自己不能成为负载。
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
    /** token TTL（秒）—— 排查"为什么这么快就掉线"时要看它 */
    token: { accessExpireSeconds: number; refreshExpireSeconds: number };
  };
  snowflake: ReturnType<typeof snowflakeIdentity>;
}

async function buildReport(): Promise<HealthReport> {
  // 三个检查并发跑：串行的话 MySQL 连接超时 3s + Redis 3s = 6s，
  // 探针的超时时间通常比这还短，会误判成"服务挂了"
  const [mysql, redis, migrations, gateway] = await Promise.all([
    pingMysql('user'),
    pingRedis(),
    checkAccountTable(),
    gatewayReadiness(),
  ]);

  // BFF 自身仍依赖 MySQL(账号/迁移)、Redis(会话/限流) 与 Java 网关。
  const criticalDown = !mysql.ok || !redis.ok || !gateway.ok;
  // Redis 与"迁移未跑"属于退化：服务能响应，部分功能不可用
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
