/**
 * 集中式环境配置 —— 全项目**唯一**读取 process.env 的地方。
 *
 * 为什么强制集中：
 *   1. 环境变量是字符串且可能缺省，散落在各处读取会让 "string | undefined"
 *      一路渗透到业务代码，最后在某个 SQL 参数里变成字面量 "undefined"；
 *   2. 部署时想核对"到底有哪些可配项"，只需要看这一个文件 + .env.example；
 *   3. 启动时一次性校验，把配置错误暴露在**进程启动阶段**而不是第一次请求时 ——
 *      否则一个漏配的密钥可能几小时后才在半夜的线上请求里炸出来。
 *
 * 两个刻意的设计：
 *   - **必填项缺失 → 拒绝启动**（见 assertRequired）。配置错了就不该假装健康。
 *   - **依赖（MySQL/Redis）与第三方凭据（微信）不算必填**：服务必须能在依赖挂掉时
 *     正常启动，并由 /health 区分"服务挂了"和"依赖挂了"。凭据缺失时由对应接口
 *     返回说得清的错误，而不是让整个服务起不来。
 */
import { config as loadDotenv } from 'dotenv';
import { cpus } from 'node:os';

// 必须在读取任何 process.env 之前执行。dotenv 默认不覆盖已存在的环境变量，
// 这对容器部署是对的：环境变量优先于 .env 文件。
loadDotenv();

/** 读字符串，空串视为未设置（.env 里 `KEY=` 很常见，不能当成有效值） */
function str(key: string, fallback = ''): string {
  const raw = process.env[key];
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  return trimmed === '' ? fallback : trimmed;
}

/** 读整数，非法值直接抛错（静默回退成默认值会让配置错误更难发现） */
function int(key: string, fallback: number): number {
  const raw = str(key);
  if (raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    throw new Error(`环境变量 ${key} 必须是整数，当前值为 "${raw}"`);
  }
  return parsed;
}

/** 读布尔，只接受 true/false/1/0，其它值抛错（避免 "yes"/"on" 被当成 false） */
function bool(key: string, fallback: boolean): boolean {
  const raw = str(key).toLowerCase();
  if (raw === '') return fallback;
  if (['true', '1', 'yes'].includes(raw)) return true;
  if (['false', '0', 'no'].includes(raw)) return false;
  throw new Error(`环境变量 ${key} 必须是 true/false/1/0，当前值为 "${raw}"`);
}

/**
 * cluster worker 数的默认值为什么是 min(核数, 8) 而不是核数本身。
 *
 * 本机 24 核，无脑用满会带来三个真实问题：
 *   1. **连接池放大**：每个 worker 各持一个 MySQL 池（默认 5 条），
 *      24 worker → 120 条连接。MySQL 默认 max_connections=151，
 *      再加上 Java 侧那几个服务，很容易把库的连接数打满，
 *      表现为"平时好好的，一上线就 Too many connections"。
 *   2. **收益递减**：这个服务的瓶颈是 MySQL/Redis/微信 HTTP 的 IO 等待，
 *      不是 CPU。超过 8 个进程后吞吐基本不再涨，只是多占内存与上下文切换。
 *   3. **容器里 cpus() 会撒谎**：cpus() 返回**宿主机**核数，容器可能只给了 2 核，
 *      按 cpus() 开 24 个 worker 会让容器 OOM / 被 CPU 限流拖死。
 * 所以默认封顶 8，需要更多请显式设 WEB_CONCURRENCY —— 显式设置说明使用者
 * 已经算过连接池与内存账。
 */
const DEFAULT_CONCURRENCY = Math.max(1, Math.min(cpus().length, 8));

export type PortSharingMode = 'auto' | 'reuseport' | 'proxy';

function portSharingMode(): PortSharingMode {
  const raw = str('MP_PORT_SHARING', 'auto').toLowerCase();
  if (raw === 'auto' || raw === 'reuseport' || raw === 'proxy') return raw;
  throw new Error(`环境变量 MP_PORT_SHARING 只能是 auto/reuseport/proxy，当前值为 "${raw}"`);
}

/**
 * Redis 连接串。`REDIS_URL` 优先于 host/port/db（云托管 Redis 通常只给一个 URL）。
 * 在这里就校验协议，避免 ioredis 在第一次请求时才抛一个看不懂的解析错误。
 */
