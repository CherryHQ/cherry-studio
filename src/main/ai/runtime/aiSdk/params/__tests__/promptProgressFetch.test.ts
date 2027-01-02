import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createPromptProgressFetch, resetPromptProgressRejectionCache } from '../../../../utils/promptProgressFetch'
import { resetReasoningParamRejectionCache, withReasoningParamFallback } from '../../../../utils/reasoningParamFallback'

beforeEach(() => {
  resetPromptProgressRejectionCache()
  resetReasoningParamRejectionCache()
})

describe('prompt progress fetch', () => {
  it('consumes progress-only events and reports the prefill estimate before content', async () => {
    const sink = vi.fn()
    const event = 'data: {"prompt_progress":{"total":1000,"processed":620,"cache":0,"time_ms":10000}}\n\n'
    const content = 'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'
    const fetch = createPromptProgressFetch(async () => new Response(event + content), sink)
    const response = await fetch('https://example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ stream: true, messages: [] })
    })
    expect(await response.text()).not.toContain('prompt_progress')
    expect(sink).toHaveBeenCalledWith({ percent: 62, etaMs: expect.closeTo(6129.032, 2) })
    expect(sink).toHaveBeenLastCalledWith(null)
  })

  it('reports progress alongside a role-only choice and forwards the event unchanged', async () => {
    const sink = vi.fn()
    const event =
      'data: {"prompt_progress":{"total":1000,"processed":620,"cache":0,"time_ms":10000},"choices":[{"index":0,"delta":{"role":"assistant","content":null},"finish_reason":null}]}\n\n'
    const content = 'data: {"choices":[{"index":0,"delta":{"content":"Hello"}}]}\n\n'
    const done = 'data: [DONE]\n\n'
    const response = await createPromptProgressFetch(async () => new Response(event + content + done), sink)(
      'https://example.com/v1/chat/completions',
      { method: 'POST', body: JSON.stringify({ stream: true, messages: [] }) }
    )
    const output = await response.text()
    expect(sink).toHaveBeenCalledWith({ percent: 62, etaMs: expect.closeTo(6129.032, 2) })
    expect(output).toContain('"role":"assistant"')
    expect(output).toBe(event + content + done)
    expect(sink).toHaveBeenLastCalledWith(null)
  })

  it('forwards a role-only choice without progress without reporting anything', async () => {
    const sink = vi.fn()
    const event = 'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":null},"finish_reason":null}]}\n\n'
    const response = await createPromptProgressFetch(async () => new Response(event), sink)(
      'https://example.com/v1/chat/completions',
      { method: 'POST', body: JSON.stringify({ stream: true, messages: [] }) }
    )
    expect(await response.text()).toBe(event)
    expect(sink).not.toHaveBeenCalled()
  })

  it('does not report progress alongside a role-only choice after content has started', async () => {
    const sink = vi.fn()
    const content = 'data: {"choices":[{"index":0,"delta":{"content":"Hello"}}]}\n\n'
    const event =
      'data: {"prompt_progress":{"total":1000,"processed":620,"cache":0,"time_ms":10000},"choices":[{"index":0,"delta":{"role":"assistant","content":null},"finish_reason":null}]}\n\n'
    const response = await createPromptProgressFetch(async () => new Response(content + event), sink)(
      'https://example.com/v1/chat/completions',
      { method: 'POST', body: JSON.stringify({ stream: true, messages: [] }) }
    )
    expect(await response.text()).toBe(content + event)
    expect(sink).not.toHaveBeenCalled()
  })
})

