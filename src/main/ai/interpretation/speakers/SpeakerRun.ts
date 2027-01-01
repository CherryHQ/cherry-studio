import { loggerService } from '@logger'
import type { VoiceActivityStream } from '@main/ai/localModel'
import type { CaptionSegment } from '@shared/ai/interpretation'
import type { SpeechPcmChunk } from '@shared/ai/voice'

import { VoiceRecord } from './VoiceRecord'
import { VoiceTurns } from './VoiceTurns'

const logger = loggerService.withContext('InterpretationSpeakerRun')

const FRAMES_PER_MS = 16
/** Further behind, a label would come for a caption that nobody looks at any more. */
const MAX_WAITING_FRAMES = 30_000 * FRAMES_PER_MS
const FINISH_TIMEOUT_MS = 5_000
/** A caption ends with the beginning of its last word. */
const LAST_WORD_MS = 250
/** Measured with 1,701 captions of three meetings: 87.4% get the right speaker, 2.3% a wrong one, the others none. */
const COMPLETE = { minMs: 300, share: 0.55 }
/** Stricter, because the rest of the caption is still to come. */
const UNFINISHED = { minMs: 1_000, share: 0.9 }

export interface SpeakerListener {
  /** Without a speaker, it takes back what was said before. */
  label(segmentId: string, speakerId: string | undefined): void
  /** Someone else began to speak at this session time. */
  turn(atMs: number): void
}

/** Listens to one session and finds the speaker of each caption. Nothing waits for it, and it never starts again. */
export class SpeakerRun {
  private readonly controller = new AbortController()
  private readonly stream: Promise<VoiceActivityStream>
  private readonly record = new VoiceRecord()
  private readonly turns = new VoiceTurns()
  private readonly captions = new Map<string, { startMs: number; endMs?: number; done: boolean }>()
  /** Tail of the calls to the stream, which run one at a time. */
  private work = Promise.resolve()
  private waitingFrames = 0
  /** Session frame that would continue the last audio. */
  private nextFrame?: number
  /** Session time up to which there was sound. */
  private givenMs = 0
  /** Session time up to which the model has answered. */
  private answeredMs = 0
  /** Whether the model has answered everything it was given. */
  private settled = true

  constructor(
    openStream: (signal: AbortSignal) => Promise<VoiceActivityStream>,
    private readonly listener: SpeakerListener
  ) {
    this.stream = openStream(this.controller.signal)
    void this.read()
  }

  write({ startFrame, samples }: SpeechPcmChunk): void {
    if (this.controller.signal.aborted) return
    this.waitingFrames += samples.length
    this.givenMs = (startFrame + samples.length) / FRAMES_PER_MS
    if (this.waitingFrames > MAX_WAITING_FRAMES) return this.fail(new Error('The speaker model is too slow'))
    this.enqueue(async (stream) => {
      if (startFrame !== this.nextFrame) {
        // Its time would be wrong for what the model has not answered yet.
        await this.answerAll(stream)
        this.answeredMs = startFrame / FRAMES_PER_MS
      }
      this.settled = false
      await stream.write(samples)
      this.nextFrame = startFrame + samples.length
      this.waitingFrames -= samples.length
    })
  }

  caption({ id, startMs, endMs }: CaptionSegment): void {
    const current = this.captions.get(id)
    if (current?.startMs === startMs && current.endMs === endMs) return
    this.captions.set(id, { startMs, endMs, done: false })
    this.labelCaptions()
  }

  /** No sound follows for now, so the model may not wait for more of it. */
  settle(): void {
    this.enqueue((stream) => this.answerAll(stream))
  }

  /** The session ended. Labels its last captions if that does not take long, and forgets the voices. */
  async finish(): Promise<void> {
    this.settle()
    const timer = setTimeout(() => this.end(), FINISH_TIMEOUT_MS)
    await this.work
    clearTimeout(timer)
    this.givenMs = Infinity
    this.labelCaptions()
    this.end()
  }

  /** Ends the model's process, and with it everything that is known about the voices. */
  end(): void {
    if (this.controller.signal.aborted) return
    this.controller.abort()
    // An early label is only a first guess, and nothing can confirm it any more.
    for (const [id, { done }] of this.captions) if (!done) this.listener.label(id, undefined)
  }

  private enqueue(work: (stream: VoiceActivityStream) => Promise<void>): void {
    this.work = this.work
      .then(async () => {
        const stream = await this.stream
        if (!this.controller.signal.aborted) await work(stream)
      })
      .catch((error: unknown) => this.fail(error))
  }

  private async read(): Promise<void> {
    try {
      for await (const activity of (await this.stream).activity) {
        const turns = this.turns.add(this.answeredMs, activity)
        this.answeredMs = this.record.add(this.answeredMs, activity)
        for (const atMs of turns) this.listener.turn(atMs)
        this.labelCaptions()
      }
      throw new Error('The speaker model ended by itself')
    } catch (error) {
      this.fail(error)
    }
  }

  private async answerAll(stream: VoiceActivityStream): Promise<void> {
    if (this.settled) return
    await stream.flush()
    this.settled = true
    this.nextFrame = undefined
    this.labelCaptions()
  }

  private labelCaptions(): void {
    if (this.controller.signal.aborted) return
    // Nothing follows the last word of a caption when the sound ends there.
    const heardMs = this.settled && !this.waitingFrames ? this.givenMs + LAST_WORD_MS : this.answeredMs
    for (const [id, caption] of this.captions) {
      if (caption.done) continue
      const { startMs, endMs } = caption
      const toMs = (endMs ?? this.answeredMs) + LAST_WORD_MS
      caption.done = endMs !== undefined && toMs <= heardMs
      if (endMs !== undefined && !caption.done) continue
      const minMs = Math.min(COMPLETE.minMs, (toMs - startMs) / 2)
      const voice = this.record.clearVoice(startMs, toMs, caption.done ? { ...COMPLETE, minMs } : UNFINISHED)
      if (voice !== undefined) this.listener.label(id, `voice-${voice + 1}`)
      // The rest of the caption can leave it open who spoke, although its beginning was clear.
      else if (caption.done) this.listener.label(id, undefined)
    }
  }

  private fail(error: unknown): void {
    if (this.controller.signal.aborted) return
    logger.warn('Stopped telling speakers apart', { error })
    this.end()
  }
}
