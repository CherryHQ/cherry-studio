import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { describe, expect, it } from 'vitest'

import { RegistryLoader } from '@cherrystudio/provider-registry/node'
import { formatApiHost } from '@shared/utils/api'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import {
  createImageCustomParamsFetch,
  extractImageCustomParameters,
  mergeImageCustomCanonicalParams,
  mergeImageCustomProviderOptions,
  mergePassthroughImageCustomParams,
  selectImageCustomBodyParams,
  stripDisallowedGifBodyParams,
  stripDisallowedGifCanonicalParams,
  stripDisallowedGifProviderOptions
} from '../../utils/imageCustomParameters'
import { splitParamValues } from '../../utils/imageOptions'
import { buildVendorProviderOptions } from '../custom/wire/buildImageRequest'
import { DEFAULT_DIFFUSION_REGISTRATION, WIRE_REGISTRY } from '../custom/wire/wireProfile'
import { resolveAiSdkProviderId, resolveEffectiveEndpoint, resolveWireModelId } from '../endpoint'

const dataDir = new URL('../../../../../packages/provider-registry/data/', import.meta.url)
const loader = new RegistryLoader({
  models: fileURLToPath(new URL('models.json', dataDir)),
  providers: fileURLToPath(new URL('providers.json', dataDir)),
  providerModels: fileURLToPath(new URL('provider-models.json', dataDir))
})

// Exercise the same canonical bag, wire registration and installed SDK used by AiService.
describe('GPT Image 2.6 OpenAI requests', () => {
  for (const variant of ['flare', 'sunburst']) {
    it.each(['generate', 'edit'] as const)(`${variant} sends the official %s request`, async (mode) => {
      const apiModelId = `gpt-image-2.6-${variant}`
      const offer = loader.findOverride('openai', apiModelId)
      expect(offer?.apiModelId).toBe(apiModelId)
      const preset = loader.findProvider('openai')
      if (!preset || !offer?.apiModelId) throw new Error('Missing official image model offer')
      const runtimeProvider = makeProvider({
        id: 'openai',
        presetProviderId: 'openai',
        defaultChatEndpoint: preset.defaultChatEndpoint ?? undefined,
        endpointConfigs: preset.endpointConfigs
      })
      const model = makeModel({
        id: `openai::${apiModelId}`,
        providerId: 'openai',
        apiModelId: offer.apiModelId,
        endpointTypes: offer.endpointTypes
      })
      const endpoint = resolveEffectiveEndpoint(runtimeProvider, model)
      const sdkProviderId = resolveAiSdkProviderId(runtimeProvider, endpoint.endpointType)
      expect(sdkProviderId).toBe('openai')
      expect(endpoint.baseUrl).toBe('https://api.openai.com')
      const params = { quality: 'low', size: '1536x1024', numImages: 2, background: 'transparent' }
      const { structured, vendorBag } = splitParamValues(params)
      const providerOptions = buildVendorProviderOptions(
        sdkProviderId,
        params,
        WIRE_REGISTRY[sdkProviderId] ?? DEFAULT_DIFFUSION_REGISTRATION,
        vendorBag
      )
      const requests: Request[] = []
      const provider = createOpenAI({
        apiKey: 'local-test-key',
        baseURL: formatApiHost(endpoint.baseUrl),
        fetch: async (input, init) => {
          requests.push(new Request(input, init))
          return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
            headers: { 'content-type': 'application/json' }
          })
        }
      })
      const result = await provider.imageModel(resolveWireModelId(model, endpoint.endpointType)).doGenerate({
        prompt: 'a tiny orange sun',
        n: structured.n!,
        size: structured.size as `${number}x${number}`,
        aspectRatio: undefined,
        seed: undefined,
        files: mode === 'edit' ? [{ type: 'file', mediaType: 'image/png', data: 'QUJD' }] : undefined,
        mask: undefined,
        providerOptions
      })
      expect(requests).toHaveLength(1)
      const request = requests[0]
      expect(request.method).toBe('POST')
      expect(request.url).toBe(`https://api.openai.com/v1/images/${mode === 'edit' ? 'edits' : 'generations'}`)
      if (mode === 'generate') {
        expect(await request.json()).toEqual({
          model: apiModelId,
          prompt: 'a tiny orange sun',
          n: 2,
          size: '1536x1024',
          quality: 'low',
          background: 'transparent'
        })
      } else {
        const body = await request.formData()
        expect(body.get('model')).toBe(apiModelId)
        expect(body.get('prompt')).toBe('a tiny orange sun')
        expect(body.get('n')).toBe('2')
        expect(body.get('size')).toBe('1536x1024')
        expect(body.get('quality')).toBe('low')
        expect(body.get('background')).toBe('transparent')
        const image = body.get('image')
        expect(image).toBeInstanceOf(File)
        if (!(image instanceof File)) throw new Error('Missing image upload')
        expect(image.type).toBe('image/png')
        expect(new Uint8Array(await image.arrayBuffer())).toEqual(new Uint8Array([65, 66, 67]))
        expect(body.has('input_fidelity')).toBe(false)
      }
      expect(result.images).toEqual(['QUJD'])
    })
  }
  it.each(['flare', 'sunburst'])(
    '%s forwards animation settings through the canonical request path',
    async (variant) => {
      const { vendorBag } = splitParamValues({
        outputFormat: 'gif',
        frameCount: 9,
        frameDurationMs: 200,
        complexity: 'low'
      })
      const providerOptions = buildVendorProviderOptions('openai', vendorBag, WIRE_REGISTRY.openai, vendorBag)
      const bodies: unknown[] = []
      const model = createOpenAI({
        apiKey: 'fixture',
        fetch: async (_url, init) => {
          bodies.push(JSON.parse(init?.body as string))
          return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), {
            headers: { 'content-type': 'application/json' }
          })
        }
      }).imageModel(`gpt-image-2.6-${variant}`)
      await model.doGenerate({
        prompt: 'a bouncing sun',
        n: 1,
        size: '1024x1024',
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions
      })
      expect(bodies).toEqual([
        {
          model: `gpt-image-2.6-${variant}`,
          prompt: 'a bouncing sun',
          n: 1,
          size: '1024x1024',
          output_format: 'gif',
          frame_count: 9,
          frame_duration_ms: 200,
          complexity: 'low'
        }
      ])
    }
  )

  it('omits stale animation timing when output switches back to PNG', () => {
    const params = { outputFormat: 'png', frameCount: 9, frameDurationMs: 200, complexity: 'high' }
    const { vendorBag } = splitParamValues(params)
    expect(buildVendorProviderOptions('openai', params, WIRE_REGISTRY.openai, vendorBag)).toEqual({
      openai: { outputFormat: 'png', complexity: 'high' }
    })
  })
})

