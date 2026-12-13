/**
 * BFF -> Java 网关的 DPoP 证明。
 *
 * 委托令牌用 EC P-256 密钥绑定（令牌里写 cnf.jkt），每个网关请求再附一份
 * proof（htm/htu/iat/jti/ath），网关据此确认请求来自持有该密钥的 BFF。
 *
 * ── 多副本的关键约束 ──
 * 令牌里的 `cnf.jkt` 是**这把公钥**的指纹。每个副本各自生成临时密钥时，
 * A 副本签的令牌到 B 副本会被网关拒绝，委托令牌缓存也无法跨副本复用。
 * 因此多副本部署必须通过 `GATEWAY_DPOP_PRIVATE_KEY_PATH` 挂载同一把
 * EC P-256（PKCS#8 PEM）私钥；单进程/本地开发留空即可（启动时生成临时密钥）。
 *
 * 私钥只从文件读取，不放进环境变量、也不写 Redis —— 环境变量会出现在
 * `docker inspect`、进程列表和崩溃转储里，Redis 则是另一个需要保护的信任边界。
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  createSign,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { env } from '../config/env.js';

interface DpopKeyPair {
  privateKey: KeyObject;
  publicKey: KeyObject;
  /** ephemeral = 每个进程各自生成；shared = 从配置的文件加载 */
  source: 'ephemeral' | 'shared';
}

function loadKeyPair(): DpopKeyPair {
  const configuredPath = env.gateway.dpopPrivateKeyPath;
  if (configuredPath === '') {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    return { privateKey, publicKey, source: 'ephemeral' };
  }

  const path = resolve(process.cwd(), configuredPath);
  let pem: string;
  try {
    pem = readFileSync(path, 'utf8');
  } catch (e) {
    throw new Error(
      `GATEWAY_DPOP_PRIVATE_KEY_PATH 指向的 DPoP 私钥不可读：${path}。` +
        '多副本必须挂载同一把 EC P-256 私钥；本地开发可以留空以使用临时密钥。',
      { cause: e },
    );
  }

  const privateKey = createPrivateKey(pem);
  if (privateKey.asymmetricKeyType !== 'ec') {
    throw new Error(
      `GATEWAY_DPOP_PRIVATE_KEY_PATH 必须是 EC P-256 私钥，当前类型为 ${privateKey.asymmetricKeyType ?? 'unknown'}`
    );
  }
  const publicKey = createPublicKey(privateKey);
  const jwk = publicKey.export({ format: 'jwk' }) as { crv?: string };
  if (jwk.crv !== 'P-256') {
    throw new Error(`GATEWAY_DPOP_PRIVATE_KEY_PATH 必须使用 P-256 曲线，当前为 ${jwk.crv ?? 'unknown'}`);
  }
  return { privateKey, publicKey, source: 'shared' };
}

const keyPair = loadKeyPair();

/** 暴露给启动日志/健康检查：ephemeral 意味着多副本令牌缓存不能共享。 */
export const dpopKeySource: 'ephemeral' | 'shared' = keyPair.source;

const jwk = keyPair.publicKey.export({ format: 'jwk' }) as {
  kty: string;
  crv: string;
  x: string;
  y: string;
};

function base64Url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

/**
 * RFC 7638 公钥指纹（jkt）。
 *
 * 只取必选成员，按字典序拼成 JSON 后取 SHA-256，再 Base64url 编码；
 * 与前端 Web Crypto、Java DpopUtils 的算法一致。
 */
export const dpopJkt = base64Url(
  createHash('sha256')
    .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
    .digest(),
);

/** 生成一个请求的 DPoP proof（ES256，P1363 编码的 r‖s）。 */
export function buildDpopProof(method: string, path: string, accessToken: string): string {
  const header = {
    typ: 'dpop+jwt',
    alg: 'ES256',
    jwk: { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y },
  };
  const payload = {
    htm: method.toUpperCase(),
    htu: path,
    iat: Math.floor(Date.now() / 1000),
    jti: randomBytes(16).toString('hex'),
    ath: base64Url(createHash('sha256').update(accessToken).digest()),
  };
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(payload))}`;
  const signature = createSign('SHA256')
    .update(signingInput)
    .sign({ key: keyPair.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${signature.toString('base64url')}`;
}
