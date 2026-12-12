import dns from 'node:dns'
import { isIP } from 'node:net'

import { type Dispatcher, fetch as undiciFetch, type Response as UndiciResponse } from 'undici'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { RpcStreamSink } from '@cherrystudio/sandbox/types'
import { loggerService } from '@logger'
import type { ProxyService } from '@main/services/proxy/ProxyService'

import { DEFAULT_TLS_TRUST_POLICY, getTlsTrustPolicyKey, type TlsTrustPolicy } from './pure/certValidation'
import { toSanitizedPluginError } from './pure/errorMapping'
import {
  createSafeDnsLookup,
  filterResponseHeaders,
  isBlockedIpAddress,
  isLoopbackHost,
  matchDestinationGrant,
  type NetworkDestinationGrant,
  validateHttpMethod,
  validateRequestHeaders
} from './pure/networkPolicy'

const logger = loggerService.withContext('PluginNetworkBroker')

export const DEFAULT_MAX_REQUEST_BYTES = 1024 * 1024 // 1 MiB
export const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024 // 5 MiB
export const DEFAULT_STREAM_CHUNK_BYTES = 32 * 1024 // 32 KiB
export const DEFAULT_NETWORK_TIMEOUT_MS = 30_000
export const DEFAULT_MAX_CONCURRENT_PER_PLUGIN = 8
export const DEFAULT_MAX_REDIRECTS = 5

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])

export interface PluginConnectionResolution {
  readonly baseUrl: string
  readonly headers: Readonly<Record<string, string>>
}

export interface PluginNetworkPolicyContext {
  readonly grants: readonly NetworkDestinationGrant[]
}

export interface PluginNetworkRequest {
  readonly pluginId: string
  readonly url: string
  readonly method?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string | Uint8Array
  readonly connectionId?: string
  readonly redirect?: 'error' | 'manual'
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface PluginNetworkFetchResponse {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array
}

export interface PluginNetworkBrokerOptions {
  readonly proxyService: Pick<ProxyService, 'appliedProxyKey' | 'createScopedDispatcher'>
  readonly getTlsPolicy?: () => TlsTrustPolicy
  readonly resolvePluginPolicy: (pluginId: string) => Promise<PluginNetworkPolicyContext> | PluginNetworkPolicyContext
  readonly resolveConnection?: (
    pluginId: string,
    connectionId: string
  ) => Promise<PluginConnectionResolution | null> | PluginConnectionResolution | null
  readonly getInternalLoopbackPorts?: () => ReadonlySet<number> | readonly number[]
  readonly maxRequestBytes?: number
  readonly maxResponseBytes?: number
  readonly streamChunkBytes?: number
  readonly defaultTimeoutMs?: number
  readonly maxConcurrentPerPlugin?: number
  readonly maxRedirects?: number
  readonly dnsLookupFn?: typeof dns.lookup
}

type LookupProfile = 'public' | 'private' | 'loopback-and-private'

interface CachedDispatcherEntry {
  readonly versionKey: string
  readonly dispatcher: Dispatcher
}

function getRequestBodyBytes(body: string | Uint8Array | undefined, method: string): Uint8Array | undefined {
  if (body === undefined) return undefined
  if (method === 'GET' || method === 'HEAD') {
    if (typeof body === 'string' ? body.length > 0 : body.byteLength > 0) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `${method} requests must not include a body`)
    }
    return undefined
  }
  return typeof body === 'string' ? Buffer.from(body, 'utf8') : body
}

function redactSecrets(message: string, secrets: readonly string[]): string {
  let redacted = message
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      redacted = redacted.split(secret).join('[redacted-secret]')
    }
  }
  return redacted
}

function isHostNotFoundError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOTFOUND' || code === 'EAI_AGAIN'
}

/**
 * Host-side Path A egress broker built on `undici` + `ProxyService.createScopedDispatcher`.
 * Enforces destination allowlists, zero-TOCTOU DNS/SSRF blocking, host-only credential injection,
 * strict custom CA trust with hot-reload, concurrency/byte quotas, and backpressured streaming.
 */
export class PluginNetworkBroker {
  private readonly maxRequestBytes: number
  private readonly maxResponseBytes: number
  private readonly streamChunkBytes: number
  private readonly defaultTimeoutMs: number
  private readonly maxConcurrentPerPlugin: number
  private readonly maxRedirects: number

  private readonly activeControllers = new Map<string, Set<AbortController>>()
  private readonly inFlightCounts = new Map<string, number>()
  private readonly dispatcherCache = new Map<LookupProfile, CachedDispatcherEntry>()
  private disposed = false

