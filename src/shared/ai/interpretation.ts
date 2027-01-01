import type { LocalModelBundleId } from '@shared/data/presets/localModel'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

import type { UnsuitableReason } from './modelSuitability'

/** The built-in plugin whose switch decides whether live interpretation exists. */
export const LIVE_INTERPRETER_PLUGIN_ID = 'cherry.live-interpreter'

/** One language direction, as BCP 47 tags. Two-way interpretation uses two directions. */
export interface InterpretationDirection {
  readonly source: string
  readonly target: string
}

/**
 * Where audio is processed. `cloud` means it leaves this computer; `service` is the name of who receives it, and
 * `providerId` the provider whose settings hold its address and key.
 */
export type InterpretationEngineLocation =
  | { readonly kind: 'local' }
  | { readonly kind: 'cloud'; readonly service: string; readonly providerId?: string }

export type InterpretationEngineIdentity = InterpretationEngineLocation & {
  readonly id: string
  /** Shown to people as it is, like the name of a service. */
  readonly name: string
  /** Plays a script and does not listen. Only a development build has such an engine. */
  readonly demo?: 'conversation' | 'failure'
}

/**
 * `installing` means that waiting is enough; `needs-download` that something still has to be installed.
 * `unsupported-provider` means that the address in the provider's settings does not offer interpretation.
 */
export type InterpretationEngineStatus =
  | 'ready'
  | 'needs-download'
  | 'installing'
  | 'needs-key'
  | 'unsupported-provider'
  | 'unsupported'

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
  /** Where a paid service publishes its prices. */
  readonly pricingUrl?: string
  readonly status: InterpretationEngineStatus
}

