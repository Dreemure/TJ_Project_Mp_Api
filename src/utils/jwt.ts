/**
 * 本站 token 的签发与验证（HS256 JWT 格式）。
 *
 * 决策：**Elysia 自己签发、自己验证，Java 侧不参与**（用户拍板）。
 * 所以这里不需要兼容 Java 的 token 格式；用标准 JWT(HS256) 而不是自研格式，
 * 是为了让调试期可以用 jwt.io 直接看载荷，也能将来被任何语言的库接住。
 *
 * 为什么手写而不用 `jsonwebtoken`：
 *   HS256 的核心只有 "HMAC-SHA256(base64url(header) + '.' + base64url(payload))"，
 *   node:crypto 一行就够。少一个依赖 = 少一份供应链风险，
 *   且能显式控制 `timingSafeEqual` 比较签名（防时序侧信道）。
 *
 * 载荷字段（刻意保持精简 —— JWT 是**明文**的，任何人都能解出内容）：
 *   sub  账号 id（字符串！雪花 id 超过 2^53，用 number 会在 JS 侧悄悄丢精度）
 *   uid  业务用户 id（课程/订单/学习表里用的那个 id）
 *   typ  账号类型
 *   jti  token 唯一 id
 *   sid  Redis 会话 ID，用于校验会话是否被撤销
 *   iss / iat / exp
 * ⚠️ 绝不要把手机号、openid 之类敏感信息放进载荷：它是 Base64 而不是加密。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { AppError } from './errors.js';

interface JwtPayload {
  sub: string;
  uid: string;
  typ: string;
  jti: string;
  sid: string;
  iss: string;
  iat: number;
  exp: number;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function sign(data: string): string {
  return createHmac('sha256', env.auth.jwtSecret).update(data).digest('base64url');
}

export interface IssueTokenInput {
  /** 账号 id（mp_account.id） */
  accountId: string;
  /** 业务用户 id（link_user_id 优先，回退账号 id） */
  userId: string;
  sessionId: string;
}

export function issueToken(input: IssueTokenInput): { token: string; expiresIn: number } {
  const now = Math.floor(Date.now() / 1000);
  const payload: JwtPayload = {
    sub: input.accountId,
    uid: input.userId,
    typ: 'mp',
    jti: randomBytes(16).toString('hex'),
    sid: input.sessionId,
    iss: env.auth.issuer,
    iat: now,
    exp: now + env.auth.expireSeconds,
  };

  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const signingInput = `${header}.${body}`;

  return { token: `${signingInput}.${sign(signingInput)}`, expiresIn: env.auth.expireSeconds };
}

/**
 * 验证 token。任何一步不通过都抛 401，并且**错误信息不区分**
 * "签名错" / "已过期" / "格式错" —— 区分开等于给攻击者提供探测反馈。
 * （唯一的例外是"已过期"单独提示，因为它对正常用户是可行动的：重新登录即可。）
 */
export function verifyToken(token: string): JwtPayload {
  const parts = token.split('.');
  if (parts.length !== 3) throw AppError.unauthorized('登录凭证格式不正确，请重新登录');
  const [header, body, signature] = parts as [string, string, string];

  const expected = sign(`${header}.${body}`);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  // timingSafeEqual 要求等长，长度不同直接判失败即可（长度本身不敏感）
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw AppError.unauthorized('登录凭证无效，请重新登录');
  }

  let payload: JwtPayload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as JwtPayload;
  } catch {
    throw AppError.unauthorized('登录凭证内容损坏，请重新登录');
  }

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= now) {
    throw AppError.unauthorized('登录已过期，请重新登录');
  }
  // 校验 iss：防止把别的系统用同一个密钥签出来的 token 当成本站 token 接受
  if (payload.iss !== env.auth.issuer) {
    throw AppError.unauthorized('登录凭证签发方不匹配，请重新登录');
  }
  if (typeof payload.sub !== 'string' || payload.sub === '') {
    throw AppError.unauthorized('登录凭证缺少账号标识，请重新登录');
  }
  if (payload.typ !== 'mp' || typeof payload.jti !== 'string' || !/^[a-f0-9]{32}$/.test(payload.jti)
      || typeof payload.sid !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(payload.sid)) {
    throw AppError.unauthorized('登录会话无效，请重新登录');
  }

  return payload;
}

/** 从 Authorization 头里取出 token；容忍 `Bearer ` 前缀（小程序端两种写法都常见） */
export function extractBearer(headerValue: string | null | undefined): string | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (trimmed === '') return null;
  const match = /^Bearer\s+(.+)$/i.exec(trimmed);
  return match?.[1]?.trim() || trimmed;
}
