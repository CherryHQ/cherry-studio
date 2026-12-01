import { describe, expect, it } from 'vitest'

import {
  ImageGenerationOverrideSchema,
  ImageGenerationSupportSchema,
  resolveImageGenerationSupport
} from '@cherrystudio/provider-registry'

import models from '../../../../../packages/provider-registry/data/models.json'
import providerModels from '../../../../../packages/provider-registry/data/provider-models.json'
import { captureImageWithFetch } from '../custom/__tests__/boundary/captureRequest'
import { imageTransportDescriptorFor } from '../custom/imageTransport'
import { createNativeImageTransport, resolveNativeImageTarget } from '../custom/imageTransportRegistry'
import { imageCapabilityCases } from './imageCatalogFixtures'

const nativeProviders = new Set(['ppio', 'dashscope', 'qwencloud', 'tokenhub', 'modelscope'])
const settings = { apiKey: 'test', baseURL: 'https://example.invalid', imageBaseURL: 'https://example.invalid' }
const presetById = new Map(models.models.map((model) => [model.id, model]))
const declarations = providerModels.overrides.flatMap((override) => {
  if (!nativeProviders.has(override.providerId)) return []
  const preset = presetById.get(override.modelId)
  const support = resolveImageGenerationSupport(
    { imageGeneration: ImageGenerationSupportSchema.optional().parse(preset?.imageGeneration) },
    { imageGeneration: ImageGenerationOverrideSchema.optional().parse(override.imageGeneration) }
  )
  if (!support) return []
  // ProviderRegistryService materializes absent apiModelId from the canonical modelId.
  const modelId = override.apiModelId ?? override.modelId
  return imageCapabilityCases(support).map(({ operation, hasImages, capability }) => {
    return {
      providerId: override.providerId,
      modelId,
      operation,
      hasImages,
      inputCount: hasImages ? Math.max(1, capability.inputs.images.min) : 0,
      descriptor: imageTransportDescriptorFor(modelId, { kind: 'supported', capability })
    }
  })
})

describe('every served native image operation is executable', () => {
  // This is catalog reachability, not a vendor-response oracle; protocol tests validate wire contracts separately.
  it.each(declarations)(
    '$providerId / $modelId ($operation, images=$hasImages)',
    async ({ providerId, modelId, descriptor, inputCount }) => {
      const resolution = resolveNativeImageTarget(providerId, modelId, descriptor)
      expect(resolution.kind).toBe('custom')
      if (resolution.kind !== 'custom') throw new Error(`Unexecutable registry operation: ${providerId}/${modelId}`)
      const url = 'https://images.example/result.png'
      const body = {
        task_id: 'accepted',
        output: {
          task_id: 'accepted',
          results: [{ url }],
          image_url: url,
          choices: [{ message: { content: [{ image: url }] } }]
        },
        images: [url],
        data: [{ url }]
      }
      const request = await captureImageWithFetch(body, async (fetch) => {
        const transport = await createNativeImageTransport({ ...resolution.target, settings: { ...settings, fetch } })
        await transport.submit({
          modelId,
          modelDescriptor: descriptor,
          prompt: 'a cat',
          files: Array.from({ length: inputCount }, () => ({
            type: 'url' as const,
            url: 'https://images.example/input.png'
          })),
          mask: undefined,
          paramValues: { numImages: 1, sourceLang: 'auto', targetLang: 'en', function: 'description_edit' }
        })
      })
      expect(request.url).toBe(`https://example.invalid${descriptor ? descriptor.endpoint : '/v1/images/generations'}`)
      expect(request.method).toBe('POST')
    }
  )
})
