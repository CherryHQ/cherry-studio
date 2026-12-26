import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import {
  createServer as createAimockRawServer,
  LLMock,
  type Fixture,
  type FixtureMatch,
  type FixtureOpts,
  type Journal,
  type JournalEntry,
  type MockServerOptions,
  type Mountable
} from '@copilotkit/aimock'

export type AimockResponseInput = Parameters<LLMock['on']>[1]

export interface CapturedWireRequest {
  method: string
  path: string
  wireBytes: number
  status: number
  body: Record<string, unknown>
}

export interface RawHttpReply {
  status?: number
  headers?: Record<string, string>
  body: string
}

export type RawHttpHandler = (body: Record<string, unknown>, pathname: string) => RawHttpReply

type WireInterceptor = (body: Record<string, unknown>, path: string) => Response | undefined

export interface AimockServerOptions extends Partial<MockServerOptions> {
  /**
   * When enabled, places a transparent loopback wire-tap HTTP proxy in front of LLMock
   * so tests can inspect wire requests. A callback can respond before LLMock normalizes roles.
   * Return undefined to forward the original request.
   */
  wireTap?: boolean | WireInterceptor
  /** Mounts registered before `mock.start()` (e.g. `{ '/mcp': mcpMock }`). */
  mounts?: Record<string, Mountable>
}

export interface AimockServer {
  /** Underlying LLMock instance for advanced controls (MCP mounts, nextRequestError, chaos, etc.). */
  readonly mock: LLMock
  /** Origin clients should connect to (the wire-tap proxy when `wireTap: true`, otherwise LLMock directly). */
  readonly url: string
  /** `${url}/v1` convenience base URL for OpenAI / Anthropic / xAI SDKs. */
  readonly baseUrl: string
  /** `${url}/raw` convenience base URL for malformed raw SSE/JSON wire fixtures. */
  readonly rawBaseUrl: string
  /** Direct LLMock origin (identical to `url` unless `wireTap: true`). */
  readonly mockUrl: string
  /** Bound TCP port for `url`. */
  readonly port: number
  /** Requests captured by the wire-tap proxy (populated when `wireTap: true`). */
  readonly wireRequests: CapturedWireRequest[]
  /** Requests recorded in LLMock's journal. */
  readonly requests: JournalEntry[]
  readonly journal: Journal
  on(match: FixtureMatch, response: AimockResponseInput, opts?: FixtureOpts): this
  addFixture(fixture: Fixture): this
  nextRequestError(status: number, errorBody?: { message?: string; type?: string; code?: string }): this
  mount(path: string, handler: Mountable): this
  /** Register an OpenAI Responses SSE event stream fixture matched by model id. */
  onResponses(modelId: string, events: Record<string, unknown>[], opts?: FixtureOpts): this
  /** Register a non-streaming OpenAI Responses JSON fixture matched by model id. */
  onResponsesJson(modelId: string, json: Record<string, unknown>, status?: number, opts?: FixtureOpts): this
  /** Register a raw SSE byte stream on `/raw/*` matched by request `model` (or pathname). */
  onRawSse(
    modelOrPath: string,
    bodyOrHandler: string | RawHttpHandler,
    opts?: { status?: number; headers?: Record<string, string> }
  ): this
  /** Register a raw JSON payload on `/raw/*` matched by request `model` (or pathname). */
  onRawJson(modelOrPath: string, payload: unknown, status?: number): this
  /** Clear all fixtures, raw handlers, journal entries, and captured wire requests. */
  clear(): void
  /** Stop the server (and wire-tap proxy if enabled). Safe to call multiple times. */
  close(): Promise<void>
}

export interface InterruptibleAimockServer {
  readonly url: string
  readonly baseUrl: string
  readonly server: Server
  readonly journal: Journal
  /** Destroy the first open HTTP response recorded for `path` (e.g. `/v1/messages`). */
  disconnectFirst(path: string): void
  close(): Promise<void>
}

interface WireTapHandle {
  readonly origin: string
  readonly requests: CapturedWireRequest[]
  close(): Promise<void>
}

async function startWireTapProxy(targetOrigin: string, intercept?: WireInterceptor): Promise<WireTapHandle> {
  const requests: CapturedWireRequest[] = []

  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const rawBody = Buffer.concat(chunks)

      const forwardHeaders: Record<string, string> = {}
      for (const [key, value] of Object.entries(req.headers)) {
        if (key === 'host' || key === 'content-length' || value === undefined) continue
        forwardHeaders[key] = Array.isArray(value) ? value.join(', ') : value
      }

      let parsedBody: Record<string, unknown> = {}
      try {
        parsedBody = rawBody.byteLength > 0 ? (JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>) : {}
      } catch {
        parsedBody = {}
      }

      const upstream =
        intercept?.(parsedBody, req.url ?? '/') ??
        (await fetch(`${targetOrigin}${req.url ?? '/'}`, {
          method: req.method,
          headers: forwardHeaders,
          body: rawBody.byteLength > 0 ? rawBody : undefined
        }))

      requests.push({
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        wireBytes: rawBody.byteLength,
        status: upstream.status,
        body: parsedBody
      })

      const resHeaders: Record<string, string> = {}
      upstream.headers.forEach((value, key) => {
        if (key !== 'transfer-encoding') resHeaders[key] = value
      })
      res.writeHead(upstream.status, resHeaders)
      if (!upstream.body) {
        res.end()
        return
      }
      const reader = upstream.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          res.write(value)
        }
      } finally {
        reader.releaseLock()
        res.end()
      }
    })().catch((error) => {
      if (!res.headersSent) res.writeHead(500).end(String(error))
      else res.destroy()
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Wire-tap proxy did not bind to TCP address')

  return {
    origin: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((err) => (err ? reject(err) : resolve()))
      })
  }
}

