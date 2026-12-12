import dns, { type LookupAddress } from 'node:dns'
import { isIP } from 'node:net'

import * as ipaddr from 'ipaddr.js'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

export type NetworkDestinationGrant =
  | { readonly kind: 'manifest-host'; readonly host: string }
  | { readonly kind: 'connection-origin'; readonly origin: string; readonly connectionId?: string }

const FORBIDDEN_HTTP_METHODS = new Set(['TRACE', 'TRACK', 'CONNECT'])
const HTTP_METHOD_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/**
 * Mirrors browser forbidden request headers plus hop-by-hop and proxy control headers
 * so untrusted plugins cannot smuggle headers or override `Host` routing.
 */
export const FORBIDDEN_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'upgrade',
  'origin',
  'referer',
  'cookie',
  'keep-alive',
  'te',
  'trailer',
  'proxy-authorization',
  'proxy-connection'
])

const UNFORWARDED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  'set-cookie',
  'set-cookie2',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'proxy-authenticate',
  'proxy-authentication-info',
  'proxy-connection'
])

const LOOPBACK_HOSTNAMES = new Set(['localhost', 'localhost.', 'localhost6', 'localhost6.localdomain6', 'loopback'])

const PUBLIC_IPV6_RANGE: readonly [ipaddr.IPv6, number] = [ipaddr.IPv6.parse('2000::'), 3]
const BLOCKED_IPV6_CIDR_RANGES: ReadonlyArray<readonly [ipaddr.IPv6, number]> = [
  [ipaddr.IPv6.parse('64:ff9b::'), 96], // NAT64 well-known prefix
  [ipaddr.IPv6.parse('64:ff9b:1::'), 48], // NAT64 local-use prefix
  [ipaddr.IPv6.parse('100::'), 64], // Discard-Only
  [ipaddr.IPv6.parse('100:0:0:1::'), 64], // Dummy IPv6
  [ipaddr.IPv6.parse('2001::'), 32], // Teredo
  [ipaddr.IPv6.parse('2002::'), 16], // 6to4
  [ipaddr.IPv6.parse('3fff::'), 20], // Documentation
  [ipaddr.IPv6.parse('5f00::'), 16] // Segment routing SIDs
]

// 198.18.0.0/15 (RFC 2544 benchmarking) is exempted because TUN fake-IP proxies
// (Clash, Surge, Mihomo) answer intercepted DNS lookups from this range.
const FAKE_IP_IPV4_RANGE: readonly [ipaddr.IPv4, number] = [ipaddr.IPv4.parse('198.18.0.0'), 15]
const LINK_LOCAL_IPV4_RANGE: readonly [ipaddr.IPv4, number] = [ipaddr.IPv4.parse('169.254.0.0'), 16]
const PRIVATE_IPV4_RANGES = new Set(['private', 'carrierGradeNat'])

function normalizeHostname(hostname: string): string {
  const lower = hostname.toLowerCase()
  if (lower.startsWith('[') && lower.endsWith(']')) {
    return lower.slice(1, -1)
  }
  return lower
}

function getEffectivePort(url: URL): number {
  if (url.port) return Number(url.port)
  return url.protocol === 'https:' ? 443 : url.protocol === 'http:' ? 80 : 0
}

function isIpLiteralHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname)
  return hostname.startsWith('[') || /^\d+(\.\d+)*$/.test(hostname) || isIP(normalized) !== 0
}

function isLoopbackAddress(address: string): boolean {
  const normalized = normalizeHostname(address)
  if (!ipaddr.isValid(normalized)) return false
  const parsed = ipaddr.process(normalized)
  return parsed.range() === 'loopback'
}

export function isLoopbackHost(hostname: string): boolean {
  const normalized = normalizeHostname(hostname).replace(/\.$/, '')
  if (LOOPBACK_HOSTNAMES.has(normalized) || normalized.endsWith('.localhost')) {
    return true
  }
  return isLoopbackAddress(normalized)
}

/**
 * Exact manifest host matcher: `https:` only, default port 443, no IP literals,
 * no credentials, and exact hostname match (no wildcards or suffix matching).
 */