function redisUrl(): string {
  const raw = str('REDIS_URL');
  if (raw === '') return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      throw new Error('协议必须是 redis:// 或 rediss://');
    }
  } catch (e) {
    throw new Error(
      `环境变量 REDIS_URL 不是合法的 Redis 连接串：${e instanceof Error ? e.message : String(e)}`
    );
  }
  return raw;
}

const REDIS_URL = redisUrl();
/** 显式配置了任何一项 Redis 连接信息，就认为部署者打算用 Redis */
const REDIS_CONFIGURED = REDIS_URL !== '' || str('REDIS_HOST') !== '' || str('REDIS_PORT') !== '';

export const env = {
  nodeEnv: str('NODE_ENV', 'development'),
  isProduction: str('NODE_ENV', 'development') === 'production',
  port: int('PORT', 8080),
  host: str('HOST', '0.0.0.0'),
  concurrency: int('WEB_CONCURRENCY', DEFAULT_CONCURRENCY),
  portSharing: portSharingMode(),
  logLevel: str('LOG_LEVEL', 'info') as 'debug' | 'info' | 'warn' | 'error',

  /**
   * HTTP 层的边界参数。
   *
   * 1MB 的依据：本服务最大的请求体是"下单的课程 id 数组"（几十字节），
   * 默认 128MB 只是给滥用留入口。上限在 middleware/observability.ts 的 onRequest
   * 里按 `content-length` 前置检查（`serve.maxRequestBodySize` 只对 Bun 生效，
   * @elysia/node 适配器下不生效）。
   */
  http: {
    maxBodyBytes: int('HTTP_MAX_BODY_BYTES', 1024 * 1024),
  },

  /**
   * 可观测性。
   * 指标统计始终开启（成本是几次自增），访问日志可以单独关掉：
   * 本地调试或压测时，日志本身的 I/O 会成为噪声。
   */
  observability: {
    accessLog: bool('OBSERVABILITY_ACCESS_LOG', true),
    /** 超过该耗时的请求用 warn 级别打日志，便于直接 grep 性能问题 */
    slowRequestMs: int('OBSERVABILITY_SLOW_REQUEST_MS', 1000),
    /**
     * 指标计数在 Redis 里的保留时长（秒）。每次自增都会顺带刷新 TTL，
     * 所以它是"最近多久没有流量就丢弃"的滑动保留，而不是固定从启动算起。
     * 7 天足够覆盖一个发布周期，也能让废弃的 worker 计数自然消失。
     */
    metricsRetentionSeconds: int('METRICS_RETENTION_SECONDS', 7 * 24 * 3600),
  },

  mysql: {
    host: str('MYSQL_HOST', '127.0.0.1'),
    port: int('MYSQL_PORT', 3306),
    user: str('MYSQL_USER', 'root'),
    password: str('MYSQL_PASSWORD', ''),
    database: {
      user: str('MYSQL_DB_USER', 'tj_user'),
    },
    poolSize: int('MYSQL_POOL_SIZE', 5),
    connectTimeoutMs: int('MYSQL_CONNECT_TIMEOUT_MS', 3000),
  },

  redis: {
    /** 连接串优先；非空时忽略 host/port/password/db（db 由 URL 路径指定） */
    url: REDIS_URL,
    /**
     * 是否显式配置了 Redis。
     *
     * false 时，限流计数、委托令牌缓存、HTTP 指标全部退回**进程内存**实现，
     * 并在启动日志里打一条 warn —— 本地开发不需要起 Redis；
     * 多副本部署必须配置，否则每个 worker 各算各的。
     */
    configured: REDIS_CONFIGURED,
    host: str('REDIS_HOST', '127.0.0.1'),
    port: int('REDIS_PORT', 6380),
    password: str('REDIS_PASSWORD', ''),
    db: int('REDIS_DB', 0),
  },

  aigcQueue: {
    maxConcurrent: int('AIGC_QUEUE_MAX_CONCURRENT', 4),
    maxWaiting: int('AIGC_QUEUE_MAX_WAITING', 32),
    waitTimeoutMs: int('AIGC_QUEUE_WAIT_TIMEOUT_MS', 4000),
  },

  /**
   * MP API 作为 BFF 调用 Java 网关时的配置。
   * privateKeyPath 在 K8s 中由 Secret 挂载，不能通过环境变量直接塞入私钥。
   */
  gateway: {
    baseUrl: str('GATEWAY_BASE_URL', 'http://127.0.0.1:10010'),
    privateKeyPath: str(
      'GATEWAY_JWT_PRIVATE_KEY_PATH',
      '../TJ_Project_Api/docker/keys/mp-gateway-jwt-private.pem',
    ),
    /**
     * DPoP 绑定私钥（EC P-256，PKCS#8 PEM）。留空时每个进程启动时生成一把临时密钥。
     *
     * ⚠️ 多副本必须配置同一个文件：委托令牌的 cnf.jkt 绑定这把公钥，
     * 不同副本用不同密钥时，A 副本签的令牌到 B 副本会被网关拒绝。
     * 配了同一个文件后，Redis 里的委托令牌缓存才能跨副本复用。
     */
    dpopPrivateKeyPath: str('GATEWAY_DPOP_PRIVATE_KEY_PATH'),
    issuer: str('GATEWAY_JWT_ISSUER', 'tj-mp-gateway'),
    tokenTtlSeconds: int('GATEWAY_TOKEN_TTL_SECONDS', 300),
    /** 单次上游调用的超时（毫秒）；调用方可按请求再覆盖（只允许更小值） */
    timeoutMs: int('GATEWAY_TIMEOUT_MS', 8000),
    /** 幂等请求（GET/HEAD）遇到网络错误/超时/5xx 时的最大重试次数（不含首次） */
    maxRetries: int('GATEWAY_MAX_RETRIES', 1),
    /** 两次尝试之间的固定退避（毫秒）；0 表示立即重试 */
    retryDelayMs: int('GATEWAY_RETRY_DELAY_MS', 120),
    /** 熔断阈值：连续多少次失败后打开熔断（每个 worker 各持一份状态） */
    circuitFailureThreshold: int('GATEWAY_CIRCUIT_FAILURE_THRESHOLD', 5),
    /** 熔断打开时长（毫秒）；到期后进入半开，只放一个探测请求 */
    circuitOpenMs: int('GATEWAY_CIRCUIT_OPEN_MS', 30_000),
    /** /health 探测网关 /actuator/health 的超时（毫秒），独立于业务超时 */
    readinessTimeoutMs: int('GATEWAY_READINESS_TIMEOUT_MS', 3_000),
    /** GET 缓存回源失败时，过期数据的最短保留时长（秒）；实际值取 max(它, ttl*5) */
    cacheStaleMinSeconds: int('GATEWAY_CACHE_STALE_MIN_SECONDS', 300),
    /** 过期数据保留上限（秒），防止一个超长 TTL 把 Redis 撑爆 */
    cacheStaleMaxSeconds: int('GATEWAY_CACHE_STALE_MAX_SECONDS', 7 * 86_400),
    roleId: int('GATEWAY_ROLE_ID', 2),
    roleName: str('GATEWAY_ROLE_NAME', 'student'),
    /** 公开课程/搜索接口的 BFF 系统身份；0 表示匿名，不读写个人数据。 */
    anonymousUserId: str('GATEWAY_ANONYMOUS_USER_ID', '0'),
  },

  auth: {
    jwtSecret: str('JWT_SECRET'),
    /** 访问令牌默认有效 30 分钟。Redis 会话被撤销后，关联的访问令牌也会失效。 */
    expireSeconds: int('JWT_EXPIRE_SECONDS', 30 * 60),
    /**
     * refresh token TTL。**不放进 JWT**：它是"随机串 + Redis 里的一条记录"，
     * 因为一次性使用与重放检测都必须依赖服务端状态，JWT 的自包含特性在这里没有价值。
     */
    refreshExpireSeconds: int('JWT_REFRESH_EXPIRE_SECONDS', 30 * 24 * 3600),
    issuer: str('JWT_ISSUER', 'tj-mp-server'),
  },

  /**
   * 限流（Redis 计数，**不是**进程内存 —— cluster 下进程内存等于把阈值乘以 worker 数）。
   *
   * 阈值不是拍脑袋定的，选值理由写在 `.env.example` 与 docs/architecture.md 里，
   * 这里只强调两条设计前提：
   *   1. 登录类接口（未认证、可被暴力枚举）严，读接口（首页一次要点 4~6 个）宽；
   *   2. Redis 不可用时，读接口默认放行，登录、刷新令牌和写接口返回 503。
   *      `RATE_LIMIT_FAIL_MODE=closed` 可让读接口也采用拒绝策略。
   */
  ratelimit: {
    enabled: bool('RATE_LIMIT_ENABLED', true),
    /** open = Redis 不可用时放行；closed = 返回 503（不是 429，见 middleware/ratelimit.ts） */
    failMode: (() => {
      const raw = str('RATE_LIMIT_FAIL_MODE', 'open').toLowerCase();
      if (raw === 'open' || raw === 'closed') return raw as 'open' | 'closed';
      throw new Error(`环境变量 RATE_LIMIT_FAIL_MODE 只能是 open/closed，当前值为 "${raw}"`);
    })(),
    /**
     * 是否信任 `X-Forwarded-For` / `X-Real-IP`。
     * auto = 仅当主进程处于 proxy 形态时信任（那些头是我们自己的主进程注入的）；
     * 单进程/reuseport 形态下这两个头完全由客户端控制，信任它等于把限流交给攻击者。
     */
    trustProxy: (() => {
      const raw = str('RATE_LIMIT_TRUST_PROXY', 'auto').toLowerCase();
      if (raw === 'auto') return 'auto' as const;
      if (['true', '1', 'yes'].includes(raw)) return true;
      if (['false', '0', 'no'].includes(raw)) return false;
      throw new Error(`环境变量 RATE_LIMIT_TRUST_PROXY 只能是 auto/true/false，当前值为 "${raw}"`);
    })(),
    login: { perMinute: int('RATE_LIMIT_LOGIN_PER_MINUTE', 10), perHour: int('RATE_LIMIT_LOGIN_PER_HOUR', 60) },
    refresh: { perMinute: int('RATE_LIMIT_REFRESH_PER_MINUTE', 20), perHour: int('RATE_LIMIT_REFRESH_PER_HOUR', 120) },
    /**
     * 图形验证码：每 IP 每分钟 10 次。
     *
     * 为什么要单独一条：验证码本身不需要登录，但生成一张 PNG 要画图 + 写 Redis，
     * 且它是登录链路的上游 —— 不限制时攻击者可以拿它当免费的图片生成/Redis 写入接口。
     * 10/分钟 与登录档一致：正常人不会一分钟点十次验证码，而多设备/重试仍有富余。
     */
    captcha: { perMinute: int('RATE_LIMIT_CAPTCHA_PER_MINUTE', 10) },
    read: { perMinute: int('RATE_LIMIT_READ_PER_MINUTE', 240) },
    write: { perMinute: int('RATE_LIMIT_WRITE_PER_MINUTE', 60) },
    /**
     * 按**业务用户**（JWT 载荷里的 `uid`，不是账号 id `sub`）的固定窗口。
     *
     * 为什么在"按账号"之外还要"按用户"：账号是登录身份，业务用户是数据归属。
     * 同一个自然人可以关联多个账号（换绑、多端），按账号限流时它们各算各的，
     * 只有按用户才能看见"同一个人"的总请求量。
     * 登录/刷新类接口没有可信的用户身份，不参与这一维度。
     */
    user: { perMinute: int('RATE_LIMIT_USER_PER_MINUTE', 120) },
  },

  wx: {
    appid: str('WX_MINIAPP_APPID'),
    secret: str('WX_MINIAPP_SECRET'),
    code2SessionUrl: str('WX_CODE2SESSION_URL', 'https://api.weixin.qq.com/sns/jscode2session'),
  },

  // ⚠️ 这里曾经有 `sign: { enforce, toleranceSeconds, nonceTtlSeconds }` 三个开关，
  //    服务于 ES256 请求签名。已随"小程序端不做请求签名"的决策一并删除 ——
  //    留着会让人以为"把开关打开就能有防护"，那是错的（论证见
  //    docs/why-no-request-signing.md）。不要再加回来。

  business: {
    pageSizeDefault: int('PAGE_SIZE_DEFAULT', 10),
    pageSizeMax: int('PAGE_SIZE_MAX', 50),
    orderPayTimeoutMinutes: int('ORDER_PAY_TIMEOUT_MINUTES', 30),
    userAutoCreate: bool('MP_USER_AUTO_CREATE', false),
  },
} as const;