describe('prompt progress validation and negotiation', () => {
  const url = 'https://example.com/v1/chat/completions'
  const init = { method: 'POST', body: JSON.stringify({ stream: true, messages: [] }) }
  const sample = { total: 1000, processed: 620, cache: 0, time_ms: 10000 }
  const responseFor = (value: unknown) => new Response(`data: ${JSON.stringify({ prompt_progress: value })}\n\n`)

  it.each([
    [{ ...sample, cache: 200 }, 62, 9047.619],
    [{ ...sample, processed: 1000 }, 100, 0]
  ])('derives valid reports', async (value, percent, eta) => {
    const sink = vi.fn()
    const response = await createPromptProgressFetch(async () => responseFor(value), sink)(url, init)
    await response.text()
    expect(sink).toHaveBeenCalledWith({ percent, etaMs: expect.closeTo(eta, 2) })
  })

  it.each([
    null,
    [],
    {},
    { ...sample, total: 0 },
    { ...sample, processed: -1 },
    { ...sample, processed: 1001 },
    { ...sample, cache: 620 },
    { ...sample, time_ms: '1' },
    { ...sample, total: Infinity }
  ])('clears invalid reports', async (value) => {
    const sink = vi.fn()
    const events = `data: ${JSON.stringify({ prompt_progress: sample })}\n\ndata: ${JSON.stringify({ prompt_progress: value })}\n\n`
    const response = await createPromptProgressFetch(async () => new Response(events), sink)(url, init)
    await response.text()
    expect(sink).toHaveBeenCalledWith(null)
    expect(sink.mock.calls.filter(([data]) => data !== null)).toHaveLength(1)
  })

  it.each([400, 422])('retries a %i rejected opt-in once without losing custom parameters', async (status) => {
    const calls: Record<string, unknown>[] = []
    const transport: typeof fetch = async (_input, request) => {
      calls.push(JSON.parse(request!.body as string))
      return calls.length === 1 ? new Response('unsupported', { status }) : new Response('data: [DONE]\n\n')
    }
    const fetch = createPromptProgressFetch(transport, vi.fn())
    const response = await fetch(url, { ...init, body: JSON.stringify({ stream: true, messages: [], custom: 42 }) })
    await response.text()
    expect(calls).toEqual([
      { stream: true, messages: [], custom: 42, return_progress: true },
      { stream: true, messages: [], custom: 42 }
    ])
  })

  it('leaves non-streaming requests and responses untouched', async () => {
    const original = new Response('plain response')
    const transport = vi.fn<typeof fetch>(async () => original)
    const request = { method: 'POST', body: JSON.stringify({ stream: false, messages: [] }) }
    const response = await createPromptProgressFetch(transport, vi.fn())(url, request)
    expect(transport).toHaveBeenCalledWith(url, request)
    expect(response).toBe(original)
  })

  it('does not publish anything when no progress is reported', async () => {
    const sink = vi.fn()
    const response = await createPromptProgressFetch(async () => new Response('data: [DONE]\n\n'), sink)(url, init)
    await response.text()
    expect(sink).not.toHaveBeenCalled()
  })

  it.each(['/v1/responses', '/v1/messages', '/api/chat', '/v1/embeddings'])(
    'leaves unrelated endpoints untouched',
    async (path) => {
      const transport = vi.fn<typeof fetch>(async () => new Response())
      await createPromptProgressFetch(transport, vi.fn())(`https://example.com${path}`, init)
      expect(transport).toHaveBeenCalledWith(`https://example.com${path}`, init)
    }
  )
})

describe('SSE framing', () => {
  it('consumes multiline CRLF progress and forwards split UTF-8 content', async () => {
    const source = new TextEncoder().encode(
      'data: {"prompt_progress":\r\ndata: {"total":1000,"processed":620,"cache":0,"time_ms":10000}}\r\n\r\ndata: {"choices":[{"delta":{"content":"你好"}}]}\r\n\r\ndata: [DONE]\r\n\r\n'
    )
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of source) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      }
    })
    const sink = vi.fn()
    const response = await createPromptProgressFetch(async () => new Response(stream), sink)(
      'https://example.com/chat/completions',
      { method: 'POST', body: '{"stream":true,"messages":[]}' }
    )
    const output = await response.text()
    expect(output).toContain('你好')
    expect(output).toContain('[DONE]')
    expect(output).not.toContain('prompt_progress')
    expect(sink).toHaveBeenCalledWith({ percent: 62, etaMs: expect.closeTo(6129.032, 2) })
  })

  it('forwards mixed progress and content while clearing the progress', async () => {
    const mixed = {
      prompt_progress: { total: 10, processed: 5, cache: 0, time_ms: 100 },
      choices: [{ delta: { content: 'answer' } }]
    }
    const sink = vi.fn()
    const response = await createPromptProgressFetch(
      async () =>
        new Response(
          `data: ${JSON.stringify({ prompt_progress: mixed.prompt_progress })}\n\ndata: ${JSON.stringify(mixed)}\n\n`
        ),
      sink
    )('https://example.com/chat/completions', { method: 'POST', body: '{"stream":true,"messages":[]}' })
    expect(await response.text()).toContain(JSON.stringify(mixed))
    expect(sink).toHaveBeenCalledWith(null)
  })
})

