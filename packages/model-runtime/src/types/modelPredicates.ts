import { endpointImpliedCapability, MODALITY, VENDOR_PATTERNS } from '@cherrystudio/provider-registry'

import {
  MODEL_CAPABILITY,
  parseUniqueModelId,
  type ParameterSupport,
  type RuntimeModel,
  type RuntimeParameterSupport
} from './model'

/** Check if model has reasoning capability. */
export const isReasoningModel = (model: Pick<RuntimeModel, 'capabilities' | 'reasoning'>): boolean =>
  (model.capabilities?.includes(MODEL_CAPABILITY.REASONING) ?? false) || model.reasoning != null

/** Check if model supports vision/image input. */
export const isVisionModel = (model: Pick<RuntimeModel, 'capabilities' | 'inputModalities'>): boolean =>
  !!(
    (model.capabilities?.includes(MODEL_CAPABILITY.IMAGE_RECOGNITION) ?? false) ||
    model.inputModalities?.includes(MODALITY.IMAGE)
  )

export const isVideoModel = (model: Pick<RuntimeModel, 'capabilities' | 'inputModalities'>): boolean =>
  !!(
    (model.capabilities?.includes(MODEL_CAPABILITY.VIDEO_RECOGNITION) ?? false) ||
    model.inputModalities?.includes(MODALITY.VIDEO)
  )

export const isAudioModel = (model: Pick<RuntimeModel, 'capabilities' | 'inputModalities'>): boolean =>
  !!(
    (model.capabilities?.includes(MODEL_CAPABILITY.AUDIO_RECOGNITION) ?? false) ||
    model.inputModalities?.includes(MODALITY.AUDIO)
  )

/** Check if model is an embedding model. */
export const isEmbeddingModel = (model: Pick<RuntimeModel, 'capabilities'>): boolean =>
  model.capabilities?.includes(MODEL_CAPABILITY.EMBEDDING) ?? false

/** Check if model is a reranking model. */
export const isRerankModel = (model: { capabilities?: readonly unknown[] | null }): boolean =>
  model.capabilities?.includes(MODEL_CAPABILITY.RERANK) ?? false

/** Check if model supports function calling / tool use. */
export const isFunctionCallingModel = (model: Pick<RuntimeModel, 'capabilities'>): boolean =>
  model.capabilities?.includes(MODEL_CAPABILITY.FUNCTION_CALL) ?? false

/** Check if model supports image generation. */
export const isGenerateImageModel = (model: Pick<RuntimeModel, 'capabilities'>): boolean =>
  model.capabilities?.includes(MODEL_CAPABILITY.IMAGE_GENERATION) ?? false

export const isGenerateVideoModel = (model: Pick<RuntimeModel, 'capabilities'>): boolean =>
  model.capabilities?.includes(MODEL_CAPABILITY.VIDEO_GENERATION) ?? false

export const isGenerateAudioModel = (model: Pick<RuntimeModel, 'capabilities'>): boolean =>
  model.capabilities?.includes(MODEL_CAPABILITY.AUDIO_GENERATION) ?? false

export const isEditImageModel = (model: Pick<RuntimeModel, 'capabilities' | 'inputModalities'>): boolean =>
  !!(
    (model.capabilities?.includes(MODEL_CAPABILITY.IMAGE_GENERATION) ?? false) &&
    model.inputModalities?.includes(MODALITY.IMAGE)
  )

export const isSpeechToTextModel = (
  model: Pick<RuntimeModel, 'capabilities' | 'inputModalities' | 'outputModalities'>
): boolean =>
  (model.capabilities?.includes(MODEL_CAPABILITY.AUDIO_TRANSCRIPT) ?? false) ||
  ((model.capabilities?.includes(MODEL_CAPABILITY.AUDIO_RECOGNITION) ?? false) &&
    model.inputModalities?.includes(MODALITY.AUDIO) === true &&
    !model.inputModalities.includes(MODALITY.TEXT) &&
    model.outputModalities?.includes(MODALITY.TEXT) === true)

export const isTextToSpeechModel = (model: Pick<RuntimeModel, 'capabilities'>): boolean =>
  model.capabilities?.includes(MODEL_CAPABILITY.AUDIO_GENERATION) ?? false

