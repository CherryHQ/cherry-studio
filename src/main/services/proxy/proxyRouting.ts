// Chromium already selected the route for this request, including DIRECT.
export const SKIP_GLOBAL_NODE_PROXY = Symbol.for('cherry.skipGlobalNodeProxy')

export type ProxyEndpoint =
  | {
      kind: 'http'
      url: string
      displayOrigin: string
    }
  | {
      kind: 'socks'
      version: 4 | 5
      host: string
      port: number
      userId?: string
      password?: string
      url: string
      displayOrigin: string
    }

// `new URL()` accepts a raw `%` in userinfo, which `decodeURIComponent` rejects; keep it literal
// while still decoding escapes the URL parser itself introduced (such as a raw colon as `%3A`).
function decodeCredential(value: string): string {
  const escaped = value.replace(/%(?![0-9a-fA-F]{2})/g, '%25')
  try {
    return decodeURIComponent(escaped)
  } catch {
    return value
  }
}

// Rebuild the configured URL around the normalized userinfo so unrelated parts (such as an
// explicit default port) stay exactly as the user entered them.
function replaceCredentialUserinfo(proxyUrl: string, userId?: string, password?: string): string {
  const schemeEnd = proxyUrl.indexOf('://')
  if (schemeEnd === -1) return proxyUrl
  const authorityStart = schemeEnd + 3
  const authorityEndOffset = proxyUrl.slice(authorityStart).search(/[/?#]/)
  const authorityEnd = authorityEndOffset === -1 ? proxyUrl.length : authorityStart + authorityEndOffset
  const authority = proxyUrl.slice(authorityStart, authorityEnd)
  const userinfoEnd = authority.lastIndexOf('@')
  if (userinfoEnd === -1) return proxyUrl
  const encodedUser = userId === undefined ? '' : encodeURIComponent(userId)
  const encodedPassword = password === undefined ? undefined : encodeURIComponent(password)
  const encodedUserinfo = encodedPassword === undefined ? `${encodedUser}@` : `${encodedUser}:${encodedPassword}@`
  return (
    proxyUrl.slice(0, authorityStart) +
    encodedUserinfo +
    authority.slice(userinfoEnd + 1) +
    proxyUrl.slice(authorityEnd)
  )
}

/** Normalize the configured proxy once in main before any runtime-local adapter consumes it. */
export function normalizeProxyEndpoint(proxyUrl: string | undefined): ProxyEndpoint | null {
  if (!proxyUrl) return null

  const url = new URL(proxyUrl)
  const displayOrigin = `${url.protocol}//${url.host}`
  const userId = url.username ? decodeCredential(url.username) : undefined
  const password = url.password ? decodeCredential(url.password) : undefined
  // Downstream proxy agents run `decodeURIComponent` on userinfo; re-encode the decoded
  // credential so a literal `%` survives that round trip instead of throwing.
  const normalizedUrl =
    userId !== undefined || password !== undefined ? replaceCredentialUserinfo(proxyUrl, userId, password) : proxyUrl
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    return { kind: 'http', url: normalizedUrl, displayOrigin }
  }
  if (url.protocol !== 'socks:' && url.protocol !== 'socks4:' && url.protocol !== 'socks5:') {
    throw new Error(`Unsupported proxy protocol: ${url.protocol}`)
  }

  const port = Number(url.port)
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error('SOCKS proxy URL must include a valid port')
  }
  return {
    kind: 'socks',
    version: url.protocol === 'socks4:' ? 4 : 5,
    host: url.hostname,
    port,
    userId,
    password,
    url: normalizedUrl,
    displayOrigin
  }
}
