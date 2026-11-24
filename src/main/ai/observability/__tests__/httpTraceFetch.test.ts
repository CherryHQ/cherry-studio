import { setImmediate } from 'node:timers/promises'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

import type { Attributes, AttributeValue, Span, Tracer } from '@opentelemetry/api'
import { SpanStatusCode } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { describe, expect, it, vi } from 'vitest'

import { HTTP_TRACE_FINAL_BODY_SLOT, type HttpTraceFinalBodySlot } from '../../utils/customFetch'
import { createHttpTraceFetch } from '../httpTraceFetch'

setFlagsFromString('--expose_gc')
const collectGarbage = runInNewContext('gc') as () => void

async function retainedHeap(): Promise<number> {
  await setImmediate()
  collectGarbage()
  await setImmediate()
  collectGarbage()
  return process.memoryUsage().heapUsed
}

/** A fake tracer that records the single span's attributes, status, and end. */
function fakeTracer() {
  const attributes: Attributes = {}
  const state = { ended: false, status: undefined as { code: SpanStatusCode; message?: string } | undefined }
  const span = {
    setAttribute: (key: string, value: AttributeValue) => {
      attributes[key] = value
    },
    setStatus: (status: { code: SpanStatusCode; message?: string }) => {
      state.status = status
    },
    recordException: vi.fn(),
    end: () => {
      state.ended = true
    }
  } as unknown as Span
  const tracer = { startSpan: () => span } as unknown as Tracer
  return { tracer, attributes, state, span }
}

function recordedTracer() {
  const exporter = new InMemorySpanExporter()
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })

  return { exporter, provider, tracer: provider.getTracer('http-trace-test') }
}

