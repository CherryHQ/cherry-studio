import type { FetchFunction } from '@ai-sdk/provider-utils'
import { describe, expect, it, vi } from 'vitest'

import { createLmStudioAnthropicFetch, fetchLmStudioContextWindow } from '../client'

describe('fetchLmStudioContextWindow', () => {
  it('queries /api/v1/models with no-store cache and forwards headers', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        models: [
          {
            key: 'qwen-model',
            max_context_length: 32768,
            loaded_instances: [{ id: 'qwen-instance', config: { context_length: 4096 } }]
          }
        ]
      })
    )

    const contextWindow = await fetchLmStudioContextWindow({
      baseUrl: 'http://localhost:1234/v1',
      wireModelId: 'qwen-instance',
      headers: { Authorization: 'Bearer secret' },
      fetch: fetchMock
    })

    expect(contextWindow).toBe(4096)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:1234/api/v1/models')
    expect(init?.cache).toBe('no-store')
    expect(init?.headers).toEqual({ Authorization: 'Bearer secret' })
  })

  it('tolerates loaded instances without config.context_length (e.g. embedding models)', async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      Response.json({
        models: [
          {
            key: 'embed-model',
            loaded_instances: [{ id: 'embed-instance', config: {} }]
          },
          {
            key: 'chat-model',
            loaded_instances: [{ id: 'chat-instance', config: { context_length: 4096 } }]
          }
        ]
      })
    )

    expect(
      await fetchLmStudioContextWindow({
        baseUrl: 'http://localhost:1234',
        wireModelId: 'embed-instance',
        fetch: fetchMock
      })
    ).toBeUndefined()

    expect(
      await fetchLmStudioContextWindow({
        baseUrl: 'http://localhost:1234',
        wireModelId: 'chat-instance',
        fetch: fetchMock
      })
    ).toBe(4096)
  })

  it('returns undefined when the metadata endpoint returns an error or invalid payload', async () => {
    const notFound = vi.fn().mockResolvedValue(new Response('', { status: 404 }))
    expect(
      await fetchLmStudioContextWindow({
        baseUrl: 'http://localhost:1234',
        wireModelId: 'qwen-instance',
        fetch: notFound
      })
    ).toBeUndefined()

    const malformed = vi.fn().mockResolvedValue(Response.json({ unexpected: true }))
    expect(
      await fetchLmStudioContextWindow({
        baseUrl: 'http://localhost:1234',
        wireModelId: 'qwen-instance',
        fetch: malformed
      })
    ).toBeUndefined()
  })

  it('propagates caller cancellation instead of degrading to undefined', async () => {
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    const fetchMock = vi.fn().mockRejectedValue(controller.signal.reason)

    await expect(
      fetchLmStudioContextWindow({
        baseUrl: 'http://localhost:1234',
        wireModelId: 'qwen-instance',
        signal: controller.signal,
        fetch: fetchMock
      })
    ).rejects.toThrow('cancelled')
  })
})

describe('createLmStudioAnthropicFetch', () => {
  it('injects an 80% budget from /api/v1/models and reuses the lookup within one request wrapper', async () => {
    const sentBodies: Record<string, unknown>[] = []
    let metadataCalls = 0
    let metadataHeaders: HeadersInit | undefined

    const innerFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/v1/models')) {
        metadataCalls++
        metadataHeaders = init?.headers
        return Response.json({
          models: [
            {
              key: 'qwen-model',
              max_context_length: 32768,
              loaded_instances: [{ id: 'qwen-instance', config: { context_length: 4096 } }]
            }
          ]
        })
      }
      sentBodies.push(JSON.parse(String(init?.body)))
      return Response.json({ ok: true })
    })

    const wrappedFetch = createLmStudioAnthropicFetch({
      baseUrl: 'http://localhost:1234/v1',
      apiKey: 'lm-key',
      extraHeaders: { 'X-Custom': 'yes' },
      fallbackContextWindow: 32768,
      fetch: innerFetch
    })

    await wrappedFetch('http://localhost:1234/v1/messages', {
      method: 'POST',
      body: JSON.stringify({ model: 'qwen-instance', messages: [{ role: 'user', content: 'step 1' }] })
    })
    await wrappedFetch('http://localhost:1234/v1/messages', {
      method: 'POST',
      body: JSON.stringify({ model: 'qwen-instance', messages: [{ role: 'user', content: 'step 2' }] })
    })

    expect(metadataCalls).toBe(1)
    expect(new Headers(metadataHeaders).get('authorization')).toBe('Bearer lm-key')
    expect(new Headers(metadataHeaders).get('x-custom')).toBe('yes')
    expect(sentBodies.map((body) => body.max_tokens)).toEqual([3276, 3276])
  })

  it('skips metadata lookup when max_tokens is already present', async () => {
    const innerFetch = vi.fn<FetchFunction>(async () => Response.json({ ok: true }))
    const wrappedFetch = createLmStudioAnthropicFetch({
      baseUrl: 'http://localhost:1234',
      fetch: innerFetch
    })

    await wrappedFetch('http://localhost:1234/v1/messages', {
      method: 'POST',
      body: JSON.stringify({ model: 'qwen-instance', max_tokens: 128, messages: [] })
    })

    expect(innerFetch).toHaveBeenCalledTimes(1)
    expect(innerFetch.mock.calls[0][0]).toBe('http://localhost:1234/v1/messages')
    expect(JSON.parse(String(innerFetch.mock.calls[0][1]?.body)).max_tokens).toBe(128)
  })

  it('falls back to fallbackContextWindow and then 8192 when /api/v1/models fails', async () => {
    const makeFetch = (fallbackContextWindow?: number) => {
      const bodies: Record<string, unknown>[] = []
      const innerFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/api/v1/models')) return new Response('', { status: 404 })
        bodies.push(JSON.parse(String(init?.body)))
        return Response.json({ ok: true })
      })
      const wrapped = createLmStudioAnthropicFetch({
        baseUrl: 'http://localhost:1234',
        fallbackContextWindow,
        fetch: innerFetch
      })
      return { wrapped, bodies }
    }

    const withFallback = makeFetch(10_000)
    await withFallback.wrapped('http://localhost:1234/v1/messages', {
      method: 'POST',
      body: JSON.stringify({ model: 'qwen-instance', messages: [] })
    })
    expect(withFallback.bodies[0].max_tokens).toBe(8000)

    const withoutFallback = makeFetch(undefined)
    await withoutFallback.wrapped('http://localhost:1234/v1/messages', {
      method: 'POST',
      body: JSON.stringify({ model: 'qwen-instance', messages: [] })
    })
    expect(withoutFallback.bodies[0].max_tokens).toBe(8192)
  })

  it('propagates caller cancellation without sending the /v1/messages request', async () => {
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    const innerFetch = vi.fn().mockRejectedValue(controller.signal.reason)
    const wrappedFetch = createLmStudioAnthropicFetch({
      baseUrl: 'http://localhost:1234',
      fetch: innerFetch
    })

    await expect(
      wrappedFetch('http://localhost:1234/v1/messages', {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({ model: 'qwen-instance', messages: [] })
      })
    ).rejects.toThrow('cancelled')

    expect(innerFetch).toHaveBeenCalledTimes(1)
    expect(innerFetch.mock.calls[0][0]).toBe('http://localhost:1234/api/v1/models')
  })
})
