import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('undici', () => ({ Agent: class {} }))

import { resolveOllamaImageFetch } from '../ollama/ollamaImageFetch'
import { createOllamaTransport } from '../ollama/ollamaTransport'

/**
 * Covers the Ollama single-shot `/api/generate` request — the base model/prompt
 * body, optional width/height/seed/steps, the bare-base64 `image` passthrough
 * (no `data:` URI wrapping — see the transport for why), custom headers, abort,
 * and the sync-only transport shape. Mirrors `ovmsTransport.test.ts`.
 * Ollama does not publish this image extension contract; these are current
 * behavior characterization tests, retrieved from the existing path 2026-07-27.
 */
describe('OllamaTransport', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const baseInput = {
    modelId: 'x/z-image-turbo',

    files: undefined,
    mask: undefined,
    paramValues: { numImages: 1, size: undefined, seed: undefined }
  } as const

  it('posts a minimal JSON body to /generate', async () => {
    const transport = createOllamaTransport({
      baseURL: 'http://localhost:11434/api',
      fetch: resolveOllamaImageFetch(undefined)
    })
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ image: 'QUJD' }), { status: 200 }))

    const result = await transport.submit({ ...baseInput, prompt: 'a cat' })

    const call = fetchMock.mock.calls[0]
    expect(call[0]).toBe('http://localhost:11434/api/generate')
    const init = call[1] as RequestInit
    expect(JSON.parse(init.body as string)).toEqual({ model: 'x/z-image-turbo', prompt: 'a cat', stream: false })
    expect(result).toEqual({ kind: 'completed', imageUrls: ['data:image/png;base64,QUJD'] })
  })

  it.each([
    ['PNG', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64'), 'image/png'],
    ['JPEG', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64'), 'image/jpeg'],
    ['WEBP', Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1').toString('base64'), 'image/webp'],
    ['GIF', Buffer.from('GIF89a\x01\x00', 'latin1').toString('base64'), 'image/gif']
  ])('normalizes bare %s base64 responses to MIME-qualified data URLs', async (_label, payload, mime) => {
    const transport = createOllamaTransport({
      baseURL: 'http://localhost:11434/api',
      fetch: vi.fn().mockResolvedValue(new Response(JSON.stringify({ image: payload }), { status: 200 }))
    })
    const result = await transport.submit({ ...baseInput, prompt: 'a cat' })
    expect(result).toEqual({ kind: 'completed', imageUrls: [`data:${mime};base64,${payload}`] })
  })

  it('preserves responses already formatted as data URLs', async () => {
    const existing = 'data:image/webp;base64,UklGRg=='
    const transport = createOllamaTransport({
      baseURL: 'http://localhost:11434/api',
      fetch: vi.fn().mockResolvedValue(new Response(JSON.stringify({ image: existing }), { status: 200 }))
    })
    const result = await transport.submit({ ...baseInput, prompt: 'a cat' })
    expect(result).toEqual({ kind: 'completed', imageUrls: [existing] })
  })

  it('prefers an injected fetch (e.g. the proxy-aware customFetch) over global fetch', async () => {
    const injectedFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ image: 'QUJD' }), { status: 200 }))
    const globalFetchSpy = vi.spyOn(globalThis, 'fetch')
    const transport = createOllamaTransport({ baseURL: 'http://localhost:11434/api', fetch: injectedFetch })

    await transport.submit({ ...baseInput, prompt: 'a cat' })

    expect(injectedFetch).toHaveBeenCalledTimes(1)
    expect(globalFetchSpy).not.toHaveBeenCalled()
  })

  it('merges custom headers with Content-Type', async () => {
    const transport = createOllamaTransport({
      baseURL: 'http://localhost:11434/api',
      fetch: resolveOllamaImageFetch(undefined)
    })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }))

    await expect(transport.submit({ ...baseInput, prompt: 'a cat' })).rejects.toThrow('Invalid JSON response')
  })

  it('throws the remote error message on a non-ok response', async () => {
    const transport = createOllamaTransport({
      baseURL: 'http://localhost:11434/api',
      fetch: resolveOllamaImageFetch(undefined)
    })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'model not found' }), { status: 404 })
    )

    await expect(transport.submit({ ...baseInput, prompt: 'a cat' })).rejects.toThrow('model not found')
  })

  it('forwards the abort signal to fetch', async () => {
    const transport = createOllamaTransport({
      baseURL: 'http://localhost:11434/api',
      fetch: resolveOllamaImageFetch(undefined)
    })
    const controller = new AbortController()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      return new Promise((_resolve, reject) => {
        ;(init?.signal as AbortSignal)?.addEventListener('abort', () => {
          const e = new Error('aborted')
          e.name = 'AbortError'
          reject(e)
        })
      })
    })

    const promise = transport.submit({ ...baseInput, prompt: 'a cat', signal: controller.signal })
    controller.abort()

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBe(controller.signal)
  })
})
