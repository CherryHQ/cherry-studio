import { randomUUID } from 'node:crypto'
import http, { type ClientRequest, type IncomingMessage, type RequestOptions } from 'node:http'
import https from 'node:https'
import { Stream } from 'node:stream'
import { urlToHttpOptions } from 'node:url'

import { net } from 'electron'
import type WebSocket from 'ws'
import type { WebSocketServer } from 'ws'

import { loggerService } from '@logger'
import { installBundledDevtools } from '@main/core/devtools'
import { BaseService, Conditional, Injectable, Phase, Priority, ServicePhase, when } from '@main/core/lifecycle'
import { isSensitiveKey, REDACTED, redactUrlParams } from '@shared/utils/redaction'

import { isMainNetworkDevtoolsEnabled } from './isMainNetworkDevtoolsEnabled'

const logger = loggerService.withContext('MainNetworkDevtoolsService')

// Fixed localhost port the bundled DevTools panel connects to. Keep in sync with
// resources/devtools/main-network/panel.js.
const MAIN_NETWORK_DEVTOOLS_DEFAULT_PORT = 38997

const MAX_EVENTS = 1000
const MAX_BODY_CHARS = 128 * 1024

type RequestLike = (...args: unknown[]) => ClientRequest

interface MutableClientRequestMethods {
  write: (...args: unknown[]) => boolean
  end: (...args: unknown[]) => ClientRequest
}

type MainNetworkDevtoolsState = 'pending' | 'success' | 'error'
type MainNetworkDevtoolsSource = 'fetch' | 'http' | 'https' | 'net'

export interface MainNetworkDevtoolsBody {
  text?: string
  contentType?: string
  truncated?: boolean
  size?: number
  note?: string
  /** False when `text` is a display summary (e.g. FormData) rather than a replayable payload. */
  replayable?: boolean
}

export interface MainNetworkDevtoolsEvent {
  id: string
  source: MainNetworkDevtoolsSource
  state: MainNetworkDevtoolsState
  method: string
  url: string
  requestHeaders?: Record<string, string>
  /** Redacted wire-order entries preserve repeated Node request headers for export. */
  requestHeaderEntries?: [string, string][]
  /** Connection or target shapes that cannot be exported safely. */
  requestReplayError?: string
  /** Export remains available, but the display URL may normalize the original path. */
  requestReplayWarning?: string
  requestBody?: MainNetworkDevtoolsBody
  responseHeaders?: Record<string, string>
  responseBody?: MainNetworkDevtoolsBody
  responseBodyError?: string
  status?: number
  statusText?: string
  error?: string
  startedAt: number
  responseStartedAt?: number
  completedAt?: number
  duration?: number
}

interface RequestDescription {
  method: string
  url: string
  requestHeaders?: Record<string, string>
  requestBody?: MainNetworkDevtoolsBody
  requestContentType?: string
  requestReplayError?: string
}

// OAuth `code` is redacted across this request view (query/body/form) but stays out of the
// global stem list — app-wide it would mask source code in unrelated JSON payloads.
const OAUTH_QUERY_EXTRAS = ['code']

export function redactUrl(rawUrl: string): string {
  return redactUrlParams(rawUrl, OAUTH_QUERY_EXTRAS)
}

export function redactHeaders(
  headers: Headers | Record<string, unknown> | readonly string[] | undefined
): Record<string, string> | undefined {
  if (!headers) return undefined

  const result: Record<string, string> = {}
  const entries: [string, unknown][] = []

  if (Array.isArray(headers)) {
    // Node accepts a flat raw-header array; array.forEach's numeric index is not a name.
    for (let index = 0; index + 1 < headers.length; index += 2) entries.push([headers[index], headers[index + 1]])
  } else if (headers instanceof Headers) {
    headers.forEach((value, key) => entries.push([key, value]))
  } else {
    entries.push(...Object.entries(headers))
  }

  for (const [key, value] of entries) {
    if (value === undefined) continue
    result[key] = isSensitiveHeaderName(key) ? REDACTED : normalizeHeaderValue(value)
  }

  return Object.keys(result).length > 0 ? result : undefined
}

export function describeHttpRequest(source: 'http' | 'https', args: unknown[]): RequestDescription {
  const defaultProtocol = source === 'https' ? 'https:' : 'http:'
  const firstArg = args[0]
  const secondArg = args[1]

  let urlArg: string | URL | undefined
  let options: RequestOptions = {}

  if (typeof firstArg === 'string' || firstArg instanceof URL) {
    urlArg = firstArg
    if (isRequestOptions(secondArg)) {
      options = secondArg
    }
  } else if (isRequestOptions(firstArg)) {
    options = firstArg
  }

  const parsedUrl = parseUrlArg(urlArg)
  const protocol = normalizeOptionValue(options.protocol) ?? parsedUrl?.protocol ?? defaultProtocol
  // Node converts URL fields first, then overlays options (including undefined).
  // Keep hostname and port separate so an override cannot retain the URL's old port.
  const effectiveOptions = { ...(parsedUrl ? urlToHttpOptions(parsedUrl) : {}), ...options }
  const host = normalizeOptionValue(effectiveOptions.hostname ?? effectiveOptions.host) || 'localhost'
  const port = effectiveOptions.port ? normalizeOptionValue(effectiveOptions.port) : undefined
  const hostname = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const authority = port ? `${hostname}:${port}` : hostname
  const path = normalizeOptionValue(options.path) ?? getUrlPath(parsedUrl) ?? getFallbackPath(urlArg)
  const normalizedPath =
    path.startsWith('/') || path.startsWith('http://') || path.startsWith('https://') ? path : `/${path}`

  const requestHeaders = redactHeaders(options.headers)

  return {
    ...(effectiveOptions.socketPath
      ? { requestReplayError: 'Unix socket request cannot faithfully replay through a URL.' }
      : effectiveOptions.auth
        ? { requestReplayError: 'Authenticated Node request cannot faithfully replay from redacted capture.' }
        : {}),
    method: String(options.method ?? 'GET').toUpperCase(),
    url: redactUrl(`${protocol}//${authority}${normalizedPath}`),
    requestHeaders,
    requestContentType: getHeaderValue(requestHeaders, 'content-type')
  }
}

