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

// `new URL()` accepts a raw `%` in userinfo, which `decodeURIComponent` rejects; keep it literal.
function decodeCredential(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** Normalize the configured proxy once in main before any runtime-local adapter consumes it. */
export function normalizeProxyEndpoint(proxyUrl: string | undefined): ProxyEndpoint | null {
  if (!proxyUrl) return null

  const url = new URL(proxyUrl)
  const displayOrigin = `${url.protocol}//${url.host}`
  const userId = url.username ? decodeCredential(url.username) : undefined
  const password = url.password ? decodeCredential(url.password) : undefined
  if (userId !== undefined || password !== undefined) {
    // Downstream proxy agents run `decodeURIComponent` on userinfo; re-encode the decoded
    // credential so a literal `%` survives that round trip instead of throwing.
    url.username = userId === undefined ? '' : encodeURIComponent(userId)
    url.password = password === undefined ? '' : encodeURIComponent(password)
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    return { kind: 'http', url: url.toString(), displayOrigin }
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
    url: url.toString(),
    displayOrigin
  }
}
