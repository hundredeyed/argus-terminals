// herdr-core describes its own API as an OpenRPC document (`rpc.discover`; a copy of 0.1.21's ships beside this file).
// Each method becomes one route, POST /api/terminals/<method>, whose body is the method's params and whose answer is
// its result: the route's description and schemas are herdr-core's own, so the module follows the daemon it talks to.
import { STATUS_CODES } from 'node:http'

import type { HcError } from './hc.ts'
import { isObject } from './hc.ts'

export interface Method {
  name: string
  description: string
  body: Record<string, unknown> // a JSON schema of the params, as one object
  answer: Record<string, unknown> // a JSON schema of the result
}

// Methods that are not a request and an answer: the handshake belongs to the connection, and the two streams are
// WebSocket routes of their own.
const NOT_ROUTES = new Set(['hello', 'terminal.attach', 'events.subscribe'])

// The methods of an OpenRPC document, ready to be routes. Throws on a document that is not one.
export function methodsOf(doc: unknown): Method[] {
  if (!isObject(doc) || !Array.isArray(doc.methods)) throw new Error('not an OpenRPC document: it has no methods')
  const components = isObject(doc.components) && isObject(doc.components.schemas) ? doc.components.schemas : {}
  const methods: Method[] = []
  for (const raw of doc.methods as unknown[]) {
    if (!isObject(raw) || typeof raw.name !== 'string' || NOT_ROUTES.has(raw.name)) continue
    const properties: Record<string, unknown> = {}
    const required: string[] = []
    for (const param of Array.isArray(raw.params) ? (raw.params as unknown[]) : []) {
      if (!isObject(param) || typeof param.name !== 'string') continue
      properties[param.name] = inline(param.schema, components, new Set())
      if (param.required === true) required.push(param.name)
    }
    const result = isObject(raw.result) ? raw.result.schema : undefined
    methods.push({
      name: raw.name,
      description: typeof raw.description === 'string' ? raw.description : raw.name,
      body: { type: 'object', properties, required, additionalProperties: false },
      answer: result === undefined ? {} : inline(result, components, new Set()),
    })
  }
  return methods
}

// A schema with every #/components/schemas/<name> reference replaced by that schema, so a route carries all of
// itself. A reference back into a schema being inlined (a recursive type) becomes `{}`: anything.
function inline(schema: unknown, components: Record<string, unknown>, open: Set<string>): Record<string, unknown> {
  if (!isObject(schema)) return {}
  const ref = schema.$ref
  if (typeof ref === 'string') {
    const name = ref.replace('#/components/schemas/', '')
    if (open.has(name) || !isObject(components[name])) return {}
    const inner = new Set(open).add(name)
    const { $ref: _, ...rest } = schema
    return { ...inline(components[name], components, inner), ...walk(rest, components, inner) }
  }
  return walk(schema, components, open)
}

const VALUE_KEYS = new Set(['default', 'const', 'enum', 'examples', 'example'])

function walk(schema: Record<string, unknown>, components: Record<string, unknown>, open: Set<string>) {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema)) {
    // Values, not schemas: copied as they are.
    if (VALUE_KEYS.has(key)) out[key] = value
    else if (Array.isArray(value)) {
      const items: unknown[] = value
      out[key] = items.map((v): unknown => (isObject(v) ? inline(v, components, open) : v))
    } else if (isObject(value)) {
      // properties and other maps of schemas, or a schema itself
      out[key] =
        key === 'properties' || key === 'patternProperties' || key === '$defs' || key === 'definitions'
          ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, inline(v, components, open)]))
          : inline(value, components, open)
    } else out[key] = value
  }
  return out
}

// What a herdr-core error kind means over HTTP. A kind not listed is the daemon failing: 502.
const STATUS = new Map<string, number>([
  ['invalid_params', 400],
  ['invalid_template', 400],
  ['config', 400],
  ['needs_target', 400],
  ['needs_framed', 400],
  ['not_text', 400],
  ['edit_failed', 400],
  ['not_found', 404],
  ['machine_unknown', 404],
  ['name_taken', 409],
  ['already_added', 409],
  ['finished', 409],
  ['live', 409],
  ['conflict', 409],
  ['blocked', 409],
  ['status_mismatch', 409],
  ['cancelled', 409],
  ['needs_update', 409],
  ['unavailable', 503],
])

// An error answer in Fastify's shape, its code TERMINALS_<KIND>; herdr-core's hint, when it gave one, ends the message.
export function answerOf(err: HcError): { statusCode: number; code: string; error: string; message: string } {
  const statusCode = STATUS.get(err.kind) ?? 502
  const hint =
    isObject(err.data) && typeof err.data.hint === 'string' && err.data.hint !== '' ? ` (${err.data.hint})` : ''
  return {
    statusCode,
    code: `TERMINALS_${err.kind.toUpperCase()}`,
    error: STATUS_CODES[statusCode] ?? 'Error',
    message: `${err.message}${hint}`,
  }
}
