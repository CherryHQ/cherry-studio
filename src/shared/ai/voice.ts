import type { VoiceVendorId } from '@cherrystudio/voice-runtime/contracts'
import { isUnsupportedRealtimeModel } from '@cherrystudio/voice-runtime/discovery'
import { type Model, type UniqueModelId, UniqueModelIdSchema } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { VoiceErrorReason } from '@shared/ipc/errors/voice'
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

export function supportsCloudTranscription(model: Model, vendorId: VoiceVendorId): boolean {
  return (
    (vendorId === 'openai' || vendorId === 'openai-compatible') && isSpeechToTextModel(model) && !isRealtimeModel(model)
  )
}

export function supportsCloudRealtime(model: Model, vendorId: VoiceVendorId): boolean {
  if (!isRealtimeModel(model)) return false
  if (vendorId === 'openai') return !isUnsupportedRealtimeModel(model.apiModelId ?? model.id)
  return vendorId === 'gemini' || vendorId === 'volcengine'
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

export type VoiceRealtimePhase =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'interrupted'
  | 'reconnecting'
  | 'closed'
  | 'error'

export const REALTIME_TURN_MAX_TEXT_LENGTH = 20_000
export const REALTIME_END_MAX_TURNS = 200

export interface VoiceRealtimeTurn {
  id: string
  role: 'user' | 'assistant'
  text: string
  interrupted?: boolean
  timestamp: number
  sequence?: number
}

/** Input transcription can finish after the answer. Reserve its place at the audio commit. */
export class RealtimeTurnOrder {
  private next = 0
  private readonly inputs = new Map<string, number>()

  continueAfter(sequence: number) {
    this.next = Math.max(this.next, sequence + 1)
  }

  reserve(itemId: string) {
    if (!this.inputs.has(itemId)) this.inputs.set(itemId, this.next++)
  }

  create(role: VoiceRealtimeTurn['role'], text: string, interrupted = false, itemId?: string): VoiceRealtimeTurn {
    const sequence = (itemId ? this.inputs.get(itemId) : undefined) ?? this.next++
    if (itemId) this.inputs.delete(itemId)
    return {
      id: itemId ?? crypto.randomUUID(),
      role,
      text,
      timestamp: Date.now(),
      sequence,
      ...(interrupted && { interrupted })
    }
  }
}

export function upsertRealtimeTurn(turns: VoiceRealtimeTurn[], turn: VoiceRealtimeTurn) {
  const index = turns.findIndex((t) => t.id === turn.id)
  if (index >= 0) {
    const previous = turns[index]
    turns[index] = { ...previous, text: turn.text, interrupted: turn.interrupted ?? previous.interrupted }
    return
  }
  const { sequence } = turn
  const before = sequence === undefined ? -1 : turns.findIndex((t) => t.sequence !== undefined && t.sequence > sequence)
  if (before < 0) turns.push(turn)
  else turns.splice(before, 0, turn)
}

export type VoiceRealtimeWorkStatus = 'started' | 'queued' | 'steered' | 'success' | 'paused' | 'error'

export interface VoiceRealtimeWorkState {
  status: VoiceRealtimeWorkStatus
  summary?: string
}

export type RealtimeWorkCommand =
  | { action: 'submit'; instruction: string; mode: 'follow-up' | 'steer' }
  | { action: 'status' }
  | { action: 'stop' }

export function parseRealtimeWorkToolCall(
  name: string,
  argumentsJson: string
): { ok: true; command: RealtimeWorkCommand } | { ok: false; error: string } {
  let parsed: Record<string, unknown> = {}
  if (argumentsJson.trim()) {
    try {
      const value: unknown = JSON.parse(argumentsJson)
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { ok: false, error: 'Invalid tool arguments.' }
      }
      parsed = value as Record<string, unknown>
    } catch {
      return { ok: false, error: 'Invalid tool arguments JSON.' }
    }
  }
  switch (name) {
    case 'submit_work': {
      const instruction = typeof parsed.instruction === 'string' ? parsed.instruction.trim() : ''
      if (!instruction || instruction.length > 10_000) {
        return { ok: false, error: 'Instruction must be 1 to 10,000 characters.' }
      }
      const mode = parsed.mode === 'steer' ? 'steer' : 'follow-up'
      return { ok: true, command: { action: 'submit', instruction, mode } }
    }
    case 'get_work_status':
      return { ok: true, command: { action: 'status' } }
    case 'stop_work':
      return { ok: true, command: { action: 'stop' } }
    default:
      return { ok: false, error: `Unknown tool: ${name}` }
  }
}

export type VoiceRealtimeEvent =
  | { type: 'phase'; phase: VoiceRealtimePhase }
  | { type: 'input_committed'; itemId: string }
  | { type: 'user_transcript'; text: string; final: boolean; itemId?: string }
  | { type: 'assistant_transcript'; fullText: string; final: boolean }
  | { type: 'barge_in'; generation: number; truncateItemId?: string }
  | { type: 'turn_complete' }
  | { type: 'work_update'; status: VoiceRealtimeWorkStatus; summary?: string; announce?: boolean }
  | { type: 'audio'; generation: number; sampleRate: number; samples: Float32Array }
  | { type: 'error'; reason: VoiceErrorReason; recoverable?: boolean }
  | { type: 'closed' }
