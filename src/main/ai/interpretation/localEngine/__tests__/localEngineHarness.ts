import { vi } from 'vitest'

import type { LiveRecognition, RecognitionUpdate, TranslationRequest, TranslationSession } from '@main/ai/localModel'
import type { CaptionSegment, InterpretationDirection, InterpretationGap } from '@shared/ai/interpretation'

import { EN_ZH, ZH_EN } from '../../__tests__/interpretationHarness'
import type { InterpretationEngineEvent } from '../../engineTypes'
import { LocalEngineRun } from '../LocalEngineRun'

const FRAMES_PER_SECOND = 16_000
const CHUNK = 1_600
const WINDOW = 512

/** Lets everything that is ready to run, run. */
export async function settleTasks(): Promise<void> {
  for (let turn = 0; turn < 50; turn++) await Promise.resolve()
}

/**
 * One stream of a recogniser. It counts the audio it was given like the real one: every chunk is answered with
 * progress, `settle()` fills up the last window and ends the open segment, and word times count from the start of the
 * stream.
 */
export class FakeStream implements LiveRecognition {
  readonly audio: { readonly startFrame: number; readonly value: number }[] = []
  readonly segments: LiveRecognition['segments'] = (async function* () {})()
  readonly completed = new Promise<void>(() => {})
  readonly closed = new Promise<void>(() => {})
  readonly updates: AsyncIterable<RecognitionUpdate>
  /** While true, the process takes no more audio. */
  stuck = false
  private frames = 0
  private speaking = false
  private index = 0
  private revision = 0
  private words: { text: string; start: number }[] = []
  private readonly queue: RecognitionUpdate[] = []
  private failure?: Error
  private wake = Promise.withResolvers<void>()

  constructor(readonly signal: AbortSignal) {
    signal.addEventListener('abort', () => this.crash(signal.reason), { once: true })
    this.updates = this.read()
  }

  /** Seconds of audio in this stream. */
  get at(): number {
    return this.frames / FRAMES_PER_SECOND
  }

  async write({ startFrame, samples }: { startFrame: number; samples: Float32Array }): Promise<void> {
    if (this.failure) throw this.failure
    if (startFrame !== this.frames) throw new Error('Audio with a gap')
    this.audio.push({ startFrame, value: samples[0] })
    this.frames += samples.length
    if (this.stuck) return new Promise(() => {})
    this.push({ type: 'progress', at: this.at, speaking: this.speaking })
  }

  async settle(): Promise<void> {
    if (this.failure) throw this.failure
    this.endStretch((Math.ceil(this.frames / WINDOW) * WINDOW) / FRAMES_PER_SECOND)
    this.push({ type: 'settled' })
  }

  async finish(): Promise<void> {}

  /** Adds words to the open stretch, or begins one. */
  hear(text: string): void {
    this.speaking = true
    const parts = text.match(/\p{Script=Han}\p{P}*| ?[^\s\p{Script=Han}]+/gu) ?? []
    for (const part of parts) {
      const separate = this.words.length > 0 && !/^\p{Script=Han}/u.test(part) && !part.startsWith(' ')
      this.words.push({ text: this.words.length ? (separate ? ` ${part}` : part) : part.trim(), start: this.at })
    }
    this.publish(false)
  }

  /** Voice detection notices something, but nothing was written down yet. */
  notice(): void {
    this.speaking = true
  }

  endStretch(end = this.at): void {
    if (this.words.length) this.publish(true, end)
    this.speaking = false
    this.words = []
  }

  crash(error = new Error('The process is gone')): void {
    this.failure = error
    this.wake.resolve()
  }

  private publish(final: boolean, end = this.at): void {
    this.push({
      type: 'segment',
      segment: {
        index: this.index,
        revision: ++this.revision,
        words: [...this.words],
        text: this.words.map((word) => word.text).join(''),
        start: this.words[0].start,
        end,
        final
      }
    })
    if (final) {
      this.index++
      this.revision = 0
    }
  }

  private push(update: RecognitionUpdate): void {
    this.queue.push(update)
    this.wake.resolve()
  }

  private async *read(): AsyncGenerator<RecognitionUpdate> {
    for (;;) {
      if (this.failure) throw this.failure
      const update = this.queue.shift()
      if (update) yield update
      else {
        this.wake = Promise.withResolvers()
        await this.wake.promise
      }
    }
  }
}

export interface Harness {
  readonly run: LocalEngineRun
  /** The streams that were opened, the newest last. */
  readonly streams: FakeStream[]
  readonly stream: FakeStream
  readonly translate: ReturnType<typeof vi.fn<(request: TranslationRequest) => Promise<string>>>
  readonly events: InterpretationEngineEvent[]
  readonly gaps: InterpretationGap[]
  readonly failures: string[]
  readonly controller: AbortController
  /** Refuses to open a recogniser from now on. */
  refuse(error: Error): void
  /** Loading a recogniser takes until the returned function is called. */
  holdLoading(): () => void
  /** The latest revision of every caption. */
  captions(): CaptionSegment[]
  /** `original > translation` for each caption. */
  lines(): string[]
  /** Plays silence, or whatever the test says it is, in chunks of 0.1 seconds. */
  play(seconds: number, value?: number): Promise<void>
  /** Session audio goes missing for a while. */
  skip(seconds: number): void
}

/** `[text]` stands for the translation of `text`. */
export const translated = (text: string) => `[${text}]`

export async function startRun(
  directions: readonly InterpretationDirection[] = [ZH_EN, EN_ZH],
  startMs = 0
): Promise<Harness> {
  const streams: FakeStream[] = []
  const events: InterpretationEngineEvent[] = []
  const controller = new AbortController()
  let refusal: Error | undefined
  let loading: Promise<void> | undefined
  let sessionFrame = startMs * 16
  const translate = vi.fn(async ({ text }: TranslationRequest) => translated(text))
  const session: TranslationSession = { translate, close: async () => {} }
  const run = new LocalEngineRun(
    { directions, startMs, signal: controller.signal, emit: (event) => events.push(event) },
    async (signal) => {
      await loading
      if (refusal) throw refusal
      const stream = new FakeStream(signal)
      streams.push(stream)
      return stream
    },
    Promise.resolve(session)
  )
  await run.start()

  const captions = () => {
    const latest = new Map<string, CaptionSegment>()
    for (const event of events) if (event.type === 'segment') latest.set(event.segment.id, event.segment)
    return [...latest.values()]
  }
  return {
    run,
    streams,
    get stream() {
      return streams.at(-1)!
    },
    translate,
    events,
    get gaps() {
      return events.flatMap((event) => (event.type === 'gap' ? [event.gap] : []))
    },
    get failures() {
      return events.flatMap((event) => (event.type === 'failed' ? [event.reason] : []))
    },
    controller,
    refuse: (error) => (refusal = error),
    holdLoading() {
      const held = Promise.withResolvers<void>()
      loading = held.promise
      return held.resolve
    },
    captions,
    lines: () =>
      captions().map(
        ({ source, translation }) =>
          `${source.settled}${source.tentative} > ${translation.settled}${translation.tentative}`
      ),
    async play(seconds, value = 0) {
      for (let chunk = 0; chunk < Math.round(seconds * 10); chunk++) {
        run.write({ startFrame: sessionFrame, samples: new Float32Array(CHUNK).fill(value) })
        sessionFrame += CHUNK
        await settleTasks()
      }
    },
    skip: (seconds) => (sessionFrame += seconds * FRAMES_PER_SECOND)
  }
}
