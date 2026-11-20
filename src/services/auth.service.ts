/**
 * 账号与会话：微信登录、手机号登录、登出、身份解析。
 *
 * ── 身份模型（这是本项目最需要说清的一处设计，务必读完再改）──
 * 数据库里共存两套用户 id：
 *   · `mp_account.id`   —— 小程序账号 id（本服务自己发号，雪花）
 *   · `tj_user.user.id` —— Java 侧的学员 id，`tj_learning.learning_lesson`、
 *                          `tj_trade.order` 等业务表用的都是**这个** id
 *
 * Java 用户表有自己的微信绑定字段。BFF 把小程序账号和微信身份保存在
 * `mp_account`，通过 Java 用户服务查找可关联的账号。
 *
 * 解决方式（一处集中，不散落）：
 *   · 登录成功后把 `mp_account.id` 写进 token 的 `sub`；
 *   · 若 Java 用户服务按手机号查到账号，将其 id 保存到 `mp_account.link_user_id`；
 *   · 业务用的 user id 一律由 {@link resolveUserId} 给出：
 *     `link_user_id ?? mp_account.id`。
 *
 * 效果：老学员用手机号登录能看到自己原有的课程与订单（数据连续）；
 * 纯新用户则完全独立，不污染 Java 侧账号表 —— 正好对应
 * "小程序直连 Elysia、token 自己签发"的边界。
 */
import type { RowDataPacket } from 'mysql2/promise';
import { type SqlParam, execute, queryOne } from '../db/mysql.js';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { issueToken } from '../utils/jwt.js';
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
  /** 是否已关联到 Java 账号 */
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
  /** 当前登录成功时会签发刷新令牌。会话存储不可用时登录失败。 */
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
 * 通过 Java 用户服务按手机号查找用户 ID。当前查询条件只有手机号盲索引。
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

/** 创建会话后签发属于它的访问令牌和刷新令牌。 */
async function buildLoginResult(row: MpAccountRow): Promise<LoginResult> {
  const view = toAccountView(row);
  try {
    const chain = await issueRefreshChain(view.accountId);
    const { token, expiresIn } = issueToken({
      accountId: view.accountId,
      userId: view.userId,
      sessionId: chain.chainId,
    });
    return { token, expiresIn, refreshToken: chain.token, refreshExpiresIn: chain.expiresIn, userInfo: view };
  } catch (error) {
    throw AppError.dependency('会话存储暂时不可用，无法登录', error);
  }
}

/** 刷新接口的返回：与登录同形（前端登录页/刷新逻辑可以共用一套解析） */
export interface RefreshResult {
  token: string;
  expiresIn: number;
  refreshToken: string;
  refreshExpiresIn: number;
  userInfo: AccountView;
}

/** 签发同一会话的新凭证。账号检查先于轮换，避免查询失败导致旧票据被消费。 */
export async function refreshSession(refreshToken: unknown): Promise<RefreshResult> {
  const material = parseRefreshToken(refreshToken);
  if (!material) {
    throw AppError.unauthorized('刷新凭证格式不正确，请重新登录');
  }

  const chainAccountId = await peekChainAccountId(material.chainId);
  if (!chainAccountId) {
    logger.info('refresh token 无效或已过期（链不存在）', { chainId: material.chainId });
    throw AppError.unauthorized('登录已失效，请重新登录');
  }
  const account = await getAccount(chainAccountId);

  const { status, next } = await rotateRefreshToken(material, chainAccountId);

  if (status === 'invalid') {
    logger.info('refresh token 无效或已过期', { chainId: material.chainId });
    throw AppError.unauthorized('登录已失效，请重新登录');
  }

  if (status === 'replay') {
    logger.warn('检测到 refresh token 重放，已吊销整条 refresh 链（强制重新登录）', {
      accountId: chainAccountId,
      chainId: material.chainId,
      hint: '若同一账号反复出现，请排查客户端是否并发刷新（前端必须单飞）或凭证是否泄露',
    });
    throw AppError.unauthorized('检测到登录凭证被重复使用，为保护账号安全已强制下线，请重新登录');
  }

  const { token, expiresIn } = issueToken({
    accountId: account.accountId,
    userId: account.userId,
    sessionId: material.chainId,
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

/** 撤销经过认证的当前会话，或撤销该账号的全部会话。 */
export async function revokeSessionOnLogout(
  sessionId: string,
  accountId: string,
  all: boolean
): Promise<{ mode: 'chain' | 'all' | 'none'; chains: number }> {
  if (all) {
    const chains = await revokeAllRefreshChains(accountId);
    return { mode: chains > 0 ? 'all' : 'none', chains };
  }
  const removed = await revokeRefreshChain(sessionId, accountId);
  return removed ? { mode: 'chain', chains: 1 } : { mode: 'none', chains: 0 };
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

  // 登录时更新提供的昵称和头像。unionid 只在尚未绑定时补写。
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
