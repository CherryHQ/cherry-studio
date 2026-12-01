import { lookup, promises as dnsPromises, type LookupAddress } from 'node:dns'
import { BlockList, isIP } from 'node:net'

import { RequestError, Server } from 'proxy-chain'

/**
 * Private/special IP ranges refused for DNS-resolved targets to prevent SSRF.
 * Deliberately omits 198.18.0.0/15 (RFC 2544 benchmarking) because Clash, Surge,
 * and Mihomo TUN fake-IP proxies answer intercepted lookups from that subnet.
 */
const BLOCKED_DNS_RANGES = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
] as const) {
  BLOCKED_DNS_RANGES.addSubnet(address, prefix, 'ipv4')
}
for (const [address, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8]
] as const) {
  BLOCKED_DNS_RANGES.addSubnet(address, prefix, 'ipv6')
}

const LOOPBACK_BYPASS = new BlockList()
LOOPBACK_BYPASS.addSubnet('127.0.0.0', 8, 'ipv4')
LOOPBACK_BYPASS.addAddress('::1', 'ipv6')

export function normalizeHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
}

export function isBlockedDnsAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 0) return true
  return BLOCKED_DNS_RANGES.check(address, family === 6 ? 'ipv6' : 'ipv4')
}

function isLoopbackLiteral(host: string): boolean {
  const family = isIP(host)
  if (family === 0) return false
  return LOOPBACK_BYPASS.check(host, family === 6 ? 'ipv6' : 'ipv4')
}

export function redactProxyUrl(raw: string): string {
  const parsed = new URL(raw)
  if (parsed.username || parsed.password) {
    parsed.username = ''
    parsed.password = ''
  }
  return parsed.toString().replace(/\/$/, '')
}

export interface SandboxProxyOptions {
  upstreamProxyUrl?: string
}

/** Each lease owns its proxy; only explicitly granted host/port pairs are forwarded. */
export async function createProxy(
  targets: readonly { host: string; port: number }[],
  onFailure: () => void,
  options?: SandboxProxyOptions
) {
  const allowed = new Set(targets.map(({ host, port }) => `${normalizeHost(host)}:${port}`))
  const upstreamProxyUrl = options?.upstreamProxyUrl
  const server = new Server({
    host: '127.0.0.1',
    port: 0,
    prepareRequestFunction: async ({ hostname, port }) => {
      const host = normalizeHost(hostname)
      if (!allowed.has(`${host}:${port}`)) throw new RequestError('Sandbox destination denied', 403)
      if (upstreamProxyUrl && !isLoopbackLiteral(host)) {
        if (!isIP(host)) {
          try {
            const resolved = await dnsPromises.lookup(host, { all: true })
            if (resolved.some((entry) => isBlockedDnsAddress(entry.address))) {
              throw new RequestError('Private DNS destination denied', 403)
            }
          } catch (error) {
            if (error instanceof RequestError) throw error
            // Proxy-only corporate DNS may not resolve locally; allow upstream resolution on ENOTFOUND/EAI_AGAIN.
          }
        }
        return { upstreamProxyUrl }
      }
      return {
        // Private destinations require an explicit IP grant, never a DNS alias.
        dnsLookup: new Proxy(lookup, {
          apply(target, receiver, [name, lookupOptions, callback]) {
            return Reflect.apply(target, receiver, [
              name,
              lookupOptions,
              (error: Error | null, address: string | LookupAddress[], family: number) => {
                if (error) return callback(error, address, family)
                const addresses = Array.isArray(address) ? address.map((entry) => entry.address) : [address]
                if (!isIP(host) && addresses.some((value) => isBlockedDnsAddress(value)))
                  return callback(new Error('Private DNS destination denied'), '', 4)
                callback(null, address, family)
              }
            ])
          }
        })
      }
    }
  })
  server.server.requestTimeout = 10000
  server.server.headersTimeout = 5000
  server.server.maxConnections = 64
  server.server.on('connection', (socket) => socket.setTimeout(10000))
  server.server.on('error', onFailure)
  let closing: Promise<void> | undefined
  server.server.on('close', () => {
    if (!closing) onFailure()
  })
  await server.listen()
  return { url: `http://127.0.0.1:${server.port}`, close: () => (closing ??= server.close(true)) }
}
