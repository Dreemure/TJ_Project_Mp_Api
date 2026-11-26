import { createVerify } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { getGatewayToken } = await import(
  pathToFileURL(resolve(root, 'dist/services/gateway-token.service.js')).href
)

const userId = '1549025085494521857'
const token = getGatewayToken(userId)
const [header, payload, signature] = token.split('.')
if (!header || !payload || !signature) throw new Error('token is not a three-part JWT')

const publicKey = await readFile(
  process.env.GATEWAY_JWT_PUBLIC_KEY_PATH ??
    resolve(root, '../TJ_Project_Api/docker/keys/mp-gateway-jwt-public.pem'),
  'utf8',
)
const verifier = createVerify('RSA-SHA256').update(`${header}.${payload}`)
if (!verifier.verify(publicKey, Buffer.from(signature, 'base64url'))) {
  throw new Error('RS256 signature verification failed')
}

const rawPayload = Buffer.from(payload, 'base64url').toString('utf8')
if (!rawPayload.includes(`"userId":${userId}`)) {
  throw new Error('userId lost precision or was not encoded as a JSON integer')
}

const claims = JSON.parse(rawPayload)
if (
  claims.iss !== 'tj-mp-gateway' ||
  claims.aud !== 'tj-gateway' ||
  claims.roleId !== 2 ||
  claims.roleName !== 'student' ||
  claims.type !== 2 ||
  claims.loginScope !== 'user' ||
  claims.tokenType !== 'access'
) {
  throw new Error('BFF downstream token claims are incorrect')
}

console.log('Gateway token OK: RS256, exact snowflake userId, student claims')

