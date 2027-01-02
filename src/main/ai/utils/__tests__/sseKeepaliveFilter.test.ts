import { createRequire } from 'node:module'

import { describe, expect, it, vi } from 'vitest'

import { HTTP_TRACE_FINAL_BODY_SLOT } from '../customFetch'
import { getSseKeepaliveResponseMeta, withSseKeepaliveFilter } from '../sseKeepaliveFilter'

const sdkRequire = createRequire(createRequire(import.meta.url).resolve('@ai-sdk/provider-utils'))
const { EventSourceParserStream, ParseError } = sdkRequire('eventsource-parser/stream')
const marker = ': <omitted keepalive>\n'
const url = 'https://example.test/v1/chat/completions'
const headers = { 'content-type': 'text/event-stream' }
const wrapped = 'data: : keepalive'
const encoder = new TextEncoder()

function byteSplit(input: string) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of encoder.encode(input)) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    }
  })
}

function filteredResponse(body: BodyInit) {
  return withSseKeepaliveFilter(async () => new Response(body, { headers }))(url)
}

async function filter(body: BodyInit) {
  return (await filteredResponse(body)).text()
}

describe('withSseKeepaliveFilter', () => {
  it.each(['\n', '\r\n', '\r'])('filters only complete independent heartbeats with %j endings', async (eol) => {
    const blank = eol + eol
    const bare = ': keepalive' + blank
    const literal = 'data: {"choices":[{"delta":{"content":"你好 : keepalive"}}]}' + blank
    const done = 'data: [DONE]' + blank
    const commented = ': comment' + eol + 'data:: keepalive'
    const input = '\uFEFF' + blank + bare + wrapped + blank + literal + commented + blank + done + wrapped + blank
    expect(await filter(byteSplit(input))).toBe(
      blank + bare + marker + literal + ': comment' + eol + marker + done + marker
    )
  })

  it.each(['\n', '\r\n', '\r'])('filters only standalone empty sub2api timing events with %j endings', async (eol) => {
    const timing = '{"type":"sub2api.timing","delta":""}'
    const blank = eol + eol
    const literal = 'data: {"choices":[{"delta":{"content":"sub2api.timing"}}]}' + blank
    const input = 'data: ' + timing + blank + literal + 'data:' + timing + blank + wrapped + blank
    const omitted = ': <omitted sub2api.timing>\n'
    expect(await filter(byteSplit(input))).toBe(omitted + literal + omitted + marker)
  })

  it.each([
    'data: {"type":"sub2api.timing","delta":"text"}\n\n',
    'data: {"type":"sub2api.timing","delta":"","error":{"message":"failed"}}\n\n',
    'data: {"type":"relay.unknown","delta":""}\n\n',
    'data: {"type":"sub2api.timing","delta":""}\n',
    'data: {"type":"sub2api.timing","delta":""}\ndata: [DONE]\n\n',
    'event: error\ndata: {"type":"sub2api.timing","delta":""}\n\n'
  ])('preserves non-matching or incomplete relay event %j', async (event) => {
    expect(await filter(byteSplit(event))).toBe(event)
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
    expect(await filter(byteSplit(event))).toBe(event)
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
    expect(await response.text()).toBe(marker)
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

  it.each([
    ['data: {"a":1}\r\r' + wrapped + '\r\r', 'data: {"a":1}\r\r' + marker],
    [wrapped + '\r\n\r\n', marker],
    [wrapped + '\r\rdata: {"a":1}\r\r', marker + 'data: {"a":1}\r\r'],
    ['data: 1\r\n' + wrapped + '\n\n', 'data: 1\r\n' + wrapped + '\n\n'],
    [wrapped + '\r\n: trailing\r\n\r\n', marker]
  ])('preserves CR boundaries for %j', async (input, expected) => {
    expect(await filter(input)).toBe(expected)
    expect(await filter(byteSplit(input))).toBe(expected)
  })

  it.each([
    ['held candidate', 'data: 1\n\n' + wrapped, 'data: 1\n\n'],
    ['partial JSON', 'data: {"choices":[{"delta":{"content":"', 'data: {"choices":[{"delta":{"content":"']
  ])('streams before EOF and propagates cancellation during %s', async (_, input, expected) => {
    const cancelled = Promise.withResolvers<unknown>()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(input))
      },
      cancel: cancelled.resolve
    })
    const reader = (await filteredResponse(body)).body!.getReader()
    expect((await reader.read()).value).toEqual(encoder.encode(expected))
    await reader.cancel('stop')
    expect(await cancelled.promise).toBe('stop')
  })

  it.each([
    ['fragmented data', 'data: ' + 'x'.repeat(1024)],
    ['multiple data lines', 'data: ' + 'x'.repeat(1024) + '\n'],
    ['joined heartbeats', (wrapped + '\n').repeat(60)],
    ['fragmented comment', ':' + 'x'.repeat(1024)]
  ])('lets the parser cancel oversized %s before EOF', async (_, fragment) => {
    let pulls = 0
    const cancelled = Promise.withResolvers<unknown>()
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(encoder.encode(fragment))
        if (++pulls === 20) controller.close()
      },
      cancel: cancelled.resolve
    })
    const reader = (await filteredResponse(body))
      .body!.pipeThrough(new TextDecoderStream())
      .pipeThrough(new EventSourceParserStream({ maxBufferSize: 4096 }))
      .getReader()
    const read = reader.read()
    await expect(read).rejects.toBeInstanceOf(ParseError)
    await expect(read).rejects.toMatchObject({ type: 'max-buffer-size-exceeded' })
    expect(pulls).toBeLessThan(20)
    await expect(read).rejects.toBe(await cancelled.promise)
  })

  it.each([
    ['leading padding', ':' + ' '.repeat(4096), '\n'],
    ['leading comments', ': keepalive\n'.repeat(512), ''],
    ['oversized trailing comment', wrapped + '\n:' + 'x'.repeat(257), '\n\n']
  ])('streams %s immediately and filters the next heartbeat', async (_, prefix, delimiter) => {
    let source: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller
        controller.enqueue(encoder.encode(prefix))
      }
    })
    const reader = (await filteredResponse(body)).body!.pipeThrough(new TextDecoderStream()).getReader()
    expect((await reader.read()).value).toBe(prefix)
    source!.enqueue(encoder.encode(delimiter + wrapped + '\n\n'))
    source!.close()
    expect((await reader.read()).value).toBe(delimiter + marker)
    expect((await reader.read()).done).toBe(true)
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

