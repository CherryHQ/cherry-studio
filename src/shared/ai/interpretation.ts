import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

/** One language direction, as BCP 47 tags. Two-way interpretation uses two directions. */
export interface InterpretationDirection {
  readonly source: string
  readonly target: string
}

/** Where audio is processed. `cloud` means it leaves this computer; `service` is the name of who receives it. */
export type InterpretationEngineLocation =
  | { readonly kind: 'local' }
  | { readonly kind: 'cloud'; readonly service: string }

export type InterpretationEngineIdentity = InterpretationEngineLocation & {
  readonly id: string
  /** Shown to people as it is, like the name of a service. */
  readonly name: string
}

export type InterpretationEngineStatus = 'ready' | 'needs-download' | 'needs-key' | 'unsupported'

export type InterpretationEngineInfo = InterpretationEngineIdentity & {
  readonly languages: readonly InterpretationDirection[]
  /** Works without a network connection once it is ready. */
  readonly offline: boolean
  /** Can also produce translated speech. */
  readonly speech: boolean
  /** Accepts a list of words to recognise. */
  readonly hotwords: boolean
  /** Labels segments with a speaker. */
  readonly speakers: boolean
  readonly status: InterpretationEngineStatus
}

/**
 * One side of a segment. The full text is `settled + tentative`.
 *
 * It maps to `TranscriptRevision`: `settled` is `text` before `provisionalStart`, `tentative` is the rest.
 */
export interface CaptionText {
  readonly lang: string
  /** Does not change while the segment is open; it only grows at its end. */
  readonly settled: string
  /** May be replaced by any later revision. */
  readonly tentative: string
}

export interface CaptionSpeaker {
  /** Stable within one session. */
  readonly id: string
  readonly name?: string
  readonly match: 'none' | 'unsure' | 'matched' | 'manual'
}

/** One sentence or clause by one speaker. Each update replaces the previous revision as a whole. */
export interface CaptionSegment {
  /** Unique within one session, including after a reconnect. */
  readonly id: string
  /** Increases with every update of this segment. */
  readonly revision: number
  /** Original and translation are complete and nothing is tentative. A later final revision may still correct it. */
  readonly final: boolean
  /** Session time: milliseconds of captured audio since the start, which stands still while paused. */
  readonly startMs: number
  /** Absent while the person is still speaking. */
  readonly endMs?: number
  readonly speaker?: CaptionSpeaker
  readonly source: CaptionText
  readonly translation: CaptionText
}

/** What voice detection hears. `noise` is sound without speech; `no-signal` is no sound at all. */
export type InterpretationListeningState = 'speech' | 'noise' | 'silence' | 'no-signal'

/** A tenth of a second in a test of the microphone. */
export interface InterpretationMicrophoneTestSound {
  /** From 0 to 1, before gain. */
  readonly level: number
  /** Absent without a speech detector. */
  readonly listening?: InterpretationListeningState
}

/** One thing that a session can listen to. `system` is what the computer plays. */
export type InterpretationSoundSource = 'microphone' | 'system'

/** A stretch of session time that has no captions, or only those of the other source if `missing` names one. */
export interface InterpretationGap {
  readonly fromMs: number
  readonly toMs: number
  /** `audio-lost` means that the session was not listening to its sources, whatever the engine did. */
  readonly reason: 'connection-lost' | 'direction-change' | 'audio-lost'
  /** Only in a session with two sources. Nothing was heard where the gaps of both overlap. */
  readonly missing?: InterpretationSoundSource
}

/** Session time, without pauses. While `running`, it advances from the moment it was received. */
export interface InterpretationClock {
  readonly elapsedMs: number
  readonly running: boolean
}

interface InterpretationSessionIdentity {
  readonly sessionId: string
  /** The same for the whole session. */
  readonly engine: InterpretationEngineIdentity
  /** Already the new ones in phase `switching`. */
  readonly directions: readonly InterpretationDirection[]
}

/** What paused the session. It stays until the session is resumed, whatever happens in between. */
export type InterpretationPauseReason =
  | 'user'
  | 'screen-locked'
  | 'system-sleep'
  | 'microphone-unavailable'
  | 'system-sound-unavailable'
  /** The session had both sources and lost both. */
  | 'sound-unavailable'