/**
 * Monitor for network requests initiated by this main-process JavaScript runtime
 * (`fetch`, Electron `net.fetch`, and Node `http`/`https`). Active in development
 * builds and in packaged builds when Developer Mode is enabled at startup.
 *
 * Known limitations: traffic emitted by native binaries or child processes is
 * not visible to these in-process monkey patches. In particular, Claude agent SDK
 * / Claude Code requests may be performed by the SDK-managed native executable
 * and therefore do not appear in this panel. Node `http`/`https` response bodies
 * are intentionally skipped to avoid changing stream consumption behavior.
 */
@Injectable('MainNetworkDevtoolsService')
@ServicePhase(Phase.Background)
@Priority(0)
@Conditional(when(() => isMainNetworkDevtoolsEnabled(), 'development or developer mode'))
export class MainNetworkDevtoolsService extends BaseService {
  private readonly events: MainNetworkDevtoolsEvent[] = []
  private readonly clients = new Set<WebSocket>()
  private readonly allowedOrigins = new Set<string>()
  private originalFetch: typeof globalThis.fetch | undefined
  private originalNetFetch: typeof net.fetch | undefined
  private originalHttpGet: typeof http.get | null = null
  private originalHttpRequest: typeof http.request | null = null
  private originalHttpsGet: typeof https.get | null = null
  private originalHttpsRequest: typeof https.request | null = null
  private monitoredHttpGet: typeof http.get | null = null
  private monitoredHttpRequest: typeof http.request | null = null
  private monitoredHttpsGet: typeof https.get | null = null
  private monitoredHttpsRequest: typeof https.request | null = null

  protected async onInit(): Promise<void> {
    this.patchFetch()
    this.patchNetFetch()
    this.patchHttpModules()

    try {
      await this.startWebSocketServer()
    } catch (error) {
      logger.error('Failed to start Main Network DevTools websocket server', error as Error)
    }
  }

  /**
   * Install the panel here rather than in onInit: this service runs in the Background
   * phase, which Application.bootstrap starts *before* awaiting app.whenReady(), so
   * onInit would hit `session.defaultSession` too early and throw "Session can only be
   * received when app is ready". onAllReady fires after every phase completes, by which
   * point the app is ready. Registering the panel only has to precede the user opening
   * DevTools, so the extra wait costs nothing.
   *
   * Patching stays in onInit — it must cover requests made during early boot.
   */
  protected async onAllReady(): Promise<void> {
    await this.installPanel()
  }

  /**
   * Install this devtool's own bundled panel and allowlist its extension origin.
   * core owns only the generic bundled-panel installer; the concrete devtool
   * registers itself here rather than having core know about it.
   */
  private async installPanel(): Promise<void> {
    await installBundledDevtools('main-network', 'Main Network', (extension) => {
      this.registerOrigin(`chrome-extension://${extension.id}`)
    })
  }

  private registerOrigin(origin: string): void {
    this.allowedOrigins.add(normalizeOrigin(origin))
  }

  private isOriginAllowed(origin: string | undefined): boolean {
    if (!origin) return false
    return this.allowedOrigins.has(normalizeOrigin(origin))
  }

  private patchFetch(): void {
    if (typeof globalThis.fetch !== 'function') return

    this.originalFetch = globalThis.fetch
    const originalFetch = this.originalFetch

    const monitoredFetch: typeof globalThis.fetch = async (input, init) => {
      const startedAt = performance.now()
      const description = describeFetchRequest(input, init)
      const id = this.recordStarted('fetch', description)
      this.captureFetchRequestBodyFromRequest(id, input, description)

      try {
        const response = await originalFetch.call(globalThis, input, init)
        this.updateEvent(id, {
          ...getHttpStatusPatch(response.status, response.statusText),
          status: response.status,
          statusText: response.statusText,
          responseHeaders: redactHeaders(response.headers),
          completedAt: Date.now(),
          duration: performance.now() - startedAt
        })
        this.captureFetchResponseBody(id, response)
        return response
      } catch (error) {
        this.updateEvent(id, {
          state: 'error',
          error: getErrorMessage(error),
          completedAt: Date.now(),
          duration: performance.now() - startedAt
        })
        throw error
      }
    }

    globalThis.fetch = monitoredFetch
    this.registerDisposable(() => {
      if (globalThis.fetch === monitoredFetch && this.originalFetch) {
        globalThis.fetch = this.originalFetch
      }
    })
  }

  private patchNetFetch(): void {
    if (typeof net.fetch !== 'function') return

    this.originalNetFetch = net.fetch
    const originalNetFetch = this.originalNetFetch

    const monitoredNetFetch: typeof net.fetch = async (input, init) => {
      const startedAt = performance.now()
      const description = describeFetchRequest(input, init)
      const id = this.recordStarted('net', description)
      this.captureFetchRequestBodyFromRequest(id, input, description)

      try {
        const response = await originalNetFetch.call(net, input, init)
        this.updateEvent(id, {
          ...getHttpStatusPatch(response.status, response.statusText),
          status: response.status,
          statusText: response.statusText,
          responseHeaders: redactHeaders(response.headers),
          completedAt: Date.now(),
          duration: performance.now() - startedAt
        })
        this.captureFetchResponseBody(id, response)
        return response
      } catch (error) {
        this.updateEvent(id, {
          state: 'error',
          error: getErrorMessage(error),
          completedAt: Date.now(),
          duration: performance.now() - startedAt
        })
        throw error
      }
    }

    net.fetch = monitoredNetFetch
    this.registerDisposable(() => {
      if (net.fetch === monitoredNetFetch && this.originalNetFetch) {
        net.fetch = this.originalNetFetch
      }
    })
  }

