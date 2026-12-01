import { resolve } from 'node:path'

import { net } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { generateImage } from '@cherrystudio/ai-core'
import { extensionRegistry } from '@cherrystudio/ai-core/provider'
import {
  ImageGenerationSupportSchema,
  type ParamValues,
  resolveImageGenerationSupport
} from '@cherrystudio/provider-registry'
import { readModelRegistry, readProviderModelRegistry } from '@cherrystudio/provider-registry/node'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'

import modelCatalog from '../../../../../packages/provider-registry/data/models.json'
import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import type { AiImageRequest } from '../../AiService'
import type { AppProviderSettingsMap } from '../../types'
import { prepareImageRequest } from '../../utils/prepareImageRequest'
import { extensions } from '../extensions'
import { resolveImageExecutionTarget } from '../imageExecutionTarget'
import { buildSdkImageOptions, resolveSdkImageConfig } from '../imageSdk'
import { registryImageSupport } from './imageCatalogFixtures'

const { resolveApiKey } = vi.hoisted(() => ({ resolveApiKey: vi.fn() }))
vi.mock('@main/data/services/ProviderService', () => ({ providerService: { resolveApiKey } }))

extensionRegistry.registerAll(extensions)
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD1sAAAAASUVORK5CYII='
const requests: Request[] = []
const registryDirectory = resolve('packages/provider-registry/data')
const registryModels = readModelRegistry(resolve(registryDirectory, 'models.json')).models
const registryOverrides = readProviderModelRegistry(resolve(registryDirectory, 'provider-models.json')).overrides

function openRouterSupport(apiModelId: string) {
  const override = registryOverrides.find((row) => row.providerId === 'openrouter' && row.apiModelId === apiModelId)
  if (!override) throw new Error(`Missing OpenRouter fixture: ${apiModelId}`)
  const base = registryModels.find((row) => row.id === override.modelId)
  const support = resolveImageGenerationSupport(base ?? null, override)
  if (!support) throw new Error(`Missing OpenRouter image capability: ${apiModelId}`)
  return support
}

beforeEach(() => {
  requests.length = 0
  resolveApiKey.mockReturnValue({ value: 'image-key', apiKeySelection: { attribution: 'unknown' } })
  vi.mocked(net.fetch).mockImplementation(async (input, init) => {
    requests.push(new Request(input, init))
    return Response.json({ data: [{ b64_json: PNG }] })
  })
})

async function configuration(
  adapterFamily: string,
  endpointType: EndpointType,
  modelId: string,
  providerInstanceId = `private-${adapterFamily}`
) {
  const provider = makeProvider({
    id: providerInstanceId,
    presetProviderId: adapterFamily,
    defaultChatEndpoint: endpointType,
    endpointConfigs: { [endpointType]: { baseUrl: 'https://image.example/v1', adapterFamily } }
  })
  const model = makeModel({ id: `${provider.id}::${modelId}`, providerId: provider.id, apiModelId: modelId })
  const target = resolveImageExecutionTarget(provider, model, 'generate', { kind: 'unconfigured' })
  if (target.kind !== 'sdk') throw new Error('Expected an SDK delegation fixture')
  return resolveSdkImageConfig(provider, model, target, undefined)
}

function request(paramValues: ParamValues, overrides: Partial<AiImageRequest> = {}): AiImageRequest {
  return { prompt: 'a red circle', paramValues, cleanupPolicy: 'delete_when_unreferenced', ...overrides }
}