/** One model that an engine can work with. `local_model.statuses` says whether it is installed. */
export interface InterpretationModelChoice {
  readonly engineId: string
  readonly role: 'recognition' | 'translation'
  /** Goes into the preference of this role. */
  readonly modelId: string
  readonly name: string
  readonly bundleId: LocalModelBundleId
  /** BCP 47 tags of what a recogniser understands, or of what a translation model translates into. */
  readonly languages: readonly string[]
  readonly selected: boolean
  readonly recommended: boolean
  /** Speed and quality were measured in this engine. */
  readonly measured: boolean
  /** Every reason why the engine cannot use it on this computer. Absent when it can. */
  readonly unusable?: readonly UnsuitableReason[]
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
  /** Counts from 1 in the order speakers were first told apart. Never changes within a session. */
  readonly number: number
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

/**
 * A stretch of session time that has no captions, or no translation when the reason is `not-translated`, or only
 * those of the other source if `missing` names one.
 */
export interface InterpretationGap {
  readonly fromMs: number
  readonly toMs: number
  /**
   * `audio-lost` means that the session was not listening to its sources, whatever the engine did. `reading-aloud`
   * means that a translation was read aloud while somebody in the room was speaking.
   */
  readonly reason:
    | 'connection-lost'
    | 'direction-change'
    | 'audio-lost'
    | 'reading-aloud'
    | 'not-recognized'
    | 'not-translated'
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
  /** Milliseconds since 1970. */
  readonly startedAt: number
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
 * A `state` event with phase `starting` begins a new, empty transcript. `cleared` empties that of a session that
 * has ended, and changes nothing else.
 */
export type InterpretationSessionEvent = { readonly sequence: number; readonly sessionId: string } & (
  | { readonly type: 'state'; readonly state: InterpretationSessionState; readonly clock: InterpretationClock }
  | { readonly type: 'segment'; readonly segment: CaptionSegment }
  /** These captions are by this speaker, or by nobody known if there is none. Their text and revision stay. */
  | { readonly type: 'speaker'; readonly speaker?: CaptionSpeaker; readonly segmentIds: readonly string[] }
  | { readonly type: 'listening'; readonly listening: InterpretationListeningState }
  | { readonly type: 'gap'; readonly gap: InterpretationGap }
  | { readonly type: 'cleared' }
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

/** One translation that is read aloud, in session time. */
export interface SpokenReading {
  readonly sessionId: string
  readonly segmentId: string
  /** Just before the sound begins. */
  readonly fromMs: number
  /** When its echo is over. Absent while it is being read. */
  readonly toMs?: number
  /** Whether the session gets silence instead of the microphone in that time. */
  readonly microphoneSilent: boolean
}

/** Why translations are not read aloud at the moment. */
export type SpokenTranslationProblem =
  | { readonly reason: 'voice-unavailable' | 'voice-failed'; readonly language: string }
  /**
   * `output-unavailable` means that the chosen device is missing, `not-played` that the window gave no sound, and
   * `hears-own-sound` that the session hears system sound with the voice in it and would interpret itself.
   */
  | { readonly reason: 'output-unavailable' | 'not-played' | 'hears-own-sound' }

export interface SpokenTranslationState {
  /** The latest one of the current session or of the one that ended last. */
  readonly reading?: SpokenReading
  readonly problem?: SpokenTranslationProblem
  /**
   * Set once a sentence has waited for some seconds because people speak without a pause. Reading it now would silence
   * the microphone. Never set with headphones, and no problem.
   */
  readonly waitingForPause?: true
}

export interface SpokenVoiceOption {
  readonly modelId: string
  readonly voice: string
  readonly name: string
  readonly locale: string
}

/** What a computer can read one language with. */
export interface SpokenVoiceList {
  /** The voice that reads it without a choice. Absent if there is none. */
  readonly standard?: SpokenVoiceOption
  readonly voices: readonly SpokenVoiceOption[]
}

/** A complete WAV file, or why the language cannot be read. */
export type SpokenSample = { readonly audio: Uint8Array } | { readonly problem: SpokenTranslationProblem }

/** What the caption window has to play now. A new one replaces the one before it. */
export interface SpokenReadingRequest {
  readonly readingId: string
  /** A complete WAV file. */
  readonly audio: Uint8Array
}

/** In the pixels of the desktop, which all displays share. */
export interface ScreenRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Where the captions appear, also while no session runs. */
export interface CaptionPlace {
  /** The part of the display that windows can cover. */
  readonly workArea: ScreenRect
  /** The box as last placed. The captions have a height of their own and keep its centre and its outer edge. */
  readonly anchor: ScreenRect
  /** In percent of the work area. Null for the usual width. */
  readonly width: number | null
  /** Whether someone moved the captions. Otherwise they appear on the display with the pointer. */
  readonly moved: boolean
}

/** Where the main process put the caption window. Sizes are in the window's CSS pixels. */
export interface CaptionWindowPlacement {
  /** Side of the captions that holds the strip for the toolbar and notices. */
  readonly stripSide: 'above' | 'below'
  /** Less than asked for when the display has no more room on that side. */
  readonly stripHeight: number
  readonly maxCaptionHeight: number
  /** How wide the captions are, in percent of the display. */
  readonly widthPercent: number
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

/** What a kept transcript says about its session. The session has ended. */
export interface InterpretationTranscriptHead {
  readonly sessionId: string
  /** Milliseconds since 1970. */
  readonly startedAt: number
  /** Session time, without pauses. */
  readonly durationMs: number
  readonly engine: InterpretationEngineIdentity
  /** As last chosen in the session. */
  readonly directions: readonly InterpretationDirection[]
  readonly segmentCount: number
  readonly gapCount: number
}

/** `unreadable` when the file is damaged or written by a newer version. It can still be deleted. */
export type InterpretationTranscriptItem =
  | InterpretationTranscriptHead
  | { readonly sessionId: string; readonly unreadable: true }

export interface InterpretationTranscript extends InterpretationTranscriptHead {
  /** Unchanged, in the order they first appeared. Only one that the end cut off is not `final`. */
  readonly segments: readonly CaptionSegment[]
  readonly gaps: readonly InterpretationGap[]
}

/** What became of the last attempt to keep a transcript. Without a `problem`, it is stored. */
export interface InterpretationTranscriptResult {
  readonly sessionId: string
  readonly problem?: 'disk-full' | 'no-access' | 'unknown'
}
