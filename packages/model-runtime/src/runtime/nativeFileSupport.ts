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
import { resolveAihubmixChatFamily, resolveDmxapiChatFamily, resolveGatewayChatRoute } from '../wire/gatewayChatRouting'

/** What a (provider, model) accepts as a native user-message file part. */
export interface NativeFileSupport {
  readonly image: boolean
  readonly pdf: boolean
  readonly audio: boolean
  readonly video: boolean
  /** Explicitly verified converter support for assistant-role audio replay. */
  readonly assistantAudio?: true
  readonly audioInputPolicy?: 'openai-responses' | 'openai-chat'
}

/** Native file parts left in the primary request and reused unchanged on retry. */
export interface RequiredNativeFileSupport extends NativeFileSupport {
  readonly audioInputs?: { mediaType: string; encodedBytes: number; role: 'user' | 'assistant' }[]
}

/** Resolved request routing needed to identify the actual AI SDK converter. */
export interface NativeFileRouting {
  readonly endpointType?: EndpointType
  readonly aiSdkProviderId: string
  readonly runtimeProviderId: string
}

export function supportsOpenAIResponsesMedia(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId'>,
  model: Pick<RuntimeModel, 'apiModelId'>,
  routing: NativeFileRouting
): boolean {
  return (
    routing.runtimeProviderId === 'openai' &&
    routing.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES &&
    model.apiModelId === 'gpt-6.3-astra' &&
    provider.id !== 'openai-codex' &&
    provider.presetProviderId !== 'openai-codex'
  )
}

function usesOpenAIChatAudio(
  model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'endpointTypes'>,
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'endpointConfigs' | 'defaultChatEndpoint'>,
  routing: NativeFileRouting
): boolean {
  const endpoint =
    routing.endpointType ??
    model.endpointTypes?.[0] ??
    resolveGatewayChatRoute(provider, model)?.endpointType ??
    provider.defaultChatEndpoint
  if (endpoint !== ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) return false
  const family = routing.runtimeProviderId ?? provider.endpointConfigs?.[endpoint]?.adapterFamily
  if (family === 'aihubmix') return resolveAihubmixChatFamily(model.apiModelId ?? model.id) === 'openai-chat'
  if (family === 'dmxapi') return resolveDmxapiChatFamily(model.apiModelId ?? model.id) === 'openai'
  return family === 'openai' || family === 'openai-chat' || family === 'azure' || family === 'openai-compatible'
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

const NATIVE_AUDIO_VIDEO_PROVIDER_IDS = new Set<string>(['google', 'google-vertex', 'openrouter', 'local-llm'])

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
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId'> &
    Partial<Pick<RuntimeProvider, 'endpointConfigs' | 'defaultChatEndpoint'>>,
  model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'capabilities' | 'inputModalities'> &
    Partial<Pick<RuntimeModel, 'endpointTypes'>>,
  routing: NativeFileRouting
): NativeFileSupport {
  const openaiMedia = supportsOpenAIResponsesMedia(provider, model, routing)
  // AiHubMix accepts Astra Responses audio, but its Files API cannot host video.
  const aihubmixAudio =
    routing.runtimeProviderId === 'aihubmix' &&
    routing.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES &&
    model.apiModelId === 'gpt-6.3-astra'
  const mediaSupport = openaiMedia
    ? { audio: true, video: true }
    : aihubmixAudio
      ? { audio: true, video: false }
      : resolveNativeAudioVideoSupport(routing.runtimeProviderId, routing.endpointType)
  return {
    ...(openaiMedia || aihubmixAudio ? { audioInputPolicy: 'openai-responses' as const } : {}),
    ...(usesOpenAIChatAudio(model, provider, routing) ? { audioInputPolicy: 'openai-chat' as const } : {}),
    ...(routing.endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT &&
    (routing.runtimeProviderId === 'google' || routing.runtimeProviderId === 'google-vertex')
      ? { assistantAudio: true as const }
      : {}),
    image: isVisionModel(model),
    pdf: supportsNativePdf(provider, model, routing.aiSdkProviderId),
    audio: mediaSupport.audio && isAudioModel(model),
    video: mediaSupport.video && isVideoModel(model)
  }
}
