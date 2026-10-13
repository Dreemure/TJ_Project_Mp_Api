/**
 * refresh token 的签发、一次性轮换与**重放检测**。
 *
 * ── 为什么 refresh token 不是 JWT ──
 * access token 用 JWT 是因为它可以无状态校验；而 refresh token 的核心要求恰好相反：
 *   · **一次性**：用过就必须失效 —— 必须有服务端状态；
 *   · **可吊销**：泄露后要能立刻作废整条链 —— 必须有服务端状态；
 *   · **重放可检测**：再收到一个"用过的"token 时要知道它曾经存在过 —— 必须有服务端状态。
 * 三条都要状态，所以它是"随机串 + Redis 里的一条记录"。用 JWT 只会多一层
 * "既自包含又不可信"的假象（签名有效 ≠ 还有效）。
 *
 * ── 数据模型：一条链（chain）= 一次登录会话 ──
 *   mp:auth:rtc:{chainId}          HASH { accountId, uid, currentHash, currentJti, issuedAt }
 *   mp:auth:rtu:{chainId}:{hash}   已用标记（"这个 token 曾经存在并且被用掉了"）
 *   mp:auth:rtacct:{accountId}     SET of chainId（登出时按账号一次性吊销全部会话）
 *
 * token 的形态是 `rt.<chainId>.<secret>`，**chainId 明文写在 token 里**：
 * 服务端要在一次 Redis 往返内定位到链（否则得先做一次全局索引查询），
 * 而 chainId 泄露没有任何价值 —— 校验用的是 `sha256(整串 token)`，
 * 光知道 chainId 换不出 token。
 *
 * ⚠️ `parseRefreshToken` 的正则校验是**安全边界**，不是格式洁癖：
 * chainId 会被拼进 Redis 键名。如果放任任意字符，攻击者就能用
 * `../../` 之类的花样构造出别的键（键注入），或用超长串把内存打爆。
 * 正则里只允许 base64url 字符集 + 固定长度，键名空间就完全受控。
 *
 * ── 重放检测为什么这么重要（这是整套方案唯一真正提升安全性的部分）──
 * 单纯"轮换 + 一次性"只能让旧 token 作废，攻击者与真实用户会各拿一半：
 * 攻击者先用旧 token 刷新 → 真实用户下次刷新时会失败（旧 token 已失效），
 * 但**没有任何人知道发生过泄露**。加上"再用即判定泄露"之后，
 * 同一个 token 的第二次使用会**整条链吊销**，两边一起下线，
 * 用户被迫重新登录 —— 这才把"凭证泄露"从静默事件变成必须处理的事件。
 */
import { createHash, randomBytes } from 'node:crypto';
import { env } from '../config/env.js';
import { getRedis, isRedisReady, tryRedis } from '../db/redis.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

const CHAIN_PREFIX = 'mp:auth:rtc:';
const USED_PREFIX = 'mp:auth:rtu:';
const ACCOUNT_PREFIX = 'mp:auth:rtacct:';

/** token 前缀，用来和 access token（三段 JWT）在肉眼上区分开 */
const TOKEN_PREFIX = 'rt';

const chainKey = (chainId: string): string => `${CHAIN_PREFIX}${chainId}`;
const usedKey = (chainId: string, hash: string): string => `${USED_PREFIX}${chainId}:${hash}`;
const accountKey = (accountId: string): string => `${ACCOUNT_PREFIX}${accountId}`;

export interface RefreshTokenMaterial {
  /** 交给客户端的完整 token */
  token: string;
  chainId: string;
  /** sha256(token)：Redis 里**只存哈希**，库被拖走也换不出可用 token */
  hash: string;
}

