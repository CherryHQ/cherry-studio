// Node turns delays above the signed 32-bit limit into a 1 ms timeout.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

/** Arm a cancellable execution timeout, measuring long waits against the same monotonic deadline. */
export function scheduleExecutionTimeout(timeoutMs: number, onTimeout: () => void, { ref = true } = {}): () => void {
  const deadline = performance.now() + timeoutMs
  let timer: ReturnType<typeof setTimeout>

  function arm(remainingMs: number): void {
    const callback = remainingMs > MAX_TIMER_DELAY_MS ? checkDeadline : onTimeout
    timer = setTimeout(callback, Math.min(Math.ceil(remainingMs), MAX_TIMER_DELAY_MS))
    if (!ref) timer.unref?.()
  }

  function checkDeadline(): void {
    const remainingMs = deadline - performance.now()
    if (remainingMs > 0) arm(remainingMs)
    else onTimeout()
  }

  arm(timeoutMs)
  return () => clearTimeout(timer)
}
