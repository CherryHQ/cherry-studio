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

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function percentByte(value: string, index: number): number | undefined {
  if (value[index] !== '%') return undefined
  const hex = value.slice(index + 1, index + 3)
  return /^[0-9a-fA-F]{2}$/.test(hex) ? Number.parseInt(hex, 16) : undefined
}

function decodePercentEscape(value: string, start: number): { text: string; end: number } | undefined {
  const bytes: number[] = []
  let index = start
  while (bytes.length < 4) {
    const byte = percentByte(value, index)
    if (byte === undefined) break
    bytes.push(byte)
    index += 3
  }
  for (let length = bytes.length; length > 0; length -= 1) {
    try {
      return { text: UTF8_DECODER.decode(new Uint8Array(bytes.slice(0, length))), end: start + length * 3 }
    } catch {
      // Try a shorter prefix so a valid escape after an invalid byte still decodes.
    }
  }
  return undefined
}

// Keep literal `%` and invalid UTF-8 escapes while decoding valid sequences from the raw userinfo.
function decodeCredential(value: string): string {
  let result = ''
  let index = 0
  while (index < value.length) {
    if (value[index] !== '%') {
      result += value[index]
      index += 1
      continue
    }
    const decoded = decodePercentEscape(value, index)
    if (decoded) {
      result += decoded.text
      index = decoded.end
      continue
    }
    const isEscape = percentByte(value, index) !== undefined
    const length = isEscape ? 3 : 1
    result += value.slice(index, index + length)
    index += length
  }
  return result
}

function splitProxyAuthority(proxyUrl: string): { start: number; end: number; value: string } | undefined {
  const schemeEnd = proxyUrl.indexOf('://')
  if (schemeEnd === -1) return undefined
  const start = schemeEnd + 3
  const endOffset = proxyUrl.slice(start).search(/[/?#\\]/)
  const end = endOffset === -1 ? proxyUrl.length : start + endOffset
  return { start, end, value: proxyUrl.slice(start, end) }
}

function parseRawProxyCredentials(proxyUrl: string): { userId?: string; password?: string } | undefined {
  const authority = splitProxyAuthority(proxyUrl)
  if (!authority) return undefined
  const userinfoEnd = authority.value.lastIndexOf('@')
  if (userinfoEnd === -1) return undefined
  const rawUserinfo = authority.value.slice(0, userinfoEnd)
  const separator = rawUserinfo.indexOf(':')
  const rawUser = separator === -1 ? rawUserinfo : rawUserinfo.slice(0, separator)
  const rawPassword = separator === -1 ? undefined : rawUserinfo.slice(separator + 1)
  return {
    userId: rawUser ? decodeCredential(rawUser) : undefined,
    password: rawPassword ? decodeCredential(rawPassword) : undefined
  }
}

// Rebuild the configured URL around the normalized userinfo so unrelated parts (such as an
// explicit default port) stay exactly as the user entered them.
function replaceCredentialUserinfo(proxyUrl: string, userId?: string, password?: string): string {
  const authority = splitProxyAuthority(proxyUrl)
  if (!authority) return proxyUrl
  const userinfoEnd = authority.value.lastIndexOf('@')
  if (userinfoEnd === -1) return proxyUrl
  const encodedUser = userId === undefined ? '' : encodeURIComponent(userId)
  const encodedPassword = password === undefined ? undefined : encodeURIComponent(password)
  const encodedUserinfo = encodedPassword === undefined ? `${encodedUser}@` : `${encodedUser}:${encodedPassword}@`
  return (
    proxyUrl.slice(0, authority.start) +
    encodedUserinfo +
    authority.value.slice(userinfoEnd + 1) +
    proxyUrl.slice(authority.end)
  )
}

/** Normalize the configured proxy once in main before any runtime-local adapter consumes it. */
export function normalizeProxyEndpoint(proxyUrl: string | undefined): ProxyEndpoint | null {
  if (!proxyUrl) return null

  const url = new URL(proxyUrl)
  const displayOrigin = `${url.protocol}//${url.host}`
  const rawCredentials = parseRawProxyCredentials(proxyUrl)
  const userId = rawCredentials ? rawCredentials.userId : url.username ? decodeCredential(url.username) : undefined
  const password = rawCredentials ? rawCredentials.password : url.password ? decodeCredential(url.password) : undefined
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