  private patchHttpModules(): void {
    this.originalHttpGet = http.get
    this.originalHttpRequest = http.request
    this.originalHttpsGet = https.get
    this.originalHttpsRequest = https.request

    this.monitoredHttpGet = this.wrapHttpMethod(this.originalHttpGet as RequestLike, 'http')
    this.monitoredHttpRequest = this.wrapHttpMethod(this.originalHttpRequest as RequestLike, 'http')
    this.monitoredHttpsGet = this.wrapHttpMethod(this.originalHttpsGet as RequestLike, 'https')
    this.monitoredHttpsRequest = this.wrapHttpMethod(this.originalHttpsRequest as RequestLike, 'https')

    http.get = this.monitoredHttpGet
    http.request = this.monitoredHttpRequest
    https.get = this.monitoredHttpsGet
    https.request = this.monitoredHttpsRequest

    this.registerDisposable(() => {
      if (this.monitoredHttpGet && http.get === this.monitoredHttpGet && this.originalHttpGet)
        http.get = this.originalHttpGet
      if (this.monitoredHttpRequest && http.request === this.monitoredHttpRequest && this.originalHttpRequest) {
        http.request = this.originalHttpRequest
      }
      if (this.monitoredHttpsGet && https.get === this.monitoredHttpsGet && this.originalHttpsGet) {
        https.get = this.originalHttpsGet
      }
      if (this.monitoredHttpsRequest && https.request === this.monitoredHttpsRequest && this.originalHttpsRequest) {
        https.request = this.originalHttpsRequest
      }
    })
  }

  private wrapHttpMethod(originalMethod: RequestLike, source: 'http' | 'https'): RequestLike {
    return (...args: unknown[]) => {
      const startedAt = performance.now()
      const description = describeHttpRequest(source, args)
      const id = this.recordStarted(source, description)
      let request: ClientRequest

      try {
        request = originalMethod(...args)
      } catch (error) {
        this.updateEvent(id, {
          state: 'error',
          error: getErrorMessage(error),
          completedAt: Date.now(),
          duration: performance.now() - startedAt
        })
        throw error
      }

      this.trackClientRequest(request, id, startedAt, description.requestContentType, description.requestHeaders)
      return request
    }
  }

  private trackClientRequest(
    request: ClientRequest,
    id: string,
    startedAt: number,
    requestContentType: string | undefined,
    requestHeaders?: Record<string, string>
  ): void {
    let completed = false
    const complete = (patch: Partial<MainNetworkDevtoolsEvent>) => {
      if (completed) return
      completed = true
      this.updateEvent(id, {
        ...patch,
        completedAt: Date.now(),
        duration: performance.now() - startedAt
      })
    }

    // Node accepts literal targets that URL/cURL normalize (including dot segments).
    // Keep display redaction unchanged. Ordinary path normalization is a warning;
    // non-origin targets and fragments still cannot be represented by this export.
    if (typeof request.path === 'string') {
      const target = request.path
      const displayUrl = this.events.find((event) => event.id === id)?.url
      try {
        const parsed = new URL(displayUrl ?? '')
        if (!target.startsWith('/') || target.includes('#')) {
          this.updateEvent(id, {
            requestReplayError: 'Literal Node request target cannot faithfully replay through a URL.'
          })
        } else if (target.split('?')[0] !== parsed.pathname) {
          this.updateEvent(id, {
            requestReplayWarning: 'URL path may be normalized; replay can differ from the original Node request target.'
          })
        }
      } catch {
        this.updateEvent(id, {
          requestReplayError: 'Invalid URL cannot faithfully replay the literal Node request target.'
        })
      }
    }
    this.captureClientRequestBody(request, id, requestContentType, requestHeaders)

    request.once('response', (response: IncomingMessage) => {
      const responseHeaders = redactHeaders(response.headers)
      const contentType = getHeaderValue(responseHeaders, 'content-type')
      const statusPatch = getHttpStatusPatch(response.statusCode, response.statusMessage)
      this.updateEvent(id, {
        status: response.statusCode,
        statusText: response.statusMessage,
        responseHeaders,
        responseStartedAt: Date.now()
      })
      complete({
        ...statusPatch,
        responseBody: {
          contentType,
          note: 'Node http/https response body capture is skipped to avoid changing stream consumption.'
        }
      })
    })

    request.once('error', (error) => complete({ state: 'error', error: getErrorMessage(error) }))
    request.once('timeout', () => this.updateEvent(id, { error: 'Request timed out' }))
  }

  private captureFetchRequestBodyFromRequest(
    id: string,
    input: Parameters<typeof globalThis.fetch>[0],
    description: RequestDescription
  ): void {
    if (description.requestBody || typeof Request === 'undefined' || !(input instanceof Request) || !input.body) return

    const contentType = description.requestContentType
    // Replacing Request headers changes wire metadata, not the retained body bytes.
    // Keep a known form body's redaction shape without restoring its old header.
    const originalType = input.headers.get('content-type') ?? undefined
    if (originalType?.toLowerCase().startsWith('multipart/')) {
      this.updateEvent(id, {
        requestBody: { contentType, replayable: false, note: 'Multipart Request body is not captured.' }
      })
      return
    }
    const redactionContentType = isUrlEncodedContentType(originalType) ? originalType : contentType
    // Do not clone non-text bodies: Request.clone() tees the stream, and the unread
    // clone branch would buffer the whole binary payload without backpressure.
    if (!isTextLikeContentType(redactionContentType)) {
      this.updateEvent(id, { requestBody: { contentType, note: 'Binary request body is not captured.' } })
      return
    }

    let clonedRequest: Request
    try {
      clonedRequest = input.clone()
    } catch (error) {
      this.updateEvent(id, { requestBody: { contentType, note: getErrorMessage(error) } })
      return
    }

    void readWebBody(
      clonedRequest.body,
      contentType,
      'No request body.',
      description.requestHeaders,
      redactionContentType
    )
      .then((requestBody) => this.updateEvent(id, { requestBody }))
      .catch((error) => this.updateEvent(id, { requestBody: { contentType, note: getErrorMessage(error) } }))
  }

