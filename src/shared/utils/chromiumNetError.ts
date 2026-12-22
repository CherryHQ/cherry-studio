import { classifyErrorCategory } from './errorCategory'

const CHROMIUM_NET_ERROR_PATTERN = /^net::(ERR_[A-Z0-9_]+)(?:\b|$)/

// Extra Chromium environment network codes not covered by classifyErrorCategory's
// network/stream/proxy branches. Config/argument errors stay excluded on purpose.
const CHROMIUM_NETWORK_EXTRA_CODES = new Set([
  'ERR_UNSAFE_PORT',
  'ERR_ADDRESS_INVALID',
  'ERR_CONNECTION_FAILED',
  'ERR_NETWORK_ACCESS_DENIED',
  'ERR_NETWORK_IO_SUSPENDED',
  'ERR_SOCKS_CONNECTION_FAILED',
  'ERR_SOCKS_CONNECTION_HOST_UNREACHABLE',
  'ERR_SOCKET_NOT_CONNECTED',
  'ERR_QUIC_PROTOCOL_ERROR',
  'ERR_QUIC_HANDSHAKE_FAILED',
  'ERR_DNS_TIMED_OUT'
])

/** Return true when a Chromium `net::ERR_*` message represents an environment network failure. */
export function isChromiumNetErrorMessage(message: string): boolean {
  const match = CHROMIUM_NET_ERROR_PATTERN.exec(message.trim())
  if (!match) return false
  const code = match[1]
  if (CHROMIUM_NETWORK_EXTRA_CODES.has(code)) return true
  const category = classifyErrorCategory({ text: `net::${code}` })
  return category === 'network' || category === 'stream' || category === 'proxy'
}

/** Return true when an Error matches a codeless Chromium `net::ERR_*` network failure. */
export function isChromiumNetError(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'Error') return false
  if ('code' in error && typeof error.code === 'string') return false
  return isChromiumNetErrorMessage(error.message)
}
