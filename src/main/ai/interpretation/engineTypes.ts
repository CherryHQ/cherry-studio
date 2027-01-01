import type {
  CaptionSegment,
  CaptionSpeaker,
  InterpretationDirection,
  InterpretationEngineInfo,
  InterpretationGap,
  InterpretationListeningState,
  InterpretationModelChoice
} from '@shared/ai/interpretation'
import type { SpeechPcmChunk } from '@shared/ai/voice'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

/** A speaker as an engine knows them. The session service adds the number. */
export type EngineSpeaker = Omit<CaptionSpeaker, 'number'>
export type EngineSegment = Omit<CaptionSegment, 'speaker'> & { readonly speaker?: EngineSpeaker }

export type InterpretationEngineEvent =
  | { readonly type: 'segment'; readonly segment: EngineSegment }
  /** Report the gap before the connection returns. Reconnecting is the engine's own job. */
  | { readonly type: 'connection'; readonly connected: boolean }
  | { readonly type: 'gap'; readonly gap: InterpretationGap }
  /** Only for an engine that detects speech itself. Host detection uses `reportListening`. */
  | { readonly type: 'listening'; readonly listening: InterpretationListeningState }
  /** The engine cannot continue. The session ends and the engine's signal aborts. */
  | { readonly type: 'failed'; readonly reason: InterpretationErrorReason }

export interface InterpretationEngineRequest {
  readonly directions: readonly InterpretationDirection[]
  /** Session time when this run begins. Above zero when the engine is restarted to change direction. */
  readonly startMs: number
  /** Aborts when the run ends for any reason. Release everything at once; later events are ignored. */
  readonly signal: AbortSignal
  readonly emit: (event: InterpretationEngineEvent) => void
}

/** Controls of a started engine. The service never overlaps calls, except `write`. */
export interface InterpretationEngineRun {
  /**
   * Mono 16 kHz audio. `startFrame / 16` is the session time in milliseconds that segments and gaps refer to.
   * The audio is continuous, silence included. `startFrame` only jumps forward where sound was lost, which is
   * reported as a gap, or while the microphone was opening.
   * Called while running or reconnecting. Must not block: the engine owns any buffering.
   */
  write(chunk: SpeechPcmChunk): void
  /** No audio follows. Finish the open segment; this may resolve before that is done, as `stop` waits for it. */
  pause(): Promise<void>
  resume(): Promise<void>
  /** Settle the last segment, then resolve. While disconnected, report the gap so far first. */
  stop(): Promise<void>
  /**
   * Settle the open segment and use the new directions from there on. Audio keeps arriving meanwhile. This may
   * resolve before that is done, if later audio waits for it.
   * Leave it out if the engine cannot switch: the service then stops this run and starts the engine again. It also
   * starts again if this takes longer than five seconds.
   */
  setDirections?(directions: readonly InterpretationDirection[]): Promise<void>
  /**
   * Someone else began to speak at this session time, which was a second or more ago. End a caption there if its words
   * are still open. Leave it out if the engine separates speakers itself or cannot cut. Must not block.
   */
  beginTurn?(atMs: number): void
}

/** `Omit` alone would merge the local and cloud variants. */
type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never

export interface InterpretationEngine {
  readonly id: string
  /** Only `false` keeps the microphone closed, for an engine that makes up its captions. Leave it out otherwise. */
  readonly usesMicrophone?: boolean
  getInfo(): Promise<WithoutId<InterpretationEngineInfo>>
  /** Only for an engine whose models people can choose. */
  listModels?(): Omit<InterpretationModelChoice, 'engineId'>[]
  /** Resolves when the engine can take audio. */
  start(request: InterpretationEngineRequest): Promise<InterpretationEngineRun>
}
