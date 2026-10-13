/**
 * 微信小程序服务端接口调用（code2session 系列 + 手机号解密）。
 *
 * 与 Java 侧 `tj-auth/.../Utils/WxMiniappClient.java` 的错误码翻译**刻意保持一致**，
 * 这样同一句提示在两端含义相同，用户看到的话术不会变。
 *
 * ── 三个必须知道的坑（与 Java 侧注释同源，这里再写一遍因为它真的太容易踩）──
 * 1. **微信的错误用 HTTP 200 + `errcode` 表达**。只看 HTTP 状态码会把
 *    "invalid code" 当成功，然后拿着 null openid 继续往下走，
 *    最终表现为"登录成功但用户数据错乱"。
 * 2. **`code` 是一次性的**（第二次调用报 40163）。这个信息必须传达到前端，
 *    否则前端会当网络问题一直重试同一个 code。
 * 3. **`session_key` 绝不能外传**，它是解密敏感数据的密钥。本模块只在内部持有。
 */
import { env, isWxConfigured } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { fetchWithTimeout, parseJson } from '../utils/http.js';
import { logger } from '../utils/logger.js';
import { getRedis, isRedisReady } from '../db/redis.js';

interface Code2SessionResponse {
  errcode?: number;
  errmsg?: string;
  openid?: string;
  session_key?: string;
  unionid?: string;
}

interface AccessTokenResponse {
  errcode?: number;
  errmsg?: string;
  access_token?: string;
  expires_in?: number;
}

interface PhoneNumberResponse {
  errcode?: number;
  errmsg?: string;
  phone_info?: {
    phoneNumber?: string;
    purePhoneNumber?: string;
    countryCode?: string;
  };
}

export interface WxSession {
  openid: string;
  unionid: string | null;
  /** ⚠️ 仅服务端内部使用，不要放进任何响应体 */
  sessionKey: string | null;
}

/**
 * 未配置凭据时给出**说得清**的错误，而不是带着空 appid 去调微信，
 * 让调用方收到一个看不懂的 `errcode 40013`。
 * 用 503（服务端配置问题）而不是 400：这不是调用方传错了参数。
 */
function requireConfigured(): void {
  if (!isWxConfigured()) {
    throw AppError.notConfigured(
      '服务端未配置微信小程序凭据（环境变量 WX_MINIAPP_APPID / WX_MINIAPP_SECRET），' +
        '当前无法完成微信登录。请联系管理员在部署环境补全配置后重试。'
    );
  }
}

/**
 * 把微信错误码翻译成**能指导用户下一步动作**的提示。
 * 只覆盖会真实遇到的几个；未知错误码原样带上 errmsg，便于排查。
 */
export function describeWxError(errcode: number, errmsg?: string): string {
  switch (errcode) {
    case 40013:
      return '服务端配置的 AppID 无效，请检查 WX_MINIAPP_APPID';
    case 40125:
      return '服务端配置的 AppSecret 无效，请检查 WX_MINIAPP_SECRET';
    case 40029:
      return '微信登录 code 无效，请重新点击登录';
    case 40163:
      // code 一次性，重试必须重新 wx.login()
      return '微信登录 code 已被使用过，请重新点击登录（每次登录都需要重新获取 code）';
    case 45011:
      return '操作过于频繁，请稍后再试';
    case 40226:
      return '该微信账号被限制登录，请联系微信客服';
    case -1:
      return '微信服务繁忙，请稍后重试';
    default:
      return `微信登录失败：${errmsg ?? `未知错误 ${errcode}`}`;
  }
}

/**
 * code2session：用登录 code 换 openid。
 *
 * @param code `wx.login()` 返回的 code
 * @throws AppError 未配置凭据 / 网络异常 / 微信返回错误码
 */
export async function exchangeCode(code: string): Promise<WxSession> {
  requireConfigured();
  if (typeof code !== 'string' || code.trim() === '') {
    throw AppError.badRequest('缺少微信登录 code');
  }

  const url =
    `${env.wx.code2SessionUrl}?appid=${encodeURIComponent(env.wx.appid)}` +
    `&secret=${encodeURIComponent(env.wx.secret)}` +
    `&js_code=${encodeURIComponent(code.trim())}` +
    `&grant_type=authorization_code`;

  const { text } = await fetchWithTimeout(url, { action: '调用微信 code2session' });
  const payload = parseJson<Code2SessionResponse>(text, '微信 code2session');

  // 见文件头第 1 条：微信用 HTTP 200 + errcode 表达失败，必须显式判断
  if (payload.errcode !== undefined && payload.errcode !== 0) {
    logger.warn('微信 code2session 返回错误', { errcode: payload.errcode, errmsg: payload.errmsg });
    throw AppError.badRequest(describeWxError(payload.errcode, payload.errmsg));
  }
  if (!payload.openid) {
    // 正常响应必然带 openid；走到这里说明返回体结构与预期不符
    logger.warn('微信 code2session 未返回 openid', { keys: Object.keys(payload) });
    throw AppError.dependency('微信未返回 openid，请稍后重试');
  }

  return {
    openid: payload.openid,
    unionid: payload.unionid ?? null,
    sessionKey: payload.session_key ?? null,
  };
}

