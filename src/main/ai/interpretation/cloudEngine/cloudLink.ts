import type { InterpretationDirection } from '@shared/ai/interpretation'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

import type { ClauseTranslator } from '../captions/TranslationQueue'

/** Why a service does not work for us. Only the first two can pass without somebody doing something. */
export type LinkFailure = Extract<
  InterpretationErrorReason,
  'connection_lost' | 'rate_limited' | 'key_invalid' | 'no_credit' | 'access_denied' | 'engine_failed'
>

/** Carries the reason only: what a service writes in an error may repeat the key or what was said. */
export class CloudLinkError extends Error {
  constructor(readonly failure: LinkFailure) {
    super(failure)
    this.name = 'CloudLinkError'
  }
}

/** `failed` means that the text stays as it is, because the rest will not come. */
export type TextState = 'open' | 'complete' | 'failed'

/** Together, the texts of all words are the text of the utterance, spaces and marks included. */
export interface UtteranceWord {
  readonly text: string
  readonly startMs: number
  readonly endMs: number
  /** The service will not change it any more, nor any word before it. */
  readonly fixed: boolean
}

/** One piece of speech by one person. Each update replaces the one before. */
export interface Utterance {
  /** Unique within its link. */
  readonly id: string
  /** Milliseconds of the sound that this link was sent. */
  readonly startMs: number
  /** Absent while the person is still speaking. */
  readonly endMs?: number
  /** Unique within its link. */
  readonly speaker?: string
  /** BCP 47. A service may only name it at the end. */
  readonly language?: string
  readonly original: string
  readonly originalState: TextState
  /** Only from a service that recognises and does not translate. Its `translationState` is always `complete`. */
  readonly words?: readonly UtteranceWord[]
  readonly translation: string
  readonly translationState: TextState
}

export interface LinkListener {
  utterance(utterance: Utterance): void
  /** The service has received this many milliseconds of the sound. */
  answered(ms: number): void
  /** Nothing follows. Without a failure, the service has finished everything after `finish`. */
  ended(failure?: LinkFailure): void
}

/** One connection to a service. It never connects again by itself, and aborting its signal closes it. */
export interface CloudLink {
  /** Mono 16 kHz sound that follows directly on what was sent before. */
  send(samples: Float32Array): void
  /** No sound follows. The service completes what is open. */
  finish(): void
}

/**
 * Resolves when the service is ready for sound, and rejects with a `CloudLinkError`. An open link has to notice
 * within seconds when the service no longer answers.
 */
export type OpenLink = (
  directions: readonly InterpretationDirection[],
  listener: LinkListener,
  signal: AbortSignal
) => Promise<CloudLink>

export interface CloudService {
  readonly open: OpenLink
  /**
   * Translates what the service only recognises. One link then hears everybody, and its utterances have `words` and
   * follow one after another. Without it, the service translates too, and each link serves a single direction.
   */
  readonly translator?: ClauseTranslator
}

export const textOf = (words: readonly UtteranceWord[]): string =>
  words
    .map(({ text }) => text)
    .join('')
    .trim()

export const isDone = ({ originalState, translationState }: Utterance): boolean =>
  originalState !== 'open' && translationState !== 'open'