  private captureFetchResponseBody(id: string, response: Response): void {
    const contentType = getHeaderValue(redactHeaders(response.headers), 'content-type')
    // Do not clone non-text bodies: Response.clone() tees the stream, and the unread
    // clone branch would buffer the whole binary payload without backpressure.
    if (!isTextLikeContentType(contentType)) {
      this.updateEvent(id, { responseBody: { contentType, note: 'Binary response body is not captured.' } })
      return
    }

    let clonedResponse: Response
    try {
      clonedResponse = response.clone()
    } catch (error) {
      this.updateEvent(id, { responseBodyError: getErrorMessage(error) })
      return
    }

    void readWebBody(clonedResponse.body, contentType, 'No response body.')
      .then((responseBody) => this.updateEvent(id, { responseBody }))
      .catch((error) => this.updateEvent(id, { responseBodyError: getErrorMessage(error) }))
  }

  private captureClientRequestBody(
    request: ClientRequest,
    id: string,
    contentType: string | undefined,
    requestHeaders?: Record<string, string>
  ): void {
    let requestBodyAccumulator: ReturnType<typeof createBodyAccumulator> | undefined
    const effectiveHeaders = () =>
      typeof request.getHeaders === 'function' ? redactHeaders(request.getHeaders()) : requestHeaders
    const accumulator = () => {
      if (!requestBodyAccumulator) {
        const headers = effectiveHeaders()
        requestBodyAccumulator = createBodyAccumulator(getHeaderValue(headers, 'content-type') ?? contentType, headers)
      }
      return requestBodyAccumulator
    }
    const target = request as unknown as MutableClientRequestMethods
    const originalWrite = target.write
    const originalEnd = target.end
    const updateFinalCapture = (requestBody: MainNetworkDevtoolsBody | undefined) => {
      // Node has serialized the actual header list by end(). Keep its repeated entries,
      // but never publish the unredacted wire header string.
      const wire = (request as ClientRequest & { _header?: string })._header
      const entries: [string, string][] = []
      if (typeof wire === 'string') {
        for (const line of wire.split('\r\n').slice(1)) {
          const colon = line.indexOf(':')
          if (colon <= 0) continue
          const name = line.slice(0, colon)
          entries.push([name, isSensitiveHeaderName(name) ? REDACTED : line.slice(colon + 1).trim()])
        }
      }
      const headers = entries.length > 0 ? Object.fromEntries(entries) : effectiveHeaders()
      const finalType = getHeaderValue(headers, 'content-type')
      this.updateEvent(id, {
        requestHeaders: headers,
        requestHeaderEntries: entries.length > 0 ? entries : undefined,
        requestBody: requestBody
          ? applyContentEncodingReplayConstraint(
              {
                ...requestBody,
                contentType:
                  typeof wire === 'string' || typeof request.getHeaders === 'function'
                    ? finalType
                    : requestBody.contentType
              },
              headers
            )
          : undefined
      })
    }

    // http.get()/https.get() end the request before the wrapper can attach.
    if (request.writableEnded) queueMicrotask(() => updateFinalCapture(undefined))

    target.write = function monitoredWrite(this: ClientRequest, ...args: unknown[]) {
      accumulator().append(args[0], args[1])
      return originalWrite.apply(this, args)
    }

    target.end = function monitoredEnd(this: ClientRequest, ...args: unknown[]) {
      accumulator().append(args[0], args[1])
      const requestBody = accumulator().toBody()
      const result = originalEnd.apply(this, args)
      // Header mutations are finalized at dispatch; update even for bodyless requests.
      queueMicrotask(() => updateFinalCapture(requestBody))
      return result
    }
  }

  private recordStarted(source: MainNetworkDevtoolsSource, description: RequestDescription): string {
    const event: MainNetworkDevtoolsEvent = {
      id: randomUUID(),
      source,
      state: 'pending',
      method: description.method,
      url: description.url,
      requestHeaders: description.requestHeaders,
      requestBody: description.requestBody,
      requestReplayError: description.requestReplayError,
      startedAt: Date.now()
    }

    this.events.push(event)
    if (this.events.length > MAX_EVENTS) {
      this.events.splice(0, this.events.length - MAX_EVENTS)
      this.broadcast({ type: 'snapshot', events: this.events })
      return event.id
    }

    this.broadcast({ type: 'event', event })

    return event.id
  }

  private updateEvent(id: string, patch: Partial<MainNetworkDevtoolsEvent>): void {
    const event = this.events.find((item) => item.id === id)
    if (!event) return

    Object.assign(event, patch)
    this.broadcast({ type: 'event', event })
  }

