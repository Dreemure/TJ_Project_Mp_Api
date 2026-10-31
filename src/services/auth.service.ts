/**
 * 账号与会话：微信登录、手机号登录、登出、身份解析。
 *
 * ── 身份模型（这是本项目最需要说清的一处设计，务必读完再改）──
 * 数据库里共存两套用户 id：
 *   · `mp_account.id`   —— 小程序账号 id（本服务自己发号，雪花）
 *   · `tj_user.user.id` —— Java 侧的学员 id，`tj_learning.learning_lesson`、
 *                          `tj_trade.order` 等业务表用的都是**这个** id
 *
 * 为什么会有两套：`tj_user.user` 没有 openid 字段，且 `cell_phone` / `username`
 * 都是 NOT NULL + 唯一键，"只拿到 openid 的微信用户"根本插不进去；
 * 而本项目约定"写操作只碰自己负责的表"，所以不去改别人的表结构。
 *
 * 解决方式（一处集中，不散落）：
 *   · 登录成功后把 `mp_account.id` 写进 token 的 `sub`；
 *   · 若该账号的手机号能在 `tj_user.user` 里**只读**匹配到一个 type=2 的学员，
 *     就把对方 id 记进 `mp_account.link_user_id`；
 *   · 业务用的 user id 一律由 {@link resolveUserId} 给出：
 *     `link_user_id ?? mp_account.id`。
 *
 * 效果：老学员用手机号登录能看到自己原有的课程与订单（数据连续）；
 * 纯新用户则完全独立，不污染 Java 侧账号表 —— 正好对应
 * "小程序直连 Elysia、token 自己签发"的边界。
 */
import type { RowDataPacket } from 'mysql2/promise';
import { type SqlParam, execute, queryOne } from '../db/mysql.js';
import { getRedis, isRedisReady, tryRedis } from '../db/redis.js';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { issueToken, newJti } from '../utils/jwt.js';
import { logger } from '../utils/logger.js';
import { nextId } from '../utils/snowflake.js';
import { toId, toIdOrNull, toNumber, toStr } from '../utils/cast.js';
import { exchangeCode, exchangePhoneNumber } from './wechat.service.js';
import { gatewayRequest } from './gateway.service.js';
import { maskPhone, maskSecret } from '../utils/redact.js';
import {
  issueRefreshChain,
  parseRefreshToken,
  peekChainAccountId,
  revokeAllRefreshChains,
  revokeRefreshChain,
  rotateRefreshToken,
} from './token.service.js';

export interface MpAccountRow extends RowDataPacket {
  id: unknown;
  openid: unknown;
  unionid: unknown;
  cell_phone: unknown;
  name: unknown;
  icon: unknown;
  gender: unknown;
  email: unknown;
  birthday: unknown;
  province: unknown;
  city: unknown;
  intro: unknown;
  link_user_id: unknown;
  status: unknown;
  last_login_time: unknown;
  create_time: unknown;
  update_time: unknown;
}

/** 对外暴露的账号视图。id 一律是**字符串**（雪花 id 超出 2^53，number 会丢精度） */
export interface AccountView {
  accountId: string;
  userId: string;
  openid: string | null;
  cellPhone: string | null;
  name: string | null;
  icon: string | null;
  gender: number;
  email: string | null;
  birthday: string | null;
  province: string | null;
  city: string | null;
  intro: string | null;
  /** 是否已关联到 Java 侧的学员账号 */
  linked: boolean;
  status: number;
  lastLoginTime: string | null;
  createTime: string | null;
}

export interface LoginResult {
  /** 访问令牌（HS256 JWT，短 TTL）。⚠️ 字段名不要改：老版本小程序直接读 `token` */
  token: string;
  /** 访问令牌有效期（秒） */
  expiresIn: number;
  /**
   * 刷新令牌（新增字段，老客户端会忽略它）。
   *
   * `null` = 本次没能签发（Redis 不可用）。选择"照常登录、只是没有 refresh"
   * 而不是"登录失败"，理由：登录是**唯一的入口**，Redis 抖动不该让所有人进不来；
   * 代价是这次会话最长只能活 `expiresIn` 秒，之后重新登录即可。
   * 这是明确的取舍，不是漏了错误处理。
   */
  refreshToken: string | null;
  /** refresh 有效期（秒）；没有 refreshToken 时为 0 */
  refreshExpiresIn: number;
  userInfo: AccountView;
}

