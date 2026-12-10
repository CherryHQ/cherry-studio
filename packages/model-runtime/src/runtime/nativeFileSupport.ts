import { ENDPOINT_TYPE, type EndpointType, type RuntimeModel } from '../types/model'
import {
  isAnthropicModel,
  isAudioModel,
  isGeminiModel,
  isOpenAILLMModel,
  isVideoModel,
  isVisionModel
} from '../types/modelPredicates'
import type { RuntimeProvider } from '../types/provider'

/** What a (provider, model) accepts as a native user-message file part. */
export interface NativeFileSupport {
  readonly image: boolean
  readonly pdf: boolean
  readonly audio: boolean
  readonly video: boolean
}

/** Resolved request routing needed to identify the actual AI SDK converter. */
export interface NativeFileRouting {
  readonly endpointType?: EndpointType
  readonly aiSdkProviderId: string
  readonly runtimeProviderId: string
}

const NATIVE_FILE_PROVIDER_IDS = new Set<string>([
  'openai',
  'anthropic',
  'google',
  'azure',
  'azure-responses',
  'google-vertex',
  'bedrock',
  'anthropic-vertex'
])

const FORCE_TEXT_PROVIDER_IDS = new Set<string>(['qiniu'])

const NO_NATIVE_AUDIO_VIDEO_PROVIDER_IDS = new Set<string>([
  'openai',
  'azure-responses',
  'anthropic',
  'azure-anthropic',
  'bedrock',
  'google-vertex-anthropic',
  'anthropic-vertex',
  'xai',
  'xai-responses',
  'mistral',
  'groq',
  'perplexity'
])

const NATIVE_AUDIO_VIDEO_PROVIDER_IDS = new Set<string>(['google', 'google-vertex', 'openrouter'])

const OPENAI_CHAT_MEDIA_PROVIDER_IDS = new Set<string>([
  'openai-chat',
  'openai-compatible',
  'azure',
  'github-copilot-openai-compatible',
  'google-vertex-maas'
])

interface NativeAudioVideoSupport {
  readonly audio: boolean
  readonly video: boolean
}

function resolveNativeAudioVideoSupport(
  runtimeProviderId: string,
  endpointType?: EndpointType
): NativeAudioVideoSupport {
  if (NO_NATIVE_AUDIO_VIDEO_PROVIDER_IDS.has(runtimeProviderId)) return { audio: false, video: false }
  if (endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES || endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) {
    return { audio: false, video: false }
  }
  if (NATIVE_AUDIO_VIDEO_PROVIDER_IDS.has(runtimeProviderId)) return { audio: true, video: true }
  if (OPENAI_CHAT_MEDIA_PROVIDER_IDS.has(runtimeProviderId)) return { audio: true, video: false }

  if (endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) {
    return { audio: true, video: false }
  }
  if (endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) {
    return { audio: true, video: true }
  }

  return { audio: true, video: true }
}

function isFirstPartyFileProvider(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId'>,
  aiSdkProviderId: string
): boolean {
  if (
    FORCE_TEXT_PROVIDER_IDS.has(provider.id) ||
    (provider.presetProviderId != null && FORCE_TEXT_PROVIDER_IDS.has(provider.presetProviderId))
  ) {
    return false
  }
  return NATIVE_FILE_PROVIDER_IDS.has(aiSdkProviderId)
}

function supportsNativePdf(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId'>,
  model: Pick<RuntimeModel, 'id' | 'apiModelId'>,
  aiSdkProviderId: string
): boolean {
  if (!isFirstPartyFileProvider(provider, aiSdkProviderId)) return false
  if (aiSdkProviderId === 'openai' || aiSdkProviderId === 'azure' || aiSdkProviderId === 'azure-responses') {
    return isOpenAILLMModel(model)
  }
  if (aiSdkProviderId === 'anthropic' || aiSdkProviderId === 'anthropic-vertex' || aiSdkProviderId === 'bedrock') {
    return isAnthropicModel(model)
  }
  if (aiSdkProviderId === 'google' || aiSdkProviderId === 'google-vertex') {
    return isGeminiModel(model)
  }
  return true
}

export function resolveNativeFileSupport(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId'>,
  model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'capabilities' | 'inputModalities'>,
  routing: NativeFileRouting
): NativeFileSupport {
  const mediaSupport = resolveNativeAudioVideoSupport(routing.runtimeProviderId, routing.endpointType)
  return {
    image: isVisionModel(model),
    pdf: supportsNativePdf(provider, model, routing.aiSdkProviderId),
    audio: mediaSupport.audio && isAudioModel(model),
    video: mediaSupport.video && isVideoModel(model)
  }
}