/** Check if model is a dedicated text-to-image model (no text chat). */
export const isTextToImageModel = (model: Pick<RuntimeModel, 'capabilities'>): boolean =>
  (model.capabilities?.includes(MODEL_CAPABILITY.IMAGE_GENERATION) ?? false) &&
  !(model.capabilities?.includes(MODEL_CAPABILITY.REASONING) ?? false)

export const isNonChatModel = (
  model: Pick<RuntimeModel, 'capabilities' | 'inputModalities' | 'outputModalities' | 'endpointTypes' | 'supportsChat'>
): boolean =>
  model.supportsChat === false ||
  endpointImpliedCapability(model.endpointTypes?.[0]) != null ||
  isEmbeddingModel(model) ||
  isRerankModel(model) ||
  isGenerateImageModel(model) ||
  isGenerateVideoModel(model) ||
  isGenerateAudioModel(model) ||
  isTextToSpeechModel(model) ||
  isSpeechToTextModel(model)

// ---------------------------------------------------------------------------
// Reasoning configuration
// ---------------------------------------------------------------------------

/** Check if model supports thinking token control. */
export const isSupportedThinkingTokenModel = (model: Pick<RuntimeModel, 'reasoning'>): boolean =>
  model.reasoning?.thinkingTokenLimits != null

/** Check if model supports reasoning effort configuration. */
export const isSupportedReasoningEffortModel = (model: Pick<RuntimeModel, 'reasoning'>): boolean =>
  (model.reasoning?.selectableEfforts?.length ?? 0) > 0

/** Fixed reasoning model: reasons, but offers no tuning knobs. */
export const isFixedReasoningModel = (model: Pick<RuntimeModel, 'capabilities' | 'reasoning'>): boolean =>
  isReasoningModel(model) && !isSupportedThinkingTokenModel(model) && !isSupportedReasoningEffortModel(model)

/** Get the reasoning effort options the UI should expose for this model. */
export const getModelSupportedReasoningEffortOptions = (
  model: Pick<RuntimeModel, 'reasoning'> | undefined | null
): string[] | undefined => {
  if (!model) return undefined
  return model.reasoning?.selectableEfforts
}

// ---------------------------------------------------------------------------
// Parameter support checks
// ---------------------------------------------------------------------------

/** Preserve catalog ranges and complete the runtime support defaults. */
export function projectModelParameterSupport(
  support: ParameterSupport | null | undefined
): RuntimeParameterSupport | undefined {
  if (!support) return undefined
  return {
    ...support,
    maxTokens: support.maxTokens ?? true,
    stopSequences: support.stopSequences ?? true,
    systemMessage: support.systemMessage ?? true
  }
}

type RuntimeModelIdFields = Pick<RuntimeModel, 'id' | 'apiModelId'> & Partial<Pick<RuntimeModel, 'name' | 'providerId'>>

/** Check if model supports temperature parameter. */
export const isSupportTemperatureModel = (
  model: RuntimeModelIdFields & Pick<RuntimeModel, 'parameterSupport'>
): boolean => !isGemini4Model(model) && model.parameterSupport?.temperature?.supported !== false

/** Check if model supports top_p parameter. */
export const isSupportTopPModel = (model: RuntimeModelIdFields & Pick<RuntimeModel, 'parameterSupport'>): boolean =>
  !isGemini4Model(model) && model.parameterSupport?.topP?.supported !== false

/** Whether temperature and top_p are mutually exclusive for this model. */
export const isTemperatureTopPMutuallyExclusiveModel = (model: RuntimeModelIdFields): boolean => {
  const id = stripClaudeContextMarker(getRawModelId(model))
  return /claude-(sonnet|opus|haiku)-4[.-]5(?:[@\-:][\w\-:]+)?$/i.test(getLowerBaseModelName(id, '/'))
}

