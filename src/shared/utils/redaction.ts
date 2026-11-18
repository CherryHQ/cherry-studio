import type { Serializable } from '@shared/types/serializable'

import { SerializableSchema } from './serializable'

// Single source of secret redaction for logs, traces, and diagnostics.
// Shared by main and renderer; everything here is pure — no runtime state.

export const REDACTED = '<redacted>'

// Substring stems matched against key names, case-insensitively; they subsume the
// historic API_KEY/APIKEY/PASSWORD variants (over-matching only costs log readability).
export const SENSITIVE_KEY_STEMS = ['KEY', 'TOKEN', 'SECRET', 'AUTH', 'CREDENTIAL', 'PASS', 'COOKIE', 'SESSION']

// Exact names (lowercase) that no stem covers; dropping them would regress
// header redaction (httpTraceFetch's former list).
export const SENSITIVE_KEY_EXACT: readonly string[] = ['openai-organization', 'openai-project']

// Whole containers whose values may hide a secret anywhere inside; redacted as one unit.
export const REDACTED_CONTAINER_KEYS: readonly string[] = ['env', 'args']

/** True only for a field that itself holds a credential — containers such as `env` are not credentials. */
export function isCredentialFieldKey(key: string): boolean {
  const upper = key.toUpperCase()
  return SENSITIVE_KEY_STEMS.some((stem) => upper.includes(stem))
}

export function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase()
  return isCredentialFieldKey(key) || SENSITIVE_KEY_EXACT.includes(lower) || REDACTED_CONTAINER_KEYS.includes(lower)
}

/** Shallow redaction of a flat string map (env vars, headers). */
export function redactRecord(record: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(record)) {
    out[key] = isSensitiveKey(key) ? REDACTED : value
  }
  return out
}

const MAX_STRING = 300

/**
 * Deep redaction of nested objects for logging/diagnostics: sensitive keys by
 * name, long strings truncated, circular graphs short-circuited. A reference
 * shared by several parents is not circular, so it is redacted at every
 * occurrence rather than reported as `[Circular]`. Non-JSON values become
 * placeholders; absent values and non-finite numbers become null.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- DataApi request params/body and doctor-write diagnostics are unvalidated log inputs; convert them to redacted Serializable output.
export function redactDeep(value: unknown): Serializable {
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Raw array items and object properties inherit the diagnostic input boundary; classify each value before serializing it.
  const redact = (val: unknown, seen: WeakSet<object>): Serializable => {
    if (val == null) return null
    if (typeof val === 'string') {
      return val.length > MAX_STRING ? `${val.slice(0, MAX_STRING)}…<${val.length - MAX_STRING} more>` : val
    }
    if (typeof val === 'boolean') return val
    if (typeof val === 'number') return Number.isFinite(val) ? val : null
    if (typeof val !== 'object') return REDACTED
    if (seen.has(val)) return '[Circular]'
    seen.add(val)
    let result: Serializable
    if (Array.isArray(val)) {
      result = val.map((v) => redact(v, seen))
    } else {
      result = Object.fromEntries(
        Object.entries(val).map(([key, item]) => [key, isSensitiveKey(key) ? REDACTED : redact(item, seen)])
      )
    }
    // Only ancestors are circular. Removing the node on the way out keeps a
    // shared (DAG) reference redacted on every occurrence instead of misreported.
    seen.delete(val)
    return result
  }
  return redact(value, new WeakSet())
}

/**
 * Redact secrets from a serialized serverKey (JSON of an MCP server config);
 * a parse failure yields a placeholder instead of the raw string.
 * env/headers fail CLOSED: every value is redacted — secrecy cannot be
 * inferred from key names (e.g. DATABASE_URL carries credentials in the
 * value while matching no sensitive name).
 */
export function redactServerKey(serverKey: string): string {
  const redactAllValues = (value: Serializable): Serializable =>
    typeof value === 'object' && value !== null
      ? Object.fromEntries(Object.keys(value).map((key) => [key, REDACTED]))
      : value
  try {
    const parsed = SerializableSchema.parse(JSON.parse(serverKey))
    if (parsed === null || typeof parsed !== 'object') return '<unparseable-serverKey>'
    if (!Array.isArray(parsed)) {
      if ('env' in parsed) parsed.env = redactAllValues(parsed.env)
      if ('headers' in parsed) parsed.headers = redactAllValues(parsed.headers)
    }
    return JSON.stringify(parsed)
  } catch {
    return '<unparseable-serverKey>'
  }
}

const SCHEME_URL_RE = /^[a-z][a-z\d+.-]*:\/\//i

/**
 * Redact a configured URL to routing information only — origin + pathname;
 * credentials, query tokens, and fragments never survive.
 */