export function isAllowedManifestUrl(url: string, hosts: readonly string[]): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  if (parsed.username !== '' || parsed.password !== '') return false
  if (parsed.port !== '') return false
  if (isIpLiteralHostname(parsed.hostname)) return false
  return hosts.includes(parsed.hostname)
}

function toPortSet(ports?: ReadonlySet<number> | readonly number[]): ReadonlySet<number> {
  if (!ports) return new Set()
  return ports instanceof Set ? ports : new Set(ports)
}

/**
 * Matches a destination URL against granted manifest hosts and user-configured connection origins,
 * returning the matching grant or `null` if denied (including Cherry's internal loopback ports).
 */
export function matchDestinationGrant(
  url: string,
  grants: readonly NetworkDestinationGrant[],
  internalLoopbackPorts?: ReadonlySet<number> | readonly number[]
): NetworkDestinationGrant | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.username !== '' || parsed.password !== '') return null

  const blockedPorts = toPortSet(internalLoopbackPorts)
  if (isLoopbackHost(parsed.hostname) && blockedPorts.has(getEffectivePort(parsed))) {
    return null
  }

  for (const grant of grants) {
    if (grant.kind === 'manifest-host') {
      if (isAllowedManifestUrl(url, [grant.host])) {
        return grant
      }
      continue
    }

    let grantOriginUrl: URL
    try {
      grantOriginUrl = new URL(grant.origin)
    } catch {
      continue
    }
    if (grantOriginUrl.protocol !== 'http:' && grantOriginUrl.protocol !== 'https:') continue
    if (parsed.origin === grantOriginUrl.origin) {
      return grant
    }
  }

  return null
}

/** Returns whether `url` is allowed by at least one grant and not targeting an internal loopback port. */
export function isAllowedDestination(
  url: string,
  grants: readonly NetworkDestinationGrant[],
  internalLoopbackPorts?: ReadonlySet<number> | readonly number[]
): boolean {
  return matchDestinationGrant(url, grants, internalLoopbackPorts) !== null
}

