const TRAILING_VERSION_REGEX = /\/v\d+(?:alpha|beta)?\/?$/i
const VERSION_REGEX = /\/v\d+(?:alpha|beta)?(?:\/|$)/i

function trimHost(value?: string): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** Determines whether a host or path string contains a version-like segment (e.g. `/v1`, `/v2beta`). */
export function hasApiVersion(host?: string): boolean {
  if (!host) return false

  try {
    const url = new URL(host)
    return VERSION_REGEX.test(url.pathname)
  } catch {
    return VERSION_REGEX.test(host)
  }
}

/** Extracts the trailing API version segment from a URL path without slashes. */
export function getTrailingApiVersion(url: string): string | undefined {
  const match = url.match(TRAILING_VERSION_REGEX)
  if (!match) return undefined
  return match[0].replace(/^\//, '').replace(/\/$/, '')
}

/** Removes the trailing API version segment from a URL path. */
export function withoutTrailingApiVersion(url: string): string {
  return url.replace(TRAILING_VERSION_REGEX, '')
}

/** Removes a single trailing slash from a URL string if it exists. */
export function withoutTrailingSlash(url: string): string {
  return url.replace(/\/$/, '')
}

/** Checks if a URL string ends with `#`. */
export function isWithTrailingSharp<T extends string>(url: T): boolean {
  return url.endsWith('#')
}

/** Removes a trailing `#` from a URL string if it exists. */
export function withoutTrailingSharp<T extends string>(url: T): T {
  return url.replace(/#$/, '') as T
}

/**
 * Normalizes an API host URL and appends `/${apiVersion}` unless disabled,
 * terminated with `#`, or already carrying an API version segment.
 */
export function formatApiHost(host?: string, supportApiVersion: boolean = true, apiVersion: string = 'v1'): string {
  const normalizedHost = withoutTrailingSlash(trimHost(host))
  if (!normalizedHost) {
    return ''
  }

  const shouldAppendApiVersion = !(normalizedHost.endsWith('#') || !supportApiVersion || hasApiVersion(normalizedHost))

  if (shouldAppendApiVersion) {
    return `${normalizedHost}/${apiVersion}`
  }
  return withoutTrailingSharp(normalizedHost)
}
