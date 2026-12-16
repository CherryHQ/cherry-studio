/**
 * Shared SEP-2243 `x-mcp-header` / `Mcp-Param-*` / `Mcp-Name` HTTP binding helpers
 * used by MCP Tasks (`tools/call` over `client.request`) and MCP Events (`events/poll`,
 * `events/stream`) on `2026-07-28` connections.
 */

export const MCP_HEADER_MISMATCH_ERROR_CODE = -32020
const MCP_PARAM_HEADER_PREFIX = 'Mcp-Param-'
const X_MCP_HEADER_KEY = 'x-mcp-header'
const RFC9110_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const PERMITTED_X_MCP_HEADER_TYPES = new Set(['string', 'integer', 'boolean'])
const BASE64_SENTINEL_PREFIX = '=?base64?'
const BASE64_SENTINEL_SUFFIX = '?='

const NON_REACHABLE_SUBSCHEMA_KEYWORDS = [
  'items',
  'prefixItems',
  'contains',
  'additionalProperties',
  'unevaluatedProperties',
  'unevaluatedItems',
  'propertyNames',
  'patternProperties',
  'dependentSchemas',
  'oneOf',
  'anyOf',
  'allOf',
  'not',
  'if',
  'then',
  'else',
  '$defs',
  'definitions'
] as const

const OBJECT_VALUED_SUBSCHEMA_KEYWORDS = new Set(['patternProperties', 'dependentSchemas', '$defs', 'definitions'])

export interface XMcpHeaderDeclaration {
  path: string[]
  headerName: string
  type: 'string' | 'integer' | 'boolean'
}

export interface XMcpHeaderScanResult {
  valid: boolean
  declarations: XMcpHeaderDeclaration[]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function scanXMcpHeaderDeclarations(schemaRoot: unknown): XMcpHeaderScanResult {
  const declarations: XMcpHeaderDeclaration[] = []
  const seenLower = new Set<string>()
  let hasNonNumberFault = false
  let hasNumberFault = false

  const visit = (node: unknown, path: string[], reachable: boolean): void => {
    if (!isPlainRecord(node)) return
    if (X_MCP_HEADER_KEY in node) {
      if (!reachable || path.length === 0) {
        hasNonNumberFault = true
        return
      }
      const raw = node[X_MCP_HEADER_KEY]
      if (typeof raw !== 'string' || raw.length === 0 || !RFC9110_TOKEN_RE.test(raw)) {
        hasNonNumberFault = true
        return
      }
      const type = typeof node.type === 'string' ? node.type : undefined
      if (type === undefined || !PERMITTED_X_MCP_HEADER_TYPES.has(type)) {
        if (type === 'number') {
          hasNumberFault = true
        } else {
          hasNonNumberFault = true
          return
        }
      } else {
        const lower = raw.toLowerCase()
        if (seenLower.has(lower)) {
          hasNonNumberFault = true
          return
        }
        seenLower.add(lower)
        declarations.push({
          path,
          headerName: raw,
          type: type as 'string' | 'integer' | 'boolean'
        })
      }
    }

    if (isPlainRecord(node.properties)) {
      for (const [key, child] of Object.entries(node.properties)) {
        visit(child, [...path, key], reachable)
        if (hasNonNumberFault) return
      }
    }

    for (const kw of NON_REACHABLE_SUBSCHEMA_KEYWORDS) {
      const sub = node[kw]
      if (sub === undefined) continue
      const branches = Array.isArray(sub)
        ? sub
        : isPlainRecord(sub) && OBJECT_VALUED_SUBSCHEMA_KEYWORDS.has(kw)
          ? Object.values(sub)
          : [sub]
      for (const branch of branches) {
        visit(branch, [...path, `<${kw}>`], false)
        if (hasNonNumberFault) return
      }
    }
  }

  visit(schemaRoot, [], true)
  if (hasNonNumberFault) {
    return { valid: false, declarations: [] }
  }
  return {
    valid: !hasNumberFault,
    declarations
  }
}

function needsBase64(value: string): boolean {
  if (value.length === 0) return true
  if (value.startsWith(BASE64_SENTINEL_PREFIX) && value.endsWith(BASE64_SENTINEL_SUFFIX)) return true
  if (value !== value.trim()) return true
  for (let i = 0; i < value.length; i++) {
    const c = value.codePointAt(i)
    if (c !== undefined && (c === 9 || (c >= 32 && c <= 126))) continue
    return true
  }
  return false
}

export function encodeMcpParamValue(value: string): string {
  if (!needsBase64(value)) return value
  const encoded = Buffer.from(value, 'utf8').toString('base64')
  return `${BASE64_SENTINEL_PREFIX}${encoded}${BASE64_SENTINEL_SUFFIX}`
}

function mcpParamPrimitiveToString(value: unknown, declaredType: 'string' | 'integer' | 'boolean'): string | undefined {
  if (declaredType === 'string') {
    return typeof value === 'string' ? value : undefined
  }
  if (declaredType === 'boolean') {
    return typeof value === 'boolean' ? (value ? 'true' : 'false') : undefined
  }
  if (typeof value === 'number' && Number.isInteger(value) && Number.isSafeInteger(value)) {
    return String(value)
  }
  return undefined
}

function valueAtPath(root: unknown, keyPath: readonly string[]): unknown {
  let node = root
  for (const key of keyPath) {
    if (node === null || typeof node !== 'object') return undefined
    node = (node as Record<string, unknown>)[key]
  }
  return node
}

export function buildMcpParamHeadersForSchema(
  schemaRoot: unknown,
  args: Record<string, unknown> | undefined
): Record<string, string> {
  if (!schemaRoot || !args) return {}
  const scan = scanXMcpHeaderDeclarations(schemaRoot)
  if (!scan.valid || scan.declarations.length === 0) return {}
  const headers: Record<string, string> = {}
  for (const decl of scan.declarations) {
    const raw = valueAtPath(args, decl.path)
    if (raw === undefined || raw === null) continue
    const stringValue = mcpParamPrimitiveToString(raw, decl.type)
    if (stringValue === undefined) continue
    headers[`${MCP_PARAM_HEADER_PREFIX}${decl.headerName}`] = encodeMcpParamValue(stringValue)
  }
  return headers
}

/**
 * SDK 2.5.0 StreamableHTTPClientTransport strips caller-supplied `mcp-name` headers and
 * does not yet include `events/poll` or `events/stream` in `MCP_NAME_HEADER_SOURCE`.
 * Mirror `params.name` into `Mcp-Name` on outbound `2026-07-28` HTTP requests for those methods.
 */
export function withMcpEventsHttpHeaders(baseFetch: typeof fetch): typeof fetch {
  return async (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    if (method === 'POST' && typeof init?.body === 'string') {
      const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
      if (headers.has('mcp-protocol-version') && !headers.has('mcp-name')) {
        try {
          const parsed = JSON.parse(init.body) as { method?: unknown; params?: { name?: unknown } } | null
          if (
            parsed &&
            (parsed.method === 'events/poll' || parsed.method === 'events/stream') &&
            typeof parsed.params?.name === 'string' &&
            parsed.params.name.length > 0
          ) {
            headers.set('mcp-name', encodeMcpParamValue(parsed.params.name))
            return baseFetch(input, { ...init, headers })
          }
        } catch {
          // Leave malformed or non-JSON bodies untouched.
        }
      }
    }
    return baseFetch(input, init)
  }
}
