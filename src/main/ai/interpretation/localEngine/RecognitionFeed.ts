import { loggerService } from '@logger'
import type { LiveRecognition, RecognitionUpdate } from '@main/ai/localModel'
import type { SpeechPcmChunk } from '@shared/ai/voice'

import type { TimedWord } from './clauses'
import { RestartLimit } from './RestartLimit'

const logger = loggerService.withContext('InterpretationRecognitionFeed')

const FRAMES_PER_MS = 16
const FRAMES_PER_SECOND = 16_000
/** Longer waits would show captions for something nobody remembers. */
const MAX_WAITING_FRAMES = 30 * FRAMES_PER_SECOND
/** Behind and silent for this long, the recogniser is stuck and not only slow. */
const STUCK_MS = 10_000

export interface RecognitionListener {
  /** All words of the current stretch of speech, each time there are more. Times are session time. */
  words(words: readonly TimedWord[], stretchEnded: boolean, atMs: number): void
  /** Nothing new up to here. */
  progress(atMs: number, speaking: boolean): void
  /** Later words do not continue what came before. */
  interrupted(): void
  lost(fromMs: number, toMs: number): void
  failed(error: unknown): void
}

type Waiting = SpeechPcmChunk | { readonly settled?: () => void }

/** One recogniser process and what it was given. */
interface Link {
  readonly live: LiveRecognition
  readonly controller: AbortController
  /** Where stretches of session audio without a jump begin in the stream. */
  readonly pieces: { readonly streamFrame: number; readonly sessionFrame: number }[]
  /** Requests to settle that were not answered yet, and up to where they ask. */
  readonly settling: { readonly settled?: () => void; readonly toMs: number }[]
  sentFrames: number
  /** Session frame that would continue the last audio. */
  nextFrame?: number
  sending: boolean
  answeredAt: number
}

/** Gives session audio to the recogniser, starts it again after a failure, and accounts for what was lost. */
export class RecognitionFeed {
  private waiting: Waiting[] = []
  private waitingFrames = 0
  private link?: Link
  private readonly restarts = new RestartLimit()
  private receivedMs: number
  /** Up to here everything was written down, or nobody spoke. */
  private accountedMs: number

  constructor(
    private readonly open: (signal: AbortSignal) => Promise<LiveRecognition>,
    private readonly listener: RecognitionListener,
    private readonly signal: AbortSignal,
    startMs: number
  ) {
    this.receivedMs = this.accountedMs = startMs
  }

  /** Resolves when the recogniser is loaded. */
  async start(): Promise<void> {
    const controller = new AbortController()
    const live = await this.open(AbortSignal.any([this.signal, controller.signal]))
    this.link = {
      live,
      controller,
      pieces: [],
      settling: [],
      sentFrames: 0,
      sending: false,
      answeredAt: performance.now()
    }
    void this.read(this.link)
    void this.send(this.link)
  }

  write(chunk: SpeechPcmChunk): void {
    this.waiting.push(chunk)
    this.waitingFrames += chunk.samples.length
    this.receivedMs = (chunk.startFrame + chunk.samples.length) / FRAMES_PER_MS
    if (this.waitingFrames > MAX_WAITING_FRAMES) this.dropWaiting()
    if (this.link) void this.send(this.link)
  }

  /** Finishes the open stretch. `settled` runs after its last words and before any later ones. */
  settle(settled?: () => void): void {
    this.waiting.push({ settled })
    if (this.link) void this.send(this.link)
  }

  /** Nothing more will be recognised: whatever is still on its way is lost. */
  giveUp(): void {
    if (this.receivedMs > this.accountedMs) this.listener.lost(this.accountedMs, this.receivedMs)
    this.accountedMs = this.receivedMs
  }

  private async send(link: Link): Promise<void> {
    if (link.sending) return
    link.sending = true
    try {
      while (this.link === link && this.waiting.length) {
        const next = this.waiting.shift()!
        if (!('samples' in next)) {
          await this.askToSettle(link, link.nextFrame, next.settled)
        } else {
          this.waitingFrames -= next.samples.length
          await this.sendAudio(link, next)
        }
      }
    } catch (error) {
      this.lose(link, error)
    } finally {
      link.sending = false
    }
  }

