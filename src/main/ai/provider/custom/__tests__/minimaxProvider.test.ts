import { APICallError } from '@ai-sdk/provider'
import { describe, expect, it, vi } from 'vitest'

import { createMinimaxProvider } from '../minimax/minimaxProvider'

// https://github.com/MiniMax-AI/cli/blob/main/src/commands/image/generate.ts — retrieved 2026-10-09.
// MiniMax's official client documents the request fields and URL/base64 response alternatives.
describe('createMinimaxProvider', () => {
  it('posts the complete text-to-image request and parses URL output', async () => {
    const imageUrl = 'https://cdn.example.com/minimax.png'
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { image_urls: [imageUrl] },
          metadata: { success_count: 1, failed_count: 0 },
          base_resp: { status_code: 0, status_msg: 'success' }
        }),
        { headers: { 'content-type': 'application/json' }, status: 200 }
      )
    )
    const provider = createMinimaxProvider({ apiKey: 'sk-test', baseURL: 'https://api.minimax.io/v1', fetch })

    const result = await provider.imageModel('image-01').doGenerate({
      prompt: 'a lighthouse in a storm',
      n: 3,
      size: '768x1024',
      aspectRatio: '3:4',
      seed: 0,
      files: undefined,
      mask: undefined,
      providerOptions: {
        minimax: {
          outputFormat: 'url',
          promptEnhancement: false,
          addWatermark: false
        }
      }
    })

    expect(fetch).toHaveBeenCalledWith(
      'https://api.minimax.io/v1/image_generation',
      expect.objectContaining({ method: 'POST' })
    )
    const sent = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(sent).toEqual({
      model: 'image-01',
      prompt: 'a lighthouse in a storm',
      n: 3,
      width: 768,
      height: 1024,
      aspect_ratio: '3:4',
      seed: 0,
      response_format: 'url',
      prompt_optimizer: false,
      aigc_watermark: false
    })
    expect(result.images).toEqual([imageUrl])
  })

  it('uploads image inputs as MiniMax character subject references', async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { image_urls: ['https://cdn.example.com/result.png'] },
          base_resp: { status_code: 0, status_msg: 'success' }
        }),
        { headers: { 'content-type': 'application/json' }, status: 200 }
      )
    )
    const provider = createMinimaxProvider({ apiKey: 'sk-test', baseURL: 'https://api.minimaxi.com/v1', fetch })

    await provider.imageModel('image-01').doGenerate({
      prompt: 'keep both characters',
      n: 1,
      size: undefined,
      aspectRatio: undefined,
      seed: undefined,
      files: [
        { type: 'url', url: 'https://cdn.example.com/character.jpg' },
        { type: 'file', mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) }
      ],
      mask: undefined,
      providerOptions: {}
    })

    const sent = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(sent.subject_reference).toEqual([
      { type: 'character', image_file: 'https://cdn.example.com/character.jpg' },
      { type: 'character', image_file: 'data:image/png;base64,AQID' }
    ])
  })

  it('parses base64 output from the China endpoint', async () => {
    const image = 'aGVsbG8='
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: { image_base64: [image] }, base_resp: { status_code: 0 } }), {
        headers: { 'content-type': 'application/json' },
        status: 200
      })
    )
    const provider = createMinimaxProvider({ apiKey: 'sk-test', baseURL: 'https://api.minimaxi.com/v1', fetch })

    const result = await provider.imageModel('image-01-live').doGenerate({
      prompt: 'a watercolor garden',
      n: 1,
      size: undefined,
      aspectRatio: '1:1',
      seed: undefined,
      files: undefined,
      mask: undefined,
      providerOptions: { minimax: { outputFormat: 'base64' } }
    })

    expect(fetch).toHaveBeenCalledWith(
      'https://api.minimaxi.com/v1/image_generation',
      expect.objectContaining({ method: 'POST' })
    )
    expect(result.images).toEqual([image])
  })

  it.each([
    {},
    { base_resp: { status_code: 0 }, data: { image_urls: [] } },
    { base_resp: { status_code: 0 }, data: { image_urls: [''] } },
    { base_resp: { status_code: '0' }, data: { image_urls: ['https://images.example/result.png'] } },
    { base_resp: { status_code: 1004, status_msg: 'Authentication failed' } }
  ])('rejects malformed, empty or business-failed responses: %j', async (response) => {
    const provider = createMinimaxProvider({ apiKey: 'key', fetch: async () => Response.json(response) })
    await expect(
      provider.imageModel('image-01').doGenerate({
        prompt: 'a fox',
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {}
      })
    ).rejects.toThrow()
  })

  it('preserves provider and call headers while warning about unsupported masks', async () => {
    const requests: Request[] = []
    const provider = createMinimaxProvider({
      apiKey: 'default',
      headers: { authorization: 'Bearer provider', 'x-provider': 'kept' },
      fetch: async (url, init) => {
        requests.push(new Request(url, init))
        return Response.json({
          base_resp: { status_code: 0 },
          data: { image_urls: ['https://images.example/result.png'] }
        })
      }
    })
    const result = await provider.imageModel('image-01').doGenerate({
      prompt: 'a fox',
      n: 1,
      size: undefined,
      aspectRatio: undefined,
      seed: undefined,
      files: undefined,
      mask: { type: 'file', mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) },
      providerOptions: {},
      headers: { Authorization: 'Bearer call', 'x-call': 'kept' }
    })
    expect(requests[0].headers.get('authorization')).toBe('Bearer call')
    expect(requests[0].headers.get('x-provider')).toBe('kept')
    expect(requests[0].headers.get('x-call')).toBe('kept')
    expect(result.warnings).toContainEqual({ type: 'unsupported', feature: 'mask' })
    expect(await requests[0].json()).not.toHaveProperty('mask')
  })

  it('surfaces MiniMax base_resp business errors when HTTP 200 returns data: null', async () => {
    const provider = createMinimaxProvider({
      apiKey: 'key',
      fetch: async () =>
        Response.json({
          id: 'req-1',
          data: null,
          base_resp: { status_code: 1008, status_msg: 'insufficient balance' }
        })
    })
    let error: unknown
    try {
      await provider.imageModel('image-01').doGenerate({
        prompt: 'a fox',
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {}
      })
    } catch (cause) {
      error = cause
    }
    expect(APICallError.isInstance(error)).toBe(true)
    expect(error).toMatchObject({ statusCode: 200, message: 'insufficient balance' })
  })

  it('parses URL output when sibling image_base64 field is null', async () => {
    const provider = createMinimaxProvider({
      apiKey: 'key',
      fetch: async () =>
        Response.json({
          data: { image_urls: ['https://cdn.example.com/a.png'], image_base64: null },
          base_resp: { status_code: 0, status_msg: 'success' }
        })
    })
    const result = await provider.imageModel('image-01').doGenerate({
      prompt: 'a fox',
      n: 1,
      size: undefined,
      aspectRatio: undefined,
      seed: undefined,
      files: undefined,
      mask: undefined,
      providerOptions: {}
    })
    expect(result.images).toEqual(['https://cdn.example.com/a.png'])
  })
})