describe('SSE response metadata', () => {
  it.each([
    ['data: 你好\n\n', 'data: 你好\n\n', false],
    [wrapped + '\n:a\n\n', marker, true],
    ['\uFEFFdata: OK\n\n', 'data: OK\n\n', true]
  ] as const)('tracks rewrites through EOF for %j', async (input, output, rewritten) => {
    const length = String(encoder.encode(input).length)
    const response = await withSseKeepaliveFilter(
      async () => new Response(byteSplit(input), { headers: { ...headers, 'content-length': length } })
    )(url)
    const meta = getSseKeepaliveResponseMeta(response)
    expect(meta?.originalHeaders.get('content-length')).toBe(length)
    expect(meta?.isCompleted()).toBe(false)
    expect(await response.text()).toBe(output)
    expect(meta?.isCompleted()).toBe(true)
    expect(meta?.wasBodyRewritten()).toBe(rewritten)
  })

  it.each([Uint8Array.of(0xe2), Uint8Array.of(0xf0, 0x9f, 0x92)])(
    'detects incomplete UTF-8 at EOF (%j)',
    async (bytes) => {
      const response = await withSseKeepaliveFilter(
        async () => new Response(bytes, { headers: { ...headers, 'content-length': String(bytes.length) } })
      )(url)
      expect(await response.text()).toBe('\uFFFD')
      expect(getSseKeepaliveResponseMeta(response)?.wasBodyRewritten()).toBe(true)
    }
  )

  it('leaves cancelled streams incomplete', async () => {
    const response = await withSseKeepaliveFilter(
      async () => new Response(byteSplit('data: hi\n\n'), { headers: { ...headers, 'content-encoding': 'gzip' } })
    )(url)
    await response.body!.cancel()
    expect(getSseKeepaliveResponseMeta(response)?.isCompleted()).toBe(false)
  })

  it('skips metadata when neither representation header is present', async () => {
    const response = await filteredResponse('data: hi\n\n')
    expect(getSseKeepaliveResponseMeta(response)).toBeUndefined()
    await response.text()
  })
})