const ACCOUNT_COLUMNS =
  'id, openid, unionid, cell_phone, name, icon, gender, email, birthday, province, city, intro, ' +
  'link_user_id, status, last_login_time, create_time, update_time';

export function toAccountView(row: MpAccountRow): AccountView {
  const accountId = toId(row.id);
  const linkUserId = toIdOrNull(row.link_user_id);
  return {
    accountId,
    // 见文件头的身份模型说明
    userId: linkUserId ?? accountId,
    openid: toStr(row.openid),
    cellPhone: toStr(row.cell_phone),
    name: toStr(row.name),
    icon: toStr(row.icon),
    gender: toNumber(row.gender),
    email: toStr(row.email),
    birthday: toStr(row.birthday),
    province: toStr(row.province),
    city: toStr(row.city),
    intro: toStr(row.intro),
    linked: linkUserId !== null,
    status: toNumber(row.status, 1),
    lastLoginTime: toStr(row.last_login_time),
    createTime: toStr(row.create_time),
  };
}

/** 业务 user id 的唯一来源 —— 任何 service 需要"课程/订单归属谁"都调它 */
export function resolveUserId(account: AccountView): string {
  return account.userId;
}

export async function findAccountById(id: string): Promise<MpAccountRow | null> {
  return queryOne<MpAccountRow>('user', `SELECT ${ACCOUNT_COLUMNS} FROM mp_account WHERE id = ?`, [id]);
}

async function findAccountByOpenid(openid: string): Promise<MpAccountRow | null> {
  return queryOne<MpAccountRow>('user', `SELECT ${ACCOUNT_COLUMNS} FROM mp_account WHERE openid = ?`, [openid]);
}

async function findAccountByPhone(phone: string): Promise<MpAccountRow | null> {
  return queryOne<MpAccountRow>('user', `SELECT ${ACCOUNT_COLUMNS} FROM mp_account WHERE cell_phone = ?`, [phone]);
}

/**
 * 按手机号在 Java 侧学员表里**只读**找对应账号。
 *
 * ⚠️ `tj_user.user` **没有 `deleted` 列**（核对过 schema.sql），
 * 所以这里不能习惯性地加 `deleted = 0` —— 那会直接报 ER_BAD_FIELD_ERROR。
 * ⚠️ 唯一键是 (cell_phone, type)，所以手机号可能对应多个 type（员工/学员/老师），
 * 必须限定 `type = 2`（普通学员），否则会把一个员工账号当成学员关联过来。
 */
async function findLegacyStudentId(phone: string): Promise<string | null> {
  try {
    const id = await gatewayRequest<string | number>('/user/v2/users/ids', {
      userId: env.gateway.anonymousUserId,
      query: { phone },
    });
    return id === null || id === undefined || `${id}` === '' ? null : String(id);
  } catch (e) {
    // 未注册手机号是正常分支；Java 用户服务用 400 表示“不存在”。
    logger.debug('未找到可关联的 Java 学员账号', { phone: maskPhone(phone) });
    return null;
  }
}

interface CreateAccountInput {
  openid?: string | null;
  unionid?: string | null;
  cellPhone?: string | null;
  name?: string | null;
  icon?: string | null;
}

/**
 * 创建小程序账号。
 *
 * 并发首登的处理：两个请求可能同时发现"openid 不存在"然后都去 INSERT，
 * 后一个会撞 `uk_mp_openid` 唯一键报 ER_DUP_ENTRY。这里**捕获重复键后回查**，
 * 而不是先 SELECT 再 INSERT 指望它不出问题 ——
 * 那是最典型的 check-then-act 竞态，微信登录场景下（用户连点两次）很容易触发。
 */
