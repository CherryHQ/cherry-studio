import { describe, expect, it } from 'vitest'

import { CHERRYAI_DEFAULT_MODEL_ID, CHERRYAI_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { ENDPOINT_TYPE, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'
import {
  getLowerBaseModelName,
  getRawModelId,
  isAudioModel,
  isClaude4SeriesModel,
  isClaude5SeriesModel,
  isClaude45ReasoningModel,
  isClaude46SeriesModel,
  isClaude47SeriesModel,
  isClaudeFixedSamplingModel,
  isDeepSeekModel,
  isEmbeddingModel,
  isFunctionCallingModel,
  isGatewayRoutableModel,
  isGenerateImageModel,
  isNonChatModel,
  isReasoningModel,
  isRerankModel,
  isSpeechToTextModel,
  isTemperatureTopPMutuallyExclusiveModel,
  isTextToSpeechModel,
  isVideoModel,
  isVisionModel,
  supportsDynamicallyLoadedTools
} from '@shared/utils/model'
import { isSupportedOpenRouterChatModel } from '@shared/utils/provider'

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

  it('limits Decisions exclusions to known IDs on OpenRouter and its instances', () => {
    for (const provider of [
      { id: 'openrouter', presetProviderId: null },
      { id: 'renamed', presetProviderId: 'openrouter' }
    ]) {
      expect(isSupportedOpenRouterChatModel(provider, 'TypeSafe/JEV-1.13')).toBe(false)
      expect(isSupportedOpenRouterChatModel(provider, '~typesafe/jev-latest')).toBe(false)
      expect(isSupportedOpenRouterChatModel(provider, 'typesafe/jev-router')).toBe(true)
    }
    expect(isSupportedOpenRouterChatModel({ id: 'compatible' }, 'typesafe/jev-1.13')).toBe(true)
  })

  it('excludes an explicit chat veto from chat and gateway routing', () => {
    const chat = createModel()
    const legacy = { ...chat, supportsChat: false }
    expect(isNonChatModel(chat)).toBe(false)
    expect(isGatewayRoutableModel(chat)).toBe(true)
    expect(isNonChatModel(legacy)).toBe(true)
    expect(isGatewayRoutableModel(legacy)).toBe(false)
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

    it('keeps text chat with audio generation selectable unless the provider vetoes chat', () => {
      const chat = {
        ...multimodalChatModel,
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.AUDIO_GENERATION]
      }
      expect(isNonChatModel(chat)).toBe(false)
      expect(isNonChatModel({ ...chat, supportsChat: false })).toBe(true)
      expect(isNonChatModel({ ...chat, endpointTypes: [ENDPOINT_TYPE.OPENAI_TEXT_TO_SPEECH] })).toBe(true)
      expect(isNonChatModel({ ...chat, outputModalities: ['audio'] })).toBe(true)
      expect(isNonChatModel({ ...chat, inputModalities: ['audio'] })).toBe(true)
    })

    it('does not infer transport from a chat model’s family or wire ID', () => {
      const chat = {
        ...multimodalChatModel,
        family: 'live-chat',
        apiModelId: 'vendor/live-chat',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.AUDIO_GENERATION]
      }
      expect(isNonChatModel(chat)).toBe(false)
      expect(isGatewayRoutableModel(chat)).toBe(true)
    })

    it('honors explicit chat support for an audio model without function calling', () => {
      const model = { ...multimodalChatModel, capabilities: [MODEL_CAPABILITY.AUDIO_GENERATION] }
      expect(isNonChatModel(model)).toBe(true)
      expect(isNonChatModel({ ...model, supportsChat: true })).toBe(false)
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

describe('Claude series predicates with [1m] context marker', () => {
  const modelWithId = (apiModelId: string): Model => ({ ...createModel(), apiModelId, name: apiModelId })

  it.each([
    ['claude-sonnet-4[1m]', true],
    ['claude-sonnet-4-5 [1M]', true],
    ['gpt-4o[1m]', false]
  ])('isClaude4SeriesModel classifies %s as %s', (apiModelId, expected) => {
    expect(isClaude4SeriesModel(modelWithId(apiModelId))).toBe(expected)
  })

  it.each([
    ['claude-sonnet-4-5[1m]', true],
    ['anthropic/claude-opus-4-5 [1M]', true],
    ['gpt-4o[1m]', false]
  ])(
    'isClaude45ReasoningModel and isTemperatureTopPMutuallyExclusiveModel classify %s as %s',
    (apiModelId, expected) => {
      const model = modelWithId(apiModelId)
      expect(isClaude45ReasoningModel(model)).toBe(expected)
      expect(isTemperatureTopPMutuallyExclusiveModel(model)).toBe(expected)
    }
  )

  it.each([
    ['global.anthropic.claude-sonnet-4-5-20250929-v1:0', true],
    ['global.anthropic.claude-haiku-4-5-20251001-v1:0', true],
    ['claude-opus-4-5@20251101', true],
    ['claude-sonnet-4-6', false]
  ])('isTemperatureTopPMutuallyExclusiveModel classifies Bedrock/Vertex id %s as %s', (apiModelId, expected) => {
    expect(isTemperatureTopPMutuallyExclusiveModel(modelWithId(apiModelId))).toBe(expected)
  })

  it.each([
    ['claude-sonnet-4-6[1m]', true],
    ['claude-opus-4-6 [1M]', true],
    ['gpt-4o[1m]', false]
  ])('isClaude46SeriesModel classifies %s as %s', (apiModelId, expected) => {
    expect(isClaude46SeriesModel(modelWithId(apiModelId))).toBe(expected)
  })

  it.each([
    ['claude-opus-4-7[1m]', true],
    ['claude-opus-4-7 [1M]', true],
    ['gpt-4o[1m]', false]
  ])('isClaude47SeriesModel classifies %s as %s', (apiModelId, expected) => {
    expect(isClaude47SeriesModel(modelWithId(apiModelId))).toBe(expected)
  })

  it.each([
    ['claude-opus-5', true],
    ['claude-sonnet-5-5 [1M]', true],
    ['anthropic/claude-fable-5-2', true],
    ['claude-mythos-5-1', true],
    ['claude-sonnet-4-5', false]
  ])('isClaude5SeriesModel classifies %s as %s', (apiModelId, expected) => {
    expect(isClaude5SeriesModel(modelWithId(apiModelId))).toBe(expected)
  })
})

describe('isDeepSeekModel', () => {
  it('detects cloned DeepSeek providers via presetProviderId even with custom model ids', () => {
    const customModel: Model = {
      ...createModel(),
      id: 'cloned-ds::my-custom-alias',
      providerId: 'cloned-ds',
      apiModelId: 'my-custom-alias',
      name: 'My Alias'
    }
    expect(isDeepSeekModel(customModel)).toBe(false)
    expect(isDeepSeekModel(customModel, { id: 'cloned-ds', presetProviderId: 'deepseek' })).toBe(true)
  })

  it.each([
    ['deepseek-flash', true],
    ['deepseek-v4-pro', true],
    ['deepseek/deepseek-r1', true],
    ['minimax-deepseek-flash', true],
    ['aws.deepseek-r1', true],
    ['free_deepseek_v4', true],
    ['mydeepseekmodel', false],
    ['claude-sonnet-4-6', false],
    ['gpt-5.4', false]
  ])('classifies wire id %s as %s', (apiModelId, expected) => {
    const model: Model = { ...createModel(), id: `custom::${apiModelId}`, providerId: 'custom', apiModelId, name: 'M' }
    expect(isDeepSeekModel(model)).toBe(expected)
  })
})

describe('getLowerBaseModelName', () => {
  it.each([
    ['openrouter/deepseek:free:beta:free', 'deepseek:free:beta'],
    ['agent/gpt-4(free):preview(free)', 'gpt-4(free):preview'],
    ['local/kimi:cloud:archive:cloud', 'kimi:cloud:archive']
  ])('removes only the trailing listing suffix from %s', (id, expected) => {
    expect(getLowerBaseModelName(id)).toBe(expected)
  })
})
