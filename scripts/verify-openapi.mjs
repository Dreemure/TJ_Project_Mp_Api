import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const file = resolve(root, 'openapi/mp-api.openapi.json')
const spec = JSON.parse(await readFile(file, 'utf8'))

if (spec.openapi !== '3.0.3') throw new Error('OpenAPI version must be 3.0.3')
if (!spec.components?.securitySchemes?.bearerAuth) throw new Error('bearerAuth security scheme is missing')

const operationIds = new Set()
let operationCount = 0
for (const [path, item] of Object.entries(spec.paths ?? {})) {
  for (const method of ['get', 'post', 'put', 'delete', 'patch']) {
    const operation = item[method]
    if (!operation) continue
    operationCount++
    if (!operation.operationId) throw new Error(`${method.toUpperCase()} ${path} lacks operationId`)
    if (operationIds.has(operation.operationId)) {
      throw new Error(`duplicate operationId: ${operation.operationId}`)
    }
    operationIds.add(operation.operationId)
  }
}

if (operationCount < 25) throw new Error(`too few operations: ${operationCount}`)

const refs = []
const collectRefs = value => {
  if (value === null || typeof value !== 'object') return
  if (typeof value.$ref === 'string') refs.push(value.$ref)
  for (const child of Object.values(value)) collectRefs(child)
}
collectRefs(spec)
for (const value of refs) {
  if (!value.startsWith('#/components/schemas/')) continue
  const name = value.slice('#/components/schemas/'.length)
  if (!spec.components.schemas[name]) throw new Error(`unresolved schema ref: ${value}`)
}

console.log(`OpenAPI OK: ${operationCount} operations, ${Object.keys(spec.components.schemas).length} schemas`)