/**
 * Pure-Node loopback `@copilotkit/aimock` server shared by Vitest integration tests and Playwright E2E.
 *
 * Does not import Vitest or Electron so E2E fixtures can import it directly.
 */
export async function startAimockServer(options: AimockServerOptions = {}): Promise<AimockServer> {
  const { wireTap = false, mounts, ...llmockOptions } = options
  const mock = new LLMock({
    host: '127.0.0.1',
    port: 0,
    strict: true,
    logLevel: 'silent',
    ...llmockOptions
  })
  if (mounts) {
    for (const [mountPath, handler] of Object.entries(mounts)) {
      mock.mount(mountPath, handler)
    }
  }

  const rawHandlers = new Map<string, RawHttpHandler>()
  mock.mount('/raw', {
    async handleRequest(req, res, pathname) {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      let parsed: Record<string, unknown> = {}
      if (chunks.length > 0) {
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        } catch {
          parsed = {}
        }
      }
      const model = typeof parsed.model === 'string' ? parsed.model : ''
      const handler = rawHandlers.get(model) ?? rawHandlers.get(pathname)
      if (!handler) return false
      const reply = handler(parsed, pathname)
      res.writeHead(reply.status ?? 200, {
        'content-type': 'text/event-stream; charset=utf-8',
        ...reply.headers
      })
      res.end(reply.body)
      return true
    }
  })

  await mock.start()
  const tap = wireTap
    ? await startWireTapProxy(mock.url, typeof wireTap === 'function' ? wireTap : undefined)
    : undefined
  let closed = false

  const handle: AimockServer = {
    mock,
    get url() {
      return tap ? tap.origin : mock.url
    },
    get baseUrl() {
      return `${tap ? tap.origin : mock.url}/v1`
    },
    get rawBaseUrl() {
      return `${tap ? tap.origin : mock.url}/raw`
    },
    get mockUrl() {
      return mock.url
    },
    get port() {
      return Number(new URL(tap ? tap.origin : mock.url).port)
    },
    get wireRequests() {
      return tap ? tap.requests : []
    },
    get requests() {
      return mock.journal.getAll()
    },
    get journal() {
      return mock.journal
    },
    on(match, response, opts) {
      mock.on(match, response, opts)
      return handle
    },
    addFixture(fixture) {
      mock.addFixture(fixture)
      return handle
    },
    nextRequestError(status, errorBody) {
      mock.nextRequestError(status, errorBody)
      return handle
    },
    mount(path, handler) {
      mock.mount(path, handler)
      return handle
    },
    onResponses(modelId, events, opts) {
      mock.on({ model: modelId }, { raw: { wire: 'openai-responses', events } }, opts)
      return handle
    },
    onResponsesJson(modelId, json, status, opts) {
      mock.on(
        { model: modelId },
        { raw: { wire: 'openai-responses', ...(status !== undefined ? { status } : {}), json } },
        opts
      )
      return handle
    },
    onRawSse(modelOrPath, bodyOrHandler, opts) {
      rawHandlers.set(
        modelOrPath,
        typeof bodyOrHandler === 'function'
          ? bodyOrHandler
          : () => ({
              status: opts?.status ?? 200,
              headers: opts?.headers,
              body: bodyOrHandler
            })
      )
      return handle
    },
    onRawJson(modelOrPath, payload, status = 200) {
      rawHandlers.set(modelOrPath, () => ({
        status,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: typeof payload === 'string' ? payload : JSON.stringify(payload)
      }))
      return handle
    },
    clear() {
      mock.clearFixtures()
      mock.clearRequests()
      rawHandlers.clear()
      if (tap) tap.requests.length = 0
    },
    async close() {
      if (closed) return
      closed = true
      if (tap) await tap.close()
      await mock.stop()
    }
  }

  return handle
}

/**
 * Starts a raw `@copilotkit/aimock` HTTP server that exposes socket-level response interruption
 * so tests can destroy an in-flight stream and still observe `journal.response.interrupted === true`.
 */
export async function startInterruptibleAimockServer(
  fixtures: Fixture[],
  options: Partial<MockServerOptions> = {}
): Promise<InterruptibleAimockServer> {
  const mock = await createAimockRawServer(fixtures, {
    host: '127.0.0.1',
    port: 0,
    strict: true,
    logLevel: 'silent',
    ...options
  })
  const firstResponseByPath = new Map<string, ServerResponse>()
  mock.server.prependListener('request', (request, response) => {
    const pathname = request.url?.split('?')[0] ?? ''
    if (request.method === 'POST' && pathname && !firstResponseByPath.has(pathname)) {
      firstResponseByPath.set(pathname, response)
    }
  })

  let closed = false
  return {
    url: mock.url,
    baseUrl: `${mock.url}/v1`,
    server: mock.server,
    journal: mock.journal,
    disconnectFirst(path: string) {
      const response = firstResponseByPath.get(path)
      if (!response || response.destroyed || response.writableEnded) {
        throw new Error(`Expected an open response on ${path}`)
      }
      response.destroy()
    },
    close() {
      if (closed) return Promise.resolve()
      closed = true
      return new Promise<void>((resolve, reject) => {
        mock.server.close((error) => (error ? reject(error) : resolve()))
        mock.server.closeAllConnections()
      })
    }
  }
}
