/**
 * BFF -> Java 网关的短 TTL access token。
 *
 * 小程序客户端持有 BFF 自己验证的 HS256 token。BFF 用独立 RS256 私钥
 * 给 Java 网关签发短期学员委托凭证，该凭证只在服务端传递。
 *
 * 缓存策略：
 *   - 记录令牌的 exp，剩余寿命不足 30s 就提前重签，避免把将过期的令牌发出去；
 *   - 异步路径按 userId 单飞：同一用户同一时刻只会有一个签名任务，
 *     gatewayRequest 的 401 刷新与并发请求共用这次签名。
 */
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { dpopJkt } from './dpop.service.js';

/** 剩余寿命低于该值即提前刷新（秒） */
const REFRESH_SKEW_SECONDS = 30;

interface CachedToken {
  token: string;
  /** JWT 的 exp（epoch 秒），与 payload.exp 一致 */
  expiresAt: number;
}

const cache = new Map<string, CachedToken>();
/** 单飞：同一 userId 正在进行的签名任务；401 强制刷新也复用这里 */
const inFlight = new Map<string, Promise<CachedToken>>();
let privateKey: string | null = null;
/** 诊断/冒烟用：本进程累计签名次数 */
let signCount = 0;

function base64Url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

function loadPrivateKey(): string {
  if (privateKey !== null) return privateKey;
  const path = resolve(process.cwd(), env.gateway.privateKeyPath);
  try {
    privateKey = readFileSync(path, 'utf8');
    return privateKey;
  } catch (e) {
    throw AppError.notConfigured(
      `BFF 下游签名私钥不可读：${env.gateway.privateKeyPath}。` +
        '请将 GATEWAY_JWT_PRIVATE_KEY_PATH 指向 BFF 专用委托私钥。',
    );
  }
}

function rawJson(value: string): unknown {
  const rawJsonFactory = (JSON as unknown as {
    rawJSON?: (text: string) => unknown;
  }).rawJSON;
  return rawJsonFactory ? rawJsonFactory(value) : value;
}

function normalizeUserId(userId: string): string {
  const normalized = userId.trim();
  if (!/^\d+$/.test(normalized)) {
    throw AppError.internal('BFF 用户 id 不是合法整数，无法生成下游访问令牌');
  }
  return normalized;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** 只有剩余寿命大于 30s 才算新鲜，否则当作未命中提前重签 */
function readFresh(normalized: string, now: number): CachedToken | null {
  const cached = cache.get(normalized);
  if (cached && cached.expiresAt - now > REFRESH_SKEW_SECONDS) return cached;
  return null;
}

/**
 * 签发并缓存令牌。
 *
 * userId 使用 JSON.rawJSON 写入，避免 19 位雪花 id 经过 JS Number 后丢精度。
 * Node 22+ 原生支持 JSON.rawJSON；若运行在更老版本则退回字符串，
 * auth0/java-jwt 的 Claim#asLong() 会把数字字符串转成 Long。
 */
function signToken(normalized: string, now: number): CachedToken {
  const expiresAt = now + env.gateway.tokenTtlSeconds;
  const header = {
    alg: 'RS256',
    typ: 'JWT',
  };
  const payload = {
    iss: env.gateway.issuer,
    aud: 'tj-gateway',
    userId: rawJson(normalized),
    roleId: env.gateway.roleId,
    roleName: env.gateway.roleName,
    type: 2,
    tokenType: 'access',
    loginScope: 'user',
    // DPoP：把 BFF 进程内 EC 公钥的指纹写进 cnf，网关按它校验每请求 proof 的 jkt
    cnf: { jkt: dpopJkt },
    iat: now,
    exp: expiresAt,
  };

  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(payload))}`;
  let signature: string;
  try {
    signature = createSign('RSA-SHA256')
      .update(signingInput)
      .sign(loadPrivateKey(), 'base64url');
  } catch (e) {
    throw AppError.internal('BFF 下游访问令牌签名失败', e);
  }

  signCount += 1;
  return { token: `${signingInput}.${signature}`, expiresAt };
}

/**
 * 单飞签发：同一个 userId 只会创建一个任务，后来者直接复用它的 Promise。
 * force=true 时跳过缓存检查（401 刷新场景），但没有进行中的任务才重签。
 */
function issueToken(normalized: string, force: boolean): Promise<CachedToken> {
  const pending = inFlight.get(normalized);
  if (pending) return pending;

  const task = (async () => {
    if (!force) {
      const cached = readFresh(normalized, nowSeconds());
      if (cached) return cached;
    }
    const now = nowSeconds();
    const entry = signToken(normalized, now);
    cache.set(normalized, entry);
    return entry;
  })();

  inFlight.set(normalized, task);
  const clear = (): void => {
    if (inFlight.get(normalized) === task) inFlight.delete(normalized);
  };
  task.then(clear, clear);
  return task;
}

/** 同步取令牌（保持既有调用方签名不变）。 */
export function getGatewayToken(userId: string): string {
  const normalized = normalizeUserId(userId);
  const now = nowSeconds();
  const cached = readFresh(normalized, now);
  if (cached) return cached.token;

  const entry = signToken(normalized, now);
  cache.set(normalized, entry);
  return entry.token;
}

/** 异步取令牌：带单飞，并发请求不会重复签名。 */
export async function getGatewayTokenAsync(userId: string): Promise<string> {
  const normalized = normalizeUserId(userId);
  const now = nowSeconds();
  const cached = readFresh(normalized, now);
  if (cached) return cached.token;

  const entry = await issueToken(normalized, false);
  return entry.token;
}

/**
 * 强制刷新令牌（401 后使用）。
 * 已有签名任务时直接复用，避免同一次 401 风暴触发多轮签名。
 */
export async function refreshGatewayToken(userId: string): Promise<string> {
  const normalized = normalizeUserId(userId);
  if (!inFlight.has(normalized)) cache.delete(normalized);
  const entry = await issueToken(normalized, true);
  return entry.token;
}

/** 诊断/冒烟用：缓存规模、在途签名数与累计签名次数。 */
export function gatewayTokenCacheStats(): {
  cachedUsers: number;
  inFlight: number;
  signed: number;
} {
  return {
    cachedUsers: cache.size,
    inFlight: inFlight.size,
    signed: signCount,
  };
}

/** 测试/密钥轮换时清理缓存 */
export function clearGatewayTokenCache(): void {
  cache.clear();
  inFlight.clear();
  privateKey = null;
  signCount = 0;
}
