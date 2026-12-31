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

import { createDashScopeTransport, DashScopeApiError } from '../dashscope/dashscopeTransport'
import { DEFAULT_IMAGE_REQUEST_TIMEOUT_MS, type ImageGenerationSubmitInput } from '../imageGenerationModel'

/**
 * Submit-timeout contract for the sync path: DashScope generates inside the
 * submit POST for `isSync` models, so this bound *is* the generation budget.
 */
const descriptor = {
  id: 'qwen-image',
  endpoint: '/api/v1/services/aigc/text2image/image-synthesis',
  isSync: true
}

const baseInput = {
  n: 1,
  size: undefined,
  seed: undefined,
  files: undefined,
  mask: undefined,
  providerParams: {}
} satisfies Partial<ImageGenerationSubmitInput>

/** A request that only ever settles when its abort signal fires. */
const neverSettles: typeof fetch = (_input, init) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      const error = new Error('aborted')
      error.name = 'AbortError'
      reject(error)
    })
  })

const endsWithLoneHighSurrogate = (value: string) => {
  const last = value.charCodeAt(value.length - 1)
  return last >= 0xd800 && last <= 0xdbff
}

it('sends the dotted Qwen Image 3.5 ID with a multimodal request', async () => {
  const endpoint = '/api/v1/services/aigc/multimodal-generation/generation'
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      Response.json({ output: { choices: [{ message: { content: [{ image: 'https://example.com/fox.png' }] } }] } })
    )
  const transport = createDashScopeTransport({ apiKey: 'token', fetch: request })
  const result = await transport.submit({
    ...baseInput,
    modelId: 'qwen-image-3.5',
    prompt: 'a fox',
    modelDescriptor: { id: 'qwen-image-3-5', endpoint, isSync: true }
  })
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toMatchObject({
    model: 'qwen-image-3.5',
    input: { messages: [{ role: 'user', content: [{ text: 'a fox' }] }] }
  })
  expect(result.imageUrls).toEqual(['https://example.com/fox.png'])
})

describe('DashScope submit timeout', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('bounds submit with the 10-minute default when the request carries no override', async () => {
    const transport = createDashScopeTransport({ apiKey: 'token' })
    vi.spyOn(globalThis, 'fetch').mockImplementation(neverSettles)

    const promise = transport
      .submit({ ...baseInput, modelId: 'qwen-image', prompt: 'a fox', modelDescriptor: descriptor })
      .catch((error) => error)

    await vi.advanceTimersByTimeAsync(DEFAULT_IMAGE_REQUEST_TIMEOUT_MS)

    const error = await promise
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe(
      `DashScope API request timeout after ${DEFAULT_IMAGE_REQUEST_TIMEOUT_MS / 1000}s`
    )
  })

  it('honors the per-request timeout instead of the default', async () => {
    const transport = createDashScopeTransport({ apiKey: 'token' })
    vi.spyOn(globalThis, 'fetch').mockImplementation(neverSettles)

    const promise = transport
      .submit({
        ...baseInput,
        modelId: 'qwen-image',
        prompt: 'a fox',
        modelDescriptor: descriptor,
        requestTimeoutMs: 15_000
      })
      .catch((error) => error)

    await vi.advanceTimersByTimeAsync(15_000)

    // Racing a sentinel keeps the pre-fix behaviour (override ignored → still
    // pending at 15s) a fast assertion failure instead of a hung test.
    const outcome = await Promise.race([promise, Promise.resolve('still-pending' as const)])
    expect(outcome).toBeInstanceOf(Error)
    expect((outcome as Error).message).toBe('DashScope API request timeout after 15s')
  })

  it('arms the global-fetch fallback with a dispatcher whose headers timeout outlives undici’s 300s ceiling', async () => {
    const options = getConstructedOptions() as { headersTimeout: number; bodyTimeout: number }
    expect(options.headersTimeout).toBeGreaterThan(300_000)
    expect(options.bodyTimeout).toBeGreaterThan(300_000)

    const transport = createDashScopeTransport({ apiKey: 'token' })
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ output: { task_status: 'SUCCEEDED', results: [] } }), { status: 200 })
      )

    await transport.submit({ ...baseInput, modelId: 'qwen-image', prompt: 'a fox', modelDescriptor: descriptor })

    const init = fetchMock.mock.calls[0][1] as RequestInit & { dispatcher: unknown }
    expect(init.dispatcher).toBeInstanceOf(MockAgent)
  })

  it('prefers the injected proxy-aware fetch and leaves its transport alone', async () => {
    const injectedFetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ output: { task_status: 'SUCCEEDED', results: [] } }), { status: 200 })
      )
    const globalFetchSpy = vi.spyOn(globalThis, 'fetch')
    const transport = createDashScopeTransport({ apiKey: 'token', fetch: injectedFetch })

    await transport.submit({ ...baseInput, modelId: 'qwen-image', prompt: 'a fox', modelDescriptor: descriptor })

    expect(globalFetchSpy).not.toHaveBeenCalled()
    expect(injectedFetch).toHaveBeenCalledOnce()
    expect((injectedFetch.mock.calls[0][1] as RequestInit & { dispatcher?: unknown }).dispatcher).toBeUndefined()
  })
})

describe('DashScope error body truncation', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps a surrogate pair intact when truncating a long non-JSON error body', async () => {
    const transport = createDashScopeTransport({ apiKey: 'token' })
    const body = 'a'.repeat(499) + '😀' + 'tail'
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 503 }))

    const error = await transport
      .submit({ ...baseInput, modelId: 'qwen-image', prompt: 'a fox', modelDescriptor: descriptor })
      .catch((cause) => cause)

    expect(error).toBeInstanceOf(DashScopeApiError)
    expect((error as Error).message).toBe(`DashScope API error: 503 - ${'a'.repeat(499)}`)
    expect(endsWithLoneHighSurrogate((error as Error).message)).toBe(false)
  })

  it('still truncates a non-JSON error body to 500 code units when no surrogate pair is split', async () => {
    const transport = createDashScopeTransport({ apiKey: 'token' })
    const body = 'a'.repeat(499) + 'b' + 'tail'
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 503 }))

    const error = await transport
      .submit({ ...baseInput, modelId: 'qwen-image', prompt: 'a fox', modelDescriptor: descriptor })
      .catch((cause) => cause)

    expect(error).toBeInstanceOf(DashScopeApiError)
    expect((error as Error).message).toBe(`DashScope API error: 503 - ${'a'.repeat(499)}b`)
  })
})
