// Single source of secret redaction for logs, traces, and diagnostics.
// Shared by main and renderer; everything here is pure — no runtime state.

import { maskApiKey } from './api'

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

const AUTH_HEADER_PREFIX =
  '(?:[Pp][Rr][Oo][Xx][Yy]-)?[Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn]["\']?\\s*[:=]\\s*["\']?'
const AUTH_TOKEN_BOUNDARY = '(?=$|[\\s"\',;}\\]\\)])'
const AUTH_TOKEN_VALUE =
  `(?!["']?(?:<redacted>|\\[REDACTED\\])["']?${AUTH_TOKEN_BOUNDARY})` +
  '(?:"(?:\\\\.|[^"\\\\\\r\\n])+"|\'(?:\\\\.|[^\'\\\\\\r\\n])+\'|[^\\s"\',;}\\]\\)]+)'
const BASIC_PADDED_BASE64 = '(?:[A-Za-z0-9+/_-]{4})*(?:[A-Za-z0-9+/_-]{2}==|[A-Za-z0-9+/_-]{3}=)'
// Standalone unpadded Basic creds match RFC 7617 base64 carrying ':' (byte mod 3 = 0/1/2),
// excluding plain/PascalCase English words so prose like "Basic authentication" or "Basic OpenClaw" survives.
const BASIC_UNPADDED_BASE64 =
  `(?!(?:[a-z]+|[A-Z]+|(?:[A-Z][a-z]+)+)${AUTH_TOKEN_BOUNDARY})` +
  '(?=(?:[A-Za-z0-9+/_-]{4})+O[i-n][A-Za-z0-9+/_-]{2}|(?:[A-Za-z0-9+/_-]{4})*(?:[A-Za-z0-9+/_-][DTjz][op][A-Za-z0-9+/_-]|[A-Za-z0-9+/_-]{2}[AEIMQUYcgkosw048]6))' +
  '(?:[A-Za-z0-9+/_-]{4})+(?:[A-Za-z0-9+/_-]{2,3})?'