it.each(['public-esm', 'public-cjs', 'internal-esm', 'internal-cjs'])(
  'preserves successful image edits through %s',
  async (entry) => {
    const require = createRequire(import.meta.url)
    const sdk = entry.endsWith('cjs')
      ? require(entry.startsWith('internal') ? '@ai-sdk/openai/internal' : '@ai-sdk/openai')
      : entry.startsWith('internal')
        ? await import('@ai-sdk/openai/internal')
        : await import('@ai-sdk/openai')
    const settings = {
      apiKey: 'test-key',
      baseURL: 'https://images.test/v1',
      fetch: async () => Response.json({ data: [{ b64_json: 'QUJD' }] })
    }
    const model = entry.startsWith('internal')
      ? new sdk.OpenAIImageModel('gpt-image-1', {
          provider: 'openai.image',
          url: ({ path }: { path: string }) => settings.baseURL + path,
          headers: () => ({}),
          fetch: settings.fetch
        })
      : sdk.createOpenAI(settings).imageModel('gpt-image-1')
    const result = await model.doGenerate({
      prompt: 'edit',
      n: 1,
      size: undefined,
      aspectRatio: undefined,
      seed: undefined,
      files: [{ type: 'file', mediaType: 'image/png', data: 'QUJD' }],
      mask: undefined,
      providerOptions: {}
    })
    expect(result.images).toEqual(['QUJD'])
  }
)

