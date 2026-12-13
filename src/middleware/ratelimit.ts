/**
 * 限流（HTTP 429 + `Retry-After`）。
 *
 * ── 三条设计前提，每一条都决定了实现形态 ──
 *
 * 1. **计数默认必须走 Redis，不能用进程内存。**
 *    本服务是 cluster 多进程（默认 min(核数, 8) 个 worker）。
 *    进程内存里的计数器是"每个 worker 各限一份"，实际阈值会被静默放大成
 *    `阈值 × worker 数` —— 这类 bug 在单进程调试时**完全看不出来**，
 *    上线后等于没有限流。所以只要配置了 Redis，一个内存计数器都不用。
 *    只有在**完全没配 Redis**（本地开发）时才退回内存实现，并打一条 warn。
 *
 * 2. **三个维度：按 IP、按账号、按业务用户。**
 *    只按 IP：一个 NAT 出口（学校/公司）后面的正常用户会互相挤掉配额；
 *    只按账号：攻击者用一个 IP 打一万个账号完全不受限。
 *    账号之外再加业务用户（JWT 的 uid）：同一个自然人的多个账号会被分别计数，
 *    只有用户维度能看见"同一个人"的总量。
 *    ⚠️ 登录类接口**没有账号/用户维度** —— 登录前根本不知道是谁，
 *    这是身份问题不是遗漏（详见下面 CLASS_RULES 的注释）。
 *
 * 3. **Redis 故障按接口分级处理。**
 *    限流是**保护措施**，不是鉴权：它挡的是"用得太快"，不是"没有资格"。
 *    Redis 抖动时把所有请求拒掉，等于让一次缓存故障升级成整站不可用 ——
 *    攻击者甚至不需要攻击，随便一次 Redis 主从切换就能把服务打下线。
 *    普通读接口在 Redis 故障时允许放行。登录、刷新令牌和写接口直接返回 **503**，
 *    避免认证与高成本操作在故障窗口失去保护。`RATE_LIMIT_FAIL_MODE=closed` 可让读接口也返回 503。
 *    此时返回 **503**（不是 429）——
 *    调用方并没有发得太快，是服务端无法判断，用 503 才是诚实的。
 *
 * ── 算法的选择：固定窗口（fixed window）──
 * 用 `INCR` + 首次 `EXPIRE` 实现，一段 Lua 保证原子。相比滑动窗口/令牌桶：
 *   · 代价低：每请求 1 次 Redis 往返（登录类 2 次：分钟窗 + 小时窗）；
 *   · 语义够用：我们防的是"批量刷接口"和"暴力试登录"，
 *     固定窗口最坏情况是跨边界时放行到 `2×阈值`（例如 59 秒打满 + 01 秒再打满）。
 *     这个偏差对本项目的威胁模型无害，不值得为它引入令牌桶的复杂度。
 *   · 天然可解释：`Retry-After` = 当前窗口剩余 TTL，一个字都不用猜。
 *
 * ── 豁免：探针接口 ──
 * `/health*` 与 `/version` 不计数。它们是编排系统的探针（K8s 每几秒一次），
 * 给探针限流会制造"实例明明健康却被摘掉"的假故障。
 * 豁免的代价是探针接口可以被用来探测服务存活 —— 它本来就是这个用途，不算泄露。
 */
import { Elysia } from 'elysia';
import { env } from '../config/env.js';
import {
  getCoordinationStore,
  type CoordinationStore,
} from '../db/coordination.js';
import { isRedisReady } from '../db/redis.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { clientIpOf, UNKNOWN_IP } from '../utils/client-ip.js';
import { extractBearer, verifyToken } from '../utils/jwt.js';

export type RateLimitClass = 'captcha' | 'login' | 'refresh' | 'read' | 'write';

interface WindowRule {
  /** 窗口长度（秒） */
  seconds: number;
  limit: number;
  /** 写进 X-RateLimit-Rule，便于排查"是哪条规则拦的" */
  label: string;
}

