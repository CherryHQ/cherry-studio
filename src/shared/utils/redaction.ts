// Single source of secret redaction for logs, traces, and diagnostics.
// Shared by main and renderer; everything here is pure — no runtime state.

import { maskApiKey } from './api'
import { clampSurrogateBoundary } from './text'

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
  // Object.fromEntries defines own properties, so a parsed "__proto__" key is kept instead of hitting the setter.
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, isSensitiveKey(key) ? REDACTED : value]))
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
      if (val.length <= MAX_STRING) return val
      const end = clampSurrogateBoundary(val, MAX_STRING)
      return `${val.slice(0, end)}…<${val.length - end} more>`
    }
    if (typeof val !== 'object') return val
    if (seen.has(val)) return '[Circular]'
    seen.add(val)
    let result: any
    if (Array.isArray(val)) {
      result = val.map((v) => redact(v, seen))
    } else {
      // Object.fromEntries defines own properties, so a parsed "__proto__" key is kept instead of hitting the setter.
      result = Object.fromEntries(
        Object.entries(val).map(([k, v]) => [k, isSensitiveKey(k) ? REDACTED : redact(v, seen)])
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

const EMBEDDED_HTTP_URL_PATTERN = /\bhttps?:\/\/[^\s"'<>]+/gi

/**
 * Redact userinfo and sensitive query values of every http(s) URL embedded in free text, so an
 * opaque `?key=…` credential in a process error does not survive the key=value text pass.
 */
export function redactEmbeddedUrls(text: string, extraKeys: readonly string[] = []): string {
  return text.replace(EMBEDDED_HTTP_URL_PATTERN, (match) => {
    const trailing = /[.,;:!?)\]}]+$/.exec(match)?.[0] ?? ''
    const url = trailing ? match.slice(0, -trailing.length) : match
    return redactUrlParams(url, extraKeys) + trailing
  })
}