/** Validates an HTTP method token and rejects `TRACE`, `TRACK`, and `CONNECT`. */
export function validateHttpMethod(method: string): string {
  if (typeof method !== 'string' || !HTTP_METHOD_TOKEN_RE.test(method)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid HTTP method "${String(method)}"`)
  }
  const normalized = method.toUpperCase()
  if (FORBIDDEN_HTTP_METHODS.has(normalized)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `HTTP method "${normalized}" is not allowed`)
  }
  return normalized
}

export function isAllowedHttpMethod(method: string): boolean {
  if (typeof method !== 'string' || !HTTP_METHOD_TOKEN_RE.test(method)) return false
  return !FORBIDDEN_HTTP_METHODS.has(method.toUpperCase())
}

export function isForbiddenRequestHeader(name: string): boolean {
  const lower = name.toLowerCase()
  return FORBIDDEN_REQUEST_HEADERS.has(lower) || lower.startsWith('proxy-')
}

/** Validates and normalizes plugin-supplied request headers, rejecting forbidden or malformed headers. */
export function validateRequestHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const entries = Object.entries(headers)
  if (entries.length > 64) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Too many request headers (max 64)')
  }

  const normalized: Record<string, string> = {}
  for (const [rawName, value] of entries) {
    if (!HTTP_HEADER_NAME_RE.test(rawName)) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid request header name "${rawName}"`)
    }
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid request header value for "${rawName}"`)
    }
    if (isForbiddenRequestHeader(rawName)) {
      throw new PluginError(PluginErrorCode.PERMISSION_DENIED, `Request header "${rawName}" is not allowed`)
    }
    normalized[rawName.toLowerCase()] = value
  }
  return normalized
}

/** Strips `set-cookie`, `set-cookie2`, `proxy-*`, `Connection`, and `Connection`-nominated hop-by-hop headers (RFC 9110 §7.6.1). */
export function filterResponseHeaders(
  headers: Headers | Readonly<Record<string, string>> | Iterable<readonly [string, string]>
): Record<string, string> {
  const entries: Array<readonly [string, string]> = Array.from(
    Symbol.iterator in headers ? (headers as Iterable<readonly [string, string]>) : Object.entries(headers)
  )
  const nominated = new Set<string>()
  for (const [rawName, value] of entries) {
    if (rawName.toLowerCase() !== 'connection' || typeof value !== 'string') continue
    for (const token of value.split(',')) {
      const cleaned = token.trim().toLowerCase()
      if (cleaned && HTTP_HEADER_NAME_RE.test(cleaned)) {
        nominated.add(cleaned)
      }
    }
  }

  const filtered: Record<string, string> = {}
  for (const [rawName, value] of entries) {
    const lower = rawName.toLowerCase()
    if (UNFORWARDED_RESPONSE_HEADERS.has(lower) || nominated.has(lower) || lower.startsWith('proxy-')) continue
    filtered[lower] = value
  }
  return filtered
}

/**
 * Returns `true` if `ip` is non-unicast, loopback, private, link-local, metadata,
 * IPv4-mapped private, NAT64, 6to4, Teredo, or unparseable, while exempting `198.18.0.0/15`.
 */
export function isBlockedIpAddress(ip: string): boolean {
  const normalized = normalizeHostname(ip)
  if (!ipaddr.isValid(normalized)) {
    return true
  }

  const parsed = ipaddr.process(normalized)
  if (parsed.kind() === 'ipv4') {
    const ipv4 = parsed as ipaddr.IPv4
    if (ipv4.match(FAKE_IP_IPV4_RANGE[0], FAKE_IP_IPV4_RANGE[1])) {
      return false
    }
    return ipv4.range() !== 'unicast'
  }

  const ipv6 = parsed as ipaddr.IPv6
  if (ipv6.range() !== 'unicast') return true
  if (!ipv6.match(PUBLIC_IPV6_RANGE[0], PUBLIC_IPV6_RANGE[1])) return true
  return BLOCKED_IPV6_CIDR_RANGES.some(([rangeAddr, bits]) => ipv6.match(rangeAddr, bits))
}

/** Checks whether a resolved or literal IP address is permitted under the target profile policy. */
export function isIpAllowedForProfile(
  address: string,
  options: { readonly allowLoopbackHost?: boolean; readonly allowPrivateIp?: boolean }
): boolean {
  if (!isBlockedIpAddress(address)) return true

  const normalized = normalizeHostname(address)
  if (!ipaddr.isValid(normalized)) return false
  const parsed = ipaddr.process(normalized)

  if (parsed.range() === 'loopback') {
    return options.allowLoopbackHost === true
  }

  if (options.allowPrivateIp === true) {
    if (parsed.kind() === 'ipv4') {
      const ipv4 = parsed as ipaddr.IPv4
      if (ipv4.match(LINK_LOCAL_IPV4_RANGE[0], LINK_LOCAL_IPV4_RANGE[1])) return false
      return PRIVATE_IPV4_RANGES.has(ipv4.range())
    }
    return parsed.range() === 'uniqueLocal'
  }

  return false
}

export interface SafeDnsLookupOptions {
  readonly allowLoopbackHost?: boolean
  readonly allowPrivateIp?: boolean
  readonly lookupFn?: typeof dns.lookup
}

export type DnsLookupFunction = (
  hostname: string,
  options: dns.LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void
) => void

/**
 * Creates a `connect.lookup` function for `undici` that enforces SSRF IP blocking
 * at TCP connect time (eliminating DNS-rebinding TOCTOU).
 */
export function createSafeDnsLookup(options: SafeDnsLookupOptions = {}): DnsLookupFunction {
  const baseLookup = options.lookupFn ?? dns.lookup
  const policy = {
    allowLoopbackHost: options.allowLoopbackHost,
    allowPrivateIp: options.allowPrivateIp
  }

  return (hostname, lookupOptions, callback) => {
    const normalizedOptions = typeof lookupOptions === 'number' ? { family: lookupOptions } : (lookupOptions ?? {})

    baseLookup(hostname, normalizedOptions, (err, address, family) => {
      if (err) {
        callback(err, address, family)
        return
      }

      const addresses = Array.isArray(address) ? address.map((entry) => entry.address) : [address]

      if (addresses.some((value) => !isIpAllowedForProfile(value, policy))) {
        callback(
          new PluginError(
            PluginErrorCode.PERMISSION_DENIED,
            'Resolved destination IP address is blocked by network policy'
          ),
          '',
          4
        )
        return
      }

      callback(null, address, family)
    })
  }
}