  constructor(private readonly options: PluginNetworkBrokerOptions) {
    this.maxRequestBytes = options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
    this.streamChunkBytes = options.streamChunkBytes ?? DEFAULT_STREAM_CHUNK_BYTES
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_NETWORK_TIMEOUT_MS
    this.maxConcurrentPerPlugin = options.maxConcurrentPerPlugin ?? DEFAULT_MAX_CONCURRENT_PER_PLUGIN
    this.maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  }

  /** Aborts all active network requests owned by `pluginId` immediately. */
  abortPlugin(pluginId: string): void {
    const controllers = this.activeControllers.get(pluginId)
    if (!controllers) return
    const reason = new PluginError(PluginErrorCode.CANCELLED, 'Plugin network requests were aborted', {
      outcome: 'unknown'
    })
    for (const controller of controllers) {
      controller.abort(reason)
    }
    this.activeControllers.delete(pluginId)
  }

  /** Aborts all active requests and closes all cached dispatchers. */
  async dispose(): Promise<void> {
    this.disposed = true
    for (const pluginId of [...this.activeControllers.keys()]) {
      this.abortPlugin(pluginId)
    }
    const entries = [...this.dispatcherCache.values()]
    this.dispatcherCache.clear()
    await Promise.allSettled(entries.map((entry) => entry.dispatcher.close()))
  }