interface ParsedRefreshToken {
  chainId: string;
  hash: string;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * 生成一个新的 refresh token。
 *
 * @param chainId 沿用某条链（轮换时必须复用），不传则新建一条链
 */
export function newRefreshToken(chainId?: string): RefreshTokenMaterial {
  const id = chainId ?? randomBytes(16).toString('base64url');
  // 48 字节随机 ≈ 384 bit：即使把 TTL 放到 30 天，在线爆破也完全不可行
  const secret = randomBytes(32).toString('base64url');
  const token = `${TOKEN_PREFIX}.${id}.${secret}`;
  return { token, chainId: id, hash: sha256Hex(token) };
}

/**
 * 解析并**严格校验**客户端带来的 refresh token（见文件头的键注入说明）。
 *
 * @returns 解析失败返回 null（调用方一律按 401 处理，不区分原因）
 */
export function parseRefreshToken(token: unknown): ParsedRefreshToken | null {
  if (typeof token !== 'string' || token.length < 40 || token.length > 256) return null;
  const match = /^rt\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match) return null;
  const chainId = match[1] as string;
  return { chainId, hash: sha256Hex(token) };
}

export interface IssueRefreshChainInput {
  accountId: string;
  /** 业务 user id（= link_user_id ?? accountId），轮换时原样带回来，不用再查库 */
  userId: string;
  /** 与本次 refresh token **配对**签发的 access token 的 jti（重放时连它一起拉黑） */
  accessJti: string;
}

export interface IssuedRefreshChain {
  token: string;
  expiresIn: number;
}

/**
 * 新开一条 refresh 链（登录时调用）。
 *
 * ⚠️ 这里**故意让异常往外抛**：调用方（登录流程）必须自己决定"Redis 挂了要不要
 * 让用户登不进来"。把这个决定藏在这里，等于替所有调用方做了一个他们看不见的取舍。
 * 当前的选择见 auth.service.ts 的 buildLoginResult：**降级签发、照常登录**。
 */
export async function issueRefreshChain(input: IssueRefreshChainInput): Promise<IssuedRefreshChain> {
  const material = newRefreshToken();
  const ttl = env.auth.refreshExpireSeconds;
  const redis = getRedis();

  await redis
    .multi()
    // ⚠️ 用 HMSET 而不是 `hset(key, {多字段})`。
    //
    // ioredis 的 `hset(key, obj)` 会发出**多字段 HSET**（`HSET k f v f2 v2`），
    // 而多字段 HSET 是 **Redis 4.0** 才有的语法 —— 在 3.x 上直接报
    // `ERR wrong number of arguments for 'hset'`，于是 refresh 全链路恒 503，
    // 而登录那条路径会降级成"登录成功但没有 refreshToken"（不报错！）。
    // 本机默认的 Redis 恰好就是 3.0.504，所以这不是理论问题。
    //
    // HMSET 在 3.x 与 4+ 上都可用（4.0 起它只是 HSET 的别名，未移除），
    // 用它就等于把这个版本要求彻底消掉，不需要在启动时再做版本探测。
    .hmset(chainKey(material.chainId), {
      accountId: input.accountId,
      uid: input.userId,
      currentHash: material.hash,
      currentJti: input.accessJti,
      issuedAt: String(Math.floor(Date.now() / 1000)),
    })
    .expire(chainKey(material.chainId), ttl)
    // 账号 → 链 的反向索引：登出（尤其是没带 refreshToken 的登出）要靠它找到全部会话
    .sadd(accountKey(input.accountId), material.chainId)
    .expire(accountKey(input.accountId), ttl)
    .exec();

  return { token: material.token, expiresIn: ttl };
}

/**
 * 轮换脚本：**判断 + 消费 + 打标记 + 写新值**必须是一段原子操作。
 *
 * 为什么不能拆成多条命令：两个并发请求（或一次真实的凭证重放）会在
 * "读到 currentHash 还是旧的"和"写回新的"之间插进来，导致
 * **两个请求都以为自己成功**，各自签发一对新 token —— 一次性保证当场失效。
 * Lua 脚本在 Redis 里是单线程执行的，天然没有这个窗口。
 *
 * KEYS[1] = 链元数据   KEYS[2] = 本次带来的 token 的"已用"标记
 * ARGV[1] = sha256(带来的 token)   ARGV[2] = sha256(新的 token)
 * ARGV[3] = 新 access token 的 jti  ARGV[4] = 链的新 TTL（秒）
 * 返回 { 1, accountId }                     轮换成功
 *      { 2, accountId, 被顶掉的那个 jti }    重放：整条链已吊销
 *      { 3, '' }                             token 无效/已过期（链不存在）
 */
