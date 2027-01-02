import { vi } from 'vitest'

import type { VoiceActivityOpening, VoiceActivityStream } from '@main/ai/localModel'
import type { SpeechPcmChunk } from '@shared/ai/voice'

const ROW = 160
/** Like the real model, it answers in steps of 720 ms and only once it has heard 320 ms more. */
const STEP = 72
const LOOKAHEAD = 32

export const ANNA = 1
export const BEN = 2

/** Each sample says who speaks: one bit for each voice, and zero is silence. */
export function speak(startMs: number, ...turns: [voices: number, ms: number][]): SpeechPcmChunk[] {
  const chunks: SpeechPcmChunk[] = []
  let startFrame = startMs * 16
  for (const [voices, ms] of turns) {
    for (let left = ms * 16; left > 0; left -= 1600) {
      const samples = new Float32Array(Math.min(left, 1600)).fill(voices)
      chunks.push({ startFrame, samples })
      startFrame += samples.length
    }
  }
  return chunks
}

/** A speaker model that hears exactly what the samples say. */
export class FakeVoiceStream implements VoiceActivityStream {
  readonly signals: AbortSignal[] = []
  /** Set to let writes wait, as they do while the model is behind. */
  stuck?: Promise<void>
  private samples: number[] = []
  private answered = 0
  private readonly answers: Uint8Array[] = []
  private wake = () => {}
  private read = () => {}
  private error?: Error
  private aborted?: Promise<never>

  ready: Promise<void> = Promise.resolve()
  exit: Promise<void> = Promise.resolve()
  exited = false

  readonly open = vi.fn((_modelId: string, signal: AbortSignal): VoiceActivityOpening => {
    this.signals.push(signal)
    const aborted = Promise.withResolvers<never>()
    const closed = Promise.withResolvers<void>()
    this.aborted = aborted.promise
    this.exited = false
    this.error = undefined
    this.samples = []
    this.answered = 0
    this.answers.length = 0
    const abort = () => {
      this.fail(new Error('aborted'))
      aborted.reject(signal.reason)
      void this.exit.then(() => {
        this.exited = true
        closed.resolve()
      })
    }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    return Object.assign(Promise.race([this.ready.then(() => this), aborted.promise]), { closed: closed.promise })
  })

  get ended(): boolean {
    return this.signals.at(-1)?.aborted ?? false
  }

  readonly activity = {
    [Symbol.asyncIterator]: () => this.listen()
  }

  private async *listen() {
    while (true) {
      while (this.answers.length) yield this.answers.shift()!
      this.read()
      if (this.error) throw this.error
      await new Promise<void>((resolve) => (this.wake = resolve))
    }
  }

  async write(samples: Float32Array): Promise<void> {
    if (this.stuck && this.aborted) await Promise.race([this.stuck, this.aborted])
    if (this.error) throw this.error
    this.samples.push(...samples)
    while (this.samples.length / ROW - this.answered >= STEP + LOOKAHEAD) this.answer(this.answered + STEP)
  }

  async flush(): Promise<void> {
    if (this.stuck && this.aborted) await Promise.race([this.stuck, this.aborted])
    if (this.error) throw this.error
    while (this.samples.length % ROW) this.samples.push(0)
    const read = new Promise<void>((resolve) => (this.read = resolve))
    this.answer(this.samples.length / ROW)
    await read
  }

  async close(): Promise<void> {}

  fail(error: Error): void {
    this.error ??= error
    this.wake()
  }

  private answer(rows: number): void {
    const activity = new Uint8Array(rows - this.answered)
    for (let row = 0; row < activity.length; row++) activity[row] = this.samples[(this.answered + row) * ROW]
    this.answered = rows
    this.answers.push(activity)
    this.wake()
  }
}