export function redactUrlToOrigin(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return 'configured'

  if (SCHEME_URL_RE.test(trimmed)) {
    try {
      const url = new URL(trimmed)
      if (!url.host) return 'configured'
      return `${url.protocol}//${url.host}`
    } catch {
      return 'configured'
    }
  }

  const authority = trimmed.replace(/^\/\//, '').split(/[/?#]/, 1)[0]
  const host = authority.slice(authority.lastIndexOf('@') + 1)

  if (!host || /\s/.test(host)) return 'configured'

  try {
    const url = new URL(`http://${host}`)
    return url.host || 'configured'
  } catch {
    return 'configured'
  }
}

/**
 * Keep the URL structure but replace userinfo credentials and sensitive query
 * parameter values. `extraKeys` (lowercase, exact) extends the stem match for
 * scope-limited names like OAuth's `code` that must never redact JSON keys
 * globally. Malformed input is returned untouched.
 */
export function redactUrlParams(rawUrl: string, extraKeys: readonly string[] = []): string {
  try {
    const url = new URL(rawUrl)
    if (url.username) url.username = REDACTED
    if (url.password) url.password = REDACTED
    for (const key of [...url.searchParams.keys()]) {
      if (isSensitiveKey(key) || extraKeys.includes(key.toLowerCase())) {
        url.searchParams.set(key, REDACTED)
      }
    }
    return url.toString()
  } catch {
    return rawUrl
  }
}

// Curated alternation (not the bare stems — those over-match English words); ordering
// and value-alternative rationale lives with the edge-case tests in redaction.test.ts.
const SECRET_KEY_VALUE_PATTERN =
  /(["']?(?:api[_-]?key|api\s+key(?:\s+provided)?|apikey|token|secret|password|passphrase|auth|credential|cookie|session)\w*["']?\s*[:=]\s*)("""[\s\S]*?"""|'''[\s\S]*?'''|[^\r\n]*)/gi

// Bearer/Basic must run before the key=value pass — see the tests for why.
const BEARER_SCHEME_PATTERN = /\b(Bearer|Basic)\s+("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;}\]]+)/gi

const URL_USERINFO_PATTERN = /((?:\b[a-z][a-z\d+.-]*:)?\/\/)[^\s/\\?#]+@/gi

/**
 * Redact likely-secret fragments embedded in free text: `key = value`,
 * `"key": value`, URL userinfo, and `Bearer <token>` schemes. `extraKeys` extends the key
 * alternation for scope-limited names like OAuth's `code`.
 */
export function redactSecretText(text: string, extraKeys: readonly string[] = []): string {
  // Escape each extra key — raw insertion of regex metacharacters would silently break the alternation.
  const escaped = extraKeys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const withExtras =
    escaped.length === 0
      ? SECRET_KEY_VALUE_PATTERN
      : new RegExp(SECRET_KEY_VALUE_PATTERN.source.replace('|apikey', `|apikey|${escaped.join('|')}`), 'gi')
  return text
    .replace(URL_USERINFO_PATTERN, `$1${REDACTED}@`)
    .replace(BEARER_SCHEME_PATTERN, `$1 ${REDACTED}`)
    .replace(withExtras, `$1"${REDACTED}"`)
}

/** Well-known credential shapes that carry no key name, e.g. a bare `sk-…` inside an error body. */
export const SECRET_TOKEN_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  {
    name: 'pem-private-key',
    re: /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----[\s\S]*?-----END\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/g
  },
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'aws-secret-key', re: /(?<=aws_secret_access_key\s*[=:]\s*)[A-Za-z0-9/+=]{40}/gi },
  { name: 'bearer-token', re: /Bearer\s+[A-Za-z0-9_\-.~+/]+=*(?:\s|$)/g },
  {
    name: 'key-value-secret',
    re: /(?:api[_-]?key|api[_-]?secret|secret[_-]?key|password|passwd|token|access[_-]?token|client[_-]?secret)\s*[=:]\s*['"]?([^\s'"]{16,})['"]?/gi
  },
  { name: 'github-pat', re: /\bghp_[A-Za-z0-9]{36,}\b/g },
  { name: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'openai-key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  // Mixed case required so uniform strings are not mistaken for SSH key content.
  {
    name: 'ssh-key-content',
    re: /\bAAAA(?=[A-Za-z0-9+/]*[a-z])(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*[0-9])[A-Za-z0-9+/]{100,}={0,2}\b/g
  }
]

export function redactSecretTokens(text: string, replacement: string = REDACTED): string {
  return SECRET_TOKEN_PATTERNS.reduce((result, { re }) => result.replace(re, replacement), text)
}

/** Redact an exact runtime-known secret literal wherever it occurs. */
export function redactLiteral(text: string, secret: string | undefined): string {
  if (!secret) return text
  return text.split(secret).join(REDACTED)
}
