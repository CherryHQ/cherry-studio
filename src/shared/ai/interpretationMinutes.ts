import type { CaptionSegment, InterpretationGap } from './interpretation'

export const MINUTES_SECTIONS = ['summary', 'topics', 'decisions', 'tasks', 'questions'] as const
export type MinutesSection = (typeof MINUTES_SECTIONS)[number]

/** What each template asks for, in the order in which it is shown. */
export const MINUTES_TEMPLATE_SECTIONS = {
  general: ['summary', 'topics', 'decisions', 'tasks', 'questions'],
  project: ['summary', 'tasks', 'decisions', 'topics', 'questions'],
  interview: ['summary', 'topics', 'questions', 'tasks'],
  class: ['summary', 'topics', 'questions', 'tasks'],
  custom: ['summary', 'topics', 'decisions', 'tasks', 'questions']
} as const satisfies Record<string, readonly MinutesSection[]>
export type MinutesTemplate = keyof typeof MINUTES_TEMPLATE_SECTIONS

/** In characters, for the person's own request and for each change. */
export const MINUTES_REQUEST_MAX_LENGTH = 400
/** Later ones take the place of the oldest. */
export const MINUTES_CHANGES_MAX = 10
/** Shorter meetings are quicker to read than their minutes, so those are written only if the person insists. */
export const MINUTES_MIN_SENTENCES = 4

export interface MinutesOptions {
  readonly template: MinutesTemplate
  /** Sections of the template that the person left out. */
  readonly without?: readonly MinutesSection[]
  /** BCP 47 tag. Null for the language that was spoken most. */
  readonly language: string | null
  /** The person's own request. Only the template `custom` uses it. */
  readonly request?: string
  /** What the person wanted to be different from the minutes before, in their own words and one after another. */
  readonly changes?: readonly string[]
}

/** What minutes need of a session that has ended. */
export interface MinutesTranscript {
  readonly sessionId: string
  readonly segments: readonly CaptionSegment[]
  readonly gaps: readonly InterpretationGap[]
}

/** Speakers stay references, so that a name given later appears in minutes written before. */
export type MinutesText = readonly (string | { readonly speakerId: string })[]

/** A sentence, in the revision that the model read. */
export interface MinutesSource {
  readonly segmentId: string
  readonly revision: number
}

export interface MinutesPoint {
  /** Unique within these minutes. */
  readonly id: string
  readonly text: MinutesText
  /** Heading that the point belongs to. Only in `topics`. */
  readonly topic?: MinutesText
  /** Only in `tasks`, and only if it was said. */
  readonly owner?: MinutesText
  /** Only in `tasks`, and only if it was said. */
  readonly due?: string
  /** Never empty, in the order of their time. */
  readonly sources: readonly MinutesSource[]
  /** Holds a number or date that could not be compared with what was said. */
  readonly unverified?: true
}

/** Why nothing was written, or why a stretch of the meeting is missing. */
export type MinutesErrorReason =
  | 'answer_invalid'
  | 'cancelled'
  | 'key_rejected'
  | 'model_failed'
  | 'model_unavailable'
  | 'no_credit'
  | 'offline'
  | 'service_busy'
  | 'too_long'

export interface InterpretationMinutes {
  readonly sessionId: string
  readonly template: MinutesTemplate
  /** BCP 47 tag of the language they are written in. */
  readonly language: string
  /** Absent if the model gave none that could be traced. */
  readonly title?: MinutesText
  /** In the order of the template. A section without points was asked for, and nothing was said about it. */
  readonly sections: readonly { readonly section: MinutesSection; readonly points: readonly MinutesPoint[] }[]
  /**
   * One entry for each point that was left out, because it still said something that its sentences do not. The
   * sentences show what may be missing. There are none if the point named only sentences that do not exist.
   */
  readonly dropped: readonly { readonly sources: readonly MinutesSource[] }[]
  /** Stretches of session time that are not in the minutes because writing them failed. */
  readonly missing: readonly { readonly fromMs: number; readonly toMs: number; readonly reason: MinutesErrorReason }[]
}

/** `parts` can grow, because a part that turns out to be too long is split. */
export interface MinutesProgress {
  readonly step: 'writing' | 'merging'
  /** From 1. */
  readonly part: number
  readonly parts: number
}

/** Who gets the text of the meeting. Show all of it before the first run. */
export interface MinutesReceiver {
  /** Changes with the model, the service and its address. A run names the one that the person was shown. */
  readonly id: string
  readonly modelName: string
  readonly serviceName: string
  /** Host of the service. Absent if its address is not known here. */
  readonly address?: string
  /** `local` means that the text stays on this computer. */
  readonly place: 'local' | 'service'
  /** Whether a run may begin without asking. Always true for `local`. */
  readonly confirmed: boolean
}

/** Minutes as they were written at one time. */
export interface MinutesVersion {
  readonly minutes: InterpretationMinutes
  readonly options: MinutesOptions
  readonly writer: Pick<MinutesReceiver, 'modelName' | 'serviceName' | 'place'>
  /** In milliseconds since the epoch. Tells the versions of a session apart. */
  readonly writtenAt: number
  /** Somebody changed them by hand since. */
  readonly edited?: true
}

/** A change by hand to one point. Null empties a field. */
export type MinutesPointEdit =
  | { readonly text: MinutesText }
  | { readonly owner: MinutesText | null }
  | { readonly due: string | null }
  | { readonly deleted: true }

/** The minutes of one session. */
export interface SessionMinutes {
  readonly current: MinutesVersion
  /** What `current` took the place of. */
  readonly previous?: MinutesVersion
}

/** As windows get them. */
export interface KeptMinutes extends SessionMinutes {
  /** False while they are only in memory, where they end with the text of their session. */
  readonly stored: boolean
}

/** Why something was not done. Nothing was sent. */
export type MinutesRefusalReason =
  | 'busy'
  | 'invalid_request'
  | 'minutes_not_found'
  | 'minutes_replaced'
  | 'minutes_unreadable'
  | 'model_cannot_chat'
  | 'model_disabled'
  | 'model_required'
  | 'plugin_disabled'
  | 'receiver_changed'
  | 'receiver_unconfirmed'
  | 'session_active'
  | 'transcript_empty'
  | 'transcript_not_found'
  | 'transcript_short'
  | 'transcript_unreadable'

interface MinutesRunIdentity {
  readonly sessionId: string
  readonly options: MinutesOptions
  readonly receiver: MinutesReceiver
}

/**
 * The last run. What it wrote belongs to the session once it is done. `minutes` of one that failed or was cancelled
 * hold the parts that were finished before.
 */
export type MinutesRunState =
  | { readonly phase: 'idle' }
  | (MinutesRunIdentity & { readonly phase: 'writing' | 'merging'; readonly part: number; readonly parts: number })
  | (MinutesRunIdentity & { readonly phase: 'done' })
  | (MinutesRunIdentity & {
      readonly phase: 'failed'
      readonly reason: MinutesErrorReason
      readonly minutes?: InterpretationMinutes
    })
  | (MinutesRunIdentity & { readonly phase: 'cancelled'; readonly minutes?: InterpretationMinutes })
