import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'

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

export function usesOpenAIResponsesAudio(model: Model): boolean {
  return model.apiModelId === 'gpt-6.3-astra' && model.endpointTypes?.includes(ENDPOINT_TYPE.OPENAI_RESPONSES) === true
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
