/** At this age of the oldest waiting sentence, the voice is as fast as it gets. */
const FASTEST_AFTER_MS = 4_000
const MAX_SPEED_UP = 1.25
/** Beyond this age, reading goes on with the newest sentence. */
const SKIP_AFTER_MS = 8_000

/** A finished translation that has not been read aloud yet. */
export interface WaitingSentence {
  readonly segmentId: string
  /** Session time at which the person began to speak. */
  readonly startMs: number
  /** When the translation was finished, on the same clock as `now` in `next`. */
  readonly finishedAt: number
  readonly language: string
  readonly text: string
}

/** Decides which finished translation is read next, and how much faster than usual. */
export class ReadingQueue {
  /** In the order in which people began to speak. */
  private waiting: WaitingSentence[] = []

  add(sentence: WaitingSentence): void {
    const before = this.waiting.findLastIndex(({ startMs }) => startMs <= sentence.startMs)
    this.waiting.splice(before + 1, 0, sentence)
  }

  /**
   * Leaves the sentence in the queue, because something newer may overtake it while its sound is made. Without
   * `catchUp` every sentence is read at the usual speed.
   */
  next(now: number, catchUp: boolean): { readonly sentence: WaitingSentence; readonly speedUp: number } | undefined {
    if (catchUp && this.oldestAge(now) > SKIP_AFTER_MS) this.waiting = this.waiting.slice(-1)
    const [sentence] = this.waiting
    if (!sentence) return undefined
    const behind = catchUp ? Math.min(1, this.oldestAge(now) / FASTEST_AFTER_MS) : 0
    return { sentence, speedUp: 1 + (MAX_SPEED_UP - 1) * behind }
  }

  keep(wanted: (sentence: WaitingSentence) => boolean): void {
    this.waiting = this.waiting.filter(wanted)
  }

  clear(): void {
    this.waiting = []
  }

  /** In milliseconds since its translation was finished. Zero if nothing waits. */
  oldestAge(now: number): number {
    return Math.max(0, ...this.waiting.map(({ finishedAt }) => now - finishedAt))
  }
}
