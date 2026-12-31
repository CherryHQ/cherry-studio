import {
  getRawModelId,
  isExternalCliProvider,
  isNonChatModel,
  type RuntimeProvider
} from '@cherrystudio/model-runtime/types'
import { CHERRYAI_PROVIDER_ID, isManagedCherryAiDefaultModel } from '@shared/data/presets/cherryai'
import type { Model } from '@shared/data/types/model'

export {
  deriveModelGroupName,
  GEMINI_FLASH_MODEL_REGEX,
  getBaseModelName,
  getLowerBaseModelName,
  getModelSupportedReasoningEffortOptions,
  getModelSupportedVerbosity,
  getRawModelId,
  groupQwenModels,
  isAnthropicModel,
  isAudioModel,
  isClaude45ReasoningModel,
  isClaude46SeriesModel,
  isClaude47SeriesModel,
  isClaude4SeriesModel,
  isClaude5SeriesModel,
  isClaudeFixedSamplingModel,
  isClaudeReasoningModel,
  isDeepSeekModel,
  isEditImageModel,
  isEmbeddingModel,
  isFixedReasoningModel,
  isFunctionCallingModel,
  isGemini3Model,
  isGemini3ModelId,
  isGemini4Model,
  isGeminiModel,
  isGenerateAudioModel,
  isGenerateImageModel,
  isGenerateVideoModel,
  isGPT51SeriesModel,
  isGPT52SeriesModel,
  isGPT5FamilyModel,
  isGPT5SeriesModel,
  isGPT5SeriesReasoningModel,
  isGrokModel,
  isMaxTemperatureOneModel,
  isNonChatModel,
  isOpenAIDeepResearchModel,
  isOpenAILLMModel,
  isOpenAIModel,
  isOpenAIWebSearchChatCompletionOnlyModel,
  isPureGenerateImageModel,
  isQwen35to39Model,
  isQwenModel,
  isQwenMTModel,
  isReasoningModel,
  isRerankModel,
  isSpeechToTextModel,
  isSupportedFlexServiceTier,
  isSupportedReasoningEffortModel,
  isSupportedThinkingTokenClaudeModel,
  isSupportedThinkingTokenModel,
  isSupportedThinkingTokenQwenModel,
  isSupportFlexServiceTierModel,
  isSupportTemperatureModel,
  isSupportTopPModel,
  isSupportVerbosityModel,
  isTemperatureTopPMutuallyExclusiveModel,
  isTextToImageModel,
  isTextToSpeechModel,
  isVideoModel,
  isVisionModel,
  projectModelParameterSupport,
  stripClaudeContextMarker,
  supportsDynamicallyLoadedTools
} from '@cherrystudio/model-runtime/types'

export const isFreeModel = (model: Pick<Model, 'id' | 'name' | 'providerId'>): boolean => {
  if (model.providerId === CHERRYAI_PROVIDER_ID) {
    return true
  }

  return (model.id + model.name).toLowerCase().includes('free')
}

export const isGatewayRoutableModel = (model: Model, provider?: Pick<RuntimeProvider, 'authMethods'>): boolean => {
  if (provider && isExternalCliProvider(provider)) return false
  if (model.providerId.includes(':') || isNonChatModel(model)) return false
  return !isManagedCherryAiDefaultModel(model.providerId, getRawModelId(model))
}

/** Models the public API gateway and Code Mate may expose. */
export const isPublicGatewayRoutableModel = isGatewayRoutableModel
