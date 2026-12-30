import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Plain closure, not vi.fn() — the real Agent is a module-level singleton
// constructed exactly once at import time, before any test's `afterEach`
// (which clears vi.fn() mock-call history) has a chance to run.
const { MockAgent, getConstructedOptions } = vi.hoisted(() => {
  let constructedOptions: unknown
  class MockAgent {
    constructor(options: unknown) {
      constructedOptions = options
    }
  }
  return { MockAgent, getConstructedOptions: () => constructedOptions }
})

vi.mock('undici', () => ({ Agent: MockAgent }))

import { DEFAULT_IMAGE_REQUEST_TIMEOUT_MS, type ImageGenerationSubmitInput } from '../imageGenerationModel'
import { createPpioTransport, PpioApiError, PpioTaskFailedError } from '../ppio/ppioTransport'

/**
 * Ported from the legacy `providers/ppio/__tests__/PpioService.test.ts` plus
 * coverage for the relocated transient-retry cap and param builders.
 */
describe('PpioTransport', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('stops polling immediately when the request is aborted', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    const controller = new AbortController()
    const getTaskResultSpy = vi.spyOn(transport, 'getTaskResult').mockResolvedValue({
      task: { task_id: 'task-1', status: 'TASK_STATUS_PROCESSING', task_type: 'image' },
      images: []
    })

    const pollingPromise = transport.pollTaskResult('task-1', { signal: controller.signal })

    await Promise.resolve()
    controller.abort()

    await expect(pollingPromise).rejects.toMatchObject({ name: 'AbortError', message: 'Task polling aborted' })

    await vi.advanceTimersByTimeAsync(15000)
    expect(getTaskResultSpy).toHaveBeenCalledTimes(1)
  })

  it('rejects on TASK_STATUS_FAILED with PpioTaskFailedError (no reason → "Task failed" fallback)', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    vi.spyOn(transport, 'getTaskResult').mockResolvedValue({
      task: { task_id: 'task-1', status: 'TASK_STATUS_FAILED', task_type: 'image' }
    })

    await expect(transport.pollTaskResult('task-1')).rejects.toBeInstanceOf(PpioTaskFailedError)
    await expect(transport.pollTaskResult('task-1')).rejects.toThrow('Task failed')
  })

  it('surfaces vendor reason verbatim instead of silently retrying it as transient', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    const getTaskResultSpy = vi.spyOn(transport, 'getTaskResult').mockResolvedValue({
      task: { task_id: 'task-1', status: 'TASK_STATUS_FAILED', reason: 'Insufficient credits', task_type: 'image' }
    })

    const promise = transport.pollTaskResult('task-1').catch((e) => e)
    const error = await promise

    expect(error).toBeInstanceOf(PpioTaskFailedError)
    expect((error as Error).message).toBe('Insufficient credits')
    // Terminal failure → exactly one call; no transient-retry storm.
    expect(getTaskResultSpy).toHaveBeenCalledTimes(1)
  })

  it('retries a transient 5xx poll response up to the cap instead of failing fast', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    const getTaskResult = vi
      .spyOn(transport, 'getTaskResult')
      .mockRejectedValue(new PpioApiError('PPIO API error: 503', 503))

    const promise = transport.pollTaskResult('task-1').catch((e) => e)
    await vi.advanceTimersByTimeAsync(60000)
    const error = await promise

    expect(error).toBeInstanceOf(PpioApiError)
    expect(getTaskResult).toHaveBeenCalledTimes(10)
  })

  it('returns the completed result after a transient poll failure', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    const completed = {
      task: { task_id: 'task-1', status: 'TASK_STATUS_SUCCEED', task_type: 'image' },
      images: []
    } as const
    vi.spyOn(transport, 'getTaskResult')
      .mockRejectedValueOnce(new PpioApiError('PPIO API error: 503', 503))
      .mockResolvedValue({ task: completed.task, images: [] })

    const result = expect(transport.pollTaskResult('task-1')).resolves.toEqual(completed)
    await vi.advanceTimersByTimeAsync(15000)
    await result
  })

  it('treats a 4xx poll response as terminal (single call, no retry storm)', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    const getTaskResultSpy = vi
      .spyOn(transport, 'getTaskResult')
      .mockRejectedValue(new PpioApiError('PPIO API error: 400', 400))

    const error = await transport.pollTaskResult('task-1').catch((e) => e)

    expect(error).toBeInstanceOf(PpioApiError)
    expect(getTaskResultSpy).toHaveBeenCalledTimes(1)
  })

  it('builds jimeng params with width/height from size and seed default', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ task_id: 't-1' }), { status: 200 }))

    await transport.submit({
      modelId: 'jimeng-txt2img-v3.1',
      prompt: 'a fox',
      n: 1,
      size: undefined,
      seed: undefined,
      files: undefined,
      mask: undefined,
      modelDescriptor: { id: 'jimeng-txt2img-v3.1', endpoint: '/v3/async/jimeng-txt2img-v3.1' },
      providerParams: {
        model: 'jimeng-txt2img-v3.1',
        size: '1328x1328',
        addWatermark: true
      }
    })

    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)
    expect(body).toMatchObject({
      prompt: 'a fox',
      use_pre_llm: true,
      width: 1328,
      height: 1328,
      logo_info: { add_logo: true }
    })
  })

  it('uses the sync path (imageUrls) for isSync models', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ images: ['https://img/a.png'] }), { status: 200 })
    )

    const result = await transport.submit({
      modelId: 'seedream-4.5-draw',
      prompt: 'a fox',
      n: 1,
      size: undefined,
      seed: undefined,
      files: undefined,
      mask: undefined,
      modelDescriptor: { id: 'seedream-4.5-draw', endpoint: '/v3/seedream-4.5', isSync: true },
      providerParams: {
        model: 'seedream-4.5-draw'
      }
    })

    expect(result).toEqual({ imageUrls: ['https://img/a.png'] })
  })

  it('uses the image-generation default request timeout for isSync models', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal as AbortSignal
          signal.addEventListener('abort', () => {
            const error = new Error('aborted')
            error.name = 'AbortError'
            reject(error)
          })
        })
    )

    const promise = transport
      .submit({
        modelId: 'seedream-4.5-draw',
        prompt: 'a fox',
        n: 1,
        size: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        modelDescriptor: { id: 'seedream-4.5-draw', endpoint: '/v3/seedream-4.5', isSync: true },
        providerParams: {
          model: 'seedream-4.5-draw'
        }
      })
      .catch((error) => error)

    await vi.advanceTimersByTimeAsync(DEFAULT_IMAGE_REQUEST_TIMEOUT_MS)

    const error = await promise
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('timeout')
  })

  it('honors an explicit request timeout for async submits', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal as AbortSignal
          signal.addEventListener('abort', () => {
            const error = new Error('aborted')
            error.name = 'AbortError'
            reject(error)
          })
        })
    )

    const promise = transport
      .submit({
        modelId: 'jimeng-txt2img-v3.1',
        prompt: 'a fox',
        n: 1,
        size: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        modelDescriptor: { id: 'jimeng-txt2img-v3.1', endpoint: '/v3/async/jimeng-txt2img-v3.1' },
        providerParams: { model: 'jimeng-txt2img-v3.1' },
        requestTimeoutMs: 15_000
      })
      .catch((error) => error)

    await vi.advanceTimersByTimeAsync(15_000)

    // Racing a sentinel keeps the pre-fix behaviour (override ignored → 120s
    // default still pending at 15s) a fast failure instead of a hung test.
    const outcome = await Promise.race([promise, Promise.resolve('still-pending' as const)])
    expect(outcome).toBeInstanceOf(Error)
    expect((outcome as Error).message).toBe('PPIO API request timeout after 15s')
  })

  it('supports official Seedream 5.0 Lite sync endpoint and object image results', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ images: [{ url: 'https://img/a.png' }, { image_url: 'https://img/b.png' }] }), {
        status: 200
      })
    )

    const result = await transport.submit({
      modelId: 'seedream-5.0-lite',
      prompt: 'a fox',
      n: 1,
      size: undefined,
      seed: undefined,
      files: undefined,
      mask: undefined,
      modelDescriptor: {
        id: 'seedream-5.0-lite',
        endpoint: '/v3/seedream-5.0-lite',
        isSync: true,
        mode: 'generate'
      },
      providerParams: {
        model: 'seedream-5.0-lite',
        size: '2K',
        addWatermark: false
      }
    })

    expect(fetchMock.mock.calls[0][0]).toBe('https://api.ppio.com/v3/seedream-5.0-lite')
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)
    expect(body).toMatchObject({
      prompt: 'a fox',
      size: '2K',
      watermark: false,
      sequential_image_generation: 'disabled'
    })
    expect(result).toEqual({ imageUrls: ['https://img/a.png', 'https://img/b.png'] })
  })

  it('uses Seedream 4.0 plural images field for edit requests', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ images: ['https://img/a.png'] }), { status: 200 }))

    await transport.submit({
      modelId: 'seedream-4.0',
      prompt: 'edit it',
      n: 1,
      size: undefined,
      seed: undefined,
      // Attached edit image flows through the canonical `input.files` path
      // (inputImages → options.files), not a providerOptions bag key.
      files: [{ mediaType: 'image/png', data: 'abc' }] as ImageGenerationSubmitInput['files'],
      mask: undefined,
      modelDescriptor: {
        id: 'seedream-4.0',
        endpoint: '/v3/seedream-4.0',
        isSync: true,
        mode: 'edit'
      },
      providerParams: {
        model: 'seedream-4.0',
        size: '2048x2048'
      }
    })

    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)
    expect(body.images).toEqual(['data:image/png;base64,abc'])
    expect(body.image).toBeUndefined()
  })

  it.each([
    {
      modelId: 'seedream-4-0',
      endpoint: '/v3/seedream-4.0',
      field: 'images',
      expected: ['data:image/png;base64,abc']
    },
    { modelId: 'seedream-4-5', endpoint: '/v3/seedream-4.5', field: 'image', expected: ['abc'] },
    { modelId: 'seedream-5-0-lite', endpoint: '/v3/seedream-5.0-lite', field: 'image', expected: ['abc'] }
  ])(
    'builds Seedream edit params for canonical registry id $modelId',
    async ({ modelId, endpoint, field, expected }) => {
      const transport = createPpioTransport({ apiKey: 'token' })
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(JSON.stringify({ images: ['https://img/a.png'] }), { status: 200 }))

      await transport.submit({
        modelId,
        prompt: 'edit it',
        n: 1,
        size: undefined,
        seed: undefined,
        files: [{ mediaType: 'image/png', data: 'abc' }] as ImageGenerationSubmitInput['files'],
        mask: undefined,
        modelDescriptor: { id: modelId, endpoint, isSync: true, mode: 'edit' },
        providerParams: { model: modelId, size: '2048x2048', addWatermark: true }
      })

      const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)
      expect(body).toMatchObject({
        prompt: 'edit it',
        size: '2048x2048',
        watermark: true,
        sequential_image_generation: 'disabled',
        [field]: expected
      })
    }
  )

  it('builds Seedream draw params for the canonical registry id', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ images: ['https://img/a.png'] }), { status: 200 }))

    await transport.submit({
      modelId: 'seedream-4-5',
      prompt: 'draw it',
      n: 1,
      size: undefined,
      seed: undefined,
      files: undefined,
      mask: undefined,
      modelDescriptor: { id: 'seedream-4-5', endpoint: '/v3/seedream-4.5', isSync: true, mode: 'generate' },
      providerParams: { model: 'seedream-4-5', size: '2048x2048', addWatermark: false }
    })

    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)
    expect(body).toEqual({
      prompt: 'draw it',
      size: '2048x2048',
      watermark: false,
      sequential_image_generation: 'disabled'
    })
  })

  it('builds GLM Image async params with watermark_enabled', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ task_id: 't-glm' }), { status: 200 }))

    const result = await transport.submit({
      modelId: 'glm-image',
      prompt: 'a fox',
      n: 1,
      size: undefined,
      seed: undefined,
      files: undefined,
      mask: undefined,
      modelDescriptor: { id: 'glm-image', endpoint: '/v3/async/glm-image', mode: 'generate' },
      providerParams: {
        model: 'glm-image',
        size: '1568x1056',
        addWatermark: false
      }
    })

    expect(fetchMock.mock.calls[0][0]).toBe('https://api.ppio.com/v3/async/glm-image')
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)
    expect(body).toEqual({
      prompt: 'a fox',
      size: '1568x1056',
      quality: 'hd',
      watermark_enabled: false
    })
    expect(result).toEqual({ taskId: 't-glm' })
  })

  it('arms the global-fetch fallback with a dispatcher whose headers timeout outlives undici’s 300s ceiling', async () => {
    const options = getConstructedOptions() as { headersTimeout: number; bodyTimeout: number }
    expect(options.headersTimeout).toBeGreaterThan(300_000)
    expect(options.bodyTimeout).toBeGreaterThan(300_000)

    const transport = createPpioTransport({ apiKey: 'token' })
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ task_id: 't-1' }), { status: 200 }))

    await transport.submit({
      modelId: 'jimeng-txt2img-v3.1',
      prompt: 'a fox',
      n: 1,
      size: undefined,
      seed: undefined,
      files: undefined,
      mask: undefined,
      modelDescriptor: { id: 'jimeng-txt2img-v3.1', endpoint: '/v3/async/jimeng-txt2img-v3.1' },
      providerParams: { model: 'jimeng-txt2img-v3.1' }
    })

    const init = fetchMock.mock.calls[0][1] as RequestInit & { dispatcher: unknown }
    expect(init.dispatcher).toBeInstanceOf(MockAgent)
  })

  it('prefers the injected proxy-aware fetch and leaves its transport alone', async () => {
    const injectedFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ task_id: 't-1' }), { status: 200 }))
    const globalFetchSpy = vi.spyOn(globalThis, 'fetch')
    const transport = createPpioTransport({ apiKey: 'token', fetch: injectedFetch })

    await transport.submit({
      modelId: 'jimeng-txt2img-v3.1',
      prompt: 'a fox',
      n: 1,
      size: undefined,
      seed: undefined,
      files: undefined,
      mask: undefined,
      modelDescriptor: { id: 'jimeng-txt2img-v3.1', endpoint: '/v3/async/jimeng-txt2img-v3.1' },
      providerParams: { model: 'jimeng-txt2img-v3.1' }
    })

    expect(globalFetchSpy).not.toHaveBeenCalled()
    expect(injectedFetch).toHaveBeenCalledOnce()
    expect((injectedFetch.mock.calls[0][1] as RequestInit & { dispatcher?: unknown }).dispatcher).toBeUndefined()
  })

  it('gives up when transient failures persist', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    vi.spyOn(transport, 'getTaskResult').mockRejectedValue(new Error('network glitch'))

    const promise = transport.pollTaskResult('task-1').catch((e) => e)
    await vi.advanceTimersByTimeAsync(60000)
    const error = await promise

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('network glitch')
  })

  it('keeps a surrogate pair intact when truncating a non-2xx error body', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    const body = 'a'.repeat(499) + '😀' + 'tail'
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 400 }))

    const error = await transport
      .submit({
        modelId: 'jimeng-txt2img-v3.1',
        prompt: 'a fox',
        n: 1,
        size: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        modelDescriptor: { id: 'jimeng-txt2img-v3.1', endpoint: '/v3/async/jimeng-txt2img-v3.1' },
        providerParams: { model: 'jimeng-txt2img-v3.1' }
      })
      .catch((cause) => cause)

    expect(error).toBeInstanceOf(PpioApiError)
    expect((error as Error).message).toBe(`PPIO API error: 400 - ${'a'.repeat(499)}`)
    const last = (error as Error).message.charCodeAt((error as Error).message.length - 1)
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false)
  })

  it('still truncates a non-2xx error body to 500 code units when no surrogate pair is split', async () => {
    const transport = createPpioTransport({ apiKey: 'token' })
    const body = 'a'.repeat(499) + 'b' + 'tail'
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 400 }))

    const error = await transport
      .submit({
        modelId: 'jimeng-txt2img-v3.1',
        prompt: 'a fox',
        n: 1,
        size: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        modelDescriptor: { id: 'jimeng-txt2img-v3.1', endpoint: '/v3/async/jimeng-txt2img-v3.1' },
        providerParams: { model: 'jimeng-txt2img-v3.1' }
      })
      .catch((cause) => cause)

    expect(error).toBeInstanceOf(PpioApiError)
    expect((error as Error).message).toBe(`PPIO API error: 400 - ${'a'.repeat(499)}b`)
  })
})