export type InterpretationSessionState =
  | { readonly phase: 'idle' }
  | (InterpretationSessionIdentity & {
      readonly phase: 'starting' | 'running' | 'switching' | 'reconnecting' | 'stopping' | 'stopped'
    })
  | (InterpretationSessionIdentity & { readonly phase: 'paused'; readonly reason: InterpretationPauseReason })
  | (InterpretationSessionIdentity & { readonly phase: 'failed'; readonly reason: InterpretationErrorReason })

export type InterpretationPhase = InterpretationSessionState['phase']

/**
 * `sequence` increases with every event while the application runs, across sessions.
 * A `state` event with phase `starting` begins a new, empty transcript.
 */
export type InterpretationSessionEvent = { readonly sequence: number; readonly sessionId: string } & (
  | { readonly type: 'state'; readonly state: InterpretationSessionState; readonly clock: InterpretationClock }
  | { readonly type: 'segment'; readonly segment: CaptionSegment }
  | { readonly type: 'listening'; readonly listening: InterpretationListeningState }
  | { readonly type: 'gap'; readonly gap: InterpretationGap }
)

/** Of the whole application. `unknown` where the system does not tell. */
export type MicrophonePermission = 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown'

/**
 * `opening` lasts until the source delivers, also while it is opened again for a few seconds. `lost` means that this
 * failed and that the session goes on with its other source until this one returns.
 */
export type InterpretationCaptureStatus = 'off' | 'opening' | 'on' | 'lost'

export interface InterpretationMicrophoneState {
  readonly permission: MicrophonePermission
  readonly capture: InterpretationCaptureStatus
  /** Name of the device in use, once it is on. Empty if the system gives none. */
  readonly device?: string
}

export interface InterpretationSystemSoundState {
  readonly supported: boolean
  /**
   * macOS offers no way to read it, so it is `unknown` until the first check since the application started. Windows
   * never refuses it: `granted`, or `unknown` from when it could not be opened until it opens again.
   */
  readonly permission: 'unknown' | 'granted' | 'denied'
  readonly capture: InterpretationCaptureStatus
  /**
   * Whether this application's own sound is left out. `unknown` until system sound was opened once, because only an
   * opened source can tell. Until then, treat it like `included`.
   */
  readonly ownSound: 'unknown' | 'excluded' | 'included'
}

/** Something that the caption window has to capture. A new ID replaces the capture of the same source before it. */
export interface InterpretationCaptureRequest {
  readonly captureId: string
  readonly source: InterpretationSoundSource
  /** Null for the system default, and for system sound. */
  readonly deviceId: string | null
}

/**
 * What became of a capture. Every event but `opened` ends it: `default-changed` when the system default is another
 * device now, `unavailable` when the device is missing or stopped delivering, `denied` when permission is missing, and
 * `closed` when the main process had asked for the end.
 */
export type InterpretationCaptureEvent =
  /**
   * `device` is its name and `deviceId` the physical device, if the system tells. `ownSoundExcluded` is what the
   * browser says about opened system sound.
   */
  | {
      readonly type: 'opened'
      readonly device: string
      readonly deviceId?: string
      readonly ownSoundExcluded?: boolean
    }
  | { readonly type: 'default-changed' | 'denied' }
  /** `quietSince`: `Date.now()` when the open device last delivered. What arrived after it was not its sound. */
  | { readonly type: 'unavailable'; readonly quietSince?: number }
  /** `frames`: all that were captured in whole chunks, delivered or not. */
  | { readonly type: 'closed'; readonly frames: number }

/** Where the main process put the caption window. Sizes are in the window's CSS pixels. */
export interface CaptionWindowPlacement {
  /** Side of the captions that holds the strip for the toolbar and notices. */
  readonly stripSide: 'above' | 'below'
  /** Less than asked for when the display has no more room on that side. */
  readonly stripHeight: number
  readonly maxCaptionHeight: number
}

/** Everything published up to `sequence`. Apply only events with a higher sequence on top of it. */
export interface InterpretationSnapshot {
  readonly sequence: number
  readonly state: InterpretationSessionState
  readonly clock: InterpretationClock
  /** Latest revision of each segment, in the order they first appeared. */
  readonly segments: readonly CaptionSegment[]
  readonly gaps: readonly InterpretationGap[]
  /** Present while running, once voice detection has reported. */
  readonly listening?: InterpretationListeningState
}
