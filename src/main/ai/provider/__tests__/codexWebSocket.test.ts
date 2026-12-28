import { once } from 'node:events'
import { createServer } from 'node:http'
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

import { createOpenAI } from '@ai-sdk/openai'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { net, session } from 'electron'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'

import { OAuthRuntimeService } from '@main/services/oauth/runtime/OAuthRuntimeService'
import { NodeProxyBackend } from '@main/services/proxy/NodeProxyBackend'
import { normalizeProxyEndpoint } from '@main/services/proxy/proxyRouting'

import { classifyAiSdkFailure, recoverableModelTransportFailure } from '../../runtime/aiSdk/failureFacts'
import { createRetryableWrap } from '../../runtime/aiSdk/retry/createRetryableWrap'
import { HTTP_TRACE_FINAL_BODY_SLOT, type HttpTraceFinalBodySlot } from '../../utils/customFetch'
import { withReasoningParamFallback } from '../../utils/reasoningParamFallback'
import { buildCodexFetch } from '../config'

vi.mock('@application', async () => (await import('@test-mocks/main/application')).mockApplicationFactory())
vi.mock('../codexClientVersion', () => ({ getCodexClientVersion: () => '1.0.0' }))
vi.mock('@main/services/oauth/runtime/OAuthTokenStore', () => ({
  ProviderAuthConfigOAuthTokenStore: class {
    async clear() {
      return true
    }
  }
}))

let server: WebSocketServer
let url: string
const oauth = new OAuthRuntimeService()
let reply: (socket: WebSocket) => void
const proxy = { appliedProxyKey: 'direct' }
const handshakes: IncomingHttpHeaders[] = []
const frames: Record<string, unknown>[] = []
const http = vi.mocked(net.fetch)
const request = withReasoningParamFallback(buildCodexFetch())
function send(key = 'thread', signal?: AbortSignal, slot: HttpTraceFinalBodySlot = {}) {
  const init = {
    method: 'POST',
    headers: { 'x-cherry-codex-topic': 'raw-topic', 'content-type': 'application/json', accept: 'text/event-stream' },
    signal,
    body: JSON.stringify({
      stream: true,
      input: ['hello'],
      prompt_cache_key: key,
      reasoning: { effort: 'high' },
      max_output_tokens: 100
    }),
    [HTTP_TRACE_FINAL_BODY_SLOT]: slot
  }
  return request(url, init)
}
function finish(socket: WebSocket) {
  socket.send(JSON.stringify({ type: 'response.done', response: { id: 'r' } }))
}
beforeEach(async () => {
  vi.spyOn(oauth, 'getValidAccessToken').mockResolvedValue({ accessToken: 'test', accountId: 'acct' })
  MockApplicationUtils.setService('OAuthRuntimeService', oauth)
  MockApplicationUtils.setService('ProxyService', proxy)
  Object.assign(session.defaultSession, { resolveProxy: vi.fn().mockResolvedValue('DIRECT') })
  http.mockReset().mockImplementation(async () => new Response('http'))
  handshakes.length = frames.length = 0
  proxy.appliedProxyKey = 'direct'
  reply = finish
  server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/responses'
  server.on('connection', (socket, req) => {
    handshakes.push(req.headers)
    socket.on('message', (data) => {
      frames.push(JSON.parse(data.toString()))
      reply(socket)
    })
  })
})
afterEach(async () => {
  await oauth.logout('openai-codex')
  for (const client of server.clients) client.terminate()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  MockApplicationUtils.resetServices()
})

