import type { InterpretationClock } from '@shared/ai/interpretation'

/** Session time. Measured on a monotonic clock, so correcting the computer's clock does not move it. */
export class SessionClock {
  private elapsedMs = 0
  private startedAt?: number

  start(): void {
    this.startedAt ??= performance.now()
  }

  stop(): void {
    this.elapsedMs = this.now()
    this.startedAt = undefined
  }

  read(): InterpretationClock {
    return { elapsedMs: Math.round(this.now()), running: this.startedAt !== undefined }
  }

  private now(): number {
    return this.elapsedMs + (this.startedAt === undefined ? 0 : performance.now() - this.startedAt)
  }
}
