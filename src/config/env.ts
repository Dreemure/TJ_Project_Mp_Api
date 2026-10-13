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

export const env = {
  nodeEnv: str('NODE_ENV', 'development'),
  isProduction: str('NODE_ENV', 'development') === 'production',
  port: int('PORT', 8080),
  host: str('HOST', '0.0.0.0'),
  concurrency: int('WEB_CONCURRENCY', DEFAULT_CONCURRENCY),
  portSharing: portSharingMode(),
  logLevel: str('LOG_LEVEL', 'info') as 'debug' | 'info' | 'warn' | 'error',

  mysql: {
    host: str('MYSQL_HOST', '127.0.0.1'),
    port: int('MYSQL_PORT', 3306),
    user: str('MYSQL_USER', 'root'),
    password: str('MYSQL_PASSWORD', ''),
    database: {
      user: str('MYSQL_DB_USER', 'tj_user'),
      course: str('MYSQL_DB_COURSE', 'tj_course'),
      learning: str('MYSQL_DB_LEARNING', 'tj_learning'),
      trade: str('MYSQL_DB_TRADE', 'tj_trade'),
      pay: str('MYSQL_DB_PAY', 'tj_pay'),
    },
    poolSize: int('MYSQL_POOL_SIZE', 5),
    connectTimeoutMs: int('MYSQL_CONNECT_TIMEOUT_MS', 3000),
  },

  redis: {
    host: str('REDIS_HOST', '127.0.0.1'),
    port: int('REDIS_PORT', 6379),
    password: str('REDIS_PASSWORD', ''),
    db: int('REDIS_DB', 0),
  },

  auth: {
    jwtSecret: str('JWT_SECRET'),
    expireSeconds: int('JWT_EXPIRE_SECONDS', 7 * 24 * 3600),
    issuer: str('JWT_ISSUER', 'tj-mp-server'),
  },

  wx: {
    appid: str('WX_MINIAPP_APPID'),
    secret: str('WX_MINIAPP_SECRET'),
    code2SessionUrl: str('WX_CODE2SESSION_URL', 'https://api.weixin.qq.com/sns/jscode2session'),
  },

  wxpay: {
    appid: str('WXPAY_APPID'),
    mchId: str('WXPAY_MCH_ID'),
    apiKey: str('WXPAY_API_KEY'),
    notifyUrl: str('WXPAY_NOTIFY_URL'),
    spbillCreateIp: str('WXPAY_SPBILL_CREATE_IP'),
    signType: str('WXPAY_SIGN_TYPE', 'MD5').toUpperCase(),
    unifiedOrderUrl: str('WXPAY_UNIFIEDORDER_URL', 'https://api.mch.weixin.qq.com/pay/unifiedorder'),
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

/** 微信支付凭据是否齐备 —— V2 只需要 API 密钥，不需要证书 */
export function isWxPayConfigured(): boolean {
  return env.wxpay.appid !== '' && env.wxpay.mchId !== '' && env.wxpay.apiKey !== '';
}

/**
 * 启动期校验：把所有配置问题**一次性**列全再抛。
 *
 * 为什么不做成"缺一个抛一个"：部署时往往一次漏好几项，
 * 逐个报错意味着改一次、重启一次、再看到下一个，来回好几轮。
 */
export function assertRequiredConfig(): void {
  const problems: string[] = [];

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

  if (env.mysql.poolSize < 1 || env.mysql.poolSize > 100) {
    problems.push(`MYSQL_POOL_SIZE 必须在 1~100 之间，当前值为 ${env.mysql.poolSize}`);
  }

  if (env.business.pageSizeMax < env.business.pageSizeDefault) {
    problems.push(
      `PAGE_SIZE_MAX(${env.business.pageSizeMax}) 不能小于 PAGE_SIZE_DEFAULT(${env.business.pageSizeDefault})`
    );
  }

  if (!['MD5', 'HMAC-SHA256'].includes(env.wxpay.signType)) {
    problems.push(`WXPAY_SIGN_TYPE 只能是 MD5 或 HMAC-SHA256，当前值为 "${env.wxpay.signType}"`);
  }

  if (problems.length > 0) {
    throw new Error(
      '配置校验失败，服务拒绝启动：\n' +
        problems.map((p, i) => `  ${i + 1}. ${p}`).join('\n') +
        '\n\n  请参照 .env.example 补全后重试（本地开发复制为 .env）。'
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
    redis: `${env.redis.host}:${env.redis.port}/${env.redis.db}`,
    jwtSecret: mask(env.auth.jwtSecret),
    wx: `appid=${env.wx.appid === '' ? '(未配置)' : mask(env.wx.appid)} secret=${mask(env.wx.secret)}`,
    wxpay: `mchId=${env.wxpay.mchId === '' ? '(未配置)' : mask(env.wxpay.mchId)} apiKey=${mask(env.wxpay.apiKey)}`,
    userAutoCreate: env.business.userAutoCreate,
  };
}