it('reuses one authenticated socket per thread and traces the full coerced request', async () => {
  const slot: HttpTraceFinalBodySlot = {}
  expect(await (await send('thread', undefined, slot)).text()).toContain(
    'data: {"type":"response.completed","response":{"id":"r"}}\n\n'
  )
  await send()
  await send('other')
  expect(handshakes).toHaveLength(2)
  expect(handshakes[0]).toMatchObject({
    'openai-beta': 'responses_websockets=2026-02-06',
    'session-id': 'thread',
    'x-client-request-id': 'thread',
    authorization: 'Bearer test',
    'chatgpt-account-id': 'acct'
  })
  expect(handshakes[0]['x-cherry-codex-topic']).toBeUndefined()
  expect(handshakes[0]['content-type']).toBeUndefined()
  expect(handshakes[1]['session-id']).toBe('other')
  expect(frames[0]).toMatchObject({
    type: 'response.create',
    store: false,
    include: ['reasoning.encrypted_content'],
    input: ['hello']
  })
  expect(frames[0]).not.toHaveProperty('max_output_tokens')
  const { stream, ...payload } = JSON.parse(String(slot.body))
  expect(stream).toBe(true)
  expect(frames[1]).toEqual({ type: 'response.create', ...payload })
})

it('keeps explicit session and client IDs on both transports even with an agent cache key', async () => {
  const headers = { 'Session-Id': 'configured', 'X-Client-Request-Id': 'turn' }
  for (const stream of [true, false]) {
    await request(url, { method: 'POST', headers, body: JSON.stringify({ stream, prompt_cache_key: 'agent' }) })
  }
  expect(handshakes[0]).toMatchObject({ 'session-id': 'configured', 'x-client-request-id': 'turn' })
  const sent = new Headers(http.mock.calls[0][1]?.headers)
  expect(sent.get('session-id')).toBe('configured')
  expect(sent.get('x-client-request-id')).toBe('turn')
})

it('renegotiates when a custom routing header changes within a session', async () => {
  for (const route of ['a', 'b']) {
    await request(url, {
      method: 'POST',
      headers: { 'x-route': route },
      body: JSON.stringify({ stream: true, prompt_cache_key: 'thread' })
    })
  }
  expect(handshakes.map((h) => h['x-route'])).toEqual(['a', 'b'])
})

it('preserves the upgrade rate limit even if the error body is truncated', async () => {
  const endpoint = createServer()
  endpoint.on('upgrade', (_req, socket) => {
    socket.end('HTTP/1.1 429 Too Many Requests\r\nRetry-After: 30\r\nContent-Length: 100\r\n\r\nshort')
  })
  endpoint.listen(0, '127.0.0.1')
  await once(endpoint, 'listening')
  try {
    url = 'http://127.0.0.1:' + (endpoint.address() as { port: number }).port + '/responses'
    const response = await send()
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('30')
    expect(http).not.toHaveBeenCalled()
  } finally {
    endpoint.close()
  }
})

it('uses sticky SSE after a pre-event disconnect and remembers the failure', async () => {
  reply = (s) => s.terminate()
  for (let i = 0; i < 2; i++) {
    expect(await (await send()).text()).toBe('http')
    const headers = new Headers(http.mock.calls[i][1]?.headers)
    expect(headers.get('session-id')).toBe('thread')
    expect(headers.get('x-client-request-id')).toBe('thread')
    expect(headers.get('openai-beta')).toBe('responses=experimental')
  }
  expect(handshakes).toHaveLength(1)
})

it('reconnects immediately after a reused socket disconnects before the first event', async () => {
  await send()
  reply = (s) => s.terminate()
  expect(await (await send()).text()).toBe('http')
  const headers = new Headers(http.mock.calls[0][1]?.headers)
  expect(headers.get('session-id')).toBe('thread')
  expect(headers.get('x-client-request-id')).toBe('thread')
  expect(handshakes).toHaveLength(1)
  reply = finish
  expect(await (await send()).text()).toContain('response.completed')
  expect(handshakes).toHaveLength(2)
  expect(http).toHaveBeenCalledTimes(1)
})