interface ClassRule {
  ip: WindowRule[];
  account: WindowRule[];
  /** 按业务用户（JWT 的 uid）的固定窗口；登录/刷新类为空（认证前没有可信身份） */
  user: WindowRule[];
}

/**
 * 各档位的阈值。数字来自 `.env`，理由写在 `.env.example`；
 * 这里只说明**为什么分档**：
 *   · captcha —— 未登录可访问、每次生成都要写 Redis + 画 PNG，按 IP 单独限；
 *   · login   —— 未认证入口，可被用来暴力试 code / 撞库，最严；
 *   · refresh —— 正常客户端 30 分钟才用一次，任何高频都必属异常，很严；
 *   · read    —— 首页一次要打 4~6 个接口，浏览行为天然高频，最宽；
 *   · write   —— 用户主动动作（下单/上报进度），量级小但**代价大**，中等。
 */
function classRules(): Record<RateLimitClass, ClassRule> {
  const { captcha, login, refresh, read, write } = env.ratelimit;
  return {
    /**
     * 图形验证码：未登录可访问，生成 PNG + 写 Redis，必须按 IP 限流。
     * 10/分钟 与登录档一致：正常用户一分钟不会点十次，攻击者却可以拿它
     * 刷 Redis 写入和 CPU（画图）；不限制等于给了一个免费资源放大器。
     */
    captcha: {
      ip: [{ seconds: 60, limit: captcha.perMinute, label: 'captcha/1m' }],
      account: [],
      user: [],
    },
    login: {
      // ⚠️ 账号维度为空：登录请求里没有可信的身份标识（code 是一次性的、手机号还没换到），
      // 能用的只有 IP。这不是偷懒，是这个接口在**认证之前**的固有约束。
      ip: [
        { seconds: 60, limit: login.perMinute, label: 'login/1m' },
        { seconds: 3600, limit: login.perHour, label: 'login/1h' },
      ],
      account: [],
      user: [],
    },
    refresh: {
      // 同理：refresh 请求带的是一次性 refresh token，解析它要额外的 Redis 往返，
      // 而"一次性 + 重放吊销整条链"本身就已经是比限流更强的约束。
      ip: [
        { seconds: 60, limit: refresh.perMinute, label: 'refresh/1m' },
        { seconds: 3600, limit: refresh.perHour, label: 'refresh/1h' },
      ],
      account: [],
      user: [],
    },
    read: {
      ip: [{ seconds: 60, limit: read.perMinute, label: 'read/1m' }],
      account: [{ seconds: 60, limit: read.perMinute, label: 'read-acct/1m' }],
      user: [{ seconds: 60, limit: env.ratelimit.user.perMinute, label: 'read-user/1m' }],
    },
    write: {
      ip: [{ seconds: 60, limit: write.perMinute, label: 'write/1m' }],
      account: [{ seconds: 60, limit: write.perMinute, label: 'write-acct/1m' }],
      user: [{ seconds: 60, limit: env.ratelimit.user.perMinute, label: 'write-user/1m' }],
    },
  };
}

/**
 * 探针/元信息接口：豁免限流（见文件头"豁免"一节）。
 * `/metrics` 同样是运维面端点：Prometheus 抓取不该消耗用户配额，
 * 它被限流还会让监控在流量高峰时瞎掉。
 */
const EXEMPT_PREFIXES = ['/health', '/version', '/metrics'];

/** 登录类接口：严档。**必须精确匹配**，不能用前缀 —— 否则 `/api/auth/me` 也会被算成登录 */
const LOGIN_PATHS = new Set(['/api/auth/wx-login', '/api/auth/phone-login']);
const REFRESH_PATHS = new Set(['/api/auth/refresh']);
/** 验证码：未登录可访问、有生成成本，单独一档 */
const CAPTCHA_PATHS = new Set(['/api/auth/captcha']);

