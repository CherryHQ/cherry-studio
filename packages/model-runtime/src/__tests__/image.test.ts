import { describe, expect, it, vi } from 'vitest'

import { createPaintingGenerateError, PaintingGenerateError } from '../errors'
import {
  buildGeminiGenerateImageParams,
  buildImageRequest,
  buildVendorProviderOptions,
  createAihubmixFluxTransport,
  createCoreImageTransports,
  createDashScopeTransport,
  createDmxapiTransport,
  createGatewayGeminiImageModel,
  createImageGenerationModel,
  createImageTransportRegistry,
  createModelscopeTransport,
  createOllamaTransport,
  createOvmsTransport,
  createPpioTransport,
  createTokenhubTransport,
  dmxapiUsesCustomTransport,
  fileToDataUrl,
  isGatewayGeminiImageModel,
  MinimaxImageModel,
  readErrorMessage,
  SiliconImageModel,
  splitParamValues,
  WIRE_REGISTRY
} from '../providers'
import {
  formatApiHost,
  nativeBindingFor,
  normalizeAspectRatio,
  normalizeImageSize,
  normalizePixelSize,
  parseDataUrl,
  resolveAihubmixChatRoute,
  resolveDmxapiChatRoute,
  withoutTrailingApiVersion
} from '../wire'

