/**
 * Pure-function unit tests for `computeCatchUpAction`. Verifies the overdue
 * detection per trigger kind and the two catch-up policies (`skip-missed`,
 * `after-startup`) without standing up a JobManager / SchedulerService.
 */

import { describe, expect, it } from 'vitest'

import { computeCatchUpAction, countFiresBetween, MAX_COUNTED_MISSED_FIRES } from '@main/core/job/runtime/catchUp'
import type { JobHandler } from '@main/core/job/types'
import type { JobScheduleSnapshot } from '@shared/data/api/schemas/jobs'

const NOW = 1_700_000_000_000 // 2023-11-14T22:13:20Z

function makeSchedule(
  overrides: Partial<JobScheduleSnapshot> & Pick<JobScheduleSnapshot, 'trigger' | 'catchUpPolicy'>
): JobScheduleSnapshot {
  const base: JobScheduleSnapshot = {
    id: 'sched-1',
    type: 't.x',
    name: null,
    trigger: overrides.trigger,
    jobInputTemplate: null,
    enabled: true,
    nextRun: null,
    lastRun: null,
    catchUpPolicy: overrides.catchUpPolicy,
    metadata: {},
    createdAt: new Date(NOW - 60_000).toISOString(),
    updatedAt: new Date(NOW - 60_000).toISOString()
  }
  return { ...base, ...overrides }
}

function handlerWithMissed(): JobHandler {
  return {
    recovery: 'abandon',
    async execute() {
      return null
    },
    onMissed() {
      /* noop — presence enables missEvent */
    }
  }
}

function handlerWithoutMissed(): JobHandler {
  return {
    recovery: 'abandon',
    async execute() {
      return null
    }
  }
}

describe('computeCatchUpAction — cron trigger', () => {
  it('returns not-overdue when nextRun is null', () => {
    const schedule = makeSchedule({
      trigger: { kind: 'cron', expr: '*/5 * * * *' },
      catchUpPolicy: { kind: 'after-startup', minutes: 5 }
    })
    const result = computeCatchUpAction(schedule, handlerWithMissed(), NOW)
    expect(result.shouldEnqueue).toBe(false)
    expect(result.missEvent).toBeNull()
  })

  it('returns not-overdue when nextRun is in the future', () => {
    const schedule = makeSchedule({
      trigger: { kind: 'cron', expr: '*/5 * * * *' },
      catchUpPolicy: { kind: 'after-startup', minutes: 5 },
      nextRun: new Date(NOW + 60_000).toISOString()
    })
    const result = computeCatchUpAction(schedule, handlerWithMissed(), NOW)
    expect(result.shouldEnqueue).toBe(false)
    expect(result.missEvent).toBeNull()
  })

  it('overdue + skip-missed emits missEvent but does NOT enqueue', () => {
    const schedule = makeSchedule({
      trigger: { kind: 'cron', expr: '*/5 * * * *' },
      catchUpPolicy: { kind: 'skip-missed' },
      nextRun: new Date(NOW - 60_000).toISOString(),
      lastRun: new Date(NOW - 360_000).toISOString()
    })
    const result = computeCatchUpAction(schedule, handlerWithMissed(), NOW)
    expect(result.shouldEnqueue).toBe(false)
    expect(result.missEvent).not.toBeNull()
    expect(result.missEvent?.lastFireAt).toBe(NOW - 360_000)
  })

  it('overdue + after-startup enqueues with the configured delay', () => {
    const schedule = makeSchedule({
      trigger: { kind: 'cron', expr: '*/5 * * * *' },
      catchUpPolicy: { kind: 'after-startup', minutes: 3 },
      nextRun: new Date(NOW - 1000).toISOString()
    })
    const result = computeCatchUpAction(schedule, handlerWithMissed(), NOW)
    expect(result.shouldEnqueue).toBe(true)
    expect(result.enqueueDelayMs).toBe(3 * 60_000)
    expect(result.missEvent).not.toBeNull()
  })

  it('handler without onMissed yields no missEvent even when overdue', () => {
    const schedule = makeSchedule({
      trigger: { kind: 'cron', expr: '*/5 * * * *' },
      catchUpPolicy: { kind: 'after-startup', minutes: 1 },
      nextRun: new Date(NOW - 1000).toISOString()
    })
    const result = computeCatchUpAction(schedule, handlerWithoutMissed(), NOW)
    expect(result.shouldEnqueue).toBe(true)
    expect(result.missEvent).toBeNull()
  })
})