/** Check if model has max temperature of 1. */
export const isMaxTemperatureOneModel = (
  model: RuntimeModelIdFields & Pick<RuntimeModel, 'parameterSupport'>
): boolean => {
  const support = model.parameterSupport?.temperature
  const max = support?.range?.max ?? support?.max
  if (max !== undefined) {
    return max <= 1
  }
  const id = getLowerBaseModelName(getRawModelId(model))
  return id.startsWith('claude') || id.includes('glm') || id.includes('kimi') || id.includes('moonshot')
}

// ---------------------------------------------------------------------------
// Model family checks
// ---------------------------------------------------------------------------

export const supportsDynamicallyLoadedTools = (apiModelId: string): boolean => {
  const bareId =
    apiModelId
      .replace(/\[1m\]$/i, '')
      .split(':')
      .pop() ?? ''
  const id = getLowerBaseModelName(bareId)
  if (!VENDOR_PATTERNS.kimi.test(id)) return true
  return /^(?:k3|kimi-k3)(?:[-_.]|$)/i.test(id)
}

export const isAnthropicModel = (model: RuntimeModelIdFields): boolean =>
  VENDOR_PATTERNS.anthropic.test(getLowerBaseModelName(getRawModelId(model)))

export const isGeminiModel = (model: RuntimeModelIdFields): boolean =>
  VENDOR_PATTERNS.gemini.test(getLowerBaseModelName(getRawModelId(model)))

export const isGemini3ModelId = (modelId: string): boolean => {
  const id = getLowerBaseModelName(modelId)
  return id.includes('gemini-3') || id === 'gemini-flash-latest' || id === 'gemini-pro-latest'
}

export const isGemini3Model = (model: RuntimeModelIdFields): boolean => isGemini3ModelId(getRawModelId(model))

export const isGemini4Model = (model: RuntimeModelIdFields): boolean =>
  /^gemini-(?:4(?:[.-]|$)|helium(?:$|[ @:-]))/.test(getLowerBaseModelName(getRawModelId(model)))

export const isGrokModel = (model: RuntimeModelIdFields): boolean =>
  VENDOR_PATTERNS.grok.test(getLowerBaseModelName(getRawModelId(model)))

export const isOpenAIModel = (model: RuntimeModelIdFields): boolean =>
  VENDOR_PATTERNS.openai.test(getLowerBaseModelName(getRawModelId(model)))

export const isOpenAILLMModel = (model: RuntimeModelIdFields): boolean => {
  if (!isOpenAIModel(model)) return false
  return !getLowerBaseModelName(getRawModelId(model)).includes('gpt-4o-image')
}

export const isQwenModel = (model: RuntimeModelIdFields): boolean =>
  VENDOR_PATTERNS.qwen.test(getLowerBaseModelName(getRawModelId(model), '/'))

const DEEPSEEK_MODEL_PATTERN = /(?:^|[-_.:/])deepseek(?:[-_.:/\d]|$)/i

export const isDeepSeekModel = (
  model?: RuntimeModelIdFields,
  provider?: { id?: string; presetProviderId?: string | null }
): boolean => {
  if (!model) return false
  if (model.providerId === 'deepseek' || provider?.id === 'deepseek' || provider?.presetProviderId === 'deepseek') {
    return true
  }
  const rawId = getRawModelId(model)
  if (VENDOR_PATTERNS.deepseek.test(getLowerBaseModelName(rawId, '/')) || DEEPSEEK_MODEL_PATTERN.test(rawId)) {
    return true
  }
  return model.name ? DEEPSEEK_MODEL_PATTERN.test(model.name) : false
}

export const isOpenAIWebSearchChatCompletionOnlyModel = (model: RuntimeModelIdFields): boolean => {
  const id = getLowerBaseModelName(getRawModelId(model))
  return id.includes('gpt-4o-search-preview') || id.includes('gpt-4o-mini-search-preview')
}

export const isOpenAIDeepResearchModel = (model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'providerId'>): boolean => {
  if (model.providerId !== 'openai' && model.providerId !== 'openai-chat') return false
  return /deep[-_]?research/.test(getLowerBaseModelName(getRawModelId(model), '/'))
}

export const isGPT5FamilyModel = (model: RuntimeModelIdFields): boolean =>
  getLowerBaseModelName(getRawModelId(model)).includes('gpt-5')

