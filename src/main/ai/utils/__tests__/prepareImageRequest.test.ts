import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ImageGenerationSupportSchema } from '@cherrystudio/provider-registry'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'

const { getImageGenerationSupport } = vi.hoisted(() => ({ getImageGenerationSupport: vi.fn() }))
vi.mock('@main/data/services/ProviderRegistryService', () => ({
  providerRegistryService: { getImageGenerationSupport }
}))

const { prepareImageExecution, prepareImageRequest } = await import('../prepareImageRequest')

const inputImage = 'data:image/png;base64,AQI='
const declaration = ImageGenerationSupportSchema.parse({
  supports: {
    seed: {
      type: 'text'
    },
    addWatermark: {
      type: 'switch'
    }
  },
  inputs: {
    images: {
      min: 0,
      max: {
        kind: 'known',
        value: 2
      }
    },
    prompt: 'required',
    mask: 'unknown',
    mediaTypes: {
      kind: 'unknown'
    }
  },
  operations: {
    upscale: {
      supports: {
        seed: null,
        addWatermark: null
      },
      inputs: {
        images: {
          min: 1,
          max: {
            kind: 'known',
            value: 1
          }
        },
        prompt: 'optional'
      }
    }
  }
})

describe('prepareImageRequest', () => {
  it('rejects declared unsupported masks but does not invent a restriction for unknown masks', () => {
    const request = { prompt: 'a fox', paramValues: {}, inputImages: [inputImage], mask: inputImage }
    expect(() =>
      prepareImageRequest(request, {
        ...declaration,
        inputs: { ...declaration.inputs, mask: 'unsupported' }
      })
    ).toThrowError(expect.objectContaining({ code: 'OPERATION_FAILED' }))
    expect(prepareImageRequest(request, declaration).request.mask).toBe(inputImage)
  })

  it('checks known inline media types without downloading or guessing the type of remote URLs', () => {
    const support = ImageGenerationSupportSchema.parse({
      ...declaration,
      inputs: { ...declaration.inputs, mediaTypes: { kind: 'known', values: ['image/jpeg'] } }
    })
    expect(() =>
      prepareImageRequest({ prompt: 'a fox', paramValues: {}, inputImages: [inputImage] }, support)
    ).toThrowError(expect.objectContaining({ code: 'OPERATION_FAILED' }))
    const url = 'https://example.com/reference.png'
    expect(
      prepareImageRequest({ prompt: 'a fox', paramValues: {}, inputImages: [url] }, support).request.inputImages
    ).toEqual([url])
  })

  it.each(['ASPECT_16_9', '16x9', '16_9', '0:1', '-1:9', 'Infinity:1', 'invalid', null])(
    'rejects invalid ratio %s even without a model capability',
    (aspectRatio) => {
      expect(() =>
        prepareImageRequest(
          {
            prompt: 'a fox',
            // @ts-expect-error Untyped in-process callers must not bypass canonical validation.
            paramValues: { aspectRatio }
          },
          undefined
        )
      ).toThrowError(expect.objectContaining({ code: 'OPERATION_FAILED' }))
    }
  )

  it('requires a declared auto capability but allows explicit ratios on unconfigured models', () => {
    expect(() =>
      prepareImageRequest({ prompt: 'a fox', paramValues: { aspectRatio: 'auto' } }, undefined)
    ).toThrowError(expect.objectContaining({ code: 'OPERATION_FAILED' }))
    expect(
      prepareImageRequest({ prompt: 'a fox', paramValues: { aspectRatio: '16:9' } }, undefined).request.paramValues
    ).toEqual({ aspectRatio: '16:9' })
  })

  it('normalizes the request once while preserving URL and data URL inputs', () => {
    const input = {
      prompt: '  a fox  ',
      paramValues: { seed: 0, addWatermark: false },
      inputImages: [inputImage, 'https://example.com/reference.png']
    }
    expect(prepareImageRequest(input, declaration).request).toEqual({
      ...input,
      prompt: 'a fox',
      mask: undefined,
      operation: 'generate'
    })
    expect(input.prompt).toBe('  a fox  ')
  })

  it('normalizes an empty input array to no images and keeps omitted values omitted', () => {
    expect(prepareImageRequest({ prompt: 'a fox', paramValues: {}, inputImages: [] }, declaration).request).toEqual({
      prompt: 'a fox',
      paramValues: {},
      inputImages: undefined,
      mask: undefined,
      operation: 'generate'
    })
  })

  it('enforces image minimum and maximum before execution', () => {
    expect(() =>
      prepareImageRequest(
        { prompt: 'a fox', paramValues: {} },
        { ...declaration, inputs: { ...declaration.inputs, images: { ...declaration.inputs.images, min: 1 } } }
      )
    ).toThrowError(expect.objectContaining({ code: 'EDIT_IMAGE_REQUIRED' }))
    expect(() =>
      prepareImageRequest(
        { prompt: 'a fox', paramValues: {}, inputImages: [inputImage, inputImage, inputImage] },
        declaration
      )
    ).toThrowError(expect.objectContaining({ code: 'INPUT_IMAGE_LIMIT_EXCEEDED' }))
  })

  it('rejects a mask without a source image', () => {
    expect(() => prepareImageRequest({ prompt: 'a fox', paramValues: {}, mask: inputImage }, declaration)).toThrowError(
      expect.objectContaining({ code: 'IMAGE_REQUIRED' })
    )
  })

  it('enforces required prompt but permits explicitly prompt-optional operations', () => {
    expect(() => prepareImageRequest({ prompt: ' ', paramValues: {} }, declaration)).toThrowError(
      expect.objectContaining({ code: 'PROMPT_REQUIRED' })
    )
    expect(
      prepareImageRequest({ prompt: '', operation: 'upscale', paramValues: {}, inputImages: [inputImage] }, declaration)
        .request.prompt
    ).toBe('')
  })

  it.each([
    'file:///tmp/image.png',
    '/tmp/image.png',
    'data:text/plain;base64,YQ==',
    'data:image/png;base64,',
    'data:image/png;base64,not base64!'
  ])('rejects invalid in-process input %s', (image) => {
    expect(() =>
      prepareImageRequest({ prompt: 'a fox', paramValues: {}, inputImages: [image] }, declaration)
    ).toThrowError(expect.objectContaining({ code: 'IMAGE_HANDLE_REQUIRED' }))
  })

  it.each(['edit', 'merge', 'invalid', null])(
    'rejects non-business operation %s at the in-process boundary',
    (operation) => {
      expect(() =>
        prepareImageRequest(
          {
            prompt: 'a fox',
            paramValues: {},
            // @ts-expect-error Runtime validation must also reject untyped in-process callers.
            operation
          },
          declaration
        )
      ).toThrowError(expect.objectContaining({ code: 'OPERATION_FAILED' }))
    }
  )

  it('rejects undeclared operations and explicit unsupported parameters', () => {
    expect(() =>
      prepareImageRequest(
        { prompt: 'a fox', operation: 'remix', paramValues: {}, inputImages: [inputImage] },
        declaration
      )
    ).toThrowError(expect.objectContaining({ code: 'OPERATION_FAILED' }))
    expect(() => prepareImageRequest({ prompt: 'a fox', paramValues: { numImages: 2 } }, declaration)).toThrowError(
      expect.objectContaining({ code: 'OPERATION_FAILED' })
    )
  })
})