  private async startWebSocketServer(port = MAIN_NETWORK_DEVTOOLS_DEFAULT_PORT): Promise<number> {
    const { WebSocketServer } = await import('ws')
    const server = new WebSocketServer({ host: '127.0.0.1', port })

    server.on('error', (error) => {
      logger.error('Main Network DevTools websocket server error', error)
    })

    server.on('connection', (socket, request) => {
      if (!this.isOriginAllowed(request.headers.origin)) {
        socket.close(1008, 'Unauthorized origin')
        return
      }

      this.clients.add(socket)
      socket.send(JSON.stringify({ type: 'snapshot', events: this.events }))
      socket.on('message', (raw) => this.handleClientMessage(raw.toString()))
      socket.on('close', () => this.clients.delete(socket))
      socket.on('error', () => this.clients.delete(socket))
    })

    try {
      await waitForServerListening(server)
    } catch (error) {
      server.close()
      throw error
    }

    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('Main Network DevTools websocket server did not expose a TCP port')
    }

    const listeningPort = address.port
    logger.info(`Main Network DevTools websocket server listening on 127.0.0.1:${listeningPort}`)

    this.registerDisposable(() => {
      for (const client of this.clients) client.close()
      this.clients.clear()
      server.close()
    })

    return listeningPort
  }

  private handleClientMessage(raw: string): void {
    let message: unknown
    try {
      message = JSON.parse(raw)
    } catch {
      return
    }

    if (!isRecord(message) || message.type !== 'clear') return

    this.events.splice(0)
    this.broadcast({ type: 'cleared' })
  }

  private broadcast(message: unknown): void {
    if (this.clients.size === 0) return

    const payload = JSON.stringify(message)
    for (const client of this.clients) {
      if (client.readyState === 1) {
        client.send(payload)
      }
    }
  }
}

function describeFetchRequest(
  input: Parameters<typeof globalThis.fetch>[0],
  init?: Parameters<typeof globalThis.fetch>[1]
) {
  const request = typeof Request !== 'undefined' && input instanceof Request ? input : undefined
  // Fetch init.headers replaces the Request header list, including an empty list.
  const headers = new Headers(init?.headers !== undefined ? init.headers : request?.headers)

  const requestHeaders = redactHeaders(headers)
  const requestContentType = getEffectiveFetchRequestContentType(requestHeaders, init?.body)

  return {
    method: String(init?.method ?? request?.method ?? 'GET').toUpperCase(),
    url: redactUrl(getFetchUrl(input)),
    requestHeaders,
    requestBody: captureRequestBody(init?.body, requestContentType, requestHeaders),
    requestContentType
  }
}

/** Content-Type Fetch would send when the caller did not set the header explicitly. */
export function getEffectiveFetchRequestContentType(
  requestHeaders: Record<string, string> | undefined,
  body: unknown
): string | undefined {
  const fromHeader = getHeaderValue(requestHeaders ?? {}, 'content-type')
  if (fromHeader !== undefined) return fromHeader
  if (typeof body === 'string') return 'text/plain;charset=UTF-8'
  if (body instanceof URLSearchParams) return 'application/x-www-form-urlencoded;charset=UTF-8'
  if (typeof Blob !== 'undefined' && body instanceof Blob && body.type) return body.type
  return undefined
}

function getFetchUrl(input: Parameters<typeof globalThis.fetch>[0]): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  if (typeof Request !== 'undefined' && input instanceof Request) return input.url
  return String(input)
}

function parseUrlArg(urlArg: string | URL | undefined): URL | undefined {
  if (!urlArg) return undefined
  try {
    return new URL(urlArg.toString())
  } catch {
    return undefined
  }
}

function getUrlPath(url: URL | undefined): string | undefined {
  if (!url) return undefined
  return `${url.pathname}${url.search}`
}

function getFallbackPath(urlArg: string | URL | undefined): string {
  if (typeof urlArg === 'string') return urlArg || '/'
  return '/'
}

function isRequestOptions(value: unknown): value is RequestOptions {
  return Boolean(value) && typeof value === 'object' && !(value instanceof URL)
}

function normalizeOptionValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  return String(value)
}

function normalizeHeaderValue(value: unknown): string {
  if (Array.isArray(value)) return value.map((item) => String(item)).join(', ')
  return String(value)
}

function getHeaderValue(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined
  const normalizedName = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === normalizedName) return value
  }
  return undefined
}

export function captureRequestBody(
  body: unknown,
  contentType?: string,
  requestHeaders?: Record<string, string>
): MainNetworkDevtoolsBody | undefined {
  if (body === undefined || body === null) return undefined

  if (typeof body === 'string') {
    return applyContentEncodingReplayConstraint(createCapturedTextBody(body, contentType), requestHeaders)
  }
  if (body instanceof URLSearchParams) {
    return applyContentEncodingReplayConstraint(
      {
        ...createCapturedTextBody(body.toString(), 'application/x-www-form-urlencoded;charset=UTF-8'),
        contentType: contentType ?? 'application/x-www-form-urlencoded;charset=UTF-8'
      },
      requestHeaders
    )
  }
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    const captured = createCapturedTextBody(
      JSON.stringify(formDataToRecord(body)),
      contentType ?? 'multipart/form-data'
    )
    return applyContentEncodingReplayConstraint(
      {
        ...captured,
        replayable: false,
        note: 'Multipart FormData cannot be exported as cURL.'
      },
      requestHeaders
    )
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return {
      contentType: contentType ?? (body.type || undefined),
      size: body.size,
      note: 'Blob request body is not captured.'
    }
  }
  if (body instanceof ArrayBuffer) {
    return applyContentEncodingReplayConstraint(
      createCapturedBinaryBody(new Uint8Array(body), contentType),
      requestHeaders
    )
  }
  if (ArrayBuffer.isView(body)) {
    return applyContentEncodingReplayConstraint(
      createCapturedBinaryBody(new Uint8Array(body.buffer, body.byteOffset, body.byteLength), contentType),
      requestHeaders
    )
  }
  // Never coerce streaming uploads to an invented body or consume them for diagnostics.
  if (
    (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) ||
    body instanceof Stream ||
    (typeof body === 'object' && Symbol.asyncIterator in body && typeof body[Symbol.asyncIterator] === 'function')
  ) {
    return { contentType, replayable: false, note: 'Streaming request body is not captured.' }
  }

  return applyContentEncodingReplayConstraint(createCapturedTextBody(String(body), contentType), requestHeaders)
}

