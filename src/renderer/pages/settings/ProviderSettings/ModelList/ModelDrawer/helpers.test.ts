import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE, MODALITY, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'
import { isAudioModel, isVideoModel, isVisionModel } from '@shared/utils/model'

import {
  areModelClassificationsEqual,
  buildModelCapabilities,
  buildModelInputModalities,
  getInitialAddModelFormState,
  getInitialModelClassification,
  MODEL_ENDPOINT_OPTIONS,
  splitModelIds
} from './helpers'

function makeModel(overrides: Partial<Model> = {}): Model {
  return {
    capabilities: [],
    inputModalities: [],
    ...overrides
  } as Model
}

describe('model drawer classification helpers', () => {
  it('normalizes comma-separated model IDs without creating duplicates', () => {
    expect(splitModelIds(' alpha, beta, alpha, ,beta ')).toEqual(['alpha', 'beta'])
  })

  it('separates model type, capabilities, and input modalities', () => {
    const classification = getInitialModelClassification(
      makeModel({
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION, MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
        inputModalities: [MODALITY.IMAGE, MODALITY.AUDIO]
      })
    )

    expect(classification.primaryType).toBe('image')
    expect(classification.capabilities).toEqual(new Set([MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL]))
    expect(classification.inputModalities).toEqual(new Set([MODALITY.IMAGE, MODALITY.AUDIO]))
  })

  it('normalizes legacy recognition capabilities to input modalities while preserving unknown capabilities', () => {
    const model = makeModel({
      capabilities: [
        MODEL_CAPABILITY.IMAGE_RECOGNITION,
        MODEL_CAPABILITY.AUDIO_RECOGNITION,
        MODEL_CAPABILITY.STRUCTURED_OUTPUT
      ],
      inputModalities: [MODALITY.TEXT]
    })
    const classification = getInitialModelClassification(model)

    expect(buildModelCapabilities(model.capabilities, classification)).toEqual([MODEL_CAPABILITY.STRUCTURED_OUTPUT])
    expect(buildModelInputModalities(model.inputModalities ?? [], classification)).toEqual([
      MODALITY.TEXT,
      MODALITY.IMAGE,
      MODALITY.AUDIO
    ])
  })

  describe.each([
    [MODALITY.IMAGE, MODEL_CAPABILITY.IMAGE_RECOGNITION, isVisionModel],
    [MODALITY.AUDIO, MODEL_CAPABILITY.AUDIO_RECOGNITION, isAudioModel],
    [MODALITY.VIDEO, MODEL_CAPABILITY.VIDEO_RECOGNITION, isVideoModel]
  ] as const)('%s editor/runtime parity', (modality, capability, isEnabled) => {
    for (const inputModalities of [undefined, [], [MODALITY.TEXT], [MODALITY.TEXT, modality]]) {
      it.each([false, true])(
        `matches runtime with inputs=${JSON.stringify(inputModalities)}, recognition=%s`,
        (recognition) => {
          const model = makeModel({
            capabilities: recognition ? [capability] : [],
            inputModalities
          })
          const classification = getInitialModelClassification(model)
          expect(classification.inputModalities.has(modality)).toBe(isEnabled(model))
        }
      )
    }
  })

  it('switches between editable model types without disabling independent capabilities', () => {
    const classification = getInitialModelClassification(
      makeModel({ capabilities: [MODEL_CAPABILITY.EMBEDDING, MODEL_CAPABILITY.FUNCTION_CALL] })
    )
    classification.primaryType = 'rerank'
    classification.capabilities.add(MODEL_CAPABILITY.REASONING)

    expect(buildModelCapabilities([MODEL_CAPABILITY.EMBEDDING], classification)).toEqual([
      MODEL_CAPABILITY.RERANK,
      MODEL_CAPABILITY.FUNCTION_CALL,
      MODEL_CAPABILITY.REASONING
    ])
  })

  it('preserves unsupported catalog model types until the user explicitly chooses a supported type', () => {
    const model = makeModel({ capabilities: [MODEL_CAPABILITY.AUDIO_GENERATION] })
    const classification = getInitialModelClassification(model)

    expect(classification.primaryType).toBeNull()
    expect(buildModelCapabilities(model.capabilities, classification)).toEqual([MODEL_CAPABILITY.AUDIO_GENERATION])

    const reset = getInitialModelClassification(model)
    expect(areModelClassificationsEqual(classification, reset)).toBe(true)
  })

  it('replaces an unsupported audio model type with text after round-trip', () => {
    const model = makeModel({ capabilities: [MODEL_CAPABILITY.AUDIO_GENERATION] })
    const classification = getInitialModelClassification(model)
    classification.primaryType = 'text'

    const capabilities = buildModelCapabilities(model.capabilities, classification)

    expect(capabilities).toEqual([])
    expect(getInitialModelClassification(makeModel({ capabilities })).primaryType).toBe('text')
  })

  it('replaces an unsupported audio model type with image after round-trip', () => {
    const model = makeModel({ capabilities: [MODEL_CAPABILITY.AUDIO_GENERATION] })
    const classification = getInitialModelClassification(model)
    classification.primaryType = 'image'

    const capabilities = buildModelCapabilities(model.capabilities, classification)

    expect(capabilities).toEqual([MODEL_CAPABILITY.IMAGE_GENERATION])
    expect(getInitialModelClassification(makeModel({ capabilities })).primaryType).toBe('image')
  })

  it('round-trips video-generation as an editable primary type and exposes its endpoint option', () => {
    const model = makeModel({ capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION, MODEL_CAPABILITY.REASONING] })
    const classification = getInitialModelClassification(model)

    expect(classification.primaryType).toBe('video')
    expect(MODEL_ENDPOINT_OPTIONS.some((option) => option.id === ENDPOINT_TYPE.OPENAI_VIDEO_GENERATION)).toBe(true)

    classification.primaryType = 'image'
    expect(buildModelCapabilities(model.capabilities, classification)).toEqual([
      MODEL_CAPABILITY.IMAGE_GENERATION,
      MODEL_CAPABILITY.REASONING
    ])

    classification.primaryType = 'video'
    expect(buildModelCapabilities([MODEL_CAPABILITY.IMAGE_GENERATION], classification)).toEqual([
      MODEL_CAPABILITY.VIDEO_GENERATION,
      MODEL_CAPABILITY.REASONING
    ])

    classification.primaryType = 'text'
    expect(buildModelCapabilities([MODEL_CAPABILITY.VIDEO_GENERATION], classification)).toEqual([
      MODEL_CAPABILITY.REASONING
    ])
  })
})

describe('getInitialAddModelFormState', () => {
  it('keeps persisted token limits numeric and uses null for missing limits', () => {
    const form = getInitialAddModelFormState({
      model: makeModel({
        id: 'openai::gpt-test',
        name: 'GPT Test',
        contextWindow: 128_000,
        maxInputTokens: 64_000
      })
    })

    expect(form).toEqual(
      expect.objectContaining({
        contextWindow: 128_000,
        maxInputTokens: 64_000,
        maxOutputTokens: null
      })
    )
  })
})
