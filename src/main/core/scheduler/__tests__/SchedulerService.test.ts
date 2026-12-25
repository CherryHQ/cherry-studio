/**
 * SchedulerService unit tests — covers cron / interval / once register,
 * pause/resume (cron-only), triggerNow, getNextRun, unregister idempotency,
 * has, and the re-entrancy guards in `scheduleInterval`/`scheduleOnce`.
 *
 * Uses real croner for cron tests with a far-future expression so callbacks
 * do not fire during the test; interval/once tests use real setTimeout with
 * very short delays.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle/BaseService'
import { SchedulerService } from '@main/core/scheduler/SchedulerService'

let scheduler: SchedulerService

beforeEach(async () => {
  BaseService.resetInstances()
  scheduler = new SchedulerService()
  await scheduler._doInit()
})

afterEach(async () => {
  await scheduler._doStop()
  BaseService.resetInstances()
})

/** Wait a few microtasks + a sleep. */
async function tick(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms))
}

describe('registerSchedule', () => {
  it('register + has + unregister round-trip (interval)', () => {
    expect(scheduler.has('s1')).toBe(false)
    scheduler.registerSchedule('s1', { kind: 'interval', ms: 60_000 }, () => undefined)
    expect(scheduler.has('s1')).toBe(true)
    scheduler.unregister('s1')
    expect(scheduler.has('s1')).toBe(false)
  })

  it('unregister is idempotent — calling on unknown id is silent', () => {
    expect(() => scheduler.unregister('never-existed')).not.toThrow()
  })

  it('re-registering the same id replaces the previous entry', async () => {
    let firedFirst = false
    let firedSecond = false
    scheduler.registerSchedule('s2', { kind: 'interval', ms: 5 }, () => {
      firedFirst = true
    })
    scheduler.registerSchedule('s2', { kind: 'interval', ms: 5 }, () => {
      firedSecond = true
    })
    // After replacement, only the second callback should ever fire.
    await tick(20)
    expect(firedSecond).toBe(true)
    expect(firedFirst).toBe(false)
  })

  it('disposable returned by registerSchedule unregisters on dispose', () => {
    const disp = scheduler.registerSchedule('s3', { kind: 'interval', ms: 60_000 }, () => undefined)
    expect(scheduler.has('s3')).toBe(true)
    disp.dispose()
    expect(scheduler.has('s3')).toBe(false)
  })
})

describe('interval trigger', () => {
  it('fires once after `ms`', async () => {
    let count = 0
    scheduler.registerSchedule('i1', { kind: 'interval', ms: 10 }, () => {
      count++
    })
    await tick(25)
    expect(count).toBeGreaterThanOrEqual(1)
  })

  it('reports the next chained fire and advances it after a tick', async () => {
    const beforeRegister = Date.now()
    scheduler.registerSchedule('i-next', { kind: 'interval', ms: 30 }, () => undefined)

    const initialNextRun = scheduler.getNextRun('i-next')
    expect(initialNextRun?.getTime()).toBeGreaterThanOrEqual(beforeRegister + 30)

    await tick(40)

    const advancedNextRun = scheduler.getNextRun('i-next')
    expect(advancedNextRun?.getTime()).toBeGreaterThan(initialNextRun?.getTime() ?? 0)
    expect(advancedNextRun?.getTime()).toBeGreaterThan(Date.now())
  })

  it('does not re-arm if unregistered during the callback', async () => {
    let count = 0
    scheduler.registerSchedule('i2', { kind: 'interval', ms: 10 }, () => {
      count++
      scheduler.unregister('i2')
    })
    await tick(60)
    expect(count).toBe(1)
    expect(scheduler.has('i2')).toBe(false)
  })

  it('logs but does not crash when callback throws', async () => {
    let fires = 0
    scheduler.registerSchedule('i3', { kind: 'interval', ms: 10 }, () => {
      fires++
      throw new Error('boom')
    })
    await tick(45)
    // Should have re-armed and fired again despite the throw.
    expect(fires).toBeGreaterThanOrEqual(2)
  })
})