// ==================== 手机号一键登录 ====================
// 注意与 code2session 的**接口形态差异**：
//   code2session  = GET  + 无鉴权（appid/secret 直接进 query）
//   getuserphonenumber = POST + 需要 access_token（access_token 要另行获取并缓存）
// Java 侧当时没接这一步（注释里写了"需要先实现 access_token 获取与缓存"），
// 这里补全，因为不做完"手机号一键登录"就是半个功能。

const ACCESS_TOKEN_CACHE_KEY = 'mp:wx:access_token';
let memoryToken: { token: string; expiresAt: number } | null = null;

/**
 * 获取微信 access_token（带缓存）。
 *
 * ⚠️ 微信对 access_token 有**全局唯一 + 频率限制**：重复获取会让上一次的失效，
 * 且 5 分钟内获取次数有限。所以必须缓存，不能每次登录都去取。
 * 缓存优先 Redis（多 worker 共享，cluster 下这是必须的 ——
 * 只用进程内存的话 N 个 worker 会各自去取，直接触发微信的频率限制），
 * Redis 不可用时退回进程内存（至少保证单 worker 内不重复取）。
 * 过期时间用 `expires_in - 300`，留 5 分钟安全边际，避免"刚好在过期瞬间用"。
 */
async function getAccessToken(): Promise<string> {
  requireConfigured();

  if (isRedisReady()) {
    try {
      const cached = await getRedis().get(ACCESS_TOKEN_CACHE_KEY);
      if (cached) return cached;
    } catch (e) {
      logger.debug('读取 access_token 缓存失败，继续走获取流程', { err: e });
    }
  } else if (memoryToken && memoryToken.expiresAt > Date.now()) {
    return memoryToken.token;
  }

  const url =
    `https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential` +
    `&appid=${encodeURIComponent(env.wx.appid)}&secret=${encodeURIComponent(env.wx.secret)}`;

  const { text } = await fetchWithTimeout(url, { action: '获取微信 access_token' });
  const payload = parseJson<AccessTokenResponse>(text, '微信 access_token');

  if (payload.errcode !== undefined && payload.errcode !== 0) {
    throw AppError.notConfigured(
      `获取微信 access_token 失败：${describeWxError(payload.errcode, payload.errmsg)}`
    );
  }
  if (!payload.access_token) {
    throw AppError.dependency('微信未返回 access_token，请稍后重试');
  }

  const ttlSeconds = Math.max(60, (payload.expires_in ?? 7200) - 300);
  memoryToken = { token: payload.access_token, expiresAt: Date.now() + ttlSeconds * 1000 };
  if (isRedisReady()) {
    try {
      await getRedis().set(ACCESS_TOKEN_CACHE_KEY, payload.access_token, 'EX', ttlSeconds);
    } catch (e) {
      logger.debug('写入 access_token 缓存失败（不影响本次登录）', { err: e });
    }
  }
  return payload.access_token;
}

/**
 * 用手机号授权 code 换取手机号。
 *
 * @param phoneCode `getPhoneNumber` 回调里返回的 code（注意：**不是**加密数据，
 *                  新版接口用 code 而不是 encryptedData/iv）
 */
export async function exchangePhoneNumber(phoneCode: string): Promise<string> {
  requireConfigured();
  if (typeof phoneCode !== 'string' || phoneCode.trim() === '') {
    throw AppError.badRequest('缺少手机号授权 code');
  }

  const accessToken = await getAccessToken();
  const url = `https://api.weixin.qq.com/wxa/business/getuserphonenumber?access_token=${encodeURIComponent(accessToken)}`;

  const { text } = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: phoneCode.trim() }),
    action: '获取微信手机号',
  });
  const payload = parseJson<PhoneNumberResponse>(text, '微信手机号接口');

  if (payload.errcode !== undefined && payload.errcode !== 0) {
    logger.warn('微信手机号接口返回错误', { errcode: payload.errcode, errmsg: payload.errmsg });
    // 42001/40001 一般是 access_token 失效：清掉缓存让下次重新取
    if ([40001, 40014, 42001].includes(payload.errcode)) {
      memoryToken = null;
      if (isRedisReady()) {
        try {
          await getRedis().del(ACCESS_TOKEN_CACHE_KEY);
        } catch {
          /* 清缓存失败不影响错误返回 */
        }
      }
      throw AppError.dependency('微信登录态已失效，请重新点击登录');
    }
    throw AppError.badRequest(describeWxError(payload.errcode, payload.errmsg));
  }

  const phone = payload.phone_info?.purePhoneNumber ?? payload.phone_info?.phoneNumber;
  if (!phone) {
    throw AppError.dependency('微信未返回手机号，请稍后重试');
  }
  return phone;
}