it('lets an active stream finish across a proxy change and retires its socket', async () => {
  reply = (s) => s.send('{"type":"response.created"}')
  const first = await send()
  const [old] = server.clients
  proxy.appliedProxyKey = 'changed'
  reply = finish
  await send()
  expect(handshakes).toHaveLength(2)
  finish(old)
  await expect(first.text()).resolves.toContain('response.completed')
  await vi.waitFor(() => expect(server.clients.has(old)).toBe(false))
  await send()
  expect(handshakes).toHaveLength(2)
  expect(http).not.toHaveBeenCalled()
})

it('keeps probes and non-streaming calls on HTTP and hashes chat IDs consistently', async () => {
  await request(url.replace('responses', 'models'))
  await request(url, { method: 'POST', body: '{"stream":true}' })
  await request(url, { method: 'POST', headers: { 'x-cherry-codex-topic': 'raw-topic' }, body: '{}' })
  await send('')
  expect(http).toHaveBeenCalledTimes(3)
  for (const [, init] of http.mock.calls.slice(0, 2)) expect(new Headers(init?.headers).has('session-id')).toBe(false)
  const id = new Headers(http.mock.calls[2][1]?.headers).get('session-id')
  expect(id).toMatch(/^cherry-codex:[a-f0-9]{32}$/)
  expect(handshakes[0]['session-id']).toBe(id)
})

it.each(['upgrade', 'frame'])('refreshes credentials once on a 401 during %s', async (phase) => {
  vi.mocked(oauth.getValidAccessToken).mockResolvedValueOnce({ accessToken: 'expired', accountId: 'acct' })
  if (phase === 'upgrade') {
    server.options.verifyClient = ({ req }) => req.headers.authorization !== 'Bearer expired'
  } else {
    reply = (s) => (frames.length === 1 ? s.send(JSON.stringify({ type: 'error', status: 401 })) : finish(s))
  }
  expect((await send()).status).toBe(200)
  expect(oauth.getValidAccessToken).toHaveBeenLastCalledWith('openai-codex', { forceRefresh: true })
  expect(handshakes.at(-1)?.authorization).toBe('Bearer test')
  expect(http).not.toHaveBeenCalled()
})

it('preserves reasoning fallback and surfaces rate limits without replay', async () => {
  reply = (s) =>
    s.send(
      JSON.stringify({
        type: 'error',
        status: frames.length === 1 ? 400 : 429,
        error: { param: 'reasoning', message: 'unsupported reasoning' }
      })
    )
  expect((await send()).status).toBe(429)
  expect(frames).toHaveLength(2)
  expect(frames[1]).not.toHaveProperty('reasoning')
  expect(http).not.toHaveBeenCalled()
})

it('discards connections on proxy, token, account and login changes', async () => {
  await send()
  proxy.appliedProxyKey = 'changed'
  await send()
  vi.mocked(oauth.getValidAccessToken).mockResolvedValue({ accessToken: 'fresh', accountId: 'acct' })
  await send()
  vi.mocked(oauth.getValidAccessToken).mockResolvedValue({ accessToken: 'fresh', accountId: 'next' })
  await send()
  await oauth.logout('openai-codex')
  await vi.waitFor(() => expect(server.clients.size).toBe(0))
  await send()
  expect(handshakes).toHaveLength(5)
  expect(handshakes[3]['chatgpt-account-id']).toBe('next')
})

it('never replays after the first event and closes on abort', async () => {
  reply = (s) => s.send('{"type":"response.created"}')
  const controller = new AbortController()
  const response = await send('thread', controller.signal)
  controller.abort()
  const error = await response.text().catch((cause) => cause)
  expect(error).toMatchObject({ name: 'AbortError' })
  expect(recoverableModelTransportFailure(error)).toBeUndefined()
  await vi.waitFor(() => expect(server.clients.size).toBe(0))
  expect(http).not.toHaveBeenCalled()
})