const ROTATE_SCRIPT = `
local raw = redis.call('HGETALL', KEYS[1])
if #raw == 0 then
  return {3, ''}
end
local meta = {}
for i = 1, #raw, 2 do meta[raw[i]] = raw[i + 1] end

if meta['currentHash'] == ARGV[1] then
  redis.call('HSET', KEYS[1], 'currentHash', ARGV[2])
  redis.call('HSET', KEYS[1], 'currentJti', ARGV[3])
  redis.call('EXPIRE', KEYS[1], ARGV[4])
  redis.call('SET', KEYS[2], '1', 'EX', ARGV[4])
  return {1, meta['accountId']}
end

if redis.call('EXISTS', KEYS[2]) == 1 then
  redis.call('DEL', KEYS[1])
  return {2, meta['accountId'], meta['currentJti'] or ''}
end

return {3, ''}
`;

export type RotateOutcome =
  | { status: 'ok'; accountId: string }
  /** 重放：链已吊销。`revokedJti` 是当前那条 access token，调用方应顺手拉黑 */
  | { status: 'replay'; accountId: string; revokedJti: string | null }
  /** token 不存在/已过期/伪造（**不区分**，不给攻击者探测反馈） */
  | { status: 'invalid' };

/**
 * **只读**窥探：这条链属于哪个账号。不改任何状态。
 *
 * <h3>为什么需要它（一个真实的安全 bug）</h3>
 * 原来的顺序是「先轮换，再查账号是否还被允许」。看着没问题，实际很糟：
 * 账号被禁用 / 被删 / 数据库抖一下时，**轮换已经发生了**（旧 hash 已被消费、
 * `rtu` 已用标记已写下），然后才抛 403。用户重试同一个 refresh token 时，
 * 它已经被标记为"用过"→ 命中**重放检测** → 整条链被吊销 + 记一条
 * "账号可能已被入侵"的 warn 告警。
 *
 * 两个后果都很严重：
 *   1. 用户"莫名其妙被强制下线"，而原因（账号被禁用）从头到尾没告诉他；
 *   2. 每次都产生一条**假的**泄露告警 —— 而重放告警是这套方案里
 *      **唯一**的安全信号，被假信号淹没就等于没有。
 *
 * 所以调用方要先用它拿到 accountId、**把账号检查做完**，确认没问题再去轮换。
 *
 * <p>注意它只做一次 `HGET`：链不存在/已过期时返回 null，调用方按
 * "凭证无效"处理即可 —— 与轮换脚本返回的 `invalid` 语义完全一致，
 * 不额外泄露"这个 chainId 存不存在"。</p>
 */
export async function peekChainAccountId(chainId: string): Promise<string | null> {
  if (!isRedisReady()) {
    // 与轮换保持一致：这里也不 fail-open —— 拿不到账号身份就不该往下走
    throw AppError.dependency('会话存储暂时不可用，无法完成登录续期，请稍后重试');
  }
  const accountId = await tryRedis<string | null>(
    async (redis) => redis.hget(chainKey(chainId), 'accountId'),
    null
  );
  return typeof accountId === 'string' && accountId !== '' ? accountId : null;
}

/**
 * 用 refresh token 换一对新 token（轮换）。
 *
 * @param material  客户端带来的 token 的解析结果
 * @param newAccessJti 即将签发的 access token 的 jti（必须**先**生成，
 *                     因为它要被原子地写进链元数据 —— 重放时才能把配对的 access token 一起拉黑）
 */
