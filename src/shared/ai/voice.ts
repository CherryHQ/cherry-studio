import type { VoiceVendorId } from '@cherrystudio/voice-runtime/contracts'
import { isUnsupportedRealtimeModel } from '@cherrystudio/voice-runtime/discovery'
import { type Model, parseUniqueModelId, type UniqueModelId, UniqueModelIdSchema } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isRealtimeModel, isSpeechToTextModel, isTextToSpeechModel } from '@shared/utils/model'
import { isGeminiProvider, matchesPreset } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

export function isCloudVoiceModelId(modelId: string): modelId is UniqueModelId {
  return !modelId.startsWith('local-voice::') && UniqueModelIdSchema.safeParse(modelId).success
}

export function resolveCloudVoiceVendor(provider: Provider): VoiceVendorId {
  if (matchesPreset(provider, SystemProviderIds.openai)) return 'openai'
  if (isGeminiProvider(provider)) return 'gemini'
  if (matchesPreset(provider, SystemProviderIds['volcengine-speech'])) return 'volcengine'
  if (matchesPreset(provider, SystemProviderIds.elevenlabs)) return 'elevenlabs'
  if (
    matchesPreset(provider, SystemProviderIds.minimax) ||
    matchesPreset(provider, SystemProviderIds['minimax-global'])
  )
    return 'minimax'
  return 'openai-compatible'
}

export function supportsCloudSpeech(model: Model, vendorId: VoiceVendorId): boolean {
  return isTextToSpeechModel(model) && !isRealtimeModel(model) && vendorId !== 'gemini'
}

function rawVoiceModelId(model: Pick<Model, 'id' | 'apiModelId'>): string {
  if (model.apiModelId) return model.apiModelId
  return UniqueModelIdSchema.safeParse(model.id).success ? parseUniqueModelId(model.id).modelId : model.id
}

export function supportsCloudTranscription(model: Model, vendorId: VoiceVendorId): boolean {
  return (
    (vendorId === 'openai' || vendorId === 'openai-compatible') &&
    isSpeechToTextModel(model) &&
    !isRealtimeModel(model) &&
    !isUnsupportedRealtimeModel(rawVoiceModelId(model))
  )
}

export function supportsCloudRealtime(model: Model, vendorId: VoiceVendorId): boolean {
  return (
    isRealtimeModel(model) &&
    !isUnsupportedRealtimeModel(rawVoiceModelId(model)) &&
    (vendorId === 'openai' || vendorId === 'gemini' || vendorId === 'volcengine')
  )
}

export const SpeechInputKind = { Text: 'text', TextStream: 'text-stream' } as const
export type SpeechInputKind = (typeof SpeechInputKind)[keyof typeof SpeechInputKind]

export const SpeechOutputKind = { Audio: 'audio', PcmStream: 'pcm-stream' } as const
export type SpeechOutputKind = (typeof SpeechOutputKind)[keyof typeof SpeechOutputKind]

export interface SpeechPcmFormat {
  readonly sampleRate: number
  readonly channels: number
}

export interface SpeechPcmChunk {
  readonly startFrame: number
  readonly samples: Float32Array
}

export interface SpeechStreamIdentity {
  readonly sessionId: string
  readonly requestId: string
  readonly attemptId: number
}

export type SpeechStreamEvent = SpeechStreamIdentity &
  ({ readonly type: 'pcm'; readonly chunk: SpeechPcmChunk } | { readonly type: 'end'; readonly frames: number })

export const TranscriptionInputKind = { Audio: 'audio', PcmStream: 'pcm-stream' } as const
export type TranscriptionInputKind = (typeof TranscriptionInputKind)[keyof typeof TranscriptionInputKind]

export const TranscriptionOutputKind = { Final: 'final', Revisions: 'revisions' } as const
export type TranscriptionOutputKind = (typeof TranscriptionOutputKind)[keyof typeof TranscriptionOutputKind]

export interface VoiceCapabilities {
  readonly speech?: readonly { readonly input: SpeechInputKind; readonly output: SpeechOutputKind }[]
  readonly transcription?: readonly {
    readonly input: TranscriptionInputKind
    readonly output: TranscriptionOutputKind
  }[]
}

export interface TranscriptRevision {
  readonly revision: number
  readonly text: string
  readonly provisionalStart: number
  readonly final: boolean
}

export type TranscriptionStreamEvent = { readonly sessionId: string; readonly requestId: string } & (
  | { readonly type: 'ready' }
  | { readonly type: 'revision'; readonly update: TranscriptRevision }
)

export const SPEECH_TEXT_STREAM_LIMIT = 5_000
export type SpeechTextEvent = { readonly type: 'text'; readonly text: string } | { readonly type: 'flush' }