describe('prepared image connections', () => {
  const provider = makeProvider({
    id: 'private-openai',
    presetProviderId: 'openai',
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://image.example/v1', adapterFamily: 'openai' }
    }
  })
  const model = makeModel({
    id: 'private-openai::gpt-image-1',
    providerId: provider.id,
    apiModelId: 'gpt-image-1',
    endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]
  })

  it('rejects a changed connection or wire model before credential selection', async () => {
    const target = resolveImageExecutionTarget(provider, model, 'generate', { kind: 'unconfigured' })
    if (target.kind === 'unavailable') throw new Error(target.message)
    resolveApiKey.mockClear()
    for (const [currentProvider, currentModel] of [
      [makeProvider({ ...provider, id: 'another-instance' }), model],
      [makeProvider({ ...provider, presetProviderId: 'another-preset' }), model],
      [
        makeProvider({
          ...provider,
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://changed.example/v1', adapterFamily: 'openai' }
          }
        }),
        model
      ],
      [
        makeProvider({
          ...provider,
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: {
              baseUrl: 'https://image.example/v1',
              adapterFamily: 'openai-compatible'
            }
          }
        }),
        model
      ],
      [provider, makeModel({ ...model, apiModelId: 'different-wire-model' })]
    ] as const) {
      await expect(resolveSdkImageConfig(currentProvider, currentModel, target, undefined)).rejects.toThrow(
        'connection changed after preparation'
      )
    }
    expect(resolveApiKey).not.toHaveBeenCalled()
    expect(requests).toEqual([])
  })

  it('keeps the prepared route while selecting fresh credentials for each invocation', async () => {
    const target = resolveImageExecutionTarget(provider, model, 'generate', { kind: 'unconfigured' })
    if (target.kind === 'unavailable') throw new Error(target.message)
    for (const key of ['first-key', 'rotated-key']) {
      resolveApiKey.mockReturnValue({ value: key, apiKeySelection: { attribution: 'unknown' } })
      const { sdkConfig } = await resolveSdkImageConfig(provider, model, target, undefined)
      await generateImage<AppProviderSettingsMap>(
        sdkConfig.providerId,
        sdkConfig.providerSettings,
        buildSdkImageOptions(request({}), sdkConfig, undefined)
      )
    }
    expect(requests.map((request) => request.headers.get('authorization'))).toEqual([
      'Bearer first-key',
      'Bearer rotated-key'
    ])
    expect(requests.map((request) => new URL(request.url).origin)).toEqual([
      'https://image.example',
      'https://image.example'
    ])
  })
})

