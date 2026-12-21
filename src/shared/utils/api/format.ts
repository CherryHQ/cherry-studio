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

export function splitUrlParts(url: string) {
  const hashIndex = url.indexOf('#')
  const hash = hashIndex < 0 ? '' : url.slice(hashIndex)
  const beforeHash = hashIndex < 0 ? url : url.slice(0, hashIndex)
  const index = beforeHash.indexOf('?')
  return {
    path: index < 0 ? beforeHash : beforeHash.slice(0, index),
    query: index < 0 ? '' : beforeHash.slice(index + 1),
    hash
  }
}

// Keep templates and signed query strings byte-for-byte intact.
export function appendUrlPath(baseUrl: string, suffix: string): string {
  const base = splitUrlParts(baseUrl)
  const tail = splitUrlParts(suffix)
  const path = tail.path.startsWith('/') ? base.path.replace(/\/+$/, '') : base.path
  const query = [base.query, tail.query].filter(Boolean).join('&')
  return path + tail.path + (query ? '?' + query : '') + (tail.hash || base.hash)
}

export function stripUrlQuery(url: string) {
  const { path, query } = splitUrlParts(url)
  return { url: path.replace(/\/+$/, ''), query }
}

export function replaceUrlPathEnd(url: string, pattern: RegExp, replacement = ''): string {
  if (!url.includes('?')) return url.replace(pattern, replacement)
  const { path } = splitUrlParts(url)
  return path.replace(pattern, replacement) + url.slice(path.length)
}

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
    return VERSION_REGEX.test(splitUrlParts(host).path)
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
  if (url.includes('#')) return undefined
  const match = splitUrlParts(url).path.match(TRAILING_VERSION_REGEX)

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
  return replaceUrlPathEnd(url, TRAILING_VERSION_REGEX)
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
  return replaceUrlPathEnd(url, /\/$/)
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
  const trimmed = trim(host)
  if (trimmed.endsWith('#')) return withoutTrailingSharp(trimmed)
  const normalizedHost = withoutTrailingSlash(trimmed)
  if (!normalizedHost) {
    return ''
  }

  if (!supportApiVersion || hasApiVersion(normalizedHost)) return normalizedHost
  return normalizedHost.includes('?')
    ? appendUrlPath(normalizedHost, `/${apiVersion}`)
    : `${normalizedHost}/${apiVersion}`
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
      url.hostname.endsWith('aiplatform.googleapis.com') &&
      url.pathname === '/' &&
      !url.port &&
      !url.search &&
      !url.hash
    )
  } catch {
    return false
  }
}

export function formatOpenAIChatBaseHost(host: string, appendApiVersion = true): string {
  return formatGoogleOpenAICompatBaseHost(host, appendApiVersion) ?? formatApiHost(host, appendApiVersion)
}

export function formatGoogleOpenAICompatBaseHost(host: string, appendApiVersion: boolean): string | undefined {
  const trimmed = host.trim()
  if (
    appendApiVersion &&
    !trimmed.endsWith('#') &&
    withoutTrailingSlash(splitUrlParts(trimmed).path) === 'https://generativelanguage.googleapis.com/v1beta'
  ) {
    return appendUrlPath(trimmed, '/openai')
  }
  return undefined
}

// Ollama appends /chat itself, including for explicit # overrides.
export function formatOllamaApiHost(host: string): string {
  const trimmed = host.trim()
  const base = replaceUrlPathEnd(withoutTrailingSharp(trimmed), /\/+$/)
  if (trimmed.endsWith('#')) return replaceUrlPathEnd(base, /\/chat$/)
  const { path } = splitUrlParts(base)
  const stripped = path
    .replace(/\/v1$/, '')
    .replace(/\/chat$/, '')
    .replace(/\/api$/, '')
    .replace(/\/chat$/, '')
  return `${stripped}/api${base.slice(path.length)}`
}