const URL_SCHEME_STICKY_RE = /[a-z][a-z\d+.-]*:\/\//iy
const QUOTE_OPENER_PREV_RE = /[\s:=,;{[(]/
const CONTAINER_OPENER_PREV_RE = /[:=,;{[]/
const WORD_CHAR_RE = /[A-Za-z\d_]/
const AUTHORITY_STOP_RE = /[\s/?#]/
const DOUBLE_QUOTED_NEXT_FIELD_RE = /^[A-Za-z_$][\w$-]*\s*[:=]\s*"/
const SINGLE_QUOTED_NEXT_FIELD_RE = /^[A-Za-z_$][\w$-]*\s*[:=]\s*'/

// Stop only at URL authority delimiters so valid RFC 3986/WHATWG userinfo punctuation stays masked.
function scanUrlAuthorityEnd(text: string, authStart: number, escapedQuote: '"' | "'" | null): number {
  let k = authStart
  while (k < text.length) {
    const ch = text[k]
    if (AUTHORITY_STOP_RE.test(ch)) break
    if (ch === '\\') {
      if (escapedQuote !== null && text[k + 1] === escapedQuote) {
        k += 2
        continue
      }
      break
    }
    k += 1
  }
  return k
}

function redactUrlAuthority(text: string, schemeStart: number, authStart: number, authEnd: number): string {
  const authority = text.slice(authStart, authEnd)
  const atIdx = authority.lastIndexOf('@')
  if (atIdx === -1) return text.slice(schemeStart, authEnd)
  const userinfo = authority.slice(0, atIdx)
  const colonIdx = userinfo.indexOf(':')
  if (colonIdx <= 0 || colonIdx >= userinfo.length - 1) return text.slice(schemeStart, authEnd)
  return `${text.slice(schemeStart, authStart)}${REDACTED}@${authority.slice(atIdx + 1)}`
}

// Reject truncated `scheme://user:pass` spans so quotes inside a real password fail closed.
function hasSuspiciousTruncatedUrl(segment: string, escapedQuote: '"' | "'" | null): boolean {
  let i = 0
  while (i < segment.length) {
    if (i === 0 || !WORD_CHAR_RE.test(segment[i - 1])) {
      URL_SCHEME_STICKY_RE.lastIndex = i
      const match = URL_SCHEME_STICKY_RE.exec(segment)
      if (match) {
        const authStart = i + match[0].length
        const authEnd = scanUrlAuthorityEnd(segment, authStart, escapedQuote)
        if (authEnd === segment.length) {
          const authority = segment.slice(authStart)
          if (!authority.includes('@') && authority.includes(':')) {
            if (authority.endsWith(':')) return true
            try {
              new URL(segment.slice(i))
            } catch {
              return true
            }
          }
        }
        i = authEnd
        continue
      }
    }
    i += 1
  }
  return false
}

function isValidQuoteCloser(text: string, openIdx: number, closeIdx: number, quote: '"' | "'"): boolean {
  const next = text[closeIdx + 1]
  if (next === undefined || /[\s}\]:]/.test(next)) return true
  if (next === ')') return text[closeIdx + 2] === undefined || /[\s,;}\]):]/.test(text[closeIdx + 2])
  if (next === ',' || next === ';') {
    const afterSep = text[closeIdx + 2]
    if (afterSep === undefined || /\s/.test(afterSep)) return true
    const isContainerOpener = openIdx > 0 && CONTAINER_OPENER_PREV_RE.test(text[openIdx - 1])
    if (!isContainerOpener) return false
    if (afterSep === quote) return true
    const nextFieldRe = quote === '"' ? DOUBLE_QUOTED_NEXT_FIELD_RE : SINGLE_QUOTED_NEXT_FIELD_RE
    return nextFieldRe.test(text.slice(closeIdx + 2))
  }
  return false
}

function findClosedQuotedSpan(text: string, openIdx: number, quote: '"' | "'"): number {
  if (openIdx > 0 && !QUOTE_OPENER_PREV_RE.test(text[openIdx - 1])) return -1
  let k = openIdx + 1
  while (k < text.length) {
    const ch = text[k]
    if (ch === '\r' || ch === '\n') return -1
    if (ch === '\\') {
      k += 2
      if (k > text.length) return -1
      continue
    }
    if (ch === quote) {
      if (!isValidQuoteCloser(text, openIdx, k, quote)) return -1
      if (hasSuspiciousTruncatedUrl(text.slice(openIdx + 1, k), quote)) return -1
      return k
    }
    k += 1
  }
  return -1
}

// Keep double-serialized JSON strings bounded so inner URLs cannot bleed into adjacent escaped fields.
function findClosedEscapedDoubleQuotedSpan(segment: string, openIdx: number): number {
  if (segment[openIdx] !== '\\' || segment[openIdx + 1] !== '"') return -1
  if (openIdx > 0 && !QUOTE_OPENER_PREV_RE.test(segment[openIdx - 1])) return -1
  const isContainerOpener = openIdx > 0 && CONTAINER_OPENER_PREV_RE.test(segment[openIdx - 1])
  let k = openIdx + 2
  while (k < segment.length) {
    const ch = segment[k]
    if (ch === '\r' || ch === '\n') return -1
    if (ch === '\\') {
      if (segment[k + 1] === '"') {
        const next = segment[k + 2]
        const validCloser =
          next === undefined ||
          /[\s}\]:]/.test(next) ||
          ((next === ',' || next === ';') &&
            (segment[k + 3] === undefined ||
              /\s/.test(segment[k + 3]) ||
              (isContainerOpener && segment[k + 3] === '\\' && segment[k + 4] === '"')))
        if (!validCloser) return -1
        if (hasSuspiciousTruncatedUrl(segment.slice(openIdx + 2, k), null)) return -1
        return k
      }
      k += 2
      continue
    }
    k += 1
  }
  return -1
}

function maskUrlBasicAuthInSegment(segment: string, escapedQuote: '"' | "'" | null): string {
  let out = ''
  let i = 0
  while (i < segment.length) {
    if (escapedQuote === '"' && segment[i] === '\\' && segment[i + 1] === '"') {
      const closeIdx = findClosedEscapedDoubleQuotedSpan(segment, i)
      if (closeIdx !== -1) {
        out += `\\"${maskUrlBasicAuthInSegment(segment.slice(i + 2, closeIdx), null)}\\"`
        i = closeIdx + 2
        continue
      }
    }
    if (i === 0 || !WORD_CHAR_RE.test(segment[i - 1])) {
      URL_SCHEME_STICKY_RE.lastIndex = i
      const match = URL_SCHEME_STICKY_RE.exec(segment)
      if (match) {
        const authStart = i + match[0].length
        const authEnd = scanUrlAuthorityEnd(segment, authStart, escapedQuote)
        out += redactUrlAuthority(segment, i, authStart, authEnd)
        i = authEnd
        continue
      }
    }
    out += segment[i]
    i += 1
  }
  return out
}