describe('@cherrystudio/model-runtime/providers (image & transport)', () => {
  it('parses data URLs and normalizes pixel sizes, aspect ratios, and image options', () => {
    expect(parseDataUrl('data:image/png;base64,QUJD')).toEqual({
      mediaType: 'image/png',
      isBase64: true,
      data: 'QUJD'
    })
    expect(normalizePixelSize(' 1536×1024 ')).toBe('1536x1024')
    expect(normalizeImageSize('auto')).toBe('auto')
    expect(normalizeAspectRatio('ASPECT_16_9')).toBe('16:9')
    expect(nativeBindingFor('numImages')).toEqual({ option: 'n' })
    expect(fileToDataUrl({ type: 'file', data: new Uint8Array([65, 66]), mediaType: 'image/png' })).toBe(
      'data:image/png;base64,QUI='
    )
    expect(
      splitParamValues({
        numImages: 2,
        size: '1024×1024',
        aspectRatio: 'ASPECT_16_9',
        guidanceScale: 7.5,
        empty: ''
      })
    ).toEqual({
      structured: { n: 2, size: '1024x1024', aspectRatio: '16:9' },
      vendorBag: { guidanceScale: 7.5 }
    })
    expect(buildGeminiGenerateImageParams()).toEqual({ responseModalities: ['TEXT', 'IMAGE'] })
  })

  it('builds URL hosts, gateway chat routes, and painting errors cleanly', () => {
    expect(formatApiHost('https://api.example.com/')).toBe('https://api.example.com/v1')
    expect(formatApiHost('https://api.example.com#')).toBe('https://api.example.com')
    expect(withoutTrailingApiVersion('https://tokenhub.tencentmaas.com/v1')).toBe('https://tokenhub.tencentmaas.com')

    expect(resolveAihubmixChatRoute('claude-sonnet-4-5')).toEqual({
      endpointType: 'anthropic-messages',
      providerOptionsKey: 'anthropic'
    })
    expect(resolveDmxapiChatRoute('gemini-2.5-flash')).toEqual({
      endpointType: 'google-generate-content',
      providerOptionsKey: 'google'
    })

    const err = createPaintingGenerateError('REMOTE_ERROR', { message: 'upstream failed' })
    expect(err).toBeInstanceOf(PaintingGenerateError)
    expect(err.code).toBe('REMOTE_ERROR')
  })

  it('builds mapped and passthrough vendor provider options', () => {
    expect(buildImageRequest({ numInferenceSteps: 12 }, WIRE_REGISTRY.ollama.profile)).toEqual({ steps: 12 })
    expect(
      buildVendorProviderOptions('aihubmix', { quality: 'high', seed: 7 }, WIRE_REGISTRY.aihubmix, {
        quality: 'high',
        imageResolution: '2K'
      })
    ).toEqual({
      aihubmix: { imageResolution: '2K', quality: 'high', seed: 7 },
      openai: { quality: 'high', seed: 7 }
    })
  })

  it('drives sync and polling image generation transports with abort support', async () => {
    const syncModel = createImageGenerationModel('m1', {
      provider: 'test',
      transport: { submit: async () => ({ imageUrls: ['https://example.com/1.png'] }) }
    })
    const syncOut = await syncModel.doGenerate({
      prompt: 'cat',
      n: 1,
      size: undefined,
      aspectRatio: undefined,
      seed: undefined,
      providerOptions: {},
      files: undefined,
      mask: undefined
    })
    expect(syncOut.images).toEqual(['https://example.com/1.png'])

    const poll = vi.fn(async (_id: string, opts: { onProgress?: (p: number) => void }) => {
      opts.onProgress?.(50)
      return ['https://example.com/2.png']
    })
    const onProgress = vi.fn()
    const asyncModel = createImageGenerationModel('m2', {
      provider: 'async',
      transport: { submit: async () => ({ taskId: 'job-1' }), poll }
    })
    const asyncOut = await asyncModel.doGenerate({
      prompt: 'dog',
      n: 1,
      size: undefined,
      aspectRatio: undefined,
      seed: undefined,
      providerOptions: { async: { onProgress } },
      files: undefined,
      mask: undefined
    })
    expect(onProgress).toHaveBeenCalledWith(50)
    expect(asyncOut.images).toEqual(['https://example.com/2.png'])
  })

  it('supports portable transports without undici (Ollama, OVMS, DashScope, ModelScope, PPIO, TokenHub, DMXAPI, Flux)', async () => {
    expect(dmxapiUsesCustomTransport('doubao-seedream-4.0')).toBe(true)
    expect(dmxapiUsesCustomTransport('gpt-image-1')).toBe(false)

    const ollamaFetch = vi.fn(async () => new Response(JSON.stringify({ image: 'QUJD' }), { status: 200 }))
    const ollama = createOllamaTransport({ baseURL: 'http://localhost:11434/api', fetch: ollamaFetch })
    expect(
      await ollama.submit({
        modelId: 'x/z-image-turbo',
        prompt: 'sky',
        n: 1,
        size: '512x512',
        seed: 9,
        files: undefined,
        mask: undefined,
        providerParams: { steps: 4 }
      })
    ).toEqual({ imageUrls: ['QUJD'] })

    const ovmsFetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ b64_json: 'QUI=' }] }), { status: 200 }))
    const ovms = createOvmsTransport({ baseURL: 'http://localhost:8000', fetch: ovmsFetch })
    expect(
      await ovms.submit({
        modelId: 'flux',
        prompt: 'hill',
        n: 1,
        size: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerParams: {}
      })
    ).toEqual({ imageUrls: ['data:image/png;base64,QUI='] })

    const dashFetch = vi.fn(async () => new Response(JSON.stringify({ output: { task_id: 'ds-1' } }), { status: 200 }))
    const dashscope = createDashScopeTransport({ apiKey: 'k', fetch: dashFetch })
    expect(
      await dashscope.submit({
        modelId: 'qwen-image',
        prompt: 'cat',
        n: 1,
        size: '1024x1024',
        seed: 1,
        files: undefined,
        mask: undefined,
        modelDescriptor: { id: 'qwen-image', endpoint: '/api/v1/services/aigc/text2image/image-synthesis' },
        providerParams: {}
      })
    ).toEqual({ taskId: 'ds-1' })

    const msFetch = vi.fn(async () => new Response(JSON.stringify({ task_id: 'ms-1' }), { status: 200 }))
    const modelscope = createModelscopeTransport({ apiKey: 'k', fetch: msFetch })
    expect(
      await modelscope.submit({
        modelId: 'flux',
        prompt: 'cat',
        n: 1,
        size: '1024x1024',
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerParams: {}
      })
    ).toEqual({ taskId: 'ms-1' })

    const ppioFetch = vi.fn(async () => new Response(JSON.stringify({ task_id: 'pp-1' }), { status: 200 }))
    const ppio = createPpioTransport({ apiKey: 'k', fetch: ppioFetch })
    expect(
      await ppio.submit({
        modelId: 'glm-image',
        prompt: 'cat',
        n: 1,
        size: '1024x1024',
        seed: undefined,
        files: undefined,
        mask: undefined,
        modelDescriptor: { id: 'glm-image', endpoint: '/v3/async/glm-image' },
        providerParams: {}
      })
    ).toEqual({ taskId: 'pp-1' })

    const thFetch = vi.fn(
      async () => new Response(JSON.stringify({ data: [{ url: 'https://th/1.png' }] }), { status: 200 })
    )
    const tokenhub = createTokenhubTransport({ apiKey: 'k', fetch: thFetch })
    expect(
      await tokenhub.submit({
        modelId: 'hy-image-v3',
        prompt: 'cat',
        n: 1,
        size: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        modelDescriptor: { id: 'hy-image-v3', endpoint: '/v1/wand/hunyuan-image/v3-generation', isSync: true },
        providerParams: {}
      })
    ).toEqual({ imageUrls: ['https://th/1.png'] })

    const dmxFetch = vi.fn(async () => new Response('', { status: 500, statusText: 'boom' }))
    const dmxapi = createDmxapiTransport({ apiKey: 'k', fetch: dmxFetch, fallbackErrorMessage: 'fallback err' })
    await expect(
      dmxapi.submit({
        modelId: 'unknown-flat',
        prompt: 'cat',
        n: 1,
        size: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerParams: {}
      })
    ).rejects.toMatchObject({ message: 'fallback err' })

    const fluxFetch = vi.fn(
      async () => new Response(JSON.stringify({ output: [{ taskId: 'flux-1' }] }), { status: 200 })
    )
    const flux = createAihubmixFluxTransport({ apiRoot: 'https://aihubmix.com', apiKey: 'k', fetch: fluxFetch })
    expect(
      await flux.submit({
        modelId: 'flux-2-pro',
        prompt: 'mountain',
        n: 1,
        size: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerParams: {}
      })
    ).toEqual({ taskId: 'flux-1' })
  })

  it('resolves core image transport registry cleanly without ComfyUI', () => {
    const registry = createImageTransportRegistry(createCoreImageTransports())
    expect(registry.hasImageTransport('ppio', 'glm-image')).toBe(true)
    expect(registry.hasImageTransport('dmxapi', 'doubao-seedream-4-5')).toBe(true)
    expect(registry.hasImageTransport('comfyui', 'any')).toBe(false)
    expect(registry.resolveImageTransport('dashscope', 'qwen-image', { apiKey: 'k' })).not.toBeNull()
  })

  it('handles MiniMax, SiliconFlow, Gateway Gemini image models, and readErrorMessage', async () => {
    const minimax = new MinimaxImageModel('image-01', {
      provider: 'minimax.image',
      url: ({ path }) => `https://api.minimax.io/v1${path}`,
      headers: () => ({ Authorization: 'Bearer k' }),
      fetch: async () => new Response(JSON.stringify({ data: { image_urls: ['https://img/a.png'] } }), { status: 200 })
    })
    const mmOut = await minimax.doGenerate({
      prompt: 'hi',
      n: 1,
      size: '1024x1024',
      aspectRatio: undefined,
      seed: undefined,
      providerOptions: {},
      files: undefined,
      mask: undefined
    })
    expect(mmOut.images).toEqual(['https://img/a.png'])

    const silicon = new SiliconImageModel('Kolors', {
      provider: 'silicon.image',
      url: ({ path }) => `https://api.siliconflow.cn/v1${path}`,
      headers: () => ({ Authorization: 'Bearer k' }),
      fetch: async () => new Response(JSON.stringify({ images: [{ url: 'https://img/b.png' }] }), { status: 200 })
    })
    const silOut = await silicon.doGenerate({
      prompt: 'hi',
      n: 1,
      size: undefined,
      aspectRatio: undefined,
      seed: undefined,
      providerOptions: {},
      files: undefined,
      mask: undefined
    })
    expect(silOut.images).toEqual(['https://img/b.png'])

    expect(isGatewayGeminiImageModel('google/gemini-2.5-flash-image')).toBe(true)
    const gatewayModel = createGatewayGeminiImageModel(
      {
        specificationVersion: 'v3',
        provider: 'gateway',
        modelId: 'gemini-2.5-flash-image',
        supportedUrls: {},
        doGenerate: async () => ({
          content: [{ type: 'file', mediaType: 'image/png', data: 'QUJD' }],
          finishReason: { unified: 'stop', raw: undefined },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 0, reasoning: 0 }
          },
          warnings: []
        }),
        doStream: async () => {
          throw new Error('unused')
        }
      },
      'gemini-2.5-flash-image'
    )
    const gwOut = await gatewayModel.doGenerate({
      prompt: 'hi',
      n: 1,
      size: undefined,
      aspectRatio: '16:9',
      seed: undefined,
      providerOptions: {},
      files: undefined,
      mask: undefined
    })
    expect(gwOut.images).toEqual(['QUJD'])

    const errRes = new Response(JSON.stringify({ error: { message: 'bad input' } }), { status: 400 })
    expect(await readErrorMessage(errRes)).toBe('bad input')
  })
})
