import React, { useEffect, useState } from 'react'

export interface RetryCountdownState {
  remainingSeconds: number | undefined
  progress: number | undefined
}

/**
 * Tracks live backoff countdown and determinate progress from `[retryFrom, retryAt]`.
 * Keeps no timer when `retryAt` is absent or once the deadline has passed.
 */
export function useRetryCountdown(retryFrom?: number, retryAt?: number): RetryCountdownState {
  const [now, setNow] = useState(() => Date.now())
  const hasTarget = retryAt !== undefined && Number.isFinite(retryAt)

  useEffect(() => {
    if (!hasTarget) return
    const tick = () => {
      const current = Date.now()
      setNow(current)
      return current < retryAt
    }
    if (!tick()) return
    const timer = window.setInterval(() => {
      if (!tick()) window.clearInterval(timer)
    }, 250)
    return () => window.clearInterval(timer)
  }, [hasTarget, retryAt])

  if (!hasTarget) return { remainingSeconds: undefined, progress: undefined }

  const remainingMs = Math.max(0, retryAt - now)
  const remainingSeconds = Math.ceil(remainingMs / 1000)
  const hasWindow = retryFrom !== undefined && Number.isFinite(retryFrom) && retryAt > retryFrom
  const progress = hasWindow ? Math.max(0, Math.min(1, (now - retryFrom) / (retryAt - retryFrom))) : undefined

  return { remainingSeconds, progress }
}

export const RetryProgressBar: React.FC<{
  progress: number
  label: string
  testId: string
}> = ({ progress, label, testId }) => {
  const percent = Math.round(Math.max(0, Math.min(1, progress)) * 100)
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      data-testid={testId}
      className="ml-5 h-1 w-48 max-w-full overflow-hidden rounded-full bg-border-subtle">
      <div
        className="h-full rounded-full bg-muted-foreground transition-[width] duration-200 ease-linear motion-reduce:transition-none"
        style={{ width: `${percent}%` }}
      />
    </div>
  )
}
