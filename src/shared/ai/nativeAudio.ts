import {
  resolveAihubmixChatFamily,
  resolveDmxapiChatFamily,
  resolveGatewayChatRoute
} from '@shared/data/presets/gatewayChatRouting'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

export const OPENAI_CHAT_AUDIO_EXTENSIONS = ['.mp3', '.wav'] as const
export const OPENAI_RESPONSES_AUDIO_EXTENSIONS = ['.mp3', '.wav', '.ogg'] as const
export const OPENAI_RESPONSES_AUDIO_MAX_ENCODED_BYTES = 50 * 1024 * 1024
const AUDIO_MIME_TYPES = [
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/webm',
  'audio/ogg'
]

function audioEndpoint(model: Model, provider?: Provider) {
  return (
    model.endpointTypes?.[0] ??
    (provider ? (resolveGatewayChatRoute(provider, model)?.endpointType ?? provider.defaultChatEndpoint) : undefined)
  )
}

/** The OpenAI SDK's Chat Completions converter only serializes WAV and MP3. */
export function usesOpenAIChatAudio(
  model: Model,
  provider?: Provider,
  routing?: { endpointType?: EndpointType; runtimeProviderId: string }
): boolean {
  const endpoint = routing?.endpointType ?? audioEndpoint(model, provider)
  if (endpoint !== ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) return false
  const family = routing?.runtimeProviderId ?? provider?.endpointConfigs?.[endpoint]?.adapterFamily
  if (family === 'aihubmix') return resolveAihubmixChatFamily(model.apiModelId ?? model.id) === 'openai-chat'
  if (family === 'dmxapi') return resolveDmxapiChatFamily(model.apiModelId ?? model.id) === 'openai'
  return family === 'openai' || family === 'openai-chat' || family === 'azure' || family === 'openai-compatible'
}

export function usesOpenAIResponsesAudio(model: Model, provider?: Provider): boolean {
  return model.apiModelId === 'gpt-6.3-astra' && audioEndpoint(model, provider) === ENDPOINT_TYPE.OPENAI_RESPONSES
}

export function unsupportedOpenAIChatAudio(mediaType: string): boolean {
  return mediaType.startsWith('audio/') && !['audio/wav', 'audio/mpeg', 'audio/mp3'].includes(mediaType)
}

export function openAIResponsesAudioRejection(mediaType: string, encodedBytes: number): string | undefined {
  if (!AUDIO_MIME_TYPES.includes(mediaType)) return `unsupported audio format ${mediaType}`
  if (encodedBytes > OPENAI_RESPONSES_AUDIO_MAX_ENCODED_BYTES) return 'audio exceeds the 50 MiB encoded input limit'
  return undefined
}

export function acceptsOpenAIResponsesAudioFile(extension: string, bytes: number): boolean {
  return (
    (OPENAI_RESPONSES_AUDIO_EXTENSIONS as readonly string[]).includes(extension.toLowerCase()) &&
    4 * Math.ceil(bytes / 3) + 32 <= OPENAI_RESPONSES_AUDIO_MAX_ENCODED_BYTES
  )
}