it('passes the final usage from response.done to the real Responses adapter', async () => {
  reply = (socket) =>
    socket.send(
      JSON.stringify({
        type: 'response.done',
        response: {
          usage: {
            input_tokens: 1000,
            output_tokens: 5,
            input_tokens_details: { cached_tokens: 800 }
          }
        }
      })
    )
  const model = createOpenAI({ baseURL: new URL(url).origin, apiKey: 'placeholder', fetch: request }).responses(
    'gpt-6.3-astra'
  )
  const { stream } = await model.doStream({
    headers: { 'session-id': 'topic' },
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    providerOptions: { openai: { instructions: 'STABLE' } }
  })
  const parts: unknown[] = []
  for await (const part of stream) parts.push(part)
  expect(parts).toContainEqual(
    expect.objectContaining({
      type: 'finish',
      usage: expect.objectContaining({
        inputTokens: expect.objectContaining({ total: 1000, cacheRead: 800 })
      })
    })
  )
  expect(frames[0].instructions).toBe('STABLE')
  expect(frames[0]).not.toHaveProperty('prompt_cache_key')
})

it('reconnects once for a connection limit and then uses HTTP', async () => {
  reply = (s) => s.send('{"type":"error","error":{"code":"websocket_connection_limit_reached"}}')
  expect(await (await send()).text()).toBe('http')
  expect(handshakes).toHaveLength(2)
})

it('keeps concurrent turns off a busy socket and closes it on reader cancellation', async () => {
  reply = (s) => s.send('{"type":"response.created"}')
  const response = await send()
  const concurrent = await send()
  expect(frames).toHaveLength(1)
  expect(await concurrent.text()).toBe('http')
  await response.body!.cancel()
  await vi.waitFor(() => expect(server.clients.size).toBe(0))
})

it('does not replay a partially delivered stream on disconnect', async () => {
  reply = (s) => {
    s.send('{"type":"response.created"}')
    s.close()
  }
  const response = await send()
  const error = await response.text().catch((cause) => cause)
  expect(recoverableModelTransportFailure(error)).toBe('interrupted')
  expect(classifyAiSdkFailure(error)).toMatchObject({ source: 'environment', kind: 'expected', reason: 'stream' })
  expect(http).not.toHaveBeenCalled()
})

it('falls back within the probe budget and skips stalled upgrades across sessions', async () => {
  const endpoint = createServer()
  const upgrades = vi.fn()
  endpoint.on('upgrade', (_req, socket) => {
    upgrades()
    socket.on('end', () => socket.destroy())
  })
  endpoint.listen(0, '127.0.0.1')
  await once(endpoint, 'listening')
  url = 'http://127.0.0.1:' + (endpoint.address() as { port: number }).port + '/responses'
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const controller = new AbortController()
  try {
    setTimeout(() => controller.abort(), 15_000)
    const started = once(endpoint, 'upgrade')
    const pending = send('check:first', controller.signal).catch(() => undefined)
    await started
    await vi.advanceTimersByTimeAsync(5_000)
    expect(http).toHaveBeenCalledTimes(1)
    expect(await (await pending)?.text()).toBe('http')
    const next = send('check:second', controller.signal).catch(() => undefined)
    await vi.advanceTimersByTimeAsync(0)
    expect(http).toHaveBeenCalledTimes(2)
    expect(await (await next)?.text()).toBe('http')
    expect(upgrades).toHaveBeenCalledTimes(1)
  } finally {
    controller.abort()
    endpoint.close()
    vi.useRealTimers()
  }
})

it('keeps a response-level retry date when the nested advice is malformed', async () => {
  const date = 'Wed, 21 Oct 2037 07:28:00 GMT'
  reply = (socket) =>
    socket.send(
      JSON.stringify({
        type: 'error',
        status: 429,
        headers: { 'retry-after-ms': 10, 'x-ratelimit-limit': 1 },
        response: { headers: { 'Retry-After': date, 'X-RateLimit-Limit': 2 } },
        error: { message: 'slow down', headers: { 'retry-after-ms': 'Infinity', 'retry-after': 'invalid' } }
      })
    )
  const { headers } = await send()
  expect(headers.get('retry-after')).toBe(date)
  expect(headers.has('retry-after-ms')).toBe(false)
  expect(headers.get('x-ratelimit-limit')).toBe('2')
})

