import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { connect as tlsConnect } from 'node:tls'

import { net } from 'electron'

import { NETWORK_ERROR_CODES, type NetworkFailureKind, type NetworkLayerResult, type TlsPeerInfo } from './types'

const CODE_TO_KIND: ReadonlyMap<string, NetworkFailureKind> = new Map(
  (Object.entries(NETWORK_ERROR_CODES) as Array<[NetworkFailureKind, readonly string[]]>).flatMap(([kind, codes]) =>
    codes.map((code) => [code, kind] as const)
  )
)

/**
 * Maps a thrown error and/or an HTTP status to a failure kind. Reads Chromium `net::ERR_*`
 * messages, Node `code`s, and walks `cause` because undici wraps transport errors in
 * `TypeError: fetch failed` with the errno one level down.
 */
export function classifyNetworkError(
  error: unknown,
  httpStatus?: number
): { readonly kind: NetworkFailureKind; readonly code?: string } {
  if (httpStatus !== undefined) {
    if (httpStatus === 407) return { kind: 'proxy_auth', code: 'HTTP 407' }
    if (httpStatus >= 500) return { kind: 'http_server', code: `HTTP ${httpStatus}` }
    if (httpStatus >= 400) return { kind: 'http_client', code: `HTTP ${httpStatus}` }
  }
  const chain: unknown[] = []
  for (let current = error; current != null && chain.length < 5; current = (current as { cause?: unknown }).cause) {
    chain.push(current)
  }
  const nodeCode = chain
    .map((e) => (e as { code?: unknown } | null)?.code)
    .find((code): code is string => typeof code === 'string')
  const message = chain.map((e) => (e instanceof Error ? e.message : String(e))).join(' ')
  const chromiumCode = /(ERR_[A-Z0-9_]+)/.exec(message)?.[1]
  for (const code of [nodeCode, chromiumCode]) {
    if (!code) continue
    const kind = CODE_TO_KIND.get(code)
    if (kind) return { kind, code }
    // Chromium has dozens of cert codes; the table lists the common ones, the prefix catches the rest.
    if (code.startsWith('ERR_CERT_') || code.startsWith('ERR_SSL_')) return { kind: 'tls_cert', code }
  }
  // An abort is the caller's deadline (`AbortSignal.timeout`, run cancel), never the network's verdict.
  const abort = chain
    .map((e) => (e as { name?: unknown } | null)?.name)
    .find((n) => n === 'AbortError' || n === 'TimeoutError')
  if (abort) return { kind: 'timeout', code: nodeCode ?? abort }
  return { kind: 'unknown', code: nodeCode ?? chromiumCode }
}

function failed<T>(started: number, error: unknown, httpStatus?: number): NetworkLayerResult<T> {
  return { status: 'failed', durationMs: performance.now() - started, ...classifyNetworkError(error, httpStatus) }
}

function stripHostBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

export async function resolveHost(
  host: string,
  signal: AbortSignal
): Promise<NetworkLayerResult<{ readonly addresses: readonly string[] }>> {
  const started = performance.now()
  if (signal.aborted) {
    return failed(started, signal.reason)
  }

  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })

  try {
    // dns.lookup has no cancellation; the race keeps the caller's timeout authoritative.
    const lookupPromise = lookup(stripHostBrackets(host), { all: true })
    lookupPromise.catch(() => {})
    const records = await Promise.race([lookupPromise, aborted])
    return { status: 'ok', durationMs: performance.now() - started, data: { addresses: records.map((r) => r.address) } }
  } catch (error) {
    return failed(started, error)
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort)
    }
  }
}

/**
 * Opens a TLS connection, reads the peer certificate and closes; never sends application data.
 * Verification is checked after the handshake (`authorized`) rather than left to reject it, so a
 * rejected certificate still reports who issued it — the one fact that identifies an interceptor.
 */
export function tlsHandshake(
  host: string,
  port: number,
  signal: AbortSignal
): Promise<NetworkLayerResult<TlsPeerInfo>> {
  const started = performance.now()
  if (signal.aborted) {
    return Promise.resolve(failed(started, signal.reason))
  }

  return new Promise((resolve) => {
    const connectHost = stripHostBrackets(host)
    // RFC 6066 forbids IP literals in SNI; Node 26 rejects them with ERR_INVALID_ARG_VALUE.
    const socket = tlsConnect({
      host: connectHost,
      port,
      servername: isIP(connectHost) ? undefined : connectHost,
      rejectUnauthorized: false
    })
    let settled = false
    const onAbort = () => finish(failed(started, signal.reason))
    const onSecureConnect = () => {
      const cert = socket.getPeerCertificate()
      const issuer = [cert.issuer?.O, cert.issuer?.CN].filter(Boolean).join(' / ') || 'unknown'
      const data = { issuer, validTo: cert.valid_to ?? '' }
      const durationMs = performance.now() - started
      if (socket.authorized) return finish({ status: 'ok', durationMs, data })
      finish({ status: 'failed', durationMs, kind: 'tls_cert', code: String(socket.authorizationError), data })
    }
    const onError = (error: Error) => finish(failed(started, error))
    const finish = (result: NetworkLayerResult<TlsPeerInfo>) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      socket.removeListener('secureConnect', onSecureConnect)
      socket.destroy()
      resolve(result)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    socket.once('secureConnect', onSecureConnect)
    socket.once('error', onError)
  })
}

/** Goes through Electron's network stack, i.e. the same proxy and certificate handling as real traffic. */
export async function httpReach(
  url: string,
  init: { readonly method?: 'HEAD' | 'GET'; readonly signal: AbortSignal; readonly fetchImpl?: typeof fetch }
): Promise<NetworkLayerResult<{ readonly status: number }>> {
  const started = performance.now()
  if (init.signal.aborted) {
    return failed(started, init.signal.reason)
  }

  // Production goes through Electron's stack; tests inject Node's fetch to hit a real loopback server.
  const doFetch = init.fetchImpl ?? net.fetch
  try {
    const response = await doFetch(url, { method: init.method ?? 'HEAD', signal: init.signal, cache: 'no-store' })
    const durationMs = performance.now() - started
    await response.body?.cancel().catch(() => {})
    // Any HTTP status proves the server was reached; 407 and 5xx are still reported as failures.
    if (response.status === 407 || response.status >= 500) return failed(started, undefined, response.status)
    return { status: 'ok', durationMs, data: { status: response.status } }
  } catch (error) {
    return failed(started, init.signal.aborted ? init.signal.reason : error)
  }
}
