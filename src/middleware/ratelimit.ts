/**
 * 限流（HTTP 429 + `Retry-After`）。
 *
 * ── 三条设计前提，每一条都决定了实现形态 ──
 *
 * 1. **计数必须走 Redis，不能用进程内存。**
 *    本服务是 cluster 多进程（默认 min(核数, 8) 个 worker）。
 *    进程内存里的计数器是"每个 worker 各限一份"，实际阈值会被静默放大成
 *    `阈值 × worker 数` —— 这类 bug 在单进程调试时**完全看不出来**，
 *    上线后等于没有限流。所以这里一个内存计数器都没有。
 *
 * 2. **两个维度：按 IP 与按账号。**
 *    只按 IP：一个 NAT 出口（学校/公司）后面的正常用户会互相挤掉配额；
 *    只按账号：攻击者用一个 IP 打一万个账号完全不受限。
 *    两个一起用才既有"防单点刷"也有"防撞库"。
 *    ⚠️ 登录类接口**没有账号维度** —— 登录前根本不知道是谁，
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
import { getRedis, isRedisReady } from '../db/redis.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { clientIpOf, UNKNOWN_IP } from '../utils/client-ip.js';
import { extractBearer, verifyToken } from '../utils/jwt.js';

export type RateLimitClass = 'login' | 'refresh' | 'read' | 'write';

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
}

/**
 * 各档位的阈值。数字来自 `.env`，理由写在 `.env.example`；
 * 这里只说明**为什么分档**：
 *   · login   —— 未认证入口，可被用来暴力试 code / 撞库，最严；
 *   · refresh —— 正常客户端 30 分钟才用一次，任何高频都必属异常，很严；
 *   · read    —— 首页一次要打 4~6 个接口，浏览行为天然高频，最宽；
 *   · write   —— 用户主动动作（下单/上报进度），量级小但**代价大**，中等。
 */
function classRules(): Record<RateLimitClass, ClassRule> {
  const { login, refresh, read, write } = env.ratelimit;
  return {
    login: {
      // ⚠️ 账号维度为空：登录请求里没有可信的身份标识（code 是一次性的、手机号还没换到），
      // 能用的只有 IP。这不是偷懒，是这个接口在**认证之前**的固有约束。
      ip: [
        { seconds: 60, limit: login.perMinute, label: 'login/1m' },
        { seconds: 3600, limit: login.perHour, label: 'login/1h' },
      ],
      account: [],
    },
    refresh: {
      // 同理：refresh 请求带的是一次性 refresh token，解析它要额外的 Redis 往返，
      // 而"一次性 + 重放吊销整条链"本身就已经是比限流更强的约束。
      ip: [
        { seconds: 60, limit: refresh.perMinute, label: 'refresh/1m' },
        { seconds: 3600, limit: refresh.perHour, label: 'refresh/1h' },
      ],
      account: [],
    },
    read: {
      ip: [{ seconds: 60, limit: read.perMinute, label: 'read/1m' }],
      account: [{ seconds: 60, limit: read.perMinute, label: 'read-acct/1m' }],
    },
    write: {
      ip: [{ seconds: 60, limit: write.perMinute, label: 'write/1m' }],
      account: [{ seconds: 60, limit: write.perMinute, label: 'write-acct/1m' }],
    },
  };
}

/** 探针/元信息接口：豁免限流（见文件头"豁免"一节） */
const EXEMPT_PREFIXES = ['/health', '/version'];

/** 登录类接口：严档。**必须精确匹配**，不能用前缀 —— 否则 `/api/auth/me` 也会被算成登录 */
const LOGIN_PATHS = new Set(['/api/auth/wx-login', '/api/auth/phone-login']);
const REFRESH_PATHS = new Set(['/api/auth/refresh']);