export async function rotateRefreshToken(
  material: ParsedRefreshToken,
  newAccessJti: string
): Promise<{ outcome: RotateOutcome; next: RefreshTokenMaterial }> {
  const next = newRefreshToken(material.chainId);
  const ttl = env.auth.refreshExpireSeconds;

  if (!isRedisReady()) {
    // refresh 与登出一样属于"必须真的发生"的操作：不能像限流那样 fail-open，
    // 否则 Redis 一挂就等于"一次性"失效，同一个 refresh token 可以被无限次使用。
    throw AppError.dependency('会话存储暂时不可用，无法完成登录续期，请稍后重试');
  }

  let raw: unknown;
  try {
    raw = await getRedis().eval(
      ROTATE_SCRIPT,
      2,
      chainKey(material.chainId),
      usedKey(material.chainId, material.hash),
      material.hash,
      next.hash,
      newAccessJti,
      String(ttl)
    );
  } catch (e) {
    logger.warn('refresh 轮换脚本执行失败', { err: e });
    throw AppError.dependency('会话存储暂时不可用，无法完成登录续期，请稍后重试');
  }

  const result = Array.isArray(raw) ? raw : [];
  const code = Number(result[0] ?? 3);
  const accountId = typeof result[1] === 'string' ? result[1] : '';

  if (code === 1) {
    // 账号索引的 TTL 顺手续一下：它可能比链先过期（链每次轮换都会续期）
    await tryRedis(async (redis) => {
      await redis
        .multi()
        .sadd(accountKey(accountId), material.chainId)
        .expire(accountKey(accountId), ttl)
        .exec();
    }, undefined);
    return { outcome: { status: 'ok', accountId }, next };
  }

  if (code === 2) {
    const revokedJti = typeof result[2] === 'string' && result[2] !== '' ? result[2] : null;
    return { outcome: { status: 'replay', accountId, revokedJti }, next };
  }

  return { outcome: { status: 'invalid' }, next };
}

/**
 * 吊销一条链（登出单个会话）。
 *
 * 只需要删掉链元数据：轮换脚本第一步就是查元数据，找不到即判定无效。
 * 那条"当前 live"的 token 因此立刻失去作用 —— 不需要额外维护一张
 * "哪些 token 还活着"的表（少一份状态就少一处不一致）。
 */
export async function revokeRefreshChain(chainId: string): Promise<void> {
  await tryRedis(async (redis) => {
    await redis.del(chainKey(chainId));
  }, undefined);
}

export interface RevokedChains {
  /** 被吊销的会话条数 */
  chains: number;
  /** 这些会话当前持有的 access token 的 jti —— 调用方可以顺手拉黑，缩短残余窗口 */
  jtis: string[];
}

/**
 * 吊销某个账号的**全部** refresh 链（登出未带 refreshToken 时的兜底、以及运维强制下线）。
 *
 * 为什么登出时"拿不到 refreshToken 就吊销全部"：
 * 登出的语义是"我退出登录"。如果因为客户端没带 refreshToken 就只拉黑 access token，
 * 那条 refresh 链还能活 30 天并随时换出新的 access token ——
 * 用户以为已经退出，实际上会话还能被续命。宁可多杀几个会话（用户重新登录即可），
 * 也不能留下一个"看起来退出了"的后门。
 */
export async function revokeAllRefreshChains(accountId: string): Promise<RevokedChains> {
  const key = accountKey(accountId);
  const chainIds = await tryRedis(async (redis) => redis.smembers(key), [] as string[]);
  if (chainIds.length === 0) return { chains: 0, jtis: [] };

  const jtis = await tryRedis(
    async (redis) => {
      const pipeline = redis.pipeline();
      for (const chainId of chainIds) pipeline.hget(chainKey(chainId), 'currentJti');
      const results = await pipeline.exec();
      return (results ?? [])
        .map(([, value]) => (typeof value === 'string' && value !== '' ? value : null))
        .filter((value): value is string => value !== null);
    },
    [] as string[]
  );

  await tryRedis(async (redis) => {
    const pipeline = redis.pipeline();
    for (const chainId of chainIds) pipeline.del(chainKey(chainId));
    pipeline.del(key);
    await pipeline.exec();
  }, undefined);

  return { chains: chainIds.length, jtis };
}

/** 供 /health 与排查使用：当前账号还有几条活跃会话 */
export async function countActiveChains(accountId: string): Promise<number> {
  if (!isRedisReady()) return -1;
  return tryRedis(async (redis) => redis.scard(accountKey(accountId)), -1);
}
