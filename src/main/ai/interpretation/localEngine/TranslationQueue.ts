import { loggerService } from '@logger'
import { TranslationError, type TranslationSession } from '@main/ai/localModel'
import type { InterpretationDirection } from '@shared/ai/interpretation'

import { RestartLimit } from './RestartLimit'

const logger = loggerService.withContext('InterpretationTranslationQueue')

/** More would be translations for something people stopped talking about long ago. */
const MAX_WAITING = 10
/** Includes loading the model again after a failure. */
const TIMEOUT_MS = 60_000

export interface TranslationJob {
  readonly text: string
  readonly direction: InterpretationDirection
}

export interface TranslationListener<Job> {
  translated(job: Job, translation: string): void
  /** This clause stays without a translation. */
  skipped(job: Job): void
  failed(error: unknown): void
}

/** Translates one clause after another. When too many wait, the oldest are left out. */
export class TranslationQueue<Job extends TranslationJob> {
  private waiting: Job[] = []
  private current?: Job
  private working?: Promise<void>
  private failed = false
  private readonly restarts = new RestartLimit()

  constructor(
    private readonly session: Promise<TranslationSession>,
    private readonly listener: TranslationListener<Job>,
    private readonly signal: AbortSignal
  ) {}

  add(job: Job): void {
    if (this.failed) return this.listener.skipped(job)
    this.waiting.push(job)
    if (this.waiting.length > MAX_WAITING) this.listener.skipped(this.waiting.shift()!)
    this.working ??= this.work()
  }

  /** Resolves when every clause has been dealt with. */
  async idle(): Promise<void> {
    while (this.working) await this.working
  }

  /** Nothing more will be translated: whatever is still waiting is left out. */
  giveUp(): void {
    const left = [...(this.current ? [this.current] : []), ...this.waiting]
    this.current = undefined
    this.waiting = []
    for (const job of left) this.listener.skipped(job)
  }

  private async work(): Promise<void> {
    try {
      for (let job = this.waiting.shift(); job; job = this.waiting.shift()) {
        this.current = job
        const translation = await this.translate(job)
        if (this.signal.aborted) return
        // Given up in the meantime.
        if (this.current !== job) continue
        this.current = undefined
        if (translation) this.listener.translated(job, translation)
        else this.listener.skipped(job)
      }
    } catch (error) {
      if (this.signal.aborted) return
      this.failed = true
      this.giveUp()
      this.listener.failed(error)
    } finally {
      this.working = undefined
    }
  }

  private async translate({ text, direction: { source: from, target: to } }: Job): Promise<string | undefined> {
    for (let retried = false; ; retried = true) {
      try {
        const session = await this.session
        return await session.translate({ text, from, to, signal: AbortSignal.timeout(TIMEOUT_MS) })
      } catch (error) {
        if (this.signal.aborted) return undefined
        if (error instanceof TranslationError && error.reason === 'text_too_long') return undefined
        // A clause that runs into the time limit again would otherwise outlast the restart limit and never end.
        const restarts = !retried && this.restarts.allow()
        logger.warn('Translation failed', { restarts, error })
        if (!restarts) throw error
      }
    }
  }
}
