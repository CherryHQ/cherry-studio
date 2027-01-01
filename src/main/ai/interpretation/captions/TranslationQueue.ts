import type { InterpretationDirection } from '@shared/ai/interpretation'

/** More would be translations for something people stopped talking about long ago. */
const MAX_WAITING = 10

export interface TranslationJob {
  readonly text: string
  readonly direction: InterpretationDirection
}

/** `skip` leaves the clause without a translation, and `end` gives up translating for good. */
export type AfterFailure = 'retry' | 'skip' | 'end'

/** What an engine translates with. */
export interface ClauseTranslator {
  /** One attempt. It needs a time limit of its own. An empty answer leaves the clause without a translation. */
  translate(job: TranslationJob): Promise<string>
  /** Decides what follows when a clause fails for the `attempt`th time, counted from 1. May wait before it answers. */
  afterFailure(error: unknown, attempt: number): AfterFailure | Promise<AfterFailure>
  /** How many clauses may be translated at the same time. One, unless the engine says more. */
  readonly atOnce?: number
}

export interface TranslationListener<Job> {
  translated(job: Job, translation: string): void
  /** This clause stays without a translation. */
  skipped(job: Job): void
  /** Comes last: every clause that was left has been skipped. */
  failed(error: unknown): void
}

/** Translates clauses in the order they were said. When too many wait, the oldest are left out. */
export class TranslationQueue<Job extends TranslationJob> {
  private waiting: Job[] = []
  private readonly active = new Set<Job>()
  private readonly workers = new Set<Promise<void>>()
  private failed = false

  constructor(
    private readonly translator: ClauseTranslator,
    private readonly listener: TranslationListener<Job>,
    private readonly signal: AbortSignal
  ) {}

  add(job: Job): void {
    if (this.failed) return this.listener.skipped(job)
    this.waiting.push(job)
    if (this.waiting.length > MAX_WAITING) this.listener.skipped(this.waiting.shift()!)
    if (this.workers.size < (this.translator.atOnce ?? 1)) void this.work()
  }

  /** Resolves when every clause has been dealt with. */
  async idle(): Promise<void> {
    while (this.workers.size) await Promise.all(this.workers)
  }

  /** Nothing more will be translated: whatever is still waiting is left out. */
  giveUp(): void {
    const left = [...this.active, ...this.waiting]
    this.active.clear()
    this.waiting = []
    for (const job of left) this.listener.skipped(job)
  }

  private async work(): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>()
    this.workers.add(promise)
    try {
      for (let job = this.waiting.shift(); job; job = this.waiting.shift()) {
        this.active.add(job)
        const translation = await this.translate(job)
        if (this.signal.aborted) return
        // Given up in the meantime.
        if (!this.active.delete(job)) continue
        if (translation) this.listener.translated(job, translation)
        else this.listener.skipped(job)
      }
    } catch (error) {
      if (this.signal.aborted) return
      this.failed = true
      this.giveUp()
      this.listener.failed(error)
    } finally {
      this.workers.delete(promise)
      resolve()
    }
  }

  private async translate(job: Job): Promise<string | undefined> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.translator.translate(job)
      } catch (error) {
        if (!this.isWanted(job)) return undefined
        const next = await this.translator.afterFailure(error, attempt)
        if (next === 'skip' || !this.isWanted(job)) return undefined
        if (next === 'end') throw error
      }
    }
  }

  /** False once the session has ended or the clause was given up. */
  private isWanted(job: Job): boolean {
    return !this.signal.aborted && this.active.has(job)
  }
}
