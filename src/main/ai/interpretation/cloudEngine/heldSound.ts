import type { SpeechPcmChunk } from '@shared/ai/voice'

export const FRAMES_PER_MS = 16

export interface TimeRange {
  readonly fromMs: number
  readonly toMs: number
}

export const startOf = ({ startFrame }: SpeechPcmChunk): number => startFrame / FRAMES_PER_MS
export const endOf = ({ startFrame, samples }: SpeechPcmChunk): number => (startFrame + samples.length) / FRAMES_PER_MS

/** The smallest range that covers both. */
export const span = (a: TimeRange | undefined, b: TimeRange): TimeRange =>
  a ? { fromMs: Math.min(a.fromMs, b.fromMs), toMs: Math.max(a.toMs, b.toMs) } : b

/** The latest sound of a session. All times are session time. */
export class HeldSound {
  private chunks: SpeechPcmChunk[] = []
  private ms = 0

  constructor(private readonly limitMs: number) {}

  get all(): readonly SpeechPcmChunk[] {
    return this.chunks
  }

  get startMs(): number | undefined {
    return this.chunks.length ? startOf(this.chunks[0]) : undefined
  }

  get endMs(): number | undefined {
    const last = this.chunks.at(-1)
    return last && endOf(last)
  }

  add(chunk: SpeechPcmChunk): void {
    this.chunks.push(chunk)
    this.ms += endOf(chunk) - startOf(chunk)
  }

  /** Keeps the latest sound up to the limit, and returns what had to go. */
  trim(): TimeRange | undefined {
    let dropped: TimeRange | undefined
    while (this.ms > this.limitMs && this.chunks.length > 1) {
      const oldest = this.chunks.shift()!
      this.ms -= endOf(oldest) - startOf(oldest)
      dropped = span(dropped, { fromMs: startOf(oldest), toMs: endOf(oldest) })
    }
    return dropped
  }

  dropBefore(ms: number): void {
    const frame = Math.round(ms * FRAMES_PER_MS)
    this.chunks = this.chunks.flatMap((chunk) => {
      const skip = frame - chunk.startFrame
      if (skip <= 0) return [chunk]
      if (skip >= chunk.samples.length) return []
      return [{ startFrame: frame, samples: chunk.samples.subarray(skip) }]
    })
    this.ms = this.chunks.reduce((sum, chunk) => sum + endOf(chunk) - startOf(chunk), 0)
  }
}