describe('model customParameters wire payloads', () => {
  it('merges customParameters into openai-compatible /v1/images/generations JSON body and respects explicit overrides', async () => {
    const customProviderId = 'custom-openai'
    const customParams = extractImageCustomParameters({
      customParameters: [
        { name: 'quality', type: 'string', value: 'low' },
        { name: 'size', type: 'string', value: '1024x1024' },
        { name: 'output_format', type: 'string', value: 'webp' }
      ]
    })

    const run = async (paramValues: Record<string, unknown>) => {
      const canonical = mergeImageCustomCanonicalParams(paramValues, customParams, {
        registration: DEFAULT_DIFFUSION_REGISTRATION
      })
      const { structured, vendorBag } = splitParamValues(canonical.params)
      const baseOptions = buildVendorProviderOptions(
        customProviderId,
        canonical.params,
        DEFAULT_DIFFUSION_REGISTRATION,
        vendorBag
      )
      const bodyParams = selectImageCustomBodyParams(customParams, canonical.handledKeys, new Set())
      const providerOptions = mergePassthroughImageCustomParams(baseOptions, bodyParams, customProviderId)
      const requests: Request[] = []
      const fetch = createImageCustomParamsFetch(async (input, init) => {
        requests.push(new Request(input, init))
        return Response.json({ data: [{ b64_json: 'QUJD' }] })
      }, bodyParams)
      const provider = createOpenAICompatible({
        name: customProviderId,
        apiKey: 'local-test-key',
        baseURL: 'https://relay.example.test/v1',
        fetch
      })
      await provider.imageModel('gpt-image-2.6-flare').doGenerate({
        prompt: 'a cat',
        n: structured.n ?? 1,
        size: structured.size === 'auto' ? undefined : (structured.size as `${number}x${number}` | undefined),
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions
      })
      return await requests[0].json()
    }

    expect(await run({ size: 'auto' })).toMatchObject({
      model: 'gpt-image-2.6-flare',
      prompt: 'a cat',
      n: 1,
      size: '1024x1024',
      quality: 'low',
      output_format: 'webp'
    })
    expect(await run({ quality: 'high', size: '1536x1024' })).toMatchObject({
      model: 'gpt-image-2.6-flare',
      prompt: 'a cat',
      n: 1,
      size: '1536x1024',
      quality: 'high',
      output_format: 'webp'
    })
  })

  it.each(['generate', 'edit'] as const)(
    'forwards quality and non-allowlisted flat customParameters on official openai %s requests',
    async (mode) => {
      const customParams = extractImageCustomParameters({
        customParameters: [
          { name: 'quality', type: 'string', value: 'low' },
          { name: 'user', type: 'string', value: 'ppt-team' },
          { name: 'custom_flag', type: 'string', value: 'enabled' }
        ]
      })
      const canonical = mergeImageCustomCanonicalParams({ size: 'auto' }, customParams, {
        registration: WIRE_REGISTRY.openai
      })
      const { structured, vendorBag } = splitParamValues(canonical.params)
      const providerOptions = buildVendorProviderOptions('openai', canonical.params, WIRE_REGISTRY.openai, vendorBag)
      const bodyParams = selectImageCustomBodyParams(customParams, canonical.handledKeys, new Set())
      const requests: Request[] = []
      const fetch = createImageCustomParamsFetch(async (input, init) => {
        requests.push(new Request(input, init))
        return Response.json({ data: [{ b64_json: 'QUJD' }] })
      }, bodyParams)
      const provider = createOpenAI({
        apiKey: 'local-test-key',
        baseURL: 'https://api.openai.com/v1',
        fetch
      })
      await provider.imageModel('gpt-image-2.6-flare').doGenerate({
        prompt: 'a tiny orange sun',
        n: structured.n ?? 1,
        size: structured.size === 'auto' ? undefined : (structured.size as `${number}x${number}` | undefined),
        aspectRatio: undefined,
        seed: undefined,
        files: mode === 'edit' ? [{ type: 'file', mediaType: 'image/png', data: 'QUJD' }] : undefined,
        mask: undefined,
        providerOptions
      })
      expect(requests).toHaveLength(1)
      if (mode === 'generate') {
        expect(await requests[0].json()).toEqual({
          model: 'gpt-image-2.6-flare',
          prompt: 'a tiny orange sun',
          n: 1,
          quality: 'low',
          user: 'ppt-team',
          custom_flag: 'enabled'
        })
      } else {
        const form = await requests[0].formData()
        expect(form.get('model')).toBe('gpt-image-2.6-flare')
        expect(form.get('prompt')).toBe('a tiny orange sun')
        expect(form.get('quality')).toBe('low')
        expect(form.get('user')).toBe('ppt-team')
        expect(form.get('custom_flag')).toBe('enabled')
        expect(form.get('image')).toBeInstanceOf(File)
      }
    }
  )

  it.each(['generate', 'edit'] as const)(
    'protects native and skeleton fields inside provider-scoped JSON on openai-compatible %s',
    async (mode) => {
      const customProviderId = 'custom-openai'
      const customParams = extractImageCustomParameters({
        customParameters: [
          {
            name: customProviderId,
            type: 'json',
            value: JSON.stringify({
              n: 4,
              size: '1024x1024',
              model: 'hijack',
              prompt: 'hijack',
              image: 'hijack',
              mask: 'hijack',
              quality: 'low'
            })
          }
        ]
      })
      const canonical = mergeImageCustomCanonicalParams({ numImages: 1, size: '1536x1024' }, customParams, {
        registration: DEFAULT_DIFFUSION_REGISTRATION
      })
      const { structured, vendorBag } = splitParamValues(canonical.params)
      const baseOptions = buildVendorProviderOptions(
        customProviderId,
        canonical.params,
        DEFAULT_DIFFUSION_REGISTRATION,
        vendorBag
      )
      const mergedOptions = mergeImageCustomProviderOptions(baseOptions, customParams, {
        providerId: customProviderId,
        deliveryKey: customProviderId,
        registration: DEFAULT_DIFFUSION_REGISTRATION,
        params: canonical.params,
        structured
      })
      const bodyParams = selectImageCustomBodyParams(customParams, canonical.handledKeys, mergedOptions.namespaceKeys)
      const requests: Request[] = []
      const fetch = createImageCustomParamsFetch(async (input, init) => {
        requests.push(new Request(input, init))
        return Response.json({ data: [{ b64_json: 'QUJD' }] })
      }, bodyParams)
      const provider = createOpenAICompatible({
        name: customProviderId,
        apiKey: 'local-test-key',
        baseURL: 'https://relay.example.test/v1',
        fetch
      })
      await provider.imageModel('gpt-image-2.6-flare').doGenerate({
        prompt: 'real prompt',
        n: structured.n ?? 1,
        size: structured.size as `${number}x${number}`,
        aspectRatio: undefined,
        seed: undefined,
        files: mode === 'edit' ? [{ type: 'file', mediaType: 'image/png', data: 'QUJD' }] : undefined,
        mask: undefined,
        providerOptions: mergedOptions.providerOptions
      })
      expect(requests).toHaveLength(1)
      if (mode === 'generate') {
        expect(await requests[0].json()).toMatchObject({
          model: 'gpt-image-2.6-flare',
          prompt: 'real prompt',
          n: 1,
          size: '1536x1024',
          quality: 'low'
        })
      } else {
        const form = await requests[0].formData()
        expect(form.get('model')).toBe('gpt-image-2.6-flare')
        expect(form.get('prompt')).toBe('real prompt')
        expect(form.get('n')).toBe('1')
        expect(form.get('size')).toBe('1536x1024')
        expect(form.get('quality')).toBe('low')
        expect(form.get('image')).toBeInstanceOf(File)
      }
    }
  )

  it('sends one request for dall-e-3 and n=1 for gpt-image-2.5-flare after clearing fallback numImages', async () => {
    const run = async (modelId: string) => {
      const { structured } = splitParamValues({ numImages: undefined, quality: 'low' })
      const requests: Request[] = []
      const provider = createOpenAI({
        apiKey: 'local-test-key',
        baseURL: 'https://api.openai.com/v1',
        fetch: async (input, init) => {
          requests.push(new Request(input, init))
          return Response.json({ data: [{ b64_json: 'QUJD' }] })
        }
      })
      await provider.imageModel(modelId).doGenerate({
        prompt: 'a tree',
        n: structured.n ?? 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {}
      })
      return requests
    }

    const dalleRequests = await run('dall-e-3')
    expect(dalleRequests).toHaveLength(1)

    const flareRequests = await run('gpt-image-2.5-flare')
    expect(flareRequests).toHaveLength(1)
    expect(await flareRequests[0].json()).toMatchObject({ model: 'gpt-image-2.5-flare', n: 1 })
  })

  it('strips GIF defaults on official OpenAI edit requests without throwing AI_InvalidArgumentError', async () => {
    const customParams = extractImageCustomParameters({
      customParameters: [
        { name: 'output_format', type: 'string', value: 'gif' },
        {
          name: 'openai',
          type: 'json',
          value: JSON.stringify({ outputFormat: 'gif', frameCount: 9, quality: 'low' })
        }
      ]
    })
    const canonical = mergeImageCustomCanonicalParams({}, customParams, { registration: WIRE_REGISTRY.openai })
    const effectiveParams = stripDisallowedGifCanonicalParams(canonical.params, customParams, canonical.handledKeys)
    const { structured, vendorBag } = splitParamValues(effectiveParams)
    const baseOptions = buildVendorProviderOptions('openai', effectiveParams, WIRE_REGISTRY.openai, vendorBag)
    const mergedOptions = mergeImageCustomProviderOptions(baseOptions, customParams, {
      providerId: 'openai',
      deliveryKey: 'openai',
      registration: WIRE_REGISTRY.openai,
      params: effectiveParams,
      structured
    })
    const providerOptions = stripDisallowedGifProviderOptions(mergedOptions.providerOptions)
    const bodyParams = stripDisallowedGifBodyParams(
      selectImageCustomBodyParams(customParams, canonical.handledKeys, mergedOptions.namespaceKeys)
    )
    const requests: Request[] = []
    const fetch = createImageCustomParamsFetch(async (input, init) => {
      requests.push(new Request(input, init))
      return Response.json({ data: [{ b64_json: 'QUJD' }] })
    }, bodyParams)
    const provider = createOpenAI({ apiKey: 'local-test-key', baseURL: 'https://api.openai.com/v1', fetch })
    await provider.imageModel('gpt-image-2.6-flare').doGenerate({
      prompt: 'edit sun',
      n: structured.n ?? 1,
      size: undefined,
      aspectRatio: undefined,
      seed: undefined,
      files: [{ type: 'file', mediaType: 'image/png', data: 'QUJD' }],
      mask: undefined,
      providerOptions
    })
    const form = await requests[0].formData()
    expect(form.get('quality')).toBe('low')
    expect(form.has('output_format')).toBe(false)
    expect(form.has('frame_count')).toBe(false)
    expect(form.has('frame_duration_ms')).toBe(false)
  })

  it('keeps forced GIF auto size while letting static auto size accept model defaults', async () => {
    const customParams = extractImageCustomParameters({
      customParameters: [
        { name: 'size', type: 'string', value: '1024x1024' },
        { name: 'openai', type: 'json', value: JSON.stringify({ size: '1024x1024' }) }
      ]
    })
    const run = async (paramValues: Record<string, unknown>, lockAutoSize: boolean) => {
      const canonical = mergeImageCustomCanonicalParams(paramValues, customParams, {
        registration: WIRE_REGISTRY.openai,
        lockAutoSize
      })
      const { structured, vendorBag } = splitParamValues(canonical.params)
      const baseOptions = buildVendorProviderOptions('openai', canonical.params, WIRE_REGISTRY.openai, vendorBag)
      const mergedOptions = mergeImageCustomProviderOptions(baseOptions, customParams, {
        providerId: 'openai',
        deliveryKey: 'openai',
        registration: WIRE_REGISTRY.openai,
        params: canonical.params,
        structured,
        lockAutoSize
      })
      const requests: Request[] = []
      const provider = createOpenAI({
        apiKey: 'local-test-key',
        baseURL: 'https://api.openai.com/v1',
        fetch: async (input, init) => {
          requests.push(new Request(input, init))
          return Response.json({ data: [{ b64_json: 'QUJD' }] })
        }
      })
      await provider.imageModel('gpt-image-2.6-flare').doGenerate({
        prompt: 'a bouncing sun',
        n: structured.n ?? 1,
        size: structured.size === 'auto' ? undefined : (structured.size as `${number}x${number}` | undefined),
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: mergedOptions.providerOptions
      })
      return await requests[0].json()
    }

    const gifBody = await run({ outputFormat: 'gif', frameCount: 4, frameDurationMs: 200, size: 'auto' }, true)
    expect(gifBody).not.toHaveProperty('size')

    const staticBody = await run({ size: 'auto' }, false)
    expect(staticBody).toMatchObject({ size: '1024x1024' })
  })
})
