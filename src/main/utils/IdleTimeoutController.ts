/**
 * A resettable idle-timeout AbortController.
 *
 * Port of `src/renderer/src/utils/IdleTimeoutController.ts` (origin/main).
 * Each call to `reset()` restarts the countdown; when the timeout fires
 * without being reset, the internal `AbortController` is aborted with a
 * `TimeoutError` DOMException.
 */

import { MAX_SAFE_TIMEOUT_MS } from '@shared/ai/streamTimeouts'

/** Lightweight handle exposing only the reset / pause / cleanup callbacks. */
export interface IdleTimeoutHandle {
  /** Restart the countdown. Pass `durationMs` to arm a one-off window (e.g. a generous
   *  human-approval wait), `null` to disable until rearmed, or omit to use the configured timeout. */
  reset: (durationMs?: number | null) => void
  /** Clear the countdown without aborting until a later `reset()`. */
  pause: () => void
  cleanup: () => void
}

export class IdleTimeoutController {
  private controller: AbortController
  private timerId: ReturnType<typeof setTimeout> | null = null
  private readonly timeoutMs: number

  constructor(timeoutMs: number) {
    this.timeoutMs = timeoutMs
    this.controller = new AbortController()
    this.startTimer()
  }

  /** The AbortSignal that will be aborted on idle timeout. */
  get signal(): AbortSignal {
    return this.controller.signal
  }

  /** Reset the idle timer. Call this every time new data arrives. Pass `durationMs` to arm a one-off
   *  window, `null` to disable until rearmed, or omit to use the configured timeout. */
  reset = (durationMs?: number | null): void => {
    if (this.controller.signal.aborted) return
    this.clearTimer()
    if (durationMs === null) return
    this.startTimer(durationMs ?? this.timeoutMs)
  }

  /** Clear the timer without aborting; used while waiting on an unbounded tool approval. */
  pause = (): void => {
    this.clearTimer()
  }

  /** Clean up the timer (e.g. when the stream finishes normally). */
  cleanup = (): void => {
    this.clearTimer()
  }

  private startTimer(durationMs: number = this.timeoutMs): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return
    // Clamp to Node's 32-bit signed timer limit so oversized delays never wrap to 1 ms.
    const safeDurationMs = Math.min(durationMs, MAX_SAFE_TIMEOUT_MS)
    this.timerId = setTimeout(() => {
      this.controller.abort(new DOMException('Idle timeout exceeded', 'TimeoutError'))
    }, safeDurationMs)
  }

  private clearTimer(): void {
    if (this.timerId !== null) {
      clearTimeout(this.timerId)
      this.timerId = null
    }
  }
}
