/**
 * BFF -> Java 网关的短 TTL access token。
 *
 * 小程序用户持有的是 BFF 自己签发的 HS256 token；Java 网关只认 auth-service
 * 签发的 RS256 token。这里使用 auth 的私钥为当前小程序用户签发一个仅用于
 * 服务端转发的短 TTL token，前端永远看不到它。
 *
 * 生产环境应优先改为 auth-service 内部的 BFF token exchange，并限制网络访问。
 * 当前实现保持 Java 网关与业务代码不变，私钥只挂载到 tj-mp-api Pod。
 */
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';

interface CachedToken {
  token: string;
  expiresAt: number;
}

const cache = new Map<string, CachedToken>();
let privateKey: string | null = null;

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
        '请配置 GATEWAY_JWT_PRIVATE_KEY_PATH 并挂载 auth-service 使用的私钥。',
    );
  }
}

function rawJson(value: string): unknown {
  const rawJsonFactory = (JSON as unknown as {
    rawJSON?: (text: string) => unknown;
  }).rawJSON;
  return rawJsonFactory ? rawJsonFactory(value) : value;
}

/**
 * 为业务 user id 签发短 TTL token。
 *
 * userId 使用 JSON.rawJSON 写入，避免 19 位雪花 id 经过 JS Number 后丢精度。
 * Node 22+ 原生支持 JSON.rawJSON；若运行在更老版本则退回字符串，
 * auth0/java-jwt 的 Claim#asLong() 会把数字字符串转成 Long。
 */
export function getGatewayToken(userId: string): string {
  const normalized = userId.trim();
  if (!/^\d+$/.test(normalized)) {
    throw AppError.internal('BFF 用户 id 不是合法整数，无法生成下游访问令牌');
  }

  const now = Math.floor(Date.now() / 1000);
  const cached = cache.get(normalized);
  if (cached && cached.expiresAt - now > 30) {
    return cached.token;
  }

  const expiresAt = now + env.gateway.tokenTtlSeconds;
  const header = {
    alg: 'RS256',
    typ: 'JWT',
  };
  const payload = {
    iss: env.gateway.issuer,
    userId: rawJson(normalized),
    roleId: env.gateway.roleId,
    roleName: env.gateway.roleName,
    type: 2,
    tokenType: 'access',
    loginScope: 'user',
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

  const token = `${signingInput}.${signature}`;
  cache.set(normalized, { token, expiresAt });
  return token;
}

/** 测试/密钥轮换时清理缓存 */
export function clearGatewayTokenCache(): void {
  cache.clear();
  privateKey = null;
}

