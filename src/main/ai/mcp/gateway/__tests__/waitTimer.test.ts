import { afterEach, describe, expect, it, vi } from 'vitest'

import { GatewayCallWaitTimer } from '../waitTimer'

describe('GatewayCallWaitTimer', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('aborts after idleTimeoutMs without progress and resets when touch() is called', () => {
    vi.useFakeTimers()
    const timer = new GatewayCallWaitTimer({
      signal: new AbortController().signal,
      idleTimeoutMs: 500,
      maxTotalTimeoutMs: 5_000,
      label: 'slow_tool'
    })
    try {
      vi.advanceTimersByTime(400)
      expect(timer.signal.aborted).toBe(false)

      timer.touch()
      vi.advanceTimersByTime(400)
      expect(timer.signal.aborted).toBe(false)

      vi.advanceTimersByTime(150)
      expect(timer.signal.aborted).toBe(true)
      expect(String(timer.signal.reason)).toContain('timed out')
    } finally {
      timer.dispose()
    }
  })

  it('suspends idle timeout while paused and enforces maxTotalTimeoutMs ceiling', () => {
    vi.useFakeTimers()
    const timer = new GatewayCallWaitTimer({
      signal: new AbortController().signal,
      idleTimeoutMs: 500,
      maxTotalTimeoutMs: 1_500
    })
    try {
      timer.pause()
      vi.advanceTimersByTime(900)
      expect(timer.signal.aborted).toBe(false)

      timer.resume()
      vi.advanceTimersByTime(300)
      expect(timer.signal.aborted).toBe(false)

      // Keep touching past total ceiling -> still aborts at maxTotalTimeoutMs.
      timer.touch()
      vi.advanceTimersByTime(400)
      expect(timer.signal.aborted).toBe(true)
      expect(String(timer.signal.reason)).toContain('maximum duration')
    } finally {
      timer.dispose()
    }
  })

  it('propagates parent AbortSignal immediately', () => {
    vi.useFakeTimers()
    const parent = new AbortController()
    const timer = new GatewayCallWaitTimer({
      signal: parent.signal,
      idleTimeoutMs: 50_000,
      maxTotalTimeoutMs: 600_000
    })
    try {
      const reason = new Error('cancelled by caller')
      parent.abort(reason)
      expect(timer.signal.aborted).toBe(true)
      expect(timer.signal.reason).toBe(reason)
    } finally {
      timer.dispose()
    }
  })
})