function normalizePath(pathname: string): string {
  // strictPath: false 让 `/x` 与 `/x/` 是同一个路由，计数也必须归并到同一个键
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

function classify(method: string, pathname: string): RateLimitClass | null {
  const path = normalizePath(pathname);
  if (EXEMPT_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) return null;
  if (LOGIN_PATHS.has(path)) return 'login';
  if (REFRESH_PATHS.has(path)) return 'refresh';
  return method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? 'read' : 'write';
}

/**
 * 原子计数：INCR，首次写入时挂 EXPIRE，并回传剩余 TTL。
 *
 * ⚠️ 为什么必须是 Lua 而不是 `INCR` + `EXPIRE` 两条命令：
 * 两条命令之间存在一个窗口 —— 如果进程在 `INCR` 之后、`EXPIRE` 之前挂掉，
 * 这个键就**永远不过期**，该客户端此后被永久限流（而且没人知道为什么）。
 * Lua 脚本在 Redis 里单线程执行，要么都发生要么都不发生。
 */
const CONSUME_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  ttl = ARGV[1]
end
return {current, ttl}
`;

/** 键名：`mp:rl:<档位>:<窗口>:<维度>:<主体>` —— 维度写进键里，便于线上按维度排查 */
function counterKey(cls: RateLimitClass, rule: WindowRule, subject: string): string {
  return `mp:rl:${cls}:${rule.seconds}:${subject}`;
}

/** 降级日志只在每个 worker 打一次：Redis 挂掉时每请求一行会把日志刷爆，反而丢掉真正的信息 */
let degradedLogged = false;

function applyFailurePolicy(reason: string, subject: string, cls: RateLimitClass): void {
  if (env.ratelimit.failMode === 'closed' || cls !== 'read') {
    throw AppError.rateLimitUnavailable(
      '限流计数暂时不可用（RATE_LIMIT_FAIL_MODE=closed，宁可拒绝也不放行），请稍后重试'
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

interface ConsumeResult {
  count: number;
  ttl: number;
}

async function consume(key: string, seconds: number): Promise<ConsumeResult> {
  const raw = await getRedis().eval(CONSUME_SCRIPT, 1, key, String(seconds));
  const result = Array.isArray(raw) ? raw : [];
  return { count: Number(result[0] ?? 0), ttl: Number(result[1] ?? seconds) };
}

/**
 * 对某一维度执行该档位的全部窗口规则。
 *
 * @returns 触发限流时返回 `{ retryAfter, rule }`，否则 null
 */
async function enforceDimension(
  cls: RateLimitClass,
  dimension: 'ip' | 'account',
  subject: string,
  rules: WindowRule[]
): Promise<{ retryAfter: number; limit: number; rule: string } | null> {
  let blocked: { retryAfter: number; limit: number; rule: string } | null = null;

  for (const rule of rules) {
    const { count, ttl } = await consume(counterKey(cls, rule, subject), rule.seconds);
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
 * 维度顺序：**先 IP 再账号**。IP 先拦的话，一个被限流的来源
 * 不会顺带把目标账号的配额也烧掉（否则攻击者可以用"打到限流"
 * 的方式帮受害者锁死账号 —— 那是一种廉价的拒绝服务）。
 */
export async function enforceRateLimit(request: Request): Promise<void> {
  if (!env.ratelimit.enabled) return;

  const url = new URL(request.url);
  const cls = classify(request.method, url.pathname);
  if (cls === null) return;

  const rules = classRules()[cls];
  const ip = clientIpOf(request);
  const ipSubject = `ip:${ip}`;

  if (!isRedisReady()) {
    applyFailurePolicy('redis-not-ready', ipSubject, cls);
    return;
  }

  try {
    const ipBlocked = await enforceDimension(cls, 'ip', ipSubject, rules.ip);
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

    // 账号维度：能拿到**验签通过**的 sub 才算数。
    // 用伪造/过期 token 里的 sub 来计数是错的 —— 那等于让任何人
    // 用别人的账号 id 去消耗别人的配额（借刀杀人式的拒绝服务）。
    if (rules.account.length > 0) {
      const accountId = accountIdOf(request);
      if (accountId !== null) {
        const accountBlocked = await enforceDimension(cls, 'account', `acct:${accountId}`, rules.account);
        if (accountBlocked) {
          logger.warn('触发限流', {
            scope: 'account',
            accountId,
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
    }
  } catch (e) {
    if (AppError.isAppError(e)) throw e; // 上面那两个 429/503 不能被当成"Redis 故障"
    applyFailurePolicy(e instanceof Error ? e.message : String(e), ipSubject, cls);
  }
}

/** 从 Authorization 头里取出**已验签**的账号 id；任何一步不通过都返回 null */
function accountIdOf(request: Request): string | null {
  const token = extractBearer(request.headers.get('authorization'));
  if (!token) return null;
  try {
    const payload = verifyToken(token);
    return typeof payload.sub === 'string' && payload.sub !== '' ? payload.sub : null;
  } catch {
    // 过期/伪造的 token 不参与账号计数：它本来就会被 authGuard 拒掉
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
    login: `${env.ratelimit.login.perMinute}/min, ${env.ratelimit.login.perHour}/h（按 IP）`,
    refresh: `${env.ratelimit.refresh.perMinute}/min, ${env.ratelimit.refresh.perHour}/h（按 IP）`,
    read: `${env.ratelimit.read.perMinute}/min（按 IP 与账号各一份）`,
    write: `${env.ratelimit.write.perMinute}/min（按 IP 与账号各一份）`,
  };
}

export { UNKNOWN_IP };
