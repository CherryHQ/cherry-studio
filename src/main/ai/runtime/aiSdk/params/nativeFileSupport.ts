/**
 * Resolve which attachment modalities the target (provider, model) can take as
 * **native user-message file input** — the routing gate in `prepareChatMessages`:
 * native modalities are inlined as the real file part; everything else is sent
 * as extracted/OCR text.
 *
 * The first-party provider set + per-model PDF check are lifted from the retired
 * `pdfCompatibility` feature. Image input rides on the model capability alone.
 * Audio/video additionally require the resolved AI SDK converter to support the
 * modality; model metadata describes intrinsic capability, not wire compatibility.
 */

import { usesOpenAIChatAudio } from '@shared/ai/nativeAudio'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import {
  isAnthropicModel,
  isAudioModel,
  isGeminiModel,
  isOpenAILLMModel,
  isVideoModel,
  isVisionModel
} from '@shared/utils/model'

import type { AppProviderId } from '../../../types'

/** What a (provider, model) accepts as a native user-message file part. */
export const STANDARD_NATIVE_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp'
])

export const GEMINI_NATIVE_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  ...STANDARD_NATIVE_IMAGE_MIME_TYPES,
  'image/heic',
  'image/heif'
])

export const DASHSCOPE_NATIVE_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  ...STANDARD_NATIVE_IMAGE_MIME_TYPES,
  'image/bmp',
  'image/heic',
  'image/heif'
])

export interface NativeFileSupport {
  readonly image: boolean
  readonly imageMimeTypes?: ReadonlySet<string>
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
  readonly aiSdkProviderId: AppProviderId
  readonly runtimeProviderId: AppProviderId
}

export function supportsOpenAIResponsesMedia(provider: Provider, model: Model, routing: NativeFileRouting): boolean {
  return (
    routing.runtimeProviderId === 'openai' &&
    routing.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES &&
    model.apiModelId === 'gpt-6.3-astra' &&
    provider.id !== 'openai-codex' &&
    provider.presetProviderId !== 'openai-codex'
  )
}

/**
 * First-party protocols that accept native file user-message input.
 *
 * This is a conservative **default allow-list** (carried over from the retired
 * `pdfCompatibility`): an unknown third-party provider does not get native PDF,
 * so we never hand a file part to a compat endpoint that can't take one. It can
 * later be superseded by provider-level metadata / a toggle declaring native
 * file support — `resolveNativeFileSupport` already receives `provider`, so
 * adding that boolean needs no signature change.
 */
const NATIVE_FILE_PROVIDER_IDS = new Set<AppProviderId>([
  // The resolver emits the base `openai` id only for the Responses endpoint
  // (chat-completions resolves to `openai-chat`/`openai-compatible`).
  'openai',
  'anthropic',
  'google',
  'azure',
  'azure-responses',
  'google-vertex',
  'bedrock',
  'anthropic-vertex'
])

/** Providers known to choke on native file parts; force text extraction (e.g. Qiniu, #15090). */
const FORCE_TEXT_PROVIDER_IDS = new Set<string>(['qiniu'])

/** AI SDK converters that reject or discard every audio/video file part. */
const NO_NATIVE_AUDIO_VIDEO_PROVIDER_IDS = new Set<AppProviderId>([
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

/** AI SDK converters with native support for both audio and video file parts. */
const NATIVE_AUDIO_VIDEO_PROVIDER_IDS = new Set<AppProviderId>(['google', 'google-vertex', 'openrouter', 'local-llm'])

/** OpenAI chat-compatible converters: partial audio support, no video file parts. */
const OPENAI_CHAT_MEDIA_PROVIDER_IDS = new Set<AppProviderId>([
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
  runtimeProviderId: AppProviderId,
  endpointType?: EndpointType
): NativeAudioVideoSupport {
  if (NO_NATIVE_AUDIO_VIDEO_PROVIDER_IDS.has(runtimeProviderId)) return { audio: false, video: false }
  // Protocol-level denials override otherwise-capable converters.
  if (endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES || endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) {
    return { audio: false, video: false }
  }
  if (NATIVE_AUDIO_VIDEO_PROVIDER_IDS.has(runtimeProviderId)) return { audio: true, video: true }
  if (OPENAI_CHAT_MEDIA_PROVIDER_IDS.has(runtimeProviderId)) return { audio: true, video: false }

  // Multi-backend providers retain their own provider id, so their resolved
  // endpoint is the source of truth for which converter they select internally.
  if (endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) {
    return { audio: true, video: false }
  }
  if (endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) {
    return { audio: true, video: true }
  }

  // Preserve the previous model-only behavior for unclassified endpoints.
  return { audio: true, video: true }
}

function isFirstPartyFileProvider(provider: Provider, aiSdkProviderId: AppProviderId): boolean {
  if (
    FORCE_TEXT_PROVIDER_IDS.has(provider.id) ||
    (provider.presetProviderId != null && FORCE_TEXT_PROVIDER_IDS.has(provider.presetProviderId))
  ) {
    return false
  }
  return NATIVE_FILE_PROVIDER_IDS.has(aiSdkProviderId)
}

function supportsNativePdf(provider: Provider, model: Model, aiSdkProviderId: AppProviderId): boolean {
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
  provider: Provider,
  model: Model,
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
  const isGeminiEndpoint =
    (routing.runtimeProviderId === 'google' ||
      routing.runtimeProviderId === 'google-vertex' ||
      (routing.endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT &&
        routing.runtimeProviderId !== 'google-vertex-anthropic' &&
        routing.runtimeProviderId !== 'google-vertex-maas')) &&
    isGeminiModel(model)
  const isDashScopeEndpoint =
    (routing.runtimeProviderId === 'dashscope' ||
      routing.aiSdkProviderId === 'dashscope' ||
      provider.id === 'dashscope' ||
      provider.presetProviderId === 'dashscope') &&
    routing.endpointType !== ENDPOINT_TYPE.ANTHROPIC_MESSAGES
  const imageMimeTypes = isGeminiEndpoint
    ? GEMINI_NATIVE_IMAGE_MIME_TYPES
    : isDashScopeEndpoint
      ? DASHSCOPE_NATIVE_IMAGE_MIME_TYPES
      : STANDARD_NATIVE_IMAGE_MIME_TYPES

  return {
    ...(openaiMedia || aihubmixAudio ? { audioInputPolicy: 'openai-responses' as const } : {}),
    ...(usesOpenAIChatAudio(model, provider, routing) ? { audioInputPolicy: 'openai-chat' as const } : {}),
    ...(routing.endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT &&
    (routing.runtimeProviderId === 'google' || routing.runtimeProviderId === 'google-vertex')
      ? { assistantAudio: true as const }
      : {}),
    image: isVisionModel(model),
    imageMimeTypes,
    pdf: supportsNativePdf(provider, model, routing.aiSdkProviderId),
    audio: mediaSupport.audio && isAudioModel(model),
    video: mediaSupport.video && isVideoModel(model)
  }
}
