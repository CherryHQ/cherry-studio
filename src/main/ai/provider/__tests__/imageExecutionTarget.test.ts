import { describe, expect, expectTypeOf, it } from 'vitest'

import { ImageGenerationSupportSchema, type ImageOperation } from '@cherrystudio/provider-registry'

import providerModels from '../../../../../packages/provider-registry/data/provider-models.json'
import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import { prepareImageRequest } from '../../utils/prepareImageRequest'
import {
  bindNativeImageTarget,
  type BoundNativeImageTarget,
  type NativeImageTarget
} from '../custom/imageTransportRegistry'
import { resolveImageExecutionTarget } from '../imageExecutionTarget'
import { registryImageSupport } from './imageCatalogFixtures'

describe('image execution target', () => {
  it.each(['ppio', 'dashscope', 'tokenhub'] as const)(
    'requires a native binding on a preset-derived %s connection',
    (presetProviderId) => {
      const provider = makeProvider({ id: 'connection-uuid', presetProviderId })
      const model = makeModel({
        id: 'connection-uuid::unknown-image',
        providerId: provider.id,
        apiModelId: 'wire-image'
      })
      const { request, capability } = prepareImageRequest({ prompt: 'a fox', paramValues: {} }, undefined)
      expect(capability.kind).toBe('unconfigured')
      expect(resolveImageExecutionTarget(provider, model, request.operation, capability)).toMatchObject({
        kind: 'unavailable',
        providerInstanceId: 'connection-uuid',
        modelId: 'wire-image'
      })
    }
  )

  it('carries the producer API id and exact operation binding, not the canonical or provider instance id', () => {
    const row = providerModels.overrides.find(
      (entry) => entry.providerId === 'dashscope' && entry.modelId === 'wanx2-1-t2i-turbo'
    )
    if (!row?.apiModelId) throw new Error('Missing distinct canonical/API id fixture')
    const support = registryImageSupport(row.providerId, row.apiModelId)
    if (support?.protocol?.kind !== 'custom') throw new Error('Missing custom protocol fixture')
    const provider = makeProvider({ id: 'private-dashscope', presetProviderId: 'dashscope' })
    const model = makeModel({
      id: 'private-dashscope::wanx2-1-t2i-turbo',
      providerId: provider.id,
      apiModelId: row.apiModelId
    })
    const { request, capability } = prepareImageRequest({ prompt: 'a fox', paramValues: {} }, support)
    const result = resolveImageExecutionTarget(provider, model, request.operation, capability)
    expect(result).toMatchObject({
      kind: 'custom',
      providerInstanceId: provider.id,
      modelId: row.apiModelId,
      protocol: {
        providerId: 'dashscope',
        modelDescriptor: { id: row.apiModelId, endpoint: support.protocol.endpoint, isSync: support.protocol.isSync }
      }
    })
    expect(() => prepareImageRequest({ prompt: 'a fox', operation: 'upscale', paramValues: {} }, support)).toThrowError(
      expect.objectContaining({ code: 'OPERATION_FAILED' })
    )
  })

  it('keeps parameter constraints and protocol selection on the same input and operation branch', () => {
    // These endpoints exercise the application capability contract, not a vendor HTTP contract.
    const support = ImageGenerationSupportSchema.parse({
      supports: { numImages: { type: 'range', min: 1, max: 2 } },
      inputs: {
        images: { min: 0, max: { kind: 'known', value: 1 } },
        prompt: 'required',
        mask: 'unknown',
        mediaTypes: { kind: 'unknown' }
      },
      protocol: { kind: 'custom', endpoint: '/contract/generate', isSync: false },
      withImages: {
        supports: { numImages: { type: 'range', min: 1, max: 1 } },
        protocol: { kind: 'custom', endpoint: '/contract/with-images', isSync: true }
      },
      operations: {
        upscale: {
          inputs: { images: { min: 1 } },
          protocol: { kind: 'custom', endpoint: '/contract/upscale', isSync: false }
        }
      }
    })
    const provider = makeProvider({ id: 'private-modelscope', presetProviderId: 'modelscope' })
    const model = makeModel({ id: 'custom::capability-fixture', providerId: provider.id, apiModelId: 'wire-image' })
    const prepare = (operation: ImageOperation, inputImages: string[], numImages: number) =>
      prepareImageRequest({ prompt: 'a fox', operation, inputImages, paramValues: { numImages } }, support)
    const images = ['data:image/png;base64,AQI=']
    expect(() => prepare('generate', images, 2)).toThrowError(expect.objectContaining({ code: 'OPERATION_FAILED' }))
    expect(() => prepare('upscale', [], 2)).toThrowError(expect.objectContaining({ code: 'EDIT_IMAGE_REQUIRED' }))

    for (const [prepared, endpoint, isSync] of [
      [prepare('generate', [], 2), '/contract/generate', false],
      [prepare('generate', images, 1), '/contract/with-images', true],
      [prepare('upscale', images, 2), '/contract/upscale', false]
    ] as const) {
      const target = resolveImageExecutionTarget(provider, model, prepared.request.operation, prepared.capability)
      expect(target).toMatchObject({
        kind: 'custom',
        scheduling: 'job',
        protocol: { modelDescriptor: { id: 'wire-image', endpoint, isSync } }
      })
    }
  })

  it('does not bind a prepared protocol to settings from another executor', () => {
    const target: NativeImageTarget = {
      providerId: 'ppio',
      modelDescriptor: { id: 'image', endpoint: '/declared/image', isSync: false }
    }
    expect(() => bindNativeImageTarget(target, { providerId: 'tokenhub', providerSettings: {} })).toThrow(
      "cannot use 'tokenhub' settings"
    )
    expectTypeOf<{ providerId: 'ppio' }>().not.toMatchTypeOf<NativeImageTarget>()
    expectTypeOf<{
      providerId: 'ppio'
      settings: {}
      modelDescriptor: undefined
    }>().not.toMatchTypeOf<BoundNativeImageTarget>()
  })

  it('includes resolved capability and protocol identity in connectionKey', () => {
    const provider = makeProvider({ id: 'private-dashscope', presetProviderId: 'dashscope' })
    const row = providerModels.overrides.find(
      (entry) => entry.providerId === 'dashscope' && entry.modelId === 'wanx2-1-t2i-turbo'
    )
    if (!row?.apiModelId) throw new Error('Missing dashscope fixture')
    const support = registryImageSupport(row.providerId, row.apiModelId)
    if (!support) throw new Error('Missing dashscope support fixture')
    const modelA = makeModel({
      id: 'private-dashscope::wanx2-1-t2i-turbo',
      providerId: provider.id,
      apiModelId: row.apiModelId,
      imageGeneration: support
    })
    const modelB = makeModel({
      ...modelA,
      imageGeneration: {
        ...support,
        protocol: { kind: 'custom', endpoint: '/api/v1/changed', isSync: true }
      }
    })
    const prepA = prepareImageRequest({ prompt: 'a fox', paramValues: {} }, modelA.imageGeneration ?? undefined)
    const prepB = prepareImageRequest({ prompt: 'a fox', paramValues: {} }, modelB.imageGeneration ?? undefined)
    const targetA = resolveImageExecutionTarget(provider, modelA, prepA.request.operation, prepA.capability)
    const targetB = resolveImageExecutionTarget(provider, modelB, prepB.request.operation, prepB.capability)
    expect(targetA.connectionKey).not.toBe(targetB.connectionKey)
  })
})
