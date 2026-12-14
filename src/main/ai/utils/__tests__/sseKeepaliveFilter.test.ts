import { describe, expect, it, vi } from 'vitest'

import { HTTP_TRACE_FINAL_BODY_SLOT } from '../customFetch'
import { withSseKeepaliveFilter } from '../sseKeepaliveFilter'

const url = 'https://example.test/v1/chat/completions'
const headers = { 'content-type': 'text/event-stream' }
const wrapped = 'data: : keepalive'
const encoder = new TextEncoder()

async function filter(body: BodyInit) {
  const response = await withSseKeepaliveFilter(async () => new Response(body, { headers }))(url)
  return response.text()
}

describe('withSseKeepaliveFilter', () => {
  it.each(['\n', '\r\n', '\r'])('filters only complete independent heartbeats with %j endings', async (eol) => {
    const blank = eol + eol
    const bare = ': keepalive' + blank
    const literal = 'data: {"choices":[{"delta":{"content":"你好 : keepalive"}}]}' + blank
    const done = 'data: [DONE]' + blank
    const commented = ': comment' + eol + 'data:: keepalive'
    const input = '\uFEFF' + blank + bare + wrapped + blank + literal + commented + blank + done + wrapped + blank
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of encoder.encode(input)) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      }
    })
    expect(await filter(stream)).toBe(blank + bare + literal + done)
  })

  it.each([
    'data: :keepalive',
    'data: : KEEPALIVE',
    'data: : keep-alive',
    'data: : keep alive',
    'data:  : keepalive',
    'data: : keepalive ',
    'data: {broken',
    'data: not-json',
    'data: : error',
    'data: keepalive',
    wrapped + '\ndata: {"choices":[]}',
    'data\n' + wrapped,
    wrapped + '\ndata:',
    'event: ping\n' + wrapped,
    'id: 1\n' + wrapped
  ])('preserves %j verbatim', async (line) => {
    const event = line + '\n\n'
    expect(await filter(event)).toBe(event)
  })

  it.each(['', '\n', '\r', '\r\n', '\n: trailing'])('flushes unterminated events ending in %j', async (suffix) => {
    expect(await filter(wrapped + suffix)).toBe(wrapped + suffix)
  })

  it('forwards the request and preserves only valid response metadata', async () => {
    const init = { signal: new AbortController().signal, [HTTP_TRACE_FINAL_BODY_SLOT]: {} }
    const input = new URL(url)
    const base = vi.fn<typeof fetch>(
      async () =>
        new Response(wrapped + '\n\n', {
          status: 201,
          statusText: 'Created',
          headers: {
            'content-type': 'Text/Event-Stream ; charset=utf-8',
            'content-length': '19',
            'content-encoding': 'gzip',
            'x-request-id': 'test'
          }
        })
    )
    const response = await withSseKeepaliveFilter(base)(input, init)
    expect(base.mock.calls[0][0]).toBe(input)
    expect(base.mock.calls[0][1]).toBe(init)
    expect(response.status).toBe(201)
    expect(response.statusText).toBe('Created')
    expect(response.headers.get('x-request-id')).toBe('test')
    expect(response.headers.has('content-length')).toBe(false)
    expect(response.headers.has('content-encoding')).toBe(false)
    expect(await response.text()).toBe('')
  })

  it.each([
    [200, 'application/json'],
    [200, 'text/plain'],
    [200, 'application/json; note=text/event-stream'],
    [200, undefined],
    [400, 'text/event-stream'],
    [500, 'text/event-stream'],
    [204, 'text/event-stream']
  ] as const)('returns the original response for %d %s', async (status, type) => {
    const response = new Response(status === 204 ? null : encoder.encode(wrapped + '\n\n'), {
      status,
      headers: type ? { 'content-type': type } : {}
    })
    expect(await withSseKeepaliveFilter(async () => response)(url)).toBe(response)
    expect(response.bodyUsed).toBe(false)
  })

  it('delivers complete events before EOF and propagates reader cancellation', async () => {
    const cancelled = Promise.withResolvers<unknown>()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: 1\n\n' + wrapped))
      },
      cancel(reason) {
        cancelled.resolve(reason)
      }
    })
    const response = await withSseKeepaliveFilter(async () => new Response(body, { headers }))(url)
    const reader = response.body!.getReader()
    expect((await reader.read()).value).toEqual(encoder.encode('data: 1\n\n'))
    await reader.cancel('stop')
    expect(await cancelled.promise).toBe('stop')
  })

  it('propagates the original upstream error', async () => {
    const error = new TypeError('terminated')
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(error)
      }
    })
    await expect(filter(body)).rejects.toBe(error)
  })
})