describe('computeCatchUpAction — interval trigger', () => {
  it('uses the persisted automatic due time instead of shifting the phase from lastRun', () => {
    const schedule = makeSchedule({
      trigger: { kind: 'interval', ms: 120_000 },
      catchUpPolicy: { kind: 'after-startup', minutes: 0 },
      // A recent manual run updated lastRun, but the automatic fire was
      // already due. Catch-up must preserve the automatic calendar.
      lastRun: new Date(NOW - 30_000).toISOString(),
      nextRun: new Date(NOW - 1000).toISOString()
    })

    const result = computeCatchUpAction(schedule, handlerWithMissed(), NOW)

    expect(result.shouldEnqueue).toBe(true)
    expect(result.missEvent).not.toBeNull()
  })

  it('uses lastRun + ms as the overdue anchor when lastRun present', () => {
    const schedule = makeSchedule({
      trigger: { kind: 'interval', ms: 60_000 },
      catchUpPolicy: { kind: 'after-startup', minutes: 0 },
      lastRun: new Date(NOW - 90_000).toISOString()
    })
    // Last fired 90s ago, interval is 60s → next due was 30s ago → overdue.
    const result = computeCatchUpAction(schedule, handlerWithMissed(), NOW)
    expect(result.shouldEnqueue).toBe(true)
    expect(result.missEvent).not.toBeNull()
  })

  it('uses createdAt + ms as anchor when lastRun is null', () => {
    const schedule = makeSchedule({
      trigger: { kind: 'interval', ms: 30_000 },
      catchUpPolicy: { kind: 'skip-missed' },
      createdAt: new Date(NOW - 120_000).toISOString()
    })
    // Created 120s ago, interval 30s → overdue (multiple intervals passed).
    const result = computeCatchUpAction(schedule, handlerWithMissed(), NOW)
    // skip-missed: no enqueue, but missEvent emitted.
    expect(result.shouldEnqueue).toBe(false)
    expect(result.missEvent).not.toBeNull()
  })

  it('is not overdue when last fire + interval is still in the future', () => {
    const schedule = makeSchedule({
      trigger: { kind: 'interval', ms: 120_000 },
      catchUpPolicy: { kind: 'after-startup', minutes: 0 },
      lastRun: new Date(NOW - 30_000).toISOString()
    })
    // Last fired 30s ago, interval 120s → next due in 90s → not overdue.
    const result = computeCatchUpAction(schedule, handlerWithMissed(), NOW)
    expect(result.shouldEnqueue).toBe(false)
    expect(result.missEvent).toBeNull()
  })
})

describe('computeCatchUpAction — once trigger', () => {
  it('once trigger is never considered overdue here', () => {
    // SchedulerService.scheduleOnce owns the timer for `once`; catch-up
    // should not duplicate it on startup.
    const schedule = makeSchedule({
      trigger: { kind: 'once', at: NOW - 60_000 },
      catchUpPolicy: { kind: 'after-startup', minutes: 0 }
    })
    const result = computeCatchUpAction(schedule, handlerWithMissed(), NOW)
    expect(result.shouldEnqueue).toBe(false)
    expect(result.missEvent).toBeNull()
  })
})

