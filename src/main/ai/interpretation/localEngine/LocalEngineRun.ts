import type { LiveRecognition, TranslationSession } from '@main/ai/localModel'
import type { InterpretationDirection } from '@shared/ai/interpretation'
import type { SpeechPcmChunk } from '@shared/ai/voice'

import { CaptionWriter } from '../captions/CaptionWriter'
import { type Clause, ClauseSplitter, textOf, type TimedWord } from '../captions/clauses'
import type { InterpretationEngineRequest, InterpretationEngineRun } from '../engineTypes'
import { localFailureReason } from './localFailure'
import { localTranslator } from './localTranslator'
import { RecognitionFeed } from './RecognitionFeed'
import { spokenLanguage } from './spokenLanguage'

/** How long an unfinished sentence waits for someone to go on, in audio time after its last word was written. */
const SILENCE_WAIT_MS = 800
/** The same while someone seems to speak. The recogniser needs up to 1.5 seconds for the first words. */
const SPEECH_WAIT_MS = 2_000
/** Capture may hold silence back, so nothing would say that nobody goes on. */
const NO_AUDIO_MS = 2_000
/** The session service stops waiting after five seconds and then ignores what the engine reports. */
const STOP_LIMIT_MS = 4_500

/** Turns the audio of one session into captions: one segment for each clause. */
export class LocalEngineRun implements InterpretationEngineRun {
  private splitter = new ClauseSplitter()
  private readonly feed: RecognitionFeed
  private readonly captions: CaptionWriter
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
    const failed = (error: unknown) => this.fail(error)
    this.feed = new RecognitionFeed(
      openRecognition,
      {
        words: (words, stretchEnded, atMs) => this.hear(words, stretchEnded, atMs),
        progress: (atMs, speaking) => this.wait(atMs, speaking),
        interrupted: () => this.beginAfresh(),
        lost: (fromMs, toMs) => this.captions.reportGap(fromMs, toMs, 'not-recognized'),
        failed
      },
      signal,
      request.startMs
    )
    this.captions = new CaptionWriter(request, localTranslator(translation), failed)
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
    const finished = this.settle().then(() => this.captions.idle())
    const result = await Promise.race([finished, late.promise])
    clearTimeout(timer)
    if (result === 'late') this.giveUp()
  }

  /** Audio that already arrived is still heard in the old directions. */
  async setDirections(directions: readonly InterpretationDirection[]): Promise<void> {
    void this.settle(() => (this.captions.directions = directions))
  }

  /** The session ends here, so what is missing has to be reported first. While it stops, the other model may finish. */
  private fail(error: unknown): void {
    if (!this.stopping) this.giveUp()
    this.request.emit({ type: 'failed', reason: localFailureReason(error) })
  }

  private giveUp(): void {
    this.finishRest()
    this.feed.giveUp()
    this.captions.giveUp()
  }

  beginTurn(atMs: number): void {
    this.close(this.splitter.beginTurn(atMs))
    this.showRest()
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
    this.close(clauses)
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
    this.close(this.splitter.flush())
  }

  private close(clauses: readonly Clause[]): void {
    for (const clause of clauses) this.captions.close(clause, spokenLanguage(clause.text))
  }

  /** The stretch that was open will not come again, so nothing of the next one was seen before. */
  private beginAfresh(): void {
    this.finishRest()
    this.splitter = this.splitter.successor()
    this.speaking = false
  }

  /** Only the last word can still grow. */
  private showRest(): void {
    const { rest } = this.splitter
    this.captions.show(rest, this.speaking ? 1 : 0, spokenLanguage(textOf(rest)))
  }
}