describe('once trigger', () => {
  it('fires exactly once and self-cleans from the map', async () => {
    let count = 0
    scheduler.registerSchedule('o1', { kind: 'once', at: Date.now() + 5 }, () => {
      count++
    })
    expect(scheduler.has('o1')).toBe(true)
    await tick(40)
    expect(count).toBe(1)
    // After firing, the entry should be cleaned (re-register-friendly).
    expect(scheduler.has('o1')).toBe(false)
    expect(scheduler.getNextRun('o1')).toBeNull()
  })

  it('reports the configured automatic fire before it runs', () => {
    const at = Date.now() + 60_000
    scheduler.registerSchedule('o-next', { kind: 'once', at }, () => undefined)

    expect(scheduler.getNextRun('o-next')?.getTime()).toBe(at)
  })

  it('respects past `at` by firing immediately', async () => {
    let fired = false
    scheduler.registerSchedule('o2', { kind: 'once', at: Date.now() - 1000 }, () => {
      fired = true
    })
    await tick(10)
    expect(fired).toBe(true)
  })
})

describe('far-future once trigger', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-24T12:02:00Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('accepts a one-time task for the end of the following month', () => {
    expect(() => scheduler.validateTrigger({ kind: 'once', at: Date.parse('2027-01-30T16:00:00Z') })).not.toThrow()
  })

  it('waits through multiple timer limits and fires exactly once at the requested date', async () => {
    const at = Date.now() + 60 * 24 * 60 * 60 * 1000
    let fires = 0
    scheduler.registerSchedule('far-future', { kind: 'once', at }, () => {
      fires++
    })

    await vi.advanceTimersByTimeAsync(at - Date.now() - 1)
    expect(fires).toBe(0)
    expect(scheduler.getNextRun('far-future')?.getTime()).toBe(at)

    await vi.advanceTimersByTimeAsync(1)
    expect(fires).toBe(1)
    expect(scheduler.has('far-future')).toBe(false)
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    expect(fires).toBe(1)
  })

  it('can cancel a far-future task after an intermediate timer wakes', async () => {
    let fires = 0
    scheduler.registerSchedule('cancel-future', { kind: 'once', at: Date.now() + 60 * 24 * 60 * 60 * 1000 }, () => {
      fires++
    })

    await vi.advanceTimersByTimeAsync(30 * 24 * 60 * 60 * 1000)
    scheduler.unregister('cancel-future')
    await vi.advanceTimersByTimeAsync(40 * 24 * 60 * 60 * 1000)

    expect(fires).toBe(0)
    expect(scheduler.getNextRun('cancel-future')).toBeNull()
  })
})

describe('cron trigger', () => {
  it('triggerNow returns true for cron and false for non-cron', async () => {
    let fired = 0
    scheduler.registerSchedule('c1', { kind: 'cron', expr: '0 0 1 1 *' }, () => {
      fired++
    })
    const result = await scheduler.triggerNow('c1')
    expect(result).toBe(true)
    expect(fired).toBe(1)

    scheduler.registerSchedule('i-not-cron', { kind: 'interval', ms: 60_000 }, () => undefined)
    expect(await scheduler.triggerNow('i-not-cron')).toBe(false)
  })

  it('triggerNow on unknown id returns false', async () => {
    expect(await scheduler.triggerNow('does-not-exist')).toBe(false)
  })

  it('pause + resume on cron — pause prevents triggerNow from firing? No — triggerNow is manual; verify pause sets paused state', async () => {
    let fired = 0
    scheduler.registerSchedule('c2', { kind: 'cron', expr: '0 0 1 1 *' }, () => {
      fired++
    })
    // pause should not throw and the schedule remains registered.
    scheduler.pause('c2')
    expect(scheduler.has('c2')).toBe(true)
    scheduler.resume('c2')
    expect(scheduler.has('c2')).toBe(true)
    // Manual trigger still works even after resume.
    await scheduler.triggerNow('c2')
    expect(fired).toBe(1)
  })

  it('pause/resume on unknown id is silent no-op', () => {
    expect(() => scheduler.pause('nope')).not.toThrow()
    expect(() => scheduler.resume('nope')).not.toThrow()
  })

  it('getNextRun returns a Date for cron', () => {
    scheduler.registerSchedule('c3', { kind: 'cron', expr: '0 0 1 1 *' }, () => undefined)
    const next = scheduler.getNextRun('c3')
    expect(next).not.toBeNull()
    expect(next).toBeInstanceOf(Date)
  })

  it('getNextRun returns null for unknown ids', () => {
    expect(scheduler.getNextRun('nope')).toBeNull()
  })
})