describe('progress lifecycle', () => {
  it('does not publish an older pending value after a newer immediate value', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller
      }
    })
    const sink = vi.fn()
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      const response = await createPromptProgressFetch(async () => new Response(stream), sink)(
        'https://example.com/chat/completions',
        { method: 'POST', body: '{"stream":true,"messages":[]}' }
      )
      const output = response.text()
      const send = (processed: number) =>
        source.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({ prompt_progress: { total: 100, processed, cache: 0, time_ms: 100 } })}\n\n`
          )
        )
      send(10)
      await vi.waitFor(() => expect(sink).toHaveBeenCalledTimes(1))
      send(20)
      await new Promise((resolve) => setTimeout(resolve, 20))
      now.mockReturnValue(1200)
      send(30)
      await vi.waitFor(() => expect(sink).toHaveBeenCalledTimes(2))
      await new Promise((resolve) => setTimeout(resolve, 250))
      expect(sink.mock.calls.map(([value]) => value?.percent)).toEqual([10, 30])
      source.close()
      await output
    } finally {
      now.mockRestore()
    }
  })

  it('publishes the latest burst value and clears immediately on content', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller
      }
    })
    const sink = vi.fn()
    const response = await createPromptProgressFetch(async () => new Response(stream), sink)(
      'https://example.com/chat/completions',
      { method: 'POST', body: '{"stream":true,"messages":[]}' }
    )
    const output = response.text()
    const send = (data: unknown) => source.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`))
    const report = (processed: number) => ({ prompt_progress: { total: 100, processed, cache: 0, time_ms: 100 } })
    send(report(10))
    await vi.waitFor(() => expect(sink).toHaveBeenCalledWith({ percent: 10, etaMs: 900 }))
    send(report(20))
    send(report(30))
    await vi.waitFor(() => expect(sink).toHaveBeenCalledWith({ percent: 30, etaMs: expect.closeTo(233.333, 2) }), {
      timeout: 1000
    })
    expect(sink.mock.calls.map(([value]) => value?.percent)).toEqual([10, 30])
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(sink.mock.calls.map(([value]) => value?.percent)).toEqual([10, 30])
    expect(sink).not.toHaveBeenCalledWith({ percent: 20, etaMs: 400 })
    send(report(40))
    send({ choices: [{ delta: { content: 'answer' } }] })
    await vi.waitFor(() => expect(sink).toHaveBeenLastCalledWith(null))
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(sink).toHaveBeenLastCalledWith(null)
    source.close()
    expect(await output).toContain('answer')
  })
})

