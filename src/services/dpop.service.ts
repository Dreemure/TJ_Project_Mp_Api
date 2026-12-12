/**
 * BFF -> Java 网关的 DPoP 证明。
 *
 * 委托令牌用进程内 EC P-256 密钥绑定（令牌里写 cnf.jkt），每个网关请求再附一份
 * proof（htm/htu/iat/jti/ath），网关据此确认请求来自持有该密钥的 BFF。
 * 密钥只留在内存：委托令牌 TTL 只有几分钟，进程重启后旧令牌一并失效。
 */
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

const jwk = publicKey.export({ format: 'jwk' }) as {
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
    .sign({ key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${signature.toString('base64url')}`;
}