export const isGPT5SeriesModel = (model: RuntimeModelIdFields): boolean =>
  /gpt-5(?!\.\d)/.test(getLowerBaseModelName(getRawModelId(model)))

export const isGPT51SeriesModel = (model: RuntimeModelIdFields): boolean =>
  getLowerBaseModelName(getRawModelId(model)).includes('gpt-5.1')

export const isGPT52SeriesModel = (model: RuntimeModelIdFields): boolean =>
  getLowerBaseModelName(getRawModelId(model)).includes('gpt-5.2')

export const isSupportVerbosityModel = isGPT5FamilyModel

export const isSupportFlexServiceTierModel = (model: RuntimeModelIdFields): boolean => {
  const id = getLowerBaseModelName(getRawModelId(model))
  return (id.includes('o3') && !id.includes('o3-mini')) || id.includes('o4-mini') || id.includes('gpt-5')
}

export const isSupportedFlexServiceTier = isSupportFlexServiceTierModel

export const isClaudeReasoningModel = (
  model: RuntimeModelIdFields & Pick<RuntimeModel, 'capabilities' | 'reasoning'>
): boolean => isAnthropicModel(model) && isReasoningModel(model)

export const isSupportedThinkingTokenClaudeModel = (
  model: RuntimeModelIdFields & Pick<RuntimeModel, 'reasoning'>
): boolean => isAnthropicModel(model) && isSupportedThinkingTokenModel(model)

export const isClaude4SeriesModel = (model: RuntimeModelIdFields): boolean => {
  const id = getLowerBaseModelName(stripClaudeContextMarker(getRawModelId(model)), '/')
  return /claude-(sonnet|opus|haiku)-4(?:[.-]\d+)?(?:[@\-:][\w\-:]+)?$/i.test(id)
}

/** Check if model is Claude 5 series (including Fable/Mythos lines). */
export const isClaude5SeriesModel = (model: RuntimeModelIdFields): boolean => {
  const id = getLowerBaseModelName(stripClaudeContextMarker(getRawModelId(model)), '/')
  return /claude-(?:sonnet|opus|haiku|fable|mythos)-5(?:[.-]\d+)?(?:[@\-:][\w\-:]+)?$/i.test(id)
}

export const isClaude46SeriesModel = (model: RuntimeModelIdFields): boolean => {
  const id = getLowerBaseModelName(stripClaudeContextMarker(getRawModelId(model)), '/')
  return /(?:anthropic\.)?claude-(?:opus|sonnet)-4[.-]6(?:[@\-:][\w\-:]+)?$/i.test(id)
}

export const isClaude47SeriesModel = (model: RuntimeModelIdFields): boolean => {
  const id = getLowerBaseModelName(stripClaudeContextMarker(getRawModelId(model)), '/')
  return /(?:anthropic\.)?claude-opus-4[.-]7(?:[@\-:][\w\-:]+)?$/i.test(id)
}

export const isClaudeFixedSamplingModel = (model: RuntimeModelIdFields): boolean => {
  const id = getLowerBaseModelName(stripClaudeContextMarker(getRawModelId(model)).trimStart())
  return /(?:anthropic\.)?claude-(?:opus-4[.-](?:[7-9]|1\d)|(?:opus|sonnet|haiku|fable|mythos)-[5-9](?:[.-]\d+)?|(?:fable|mythos)-(?:latest|preview))(?:[@\-:][\w\-:]+|\[[^\]]+\])?$/i.test(
    id
  )
}

export const isClaude45ReasoningModel = (model: RuntimeModelIdFields): boolean => {
  const id = getLowerBaseModelName(stripClaudeContextMarker(getRawModelId(model)), '/')
  return /claude-(sonnet|opus|haiku)-4(-|.)5(?:-[\w-]+)?$/i.test(id)
}

export const isQwenMTModel = (model: RuntimeModelIdFields): boolean =>
  getLowerBaseModelName(getRawModelId(model)).includes('qwen-mt')

export const isQwen35to39Model = (model: RuntimeModelIdFields): boolean =>
  /^qwen3\.[5-9]/.test(getLowerBaseModelName(getRawModelId(model), '/'))