async function createAccount(input: CreateAccountInput): Promise<MpAccountRow> {
  const id = nextId();
  const linkUserId = input.cellPhone ? await findLegacyStudentId(input.cellPhone) : null;

  try {
    await execute(
      'user',
      'INSERT INTO mp_account (id, openid, unionid, cell_phone, name, icon, link_user_id, status, last_login_time) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, 1, NOW())',
      [
        id,
        input.openid ?? null,
        input.unionid ?? null,
        input.cellPhone ?? null,
        input.name ?? null,
        input.icon ?? null,
        linkUserId,
      ]
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (!/ER_DUP_ENTRY|Duplicate entry/i.test(message)) throw e;
    // 竞态：别人已经建好了。回查一次即可（这正是唯一键存在的意义）
    // openid 与手机号都是个人信息，日志里只留可对账的首尾（routes/auth.ts 的注释
  // 本来就写着"不打 code / openid"，这里把它变成真的）
  logger.info('账号已存在（并发创建），回查复用', {
    openid: maskSecret(input.openid),
    cellPhone: maskPhone(input.cellPhone),
  });
    const existing = input.openid
      ? await findAccountByOpenid(input.openid)
      : input.cellPhone
        ? await findAccountByPhone(input.cellPhone)
        : null;
    if (!existing) throw AppError.internal('账号创建冲突且回查不到记录，请重试', e);
    return existing;
  }

  const created = await findAccountById(id);
  if (!created) throw AppError.internal('账号创建后回查失败，请重试');
  return created;
}

/** 补全登录时才能拿到的字段（手机号/昵称），并在拿到手机号后补做一次主账号关联 */
async function touchLogin(account: MpAccountRow, patch: { cellPhone?: string; name?: string; icon?: string }): Promise<MpAccountRow> {
  const accountId = toId(account.id);
  const sets: string[] = ['last_login_time = NOW()'];
  const params: SqlParam[] = [];

  if (patch.cellPhone && toStr(account.cell_phone) === null) {
    // 手机号是唯一键，可能已被同一个人另一条记录占用：先查再写
    const occupied = await findAccountByPhone(patch.cellPhone);
    if (!occupied) {
      sets.push('cell_phone = ?');
      params.push(patch.cellPhone);
      // 补做关联：之前没有手机号所以没关联上，现在可以了
      if (toIdOrNull(account.link_user_id) === null) {
        const legacyId = await findLegacyStudentId(patch.cellPhone);
        if (legacyId) {
          sets.push('link_user_id = ?');
          params.push(legacyId);
        }
      }
    } else {
      logger.warn('手机号已绑定到其它小程序账号，跳过绑定', {
    accountId,
    cellPhone: maskPhone(patch.cellPhone),
  });
    }
  }
  if (patch.name && toStr(account.name) === null) {
    sets.push('name = ?');
    params.push(patch.name);
  }
  if (patch.icon && toStr(account.icon) === null) {
    sets.push('icon = ?');
    params.push(patch.icon);
  }

  params.push(accountId);
  await execute('user', `UPDATE mp_account SET ${sets.join(', ')} WHERE id = ?`, params);

  const refreshed = await findAccountById(accountId);
  if (!refreshed) throw AppError.internal('登录后回查账号失败');
  return refreshed;
}

function assertActive(row: MpAccountRow): void {
  if (toNumber(row.status, 1) !== 1) {
    throw AppError.forbidden('账号已被禁用，请联系管理员');
  }
}

/**
 * 组装登录结果：短 TTL 的访问令牌 + 一条新的 refresh 链。
 *
 * ⚠️ 两者的**铁律**：refresh 链元数据里记的 `currentJti` 必须是这里签发的
 * 那个 access token 的 jti。重放检测触发时靠它把"当前这条 access token"
 * 一起拉黑 —— 记错了的话，攻击者手里那张 access token 会在链被吊销后
 * 继续有效到自然过期（最长 `JWT_EXPIRE_SECONDS`）。
 */
async function buildLoginResult(row: MpAccountRow): Promise<LoginResult> {
  const view = toAccountView(row);
  const { token, expiresIn, jti } = issueToken({
    accountId: view.accountId,
    userId: view.userId,
    type: 'mp',
  });

  let refreshToken: string | null = null;
  let refreshExpiresIn = 0;
  try {
    const chain = await issueRefreshChain({ accountId: view.accountId, userId: view.userId, accessJti: jti });
    refreshToken = chain.token;
    refreshExpiresIn = chain.expiresIn;
  } catch (e) {
    // 见 LoginResult.refreshToken 的注释：降级签发而不是让登录失败
    logger.warn('签发 refresh token 失败，本次登录只签发访问令牌（会话到期后需重新登录）', {
      accountId: view.accountId,
      err: e,
    });
  }

  return { token, expiresIn, refreshToken, refreshExpiresIn, userInfo: view };
}

/** 刷新接口的返回：与登录同形（前端登录页/刷新逻辑可以共用一套解析） */
export interface RefreshResult {
  token: string;
  expiresIn: number;
  refreshToken: string;
  refreshExpiresIn: number;
  userInfo: AccountView;
}

/**
 * 用 refresh token 换一对新 token。
 *
 * ── 顺序上有一个容易写反的地方 ──
 * 必须**先**生成新的 jti 与新的 refresh token，再执行原子轮换脚本；
 * 反过来（先轮换、再签发）会留下一个窗口：链已经指向"新 hash"，
 * 但 access token 还没签出来，此时若进程崩溃，客户端拿到的是一个
 * 无法对应任何 access token 的 refresh token。
 *
 * ── 失败时的语义（三条，前端都要能读懂）──
 *   · token 无效/已过期        → 401 "登录已失效，请重新登录"（正常过期的用户走这条）
 *   · token 被重复使用（重放） → 401 "检测到凭证被重复使用…"（**并且整条链已被吊销**）
 *   · Redis 不可用             → 503（这个操作必须真的发生，不能降级）
 */
export async function refreshSession(refreshToken: unknown): Promise<RefreshResult> {
  const material = parseRefreshToken(refreshToken);
  if (!material) {
    throw AppError.unauthorized('刷新凭证格式不正确，请重新登录');
  }

  // 预生成 jti：它要在轮换脚本里被原子地写进链元数据（见 buildLoginResult 的说明）
  const newAccessJti = newJti();

  /**
   * ⚠️ **账号检查必须在轮换之前做** —— 这个顺序是修出来的，写反了极难排查。
   *
   * 原来把检查放在轮换**之后**，后果有两层：
   *   1. 账号被禁用 / 被删 / 数据库抖一下时，`rotateRefreshToken` **已经跑完了**
   *      （旧 hash 已消费、`rtu` 用标记已写下），然后才抛 403；
   *      用户拿同一个 token 重试 → 命中**重放检测** → 整条链被吊销。
   *      用户看到的是"莫名其妙被强制下线"，而真正的原因（账号被禁用）从没告诉他。
   *   2. 每次都留下一条**假的**"账号可能已被入侵"告警 —— 而重放告警是这套方案里
   *      **唯一**的安全信号，被假信号淹没就等于没有。
   *
   * 所以先只读地探出 accountId、把账号检查做完，确认没问题再动状态。
   * `peekChainAccountId` 返回 null（链不存在/已过期）与轮换脚本的 `invalid`
   * 语义完全一致，不会多泄露"这个 chainId 存不存在"。
   */
  const chainAccountId = await peekChainAccountId(material.chainId);
  if (!chainAccountId) {
    logger.info('refresh token 无效或已过期（链不存在）', { chainId: material.chainId });
    throw AppError.unauthorized('登录已失效，请重新登录');
  }
  /** 账号不存在 → 401（unauthorized）；账号被禁用 → 403（forbidden）。
   *  两者语义不同、前端按 code 分支处理，所以不能合并。
   *  这一步在轮换之前，失败时**不会**消费掉用户的 refresh token。 */
  const account = await getAccount(chainAccountId);

  const { outcome, next } = await rotateRefreshToken(material, newAccessJti);

  if (outcome.status === 'invalid') {
    logger.info('refresh token 无效或已过期', { chainId: material.chainId });
    throw AppError.unauthorized('登录已失效，请重新登录');
  }

  if (outcome.status === 'replay') {
    /**
     * 🔴 重放检测：这是整套 refresh 轮换方案里**唯一真正提升安全性**的部分。
     *
     * 触发条件：一个"曾经被用掉"的 refresh token 又出现了。合理解释只有两种：
     *   1. 凭证已泄露，攻击者在用旧 token 换取新会话；
     *   2. 客户端实现有问题（没做单飞、并发刷新用同一个 token）。
     * 两种情况的正确处理都是**整条链吊销 + 强制重新登录** ——
     * 宁可让用户重新登录一次，也不能让一个可能已被窃取的会话继续续命。
     *
     * 日志用 warn 级别并带上 chainId/accountId（不带 token 本身）：
     * 这类事件应当被监控告警捡走，它是"账号可能已被入侵"的唯一信号。
     */
    logger.warn('检测到 refresh token 重放，已吊销整条 refresh 链（强制重新登录）', {
      accountId: outcome.accountId,
      chainId: material.chainId,
      hint: '若同一账号反复出现，请排查客户端是否并发刷新（前端必须单飞）或凭证是否泄露',
    });
    if (outcome.revokedJti) {
      // 顺手把配对的 access token 拉黑，把残余窗口从"最长一个 TTL"压到 0
      await revokeToken(outcome.revokedJti, Math.floor(Date.now() / 1000) + env.auth.expireSeconds);
    }
    throw AppError.unauthorized('检测到登录凭证被重复使用，为保护账号安全已强制下线，请重新登录');
  }

  // ── 轮换成功 ──
  // 账号在轮换**之前**已经查过一次（见上面的说明），这里直接复用那次结果。
  // ⚠️ 不要在这里"再查一次"当作安全兜底 —— 那时轮换已经发生，
  // 一旦这里抛错就会留下"token 被消费了但用户没拿到新 token"的坏状态，
  // 用户重试还会被判定为重放。要兜底就往前兜（已经在前面兜住了）。
  const { token, expiresIn } = issueToken({
    accountId: account.accountId,
    userId: account.userId,
    type: 'mp',
    jti: newAccessJti,
  });

  logger.debug('refresh 轮换成功', { accountId: account.accountId, chainId: material.chainId });
  return {
    token,
    expiresIn,
    refreshToken: next.token,
    refreshExpiresIn: env.auth.refreshExpireSeconds,
    userInfo: account,
  };
}

/**
 * 登出时的会话清理。
 *
 * 老实现只拉黑 access token（jti 黑名单），**漏掉了 refresh token** ——
 * 那等于"退出登录后，30 天内还能用 refresh 换出新的 access token"，
 * 是个静默的后门。这里补上，并且分两种情况：
 *   · 客户端带了 refreshToken：只吊销**这一条**会话（其它设备不受影响）；
 *   · 没带（老客户端 / 手工调用）：吊销该账号的**全部**会话。
 *     为什么选"杀多"而不是"放过"：登出的语义就是"我退出了"，
 *     留下一条能续命的会话比让用户多登录一次代价大得多。
 *
 * @returns 吊销结果，放进登出响应体里（便于前端/排查看清到底发生了什么）
 */
export async function revokeSessionOnLogout(
  refreshToken: unknown,
  accountId: string
): Promise<{ mode: 'chain' | 'all' | 'none'; chains: number }> {
  const material = parseRefreshToken(refreshToken);
  if (material) {
    await revokeRefreshChain(material.chainId);
    return { mode: 'chain', chains: 1 };
  }

  const revoked = await revokeAllRefreshChains(accountId);
  // 其它设备手里那张 access token 也顺手拉黑：否则"全部登出"之后
  // 它们还能用旧 access token 继续操作到自然过期
  const expSeconds = Math.floor(Date.now() / 1000) + env.auth.expireSeconds;
  for (const jti of revoked.jtis) {
    await revokeToken(jti, expSeconds);
  }
  return { mode: revoked.chains > 0 ? 'all' : 'none', chains: revoked.chains };
}

/** 微信 code 登录 */
export async function wxLogin(code: string, clientInfo?: { name?: string; icon?: string }): Promise<LoginResult> {
  const session = await exchangeCode(code);

  let account = await findAccountByOpenid(session.openid);
  if (!account) {
    account = await createAccount({
      openid: session.openid,
      unionid: session.unionid,
      name: clientInfo?.name ?? null,
      icon: clientInfo?.icon ?? null,
    });
    logger.info('微信首次登录，已创建小程序账号', { accountId: toId(account.id) });
  }
  assertActive(account);

  // unionid / 昵称头像可能在后续登录才拿到，补全一次
  const patch: { name?: string; icon?: string } = {};
  if (clientInfo?.name) patch.name = clientInfo.name;
  if (clientInfo?.icon) patch.icon = clientInfo.icon;
  account = await touchLogin(account, patch);

  if (session.unionid && toStr(account.unionid) === null) {
    await execute('user', 'UPDATE mp_account SET unionid = ? WHERE id = ? AND unionid IS NULL', [
      session.unionid,
      toId(account.id),
    ]);
  }
  return buildLoginResult(account);
}

/** 手机号一键登录 */
export async function phoneLogin(phoneCode: string): Promise<LoginResult> {
  const phone = await exchangePhoneNumber(phoneCode);

  let account = await findAccountByPhone(phone);
  if (!account) {
    account = await createAccount({ cellPhone: phone });
    logger.info('手机号首次登录，已创建小程序账号', {
      accountId: toId(account.id),
      linked: toIdOrNull(account.link_user_id) !== null,
    });
  }
  assertActive(account);
  account = await touchLogin(account, { cellPhone: phone });
  return buildLoginResult(account);
}

/** 读取当前账号（/api/auth/me） */
export async function getAccount(accountId: string): Promise<AccountView> {
  const row = await findAccountById(accountId);
  if (!row) throw AppError.unauthorized('账号不存在，请重新登录');
  assertActive(row);
  return toAccountView(row);
}

// ==================== 登出 / token 吊销 ====================
// JWT 是无状态的，"登出"必须靠外部状态。用 Redis 存被吊销的 jti，
// TTL 设为 token 剩余有效期 —— token 自然过期后这条记录就没用了，
// 不设 TTL 的话黑名单会无限增长。

const REVOKE_KEY_PREFIX = 'mp:auth:revoked:';

export async function revokeToken(jti: string, expSeconds: number): Promise<void> {
  const ttl = Math.max(1, expSeconds - Math.floor(Date.now() / 1000));
  try {
    await getRedis().set(`${REVOKE_KEY_PREFIX}${jti}`, '1', 'EX', ttl);
  } catch (e) {
    // ⚠️ 这里**刻意选择失败即报错**（而不是静默成功）：
    // 登出是用户主动发起的、有明确预期结果的动作。Redis 挂了却回 "登出成功"，
    // 用户以为已经退出、实际 token 仍然有效 —— 这是安全问题，不能糊过去。
    logger.warn('登出时写入吊销名单失败', { err: e });
    throw AppError.dependency('登出失败：会话存储暂时不可用，请稍后重试');
  }
}

/**
 * token 是否已被吊销。
 *
 * 降级策略：Redis 不可用时**放行**（fail-open），并记 warn。
 * 权衡说明：另一种选择是 fail-closed（Redis 挂了所有请求 401），
 * 那意味着一次 Redis 抖动会把全部在线用户踢下线 —— 对这个小程序来说
 * 可用性损失远大于"个别已登出的 token 在 Redis 故障期间仍可用"的风险
 * （token 本身仍有有效期上限）。这是**明确的取舍**，不是遗漏。
 */
export async function isTokenRevoked(jti: string): Promise<boolean> {
  if (!isRedisReady()) {
    logger.warn('Redis 不可用，跳过 token 吊销检查（fail-open）', { jti });
    return false;
  }
  const value = await tryRedis(async (redis) => redis.get(`${REVOKE_KEY_PREFIX}${jti}`), null);
  return value !== null;
}

// ==================== 关于"签名公钥登记" ====================
// 这里曾经有 registerSignKey / findSignKey / listSignKeys 三个函数，
// 服务于 `mp_sign_key` 表与 ES256 请求签名。现已随"小程序端不做请求签名"的
// 决策一并删除（论证见 docs/why-no-request-signing.md）。
// 不要再把这套加回来 —— 小程序没有安全存储私钥的地方，加了也不产生安全收益。

/** 账号表是否已建好 —— /health 用来区分"服务挂了"和"迁移没跑" */
export async function checkAccountTable(): Promise<{ ok: boolean; error?: string }> {
  try {
    await queryOne<RowDataPacket>('user', 'SELECT 1 FROM mp_account LIMIT 1');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