async function readWebBody(
  body: ReadableStream<Uint8Array> | null,
  contentType: string | undefined,
  emptyNote: string,
  requestHeaders?: Record<string, string>,
  redactionContentType = contentType
): Promise<MainNetworkDevtoolsBody> {
  if (!body) return { contentType, note: emptyNote }

  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let text = ''
  let truncated = false
  let decodingFailed = false
  const decode = (chunk?: Uint8Array, stream = false) => {
    try {
      return decoder.decode(chunk, { stream })
    } catch (error) {
      decodingFailed = true
      throw error
    }
  }

  try {
    let done = false
    // At the exact limit, one more read distinguishes EOF from actual overflow.
    // Do not discard a complete body merely because its final chunk fills the budget.
    while (text.length <= MAX_BODY_CHARS) {
      const result = await reader.read()
      done = result.done
      if (done) break
      text += decode(result.value, true)
    }
    text += decode()

    if (text.length > MAX_BODY_CHARS) {
      text = text.slice(0, MAX_BODY_CHARS)
      truncated = true
    }
    if (!done && text.length > MAX_BODY_CHARS) truncated = true

    if (truncated) {
      // A cloned Request is a tee branch: cancellation can wait for its original reader.
      // Do not block publishing the bounded capture on that unrelated consumer.
      void reader.cancel().catch(() => {})
    }
  } catch (error) {
    // Stream failures retain their transport diagnostic; only decoder failures
    // should be reported as malformed UTF-8.
    void reader.cancel().catch(() => {})
    if (!decodingFailed) throw error
    // Never advertise a replacement-decoded byte stream as executable replay data.
    return { contentType, replayable: false, note: 'Body is not valid UTF-8 and cannot be replayed from capture.' }
  } finally {
    reader.releaseLock()
  }

  return applyContentEncodingReplayConstraint(
    { ...createCapturedTextBody(text, redactionContentType, truncated), contentType },
    requestHeaders
  )
}

