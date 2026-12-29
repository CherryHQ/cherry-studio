import { trim } from 'es-toolkit/compat'

/**
 * Matches an API version at the end of a URL (with optional trailing slash).
 * Used to detect and extract versions only from the trailing position.
 */
const TRAILING_VERSION_REGEX = /\/v\d+(?:alpha|beta)?\/?$/i

/**
 * Matches a version segment in a path that starts with `/v<number>` and optionally
 * continues with `alpha` or `beta`. The segment may be followed by `/` or the end
 * of the string (useful for cases like `/v3alpha/resources`).
 */
const VERSION_REGEX = /\/v\d+(?:alpha|beta)?(?:\/|$)/i

const FULL_IMAGE_REQUEST_SUFFIXES = ['/images/generations', '/images/edits'] as const

/**
 * Single-segment tails after a dotted version that denote a gateway base host,
 * not a vendor full request path. `openai` is the OpenAI-compatible gateway
 * marker; `custom`/`gateway`/`relay`/`proxy`/`api` are generic placeholders
 * used for legacy `...#` base hosts (see #25653 review).
 */
const GENERIC_IMAGE_GATEWAY_TAILS = new Set(['openai', 'custom', 'gateway', 'relay', 'proxy', 'api'])

/**
 * Formats an API key string.
 *
 * @param {string} value - The API key string to format.
 * @returns {string} The formatted API key string.
 */
export function formatApiKeys(value: string): string {
  return value.replaceAll('，', ',').replaceAll('\n', ',')
}

/**
 * Splits an API key string into non-empty keys.
 *
 * Commas may be escaped as `\,` and backslashes as `\\` when they are part of a key value.
 */
export function splitApiKeyString(keyStr: string): string[] {
  const keys: string[] = []
  let current = ''

  for (let index = 0; index < keyStr.length; index++) {
    const char = keyStr[index]
    if (char === '\\' && index + 1 < keyStr.length) {
      const next = keyStr[index + 1]
      if (next === ',' || next === '\\') {
        current += next
        index++
        continue
      }
    }
    if (char === ',') {
      keys.push(current)
      current = ''
      continue
    }
    current += char
  }
  keys.push(current)

  return keys.map((key) => key.trim()).filter(Boolean)
}

/**
 * Mask an API key for transient display while retaining enough prefix and
 * suffix characters to distinguish configured keys.
 */
export function maskApiKey(key: string): string {
  if (!key) return ''

  return key.length > 8 ? `${key.slice(0, 2)}****${key.slice(-4)}` : key
}

/**
 * Joins API keys into the comma-separated input format accepted by splitApiKeyString.
 */
export function joinApiKeyString(apiKeys: readonly string[]): string {
  return apiKeys.map((key) => key.replaceAll('\\', '\\\\').replaceAll(',', '\\,')).join(', ')
}

/**
 * Determines whether a host or path string contains a version-like segment (e.g., /v1, /v2beta).
 *
 * @param host - The host or path string to check.
 * @returns True if the path contains a version string, false otherwise.
 */
export function hasApiVersion(host?: string): boolean {
  if (!host) return false

  try {
    const url = new URL(host)
    return VERSION_REGEX.test(url.pathname)
  } catch {
    // If the input cannot be parsed as a full URL, treat it as a path and test directly.
    return VERSION_REGEX.test(host)
  }
}

/**
 * Extracts the trailing API version segment from a URL path.
 *
 * This function extracts API version patterns (e.g., `v1`, `v2beta`) from the end of a URL.
 * Only versions at the end of the path are extracted, not versions in the middle.
 * The returned version string does not include leading or trailing slashes.
 *
 * @param {string} url - The URL string to parse.
 * @returns {string | undefined} The trailing API version found (e.g., 'v1', 'v2beta'), or undefined if none found.
 *
 * @example
 * getTrailingApiVersion('https://api.example.com/v1') // 'v1'
 * getTrailingApiVersion('https://api.example.com/v2beta/') // 'v2beta'
 * getTrailingApiVersion('https://api.example.com/v1/chat') // undefined (version not at end)
 * getTrailingApiVersion('https://gateway.ai.cloudflare.com/v1/xxx/v1beta') // 'v1beta'
 * getTrailingApiVersion('https://api.example.com') // undefined
 */