function maskUrlBasicAuth(text: string): string {
  if (!text.includes('://') || !text.includes('@')) return text
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"' || ch === "'") {
      const closeIdx = findClosedQuotedSpan(text, i, ch)
      if (closeIdx !== -1) {
        out += `${ch}${maskUrlBasicAuthInSegment(text.slice(i + 1, closeIdx), ch)}${ch}`
        i = closeIdx + 1
        continue
      }
    }
    if (i === 0 || !WORD_CHAR_RE.test(text[i - 1])) {
      URL_SCHEME_STICKY_RE.lastIndex = i
      const match = URL_SCHEME_STICKY_RE.exec(text)
      if (match) {
        const authStart = i + match[0].length
        const authEnd = scanUrlAuthorityEnd(text, authStart, null)
        out += redactUrlAuthority(text, i, authStart, authEnd)
        i = authEnd
        continue
      }
    }
    out += ch
    i += 1
  }
  return out
}

/** Well-known credential shapes that carry no key name, e.g. a bare `sk-…` inside an error body. */
export const SECRET_TOKEN_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  {
    name: 'pem-private-key',
    re: /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----[\s\S]*?-----END\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/g
  },
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'aws-secret-key', re: /(?<=aws_secret_access_key\s*[=:]\s*)[A-Za-z0-9/+=]{40}/gi },
  {
    name: 'bearer-token',
    re: new RegExp(
      `(?<=${AUTH_HEADER_PREFIX})\\b[Bb][Ee][Aa][Rr][Ee][Rr]\\s+${AUTH_TOKEN_VALUE}|\\bBearer\\s+[A-Za-z0-9_\\-.~+/]+=*${AUTH_TOKEN_BOUNDARY}`,
      'g'
    )
  },
  {
    name: 'basic-auth',
    re: new RegExp(
      `(?<=${AUTH_HEADER_PREFIX})\\b[Bb][Aa][Ss][Ii][Cc]\\s+${AUTH_TOKEN_VALUE}|\\b[Bb][Aa][Ss][Ii][Cc]\\s+(?:${BASIC_PADDED_BASE64}|${BASIC_UNPADDED_BASE64})${AUTH_TOKEN_BOUNDARY}`,
      'g'
    )
  },
  {
    name: 'key-value-secret',
    re: /(?:api[_-]?key|api[_-]?secret|secret[_-]?key|password|passwd|token|access[_-]?token|client[_-]?secret)\s*[=:]\s*['"]?([^\s'"]{16,})['"]?/gi
  },
  { name: 'github-pat', re: /\bghp_[A-Za-z0-9]{36,}\b/g },
  { name: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'openai-key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  { name: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  // Mixed case required so uniform strings are not mistaken for SSH key content.
  {
    name: 'ssh-key-content',
    re: /\bAAAA(?=[A-Za-z0-9+/]*[a-z])(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*[0-9])[A-Za-z0-9+/]{100,}={0,2}\b/g
  }
]

/** Replacer for one recognized token: the whole match, plus the captured value for key=value shapes. */
export type TokenReplacer = (match: string, value: string | undefined) => string

export function redactSecretTokens(text: string, replacement: string | TokenReplacer = REDACTED): string {
  const replace: TokenReplacer = typeof replacement === 'string' ? () => replacement : replacement
  return SECRET_TOKEN_PATTERNS.reduce(
    (result, { re }) =>
      result.replace(re, (match, first) => replace(match, typeof first === 'string' ? first : undefined)),
    text
  )
}

const SCHEME_TOKEN_RE = /^(Bearer|Basic)\s+(?:"((?:\\.|[^"\\\r\n])+)"|'((?:\\.|[^'\\\r\n])+)'|(\S+))$/i

/** A recognized token keeps its first two and last four characters, so a log line can still tell keys apart. */
function maskToken(token: string): string {
  return token.length > 8 ? maskApiKey(token) : '****'
}

function maskRecognizedToken(match: string, value: string | undefined): string {
  if (value !== undefined) return match.replace(value, () => maskToken(value))
  const scheme = SCHEME_TOKEN_RE.exec(match.trim())
  if (scheme) {
    if (scheme[2] !== undefined) return `${scheme[1]} "${maskToken(scheme[2])}"`
    if (scheme[3] !== undefined) return `${scheme[1]} '${maskToken(scheme[3])}'`
    return `${scheme[1]} ${maskToken(scheme[4])}`
  }
  if (match.startsWith('-----')) return REDACTED
  return maskToken(match)
}

/**
 * {@link redactSecretTokens} for log lines that must stay diagnosable: recognized tokens are
 * masked to their shape (`sk****wxyz`, `Bearer ab****wxyz`) instead of removed; everything else,
 * including keys under which a token sits, is left as written.
 */
export function maskSecretTokens(text: string): string {
  return maskUrlBasicAuth(redactSecretTokens(text, maskRecognizedToken))
}

/** Redact an exact runtime-known secret literal wherever it occurs. */
export function redactLiteral(text: string, secret: string | undefined): string {
  if (!secret) return text
  return text.split(secret).join(REDACTED)
}
