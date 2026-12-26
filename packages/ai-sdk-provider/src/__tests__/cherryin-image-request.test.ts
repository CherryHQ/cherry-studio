import type { ImageModelV3CallOptions } from '@ai-sdk/provider'
import { describe, expect, it } from 'vitest'

import { createCherryIn } from '../cherryin-provider'

const options: ImageModelV3CallOptions = {
  prompt: 'A red apple',
  n: 1,
  size: '1024x1024',
  aspectRatio: undefined,
  seed: undefined,
  providerOptions: {},
  files: undefined,
  mask: undefined
}

function captureImageRequest(status = 200) {
  const requests: Request[] = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    requests.push(new Request(input, init))
    return new Response(
      JSON.stringify(
        status === 200 ? { created: 1, data: [{ b64_json: 'aW1hZ2U=' }] } : { error: { message: 'denied' } }
      ),
      { status, headers: { 'content-type': 'application/json' } }
    )
  }
  return { provider: createCherryIn({ apiKey: 'test-key', baseURL: 'https://relay.example/v1/', fetch }), requests }
}

describe('CherryIN OpenAI image requests', () => {
  it.each([
    'openai/gpt-image-2.5-flare',
    'openai/gpt-image-2.5-sunburst',
    'openai/gpt-image-2.6-flare',
    'openai/gpt-image-2.6-sunburst',
    'gpt-image-2.6-flare'
  ])('generates %s without the unsupported response_format field', async (modelId) => {
    const { provider, requests } = captureImageRequest()
    const result = await provider.image(modelId).doGenerate({
      ...options,
      providerOptions: { openai: { quality: 'high', outputFormat: 'webp', outputCompression: 80 } },
      headers: { 'X-Request-ID': 'image-case' }
    })

    expect(result.images).toEqual(['aW1hZ2U='])
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe('https://relay.example/v1/images/generations')
    expect(requests[0].headers.get('authorization')).toBe('Bearer test-key')
    expect(requests[0].headers.get('x-request-id')).toBe('image-case')
    expect(await requests[0].json()).toEqual({
      model: modelId,
      prompt: 'A red apple',
      n: 1,
      size: '1024x1024',
      quality: 'high',
      output_format: 'webp',
      output_compression: 80
    })
  })

  it.each(['dall-e-3', 'openai/dall-e-3', 'qwen-image', 'other/gpt-image-2'])(
    'retains explicit base64 response requests for %s',
    async (modelId) => {
      const { provider, requests } = captureImageRequest()
      await provider.imageModel(modelId).doGenerate(options)
      expect(await requests[0].json()).toMatchObject({ model: modelId, response_format: 'b64_json' })
    }
  )

  it('preserves the full model ID, image, mask and options on multipart edits', async () => {
    const { provider, requests } = captureImageRequest()
    const file = { type: 'file' as const, mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) }
    const result = await provider.image('openai/gpt-image-2.6-flare').doGenerate({
      ...options,
      files: [file],
      mask: file,
      providerOptions: { openai: { inputFidelity: 'high', quality: 'high' } }
    })
    expect(result.images).toEqual(['aW1hZ2U='])
    expect(requests[0].url).toBe('https://relay.example/v1/images/edits')
    const form = await requests[0].formData()
    expect(form.get('model')).toBe('openai/gpt-image-2.6-flare')
    expect(form.get('input_fidelity')).toBe('high')
    expect(form.get('quality')).toBe('high')
    expect(form.get('response_format')).toBeNull()
    expect(new Uint8Array(await (form.get('image') as File).arrayBuffer())).toEqual(file.data)
    expect(new Uint8Array(await (form.get('mask') as File).arrayBuffer())).toEqual(file.data)
  })

  it('preserves request cancellation and propagates upstream errors', async () => {
    const { provider, requests } = captureImageRequest(403)
    const controller = new AbortController()
    await expect(
      provider.image('openai/gpt-image-2.6-flare').doGenerate({ ...options, abortSignal: controller.signal })
    ).rejects.toMatchObject({ statusCode: 403, message: 'denied' })
    expect(requests).toHaveLength(1)
    controller.abort()
    expect(requests[0].signal.aborted).toBe(true)
  })
})