describe('rejection classification, negative cache, and reasoning fallback composition', () => {
  const sampleProgress = { total: 1000, processed: 620, cache: 0, time_ms: 10000 }
  const sseDone = () =>
    new Response(`data: ${JSON.stringify({ prompt_progress: sampleProgress })}\n\ndata: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' }
    })

  it.each([
    [
      'reasoning_effort',
      'https://no-retry-reasoning.test/v1/chat/completions',
      400,
      JSON.stringify({ error: { message: 'Invalid parameter: reasoning_effort', param: 'reasoning_effort' } })
    ],
    [
      'context length',
      'https://no-retry-context.test/v1/chat/completions',
      400,
      JSON.stringify({ error: { message: 'maximum context length is 8192 tokens' } })
    ],
    [
      'unsupported model',
      'https://no-retry-model.test/v1/chat/completions',
      400,
      JSON.stringify({ error: { message: 'Unsupported value for model: gpt-foo' } })
    ],
    [
      'pydantic unrelated field',
      'https://no-retry-pydantic.test/v1/chat/completions',
      422,
      JSON.stringify({
        detail: [{ type: 'extra_forbidden', loc: ['body', 'temperature'], msg: 'Extra inputs are not permitted' }]
      })
    ]
  ])('does not retry non-return_progress %s error and preserves response body', async (_label, url, status, body) => {
    const transport = vi.fn<typeof fetch>(async () => new Response(body, { status }))
    const response = await createPromptProgressFetch(transport, vi.fn())(url, {
      method: 'POST',
      body: JSON.stringify({ stream: true, messages: [] })
    })
    expect(transport).toHaveBeenCalledTimes(1)
    expect(response.status).toBe(status)
    expect(await response.text()).toBe(body)
  })

  it.each([
    [
      'OpenAI-style 400',
      'https://neg-cache-400.test/v1/chat/completions',
      400,
      JSON.stringify({
        error: { message: 'Unrecognized request argument supplied: return_progress', param: 'return_progress' }
      })
    ],
    [
      'Pydantic 422',
      'https://neg-cache-422.test/v1/chat/completions',
      422,
      JSON.stringify({
        detail: [{ type: 'extra_forbidden', loc: ['body', 'return_progress'], msg: 'Extra inputs are not permitted' }]
      })
    ]
  ])('retries once on %s return_progress rejection and caches the endpoint', async (_label, url, status, errorBody) => {
    const calls: Record<string, unknown>[] = []
    const transport: typeof fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
      calls.push(parsed)
      if (parsed.return_progress === true) return new Response(errorBody, { status })
      return new Response('data: [DONE]\n\n')
    }
    const init = { method: 'POST', body: JSON.stringify({ stream: true, messages: [] }) }

    const first = await createPromptProgressFetch(transport, vi.fn())(url, init)
    await first.text()
    expect(calls).toEqual([
      { stream: true, messages: [], return_progress: true },
      { stream: true, messages: [] }
    ])

    // Fresh wrapper instance must still honor the endpoint negative cache.
    const second = await createPromptProgressFetch(transport, vi.fn())(url, init)
    await second.text()
    expect(calls).toEqual([
      { stream: true, messages: [], return_progress: true },
      { stream: true, messages: [] },
      { stream: true, messages: [] }
    ])
  })

  it('caps dual reasoning_effort + return_progress rejection at 3 calls (reasoning checked first) and converges to 1', async () => {
    const url = 'https://dual-reason-first.test/v1/chat/completions'
    const calls: Record<string, unknown>[] = []
    const transport: typeof fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
      calls.push(parsed)
      if ('reasoning_effort' in parsed) {
        return new Response(
          JSON.stringify({ error: { message: 'Invalid parameter: reasoning_effort', param: 'reasoning_effort' } }),
          { status: 400 }
        )
      }
      if ('return_progress' in parsed) {
        return new Response(
          JSON.stringify({
            error: { message: 'Unrecognized request argument supplied: return_progress', param: 'return_progress' }
          }),
          { status: 400 }
        )
      }
      return sseDone()
    }
    const wrapped = withReasoningParamFallback(createPromptProgressFetch(transport, vi.fn()))
    const init = { method: 'POST', body: JSON.stringify({ stream: true, messages: [], reasoning_effort: 'high' }) }

    const turn1 = await wrapped(url, init)
    expect(turn1.ok).toBe(true)
    await turn1.text()
    expect(calls).toHaveLength(3)

    calls.length = 0
    const turn2 = await wrapped(url, init)
    expect(turn2.ok).toBe(true)
    await turn2.text()
    expect(calls).toHaveLength(1)
  })

  it('caps dual reasoning_effort + return_progress rejection at 3 calls (return_progress checked first) and converges to 1', async () => {
    const url = 'https://dual-progress-first.test/v1/chat/completions'
    const calls: Record<string, unknown>[] = []
    const transport: typeof fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
      calls.push(parsed)
      if ('return_progress' in parsed) {
        return new Response(
          JSON.stringify({
            detail: [
              { type: 'extra_forbidden', loc: ['body', 'return_progress'], msg: 'Extra inputs are not permitted' }
            ]
          }),
          { status: 422 }
        )
      }
      if ('reasoning_effort' in parsed) {
        return new Response(
          JSON.stringify({ error: { message: 'Invalid parameter: reasoning_effort', param: 'reasoning_effort' } }),
          { status: 400 }
        )
      }
      return sseDone()
    }
    const wrapped = withReasoningParamFallback(createPromptProgressFetch(transport, vi.fn()))
    const init = { method: 'POST', body: JSON.stringify({ stream: true, messages: [], reasoning_effort: 'high' }) }

    const turn1 = await wrapped(url, init)
    expect(turn1.ok).toBe(true)
    await turn1.text()
    expect(calls).toHaveLength(3)

    calls.length = 0
    const turn2 = await wrapped(url, init)
    expect(turn2.ok).toBe(true)
    await turn2.text()
    expect(calls).toHaveLength(1)
  })

  it('respects autoInject: false while still parsing explicit return_progress: true without retrying', async () => {
    const url = 'https://opt-in-only.test/v1/chat/completions'
    const calls: Record<string, unknown>[] = []
    const transport: typeof fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
      calls.push(parsed)
      if (parsed.return_progress === true) return sseDone()
      return new Response('data: [DONE]\n\n')
    }
    const sink = vi.fn()
    const fetch = createPromptProgressFetch(transport, sink, { autoInject: false })

    const plain = await fetch(url, { method: 'POST', body: JSON.stringify({ stream: true, messages: [] }) })
    await plain.text()
    expect(calls[0]).toEqual({ stream: true, messages: [] })
    expect(sink).not.toHaveBeenCalled()

    const explicit = await fetch(url, {
      method: 'POST',
      body: JSON.stringify({ stream: true, messages: [], return_progress: true })
    })
    await explicit.text()
    expect(calls[1]).toEqual({ stream: true, messages: [], return_progress: true })
    expect(sink).toHaveBeenCalledWith({ percent: 62, etaMs: expect.closeTo(6129.032, 2) })
    expect(sink).toHaveBeenLastCalledWith(null)

    const rejectCalls = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            error: { message: 'Unrecognized request argument: return_progress', param: 'return_progress' }
          }),
          { status: 400 }
        )
    )
    const rejected = await createPromptProgressFetch(rejectCalls, vi.fn(), { autoInject: false })(url, {
      method: 'POST',
      body: JSON.stringify({ stream: true, messages: [], return_progress: true })
    })
    expect(rejected.status).toBe(400)
    expect(rejectCalls).toHaveBeenCalledTimes(1)
  })

  it('respects explicit return_progress: false opt-out even when autoInject is true', async () => {
    const transport = vi.fn<typeof fetch>(async () => new Response('data: [DONE]\n\n'))
    const fetch = createPromptProgressFetch(transport, vi.fn(), { autoInject: true })
    await fetch('https://opt-out.test/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ stream: true, messages: [], return_progress: false })
    })
    expect(JSON.parse(String(transport.mock.calls[0][1]?.body))).toEqual({
      stream: true,
      messages: [],
      return_progress: false
    })
  })

  it('enforces maxBufferSize on unterminated SSE events, cancels upstream, and clears published progress', async () => {
    const encoder = new TextEncoder()
    let pulls = 0
    const cancelled = Promise.withResolvers<unknown>()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('data: {"prompt_progress":{"total":1000,"processed":500,"cache":0,"time_ms":5000}}\n\n')
        )
      },
      pull(controller) {
        controller.enqueue(encoder.encode('data: ' + 'x'.repeat(1024)))
        if (++pulls === 20) controller.close()
      },
      cancel: cancelled.resolve
    })
    const sink = vi.fn()
    const response = await createPromptProgressFetch(async () => new Response(body), sink, { maxBufferSize: 4096 })(
      'https://max-buf.test/v1/chat/completions',
      { method: 'POST', body: JSON.stringify({ stream: true, messages: [] }) }
    )
    await expect(response.text()).rejects.toMatchObject({ type: 'max-buffer-size-exceeded' })
    expect(pulls).toBeLessThan(20)
    await expect(cancelled.promise).resolves.toBeDefined()
    expect(sink).toHaveBeenCalledWith({ percent: 50, etaMs: 5000 })
    expect(sink).toHaveBeenLastCalledWith(null)
  })

  it('scopes the rejection cache per model so a rejecting model does not disable progress for another model on the same endpoint', async () => {
    const url = 'https://litellm-gateway.test/v1/chat/completions'
    const calls: Record<string, unknown>[] = []
    const transport: typeof fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
      calls.push(parsed)
      if (parsed.model === 'strict-model' && parsed.return_progress === true) {
        return new Response(
          JSON.stringify({
            error: { message: 'Unrecognized request argument supplied: return_progress', param: 'return_progress' }
          }),
          { status: 400 }
        )
      }
      if (parsed.model === 'llama-cpp-model' && parsed.return_progress === true) {
        return sseDone()
      }
      return new Response('data: [DONE]\n\n')
    }

    const strictFirst = await createPromptProgressFetch(transport, vi.fn())(url, {
      method: 'POST',
      body: JSON.stringify({ model: 'strict-model', stream: true, messages: [] })
    })
    await strictFirst.text()
    expect(calls).toEqual([
      { model: 'strict-model', stream: true, messages: [], return_progress: true },
      { model: 'strict-model', stream: true, messages: [] }
    ])

    const strictSecond = await createPromptProgressFetch(transport, vi.fn())(url, {
      method: 'POST',
      body: JSON.stringify({ model: 'strict-model', stream: true, messages: [] })
    })
    await strictSecond.text()
    expect(calls).toHaveLength(3)
    expect(calls[2]).toEqual({ model: 'strict-model', stream: true, messages: [] })

    const llamaSink = vi.fn()
    const llamaResponse = await createPromptProgressFetch(transport, llamaSink)(url, {
      method: 'POST',
      body: JSON.stringify({ model: 'llama-cpp-model', stream: true, messages: [] })
    })
    await llamaResponse.text()
    expect(calls[3]).toEqual({ model: 'llama-cpp-model', stream: true, messages: [], return_progress: true })
    expect(llamaSink).toHaveBeenCalledWith({ percent: 62, etaMs: expect.closeTo(6129.032, 2) })
    expect(llamaSink).toHaveBeenLastCalledWith(null)
  })
})
