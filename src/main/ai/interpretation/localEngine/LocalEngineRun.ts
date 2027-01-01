import type { LiveRecognition, TranslationSession } from '@main/ai/localModel'
import type { CaptionSegment, CaptionText, InterpretationDirection } from '@shared/ai/interpretation'
import type { SpeechPcmChunk } from '@shared/ai/voice'

import type { InterpretationEngineRequest, InterpretationEngineRun } from '../engineTypes'
import { type Clause, ClauseSplitter, hasContent, spokenLanguage, textOf, type TimedWord } from './clauses'
import { localFailureReason } from './localFailure'
import { RecognitionFeed } from './RecognitionFeed'
import { type TranslationJob, TranslationQueue } from './TranslationQueue'

/** How long an unfinished sentence waits for someone to go on, in audio time after its last word was written. */
const SILENCE_WAIT_MS = 800
/** The same while someone seems to speak. The recogniser needs up to 1.5 seconds for the first words. */
const SPEECH_WAIT_MS = 2_000
/** Capture may hold silence back, so nothing would say that nobody goes on. */
const NO_AUDIO_MS = 2_000
/** The session service stops waiting after five seconds and then ignores what the engine reports. */
const STOP_LIMIT_MS = 4_500

const EMPTY = { settled: '', tentative: '' }

interface CaptionJob extends TranslationJob {
  readonly segment: CaptionSegment
}

/** Turns the audio of one session into captions: one segment for each clause. */
export class LocalEngineRun implements InterpretationEngineRun {
  private splitter = new ClauseSplitter()
  private readonly feed: RecognitionFeed
  private readonly translations: TranslationQueue<CaptionJob>
  private directions: readonly InterpretationDirection[]
  private clauses = 0
  /** The caption of the words after the last clause. */
  private open?: CaptionSegment
  private speaking = false
  private stopping = false
  /** When the rest last grew, and when someone began to speak again after that. */
  private grownAtMs = 0
  private resumedAtMs?: number
  private noAudio?: NodeJS.Timeout

  constructor(
    private readonly request: InterpretationEngineRequest,
    openRecognition: (signal: AbortSignal) => Promise<LiveRecognition>,
    translation: Promise<TranslationSession>
  ) {
    const { signal } = request
    this.directions = request.directions
    const failed = (error: unknown) => this.fail(error)
    this.feed = new RecognitionFeed(
      openRecognition,
      {
        words: (words, stretchEnded, atMs) => this.hear(words, stretchEnded, atMs),
        progress: (atMs, speaking) => this.wait(atMs, speaking),
        interrupted: () => this.beginAfresh(),
        lost: (fromMs, toMs) => this.reportGap(fromMs, toMs, 'not-recognized'),
        failed
      },
      signal,
      request.startMs
    )
    this.translations = new TranslationQueue(
      translation,
      {
        translated: ({ segment }, text) => this.complete(segment, text),
        skipped: ({ segment }) => {
          this.complete(segment, '')
          this.reportGap(segment.startMs, segment.endMs!, 'not-translated')
        },
        failed
      },
      signal
    )
    signal.addEventListener('abort', () => clearTimeout(this.noAudio), { once: true })
  }

  /** Resolves when the recogniser is loaded. */
  start(): Promise<void> {
    return this.feed.start()
  }

  write(chunk: SpeechPcmChunk): void {
    clearTimeout(this.noAudio)
    this.noAudio = setTimeout(() => this.feed.settle(), NO_AUDIO_MS)
    this.feed.write(chunk)
  }

  /**
   * Finishes the open sentence in the background, like `setDirections`. The service makes a stop wait for earlier
   * calls and then ends the run after five seconds, so waiting here could hide what is missing.
   */
  async pause(): Promise<void> {
    void this.settle()
  }

  async resume(): Promise<void> {}

  async stop(): Promise<void> {
    this.stopping = true
    const late = Promise.withResolvers<'late'>()
    const timer = setTimeout(() => late.resolve('late'), STOP_LIMIT_MS)
    const finished = this.settle().then(() => this.translations.idle())
    const result = await Promise.race([finished, late.promise])
    clearTimeout(timer)
    if (result === 'late') this.giveUp()
  }