it.each([
  { outer: { 'retry-after': '1' }, inner: { 'Retry-After': '30' }, seconds: '30', ms: null, delay: 30000 },
  { outer: { 'retry-after-ms': '1500' }, inner: { 'Retry-After': '30' }, seconds: '30', ms: null, delay: 30000 },
  {
    outer: { 'retry-after': '2' },
    inner: { 'Retry-After': '-1', 'retry-after-ms': ' ' },
    seconds: '2',
    ms: null,
    delay: 2000
  },
  { outer: {}, inner: { 'Retry-After': '30', 'Retry-After-Ms': 1500 }, seconds: '30', ms: '1500', delay: 1500 }
])(
  'passes the most specific WebSocket rate limit advice to the retry policy ($outer, $inner)',
  async ({ outer, inner, seconds, ms, delay }) => {
    reply = (s) =>
      s.send(
        JSON.stringify({
          type: 'error',
          status: 429,
          headers: { ...outer, 'bad name': 'skip' },
          response: { headers: { 'x-ratelimit-limit': [10] } },
          error: { message: 'slow down', headers: { ...inner, 'content-type': 'text/plain' } }
        })
      )
    const response = await send()
    expect(response.headers.get('retry-after')).toBe(seconds)
    expect(response.headers.get('retry-after-ms')).toBe(ms)
    expect(response.headers.get('x-ratelimit-limit')).toBe('10')
    expect(response.headers.get('content-type')).toContain('application/json')
    const model = createOpenAI({ baseURL: new URL(url).origin, apiKey: 'placeholder', fetch: request }).responses(
      'gpt-6.3-astra'
    )
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: { enabled: true, maxAttempts: 1, backoffEnabled: false, fallbackModelIds: [] }
    })!
    const schedule = globalThis.setTimeout
    const timers = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((fn, timeout, ...args) =>
        schedule(fn, timeout === delay ? 0 : timeout, ...args)) as typeof setTimeout)
    try {
      await expect(
        wrap(model).doStream({
          headers: { 'session-id': 'topic' },
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
        })
      ).rejects.toMatchObject({
        lastError: { statusCode: 429, responseHeaders: { 'retry-after': seconds } }
      })
      expect(timers.mock.calls.map((call) => call[1])).toContain(delay)
      expect(frames).toHaveLength(3)
    } finally {
      timers.mockRestore()
    }
  }
)

it('gives the first event a full 15 seconds after a slow proxy lookup', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    vi.mocked(session.defaultSession.resolveProxy).mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve('DIRECT'), 4_000))
    )
    const written = Promise.withResolvers<void>()
    reply = () => written.resolve()
    const pending = send()
    await vi.advanceTimersByTimeAsync(4_000)
    await written.promise
    await vi.advanceTimersByTimeAsync(14_999)
    expect(http).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await (await pending).text()).toBe('http')
  } finally {
    vi.useRealTimers()
  }
})

it('bounds proxy resolution and retries WebSocket after cooldown', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    vi.mocked(session.defaultSession.resolveProxy).mockImplementationOnce(() => new Promise(() => {}))
    const pending = send()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(await (await pending).text()).toBe('http')
    await vi.advanceTimersByTimeAsync(300_000)
    await send()
    expect(handshakes).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(300_000)
  } finally {
    vi.useRealTimers()
  }
  await vi.waitFor(() => expect(server.clients.size).toBe(0))
})