describe('createHttpTraceFetch', () => {
  it('releases sent request bodies while diagnostic response streams remain open', async () => {
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = []
    const responses: Response[] = []
    const before = await retainedHeap()
    try {
      for (let index = 0; index < 20; index++) {
        const { tracer } = fakeTracer()
        const fetch = createHttpTraceFetch(
          async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controllers.push(controller)
                }
              })
            ),
          { tracer, maxBodyBytes: 32 * 1024 }
        )
        responses.push(
          await fetch('https://api.example.com', {
            method: 'POST',
            body: JSON.stringify({ index, content: '漢'.repeat(2 * 1024 * 1024) })
          })
        )
      }
      expect((await retainedHeap()) - before).toBeLessThan(16 * 1024 * 1024)
    } finally {
      controllers.forEach((controller) => controller.close())
      await Promise.all(responses.map((response) => response.text()))
    }
  })

  it.each([false, true])('releases backing request strings (already bounded: %s)', async (alreadyBounded) => {
    const previews: unknown[] = []
    const before = await retainedHeap()
    for (let index = 0; index < 20; index++) {
      const { tracer, attributes } = fakeTracer()
      const fetch = createHttpTraceFetch(async () => new Response(null, { status: 204 }), {
        tracer,
        maxBodyBytes: 32 * 1024
      })
      const body = JSON.stringify({ index, content: '漢'.repeat(2 * 1024 * 1024) })
      await fetch('https://api.example.com', {
        method: 'POST',
        body: alreadyBounded ? body.slice(0, 16 * 1024) : body
      })
      previews.push(attributes.inputs)
    }

    const retained = (await retainedHeap()) - before
    expect(previews).toHaveLength(20)
    expect(previews.every((preview) => typeof preview === 'string' && preview.length < 33 * 1024)).toBe(true)
    expect(retained).toBeLessThan(16 * 1024 * 1024)
  })

  it('records a structured numeric exception without replacing the original rejection', async () => {
    const { exporter, provider, tracer } = recordedTracer()
    const reason = { code: 17, name: 'ProviderFailure', message: 'request failed', stack: 'original stack' }
    const fetch = createHttpTraceFetch(async () => Promise.reject(reason), { tracer })

    try {
      await expect(fetch('https://provider.test', {})).rejects.toBe(reason)
      await provider.forceFlush()
      const [span] = exporter.getFinishedSpans()

      expect(span.status).toEqual({ code: SpanStatusCode.ERROR, message: 'request failed' })
      expect(span.events).toEqual([
        expect.objectContaining({
          name: 'exception',
          attributes: {
            'exception.type': '17',
            'exception.message': 'request failed',
            'exception.stacktrace': 'original stack'
          }
        })
      ])
    } finally {
      await provider.shutdown()
    }
  })

  it('keeps readable exception fields when another getter throws, without coercing private data', async () => {
    const { exporter, provider, tracer } = recordedTracer()
    let coercions = 0
    const reason = {
      get code() {
        throw new Error('unreadable code')
      },
      name: 'ProviderFailure',
      message: 'request failed',
      stack: 'original stack',
      privateData: 'do-not-capture',
      toString() {
        coercions += 1
        return 'do-not-capture'
      }
    }
    const fetch = createHttpTraceFetch(async () => Promise.reject(reason), { tracer })

    try {
      await expect(fetch('https://provider.test', {})).rejects.toBe(reason)
      await provider.forceFlush()
      const [span] = exporter.getFinishedSpans()

      expect(span.status).toEqual({ code: SpanStatusCode.ERROR, message: 'request failed' })
      expect(span.events[0]?.attributes).toEqual({
        'exception.type': 'ProviderFailure',
        'exception.message': 'request failed',
        'exception.stacktrace': 'original stack'
      })
      expect(JSON.stringify({ attributes: span.attributes, events: span.events })).not.toContain('do-not-capture')
      expect(coercions).toBe(0)
    } finally {
      await provider.shutdown()
    }
  })

  it('records a string rejection without requiring an Error instance', async () => {
    const { exporter, provider, tracer } = recordedTracer()
    const fetch = createHttpTraceFetch(async () => Promise.reject('network down'), { tracer })

    try {
      await expect(fetch('https://provider.test', {})).rejects.toBe('network down')
      await provider.forceFlush()
      const [span] = exporter.getFinishedSpans()

      expect(span.status).toEqual({ code: SpanStatusCode.ERROR, message: 'network down' })
      expect(span.events[0]?.attributes).toEqual({ 'exception.message': 'network down' })
    } finally {
      await provider.shutdown()
    }
  })

  it.each([undefined, null, false, 0, ''])(
    'records a failed response stream even when its reason is %j',
    async (reason) => {
      const { exporter, provider, tracer } = recordedTracer()
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(reason)
        }
      })
      const fetch = createHttpTraceFetch(async () => new Response(body), { tracer })

      try {
        const response = await fetch('https://provider.test', {})
        await expect(response.text()).rejects.toBe(reason)
        await vi.waitFor(() => expect(exporter.getFinishedSpans()).toHaveLength(1))

        expect(exporter.getFinishedSpans()[0].status.code).toBe(SpanStatusCode.ERROR)
      } finally {
        await provider.shutdown()
      }
    }
  )

  it('uses the original fetch with the same frozen request options', async () => {
    const { tracer, state } = fakeTracer()
    const init = Object.freeze({ method: 'POST', body: '{}' })
    const original = new Response('wire response')
    let calls = 0
    const fetch = createHttpTraceFetch(
      async (_input, actualInit) => {
        calls += 1
        expect(actualInit).toBe(init)
        return original
      },
      { tracer }
    )

    expect(await fetch('https://provider.test', init)).toBe(original)
    expect(await original.text()).toBe('wire response')
    expect(calls).toBe(1)
    expect(state.ended).toBe(true)
  })

  it('keeps the request rejection when exception recording fails', async () => {
    const { tracer, state, span } = fakeTracer()
    span.recordException = () => {
      throw new Error('tracing failed')
    }
    const reason = new Error('network down')
    const fetch = createHttpTraceFetch(async () => Promise.reject(reason), { tracer })

    await expect(fetch('https://provider.test', {})).rejects.toBe(reason)
    expect(state.status?.code).toBe(SpanStatusCode.ERROR)
    expect(state.ended).toBe(true)
  })

  it('returns the untouched response when response metadata capture fails', async () => {
    const { tracer, state, span } = fakeTracer()
    const setAttribute = span.setAttribute
    span.setAttribute = (key, value) => {
      if (key === 'http.status') throw new Error('tracing failed')
      return setAttribute(key, value)
    }
    const original = new Response('wire response')
    const fetch = createHttpTraceFetch(async () => original, { tracer })

    expect(await fetch('https://provider.test', {})).toBe(original)
    expect(await original.text()).toBe('wire response')
    expect(state.ended).toBe(true)
    expect(state.status).toBeUndefined()
  })

  it('uses the original fetch when the tracer cannot start a span', async () => {
    const { tracer } = fakeTracer()
    tracer.startSpan = () => {
      throw new Error('tracer unavailable')
    }
    const original = new Response('wire response')
    const fetch = createHttpTraceFetch(async () => original, { tracer })

    expect(await fetch('https://provider.test', {})).toBe(original)
    expect(await original.text()).toBe('wire response')
  })

  it.each([
    ['plain object', { ['__proto__']: 'visible', Authorization: 'Bearer private' }],
    [
      'Headers instance',
      new Headers([
        ['__proto__', 'visible'],
        ['Authorization', 'Bearer private']
      ])
    ],
    [
      'tuple-array init',
      [
        ['__proto__', 'visible'],
        ['Authorization', 'Bearer private']
      ]
    ]
  ] satisfies [string, HeadersInit][])(
    'retains own reserved header names while redacting credentials (%s)',
    async (_label, headers) => {
      const { tracer, attributes } = fakeTracer()
      const f = createHttpTraceFetch(async () => new Response(null, { status: 204 }), { tracer })

      await f('https://api.example.com', { headers })

      const recorded = JSON.parse(attributes['http.request.headers'] as string)
      expect(Object.hasOwn(recorded, '__proto__')).toBe(true)
      expect(recorded.__proto__).toBe('visible')
      expect(JSON.stringify(recorded)).not.toContain('private')
    }
  )

  it.each([
    [' { "stream": true } ', '{"stream":true}'],
    ['"prompt"', 'prompt'],
    ['true', 'true'],
    ['null', 'null'],
    [' [1, 2] ', '[1,2]'],
    ['plain text', 'plain text']
  ])('captures %s as a string attribute without changing the outgoing body', async (body, captured) => {
    const { tracer, attributes } = fakeTracer()
    const f = createHttpTraceFetch(
      async (_input, init) => {
        expect(init?.body).toBe(body)
        return new Response(null, { status: 204 })
      },
      { tracer }
    )
    await f('https://api.example.com', { method: 'POST', body })
    expect(attributes.inputs).toBe(captured)
  })

  it('records url/method/status + redacted headers as dedicated attributes, body-only inputs/outputs', async () => {
    const { tracer, attributes, state } = fakeTracer()
    const innerFetch = vi.fn(
      async () =>
        new Response('{"choices":[{"text":"hi"}]}', {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json', 'set-cookie': 'session=secret' }
        })
    )

    const f = createHttpTraceFetch(innerFetch, { topicId: 't1', modelName: 'gpt-x', tracer })
    const res = await f('https://api.example.com/v1/chat', {
      method: 'POST',
      headers: { authorization: 'Bearer sk-secret', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-x', messages: [{ role: 'user', content: 'hello' }] })
    })

    // The SDK's copy of the body is the FULL, untruncated stream — tee must not corrupt it.
    expect(await res.text()).toBe('{"choices":[{"text":"hi"}]}')
    await vi.waitFor(() => expect(state.ended).toBe(true))

    expect(attributes['trace.topicId']).toBe('t1')
    expect(attributes['trace.modelName']).toBe('gpt-x')
    expect(attributes.tags).toBe('HTTP')
    expect(attributes['http.method']).toBe('POST')
    expect(attributes['http.url']).toBe('https://api.example.com/v1/chat')
    expect(attributes['http.status']).toBe(200)
    expect(attributes['http.statusText']).toBe('OK')

    // Headers live on their own attributes (their own tabs), redacted.
    const requestHeaders = JSON.parse(attributes['http.request.headers'] as string)
    expect(requestHeaders.authorization).toBe('<redacted>')
    expect(requestHeaders['content-type']).toBe('application/json')
    const responseHeaders = JSON.parse(attributes['http.response.headers'] as string)
    expect(responseHeaders['set-cookie']).toBe('<redacted>')

    // inputs/outputs carry the body only — no url/method/headers wrapper.
    expect(JSON.parse(attributes.inputs as string)).toEqual({
      model: 'gpt-x',
      messages: [{ role: 'user', content: 'hello' }]
    })
    expect(attributes.outputs).toBe('{"choices":[{"text":"hi"}]}')
  })

  it('overwrites inputs with the final body when the inner fetch rewrites it via the trace slot', async () => {
    const { tracer, attributes, state } = fakeTracer()
    // Simulates a provider transform wrapper (e.g. DashScope web_extractor) that
    // rewrites the serialized body before delegating to customFetch, which records
    // the final body into the trace slot for the span to correct itself.
    const innerFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const slot = (init as { [HTTP_TRACE_FINAL_BODY_SLOT]?: HttpTraceFinalBodySlot } | undefined)?.[
        HTTP_TRACE_FINAL_BODY_SLOT
      ]
      if (slot) slot.body = JSON.stringify({ tools: [{ type: 'web_search' }, { type: 'web_extractor' }] })
      return new Response('{"ok":true}', { status: 200 })
    })

    const f = createHttpTraceFetch(innerFetch, { topicId: 't1', tracer })
    await f('https://api.example.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ tools: [{ type: 'web_search' }] })
    })
    await vi.waitFor(() => expect(state.ended).toBe(true))

    // The span's recorded request body is the post-transform body, not the
    // pre-transform one the trace wrapper received.
    expect(JSON.parse(attributes.inputs as string)).toEqual({
      tools: [{ type: 'web_search' }, { type: 'web_extractor' }]
    })
  })

  it('clears inputs when the inner fetch drops the request body', async () => {
    const { tracer, attributes, state } = fakeTracer()
    const innerFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const slot = (init as { [HTTP_TRACE_FINAL_BODY_SLOT]?: HttpTraceFinalBodySlot } | undefined)?.[
        HTTP_TRACE_FINAL_BODY_SLOT
      ]
      if (slot) slot.body = null
      return new Response(null, { status: 204 })
    })

    const f = createHttpTraceFetch(innerFetch, { topicId: 't1', tracer })
    await f('https://api.example.com/v1/responses', { method: 'POST', body: '{"before":true}' })
    await vi.waitFor(() => expect(state.ended).toBe(true))

    expect(attributes.inputs).toBe('')
  })

  it('truncates a request body larger than maxBodyBytes', async () => {
    const { tracer, attributes, state } = fakeTracer()
    const innerFetch = vi.fn(async () => new Response(null, { status: 204 }))
    const big = 'x'.repeat(100)

    const f = createHttpTraceFetch(innerFetch, { topicId: 't1', tracer, maxBodyBytes: 10 })
    await f('https://api.example.com', { method: 'POST', body: big })
    await vi.waitFor(() => expect(state.ended).toBe(true))

    expect(attributes.inputs).toBe('xxxxxxxxxx…[truncated 90 chars]')
  })

  it('preserves UTF-16 code units when the capture limit splits a surrogate pair', async () => {
    const { tracer, attributes } = fakeTracer()
    const fetch = createHttpTraceFetch(async () => new Response(null, { status: 204 }), {
      tracer,
      maxBodyBytes: 10
    })
    await fetch('https://api.example.com', { method: 'POST', body: '123456789😀tail' })

    expect(attributes.inputs).toBe('123456789\ud83d…[truncated 5 chars]')
  })

  it('truncates a response body larger than maxBodyBytes while keeping the SDK copy whole', async () => {
    const { tracer, attributes, state } = fakeTracer()
    const big = 'y'.repeat(100)
    const innerFetch = vi.fn(async () => new Response(big, { status: 200 }))

    const f = createHttpTraceFetch(innerFetch, { topicId: 't1', tracer, maxBodyBytes: 10 })
    const res = await f('https://api.example.com', {})

    expect(await res.text()).toBe(big)
    await vi.waitFor(() => expect(state.ended).toBe(true))
    expect(attributes.outputs).toBe('yyyyyyyyyy…[truncated 90 chars]')
  })

  it('ends the span with an error status when the inner fetch rejects', async () => {
    const { tracer, state } = fakeTracer()
    const innerFetch = vi.fn(async () => {
      throw new Error('network down')
    })

    const f = createHttpTraceFetch(innerFetch, { topicId: 't1', tracer })
    await expect(f('https://api.example.com', {})).rejects.toThrow('network down')
    expect(state.ended).toBe(true)
    expect(state.status?.code).toBe(SpanStatusCode.ERROR)
    expect(state.status?.message).toBe('network down')
  })

  it('settles the span immediately for a body-less response', async () => {
    const { tracer, attributes, state } = fakeTracer()
    const innerFetch = vi.fn(async () => new Response(null, { status: 204, statusText: 'No Content' }))

    const f = createHttpTraceFetch(innerFetch, { topicId: 't1', tracer })
    await f('https://api.example.com', { method: 'GET' })

    expect(state.ended).toBe(true)
    expect(attributes['http.status']).toBe(204)
    expect(attributes['http.statusText']).toBe('No Content')
    expect(attributes.outputs).toBeUndefined()
  })

  // Real providers send `Authorization` capitalized, sometimes as a Headers instance or tuple init.
  // A future loss of `.toLowerCase()` in redaction must fail tests instead of writing API keys to disk.
  it.each([
    ['plain object, capitalized key', { Authorization: 'Bearer sk-secret', 'Content-Type': 'application/json' }],
    ['Headers instance', new Headers({ Authorization: 'Bearer sk-secret' })],
    ['tuple-array init', [['Authorization', 'Bearer sk-secret']] as [string, string][]]
  ])('redacts the Authorization header regardless of init form (%s)', async (_label, headers) => {
    const { tracer, attributes, state } = fakeTracer()
    const innerFetch = vi.fn(async () => new Response(null, { status: 204 }))

    const f = createHttpTraceFetch(innerFetch, { topicId: 't1', tracer })
    await f('https://api.example.com', { method: 'POST', headers: headers as HeadersInit, body: '{}' })
    await vi.waitFor(() => expect(state.ended).toBe(true))

    const requestHeaders = JSON.parse(attributes['http.request.headers'] as string)
    const authKey = Object.keys(requestHeaders).find((k) => k.toLowerCase() === 'authorization')!
    expect(requestHeaders[authKey]).toBe('<redacted>')
  })

  it('redacts sensitive query-string secrets from http.url', async () => {
    const { tracer, attributes, state } = fakeTracer()
    const innerFetch = vi.fn(async () => new Response(null, { status: 204 }))

    const f = createHttpTraceFetch(innerFetch, { topicId: 't1', tracer })
    await f('https://generativelanguage.googleapis.com/v1/models/gemini:generateContent?key=AIzaSECRET&alt=sse', {
      method: 'POST',
      body: '{}'
    })
    await vi.waitFor(() => expect(state.ended).toBe(true))

    const url = attributes['http.url'] as string
    expect(url).not.toContain('AIzaSECRET')
    const parsed = new URL(url)
    expect(parsed.searchParams.get('key')).toBe('<redacted>')
    expect(parsed.searchParams.get('alt')).toBe('sse')
  })

  it('strips user:pass@ userinfo from http.url (proxy credentials)', async () => {
    const { tracer, attributes, state } = fakeTracer()
    const innerFetch = vi.fn(async () => new Response(null, { status: 204 }))

    const f = createHttpTraceFetch(innerFetch, { topicId: 't1', tracer })
    await f('https://user:s3cret@proxy.internal/v1/chat?key=AIzaSECRET', { method: 'POST', body: '{}' })
    await vi.waitFor(() => expect(state.ended).toBe(true))

    const url = attributes['http.url'] as string
    expect(url).not.toContain('s3cret')
    expect(url).not.toContain('AIzaSECRET')
    const parsed = new URL(url)
    expect(decodeURIComponent(parsed.username)).toBe('<redacted>')
    expect(decodeURIComponent(parsed.password)).toBe('<redacted>')
    expect(parsed.searchParams.get('key')).toBe('<redacted>')
  })

  // ── Guard paths: capturing the body MUST NEVER break the real fetch ──

  it('passthrough: falls back to the untraced fetch when request-span setup throws', async () => {
    const innerFetch = vi.fn(async () => new Response('inner', { status: 200 }))
    const ended = vi.fn()
    // A span whose setAttribute throws drives the setup try/catch → passthrough.
    const span = {
      setAttribute: () => {
        throw new Error('attr boom')
      },
      setStatus: () => {},
      recordException: vi.fn(),
      end: ended
    } as unknown as Span
    const tracer = { startSpan: () => span } as unknown as Tracer

    const f = createHttpTraceFetch(innerFetch, { topicId: 't1', tracer })
    const res = await f('https://api.example.com/v1', { method: 'POST', body: '{}' })

    expect(await res.text()).toBe('inner') // the untraced inner response, intact
    expect(innerFetch).toHaveBeenCalledTimes(1)
    expect(ended).toHaveBeenCalled() // span settled, not leaked
  })

  it('tee failure: returns the original response untouched when body.tee() throws', async () => {
    const { tracer, attributes, state } = fakeTracer()
    const real = new Response('real-body', { status: 200 })
    // A custom-fetch body without a working tee() — keep `body` truthy but throw on tee().
    Object.defineProperty(real, 'body', {
      get: () => ({
        tee: () => {
          throw new Error('no tee')
        }
      })
    })
    const innerFetch = vi.fn(async () => real)

    const f = createHttpTraceFetch(innerFetch, { topicId: 't1', tracer })
    const res = await f('https://api.example.com/v1', { method: 'POST', body: '{}' })

    expect(res).toBe(real) // original handed back untouched — real streaming path preserved
    expect(attributes['http.trace.captureError']).toContain('no tee')
    expect(state.ended).toBe(true)
  })

  it('post-tee constructor failure: hands the SDK a minimal Response over the SDK branch', async () => {
    const { tracer, attributes, state } = fakeTracer()
    const real = new Response('body-x', { status: 200 })
    // tee() works, but an out-of-range status makes the SECOND `new Response(sdkBranch, {status})` throw.
    Object.defineProperty(real, 'status', { get: () => 199 })
    const innerFetch = vi.fn(async () => real)

    const f = createHttpTraceFetch(innerFetch, { topicId: 't1', tracer })
    const res = await f('https://api.example.com/v1', { method: 'POST', body: '{}' })

    expect(await res.text()).toBe('body-x') // SDK still gets the body via the minimal Response
    expect(attributes['http.trace.captureError']).toBeDefined()
    await vi.waitFor(() => expect(state.ended).toBe(true))
  })

  it('mid-stream error: marks the span ERROR when the captured response body errors', async () => {
    const { tracer, state } = fakeTracer()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial'))
        controller.error(new Error('stream boom'))
      }
    })
    const innerFetch = vi.fn(
      async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
    )

    const f = createHttpTraceFetch(innerFetch, { topicId: 't1', tracer })
    const res = await f('https://api.example.com/v1', { method: 'POST', body: '{}' })
    // The SDK branch reads the same tee'd source and also errors — we only assert the span.
    await res.text().catch(() => {})
    await vi.waitFor(() => expect(state.ended).toBe(true))

    expect(state.status?.code).toBe(SpanStatusCode.ERROR)
  })
})
