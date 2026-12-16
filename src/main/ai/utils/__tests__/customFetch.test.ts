import { net, session } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  beginProviderExchangeAttempt,
  applyHttpTrace,
  finishProviderExchangeAttempt,
  readFailedHttpTrace
} from '../../observability'
import { clearHttpTracePayloads } from '../../observability/httpTracePayloads'
import {
  CUSTOM_FETCH_FINAL_URL_SLOT,
  customFetch,
  type CustomFetchFinalUrlSlot,
  HTTP_TRACE_FINAL_BODY_SLOT,
  type HttpTraceFinalBodySlot,
  installProviderUserAgentInterceptor
} from '../customFetch'

const SENTINEL_HEADER = 'x-cherry-studio-user-agent'

describe('customFetch', () => {
  beforeEach(() => {
    vi.mocked(net.fetch).mockReset()
  })

  afterEach(clearHttpTracePayloads)

  it.each([false, true])('records the final URL without replacing the response (redirected=%s)', async (redirected) => {
    const target = 'https://api.test/v1/models'
    const finalUrl = redirected ? 'https://api.test/other/v1/models' : target
    const response = new Response('ok')
    if (redirected) vi.mocked(net.fetch).mockResolvedValueOnce(Response.redirect(finalUrl, 302))
    vi.mocked(net.fetch).mockResolvedValueOnce(response)
    const slot: CustomFetchFinalUrlSlot = {}
    const init = { method: 'GET', [CUSTOM_FETCH_FINAL_URL_SLOT]: slot }

    expect(await customFetch(target, init)).toBe(response)
    expect(response.url).toBe('')
    expect(slot).toEqual({ finalUrl, redirected })
  })

  it('delegates to net.fetch so the request uses the proxy-aware network stack', async () => {
    const response = new Response('ok')
    vi.mocked(net.fetch).mockResolvedValue(response)

    const init: RequestInit = { method: 'POST', body: '{}' }
    const result = await customFetch('https://api.test/v1/chat', init)

    expect(net.fetch).toHaveBeenCalledWith('https://api.test/v1/chat', { ...init, redirect: 'manual' })
    expect(result).toBe(response)
  })

  it('associates final provider payloads with the failed execution across parallel turns', async () => {
    const settings = () => ({
      fetch: ((input, init) => {
        const body = JSON.parse(String(init?.body))
        return customFetch(input, { ...init, body: JSON.stringify({ ...body, transformed: true }) })
      }) as typeof fetch
    })
    vi.mocked(net.fetch).mockImplementation(async (_input, init) => {
      const { marker } = JSON.parse(String(init?.body))
      return new Response(`data: ${JSON.stringify({ marker, access_token: 'private' })}\n\n`)
    })
    const topicId = 'parallel-topic'
    const failed = beginProviderExchangeAttempt(topicId, 'failed', 1)
    const successful = beginProviderExchangeAttempt(topicId, 'successful', 2)
    const failedFetch = settings()
    const successfulFetch = settings()
    applyHttpTrace(failedFetch, { topicId, attempt: failed })
    applyHttpTrace(successfulFetch, { topicId, attempt: successful })

    const [failedText, successfulText] = await Promise.all(
      [failedFetch, successfulFetch].map(async (settings, marker) => {
        const response = await settings.fetch('https://api.test/v1/chat', {
          method: 'POST',
          body: JSON.stringify({ marker, max_tokens: 100 })
        })
        return response.text()
      })
    )
    expect(failedText).toContain('"marker":0')
    expect(successfulText).toContain('"marker":1')
    expect(readFailedHttpTrace(topicId, 'failed', failed.reference)).toBeUndefined()
    finishProviderExchangeAttempt(failed, true)
    finishProviderExchangeAttempt(successful, false)

    expect(readFailedHttpTrace(topicId, 'successful', successful.reference)).toBeUndefined()
    expect(readFailedHttpTrace('other-topic', 'failed', failed.reference)).toBeUndefined()
    expect(readFailedHttpTrace(topicId, 'failed', failed.reference)).toEqual({
      spans: [
        {
          traceId: expect.any(String),
          id: expect.any(String),
          name: 'http.request',
          statusCode: 200,
          request: { status: 'complete', body: '{"marker":0,"max_tokens":100,"transformed":true}' },
          response: { status: 'complete', body: 'data: {"marker":0,"access_token":"<redacted>"}\n\n' }
        }
      ]
    })
  })

  it.each([
    [
      'CR-only SSE',
      'event: error\rdata: {"error":{"message":"failed","access_token":"private","max_tokens":100}}\r\r',
      'event: error\ndata: {"error":{"message":"failed","access_token":"<redacted>","max_tokens":100}}\n\n'
    ],
    [
      'CRLF SSE',
      'event: error\r\ndata: {"access_token":"private","max_tokens":100}\r\ndata: {broken\r\n\r\n',
      'event: error\ndata: <omitted incomplete or non-JSON event>\n\n'
    ],
    [
      'LF multiline SSE with blank-line reset',
      'data: {"error":{"access_token":\n' +
        ': keepalive\n' +
        'data: "private"\n' +
        'data: }}\n\n' +
        'data: {"access_token":"private2","ok":true}\n\n',
      ': keepalive\n' +
        'data: {"error":{"access_token":"<redacted>"}}\n\n' +
        'data: {"access_token":"<redacted>","ok":true}\n\n'
    ],
    [
      'CRLF valid fragment before unparseable multiline fragment and plain JSON string event',
      'data: {"access_token":"private"}\r\n' +
        'data: {"secret":\r\n' +
        'data: "private2"\r\n' +
        'data: }\r\n\r\n' +
        'data: "hello"\r\n\r\n',
      'data: <omitted incomplete or non-JSON event>\n\ndata: "hello"\n\n'
    ],
    [
      'LF BOM-prefixed multiline SSE',
      '\uFEFFdata: {"error":{"message":"failed","access_token":\n' + 'data: "TOKENVALUE_ABC123"\n' + 'data: }}\n\n',
      'data: {"error":{"message":"failed","access_token":"<redacted>"}}\n\n'
    ],
    [
      'LF BOM-prefixed single-field SSE',
      '\uFEFFdata: {"access_token":"private"}\n\n',
      'data: {"access_token":"<redacted>"}\n\n'
    ],
    [
      'CRLF unprefixed sensitive key before a standalone JSON value',
      '  "access_token":\r\ndata: "private"\r\n\r\ndata: "hello"\r\n\r\n',
      'data: <omitted incomplete or non-JSON event>\n\ndata: "hello"\n\n'
    ],
    [
      'LF untrusted metadata and an unterminated multiline sensitive container',
      'id: private\n' +
        ': keepalive private\n' +
        'event: private\n' +
        'retry: 1234\n' +
        'data: {"ok":true}\n\n' +
        'data: {"env":\n' +
        ': keepalive\n' +
        'data: {"URL":"private"}\n' +
        'data: }',
      'data: {"ok":true}\n\n: keepalive\ndata: {"env":"<redacted>"}'
    ],
    [
      'LF split inside a JSON string and incomplete final event',
      'data: {"access_token":"pri\n' + 'data: vate"}\n\n' + 'data: 7\n\n' + 'data: {"secret":\n' + 'data: "private"',
      'data: <omitted incomplete or non-JSON event>\n\n' +
        'data: 7\n\n' +
        'data: <omitted incomplete or non-JSON event>'
    ]
  ])('redacts %s failed HTTP trace payloads across line endings', async (name, rawBody, expectedBody) => {
    vi.mocked(net.fetch).mockResolvedValue(new Response(rawBody))
    const attempt = beginProviderExchangeAttempt('sse-eol-topic', name, 1)
    const settings = { fetch: customFetch }
    applyHttpTrace(settings, { topicId: 'sse-eol-topic', attempt })

    const response = await settings.fetch('https://api.test/v1/chat', { method: 'POST', body: '{}' })
    expect(Buffer.from(await response.arrayBuffer()).toString('utf8')).toBe(rawBody)
    finishProviderExchangeAttempt(attempt, true)

    expect(readFailedHttpTrace('sse-eol-topic', name, attempt.reference)?.spans[0]?.response).toEqual({
      status: 'complete',
      body: expectedBody
    })
  })

  it('keeps an interrupted response partial and forwards cancellation to the provider stream', async () => {
    const chunk = new TextEncoder().encode('data: {"delta":"received"}\n\n')
    let cancelled = false
    vi.mocked(net.fetch).mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(chunk)
          },
          cancel() {
            cancelled = true
          }
        })
      )
    )
    const attempt = beginProviderExchangeAttempt('partial-topic', 'failed', 1)
    const settings = { fetch: customFetch }
    applyHttpTrace(settings, { topicId: 'partial-topic', attempt })
    const response = await settings.fetch('https://api.test/v1/chat', { method: 'POST', body: '{}' })
    const reader = response.body!.getReader()
    expect((await reader.read()).value).toEqual(chunk)
    await reader.cancel()
    expect(cancelled).toBe(true)
    finishProviderExchangeAttempt(attempt, true)
    expect(readFailedHttpTrace('partial-topic', 'failed', attempt.reference)?.spans[0]?.response).toEqual({
      status: 'partial',
      body: 'data: {"delta":"received"}\n\n'
    })
  })

  it('retains all exchanges in a failed turn and captures large request and response bodies in full', async () => {
    const full = 'x'.repeat(96 * 1024)
    const topicId = 'long-turn'
    const attempt = beginProviderExchangeAttempt(topicId, 'failed', 1)
    const settings = { fetch: customFetch }
    applyHttpTrace(settings, { topicId, attempt })

    for (let index = 0; index < 9; index++) {
      const responseBody = index === 0 ? full : String(index)
      vi.mocked(net.fetch).mockResolvedValueOnce(new Response(responseBody))
      const response = await settings.fetch('https://api.test/v1/chat', {
        method: 'POST',
        body: JSON.stringify({ prompt: responseBody })
      })
      expect(await response.text()).toBe(responseBody)
    }
    finishProviderExchangeAttempt(attempt, true)

    const spans = readFailedHttpTrace(topicId, 'failed', attempt.reference)?.spans
    expect(spans).toHaveLength(9)
    expect(spans?.[0].request).toEqual({ status: 'complete', body: JSON.stringify({ prompt: full }) })
    expect(spans?.[0].response).toEqual({ status: 'complete', body: full })
  })

  it('retains earlier failures across later requests and time while discarding a retried execution', async () => {
    vi.useFakeTimers()
    try {
      const topicId = 'retention-topic'
      const references = new Map<string, string>()
      for (const messageId of ['older', 'retried', ...Array.from({ length: 17 }, (_, index) => `later-${index}`)]) {
        vi.mocked(net.fetch).mockResolvedValue(new Response('{"error":"fixture"}', { status: 400 }))
        const attempt = beginProviderExchangeAttempt(topicId, messageId, 1)
        references.set(messageId, attempt.reference)
        const settings = { fetch: customFetch }
        applyHttpTrace(settings, { topicId, attempt })
        await (await settings.fetch('https://api.test/v1/chat', { method: 'POST', body: '{}' })).text()
        finishProviderExchangeAttempt(attempt, true)
      }

      const retry = beginProviderExchangeAttempt(topicId, 'retried', 2)
      expect(readFailedHttpTrace(topicId, 'retried', references.get('retried')!)).toBeUndefined()
      finishProviderExchangeAttempt(retry, false)
      expect(readFailedHttpTrace(topicId, 'older', references.get('older')!)?.spans[0]?.statusCode).toBe(400)
      vi.advanceTimersByTime(48 * 60 * 60 * 1000)
      expect(readFailedHttpTrace(topicId, 'older', references.get('older')!)?.spans[0]?.statusCode).toBe(400)
      clearHttpTracePayloads()
      expect(readFailedHttpTrace(topicId, 'older', references.get('older')!)).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('converts a URL input to a string, which net.fetch requires', async () => {
    vi.mocked(net.fetch).mockResolvedValue(new Response())

    await customFetch(new URL('https://api.test/v1/models'))

    expect(net.fetch).toHaveBeenCalledWith('https://api.test/v1/models', { redirect: 'manual' })
  })

  it('passes a Request input through unchanged', async () => {
    vi.mocked(net.fetch).mockResolvedValue(new Response())
    const request = new Request('https://api.test/v1/ping')

    await customFetch(request)

    expect(net.fetch).toHaveBeenCalledWith(request, undefined)
  })

  it('smuggles a custom User-Agent into the sentinel header so Chromium cannot drop it', async () => {
    vi.mocked(net.fetch).mockResolvedValue(new Response())

    await customFetch('https://api.test/v1/chat', {
      method: 'POST',
      headers: { 'User-Agent': 'MyAgent/1.0', Authorization: 'Bearer k' }
    })

    const [, init] = vi.mocked(net.fetch).mock.calls[0]
    const headers = new Headers(init?.headers)
    // Original UA preserved on the sentinel; Authorization untouched.
    expect(headers.get(SENTINEL_HEADER)).toBe('MyAgent/1.0')
    expect(headers.get('Authorization')).toBe('Bearer k')
  })

  it('resolves the User-Agent override with case-insensitive last-writer-wins', async () => {
    vi.mocked(net.fetch).mockResolvedValue(new Response())

    // Mirrors Copilot's `{ ...COPILOT_DEFAULT_HEADERS, ...extraHeaders }`: a default
    // `User-Agent` plus a lowercase `user-agent` override from extraHeaders. A bare
    // `new Headers(...).get('user-agent')` would comma-join the two; the override wins.
    await customFetch('https://api.test/v1/chat', {
      headers: { 'User-Agent': 'GitHubCopilotChat/0.26.7', 'user-agent': 'MyAgent/1.0' }
    })

    const [, init] = vi.mocked(net.fetch).mock.calls[0]
    expect(new Headers(init?.headers).get(SENTINEL_HEADER)).toBe('MyAgent/1.0')
  })

  it('records the final on-wire body into the HTTP-trace slot when present', async () => {
    vi.mocked(net.fetch).mockResolvedValue(new Response())
    const slot: HttpTraceFinalBodySlot = {}
    const init: RequestInit & { [HTTP_TRACE_FINAL_BODY_SLOT]?: HttpTraceFinalBodySlot } = {
      method: 'POST',
      body: JSON.stringify({ tools: [{ type: 'web_extractor' }] }),
      [HTTP_TRACE_FINAL_BODY_SLOT]: slot
    }

    await customFetch('https://api.test/v1/responses', init)

    // The trace slot receives the exact body that goes onto the wire.
    expect(slot.body).toBe(JSON.stringify({ tools: [{ type: 'web_extractor' }] }))
  })

  it('does not add a User-Agent sentinel when none was provided', async () => {
    vi.mocked(net.fetch).mockResolvedValue(new Response())

    const init: RequestInit = { method: 'POST', headers: { Authorization: 'Bearer k' } }
    await customFetch('https://api.test/v1/chat', init)

    const [, forwardedInit] = vi.mocked(net.fetch).mock.calls[0]
    expect(new Headers(forwardedInit?.headers).has(SENTINEL_HEADER)).toBe(false)
  })

  it('preserves authentication across a same-host HTTP-to-HTTPS redirect', async () => {
    vi.mocked(net.fetch)
      .mockResolvedValueOnce(
        new Response(null, {
          status: 307,
          headers: { Location: 'https://api.test:443/v1/chat' }
        })
      )
      .mockResolvedValueOnce(new Response('ok'))

    const response = await customFetch('http://api.test:80/v1/chat', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret',
        'Content-Type': 'application/json',
        'X-Custom': 'custom'
      },
      body: '{"message":"hello"}'
    })

    expect(await response.text()).toBe('ok')
    expect(net.fetch).toHaveBeenCalledTimes(2)
    const [redirectUrl, redirectInit] = vi.mocked(net.fetch).mock.calls[1]
    const redirectHeaders = new Headers(redirectInit?.headers)
    expect(redirectUrl).toBe('https://api.test/v1/chat')
    expect(redirectInit).toMatchObject({ method: 'POST', redirect: 'manual' })
    expect(redirectInit?.body).toBe('{"message":"hello"}')
    expect(redirectHeaders.get('Authorization')).toBe('Bearer secret')
    expect(redirectHeaders.get('X-Custom')).toBe('custom')
  })

  it('strips authentication when a redirect changes host', async () => {
    vi.mocked(net.fetch)
      .mockResolvedValueOnce(
        new Response(null, {
          status: 307,
          headers: { Location: 'https://other.test/v1/chat' }
        })
      )
      .mockResolvedValueOnce(new Response('ok'))

    await customFetch('https://api.test/v1/chat', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret',
        'X-Api-Key': 'secret-key',
        'X-Custom': 'custom'
      },
      body: '{}'
    })

    const [, redirectInit] = vi.mocked(net.fetch).mock.calls[1]
    const redirectHeaders = new Headers(redirectInit?.headers)
    expect(redirectHeaders.get('Authorization')).toBeNull()
    expect(redirectHeaders.get('X-Api-Key')).toBeNull()
    expect(redirectHeaders.get('X-Custom')).toBe('custom')
  })

  it.each(['file:///etc/passwd', 'cherry-media://files/private'])(
    'rejects redirects to non-HTTP(S) protocol %s',
    async (location) => {
      vi.mocked(net.fetch).mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { Location: location }
        })
      )

      await expect(customFetch('https://api.test/v1/chat')).rejects.toThrow('unsupported redirect protocol')
      expect(net.fetch).toHaveBeenCalledTimes(1)
    }
  )

  it('allows 20 redirects before fetching the successful destination', async () => {
    let requestCount = 0
    vi.mocked(net.fetch).mockImplementation(async () => {
      requestCount++
      return requestCount <= 20
        ? new Response(null, { status: 302, headers: { Location: `/hop-${requestCount}` } })
        : new Response('ok')
    })

    const response = await customFetch('https://api.test/start')

    expect(await response.text()).toBe('ok')
    expect(net.fetch).toHaveBeenCalledTimes(21)
  })

  it('rejects when the successful destination would require a 21st redirect', async () => {
    vi.mocked(net.fetch).mockResolvedValue(new Response(null, { status: 302, headers: { Location: '/next' } }))

    await expect(customFetch('https://api.test/start')).rejects.toThrow('too many redirects')
    expect(net.fetch).toHaveBeenCalledTimes(21)
  })

  it.each([
    { method: 'POST', status: 302 },
    { method: 'PUT', status: 303 }
  ])('switches $method to GET without content headers for $status', async ({ method, status }) => {
    vi.mocked(net.fetch)
      .mockResolvedValueOnce(
        new Response(null, {
          status,
          headers: { Location: '/result' }
        })
      )
      .mockResolvedValueOnce(new Response('ok'))

    const slot: HttpTraceFinalBodySlot = {}
    const init: RequestInit & { [HTTP_TRACE_FINAL_BODY_SLOT]?: HttpTraceFinalBodySlot } = {
      method,
      headers: {
        Authorization: 'Bearer secret',
        'Content-Encoding': 'gzip',
        'Content-Type': 'application/json'
      },
      body: '{}',
      [HTTP_TRACE_FINAL_BODY_SLOT]: slot
    }
    await customFetch('https://api.test/v1/chat', init)

    const [redirectUrl, redirectInit] = vi.mocked(net.fetch).mock.calls[1]
    const redirectHeaders = new Headers(redirectInit?.headers)
    expect(redirectUrl).toBe('https://api.test/result')
    expect(redirectInit?.method).toBe('GET')
    expect(redirectInit?.body).toBeUndefined()
    expect(redirectHeaders.get('Authorization')).toBe('Bearer secret')
    expect([...redirectHeaders.keys()].some((key) => key.startsWith('content-'))).toBe(false)
    expect(slot.body).toBeNull()
  })
})