/** 微信登录凭据是否齐备 —— 用来提前给出"服务端没配"，而不是让微信回一个看不懂的 errcode */
export function isWxConfigured(): boolean {
  return env.wx.appid !== '' && env.wx.secret !== '';
}

/** 支付能力由 Java tj-pay 提供，BFF 不再持有商户密钥。 */
export function isWxPayConfigured(): boolean {
  return true;
}

/**
 * 启动期校验：把所有配置问题**一次性**列全再抛。
 *
 * 为什么不做成"缺一个抛一个"：部署时往往一次漏好几项，
 * 逐个报错意味着改一次、重启一次、再看到下一个，来回好几轮。
 */
export function assertRequiredConfig(): void {
  const problems: string[] = [];
  /** 非致命项：说出来但不拒绝启动（安全语义被放宽时至少留下痕迹） */
  const warnings: string[] = [];

  if (env.auth.jwtSecret === '') {
    problems.push(
      'JWT_SECRET 未配置。本站 token 由 Elysia 自己签发与验证，没有它无法登录。\n' +
        '        生成一个：node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'base64url\'))"'
    );
  } else if (env.auth.jwtSecret.length < 32) {
    // 短密钥可被离线爆破，且一旦上线后再换密钥会让所有已发 token 失效
    problems.push(
      `JWT_SECRET 长度为 ${env.auth.jwtSecret.length}，至少需要 32 字符。` +
        '短密钥可以被离线爆破，等于把"自己签发自己验证"的安全性归零。'
    );
  }

  if (!Number.isInteger(env.port) || env.port < 1 || env.port > 65535) {
    problems.push(`PORT 必须在 1~65535 之间，当前值为 ${env.port}`);
  }

  if (env.concurrency < 1 || env.concurrency > 128) {
    problems.push(`WEB_CONCURRENCY 必须在 1~128 之间，当前值为 ${env.concurrency}`);
  }

  // ── HTTP 边界与可观测性：配错了不会崩，但会让"防护"或"监控"静默失效 ──
  if (env.http.maxBodyBytes < 1024 || env.http.maxBodyBytes > 128 * 1024 * 1024) {
    problems.push(`HTTP_MAX_BODY_BYTES 必须在 1KB~128MB 之间，当前值为 ${env.http.maxBodyBytes}`);
  }
  if (env.observability.slowRequestMs < 1 || env.observability.slowRequestMs > 600_000) {
    problems.push(
      `OBSERVABILITY_SLOW_REQUEST_MS 必须在 1~600000 毫秒之间，当前值为 ${env.observability.slowRequestMs}`
    );
  }
  if (env.observability.metricsRetentionSeconds < 60 || env.observability.metricsRetentionSeconds > 30 * 86_400) {
    problems.push(
      `METRICS_RETENTION_SECONDS 必须在 60~2592000 秒之间，当前值为 ${env.observability.metricsRetentionSeconds}`
    );
  }

  if (env.aigcQueue.maxConcurrent < 1 || env.aigcQueue.maxConcurrent > 128) {
    problems.push('AIGC_QUEUE_MAX_CONCURRENT 必须在 1~128 之间');
  }
  if (env.aigcQueue.maxWaiting < 1 || env.aigcQueue.maxWaiting > 256) {
    problems.push('AIGC_QUEUE_MAX_WAITING 必须在 1~256 之间');
  }
  if (env.aigcQueue.waitTimeoutMs < 250 || env.aigcQueue.waitTimeoutMs > 5000) {
    problems.push('AIGC_QUEUE_WAIT_TIMEOUT_MS 必须在 250~5000 之间');
  }

  if (env.mysql.poolSize < 1 || env.mysql.poolSize > 100) {
    problems.push(`MYSQL_POOL_SIZE 必须在 1~100 之间，当前值为 ${env.mysql.poolSize}`);
  }

  if (env.gateway.tokenTtlSeconds < 60 || env.gateway.tokenTtlSeconds > 1800) {
    problems.push(
      `GATEWAY_TOKEN_TTL_SECONDS 必须在 60~1800 之间，当前值为 ${env.gateway.tokenTtlSeconds}`,
    );
  }
  if (env.gateway.timeoutMs < 500 || env.gateway.timeoutMs > 60000) {
    problems.push(`GATEWAY_TIMEOUT_MS 必须在 500~60000 之间，当前值为 ${env.gateway.timeoutMs}`);
  }
  if (env.gateway.maxRetries < 0 || env.gateway.maxRetries > 5) {
    problems.push(`GATEWAY_MAX_RETRIES 必须在 0~5 之间，当前值为 ${env.gateway.maxRetries}`);
  }
  if (env.gateway.retryDelayMs < 0 || env.gateway.retryDelayMs > 5000) {
    problems.push(`GATEWAY_RETRY_DELAY_MS 必须在 0~5000 之间，当前值为 ${env.gateway.retryDelayMs}`);
  }
  if (env.gateway.circuitFailureThreshold < 1 || env.gateway.circuitFailureThreshold > 100) {
    problems.push(
      `GATEWAY_CIRCUIT_FAILURE_THRESHOLD 必须在 1~100 之间，当前值为 ${env.gateway.circuitFailureThreshold}`
    );
  }
  if (env.gateway.circuitOpenMs < 1000 || env.gateway.circuitOpenMs > 600_000) {
    problems.push(`GATEWAY_CIRCUIT_OPEN_MS 必须在 1000~600000 之间，当前值为 ${env.gateway.circuitOpenMs}`);
  }
  if (env.gateway.readinessTimeoutMs < 500 || env.gateway.readinessTimeoutMs > 30_000) {
    problems.push(
      `GATEWAY_READINESS_TIMEOUT_MS 必须在 500~30000 之间，当前值为 ${env.gateway.readinessTimeoutMs}`
    );
  }
  if (env.gateway.cacheStaleMinSeconds < 0 || env.gateway.cacheStaleMinSeconds > 86_400) {
    problems.push(
      `GATEWAY_CACHE_STALE_MIN_SECONDS 必须在 0~86400 之间，当前值为 ${env.gateway.cacheStaleMinSeconds}`
    );
  }
  if (
    env.gateway.cacheStaleMaxSeconds < env.gateway.cacheStaleMinSeconds ||
    env.gateway.cacheStaleMaxSeconds > 30 * 86_400
  ) {
    problems.push(
      `GATEWAY_CACHE_STALE_MAX_SECONDS 必须在 GATEWAY_CACHE_STALE_MIN_SECONDS~2592000 之间，` +
        `当前值为 ${env.gateway.cacheStaleMaxSeconds}（min=${env.gateway.cacheStaleMinSeconds}）`
    );
  }

  if (env.business.pageSizeMax < env.business.pageSizeDefault) {
    problems.push(
      `PAGE_SIZE_MAX(${env.business.pageSizeMax}) 不能小于 PAGE_SIZE_DEFAULT(${env.business.pageSizeDefault})`
    );
  }

  // ── token TTL：这三条都是"配错了不会报错、但安全语义已经变了"的典型 ──
  if (env.auth.expireSeconds < 60) {
    problems.push(
      `JWT_EXPIRE_SECONDS 至少 60 秒，当前值为 ${env.auth.expireSeconds}。` +
        '过短的访问令牌会让每个请求都在刷新，客户端来不及用就过期了。'
    );
  }
  if (env.auth.refreshExpireSeconds <= env.auth.expireSeconds) {
    problems.push(
      `JWT_REFRESH_EXPIRE_SECONDS(${env.auth.refreshExpireSeconds}) 必须大于 JWT_EXPIRE_SECONDS(${env.auth.expireSeconds})。` +
        '否则"用 refresh 换新 token"这件事在时间上就不成立了。'
    );
  }
  if (env.auth.expireSeconds > 24 * 3600) {
    // 只警告不拒绝：允许特殊场景放宽，但要让部署者知道自己在放宽什么。
    // ⚠️ 这里**不能用 logger**：logger.ts 反过来 import 本文件，
    // 在模块初始化阶段引它会造成循环依赖（读到半初始化的 env）。
    // 所以这一条走 stderr —— 它本来就是给"看启动输出的人"看的。
    warnings.push(
      `访问令牌 TTL = ${env.auth.expireSeconds} 秒（超过 1 天）。` +
        '本服务的设计是"短 TTL 访问令牌 + 一次性 refresh 轮换"，' +
        '把访问令牌设这么长会让泄露窗口等于该时长（refresh 的价值也随之下降）。'
    );
  }

  // ── 限流阈值：0 或负数不是"关闭限流"，而是"拒绝一切请求"，必须挡住这种误配 ──
  const limits: Array<[string, number]> = [
    ['RATE_LIMIT_LOGIN_PER_MINUTE', env.ratelimit.login.perMinute],
    ['RATE_LIMIT_LOGIN_PER_HOUR', env.ratelimit.login.perHour],
    ['RATE_LIMIT_REFRESH_PER_MINUTE', env.ratelimit.refresh.perMinute],
    ['RATE_LIMIT_REFRESH_PER_HOUR', env.ratelimit.refresh.perHour],
    ['RATE_LIMIT_CAPTCHA_PER_MINUTE', env.ratelimit.captcha.perMinute],
    ['RATE_LIMIT_READ_PER_MINUTE', env.ratelimit.read.perMinute],
    ['RATE_LIMIT_WRITE_PER_MINUTE', env.ratelimit.write.perMinute],
    ['RATE_LIMIT_USER_PER_MINUTE', env.ratelimit.user.perMinute],
  ];
  for (const [key, value] of limits) {
    if (!Number.isInteger(value) || value < 1) {
      problems.push(`${key} 必须是 >= 1 的整数，当前值为 ${value}（想关闭限流请设 RATE_LIMIT_ENABLED=false）`);
    }
  }
  if (env.ratelimit.login.perHour < env.ratelimit.login.perMinute) {
    problems.push('RATE_LIMIT_LOGIN_PER_HOUR 不能小于 RATE_LIMIT_LOGIN_PER_MINUTE');
  }
  if (env.ratelimit.refresh.perHour < env.ratelimit.refresh.perMinute) {
    problems.push('RATE_LIMIT_REFRESH_PER_HOUR 不能小于 RATE_LIMIT_REFRESH_PER_MINUTE');
  }

  if (problems.length > 0) {
    throw new Error(
      '配置校验失败，服务拒绝启动：\n' +
        problems.map((p, i) => `  ${i + 1}. ${p}`).join('\n') +
        '\n\n  请参照 .env.example 补全后重试（本地开发复制为 .env）。'
    );
  }

  if (warnings.length > 0) {
    process.stderr.write(
      '\n⚠️  配置告警（不阻止启动，但请确认是有意为之）：\n' +
        warnings.map((w, i) => `  ${i + 1}. ${w}`).join('\n') +
        '\n\n'
    );
  }
}