// Catches a miss event that reports one fire however long the app was closed.
describe('computeCatchUpAction — missedCount', () => {
  it('counts every cron due time from the persisted nextRun through now', () => {
    const schedule = makeSchedule({
      trigger: { kind: 'cron', expr: '0 * * * *', timezone: 'UTC' },
      catchUpPolicy: { kind: 'skip-missed' },
      // NOW is 22:13:20Z, so 21:00 and 22:00 were both missed.
      nextRun: '2023-11-14T21:00:00.000Z'
    })
    expect(computeCatchUpAction(schedule, handlerWithMissed(), NOW).missEvent).toMatchObject({
      missedCount: 2,
      trigger: schedule.trigger,
      firstMissedAt: Date.parse('2023-11-14T21:00:00.000Z'),
      detectedAt: NOW
    })
  })

  it('counts interval due times from the persisted nextRun through now', () => {
    const schedule = makeSchedule({
      trigger: { kind: 'interval', ms: 60_000 },
      catchUpPolicy: { kind: 'skip-missed' },
      nextRun: new Date(NOW - 150_000).toISOString()
    })
    expect(computeCatchUpAction(schedule, handlerWithMissed(), NOW).missEvent).toMatchObject({
      missedCount: 3,
      trigger: schedule.trigger,
      firstMissedAt: NOW - 150_000,
      detectedAt: NOW
    })
  })

  it('stops counting at the cap', () => {
    const schedule = makeSchedule({
      trigger: { kind: 'cron', expr: '* * * * *', timezone: 'UTC' },
      catchUpPolicy: { kind: 'skip-missed' },
      nextRun: new Date(NOW - 30 * 24 * 60 * 60_000).toISOString()
    })
    expect(computeCatchUpAction(schedule, handlerWithMissed(), NOW).missEvent?.missedCount).toBe(
      MAX_COUNTED_MISSED_FIRES
    )
  })
})

describe('countFiresBetween', () => {
  const day = 86_400_000
  const interval = { kind: 'interval', ms: 10 * day } as const
  const since = NOW - 7 * day

  it.each([
    [28, 0],
    [25, 1]
  ])('counts actual fires after %i days offline', (days, expected) => {
    expect(countFiresBetween(interval, since, NOW, 2, NOW - days * day)).toBe(expected)
  })

  it('includes both endpoints and excludes a fire one millisecond before the window', () => {
    const first = NOW - interval.ms
    const anchor = first - interval.ms
    expect(countFiresBetween(interval, first, NOW, 2, anchor)).toBe(2)
    expect(countFiresBetween(interval, first + 1, NOW, 2, anchor)).toBe(1)
    expect(countFiresBetween(interval, first, NOW - 1, 1, anchor)).toBe(1)
  })

  it('caps the fires inside the window even after a longer outage than the detection cap', () => {
    expect(countFiresBetween({ kind: 'interval', ms: 60_000 }, since, NOW, 10_000, NOW - 30 * day)).toBe(10_000)
  })

  it('uses the window capacity when the anchor is missing or cannot explain both misses', () => {
    expect(countFiresBetween(interval, since, NOW, 2)).toBe(1)
    expect(countFiresBetween(interval, since, NOW, 2, NOW - 18 * day)).toBe(1)
    expect(countFiresBetween({ kind: 'interval', ms: 0 }, since, NOW, 2)).toBe(0)
  })

  it('keeps calendar and external triggers independent of the interval anchor', () => {
    const midnight = Date.UTC(2026, 0, 1)
    expect(
      countFiresBetween({ kind: 'cron', expr: '0 0 * * *', timezone: 'UTC' }, midnight, midnight + day, 3, NOW)
    ).toBe(2)
    expect(countFiresBetween({ kind: 'once', at: since }, since, NOW, 2, NOW)).toBe(1)
    expect(countFiresBetween({ kind: 'once', at: since - 1 }, since, NOW, 2, NOW)).toBe(0)
    expect(countFiresBetween({ kind: 'external', driver: 'test', config: {} }, since, NOW, 2, NOW)).toBe(0)
  })
})
