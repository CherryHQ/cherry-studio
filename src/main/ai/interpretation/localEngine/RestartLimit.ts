const RECOVERY_MS = 60_000

/** A model that fails again soon after it was started again will not recover by itself. */
export class RestartLimit {
  private lastAt = -Infinity

  /** Whether the model may be started again now. */
  allow(): boolean {
    const now = performance.now()
    if (now - this.lastAt < RECOVERY_MS) return false
    this.lastAt = now
    return true
  }
}