describe('prepareImageExecution Seedream 5.5 gate', () => {
  beforeEach(() => {
    getImageGenerationSupport.mockReset()
    getImageGenerationSupport.mockReturnValue(undefined)
  })

  it('rejects DMXAPI Seedream 5.5 requests before execution', () => {
    const provider = makeProvider({ id: 'dmxapi-custom', presetProviderId: 'dmxapi' })
    const model = makeModel({
      id: 'dmxapi-custom::doubao-seedream-5-5',
      providerId: provider.id,
      apiModelId: 'doubao-seedream-5-5'
    })
    expect(() =>
      prepareImageExecution(
        { prompt: 'a fox', paramValues: {}, cleanupPolicy: 'delete_when_unreferenced' },
        provider,
        model
      )
    ).toThrowError(expect.objectContaining({ code: 'REMOTE_ERROR', message: expect.stringMatching(/DMXAPI/) }))
  })

  it('validates pixel bounds, transparent PNG output, and applies Seedream 5.5 defaults centrally', () => {
    const provider = makeProvider({ id: 'doubao-custom', presetProviderId: 'doubao' })
    const model = makeModel({
      id: 'doubao-custom::doubao-seedream-5-5',
      providerId: provider.id,
      apiModelId: 'doubao-seedream-5-5'
    })
    expect(() =>
      prepareImageExecution(
        { prompt: 'a fox', paramValues: { size: '512x512' }, cleanupPolicy: 'delete_when_unreferenced' },
        provider,
        model
      )
    ).toThrowError(expect.objectContaining({ code: 'REMOTE_ERROR' }))
    expect(() =>
      prepareImageExecution(
        {
          prompt: 'a fox',
          paramValues: { background: 'transparent', outputFormat: 'jpeg' },
          cleanupPolicy: 'delete_when_unreferenced'
        },
        provider,
        model
      )
    ).toThrowError(expect.objectContaining({ code: 'REMOTE_ERROR' }))

    const prepared = prepareImageExecution(
      {
        prompt: 'a fox',
        paramValues: { maxImages: 3, sequentialImageGeneration: 'auto' },
        cleanupPolicy: 'delete_when_unreferenced'
      },
      provider,
      model
    )
    expect(prepared.request.paramValues).toEqual({
      imageResolution: '1K',
      outputFormat: 'jpeg',
      background: 'auto',
      addWatermark: false
    })
  })
})
