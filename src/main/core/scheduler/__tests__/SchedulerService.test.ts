/**
 * SchedulerService unit tests — covers cron / interval / once register,
 * pause/resume (cron-only), triggerNow, getNextRun, unregister idempotency,
 * has, and the re-entrancy guards in `scheduleInterval`/`scheduleOnce`.
 *
 * Uses real croner for cron tests with a far-future expression so callbacks
 * do not fire during the test; interval/once tests use real setTimeout with
 * very short delays. The cron rule tests drive fake timers and a fake clock.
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

describe('cron trigger', () => {
  it('triggerNow returns true for cron and false for non-cron', async () => {
    let fired = 0
    scheduler.registerSchedule('c1', { kind: 'cron', exprs: ['0 0 1 1 *'] }, () => {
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
    scheduler.registerSchedule('c2', { kind: 'cron', exprs: ['0 0 1 1 *'] }, () => {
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
    scheduler.registerSchedule('c3', { kind: 'cron', exprs: ['0 0 1 1 *'] }, () => undefined)
    const next = scheduler.getNextRun('c3')
    expect(next).not.toBeNull()
    expect(next).toBeInstanceOf(Date)
  })

  it('getNextRun returns null for unknown ids', () => {
    expect(scheduler.getNextRun('nope')).toBeNull()
  })
})

describe('cron rules', () => {
  const DAY = 24 * 60 * 60_000
  // 2030-01-01 is a Tuesday.
  const at = (time: string, day = 0) => new Date(`2030-01-01T${time}Z`).getTime() + day * DAY
  const advanceTo = (time: number) => vi.advanceTimersByTimeAsync(time - Date.now())

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(at('08:00:00'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('runs at every rule and reports the earliest pending run', async () => {
    const fires: number[] = []
    scheduler.registerSchedule('r1', { kind: 'cron', exprs: ['30 18 * * *', '0 9 * * *'], timezone: 'UTC' }, () => {
      fires.push(Date.now())
    })
    expect(scheduler.getNextRun('r1')?.getTime()).toBe(at('09:00:00'))

    await advanceTo(at('09:00:00'))
    expect(fires).toEqual([at('09:00:00')])
    expect(scheduler.getNextRun('r1')?.getTime()).toBe(at('18:30:00'))

    await advanceTo(at('18:30:00'))
    expect(fires).toEqual([at('09:00:00'), at('18:30:00')])
    expect(scheduler.getNextRun('r1')?.getTime()).toBe(at('09:00:00', 1))
  })

  it('runs once when several rules are due at the same moment', async () => {
    let fires = 0
    scheduler.registerSchedule('r2', { kind: 'cron', exprs: ['0 9 * * *', '0 9 * * 2'], timezone: 'UTC' }, () => {
      fires++
    })
    await advanceTo(at('09:01:00'))
    expect(fires).toBe(1)
  })

  it('runs once soon after a sleep that passed several due times, then waits for the next one', async () => {
    let fires = 0
    scheduler.registerSchedule('r3', { kind: 'cron', exprs: ['0 9 * * *', '0 12 * * *'], timezone: 'UTC' }, () => {
      fires++
    })
    // The wall clock moves past both due times while no timer elapses, as in system sleep.
    vi.setSystemTime(at('20:00:00'))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fires).toBe(1)
    expect(scheduler.getNextRun('r3')?.getTime()).toBe(at('09:00:00', 1))
  })

  it("skips every rule's due times while paused and does not replay them on resume", async () => {
    let fires = 0
    scheduler.registerSchedule('r4', { kind: 'cron', exprs: ['0 9 * * *', '0 12 * * *'], timezone: 'UTC' }, () => {
      fires++
    })
    await advanceTo(at('09:00:00'))
    expect(fires).toBe(1)

    scheduler.pause('r4')
    await advanceTo(at('13:00:00', 1))
    scheduler.resume('r4')
    await advanceTo(at('14:00:00', 1))
    expect(fires).toBe(1)
  })

  it('skips due times passed while paused that no timer check has reached yet', async () => {
    let fires = 0
    vi.setSystemTime(at('08:59:55'))
    scheduler.registerSchedule('r4b', { kind: 'cron', exprs: ['0 9 * * *', '30 9 * * *'], timezone: 'UTC' }, () => {
      fires++
    })
    scheduler.pause('r4b')
    // The wall clock passes 09:00 while the pending timer has not elapsed, as in system sleep.
    vi.setSystemTime(at('09:05:00'))
    scheduler.resume('r4b')
    expect(scheduler.getNextRun('r4b')?.getTime()).toBe(at('09:30:00'))

    await vi.advanceTimersByTimeAsync(60_000)
    expect(fires).toBe(0)
    await advanceTo(at('09:30:00'))
    expect(fires).toBe(1)
  })

  it('does not repeat a fired due time when the wall clock moves back', async () => {
    let fires = 0
    scheduler.registerSchedule('r7', { kind: 'cron', exprs: ['0 9 * * *'], timezone: 'UTC' }, () => {
      fires++
    })
    await advanceTo(at('09:00:00'))
    expect(fires).toBe(1)

    vi.setSystemTime(at('08:59:00'))
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(fires).toBe(1)
    expect(scheduler.getNextRun('r7')?.getTime()).toBe(at('09:00:00', 1))
  })

  describe('across a DST fall-back hour', () => {
    // On 2026-11-01 New York repeats 01:00-02:00: 01:30 EDT is 05:30Z, 01:30 EST is 06:30Z.
    const timezone = 'America/New_York'

    it('runs each due time once through the repeated hour', async () => {
      vi.setSystemTime(new Date('2026-11-01T05:00:00Z'))
      const fires: string[] = []
      scheduler.registerSchedule('dst', { kind: 'cron', exprs: ['30 1 * * *', '*/20 * * * *'], timezone }, () => {
        fires.push(new Date().toISOString())
      })
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
      // Croner runs each wall-clock time once, so the repeated hour adds no due time.
      expect(fires).toEqual([
        '2026-11-01T05:20:00.000Z',
        '2026-11-01T05:30:00.000Z',
        '2026-11-01T05:40:00.000Z',
        '2026-11-01T07:00:00.000Z'
      ])
    })

    it('starts inside the repeated hour without running a due time already passed', async () => {
      vi.setSystemTime(new Date('2026-11-01T06:10:00Z'))
      let fires = 0
      scheduler.registerSchedule('dst-start', { kind: 'cron', exprs: ['30 1 * * *'], timezone }, () => {
        fires++
      })
      expect(scheduler.getNextRun('dst-start')?.toISOString()).toBe('2026-11-02T06:30:00.000Z')
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      expect(fires).toBe(0)
    })
  })

  it('counts limit across rules, excluding paused due times and manual runs', async () => {
    let fires = 0
    scheduler.registerSchedule(
      'r5',
      { kind: 'cron', exprs: ['0 9 * * *', '30 18 * * *'], timezone: 'UTC', limit: 2 },
      () => {
        fires++
      }
    )
    scheduler.pause('r5')
    expect(await scheduler.triggerNow('r5')).toBe(true)
    await advanceTo(at('10:00:00'))
    expect(fires).toBe(1)

    scheduler.resume('r5')
    await advanceTo(at('09:00:00', 1))
    expect(fires).toBe(3)
    expect(scheduler.getNextRun('r5')).toBeNull()

    await advanceTo(at('09:00:00', 2))
    expect(fires).toBe(3)
  })

  it('skips a due time reached while the previous run is still in flight', async () => {
    let fires = 0
    let finish = () => {}
    scheduler.registerSchedule('r6', { kind: 'cron', exprs: ['0 9 * * *', '1 9 * * *'], timezone: 'UTC' }, () => {
      fires++
      return new Promise<void>((resolve) => {
        finish = resolve
      })
    })
    await advanceTo(at('09:02:00'))
    expect(fires).toBe(1)

    finish()
    await advanceTo(at('09:00:00', 1))
    expect(fires).toBe(2)
  })

  it('validates every rule and names the one that fails', () => {
    expect(() => scheduler.validateTrigger({ kind: 'cron', exprs: [] })).toThrow(RangeError)
    expect(() => scheduler.validateTrigger({ kind: 'cron', exprs: ['0 9 * * *', '0 9 * * *'] })).toThrow(RangeError)
    expect(() => scheduler.validateTrigger({ kind: 'cron', exprs: ['0 9 * * *', '0 0 31 2 *'] })).toThrow(
      '"0 0 31 2 *" has no future occurrence'
    )
    expect(() => scheduler.validateTrigger({ kind: 'cron', exprs: ['0 9 * * *', '61 * * * *'] })).toThrow(
      '"61 * * * *"'
    )
  })
})
