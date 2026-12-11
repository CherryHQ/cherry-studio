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
 * occurrence rather than reported as `[Circular]`.
 */
export function redactDeep(value: unknown): unknown {
  const redact = (val: any, seen: WeakSet<object>): any => {
    if (val == null) return val
    if (typeof val === 'string') {
      return val.length > MAX_STRING ? `${val.slice(0, MAX_STRING)}…<${val.length - MAX_STRING} more>` : val
    }
    if (typeof val !== 'object') return val
    if (seen.has(val)) return '[Circular]'
    seen.add(val)
    let result: any
    if (Array.isArray(val)) {
      result = val.map((v) => redact(v, seen))
    } else {
      const out: Record<string, any> = {}
      for (const [k, v] of Object.entries(val)) {
        out[k] = isSensitiveKey(k) ? REDACTED : redact(v, seen)
      }
      result = out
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
  const redactAllValues = (value: unknown): unknown =>
    typeof value === 'object' && value !== null
      ? Object.fromEntries(Object.keys(value).map((key) => [key, REDACTED]))
      : value
  try {
    const parsed = JSON.parse(serverKey) as Record<string, unknown>
    parsed.env = redactAllValues(parsed.env)
    parsed.headers = redactAllValues(parsed.headers)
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

/** URL userinfo and `Bearer`/`Basic` credentials — the part of redactSecretText that needs no key name. */
export function redactCredentialSchemes(text: string): string {
  return text.replace(URL_USERINFO_PATTERN, `$1${REDACTED}@`).replace(BEARER_SCHEME_PATTERN, `$1 ${REDACTED}`)
}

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
  return redactCredentialSchemes(text).replace(withExtras, `$1"${REDACTED}"`)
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

// The look-behind skips URL paths such as example.com/home/x; only the Windows branch ignores case.
// Separators may be JSON-escaped (`\\`); later username words count only before a separator, and not
// when a bare-number last word starts a ratio such as `code 5/6`, so that prose survives.
const HOME_DIRECTORY_PATTERN =
  /(?<![\w.-])(?:\/(?:Users|home)\/[^/\\\s'"`]+|[A-Za-z]:[\\/]+[Uu][Ss][Ee][Rr][Ss][\\/]+[^\\/:;|=,+*?<>"'`[\]\s]+(?:(?: [^\\/:;|=,+*?<>"'`[\]\s]+)+(?=[\\/])(?!(?<= \d+)[\\/]\d+(?![\w\\/]|\.\w)))?)/g

/** Local home directories (`/Users/x`, `/home/x`, `C:\Users\x`) replaced by `~`. */
export function redactHomeDirectories(text: string): string {
  return text.replace(HOME_DIRECTORY_PATTERN, '~')
}

/**
 * Secrets and local home directories (replaced by `~`) removed from free text.
 * The projection used for error context, AI diagnosis, and error text sent to a model.
 */
export function redactDiagnosticText(text: string): string {
  return redactHomeDirectories(redactSecretTokens(redactSecretText(text)))
}

/** Redact an exact runtime-known secret literal wherever it occurs. */
export function redactLiteral(text: string, secret: string | undefined): string {
  if (!secret) return text
  return text.split(secret).join(REDACTED)
}

// Matches are found in the original text and overlapping spans merged, so masking one secret
// never breaks the match of a longer or overlapping one and leaks its remainder.
function maskLiteralSpans(text: string, secrets: readonly string[], replacement: string): string {
  const spans: Array<[number, number]> = []
  for (const secret of secrets) {
    if (!secret) continue
    for (let at = text.indexOf(secret); at !== -1; at = text.indexOf(secret, at + 1)) {
      spans.push([at, at + secret.length])
    }
  }
  if (spans.length === 0) return text
  spans.sort((left, right) => left[0] - right[0])
  let masked = ''
  let cursor = 0
  let [start, end] = spans[0]
  for (const [nextStart, nextEnd] of spans.slice(1)) {
    if (nextStart < end) {
      end = Math.max(end, nextEnd)
      continue
    }
    masked += text.slice(cursor, start) + replacement
    cursor = end
    start = nextStart
    end = nextEnd
  }
  return masked + text.slice(cursor, start) + replacement + text.slice(end)
}

/** Redact exact runtime-known secret literals from every string nested in a JSON-like value. */
export function redactSecretLiterals<T>(value: T, secrets: readonly string[], replacement: string = REDACTED): T {
  const redact = (val: unknown): unknown => {
    if (typeof val === 'string') return maskLiteralSpans(val, secrets, replacement)
    if (Array.isArray(val)) return val.map(redact)
    if (val && typeof val === 'object') {
      return Object.fromEntries(Object.entries(val).map(([key, item]) => [key, redact(item)]))
    }
    return val
  }
  return redact(value) as T
}