it.each(['DIRECT', 'PROXY'])('honors Chromium %s with a different global Node proxy', async (route) => {
  const backend = new NodeProxyBackend()
  const globalHit = vi.fn()
  const alternateHit = vi.fn()
  const globalProxy = createServer()
  const alternate = createServer()
  for (const [listener, hit] of [
    [globalProxy, globalHit],
    [alternate, alternateHit]
  ] as const) {
    const deny = (req: IncomingMessage, socket: Duplex) => {
      hit(req.url)
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n')
    }
    listener.on('upgrade', deny).on('connect', deny)
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
  }
  const address = (listener: typeof globalProxy) => '127.0.0.1:' + (listener.address() as { port: number }).port
  const proxyUrl = 'http://' + address(globalProxy)
  try {
    await backend.configure(
      proxyUrl,
      normalizeProxyEndpoint(proxyUrl),
      ['<-loopback>', 'ws://' + new URL(url).host],
      () => {}
    )
    if (route === 'PROXY')
      vi.mocked(session.defaultSession.resolveProxy).mockResolvedValue('PROXY ' + address(alternate))
    const body = await (await send()).text()
    expect(globalHit).not.toHaveBeenCalled()
    if (route === 'DIRECT') expect(body).toContain('response.completed')
    else {
      expect(alternateHit).toHaveBeenCalledWith(new URL(url).host)
      expect(body).toBe('http')
    }
  } finally {
    await backend.configure(undefined, null, [], () => {})
    globalProxy.close()
    alternate.close()
  }
})

it('resolves the WebSocket scheme for PAC', async () => {
  await send()
  expect(session.defaultSession.resolveProxy).toHaveBeenCalledWith(url.replace('http:', 'ws:'))
})

it('abandons a direct socket when PAC now requires a proxy', async () => {
  await send()
  const denied = createServer()
  const connect = vi.fn()
  denied.on('connect', (req, socket) => {
    connect(req.url)
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n')
  })
  denied.listen(0, '127.0.0.1')
  await once(denied, 'listening')
  try {
    vi.mocked(session.defaultSession.resolveProxy).mockResolvedValue(
      'PROXY 127.0.0.1:' + (denied.address() as { port: number }).port
    )
    expect(await (await send()).text()).toBe('http')
    expect(connect).toHaveBeenCalledWith(new URL(url).host)
    expect(frames).toHaveLength(1)
    vi.mocked(session.defaultSession.resolveProxy).mockResolvedValue('DIRECT')
    expect(await (await send()).text()).toContain('response.completed')
    expect(handshakes).toHaveLength(2)
  } finally {
    denied.close()
  }
})

it('resends the full request with sticky headers to HTTP SSE when upgrade is unavailable', async () => {
  const endpoint = createServer((req, res) => {
    let body = ''
    req
      .setEncoding('utf8')
      .on('data', (chunk) => {
        body += chunk
      })
      .on('end', () => {
        res.setHeader('content-type', 'text/event-stream')
        res.end(
          'data: ' +
            JSON.stringify({
              session: req.headers['session-id'],
              id: req.headers['x-client-request-id'],
              body: JSON.parse(body)
            }) +
            '\n\n'
        )
      })
  })
  endpoint.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n'))
  endpoint.listen(0, '127.0.0.1')
  await once(endpoint, 'listening')
  try {
    url = 'http://127.0.0.1:' + (endpoint.address() as { port: number }).port + '/responses'
    http.mockImplementation((input, init) => fetch(input, init))
    const response = await send()
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(JSON.parse((await response.text()).slice(6))).toMatchObject({
      session: 'thread',
      id: 'thread',
      body: { store: false, stream: true, prompt_cache_key: 'thread', input: ['hello'] }
    })
  } finally {
    endpoint.close()
  }
})

it('aborts without replay while waiting for the first event', async () => {
  const controller = new AbortController()
  reply = () => controller.abort()
  await expect(send('thread', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await vi.waitFor(() => expect(server.clients.size).toBe(0))
  expect(http).not.toHaveBeenCalled()
})
