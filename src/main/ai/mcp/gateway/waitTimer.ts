export const DEFAULT_GATEWAY_IDLE_TIMEOUT_MS = 50_000
export const DEFAULT_GATEWAY_MAX_TOTAL_TIMEOUT_MS = 10 * 60_000

export interface GatewayCallWaitTimerOptions {
  readonly signal: AbortSignal
  readonly idleTimeoutMs?: number
  readonly maxTotalTimeoutMs?: number
  readonly label?: string
}

/**
 * Progress-aware idle timeout with a hard total-duration ceiling for gateway tool calls.
 * Supports pausing/resuming the idle timer while waiting on user elicitation prompts.
 */
export class GatewayCallWaitTimer {
  private readonly controller = new AbortController()
  private readonly idleTimeoutMs: number
  private readonly maxTotalTimeoutMs: number
  private readonly label?: string
  private idleTimer?: NodeJS.Timeout
  private totalTimer?: NodeJS.Timeout
  private pausedCount = 0
  private disposed = false
  private readonly onParentAbort: () => void

  constructor(options: GatewayCallWaitTimerOptions) {
    this.idleTimeoutMs = Math.max(1, options.idleTimeoutMs ?? DEFAULT_GATEWAY_IDLE_TIMEOUT_MS)
    this.maxTotalTimeoutMs = Math.max(
      this.idleTimeoutMs,
      options.maxTotalTimeoutMs ?? DEFAULT_GATEWAY_MAX_TOTAL_TIMEOUT_MS
    )
    this.label = options.label
    this.onParentAbort = () => {
      if (this.disposed) return
      this.controller.abort(options.signal.reason)
      this.disposeTimers()
    }
    if (options.signal.aborted) {
      this.controller.abort(options.signal.reason)
      return
    }
    options.signal.addEventListener('abort', this.onParentAbort, { once: true })
    this.parentSignal = options.signal
    this.scheduleIdle()
    this.totalTimer = setTimeout(() => {
      this.abortWith(
        new Error(
          `${this.label ? `${this.label}: ` : ''}MCP tool call exceeded ${Math.round(this.maxTotalTimeoutMs / 1000)}s maximum duration`
        )
      )
    }, this.maxTotalTimeoutMs)
    this.totalTimer.unref?.()
  }

  private readonly parentSignal?: AbortSignal

  get signal(): AbortSignal {
    return this.controller.signal
  }

  /** Reset the idle countdown after receiving progress or liveness activity. */
  touch(): void {
    if (this.disposed || this.controller.signal.aborted || this.pausedCount > 0) return
    this.scheduleIdle()
  }

  /** Suspend the idle timer while waiting on external user input (total ceiling stays active). */
  pause(): void {
    if (this.disposed || this.controller.signal.aborted) return
    this.pausedCount += 1
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  /** Resume the idle timer once user input finishes. */
  resume(): void {
    if (this.disposed || this.controller.signal.aborted || this.pausedCount === 0) return
    this.pausedCount -= 1
    if (this.pausedCount === 0) this.scheduleIdle()
  }

  private scheduleIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.abortWith(
        new Error(
          `${this.label ? `${this.label}: ` : ''}MCP tool call timed out after ${Math.round(this.idleTimeoutMs / 1000)}s without progress`
        )
      )
    }, this.idleTimeoutMs)
    this.idleTimer.unref?.()
  }

  private abortWith(error: Error): void {
    if (this.disposed || this.controller.signal.aborted) return
    this.controller.abort(error)
    this.disposeTimers()
  }

  private disposeTimers(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    if (this.totalTimer) {
      clearTimeout(this.totalTimer)
      this.totalTimer = undefined
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.disposeTimers()
    this.parentSignal?.removeEventListener('abort', this.onParentAbort)
  }
}