  /** Audio that already arrived is still heard in the old directions. */
  async setDirections(directions: readonly InterpretationDirection[]): Promise<void> {
    void this.settle(() => (this.directions = directions))
  }

  /** The session ends here, so what is missing has to be reported first. While it stops, the other model may finish. */
  private fail(error: unknown): void {
    if (!this.stopping) this.giveUp()
    this.request.emit({ type: 'failed', reason: localFailureReason(error) })
  }

  private giveUp(): void {
    this.finishRest()
    this.feed.giveUp()
    this.translations.giveUp()
  }

  private settle(then?: () => void): Promise<void> {
    clearTimeout(this.noAudio)
    return new Promise((resolve) =>
      this.feed.settle(() => {
        then?.()
        resolve()
      })
    )
  }

  private hear(words: readonly TimedWord[], stretchEnded: boolean, atMs: number): void {
    const before = textOf(this.splitter.rest)
    const clauses = this.splitter.take(words, stretchEnded)
    for (const clause of clauses) this.close(clause)
    this.speaking = !stretchEnded
    if (clauses.length || textOf(this.splitter.rest) !== before) {
      this.grownAtMs = atMs
      this.resumedAtMs = undefined
    }
    this.showRest()
  }

  /** The end of a stretch says little: only silence after an unfinished sentence ends it. */
  private wait(atMs: number, speaking: boolean): void {
    if (speaking && !this.speaking) this.resumedAtMs ??= atMs
    this.speaking = speaking
    const waitedMs = atMs - (this.resumedAtMs ?? this.grownAtMs)
    const limitMs = speaking || this.resumedAtMs !== undefined ? SPEECH_WAIT_MS : SILENCE_WAIT_MS
    if (waitedMs >= limitMs) this.finishRest()
  }

  private finishRest(): void {
    for (const clause of this.splitter.flush()) this.close(clause)
  }

  /** The stretch that was open will not come again, so nothing of the next one was seen before. */
  private beginAfresh(): void {
    this.finishRest()
    this.splitter = new ClauseSplitter()
    this.speaking = false
  }

  private showRest(): void {
    const { rest } = this.splitter
    if (!hasContent(rest)) return
    const text = textOf(rest)
    // Only the last word can still grow.
    const tentative = this.speaking ? rest.at(-1)!.text.trim() : ''
    const settled = text.slice(0, text.length - tentative.length)
    if (this.open?.source.settled === settled && this.open.source.tentative === tentative) return
    this.open = this.revise(this.open, {
      startMs: rest[0].startMs,
      source: { lang: spokenLanguage(text), settled, tentative },
      translation: { lang: this.direction(text)?.target ?? spokenLanguage(text), ...EMPTY }
    })
  }

  private close({ text, startMs, endMs }: Clause): void {
    const lang = spokenLanguage(text)
    const direction = this.direction(text)
    const source = { lang, settled: text, tentative: '' }
    // Speech that is already in the wanted language is its own translation.
    const translation: CaptionText = direction ? { lang: direction.target, ...EMPTY } : source
    const segment = this.revise(this.open, { startMs, endMs, source, translation, final: !direction })
    this.open = undefined
    if (direction) this.translations.add({ text, direction, segment })
  }

  private complete(segment: CaptionSegment, translation: string): void {
    this.revise(segment, {
      ...segment,
      final: true,
      translation: { ...segment.translation, settled: translation }
    })
  }

  private revise(
    previous: CaptionSegment | undefined,
    next: Omit<CaptionSegment, 'id' | 'revision' | 'final'> & { readonly final?: boolean }
  ): CaptionSegment {
    const segment: CaptionSegment = {
      final: false,
      ...next,
      id: previous?.id ?? `clause-${++this.clauses}`,
      revision: (previous?.revision ?? 0) + 1
    }
    this.request.emit({ type: 'segment', segment })
    return segment
  }

  private direction(text: string): InterpretationDirection | undefined {
    const language = spokenLanguage(text)
    return this.directions.find(({ source }) => source === language)
  }

  private reportGap(fromMs: number, toMs: number, reason: 'not-recognized' | 'not-translated'): void {
    this.request.emit({ type: 'gap', gap: { fromMs: Math.round(fromMs), toMs: Math.round(toMs), reason } })
  }
}