  private async sendAudio(link: Link, { startFrame, samples }: SpeechPcmChunk): Promise<void> {
    const streamFrame = link.sentFrames
    const before = link.nextFrame
    link.sentFrames += samples.length
    link.nextFrame = startFrame + samples.length
    if (before !== startFrame) {
      link.pieces.push({ streamFrame, sessionFrame: startFrame })
      if (streamFrame) await this.askToSettle(link, before)
    }
    await link.live.write({ startFrame: streamFrame, samples })
  }

  private askToSettle(link: Link, upToFrame = 0, settled?: () => void): Promise<void> {
    link.settling.push({ settled, toMs: upToFrame / FRAMES_PER_MS })
    return link.live.settle()
  }

  private async read(link: Link): Promise<void> {
    try {
      for await (const update of link.live.updates) {
        if (this.link !== link) return
        link.answeredAt = performance.now()
        this.receive(link, update)
      }
      throw new Error('Recognition ended by itself')
    } catch (error) {
      this.lose(link, error)
    }
  }

  private receive(link: Link, update: RecognitionUpdate): void {
    switch (update.type) {
      case 'segment': {
        const { words, end, final } = update.segment
        const { atMs, toMs } = this.sessionTime(link, end)
        // Word times run late and can lie in the silence that the recogniser adds after a stretch.
        const timed = words.map(({ text, start }) => ({ text, startMs: toMs(Math.min(start, end)) }))
        this.accountedMs = Math.max(this.accountedMs, final ? atMs : (timed.at(-1)?.startMs ?? 0))
        return this.listener.words(timed, final, atMs)
      }
      case 'progress': {
        const { atMs } = this.sessionTime(link, update.at)
        if (!update.speaking) this.accountedMs = Math.max(this.accountedMs, atMs)
        return this.listener.progress(atMs, update.speaking)
      }
      case 'settled': {
        const { settled, toMs = 0 } = link.settling.shift() ?? {}
        this.accountedMs = Math.max(this.accountedMs, toMs)
        this.listener.interrupted()
        settled?.()
      }
    }
  }

  /** A stretch never crosses a jump, so its end says which piece all of its words belong to. */
  private sessionTime({ pieces }: Link, endSeconds: number) {
    const endFrame = Math.round(endSeconds * FRAMES_PER_SECOND)
    while (pieces.length > 1 && pieces[1].streamFrame < endFrame) pieces.shift()
    const [{ streamFrame, sessionFrame }] = pieces
    const toMs = (seconds: number) =>
      Math.round((seconds * FRAMES_PER_SECOND - streamFrame + sessionFrame) / FRAMES_PER_MS)
    return { atMs: toMs(endSeconds), toMs }
  }

  private dropWaiting(): void {
    const { link } = this
    if (link && performance.now() - link.answeredAt > STUCK_MS) {
      this.lose(link, new Error('The recogniser does not answer'))
    }
    const audio = this.waiting.filter((item) => 'samples' in item)
    this.waiting = this.waiting.filter((item) => !('samples' in item))
    this.waitingFrames = 0
    logger.warn('Dropped audio because recognition fell behind', { chunks: audio.length })
    this.listener.lost(audio[0].startFrame / FRAMES_PER_MS, this.receivedMs)
  }

  private lose(link: Link, error: unknown): void {
    if (this.link !== link || this.signal.aborted) return
    this.link = undefined
    link.controller.abort(error)
    this.listener.interrupted()
    for (const { settled } of link.settling) settled?.()
    const sentMs = (link.nextFrame ?? 0) / FRAMES_PER_MS
    if (sentMs > this.accountedMs) this.listener.lost(this.accountedMs, sentMs)
    this.accountedMs = Math.max(this.accountedMs, sentMs)
    const restarts = this.restarts.allow()
    logger.warn('Recognition failed', { restarts, error })
    if (restarts) this.start().catch((failure) => this.listener.failed(failure))
    else this.listener.failed(error)
  }
}
