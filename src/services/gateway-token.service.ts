/**
 * BFF -> Java 网关的短 TTL access token。
 *
 * 小程序客户端持有 BFF 自己验证的 HS256 token。BFF 用独立 RS256 私钥
 * 给 Java 网关签发短期学员委托凭证，该凭证只在服务端传递。
 *
 * 缓存策略（多副本）：
 *   - **本地 Map** 做零网络热缓存；
 *   - **Redis**（键前缀 `mp:gw:token:` + TTL）跨 worker/跨 Pod 共享，
 *     避免每个副本各自签名；
 *   - 记录令牌的 exp，剩余寿命不足 30s 就提前重签，避免把将过期的令牌发出去；
 *   - 异步路径按 userId 单飞：同一进程内同一用户同一时刻只会有一个签名任务。
 *
 * ⚠️ 缓存键带 DPoP 公钥指纹（jkt）：令牌的 `cnf.jkt` 绑定了签名进程的 DPoP
 * 公钥。多副本要真正复用同一份令牌，必须给所有副本配置同一把
 * `GATEWAY_DPOP_PRIVATE_KEY_PATH`；否则各副本 jkt 不同，Redis 里各存各的，
 * 这是**安全正确**的退路，不是缓存失效。
 */
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { env } from '../config/env.js';
import { getResilientStore } from '../db/coordination.js';
import { AppError } from '../utils/errors.js';
import {
  DelegationTokenCache,
  type DelegationToken,
  type TokenCacheStats,
} from './delegation-token-cache.js';
import { dpopJkt, dpopKeySource } from './dpop.service.js';

/** 剩余寿命低于该值即提前刷新（秒），由 DelegationTokenCache 统一处理 */
const REFRESH_SKEW_SECONDS = 30;

let privateKey: string | null = null;

/** 只有第一次取用时才创建：测试可以在不碰 Redis 的情况下替换 store */
let cache: DelegationTokenCache | null = null;

function base64Url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

function loadPrivateKey(): string {
  if (privateKey !== null) return privateKey;
  const path = resolve(process.cwd(), env.gateway.privateKeyPath);
  try {
    privateKey = readFileSync(path, 'utf8');
    return privateKey;
  } catch {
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

/**
 * 签发令牌。
 *
 * userId 使用 JSON.rawJSON 写入，避免 19 位雪花 id 经过 JS Number 后丢精度。
 * Node 22+ 原生支持 JSON.rawJSON；若运行在更老版本则退回字符串，
 * auth0/java-jwt 的 Claim#asLong() 会把数字字符串转成 Long。
 */
function signToken(normalized: string, now: number): DelegationToken {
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
    // DPoP：把 BFF 公钥指纹写进 cnf，网关按它校验每请求 proof 的 jkt。
    // 多副本必须共用同一把 DPoP 私钥，否则这里写进去的 jkt 各副本不同。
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

  return { token: `${signingInput}.${signature}`, expiresAt };
}

function tokenCache(): DelegationTokenCache {
  if (cache === null) {
    cache = new DelegationTokenCache(
      getResilientStore(),
      dpopJkt,
      signToken,
      REFRESH_SKEW_SECONDS,
      nowSeconds,
    );
  }
  return cache;
}

/**
 * 取令牌（本地缓存 → Redis → 单飞签发）。
 *
 * 这是异步函数：多副本共享意味着缓存未命中时有一次 Redis 往返。
 * 原来的同步版本只能在进程内查 Map，跨副本必然各签各的；
 * 400 并发签名对网关是实打实的 CPU 压力，不值得为了少写一个 await 保留。
 */
export async function getGatewayToken(userId: string): Promise<string> {
  const normalized = normalizeUserId(userId);
  const entry = await tokenCache().get(normalized);
  return entry.token;
}

/** 强制刷新令牌（401 后使用）。已有签名任务时直接复用，避免 401 风暴触发多轮签名。 */
export async function refreshGatewayToken(userId: string): Promise<string> {
  const normalized = normalizeUserId(userId);
  const entry = await tokenCache().refresh(normalized);
  return entry.token;
}

/** 诊断/冒烟用：缓存规模、在途签名数与累计签名次数。 */
export function gatewayTokenCacheStats(): TokenCacheStats {
  return tokenCache().stats();
}

/** DPoP 密钥来源：ephemeral 时多副本令牌缓存不共享（启动日志与 /health 会展示） */
export function gatewayDpopKeySource(): 'ephemeral' | 'shared' {
  return dpopKeySource;
}

/** 测试/密钥轮换时清理**本进程**缓存；共享缓存条目按自身 TTL 过期。 */
export function clearGatewayTokenCache(): void {
  cache?.clear();
  cache = null;
  privateKey = null;
}