export const isSupportedThinkingTokenQwenModel = (
  model: RuntimeModelIdFields & Pick<RuntimeModel, 'reasoning'>
): boolean => {
  if (!isQwenModel(model)) return false
  const id = getLowerBaseModelName(getRawModelId(model), '/')
  if (['coder', 'asr', 'tts', 'reranker', 'embedding', 'instruct', 'thinking'].some((f) => id.includes(f))) {
    return false
  }
  return isSupportedThinkingTokenModel(model)
}

export const isPureGenerateImageModel = (model: Pick<RuntimeModel, 'capabilities'>): boolean => {
  if (!isGenerateImageModel(model) && !isTextToImageModel(model)) return false
  if (isFunctionCallingModel(model)) return false
  return true
}

export const getModelSupportedVerbosity = (
  model: RuntimeModelIdFields | undefined | null
): (string | null | undefined)[] => {
  if (!model || !isSupportVerbosityModel(model)) return [undefined]

  const id = getLowerBaseModelName(getRawModelId(model))
  if (!isGPT5FamilyModel(model)) return [undefined]

  if (id.includes('chat')) return [undefined, null, 'medium']
  if (id.includes('codex')) {
    if (isGPT5SeriesModel(model) || isGPT51SeriesModel(model) || isGPT52SeriesModel(model)) {
      return [undefined, null, 'medium']
    }
    return [undefined, null, 'low', 'medium', 'high']
  }
  if (id.includes('pro')) return [undefined, null, 'low', 'medium', 'high']
  return [undefined, null, 'low', 'medium', 'high']
}

// ---------------------------------------------------------------------------
// Name extraction utilities
// ---------------------------------------------------------------------------

export function stripClaudeContextMarker(apiModelId: string): string {
  return apiModelId.replace(/\s*\[1m\]\s*$/i, '').trimEnd()
}

export const getBaseModelName = (id: string, delimiter: string = '/'): string => {
  const parts = id.split(delimiter)
  return parts[parts.length - 1]
}

export const getLowerBaseModelName = (id: string, delimiter: string = '/'): string => {
  const normalizedId = id.toLowerCase().startsWith('accounts/fireworks/models/')
    ? id.replace(/(\d)p(?=\d)/g, '$1.')
    : id

  let baseModelName = getBaseModelName(normalizedId, delimiter).toLowerCase()
  if (baseModelName.endsWith(':free')) baseModelName = baseModelName.slice(0, -':free'.length)
  if (baseModelName.endsWith('(free)')) baseModelName = baseModelName.slice(0, -'(free)'.length)
  if (baseModelName.endsWith(':cloud')) baseModelName = baseModelName.slice(0, -':cloud'.length)
  return baseModelName
}

export function deriveModelGroupName(modelId: string): string | undefined {
  const normalizedId = modelId.trim()
  const pathParts = normalizedId.split('/')
  if (pathParts.length > 1) {
    return pathParts[0]?.trim() || undefined
  }

  const familyName = normalizedId.split('-')[0]?.trim()
  return familyName && familyName !== normalizedId ? familyName : undefined
}

export const groupQwenModels = <T extends { id: string; group?: string }>(models: T[]): Record<string, T[]> => {
  return models.reduce<Record<string, T[]>>((groups, model) => {
    const modelId = getLowerBaseModelName(model.id)
    const prefixMatch = modelId.match(/^(qwen(?:\d+\.\d+|2(?:\.\d+)?|-\d+b|-(?:max|coder|vl)))/i)
    const groupKey = prefixMatch ? prefixMatch[1] : model.group || '其他'

    if (!groups[groupKey]) {
      groups[groupKey] = []
    }
    groups[groupKey].push(model)
    return groups
  }, {})
}

export const GEMINI_FLASH_MODEL_REGEX = /gemini.*flash/i

export function getRawModelId(model: Pick<RuntimeModel, 'id' | 'apiModelId'>): string {
  return model.apiModelId || parseUniqueModelId(model.id).modelId
}

export const isGPT5SeriesReasoningModel = (
  model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'capabilities' | 'reasoning'>
): boolean => isGPT5SeriesModel(model) && isReasoningModel(model)