describe('canonical request to actual SDK image model', () => {
  // https://doc.dmxapi.cn/img-25flash-images.html — retrieved 2026-10-09.
  // https://ai.google.dev/api/generate-content#ImageConfig — retrieved 2026-10-09.
  it('delivers the DMX Gemini 2.5 square capability through its existing native protocol', async () => {
    const support = registryImageSupport('dmxapi', 'gemini-2.5-flash-image')
    if (!support) throw new Error('Missing DMX Gemini 2.5 producer fixture')
    const { sdkConfig } = await configuration('dmxapi', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'gemini-2.5-flash-image')
    vi.mocked(net.fetch).mockImplementation(async (input, init) => {
      requests.push(new Request(input, init))
      return Response.json({
        candidates: [
          {
            content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: PNG } }] },
            finishReason: 'STOP'
          }
        ]
      })
    })
    for (const hasImages of [false, true]) {
      const inputImages = hasImages ? [`data:image/png;base64,${PNG}`] : undefined
      for (const params of [{ size: '1x1' }, { aspectRatio: '16:9' }, { imageResolution: '2K' }] as const) {
        expect(() => prepareImageRequest(request(params, { inputImages }), support)).toThrow()
      }
      const { request: prepared } = prepareImageRequest(request({ aspectRatio: '1:1' }, { inputImages }), support)
      const index = requests.length
      const result = await generateImage<AppProviderSettingsMap>(
        sdkConfig.providerId,
        sdkConfig.providerSettings,
        buildSdkImageOptions(prepared, sdkConfig, undefined)
      )
      expect(new URL(requests[index].url).pathname).toBe('/v1beta/models/gemini-2.5-flash-image:generateContent')
      const body = await requests[index].json()
      expect(body.generationConfig.imageConfig).toEqual({ aspectRatio: '1:1' })
      expect(body).not.toHaveProperty('size')
      if (hasImages) {
        expect(body.contents[0].parts).toEqual(
          expect.arrayContaining([expect.objectContaining({ inlineData: { mimeType: 'image/png', data: PNG } })])
        )
      }
      expect(result.images[0].base64).toBe(PNG)
    }
  })

  // https://ai.google.dev/gemini-api/docs/generate-content/image-generation — retrieved 2026-10-09.
  it.each(['gemini-2-5-flash-image', 'gemini-2-5-flash-image-preview'])(
    '%s does not advertise Gemini 3-only output resolution controls',
    (modelId) => {
      const model = registryModels.find((row) => row.id === modelId)
      if (!model?.imageGeneration) throw new Error('Missing Gemini 2.5 producer fixture')
      for (const hasImages of [false, true]) {
        const inputImages = hasImages ? [`data:image/png;base64,${PNG}`] : undefined
        for (const imageResolution of ['1K', '2K', '4K'] as const) {
          expect(() =>
            prepareImageRequest(request({ imageResolution }, { inputImages }), model.imageGeneration)
          ).toThrow()
        }
        expect(
          prepareImageRequest(request({ aspectRatio: '16:9' }, { inputImages }), model.imageGeneration).request
            .paramValues
        ).toEqual({ aspectRatio: '16:9' })
      }
      expect(requests).toEqual([])
    }
  )

  // https://developers.openai.com/api/reference/resources/images — retrieved 2026-10-09.
  it.each(['openai', 'dmxapi', 'newapi'])(
    'delivers %s output encoding options on both generation and edits',
    async (adapterFamily) => {
      const { sdkConfig } = await configuration(adapterFamily, ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, 'gpt-image-1.5')
      for (const hasImages of [false, true]) {
        const index = requests.length
        const result = await generateImage<AppProviderSettingsMap>(
          sdkConfig.providerId,
          sdkConfig.providerSettings,
          buildSdkImageOptions(
            request(
              { outputFormat: 'webp', outputCompression: 0 },
              {
                inputImages: hasImages ? [`data:image/png;base64,${PNG}`] : undefined
              }
            ),
            sdkConfig,
            undefined
          )
        )
        if (hasImages) {
          const body = await requests[index].formData()
          expect(body.get('output_format')).toBe('webp')
          expect(body.get('output_compression')).toBe('0')
        } else {
          const body = await requests[index].json()
          expect(body).toMatchObject({ output_format: 'webp', output_compression: 0 })
          expect(body).not.toHaveProperty('outputFormat')
        }
        expect(result.images[0].base64).toBe(PNG)
      }
    }
  )

  // https://vercel.com/docs/ai-gateway/models-and-providers/provider-options — retrieved 2026-10-09.
  it('places Gateway OpenAI controls in the provider namespace, not Gateway routing settings', async () => {
    vi.mocked(net.fetch).mockImplementation(async (input, init) => {
      requests.push(new Request(input, init))
      return Response.json({ images: [PNG] })
    })
    const { sdkConfig } = await configuration('gateway', ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, 'openai/gpt-image-1')
    const result = await generateImage<AppProviderSettingsMap>(
      sdkConfig.providerId,
      sdkConfig.providerSettings,
      buildSdkImageOptions(
        request({ quality: 'high', background: 'transparent', moderation: 'low' }),
        sdkConfig,
        undefined
      )
    )
    const body = await requests[0].json()
    expect(body.providerOptions).toEqual({ openai: { quality: 'high', background: 'transparent', moderation: 'low' } })
    expect(result.images[0].base64).toBe(PNG)
  })

  // https://openrouter.ai/docs/guides/overview/multimodal/image-generation — retrieved 2026-10-08.
  // https://developers.openai.com/api/reference/resources/images/methods/generate — moderation values, retrieved 2026-10-08.
  it.each([
    // https://openrouter.ai/api/v1/images/models/black-forest-labs/flux.2-flex/endpoints — retrieved 2026-10-08.
    ['black-forest-labs/flux.2-flex', 'black-forest-labs/us-3', 'safetyTolerance', 'safety_tolerance', [0, 5]],
    // https://openrouter.ai/api/v1/images/models/black-forest-labs/flux.2-pro/endpoints — retrieved 2026-10-08.
    ['black-forest-labs/flux.2-pro', 'black-forest-labs', 'safetyTolerance', 'safety_tolerance', [0, 5]],
    // https://openrouter.ai/api/v1/images/models/openai/gpt-image-1/endpoints — retrieved 2026-10-08.
    ['openai/gpt-image-1', 'openai', 'moderation', 'moderation', ['auto', 'low']],
    // https://openrouter.ai/api/v1/images/models/openai/gpt-image-1-mini/endpoints — retrieved 2026-10-08.
    ['openai/gpt-image-1-mini', 'openai', 'moderation', 'moderation', ['auto', 'low']]
  ] as const)(
    'delivers %s vendor parameters in the endpoint namespace',
    async (modelId, slug, key, wireKey, values) => {
      const support = openRouterSupport(modelId)
      const { sdkConfig } = await configuration('openrouter', ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, modelId)
      for (const hasImages of [false, true]) {
        for (const value of values) {
          const { request: prepared } = prepareImageRequest(
            request({ [key]: value }, { inputImages: hasImages ? [`data:image/png;base64,${PNG}`] : undefined }),
            support
          )
          const requestIndex = requests.length
          await generateImage<AppProviderSettingsMap>(
            sdkConfig.providerId,
            sdkConfig.providerSettings,
            buildSdkImageOptions(prepared, sdkConfig, undefined)
          )
          expect(requests[requestIndex].url).toBe('https://image.example/v1/images')
          const body = await requests[requestIndex].json()
          expect(body.model).toBe(modelId)
          expect(body.provider).toEqual({ options: { [slug]: { [wireKey]: value } } })
          expect(body).not.toHaveProperty(key)
          expect(body).not.toHaveProperty(wireKey)
          expect(Boolean(body.input_references?.length)).toBe(hasImages)
        }
      }
    }
  )

  // https://docs.bfl.ml/api-reference/models/generate-or-edit-an-image-with-flux2-%5Bpro%5D.md — retrieved 2026-10-08.
  // https://docs.bfl.ml/api-reference/models/generate-or-edit-an-image-with-flux2-%5Bflex%5D.md — retrieved 2026-10-08.
  it.each(['black-forest-labs/flux.2-flex', 'black-forest-labs/flux.2-pro'])(
    'rejects out-of-contract safety levels for %s before HTTP',
    (modelId) => {
      const support = openRouterSupport(modelId)
      for (const safetyTolerance of [-1, 6, 2.5]) {
        expect(() => prepareImageRequest(request({ safetyTolerance }), support)).toThrow()
      }
    }
  )

  it.each([
    // https://openrouter.ai/api/v1/images/models/google/gemini-2.5-flash-image/endpoints — retrieved 2026-10-08.
    ['google/gemini-2.5-flash-image', []],
    // https://openrouter.ai/api/v1/images/models/google/gemini-3.1-flash-image/endpoints — retrieved 2026-10-08.
    ['google/gemini-3.1-flash-image', ['512', '1K', '2K', '4K']],
    // https://openrouter.ai/api/v1/images/models/google/gemini-3.1-flash-image-preview/endpoints — retrieved 2026-10-08.
    ['google/gemini-3.1-flash-image-preview', ['512', '1K', '2K', '4K']],
    // https://openrouter.ai/api/v1/images/models/google/gemini-3-pro-image/endpoints — retrieved 2026-10-08.
    ['google/gemini-3-pro-image', ['1K', '2K', '4K']],
    // https://openrouter.ai/api/v1/images/models/google/gemini-3-pro-image-preview/endpoints — retrieved 2026-10-08.
    ['google/gemini-3-pro-image-preview', ['1K', '2K', '4K']]
  ] as const)('uses only the OpenRouter resolution vocabulary for %s', async (modelId, allowed) => {
    const support = openRouterSupport(modelId)
    const { sdkConfig } = await configuration('openrouter', ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, modelId)
    for (const hasImages of [false, true]) {
      const inputs = { inputImages: hasImages ? [`data:image/png;base64,${PNG}`] : undefined }
      expect(() => prepareImageRequest(request({ imageResolution: '2K' }, inputs), support)).toThrow()
      for (const resolution of ['auto', '512', '1K', '2K', '4K']) {
        if (!allowed.some((value) => value === resolution)) {
          expect(() => prepareImageRequest(request({ resolution }, inputs), support)).toThrow()
          continue
        }
        const { request: prepared } = prepareImageRequest(request({ resolution }, inputs), support)
        const requestIndex = requests.length
        await generateImage<AppProviderSettingsMap>(
          sdkConfig.providerId,
          sdkConfig.providerSettings,
          buildSdkImageOptions(prepared, sdkConfig, undefined)
        )
        const body = await requests[requestIndex].json()
        expect(body.resolution).toBe(resolution)
        expect(body).not.toHaveProperty('imageResolution')
        expect(body).not.toHaveProperty('image_config')
        expect(body).not.toHaveProperty('size')
      }
    }
  })

  // https://developers.openai.com/api/reference/resources/images/methods/edit — multipart form, retrieved 2026-09-09.
  it.each(['openai', 'openai-compatible', 'aihubmix', 'dmxapi'])(
    'keeps %s SDK multipart boundaries despite provider and per-call Content-Type headers',
    async (adapterFamily) => {
      const provider = makeProvider({
        id: `multipart-${adapterFamily}`,
        presetProviderId: adapterFamily,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        settings: { extraHeaders: { 'CONTENT-TYPE': 'application/json', 'x-provider': 'preserved' } },
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://image.example/v1', adapterFamily }
        }
      })
      const model = makeModel({
        id: `${provider.id}::gpt-image-1`,
        providerId: provider.id,
        apiModelId: 'gpt-image-1',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]
      })
      const target = resolveImageExecutionTarget(provider, model, 'generate', { kind: 'unconfigured' })
      if (target.kind === 'unavailable') throw new Error(target.message)
      const { sdkConfig } = await resolveSdkImageConfig(provider, model, target, undefined)
      const result = await generateImage<AppProviderSettingsMap>(
        sdkConfig.providerId,
        sdkConfig.providerSettings,
        buildSdkImageOptions(
          request(
            {},
            {
              inputImages: [`data:image/png;base64,${PNG}`],
              requestOptions: { headers: { 'Content-Type': 'application/json', 'x-call': 'preserved' } }
            }
          ),
          sdkConfig,
          undefined
        )
      )
      expect(requests).toHaveLength(1)
      expect(requests[0].headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/)
      expect(requests[0].headers.get('x-provider')).toBe('preserved')
      expect(requests[0].headers.get('x-call')).toBe('preserved')
      expect(requests[0].headers.get('authorization')).toBe('Bearer image-key')
      const body = await requests[0].formData()
      const reference = [...body.values()].find((value) => value instanceof File)
      if (!(reference instanceof File)) throw new Error('Missing multipart image input')
      expect(Buffer.from(await reference.arrayBuffer()).toString('base64')).toBe(PNG)
      expect(result.images[0].base64).toBe(PNG)
    }
  )

  // Endpoint ownership is an application contract: the selected endpoint cannot be replaced by chat configuration.
  it.each(['aihubmix', 'dmxapi'] as const)('keeps %s image requests on their selected host', async (adapterFamily) => {
    const provider = makeProvider({
      id: `split-${adapterFamily}`,
      presetProviderId: adapterFamily,
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://chat.example/v1', adapterFamily },
        [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://images.example/v1', adapterFamily }
      }
    })
    const model = makeModel({
      id: `${provider.id}::gpt-image-1`,
      providerId: provider.id,
      apiModelId: 'gpt-image-1',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]
    })
    const target = resolveImageExecutionTarget(provider, model, 'generate', { kind: 'unconfigured' })
    if (target.kind === 'unavailable') throw new Error(target.message)
    const { sdkConfig } = await resolveSdkImageConfig(provider, model, target, undefined)
    await generateImage<AppProviderSettingsMap>(
      sdkConfig.providerId,
      sdkConfig.providerSettings,
      buildSdkImageOptions(request({}), sdkConfig, undefined)
    )
    expect(new URL(requests[0].url).origin).toBe('https://images.example')
  })

  it.each(['aihubmix', 'dmxapi'] as const)(
    'keeps %s Google images on the explicit Google endpoint',
    async (adapterFamily) => {
      vi.mocked(net.fetch).mockImplementation(async (input, init) => {
        requests.push(new Request(input, init))
        return Response.json({
          candidates: [
            {
              content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: PNG } }] },
              finishReason: 'STOP'
            }
          ]
        })
      })
      const provider = makeProvider({
        id: `split-${adapterFamily}`,
        presetProviderId: adapterFamily,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://chat.example/v1', adapterFamily },
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: 'https://google.example/custom/v1beta', adapterFamily }
        }
      })
      const model = makeModel({
        id: `${provider.id}::gemini-3.1-flash-image-preview`,
        providerId: provider.id,
        apiModelId: 'gemini-3.1-flash-image-preview',
        endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]
      })
      const target = resolveImageExecutionTarget(provider, model, 'generate', { kind: 'unconfigured' })
      if (target.kind === 'unavailable') throw new Error(target.message)
      const { sdkConfig } = await resolveSdkImageConfig(provider, model, target, undefined)
      await generateImage<AppProviderSettingsMap>(
        sdkConfig.providerId,
        sdkConfig.providerSettings,
        buildSdkImageOptions(request({}), sdkConfig, undefined)
      )
      expect(requests[0].url).toBe(
        'https://google.example/custom/v1beta/models/gemini-3.1-flash-image-preview:generateContent'
      )
    }
  )

  // https://doc.dmxapi.com/gpt-image.html — retrieved 2026-09-09.
  it('delivers DMXAPI native GPT options to the OpenAI SDK for edits', async () => {
    const { sdkConfig } = await configuration('dmxapi', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'gpt-image-1.5')
    const result = await generateImage<AppProviderSettingsMap>(
      sdkConfig.providerId,
      sdkConfig.providerSettings,
      buildSdkImageOptions(
        request({ quality: 'high' }, { inputImages: [`data:image/png;base64,${PNG}`] }),
        sdkConfig,
        undefined
      )
    )
    expect(requests[0].url).toBe('https://image.example/v1/images/edits')
    expect((await requests[0].formData()).get('quality')).toBe('high')
    expect(result.images[0].base64).toBe(PNG)
  })

  // Google ImageConfig: https://ai.google.dev/api/generate-content#ImageConfig — retrieved 2026-10-08.
  it.each(['google', 'aihubmix', 'dmxapi', 'cherryin'])(
    'delivers declared ratios through Main and %s without turning auto or absence into a ratio',
    async (adapterFamily) => {
      const entry = modelCatalog.models.find((model) => model.id === 'gemini-3-1-flash-image')
      if (!entry) throw new Error('Missing Gemini image catalog fixture')
      const support = ImageGenerationSupportSchema.parse(entry.imageGeneration)
      vi.mocked(net.fetch).mockImplementation(async (input, init) => {
        requests.push(new Request(input, init))
        return Response.json({
          candidates: [
            {
              content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: PNG } }] },
              finishReason: 'STOP'
            }
          ]
        })
      })
      const { sdkConfig } = await configuration(
        adapterFamily,
        adapterFamily === 'dmxapi' ? ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS : ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        'gemini-3.1-flash-image'
      )
      for (const aspectRatio of ['16:9', 'auto', undefined] as const) {
        const { request: prepared } = prepareImageRequest(
          request({ imageResolution: '2K', ...(aspectRatio !== undefined && { aspectRatio }) }),
          support
        )
        expect(prepared.paramValues.aspectRatio).toBe(aspectRatio)
        const requestIndex = requests.length
        const result = await generateImage<AppProviderSettingsMap>(
          sdkConfig.providerId,
          sdkConfig.providerSettings,
          buildSdkImageOptions(prepared, sdkConfig, undefined)
        )
        const body = await requests[requestIndex].json()
        expect(body.generationConfig.imageConfig).toEqual(
          aspectRatio === '16:9' ? { imageSize: '2K', aspectRatio: '16:9' } : { imageSize: '2K' }
        )
        expect(result.images[0].base64).toBe(PNG)
      }
    }
  )

  // Wire contract: https://developers.openai.com/api/reference/resources/images (retrieved 2026-09-09).
  it('uses the compatible image namespace when a provider instance name contains a dot', async () => {
    const { sdkConfig } = await configuration(
      'openai-compatible',
      ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION,
      'gpt-image-1',
      'company.images'
    )
    await generateImage<AppProviderSettingsMap>(
      sdkConfig.providerId,
      sdkConfig.providerSettings,
      buildSdkImageOptions(request({ quality: 'high' }), sdkConfig, undefined)
    )
    expect(await requests[0].json()).toMatchObject({ quality: 'high' })
  })

  // Wire contracts: https://developers.openai.com/api/reference/resources/images (retrieved 2026-09-09).
  it('delivers NewAPI image options even when its chat endpoint uses the Responses namespace', async () => {
    const { sdkConfig } = await configuration('newapi', ENDPOINT_TYPE.OPENAI_RESPONSES, 'gpt-image-1')
    const result = await generateImage<AppProviderSettingsMap>(
      sdkConfig.providerId,
      sdkConfig.providerSettings,
      buildSdkImageOptions(request({ quality: 'high', background: 'transparent' }), sdkConfig, undefined)
    )
    expect(await requests[0].json()).toMatchObject({ quality: 'high', background: 'transparent' })
    expect(result.images[0].base64).toBe(PNG)
  })

  it('preserves call headers and uses SDK multipart input for GPT image edits', async () => {
    const { sdkConfig } = await configuration('openai', ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, 'gpt-image-1')
    await generateImage<AppProviderSettingsMap>(
      sdkConfig.providerId,
      sdkConfig.providerSettings,
      buildSdkImageOptions(
        request(
          {},
          { inputImages: [`data:image/png;base64,${PNG}`], requestOptions: { headers: { 'X-Image-Call': 'one' } } }
        ),
        sdkConfig,
        undefined
      )
    )
    expect(requests[0].url).toBe('https://image.example/v1/images/edits')
    expect(requests[0].headers.get('X-Image-Call')).toBe('one')
    expect(requests[0].headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/)
    const body = await requests[0].formData()
    const input = body.get('image')
    if (!(input instanceof File)) throw new Error('Missing multipart image input')
    expect(Buffer.from(await input.arrayBuffer()).toString('base64')).toBe(PNG)
  })

  it('leaves batch splitting and per-call usage with the SDK and preserves its warnings', async () => {
    const { sdkConfig } = await configuration('openai', ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, 'dall-e-3')
    const onProviderCall = vi.fn()
    const result = await generateImage<AppProviderSettingsMap>(sdkConfig.providerId, sdkConfig.providerSettings, {
      ...buildSdkImageOptions(request({ numImages: 3, seed: 0 }), sdkConfig, undefined),
      onProviderCall
    })
    expect(result.images).toHaveLength(3)
    expect(requests).toHaveLength(3)
    expect(await Promise.all(requests.map((entry) => entry.json()))).toEqual([
      expect.objectContaining({ n: 1 }),
      expect.objectContaining({ n: 1 }),
      expect.objectContaining({ n: 1 })
    ])
    expect(onProviderCall.mock.calls.map(([event]) => event.imageCount)).toEqual([1, 1, 1])
    expect(result.warnings).toContainEqual(expect.objectContaining({ type: 'unsupported', feature: 'seed' }))
  })

  it('omits static SDK size at OpenAI wire lowering when generating animated GIFs', async () => {
    const { sdkConfig } = await configuration('openai', ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, 'gpt-image-2.6-flare')
    const options = buildSdkImageOptions(
      request({ size: '1024x1024', outputFormat: 'gif', frameCount: 4, frameDurationMs: 200 }),
      sdkConfig,
      undefined
    )
    expect(options).not.toHaveProperty('size')
    expect(options.providerOptions).toMatchObject({
      openai: { outputFormat: 'gif', frameCount: 4, frameDurationMs: 200 }
    })
  })
})
