import { lookup, promises as dnsPromises, type LookupAddress } from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'
import type { Duplex } from 'node:stream'
import tls from 'node:tls'

import ipaddr from 'ipaddr.js'
import { RequestError, Server } from 'proxy-chain'

const BYPASS_GLOBAL_PROXY_AGENT_SYMBOL = Symbol.for('cherrystudio.proxy.bypassGlobalAgent')

/**
 * 198.18.0.0/15 (RFC 2544 benchmarking) is the only non-unicast DNS exemption because
 * Clash, Surge, and Mihomo TUN fake-IP proxies answer intercepted lookups from that subnet.
 */
const FAKE_IP_EXEMPTION = new BlockList()
FAKE_IP_EXEMPTION.addSubnet('198.18.0.0', 15, 'ipv4')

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
  try {
    const parsed = ipaddr.process(address)
    if (parsed.range() === 'unicast') return false
    if (parsed.kind() === 'ipv4' && FAKE_IP_EXEMPTION.check(parsed.toString(), 'ipv4')) return false
    return true
  } catch {
    return true
  }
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
  upstreamProxyCa?: readonly string[]
}

class UpstreamHttpsProxyAgent extends https.Agent {
  readonly [BYPASS_GLOBAL_PROXY_AGENT_SYMBOL] = true

  constructor(
    private readonly proxyHostname: string,
    agentOptions: https.AgentOptions
  ) {
    super(agentOptions)
  }

  override createConnection(options: https.RequestOptions, callback?: (err: Error | null, stream: Duplex) => void) {
    const nextOptions: https.RequestOptions = { ...options }
    if (isIP(this.proxyHostname)) {
      delete nextOptions.servername
    } else {
      nextOptions.servername = this.proxyHostname
    }
    return super.createConnection(nextOptions, callback)
  }
}

/** Each lease owns its proxy; only explicitly granted host/port pairs are forwarded. */
export async function createProxy(
  targets: readonly { host: string; port: number }[],
  onFailure: () => void,
  options?: SandboxProxyOptions
) {
  const allowed = new Set(targets.map(({ host, port }) => `${normalizeHost(host)}:${port}`))
  const upstreamProxyUrl = options?.upstreamProxyUrl
  const upstreamProxyHostname = upstreamProxyUrl ? normalizeHost(new URL(upstreamProxyUrl).hostname) : ''
  const upstreamHttpsAgent = upstreamProxyUrl?.startsWith('https:')
    ? new UpstreamHttpsProxyAgent(upstreamProxyHostname, {
        ...(options?.upstreamProxyCa?.length
          ? { ca: Array.from(new Set([...tls.rootCertificates, ...options.upstreamProxyCa])) }
          : {}),
        rejectUnauthorized: true
      })
    : undefined
  const upstreamHttpAgent = upstreamProxyUrl?.startsWith('http:')
    ? Object.assign(new http.Agent(), { [BYPASS_GLOBAL_PROXY_AGENT_SYMBOL]: true as const })
    : undefined
  const server = new Server({
    host: '127.0.0.1',
    port: 0,
    prepareRequestFunction: async ({ hostname, port }) => {
      const host = normalizeHost(hostname)
      if (!allowed.has(`${host}:${port}`)) throw new RequestError('Sandbox destination denied', 403)
      if (upstreamProxyUrl && !isLoopbackLiteral(host)) {
        // proxy-chain forwards the hostname to upstreamProxyUrl; local DNS is defense-in-depth and the upstream hop is trusted.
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
        return {
          upstreamProxyUrl,
          ...(upstreamHttpAgent ? { httpAgent: upstreamHttpAgent } : {}),
          ...(upstreamHttpsAgent ? { httpsAgent: upstreamHttpsAgent } : {})
        }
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
  return {
    url: `http://127.0.0.1:${server.port}`,
    close: () =>
      (closing ??= server.close(true).finally(() => {
        upstreamHttpAgent?.destroy()
        upstreamHttpsAgent?.destroy()
      }))
  }
}