function normalizePath(pathname: string): string {
  // strictPath: false 让 `/x` 与 `/x/` 是同一个路由，计数也必须归并到同一个键
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

/** 路由 -> 限流档位；null 表示豁免。导出仅供单测直接断言分类结果。 */
export function classifyRateLimit(method: string, pathname: string): RateLimitClass | null {
  const path = normalizePath(pathname);
  if (EXEMPT_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) return null;
  if (CAPTCHA_PATHS.has(path)) return 'captcha';
  if (LOGIN_PATHS.has(path)) return 'login';
  if (REFRESH_PATHS.has(path)) return 'refresh';
  return method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? 'read' : 'write';
}

/**
 * 计数存储。默认走 `getCoordinationStore()`：
 *   - 配了 Redis → Redis（Lua 原子的 INCR + 首次 EXPIRE）；
 *   - 没配 Redis → 进程内存（**仅单进程有效**，本地开发用）。
 *
 * ⚠️ 配了 Redis 但 Redis 不可用时**不会**退回内存：那会把"每 IP 10 次/分钟"
 * 静默放大成"每 worker 10 次/分钟"，正是这次审计要修的问题。此时按
 * `RATE_LIMIT_FAIL_MODE` 返回 503 或（读接口）放行。
 */
let storeOverride: CoordinationStore | null = null;

/** 仅供单测注入内存/假 Redis，避免测试依赖真实 Redis */
export function setRateLimitStoreForTest(store: CoordinationStore | null): void {
  storeOverride = store;
}

function rateLimitStore(): CoordinationStore {
  return storeOverride ?? getCoordinationStore();
}

/** 键名：`mp:rl:<档位>:<窗口>:<维度>:<主体>` —— 维度写进键里，便于线上按维度排查 */
function counterKey(cls: RateLimitClass, rule: WindowRule, subject: string): string {
  return `mp:rl:${cls}:${rule.seconds}:${subject}`;
}

/** 降级日志只在每个 worker 打一次：Redis 挂掉时每请求一行会把日志刷爆，反而丢掉真正的信息 */
let degradedLogged = false;

function applyFailurePolicy(reason: string, subject: string, cls: RateLimitClass): void {
  if (env.ratelimit.failMode === 'closed' || cls !== 'read') {
    const policy = env.ratelimit.failMode === 'closed'
      ? 'RATE_LIMIT_FAIL_MODE=closed，宁可拒绝也不放行'
      : '认证/刷新/写接口在故障窗口按失败即拒绝处理';
    throw AppError.rateLimitUnavailable(
      `限流计数暂时不可用（${policy}），请稍后重试`,
    );
  }
  if (!degradedLogged) {
    degradedLogged = true;
    logger.warn('Redis 不可用，读接口限流降级为放行（故障时放行）；认证与写接口仍拒绝', {
      reason,
      subject,
      class: cls,
      failMode: env.ratelimit.failMode,
      hint: '认证、刷新和写接口在 Redis 故障时返回 503，读接口默认放行',
    });
  } else {
    logger.debug('限流降级放行', { reason, subject });
  }
}

/**
 * 对某一维度执行该档位的全部窗口规则。
 *
 * @returns 触发限流时返回 `{ retryAfter, rule }`，否则 null
 */
async function enforceDimension(
  store: CoordinationStore,
  cls: RateLimitClass,
  dimension: 'ip' | 'account' | 'user',
  subject: string,
  rules: WindowRule[]
): Promise<{ retryAfter: number; limit: number; rule: string } | null> {
  let blocked: { retryAfter: number; limit: number; rule: string } | null = null;

  for (const rule of rules) {
    const { count, ttl } = await store.consume(counterKey(cls, rule, subject), rule.seconds);
    if (count > rule.limit) {
      // 多个窗口同时超限时取**最大**的 TTL：客户端要等到最严的那条也放行才有意义
      const retryAfter = Math.max(1, ttl);
      if (!blocked || retryAfter > blocked.retryAfter) {
        blocked = { retryAfter, limit: rule.limit, rule: `${rule.label}:${dimension}` };
      }
    }
  }

  return blocked;
}

/**
 * 限流主逻辑。抛出 429（附带 `Retry-After`）或放行。
 *
 * 维度顺序：**先 IP，再账号，最后业务用户**。IP 先拦的话，一个被限流的来源
 * 不会顺带把目标账号的配额也烧掉（否则攻击者可以用"打到限流"
 * 的方式帮受害者锁死账号 —— 那是一种廉价的拒绝服务）。
 * 用户维度放最后：它覆盖的请求范围最大（一个用户可能有多台设备），
 * 让前两个更精确的维度先决定要不要拦。
 */
export async function enforceRateLimit(request: Request): Promise<void> {
  if (!env.ratelimit.enabled) return;

  const url = new URL(request.url);
  const cls = classifyRateLimit(request.method, url.pathname);
  if (cls === null) return;

  const rules = classRules()[cls];
  const ip = clientIpOf(request);
  const ipSubject = `ip:${ip}`;
  const store = rateLimitStore();

  // 配了 Redis 但连接未就绪：按失败策略处理。没配 Redis 时 store 是内存实现，
  // 不走这一分支（本地开发不需要 Redis 也能用限流）。
  if (store.mode === 'redis' && !isRedisReady()) {
    applyFailurePolicy('redis-not-ready', ipSubject, cls);
    return;
  }

  try {
    const ipBlocked = await enforceDimension(store, cls, 'ip', ipSubject, rules.ip);
    if (ipBlocked) {
      logger.warn('触发限流', {
        scope: 'ip',
        subject: ip,
        class: cls,
        rule: ipBlocked.rule,
        retryAfter: ipBlocked.retryAfter,
        path: url.pathname,
        method: request.method,
      });
      throw AppError.tooManyRequests(
        `请求过于频繁，请 ${ipBlocked.retryAfter} 秒后再试`,
        ipBlocked.retryAfter,
        { limit: ipBlocked.limit, scope: 'ip', rule: ipBlocked.rule }
      );
    }

    // 身份维度：只有**验签通过**的 token 才参与计数。
    // 用伪造/过期 token 里的 sub/uid 来计数是错的 —— 那等于让任何人
    // 用别人的账号 id 去消耗别人的配额（借刀杀人式的拒绝服务）。
    // 一次请求只验一次签，账号与业务用户两个维度共用同一份载荷。
    if (rules.account.length > 0 || rules.user.length > 0) {
      const claims = verifiedClaimsOf(request);
      if (claims !== null) {
        if (rules.account.length > 0) {
          const accountBlocked = await enforceDimension(
            store,
            cls,
            'account',
            `acct:${claims.accountId}`,
            rules.account
          );
          if (accountBlocked) {
            logger.warn('触发限流', {
              scope: 'account',
              accountId: claims.accountId,
              subject: ip,
              class: cls,
              rule: accountBlocked.rule,
              retryAfter: accountBlocked.retryAfter,
              path: url.pathname,
              method: request.method,
            });
            throw AppError.tooManyRequests(
              `操作过于频繁，请 ${accountBlocked.retryAfter} 秒后再试`,
              accountBlocked.retryAfter,
              { limit: accountBlocked.limit, scope: 'account', rule: accountBlocked.rule }
            );
          }
        }

        if (rules.user.length > 0 && claims.userId !== null) {
          const userBlocked = await enforceDimension(store, cls, 'user', `user:${claims.userId}`, rules.user);
          if (userBlocked) {
            logger.warn('触发限流', {
              scope: 'user',
              userId: claims.userId,
              subject: ip,
              class: cls,
              rule: userBlocked.rule,
              retryAfter: userBlocked.retryAfter,
              path: url.pathname,
              method: request.method,
            });
            throw AppError.tooManyRequests(
              `操作过于频繁，请 ${userBlocked.retryAfter} 秒后再试`,
              userBlocked.retryAfter,
              { limit: userBlocked.limit, scope: 'user', rule: userBlocked.rule }
            );
          }
        }
      }
    }
  } catch (e) {
    if (AppError.isAppError(e)) throw e; // 上面那两个 429/503 不能被当成"Redis 故障"
    applyFailurePolicy(e instanceof Error ? e.message : String(e), ipSubject, cls);
  }
}

interface VerifiedClaims {
  /** 账号 id（JWT 的 sub） */
  accountId: string;
  /** 业务用户 id（JWT 的 uid）；早期 token 可能没有，缺失时跳过用户维度 */
  userId: string | null;
}

/**
 * 从 Authorization 头里取出**已验签**的身份；任何一步不通过都返回 null。
 *
 * 账号（sub）与业务用户（uid）共用一次验签：HMAC 校验比两次 Redis 往返便宜，
 * 但也没有必要为每个维度重复算一遍。
 */
function verifiedClaimsOf(request: Request): VerifiedClaims | null {
  const token = extractBearer(request.headers.get('authorization'));
  if (!token) return null;
  try {
    const payload = verifyToken(token);
    const accountId = typeof payload.sub === 'string' && payload.sub !== '' ? payload.sub : null;
    if (accountId === null) return null;
    const userId = typeof payload.uid === 'string' && payload.uid !== '' ? payload.uid : null;
    return { accountId, userId };
  } catch {
    // 过期/伪造的 token 不参与计数：它本来就会被 authGuard 拒掉
    return null;
  }
}

/**
 * 限流插件。
 *
 * ⚠️ 用 `derive({ as: 'global' })` 而不是在 `app.ts` 上挂一个局部钩子：
 * 路由分散在 8 个模块里，每个模块都是**已经构建好的插件**，
 * 局部钩子不会作用到它们（这是本项目在 onError 上踩过的同一个坑，
 * 见 middleware/errors.ts 的注释）。
 * 声明成 global 后钩子被提升到根实例，对**所有**路由生效 ——
 * 限流最怕的就是"漏了某几个路由"，而那正是局部注册会给出的结果。
 *
 * 放在 `derive` 阶段的意义：它在**任何业务 handler 之前**执行，
 * 被限流的请求不会碰到数据库、不会算签名、不会进业务逻辑 ——
 * 限流的意义正在于"在花钱之前把请求拦住"。
 */
export const rateLimitPlugin = new Elysia({ name: 'mp/rate-limit' }).derive(
  { as: 'global' },
  async ({ request }) => {
    await enforceRateLimit(request);
    return {};
  }
);

/** 供 /health 与启动日志如实汇报当前生效的限流配置 */
export function describeRateLimit(): Record<string, unknown> {
  if (!env.ratelimit.enabled) return { enabled: false };
  return {
    enabled: true,
    failMode: env.ratelimit.failMode,
    trustProxy: env.ratelimit.trustProxy,
    /** redis = 多副本共享计数；memory = 未配置 Redis 的单进程降级 */
    store: rateLimitStore().mode,
    captcha: `${env.ratelimit.captcha.perMinute}/min（按 IP）`,
    login: `${env.ratelimit.login.perMinute}/min, ${env.ratelimit.login.perHour}/h（按 IP）`,
    refresh: `${env.ratelimit.refresh.perMinute}/min, ${env.ratelimit.refresh.perHour}/h（按 IP）`,
    read: `${env.ratelimit.read.perMinute}/min（按 IP 与账号各一份）+ ${env.ratelimit.user.perMinute}/min（按用户）`,
    write: `${env.ratelimit.write.perMinute}/min（按 IP 与账号各一份）+ ${env.ratelimit.user.perMinute}/min（按用户）`,
    user: `${env.ratelimit.user.perMinute}/min（按业务用户 uid，读写共用；登录/刷新不参与）`,
    note: 'captcha/login/refresh 只按 IP（认证前没有可信账号）；探针 /health、/version、/metrics 豁免',
  };
}

export { UNKNOWN_IP };