// Curated alternation (not the bare stems — those over-match English words); ordering
// and value-alternative rationale lives with the edge-case tests in redaction.test.ts.
const SECRET_KEY_VALUE_PATTERN =
  /(["']?(?:api[_-]?key|api\s+key(?:\s+provided)?|apikey|token|secret|password|passphrase|auth|credential|cookie|session)\w*["']?\s*[:=]\s*)("""[\s\S]*?"""|'''[\s\S]*?'''|[^\r\n]*)/gi

// Bearer/Basic must run before the key=value pass — see the tests for why.
const BEARER_SCHEME_PATTERN = /\b(Bearer|Basic)\s+("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;}\]]+)/gi

const URL_USERINFO_PATTERN = /((?:\b[a-z][a-z\d+.-]*:)?\/\/)[^\s/\\?#]+@/gi

// Only trust field boundaries in complete JSON. Free text may contain punctuation inside credentials.
function redactJsonUrls(text: string, pattern: RegExp): string | undefined {
  if (!text.includes('@') || !text.includes('//') || !/^\s*[{[]/.test(text)) return
  try {
    JSON.parse(text)
  } catch {
    return
  }

  // Replace individual JSON strings to preserve whitespace, duplicate keys and large numeric IDs.
  return text.replace(/"(?:[^"\\]|\\.)*"/g, (token) => {
    const value: string = JSON.parse(token)
    const masked = value.replace(pattern, `$1${REDACTED}@`)
    return masked === value ? token : JSON.stringify(masked)
  })
}

/** URL userinfo and `Bearer`/`Basic` credentials — the part of redactSecretText that needs no key name. */
export function redactCredentialSchemes(text: string): string {
  const masked = redactJsonUrls(text, URL_USERINFO_PATTERN) ?? text.replace(URL_USERINFO_PATTERN, `$1${REDACTED}@`)
  return masked.replace(BEARER_SCHEME_PATTERN, `$1 ${REDACTED}`)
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

// Require a whole header name so serialized policy fields keep their descriptions.
const AUTH_HEADER_PREFIX = String.raw`(?<![\p{ID_Continue}\p{Join_Control}$.-])(?:[Pp][Rr][Oo][Xx][Yy]-)?[Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn]["']?\s*[:=]\s*["']?`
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
const URL_BASIC_AUTH_PATTERN = /(\b[a-z][a-z\d+.-]*:\/\/)[^\s/\\?#@]+:[^\s/\\?#@]+@/gi

/** Well-known credential shapes that carry no key name, e.g. a bare `sk-…` inside an error body. */
export const SECRET_TOKEN_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  {
    name: 'pem-private-key',
    // The footer is optional: a truncated or footerless key still leaks its
    // whole body — detection anchors on the header alone, so redaction must too.
    re: /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----[\s\S]*?(?:-----END\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----|$)/g
  },
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'aws-secret-key', re: /(?<=aws_secret_access_key\s*[=:]\s*)[A-Za-z0-9/+=]{40}/gi },
  {
    name: 'bearer-token',
    re: new RegExp(
      `(?<=${AUTH_HEADER_PREFIX})\\b[Bb][Ee][Aa][Rr][Ee][Rr]\\s+${AUTH_TOKEN_VALUE}|\\bBearer\\s+[A-Za-z0-9_\\-.~+/]+=*${AUTH_TOKEN_BOUNDARY}`,
      'gu'
    )
  },
  {
    name: 'basic-auth',
    re: new RegExp(
      `(?<=${AUTH_HEADER_PREFIX})\\b[Bb][Aa][Ss][Ii][Cc]\\s+${AUTH_TOKEN_VALUE}|\\b[Bb][Aa][Ss][Ii][Cc]\\s+(?:${BASIC_PADDED_BASE64}|${BASIC_UNPADDED_BASE64})${AUTH_TOKEN_BOUNDARY}`,
      'gu'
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
  const masked = redactJsonUrls(text, URL_BASIC_AUTH_PATTERN)
  if (masked !== undefined) return redactSecretTokens(masked, maskRecognizedToken)
  return redactSecretTokens(text, maskRecognizedToken).replace(URL_BASIC_AUTH_PATTERN, `$1${REDACTED}@`)
}

// Skips URL paths like example.com/home/x; only the Windows branch ignores case, and separators may be JSON-escaped.
// Later username words stay masked unless prose follows: `5/6/2026`, all-lowercase `read/write.`, or `read/write ` after `\`.
const HOME_DIRECTORY_PATTERN =
  /(?<![\w.-])(?:\/(?:Users|home)\/[^/\\\s'"`]+|[A-Za-z]:[\\/]+[Uu][Ss][Ee][Rr][Ss][\\/]+[^\\/:;|=,+*?<>"'`[\]\s]+(?:(?: [^\\/:;|=,+*?<>"'`[\]\s]+)+(?=[\\/])(?!(?<= \d+)(?:[\\/]\d+)+(?![\w\\/]|\.\w))(?!(?<= [a-z]+)\/[a-z]+[.,;:?!]+(?![\w\\/]))(?!(?<=[Ss]\\+[^\\/]* [a-z]+)\/[a-z]+[.,;:?!]*\s))?)/g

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

/** Text with each character's span in the original string, so a match found after decoding maps back. */
interface DecodedLayer {
  readonly text: string
  readonly starts: readonly number[]
  readonly ends: readonly number[]
}

const JSON_SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t'
}
const JSON_UNICODE_ESCAPE = /^u[0-9a-fA-F]{4}/
// A secret can sit in a provider body that was itself serialized into another JSON string.
const MAX_JSON_ESCAPE_DEPTH = 3

// Undoes one level of JSON string escaping as any encoder may write it (`"`, `\"`, upper- or lowercase hex).
function unescapeJsonLayer(layer: DecodedLayer): DecodedLayer {
  const { text, starts, ends } = layer
  let decoded = ''
  const decodedStarts: number[] = []
  const decodedEnds: number[] = []
  for (let index = 0; index < text.length;) {
    let length = 1
    let char = text[index]
    if (char === '\\') {
      const rest = text.slice(index + 1, index + 6)
      if (JSON_UNICODE_ESCAPE.test(rest)) {
        char = String.fromCharCode(Number.parseInt(rest.slice(1), 16))
        length = 6
      } else if (rest[0] !== undefined && Object.hasOwn(JSON_SIMPLE_ESCAPES, rest[0])) {
        char = JSON_SIMPLE_ESCAPES[rest[0]]
        length = 2
      }
    }
    decoded += char
    decodedStarts.push(starts[index])
    decodedEnds.push(ends[index + length - 1])
    index += length
  }
  return { text: decoded, starts: decodedStarts, ends: decodedEnds }
}

// Percent escapes are case-insensitive (`%2f` = `%2F`); uppercasing them keeps every index in place.
const normalizePercentEscapes = (text: string) => text.replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase())

// A lone UTF-16 surrogate or a stray `%` makes the URI codecs throw; that spelling then cannot occur.
function uriSpellings(secret: string): string[] {
  const spellings = [secret]
  for (const convert of [encodeURIComponent, decodeURIComponent]) {
    try {
      spellings.push(convert(secret))
    } catch {
      // Keep the spellings that exist.
    }
  }
  return spellings
}

// A shorter remainder is indistinguishable from ordinary text before an ellipsis.
const MIN_TRUNCATED_SECRET_LENGTH = 4

// Error text is cut at a fixed length and marked with `…`, which can leave only the start of a secret.
function truncatedSecretLength(text: string, cut: number, secret: string): number {
  for (let length = Math.min(secret.length - 1, cut); length >= MIN_TRUNCATED_SECRET_LENGTH; length--) {
    if (text.startsWith(secret.slice(0, length), cut - length)) return length
  }
  return 0
}

/** A shorter literal also occurs inside ordinary words, so it is only masked where it stands alone. */
export const MIN_MASKABLE_SECRET_LENGTH = 4

const ASCII_WORD_CHARACTER = /[A-Za-z0-9]/
const ENDS_WITH_PERCENT_ESCAPE = /%[0-9A-F]{2}$/

function standsAlone(text: string, at: number, length: number): boolean {
  const joins = (inner: string, outer: string | undefined) =>
    ASCII_WORD_CHARACTER.test(inner) && outer !== undefined && ASCII_WORD_CHARACTER.test(outer)
  const end = at + length
  if (joins(text[end - 1], text[end])) return false
  return !joins(text[at], text[at - 1]) || ENDS_WITH_PERCENT_ESCAPE.test(text.slice(Math.max(0, at - 3), at))
}

// A provider can echo a credential inside JSON (escaped by any encoder, possibly serialized again) or a URL
// (encoded, decoded, any hex case). Each spelling is searched in the text and in each JSON-unescaped layer,
// and hits map back to original spans.
function literalSpans(text: string, secrets: readonly string[]): Array<[number, number]> {
  const needles = [
    ...new Set(secrets.flatMap((secret) => (secret ? uriSpellings(secret).map(normalizePercentEscapes) : [])))
  ]
  const spans: Array<[number, number]> = []
  const collect = (source: string, toSpan: (at: number, length: number) => [number, number]) => {
    const haystack = normalizePercentEscapes(source)
    for (const needle of needles) {
      for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
        if (needle.length >= MIN_MASKABLE_SECRET_LENGTH || standsAlone(haystack, at, needle.length)) {
          spans.push(toSpan(at, needle.length))
        }
      }
      for (let cut = haystack.indexOf('…'); cut !== -1; cut = haystack.indexOf('…', cut + 1)) {
        const length = truncatedSecretLength(haystack, cut, needle)
        if (length > 0) spans.push(toSpan(cut - length, length))
      }
    }
  }
  collect(text, (at, length) => [at, at + length])
  if (!text.includes('\\')) return spans
  let layer: DecodedLayer = {
    text,
    starts: Array.from({ length: text.length }, (_, index) => index),
    ends: Array.from({ length: text.length }, (_, index) => index + 1)
  }
  for (let depth = 1; depth <= MAX_JSON_ESCAPE_DEPTH && layer.text.includes('\\'); depth++) {
    layer = unescapeJsonLayer(layer)
    const { starts, ends } = layer
    collect(layer.text, (at, length) => [starts[at], ends[at + length - 1]])
  }
  return spans
}

// Matches are found in the original text and overlapping spans merged, so masking one secret
// never breaks the match of a longer or overlapping one and leaks its remainder.
function maskLiteralSpans(text: string, secrets: readonly string[], replacement: string): string {
  const spans = literalSpans(text, secrets)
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

/** Redact exact runtime-known secret literals, and their start before a `…` cut, from every string nested in a JSON-like value. */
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

const AUTH_SCHEME_VALUE = /^\S+\s+(.+)$/s

/**
 * Every credential literal a provider request carries: the API keys plus the custom header values
 * (`extraHeaders` may still hold non-string values migrated from v1). Cookie-style `a=b; c=d` values
 * also yield their segments, and a `<scheme> <credential>` value yields the bare credential, which a
 * gateway may echo without its scheme. Short values are kept only for headers that carry a credential;
 * elsewhere they are descriptive, such as a version or a region.
 */
export function providerRequestSecrets(apiKeys: Iterable<string>, extraHeaders: object | undefined): string[] {
  const headerValues = Object.entries(extraHeaders ?? {}).flatMap(([name, headerValue]) => {
    let value: string
    try {
      value = String(headerValue ?? '').trim()
    } catch {
      return []
    }
    const segments = value.split(';')
    const segmentValues = segments.flatMap((segment) => {
      const separator = segment.indexOf('=')
      return separator === -1 ? [] : [segment.slice(separator + 1)]
    })
    const carriesCredential = isSensitiveKey(name) || /^(?:Bearer|Basic|Token|Bot)\s/i.test(value)
    const credential = carriesCredential ? AUTH_SCHEME_VALUE.exec(value)?.[1] : undefined
    return [value, ...(segments.length > 1 ? segments : []), ...segmentValues, ...(credential ? [credential] : [])]
      .map((part) => part.trim())
      .filter((part) => carriesCredential || part.length >= MIN_MASKABLE_SECRET_LENGTH)
  })
  return [...[...apiKeys].map((key) => key.trim()), ...headerValues].filter(Boolean)
}