function createBodyAccumulator(contentType?: string, requestHeaders?: Record<string, string>) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let text = ''
  let size = 0
  let truncated = false
  let note: string | undefined
  let byteSize = 0
  let decodingFailed = false

  const appendText = (value: string) => {
    if (!value) return
    size += value.length
    if (text.length >= MAX_BODY_CHARS) {
      truncated = true
      return
    }

    const remaining = MAX_BODY_CHARS - text.length
    text += value.slice(0, remaining)
    if (value.length > remaining) truncated = true
  }

  const appendBytes = (bytes: Uint8Array) => {
    byteSize += bytes.byteLength
    if (decodingFailed) return
    try {
      appendText(decoder.decode(bytes, { stream: true }))
    } catch {
      decodingFailed = true
      text = ''
      note = 'Request body is not valid UTF-8 and cannot be replayed from capture.'
    }
  }

  const flushDecoder = () => {
    if (decodingFailed) return
    try {
      appendText(decoder.decode())
    } catch {
      decodingFailed = true
      text = ''
      note = 'Request body is not valid UTF-8 and cannot be replayed from capture.'
    }
  }

  return {
    append(chunk: unknown, encoding?: unknown) {
      if (chunk === undefined || chunk === null || typeof chunk === 'function') return
      if (!isTextLikeContentType(contentType)) {
        note = 'Binary body is not captured.'
        size += getChunkSize(chunk)
        return
      }

      if (typeof chunk === 'string') {
        appendBytes(Buffer.from(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8'))
        return
      }
      if (Buffer.isBuffer(chunk)) {
        const bufferEncoding = typeof encoding === 'string' ? encoding.toLowerCase() : 'utf8'
        if (bufferEncoding === 'utf8' || bufferEncoding === 'utf-8') {
          appendBytes(chunk)
        } else {
          flushDecoder()
          appendText(chunk.toString(encoding as BufferEncoding))
        }
        return
      }
      if (chunk instanceof ArrayBuffer) {
        appendBytes(new Uint8Array(chunk))
        return
      }
      if (ArrayBuffer.isView(chunk)) {
        appendBytes(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
        return
      }

      flushDecoder()
      appendText(String(chunk))
    },
    toBody(): MainNetworkDevtoolsBody | undefined {
      flushDecoder()
      if (decodingFailed) return { contentType, size: byteSize, replayable: false, note }
      if (!text && size === 0 && !note) return undefined
      if (note && !text) return { contentType, size, note }
      return applyContentEncodingReplayConstraint(
        createCapturedTextBody(text, contentType, truncated, size),
        requestHeaders
      )
    }
  }
}

function createCapturedBinaryBody(bytes: Uint8Array, contentType?: string): MainNetworkDevtoolsBody {
  if (!isTextLikeContentType(contentType)) {
    return { contentType, size: bytes.byteLength, note: 'Binary request body is not captured.' }
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    return createCapturedTextBody(text, contentType, false, bytes.byteLength)
  } catch {
    return {
      contentType,
      size: bytes.byteLength,
      replayable: false,
      note: 'Request body is not valid UTF-8 and cannot be replayed from capture.'
    }
  }
}

function createCapturedTextBody(
  text: string,
  contentType?: string,
  alreadyTruncated = false,
  size = text.length
): MainNetworkDevtoolsBody {
  const truncated = alreadyTruncated || text.length > MAX_BODY_CHARS
  const visibleText = text.slice(0, MAX_BODY_CHARS)
  // Truncation can remove JSON's closing delimiters. Do not expose a raw prefix when
  // structured redaction cannot parse the complete body, including display-only summaries.
  if (truncated && (isJsonContentType(contentType) || looksJson(visibleText))) {
    return {
      contentType,
      size,
      truncated: true,
      replayable: false,
      note: 'Truncated JSON body is omitted because safe redaction cannot be established.'
    }
  }
  const precisionRisk = hasJsonIntegerPrecisionRisk(visibleText, contentType)
  const redactedText = redactBodyText(visibleText, contentType, precisionRisk)
  const containsNul = redactedText.includes('\0')
  return {
    // Copy UTF-16 code units so the bounded preview cannot retain the full body's backing string.
    text: Buffer.from(redactedText, 'utf16le').toString('utf16le'),
    contentType,
    size,
    truncated: truncated || undefined,
    replayable: !precisionRisk && !truncated && !containsNul,
    note: containsNul
      ? 'NUL bytes cannot be represented in a shell argument for cURL replay.'
      : precisionRisk
        ? 'JSON integer precision cannot be preserved for cURL replay.'
        : truncated
          ? 'Truncated body cannot be replayed from capture.'
          : undefined
  }
}

function redactBodyText(text: string, contentType?: string, preserveIntegerLiterals = false): string {
  if (isJsonContentType(contentType) || looksJson(text)) {
    if (preserveIntegerLiterals) {
      return redactJsonSensitiveValuesInText(text)
    }
    try {
      // JSON.parse does not accept a leading BOM. Preserve it for byte-faithful replay,
      // but strip it while parsing so BOM-prefixed credentials cannot bypass redaction.
      const bom = text.startsWith('\uFEFF') ? '\uFEFF' : ''
      return bom + JSON.stringify(redactJsonValue(JSON.parse(bom ? text.slice(1) : text)))
    } catch {
      return redactJsonSensitiveValuesInText(text)
    }
  }

  if (isUrlEncodedContentType(contentType)) {
    const params = new URLSearchParams(text)
    for (const [key] of [...params]) {
      if (isSensitiveName(key, OAUTH_QUERY_EXTRAS)) params.set(key, REDACTED)
    }
    return params.toString()
  }

  return text
}

function hasJsonIntegerPrecisionRisk(text: string, contentType?: string): boolean {
  if (!isJsonContentType(contentType) && !looksJson(text)) return false

  // Single linear pass that skips JSON strings, so digits inside string values are never scanned and a large
  // string cannot trigger regex backtracking on the main process.
  let index = 0
  while (index < text.length) {
    const char = text.charAt(index)
    if (char === '"') {
      index++
      while (index < text.length) {
        const current = text.charAt(index)
        if (current === '\\') {
          index += 2
          continue
        }
        index++
        if (current === '"') break
      }
      continue
    }
    if (char === '-' || char === '.' || (char >= '0' && char <= '9')) {
      let end = index + 1
      while (end < text.length && /[-+0-9.eE]/.test(text.charAt(end))) end++
      if (jsonNumberTokenHasPrecisionRisk(text.slice(index, end))) return true
      index = end
      continue
    }
    index++
  }

  return false
}

/** Exact decimal identity of a JSON number token: sign, significant digits and power-of-ten exponent. */
function normalizeJsonNumberToken(token: string): string | undefined {
  const match = token.trim().match(/^(-?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/)
  if (!match) return undefined
  const [, sign, intPart = '', fracPart = '', expPart] = match
  let digits = `${intPart}${fracPart}`.replace(/^0+/, '')
  let exponent = Number(expPart ?? 0) - fracPart.length
  if (!digits) return sign ? '-0' : '0'
  while (digits.endsWith('0')) {
    digits = digits.slice(0, -1)
    exponent++
  }
  return `${sign}${digits}e${exponent}`
}

/**
 * True when parsing the token into a double and re-serializing it would change the number (lost integer
 * digits, dropped fractions such as `9007199254740992.5`, or overflow to Infinity). The full token is compared, not just its integer part.
 */
function jsonNumberTokenHasPrecisionRisk(token: string): boolean {
  let value: number
  try {
    value = JSON.parse(`[${token}]`)[0] as number
  } catch {
    return false
  }
  if (typeof value !== 'number') return false
  // Overflow (e.g. 1e309 parses to Infinity) cannot be replayed: JSON.stringify would emit null.
  if (!Number.isFinite(value)) return true
  const original = normalizeJsonNumberToken(token)
  const reserialized = normalizeJsonNumberToken(JSON.stringify(value))
  return original === undefined || original !== reserialized
}

function skipJsonValue(text: string, start: number): number {
  let index = start
  while (index < text.length && /\s/.test(text.charAt(index))) index++
  if (index >= text.length) return index

  const char = text.charAt(index)
  if (char === '"') {
    index++
    while (index < text.length) {
      if (text[index] === '\\') {
        index += 2
        continue
      }
      if (text[index] === '"') return index + 1
      index++
    }
    return index
  }

  if (char === '{' || char === '[') {
    const close = char === '{' ? '}' : ']'
    let depth = 0
    for (; index < text.length; index++) {
      const current = text.charAt(index)
      if (current === '"') {
        index++
        while (index < text.length) {
          if (text[index] === '\\') {
            index += 2
            continue
          }
          if (text[index] === '"') break
          index++
        }
        continue
      }
      if (current === char) depth++
      if (current === close) {
        depth--
        if (depth === 0) return index + 1
      }
    }
    return index
  }

  if (text.startsWith('true', index)) return index + 4
  if (text.startsWith('false', index)) return index + 5
  if (text.startsWith('null', index)) return index + 4

  while (index < text.length && /[-+0-9.eE]/.test(text.charAt(index))) index++
  return index
}

function redactJsonSensitiveValuesInText(text: string): string {
  const replacements: { start: number; end: number; replacement: string }[] = []
  let index = 0
  while (index < text.length) {
    if (text[index] !== '"') {
      index++
      continue
    }
    const keyStart = index
    index = skipJsonValue(text, index)
    const keyEnd = index
    while (index < text.length && /\s/.test(text[index])) index++
    if (text[index] !== ':') continue
    index++

    let key: string
    try {
      key = JSON.parse(text.slice(keyStart, keyEnd)) as string
    } catch {
      // Preserve redaction for malformed escaped keys as the previous scanner did.
      key = text.slice(keyStart + 1, keyEnd - 1)
    }
    if (!isSensitiveName(key, OAUTH_QUERY_EXTRAS)) continue

    const valueStart = index
    let valueEnd = skipJsonValue(text, valueStart)
    // Malformed unquoted credentials are not JSON number/keyword tokens. Consume the
    // complete primitive fragment, not only a valid-looking prefix such as true or 123.
    let tokenStart = valueStart
    while (tokenStart < text.length && /\s/.test(text[tokenStart])) tokenStart++
    const firstValueCharacter = text.charAt(tokenStart)
    if (firstValueCharacter !== '"' && firstValueCharacter !== '{' && firstValueCharacter !== '[') {
      while (valueEnd < text.length && !',}]'.includes(text[valueEnd])) valueEnd++
    }
    replacements.push({ start: valueStart, end: valueEnd, replacement: JSON.stringify(REDACTED) })
    // A sensitive parent covers its descendants. Skip it whole, keeping this scan linear.
    index = valueEnd
  }

  if (replacements.length === 0) return text

  const parts: string[] = []
  let cursor = 0
  for (const { start, end, replacement } of replacements) {
    parts.push(text.slice(cursor, start), replacement)
    cursor = end
  }
  parts.push(text.slice(cursor))
  return parts.join('')
}

function applyContentEncodingReplayConstraint(
  body: MainNetworkDevtoolsBody,
  requestHeaders?: Record<string, string>
): MainNetworkDevtoolsBody
function applyContentEncodingReplayConstraint(
  body: MainNetworkDevtoolsBody | undefined,
  requestHeaders?: Record<string, string>
): MainNetworkDevtoolsBody | undefined
function applyContentEncodingReplayConstraint(
  body: MainNetworkDevtoolsBody | undefined,
  requestHeaders?: Record<string, string>
): MainNetworkDevtoolsBody | undefined {
  if (!body) return body

  const encoding = getHeaderValue(requestHeaders, 'content-encoding')
  if (!encoding || encoding.toLowerCase() === 'identity') return body

  return {
    ...body,
    replayable: false,
    note: body.note ?? 'Content-encoded request bodies cannot be replayed from capture.'
  }
}

function redactJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item))
  if (!isRecord(value)) return value

  const result: Record<string, unknown> = Object.create(null)
  for (const [key, item] of Object.entries(value)) {
    result[key] = isSensitiveName(key, OAUTH_QUERY_EXTRAS) ? REDACTED : redactJsonValue(item)
  }
  return result
}

