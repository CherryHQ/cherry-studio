import { describe, expect, it } from 'vitest'

import { CHERRYAI_DEFAULT_MODEL_ID, CHERRYAI_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { ENDPOINT_TYPE, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'
import {
  getRawModelId,
  isAudioModel,
  isClaudeFixedSamplingModel,
  isEmbeddingModel,
  isFunctionCallingModel,
  isGatewayRoutableModel,
  isGemini4Model,
  isGenerateImageModel,
  isNonChatModel,
  isReasoningModel,
  isRerankModel,
  isSpeechToTextModel,
  isSupportTemperatureModel,
  isSupportTopPModel,
  isTextToSpeechModel,
  isVideoModel,
  isVisionModel,
  supportsDynamicallyLoadedTools
} from '@shared/utils/model'

const createModel = (capabilities: Model['capabilities'] = []): Model => ({
  id: 'openai::gpt-4o',
  providerId: 'openai',
  apiModelId: 'gpt-4o',
  name: 'gpt-4o',
  capabilities,
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false
})

describe('shared model capability helpers', () => {
  it.each([
    [undefined, 'gpt-4o'],
    ['', 'gpt-4o'],
    ['custom-wire-id', 'custom-wire-id']
  ])('resolves a usable wire model id for apiModelId %j', (apiModelId, expected) => {
    expect(getRawModelId({ ...createModel(), apiModelId })).toBe(expected)
  })

  it('reads capability state from v2 Model.capabilities', () => {
    const model = createModel([
      MODEL_CAPABILITY.REASONING,
      MODEL_CAPABILITY.FUNCTION_CALL,
      MODEL_CAPABILITY.IMAGE_RECOGNITION
    ])

    expect(isReasoningModel(model)).toBe(true)
    expect(isFunctionCallingModel(model)).toBe(true)
    expect(isVisionModel(model)).toBe(true)
  })

  it('does not infer capabilities from model id or name at runtime', () => {
    const model: Model = {
      ...createModel(),
      id: 'google::gemini-3.1-pro-preview',
      apiModelId: 'gemini-3.1-pro-preview',
      name: 'gemini-3.1-pro-preview'
    }

    expect(isReasoningModel(model)).toBe(false)
    expect(isFunctionCallingModel(model)).toBe(false)
    expect(isVisionModel(model)).toBe(false)
  })

  it('keeps embedding, rerank, and image generation as explicit capability checks', () => {
    expect(isEmbeddingModel(createModel([MODEL_CAPABILITY.EMBEDDING]))).toBe(true)
    expect(isRerankModel(createModel([MODEL_CAPABILITY.RERANK]))).toBe(true)
    expect(isNonChatModel(createModel([MODEL_CAPABILITY.RERANK]))).toBe(true)
    expect(isGenerateImageModel(createModel([MODEL_CAPABILITY.IMAGE_GENERATION]))).toBe(true)
  })

  describe('audio/video modality vs. dedicated-model classification', () => {
    // A multimodal chat LLM (e.g. Gemini / GPT-4o): takes audio/video/image as input and
    // can emit audio, while still being a general chat model.
    const multimodalChatModel: Model = {
      ...createModel([MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL]),
      inputModalities: ['text', 'image', 'audio', 'video'],
      outputModalities: ['text', 'audio']
    }

    it('detects vision/audio/video input from inputModalities (intended — composer file gating relies on this)', () => {
      expect(isVisionModel(multimodalChatModel)).toBe(true)
      expect(isAudioModel(multimodalChatModel)).toBe(true)
      expect(isVideoModel(multimodalChatModel)).toBe(true)
    })

    it('does NOT classify an audio-in/out multimodal LLM as speech-to-text or text-to-speech', () => {
      expect(isSpeechToTextModel(multimodalChatModel)).toBe(false)
      expect(isTextToSpeechModel(multimodalChatModel)).toBe(false)
    })

    it('keeps a multimodal LLM selectable in chat (not a non-chat model)', () => {
      expect(isNonChatModel(multimodalChatModel)).toBe(false)
    })

    it('classifies dedicated speech-to-text / text-to-speech by explicit capability', () => {
      expect(isSpeechToTextModel(createModel([MODEL_CAPABILITY.AUDIO_TRANSCRIPT]))).toBe(true)
      expect(isTextToSpeechModel(createModel([MODEL_CAPABILITY.AUDIO_GENERATION]))).toBe(true)
    })

    it('classifies an audio-only input model as dedicated speech-to-text', () => {
      const speechToTextModel: Model = {
        ...createModel([MODEL_CAPABILITY.AUDIO_RECOGNITION]),
        inputModalities: ['audio'],
        outputModalities: ['text']
      }

      expect(isSpeechToTextModel(speechToTextModel)).toBe(true)
      expect(isNonChatModel(speechToTextModel)).toBe(true)
    })

    it('classifies a capability-exclusive primary endpoint as non-chat', () => {
      const embeddingModel: Model = {
        ...createModel(),
        endpointTypes: [ENDPOINT_TYPE.OPENAI_EMBEDDINGS]
      }

      expect(isNonChatModel(embeddingModel)).toBe(true)
    })
  })

  describe('isGatewayRoutableModel', () => {
    it('keeps an ordinary chat model', () => {
      expect(isGatewayRoutableModel(createModel())).toBe(true)
      expect(isGatewayRoutableModel(createModel([MODEL_CAPABILITY.REASONING]))).toBe(true)
    })

    it('excludes every non-chat class, including audio/video generation and transcription', () => {
      expect(isGatewayRoutableModel(createModel([MODEL_CAPABILITY.EMBEDDING]))).toBe(false)
      expect(isGatewayRoutableModel(createModel([MODEL_CAPABILITY.RERANK]))).toBe(false)
      expect(isGatewayRoutableModel(createModel([MODEL_CAPABILITY.IMAGE_GENERATION]))).toBe(false)
      expect(isGatewayRoutableModel(createModel([MODEL_CAPABILITY.VIDEO_GENERATION]))).toBe(false)
      expect(isGatewayRoutableModel(createModel([MODEL_CAPABILITY.AUDIO_GENERATION]))).toBe(false)
      expect(isGatewayRoutableModel(createModel([MODEL_CAPABILITY.AUDIO_TRANSCRIPT]))).toBe(false)
    })

    it('excludes the CherryAI managed default model', () => {
      const managedDefault: Model = {
        ...createModel(),
        id: `${CHERRYAI_PROVIDER_ID}::qwen`,
        providerId: CHERRYAI_PROVIDER_ID,
        apiModelId: CHERRYAI_DEFAULT_MODEL_ID
      }
      expect(isGatewayRoutableModel(managedDefault)).toBe(false)
    })

    it('excludes models of a provider id containing ":" (the gateway address cannot round-trip it)', () => {
      const colonProvider: Model = {
        ...createModel(),
        id: 'corp:west::gpt-4o',
        providerId: 'corp:west'
      }
      expect(isGatewayRoutableModel(colonProvider)).toBe(false)
    })
  })

  describe('supportsDynamicallyLoadedTools', () => {
    it.each([
      ['claude-sonnet-4-5', true],
      ['gpt-5.1', true],
      ['deepseek-v4-flash', true],
      ['qwen3.7-plus', true],
      // Kimi K3 is the only model in the family that accepts dynamically-loaded tool declarations.
      ['k3', true],
      ['kimi-k3', true],
      ['kimi-k3-0905-preview', true],
      // Everything else in the Kimi family rejects them with `tokenization failed`.
      ['kimi-for-coding', false],
      ['kimi-k2.5', false],
      ['kimi-k2-0711-preview', false],
      ['kimi-latest', false],
      ['moonshot-v1-128k', false],
      // Namespace prefixes and Claude Code's [1m] suffix must not break matching.
      ['provider:kimi-for-coding', false],
      ['provider:k3', true],
      ['kimi-for-coding[1m]', false],
      ['k3[1m]', true]
    ])('classifies %s as %s', (modelId, expected) => {
      expect(supportsDynamicallyLoadedTools(modelId)).toBe(expected)
    })
  })
})

describe('isClaudeFixedSamplingModel', () => {
  const classify = (apiModelId: string) =>
    isClaudeFixedSamplingModel({ ...createModel(), apiModelId, name: apiModelId })

  it.each([
    ['claude-opus-4-8', true],
    ['claude-opus-4-8[1m]', true],
    ['claude-sonnet-5', true],
    ['claude-sonnet-5[1m]', true],
    ['claude-haiku-5-1', true],
    ['claude-haiku-5-1[1m]', true],
    ['  CLAUDE-OPUS-4-8 [1M]  ', true],
    ['claude-opus-4-7-20260101[1m]', true],
    ['anthropic/claude-haiku-5-1 [1m]', true],
    ['claude-fable-latest[1m]  ', true],
    ['claude-sonnet-4-5[1m]', false],
    ['claude-opus-4-1[1m]', false],
    ['CLAUDE-SONNET-4-5 [1M]', false],
    ['gpt-4o[1m]', false],
    ['claude-sonnet-4-5', false],
    ['claude-3-5-sonnet', false],
    ['gpt-4o', false]
  ])('classifies %s as %s', (apiModelId, expected) => {
    expect(classify(apiModelId)).toBe(expected)
  })
})

describe('isGemini4Model', () => {
  const classify = (apiModelId: string) =>
    isGemini4Model({ ...createModel(), id: `custom::${apiModelId}`, apiModelId, name: apiModelId })

  it.each([
    ['gemini-4', true],
    ['gemini-4-neon', true],
    ['gemini-4-argon', true],
    ['gemini-4.5-pro', true],
    ['google/gemini-4-argon', true],
    ['models/gemini-4-neon', true],
    ['pg-gemini-4-neon', true],
    ['抗截断-pg-gemini-4-neon', true],
    ['PG-GEMINI-4-NEON', true],
    ['build_gemini-4-carbon', true],
    ['provider/pg-gemini-4-neon:free', true],
    ['抗截断gemini-4-neon', true],
    ['pg-gemini-3.8-flash', false],
    ['gemini-3-pro', false],
    ['gemini-2.5-pro', false],
    ['gemini-40-pro', false],
    ['mygemini-4-neon', false],
    ['gemma-4', false],
    ['gpt-4o', false],
    ['claude-sonnet-4-6', false]
  ])('classifies %s as %s', (apiModelId, expected) => {
    expect(classify(apiModelId)).toBe(expected)
  })

  it.each(['pg-gemini-4-neon', '抗截断-pg-gemini-4-neon'])(
    'disables temperature and topP support for %s',
    (apiModelId) => {
      const model: Model = { ...createModel(), id: `custom::${apiModelId}`, apiModelId, name: apiModelId }
      expect(isSupportTemperatureModel(model)).toBe(false)
      expect(isSupportTopPModel(model)).toBe(false)
    }
  )

  it('keeps temperature and topP support for non-Gemini models', () => {
    const model = createModel()
    expect(isSupportTemperatureModel(model)).toBe(true)
    expect(isSupportTopPModel(model)).toBe(true)
  })
})
