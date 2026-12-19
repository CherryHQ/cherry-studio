import type { AudioChunk, AudioEncoding, PcmSampleRate } from './audio'
import type { VoiceRuntimeError } from './errors'

export type FetchLike = typeof fetch

export interface WebSocketMessageEventLike {
  readonly data: string | ArrayBuffer | Uint8Array
}

export interface WebSocketCloseEventLike {
  readonly code?: number
  readonly reason?: string
}

export type WebSocketListenerMap = {
  open: () => void
  message: (event: WebSocketMessageEventLike) => void
  error: (event: unknown) => void
  close: (event: WebSocketCloseEventLike) => void
}

/**
 * Minimal standard WebSocket surface compatible with React Native, browsers, and Node/undici test mocks.
 */
export interface WebSocketLike {
  readonly readyState: number
  readonly bufferedAmount: number
  binaryType?: string
  send(data: string | ArrayBuffer | Uint8Array): void
  close(code?: number, reason?: string): void
  addEventListener<K extends keyof WebSocketListenerMap>(type: K, listener: WebSocketListenerMap[K]): void
  removeEventListener<K extends keyof WebSocketListenerMap>(type: K, listener: WebSocketListenerMap[K]): void
}

export type WebSocketFactory = (
  url: string,
  options?: { readonly headers?: Record<string, string>; readonly protocols?: string[] }
) => WebSocketLike

export interface VoiceTransportDeps {
  readonly fetch?: FetchLike
  /** Required for authenticated sockets. The host maps headers to its native constructor. */
  readonly createWebSocket?: WebSocketFactory
}

export interface SttBatchInput {
  readonly audio: Uint8Array
  readonly mimeType: string
  readonly filename?: string
  readonly model?: string
  readonly language?: string
  readonly prompt?: string
  readonly signal?: AbortSignal
}

export interface SttBatchResult {
  readonly text: string
  readonly language?: string
  readonly durationSeconds?: number
}

export interface SttBatchAdapter {
  transcribe(input: SttBatchInput): Promise<SttBatchResult>
}

export interface TtsSynthesizeOptions {
  readonly text: string
  readonly voiceId: string
  readonly model?: string
  readonly speed?: number
  readonly format?: AudioEncoding
  readonly sampleRate?: PcmSampleRate
  readonly signal?: AbortSignal
}

export interface TtsStreamAdapter {
  synthesizeStream(options: TtsSynthesizeOptions): AsyncIterable<AudioChunk>
}

export type VoiceCallPhase =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'interrupted'
  | 'closed'
  | 'error'

export interface RealtimeToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

export interface RealtimeToolCall {
  readonly callId: string
  readonly name: string
  readonly argumentsJson: string
}

export type RealtimeVoiceEvent =
  | { readonly type: 'phase'; readonly phase: VoiceCallPhase }
  | { readonly type: 'audio'; readonly chunk: AudioChunk }
  | { readonly type: 'speech_started'; readonly truncateItemId?: string }
  | { readonly type: 'input_committed'; readonly itemId: string }
  | { readonly type: 'user_transcript'; readonly text: string; readonly final: boolean; readonly itemId?: string }
  | {
      readonly type: 'assistant_transcript'
      readonly responseId?: string
      readonly itemId?: string
      readonly delta: string
      readonly fullText: string
      readonly final: boolean
    }
  | {
      readonly type: 'barge_in'
      readonly stage: 'duck' | 'confirmed' | 'resumed'
      readonly responseId?: string
      readonly itemId?: string
      readonly truncateItemId?: string
    }
  | { readonly type: 'tool_call'; readonly call: RealtimeToolCall }
  | { readonly type: 'turn_complete'; readonly responseId?: string; readonly itemId?: string }
  | { readonly type: 'error'; readonly error: VoiceRuntimeError }

export interface RealtimeVoiceSession {
  connect(signal?: AbortSignal): Promise<void>
  sendAudio(pcm16: Uint8Array): void
  endAudioStream?(): void
  sendText(text: string, role?: 'user' | 'system'): void
  interrupt(audioEndMs?: number): void
  truncate?(itemId: string, audioEndMs: number): void
  submitToolResult?(callId: string, output: string): void
  close(): Promise<void>
  subscribe(listener: (event: RealtimeVoiceEvent) => void): () => void
}