export function getTrailingApiVersion(url: string): string | undefined {
  const match = url.match(TRAILING_VERSION_REGEX)

  if (match) {
    // Extract version without leading slash and trailing slash
    return match[0].replace(/^\//, '').replace(/\/$/, '')
  }

  return undefined
}

/**
 * Removes the trailing API version segment from a URL path.
 *
 * This function removes API version patterns (e.g., `/v1`, `/v2beta`) from the end of a URL.
 * Only versions at the end of the path are removed, not versions in the middle.
 *
 * @param {string} url - The URL string to process.
 * @returns {string} The URL with the trailing API version removed, or the original URL if no trailing version found.
 *
 * @example
 * withoutTrailingApiVersion('https://api.example.com/v1') // 'https://api.example.com'
 * withoutTrailingApiVersion('https://api.example.com/v2beta/') // 'https://api.example.com'
 * withoutTrailingApiVersion('https://api.example.com/v1/chat') // 'https://api.example.com/v1/chat' (no change)
 * withoutTrailingApiVersion('https://api.example.com') // 'https://api.example.com'
 */
export function withoutTrailingApiVersion(url: string): string {
  return url.replace(TRAILING_VERSION_REGEX, '')
}

/**
 * Removes the trailing slash from a URL string if it exists.
 *
 * @param url - The URL string to process
 * @returns The URL string without a trailing slash
 *
 * @example
 * ```ts
 * withoutTrailingSlash('https://example.com/') // 'https://example.com'
 * withoutTrailingSlash('https://example.com')  // 'https://example.com'
 * ```
 */
export function withoutTrailingSlash(url: string): string {
  return url.replace(/\/$/, '')
}

/**
 * Checks if a URL string ends with a trailing '#' character.
 *
 * @template T - The string type to preserve type safety
 * @param {T} url - The URL string to check
 * @returns {boolean} True if the URL ends with '#', false otherwise
 *
 * @example
 * ```ts
 * isWithTrailingSharp('https://example.com#') // true
 * isWithTrailingSharp('https://example.com')  // false
 * ```
 */
export function isWithTrailingSharp<T extends string>(url: T): boolean {
  return url.endsWith('#')
}

/**
 * Removes the trailing '#' from a URL string if it exists.
 *
 * @example
 * ```ts
 * withoutTrailingSharp('https://example.com#') // 'https://example.com'
 * withoutTrailingSharp('https://example.com')  // 'https://example.com'
 * ```
 */
export function withoutTrailingSharp(url: string): string {
  return url.replace(/#$/, '')
}

/**
 * Formats an API host URL by normalizing it and optionally appending an API version.
 *
 * @param host - The API host URL to format. Leading/trailing whitespace will be trimmed and trailing slashes removed.
 * @param supportApiVersion - Whether the API version is supported. Defaults to `true`.
 * @param apiVersion - The API version to append if needed. Defaults to `'v1'`.
 *
 * @returns The formatted API host URL. If the host is empty after normalization, returns an empty string.
 *          If the host ends with '#', API version is not supported, or the host already contains a version, returns the normalized host with trailing '#' removed.
 *          Otherwise, returns the host with the API version appended.
 *
 * @example
 * formatApiHost('https://api.example.com/') // Returns 'https://api.example.com/v1'
 * formatApiHost('https://api.example.com#') // Returns 'https://api.example.com'
 * formatApiHost('https://api.example.com/v2', true, 'v1') // Returns 'https://api.example.com/v2'
 */
export function formatApiHost(host?: string, supportApiVersion: boolean = true, apiVersion: string = 'v1'): string {
  const normalizedHost = withoutTrailingSlash(trim(host))
  if (!normalizedHost) {
    return ''
  }

  const shouldAppendApiVersion = !(normalizedHost.endsWith('#') || !supportApiVersion || hasApiVersion(normalizedHost))

  if (shouldAppendApiVersion) {
    return `${normalizedHost}/${apiVersion}`
  } else {
    return withoutTrailingSharp(normalizedHost)
  }
}

/**
 * Whether a host is an official Vertex endpoint carrying no user override.
 * The Vertex SDK owns the `/projects/{project}/locations/{location}` segment,
 * so such a host is the default, not a base URL to send requests to.
 * `URL` normalises the default `:443` away, leaving `port` set only for a real
 * override; a lone trailing `#` parses to an empty hash and stays default.
 */
export function isBareVertexApiHost(host: string): boolean {
  try {
    const url = new URL(trim(host))
    return (
      (url.hostname === 'aiplatform.googleapis.com' || url.hostname.endsWith('-aiplatform.googleapis.com')) &&
      url.pathname === '/' &&
      !url.port &&
      !url.search &&
      !url.hash
    )
  } catch {
    return false
  }
}

/**
 * Normalise an Ollama base URL: strip trailing `/v1` / `/api` / `/chat`,
 * append `/api`.
 */
export function formatOllamaApiHost(host: string): string {
  const normalizedHost = withoutTrailingSlash(host)
    ?.replace(/\/v1$/, '')
    ?.replace(/\/api$/, '')
    ?.replace(/\/chat$/, '')
  return formatApiHost(normalizedHost + '/api', false)
}

/**
 * Whether an image endpoint baseUrl is a complete request URL that must be
 * POSTed as-is instead of `baseURL + /images/generations|edits`.
 *
 * Full-URL cases (see #18572, iFlytek Spark TTI `.../v2.1/tti`):
 * - already ends with `/images/generations` or `/images/edits` on the parsed
 *   pathname (pasted full OpenAI path with an optional query — appending again
 *   would double the suffix), or
 * - a dotted-version vendor path with exactly one trailing segment
 *   (`/v2.1/tti`), which `hasApiVersion` does not recognise and
 *   `formatApiHost` would otherwise corrupt with a spurious `/v1`.
 *
 * Narrowing (review #25653): gateway bases such as `.../v2.1/openai/v1`
 * (two segments after the dotted version), `.../v2.1/openai`/`.../v2.1/custom`
 * (generic gateway tails), or a trailing plain version like `/v1` stay base
 * hosts and keep the legacy `base + /images/...` SDK join. A trailing `#` is
 * stripped before detection, so `.../v2.1/tti#` is also a full request URL.
 * A bare `.../custom#` stays a base host and keeps the legacy behaviour.
 */
export function isFullImageRequestUrl(url?: string): boolean {
  const trimmed = trim(url ?? '')
  if (!trimmed) return false

  const noSharp = withoutTrailingSharp(trimmed)
  if (!noSharp) return false

  let pathname: string
  try {
    pathname = new URL(noSharp).pathname
  } catch {
    const queryIndex = noSharp.search(/[?#]/)
    pathname = queryIndex === -1 ? noSharp : noSharp.slice(0, queryIndex)
  }
  if (!pathname) return false

  const normalizedPath = withoutTrailingSlash(pathname)
  if (!normalizedPath) return false

  const lowerPath = normalizedPath.toLowerCase()
  if ((FULL_IMAGE_REQUEST_SUFFIXES as readonly string[]).some((suffix) => lowerPath.endsWith(suffix))) {
    return true
  }

  // Dotted-version vendor path, e.g. `.../v2.1/tti` — full API path, not a base host.
  // Require exactly one segment after the dotted version so gateway bases like
  // `.../v2.1/openai/v1` (two segments) retain SDK path joining.
  const dottedTail = normalizedPath.match(/\/v\d+\.\d+\/([^/]+)$/i)
  if (dottedTail) {
    const tail = dottedTail[1]
    // A trailing plain version (`.../v2.1/v1`) is a gateway base, not a vendor path.
    if (/^v\d+(?:alpha|beta)?$/i.test(tail)) return false
    // Generic single-segment gateway placeholders (`.../v2.1/openai`,
    // `.../v2.1/custom`) stay base hosts with legacy SDK joining; `.../v2.1/tti`
    // is a vendor full path (see #18572, #25653 review).
    if (GENERIC_IMAGE_GATEWAY_TAILS.has(tail.toLowerCase())) return false
    return true
  }

  // A trailing `#` alone does not imply full-URL (preserves `.../custom#` base behaviour);
  // only the suffix / dotted-version cases above opt in.
  return false
}

/**
 * Normalise a full image request URL: trim, strip a trailing `#` opt-in and
 * any trailing slash on the path, preserving an optional query string.
 * Returns `''` for empty input.
 *
 * `.../v2.1/tti?prefix=tenant/` keeps its query verbatim (the trailing slash
 * lives inside the query value, not on the path).
 */
export function normalizeFullImageRequestUrl(url?: string): string {
  const trimmed = trim(url ?? '')
  if (!trimmed) return ''
  const noSharp = withoutTrailingSharp(trimmed)
  if (!noSharp) return ''

  try {
    const parsed = new URL(noSharp)
    const pathname = parsed.pathname.length > 1 ? withoutTrailingSlash(parsed.pathname) : parsed.pathname
    return `${parsed.origin}${pathname}${parsed.search}`
  } catch {
    const queryIndex = noSharp.search(/[?#]/)
    if (queryIndex === -1) return withoutTrailingSlash(noSharp)
    const base = noSharp.slice(0, queryIndex)
    const rest = noSharp.slice(queryIndex)
    if (rest.startsWith('?')) {
      const hashIndex = rest.indexOf('#')
      const search = hashIndex === -1 ? rest : rest.slice(0, hashIndex)
      return `${withoutTrailingSlash(base)}${search}`
    }
    return withoutTrailingSlash(base)
  }
}