function formDataToRecord(formData: FormData): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of formData.entries()) {
    result[key] = isSensitiveName(key, OAUTH_QUERY_EXTRAS) ? REDACTED : describeFormDataValue(value)
  }
  return result
}

function describeFormDataValue(value: FormDataEntryValue): string {
  if (typeof value === 'string') return value
  return `[file ${value.name || 'unnamed'} ${value.size} bytes]`
}

function isTextLikeContentType(contentType: string | undefined): boolean {
  if (!contentType) return true
  const normalized = contentType.toLowerCase()
  return (
    normalized.startsWith('text/') ||
    normalized.includes('json') ||
    normalized.includes('xml') ||
    normalized.includes('javascript') ||
    normalized.includes('x-www-form-urlencoded') ||
    normalized.includes('event-stream')
  )
}

function isJsonContentType(contentType: string | undefined): boolean {
  return contentType?.toLowerCase().includes('json') === true
}

function isUrlEncodedContentType(contentType: string | undefined): boolean {
  return contentType?.toLowerCase().includes('x-www-form-urlencoded') === true
}

function looksJson(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.startsWith('{') || trimmed.startsWith('[')
}

function getChunkSize(chunk: unknown): number {
  if (typeof chunk === 'string') return chunk.length
  if (Buffer.isBuffer(chunk)) return chunk.byteLength
  if (chunk instanceof ArrayBuffer) return chunk.byteLength
  if (ArrayBuffer.isView(chunk)) return chunk.byteLength
  return String(chunk).length
}

function getHttpStatusPatch(
  status: number | undefined,
  statusText: string | undefined
): Pick<MainNetworkDevtoolsEvent, 'state' | 'error'> {
  if (status !== undefined && status >= 200 && status < 300) return { state: 'success' }

  const label = [status, statusText].filter((value) => value !== undefined && value !== '').join(' ')
  return {
    state: 'error',
    error: label ? `HTTP ${label}` : 'HTTP status is not 2xx'
  }
}

function isSensitiveHeaderName(name: string): boolean {
  return isSensitiveKey(name)
}

function isSensitiveName(name: string, extraNames: readonly string[] | undefined): boolean {
  const normalized = name.toLowerCase()
  return isSensitiveKey(normalized) || (extraNames?.includes(normalized) ?? false)
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function normalizeOrigin(origin: string): string {
  return origin.replace(/\/$/, '')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object'
}

function waitForServerListening(server: WebSocketServer): Promise<void> {
  if (server.address()) return Promise.resolve()

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      server.off('listening', handleListening)
      server.off('error', handleError)
    }
    const handleListening = () => {
      cleanup()
      resolve()
    }
    const handleError = (error: Error) => {
      cleanup()
      reject(error)
    }

    server.once('listening', handleListening)
    server.once('error', handleError)
  })
}