describe('installProviderUserAgentInterceptor', () => {
  beforeEach(() => {
    vi.mocked(session.defaultSession.webRequest.onBeforeSendHeaders).mockReset()
  })

  /** Register the interceptor and return the handler Electron would invoke per request. */
  function captureHandler() {
    installProviderUserAgentInterceptor()
    return vi.mocked(session.defaultSession.webRequest.onBeforeSendHeaders).mock.calls[0][0] as (
      details: { requestHeaders: Record<string, string> },
      callback: (response: { requestHeaders?: Record<string, string> }) => void
    ) => void
  }

  it('restores the smuggled User-Agent and drops the sentinel + Chromium default UA', () => {
    const handler = captureHandler()
    const callback = vi.fn()

    handler(
      {
        requestHeaders: {
          'User-Agent': 'Chrome/Electron-default',
          'X-Cherry-Studio-User-Agent': 'MyAgent/1.0',
          Authorization: 'Bearer k'
        }
      },
      callback
    )

    expect(callback).toHaveBeenCalledWith({
      requestHeaders: { Authorization: 'Bearer k', 'User-Agent': 'MyAgent/1.0' }
    })
  })

  it('passes requests without the sentinel through unchanged', () => {
    const handler = captureHandler()
    const callback = vi.fn()
    const requestHeaders = { 'User-Agent': 'Chrome/Electron-default', Authorization: 'Bearer k' }

    handler({ requestHeaders }, callback)

    expect(callback).toHaveBeenCalledWith({ requestHeaders })
  })

  it('returns a disposer that clears the interceptor', () => {
    const dispose = installProviderUserAgentInterceptor()
    dispose()

    expect(session.defaultSession.webRequest.onBeforeSendHeaders).toHaveBeenLastCalledWith(null)
  })
})