/**
 * 启动时打印一份**脱敏**的配置摘要。
 * 只在 debug 级别打印，且绝不输出密钥本身 —— 日志常常会被收集到第三方平台。
 */
export function describeConfig(): Record<string, unknown> {
  const mask = (v: string): string => (v === '' ? '(未配置)' : `***(${v.length}字符)`);
  return {
    nodeEnv: env.nodeEnv,
    listen: `${env.host}:${env.port}`,
    concurrency: env.concurrency,
    portSharing: env.portSharing,
    mysql: `${env.mysql.user}@${env.mysql.host}:${env.mysql.port} pool=${env.mysql.poolSize}`,
    redis: env.redis.configured
      ? env.redis.url !== ''
        ? '(REDIS_URL)'
        : `${env.redis.host}:${env.redis.port}/${env.redis.db}`
      : '(未配置，使用进程内存实现)',
    gateway: `${env.gateway.baseUrl} (issuer=${env.gateway.issuer} timeout=${env.gateway.timeoutMs}ms ` +
      `retries=${env.gateway.maxRetries} circuit=${env.gateway.circuitFailureThreshold}次/${env.gateway.circuitOpenMs}ms ` +
      `dpop=${env.gateway.dpopPrivateKeyPath === '' ? 'ephemeral' : 'shared-key'})`,
    jwtSecret: mask(env.auth.jwtSecret),
    token: `access=${env.auth.expireSeconds}s refresh=${env.auth.refreshExpireSeconds}s`,
    rateLimit: env.ratelimit.enabled
      ? `on failMode=${env.ratelimit.failMode} login=${env.ratelimit.login.perMinute}/min+` +
        `${env.ratelimit.login.perHour}/h captcha=${env.ratelimit.captcha.perMinute}/min ` +
        `read=${env.ratelimit.read.perMinute}/min write=${env.ratelimit.write.perMinute}/min ` +
        `user=${env.ratelimit.user.perMinute}/min`
      : 'off',
    http: `maxBodyBytes=${env.http.maxBodyBytes} accessLog=${env.observability.accessLog} ` +
      `slowRequestMs=${env.observability.slowRequestMs}`,
    wx: `appid=${env.wx.appid === '' ? '(未配置)' : mask(env.wx.appid)} secret=${mask(env.wx.secret)}`,
    wxpay: 'delegated-to-java-pay',
    userAutoCreate: env.business.userAutoCreate,
  };
}