  /** Executes a buffered HTTP(S) request enforcing a 5 MiB response cap. */
  async fetch(request: PluginNetworkRequest): Promise<PluginNetworkFetchResponse> {
    const { response, abortController, secretValues, cleanup } = await this.executeRequest(request)
    try {
      const contentLengthHeader = response.headers.get('content-length')
      if (contentLengthHeader !== null) {
        const declaredLength = Number(contentLengthHeader)
        if (Number.isFinite(declaredLength) && declaredLength > this.maxResponseBytes) {
          abortController.abort(new PluginError(PluginErrorCode.QUOTA_EXCEEDED, 'Response exceeds size cap'))
          throw new PluginError(PluginErrorCode.QUOTA_EXCEEDED, `Response exceeds ${this.maxResponseBytes} byte cap`)
        }
      }

      const chunks: Uint8Array[] = []
      let totalBytes = 0
      if (response.body) {
        for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
          totalBytes += chunk.byteLength
          if (totalBytes > this.maxResponseBytes) {
            abortController.abort(new PluginError(PluginErrorCode.QUOTA_EXCEEDED, 'Response exceeds size cap'))
            throw new PluginError(PluginErrorCode.QUOTA_EXCEEDED, `Response exceeds ${this.maxResponseBytes} byte cap`)
          }
          chunks.push(chunk)
        }
      }

      return {
        status: response.status,
        headers: filterResponseHeaders(response.headers),
        body: Buffer.concat(chunks)
      }
    } catch (err) {
      throw this.normalizeBrokerError(err, abortController.signal, secretValues)
    } finally {
      cleanup()
    }
  }

  /** Streams an HTTP(S) response in 32 KiB chunks into `sink` under credit backpressure. */
  async stream(request: PluginNetworkRequest, sink: RpcStreamSink): Promise<void> {
    const { response, abortController, secretValues, cleanup } = await this.executeRequest(request)
    try {
      await pushWithAbort(
        sink,
        {
          type: 'headers',
          status: response.status,
          headers: filterResponseHeaders(response.headers)
        },
        abortController.signal
      )

      if (response.body) {
        for await (const rawChunk of response.body as AsyncIterable<Uint8Array>) {
          if (abortController.signal.aborted) {
            throw abortController.signal.reason ?? new PluginError(PluginErrorCode.CANCELLED, 'Stream aborted')
          }
          const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
          for (let offset = 0; offset < buf.byteLength; offset += this.streamChunkBytes) {
            if (abortController.signal.aborted) {
              throw abortController.signal.reason ?? new PluginError(PluginErrorCode.CANCELLED, 'Stream aborted')
            }
            const slice = buf.subarray(offset, offset + this.streamChunkBytes)
            await pushWithAbort(
              sink,
              {
                type: 'chunk',
                data: slice.toString('base64')
              },
              abortController.signal
            )
          }
        }
      }
    } catch (err) {
      if (!abortController.signal.aborted) {
        abortController.abort(err)
      }
      throw this.normalizeBrokerError(err, abortController.signal, secretValues)
    } finally {
      cleanup()
    }
  }

  private async executeRequest(request: PluginNetworkRequest): Promise<{
    readonly response: UndiciResponse
    readonly abortController: AbortController
    readonly secretValues: readonly string[]
    readonly cleanup: () => void
  }> {
    if (this.disposed) {
      throw new PluginError(PluginErrorCode.UNAVAILABLE, 'PluginNetworkBroker has been disposed', {
        outcome: 'not-dispatched'
      })
    }

    const method = validateHttpMethod(request.method ?? 'GET')
    const sanitizedHeaders = validateRequestHeaders(request.headers ?? {})
    const bodyBytes = getRequestBodyBytes(request.body, method)
    if (bodyBytes && bodyBytes.byteLength > this.maxRequestBytes) {
      throw new PluginError(PluginErrorCode.QUOTA_EXCEEDED, `Request body exceeds ${this.maxRequestBytes} byte cap`, {
        outcome: 'not-dispatched'
      })
    }

    const policyContext = await this.options.resolvePluginPolicy(request.pluginId)
    const grants: NetworkDestinationGrant[] = [...policyContext.grants]
    const injectedHeaders: Record<string, string> = {}
    const secretValues: string[] = []

    if (request.connectionId !== undefined) {
      const connection = await this.options.resolveConnection?.(request.pluginId, request.connectionId)
      if (!connection) {
        throw new PluginError(
          PluginErrorCode.PERMISSION_DENIED,
          `Connection "${request.connectionId}" is unavailable for plugin "${request.pluginId}"`,
          { outcome: 'not-dispatched' }
        )
      }
      let requestOrigin: string
      let connectionOrigin: string
      try {
        requestOrigin = new URL(request.url).origin
        connectionOrigin = new URL(connection.baseUrl).origin
      } catch {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid request or connection URL', {
          outcome: 'not-dispatched'
        })
      }
      if (requestOrigin !== connectionOrigin) {
        throw new PluginError(
          PluginErrorCode.PERMISSION_DENIED,
          'Request origin does not match configured connection origin',
          { outcome: 'not-dispatched' }
        )
      }
      grants.push({
        kind: 'connection-origin',
        origin: connectionOrigin,
        connectionId: request.connectionId
      })
      for (const [k, v] of Object.entries(connection.headers)) {
        injectedHeaders[k.toLowerCase()] = v
        secretValues.push(v)
      }
    }

    const internalPorts = this.options.getInternalLoopbackPorts?.()
    const initialGrant = matchDestinationGrant(request.url, grants, internalPorts)
    if (!initialGrant) {
      throw new PluginError(
        PluginErrorCode.PERMISSION_DENIED,
        'Destination URL is not permitted by plugin network policy',
        { outcome: 'not-dispatched' }
      )
    }

    const releaseSlot = this.acquireConcurrencySlot(request.pluginId)
    const abortController = new AbortController()
    const ownedControllers = this.activeControllers.get(request.pluginId) ?? new Set<AbortController>()
    ownedControllers.add(abortController)
    this.activeControllers.set(request.pluginId, ownedControllers)

    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            abortController.abort(new PluginError(PluginErrorCode.TIMEOUT, 'Network request timed out'))
          }, timeoutMs)
        : undefined

    const onExternalAbort = () => {
      abortController.abort(
        request.signal?.reason ?? new PluginError(PluginErrorCode.CANCELLED, 'Network request cancelled')
      )
    }
    if (request.signal) {
      if (request.signal.aborted) {
        onExternalAbort()
      } else {
        request.signal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      if (request.signal) request.signal.removeEventListener('abort', onExternalAbort)
      ownedControllers.delete(abortController)
      if (ownedControllers.size === 0) {
        this.activeControllers.delete(request.pluginId)
      }
      releaseSlot()
    }

    try {
      const response = await this.dispatchWithRedirects({
        initialUrl: request.url,
        initialGrant,
        initialMethod: method,
        sanitizedHeaders,
        injectedHeaders,
        secretValues,
        bodyBytes,
        grants,
        internalPorts,
        redirectMode: request.redirect ?? 'error',
        signal: abortController.signal
      })
      return { response, abortController, secretValues, cleanup }
    } catch (err) {
      cleanup()
      throw this.normalizeBrokerError(err, abortController.signal, secretValues)
    }
  }

  private async dispatchWithRedirects(params: {
    readonly initialUrl: string
    readonly initialGrant: NetworkDestinationGrant
    readonly initialMethod: string
    readonly sanitizedHeaders: Record<string, string>
    readonly injectedHeaders: Record<string, string>
    readonly secretValues: readonly string[]
    readonly bodyBytes: Uint8Array | undefined
    readonly grants: readonly NetworkDestinationGrant[]
    readonly internalPorts: ReadonlySet<number> | readonly number[] | undefined
    readonly redirectMode: 'error' | 'manual'
    readonly signal: AbortSignal
  }): Promise<UndiciResponse> {
    let currentUrl = params.initialUrl
    let currentGrant = params.initialGrant
    let currentMethod = params.initialMethod
    let currentBody = params.bodyBytes
    let activeInjectedHeaders = { ...params.injectedHeaders }
    const activeSanitizedHeaders = { ...params.sanitizedHeaders }
    const initialOrigin = new URL(params.initialUrl).origin

    for (let hop = 0; hop <= this.maxRedirects; hop += 1) {
      await this.precheckProxyDnsIfApplicable(currentUrl, currentGrant)
      const dispatcher = this.getOrCreateDispatcher(this.resolveLookupProfile(currentGrant))
      const combinedHeaders = { ...activeSanitizedHeaders, ...activeInjectedHeaders }

      let response: UndiciResponse
      try {
        response = await undiciFetch(currentUrl, {
          method: currentMethod,
          headers: combinedHeaders,
          ...(currentBody !== undefined ? { body: currentBody } : {}),
          credentials: 'omit',
          redirect: params.redirectMode === 'error' ? 'error' : 'manual',
          dispatcher,
          signal: params.signal
        })
      } catch (err) {
        if (params.redirectMode === 'error' && isRedirectRejectionError(err)) {
          throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'HTTP redirects are not allowed')
        }
        throw err
      }

      if (params.redirectMode !== 'manual' || !REDIRECT_STATUS_CODES.has(response.status)) {
        return response
      }

      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => undefined)
      if (!location) {
        return response
      }

      if (hop >= this.maxRedirects) {
        throw new PluginError(PluginErrorCode.UNAVAILABLE, 'Maximum redirect limit exceeded')
      }

      let nextUrl: string
      try {
        nextUrl = new URL(location, currentUrl).toString()
      } catch {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid redirect Location URL')
      }

      const nextGrant = matchDestinationGrant(nextUrl, params.grants, params.internalPorts)
      if (!nextGrant) {
        throw new PluginError(
          PluginErrorCode.PERMISSION_DENIED,
          'Redirect destination is not permitted by plugin network policy'
        )
      }

      const nextOrigin = new URL(nextUrl).origin
      if (nextOrigin !== initialOrigin) {
        activeInjectedHeaders = {}
        delete activeSanitizedHeaders.authorization
        delete activeSanitizedHeaders.cookie
      }

      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET'
        currentBody = undefined
        delete activeSanitizedHeaders['content-length']
        delete activeSanitizedHeaders['content-type']
      }

      currentUrl = nextUrl
      currentGrant = nextGrant
    }

    throw new PluginError(PluginErrorCode.UNAVAILABLE, 'Maximum redirect limit exceeded')
  }

  private resolveLookupProfile(grant: NetworkDestinationGrant): LookupProfile {
    if (grant.kind === 'manifest-host') {
      return 'public'
    }
    try {
      const hostname = new URL(grant.origin).hostname
      return isLoopbackHost(hostname) ? 'loopback-and-private' : 'private'
    } catch {
      return 'private'
    }
  }

  /**
   * Best-effort local DNS pre-check protecting the proxy branch (when an upstream proxy handles
   * TCP connection), tolerating `ENOTFOUND`/`EAI_AGAIN` for proxy-only corporate DNS.
   */
  private async precheckProxyDnsIfApplicable(url: string, grant: NetworkDestinationGrant): Promise<void> {
    const proxyKey = this.options.proxyService.appliedProxyKey
    if (!proxyKey || proxyKey.startsWith('direct|')) return

    const profile = this.resolveLookupProfile(grant)
    if (profile !== 'public') return

    const hostname = new URL(url).hostname
    if (isIP(hostname.replace(/^\[|\]$/g, '')) !== 0) {
      if (isBlockedIpAddress(hostname)) {
        throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Destination IP address is blocked by network policy')
      }
      return
    }

    const lookup = this.options.dnsLookupFn ?? dns.lookup
    try {
      const addresses = await new Promise<readonly dns.LookupAddress[]>((resolve, reject) => {
        lookup(hostname, { all: true }, (err, res) => {
          if (err) reject(err)
          else resolve(Array.isArray(res) ? res : [{ address: res, family: 4 }])
        })
      })
      if (addresses.some((entry) => isBlockedIpAddress(entry.address))) {
        throw new PluginError(
          PluginErrorCode.PERMISSION_DENIED,
          'Resolved destination IP address is blocked by network policy'
        )
      }
    } catch (err) {
      if (err instanceof PluginError) throw err
      if (!isHostNotFoundError(err)) {
        logger.debug('DNS precheck skipped due to transient resolver error')
      }
    }
  }

  private getOrCreateDispatcher(profile: LookupProfile): Dispatcher {
    const tlsPolicy = this.options.getTlsPolicy?.() ?? DEFAULT_TLS_TRUST_POLICY
    const proxyKey = this.options.proxyService.appliedProxyKey ?? 'uninitialized'
    const versionKey = `${proxyKey}|${getTlsTrustPolicyKey(tlsPolicy)}`

    const cached = this.dispatcherCache.get(profile)
    if (cached && cached.versionKey === versionKey) {
      return cached.dispatcher
    }

    const lookup = createSafeDnsLookup({
      allowLoopbackHost: profile === 'loopback-and-private',
      allowPrivateIp: profile === 'private' || profile === 'loopback-and-private',
      lookupFn: this.options.dnsLookupFn
    })

    const nextDispatcher = this.options.proxyService.createScopedDispatcher({
      lookup,
      tlsPolicy
    })

    this.dispatcherCache.set(profile, { versionKey, dispatcher: nextDispatcher })
    if (cached) {
      void cached.dispatcher.close().catch((err) => {
        logger.warn('Failed to close replaced scoped dispatcher', err as Error)
      })
    }
    return nextDispatcher
  }

  private acquireConcurrencySlot(pluginId: string): () => void {
    const current = this.inFlightCounts.get(pluginId) ?? 0
    if (current >= this.maxConcurrentPerPlugin) {
      throw new PluginError(
        PluginErrorCode.RATE_LIMITED,
        `Plugin "${pluginId}" exceeded max concurrent network requests (${this.maxConcurrentPerPlugin})`,
        { outcome: 'not-dispatched' }
      )
    }
    this.inFlightCounts.set(pluginId, current + 1)

    let released = false
    return () => {
      if (released) return
      released = true
      const live = this.inFlightCounts.get(pluginId) ?? 1
      if (live <= 1) {
        this.inFlightCounts.delete(pluginId)
      } else {
        this.inFlightCounts.set(pluginId, live - 1)
      }
    }
  }

  private normalizeBrokerError(err: unknown, signal: AbortSignal, secretValues: readonly string[]): PluginError {
    if (err instanceof PluginError) {
      const sanitized = toSanitizedPluginError(err, signal)
      return secretValues.length > 0
        ? new PluginError(sanitized.code, redactSecrets(sanitized.message, secretValues), {
            outcome: sanitized.outcome
          })
        : sanitized
    }

    if (signal.aborted && signal.reason instanceof PluginError) {
      return toSanitizedPluginError(signal.reason, signal)
    }

    const cause = (err as { cause?: unknown } | undefined)?.cause
    if (cause instanceof PluginError) {
      const sanitized = toSanitizedPluginError(cause, signal)
      return secretValues.length > 0
        ? new PluginError(sanitized.code, redactSecrets(sanitized.message, secretValues), {
            outcome: sanitized.outcome
          })
        : sanitized
    }

    const rawMessage = err instanceof Error ? err.message : String(err)
    const redactedMessage = secretValues.length > 0 ? redactSecrets(rawMessage, secretValues) : rawMessage
    const errorToMap = err instanceof Error ? new Error(redactedMessage) : redactedMessage
    if (err instanceof Error && errorToMap instanceof Error) {
      errorToMap.name = err.name
    }
    return toSanitizedPluginError(errorToMap, signal)
  }
}

function pushWithAbort(
  sink: RpcStreamSink,
  frame: { readonly [key: string]: string | number | Record<string, string> },
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new PluginError(PluginErrorCode.CANCELLED, 'Stream aborted'))
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new PluginError(PluginErrorCode.CANCELLED, 'Stream aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    sink.push(frame).then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

function isRedirectRejectionError(err: unknown): boolean {
  const message = err instanceof Error ? err.message.toLowerCase() : ''
  const causeMessage = err instanceof Error && err.cause instanceof Error ? err.cause.message.toLowerCase() : ''
  return message.includes('redirect') || causeMessage.includes('redirect')
}
