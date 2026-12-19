import { Cron } from 'croner'

import { loggerService } from '@logger'
import type { JobScheduleSnapshot, Trigger } from '@shared/data/api/schemas/jobs'

import type { JobHandler, JobMissEvent } from '../types'

const logger = loggerService.withContext('JobCatchUp')

/** Stop counting here: a minutely cron left off for weeks needs no exact figure. */
export const MAX_COUNTED_MISSED_FIRES = 10_000

/**
 * What the caller (JobManager) should do for this schedule.
 *
 * `shouldEnqueue=false + missEvent=null` means the schedule is fine — no
 * action needed. `shouldEnqueue=false + missEvent != null` means notify the
 * handler that a fire was missed but do not enqueue (skip-missed policy).
 */
export interface CatchUpAction {
  scheduleId: string
  type: string
  shouldEnqueue: boolean
  /** Delay before enqueuing the make-up job. Used by `after-startup`. */
  enqueueDelayMs: number
  missEvent: JobMissEvent | null
}

/**
 * Compute the catch-up action for one schedule given current time and the
 * handler registered for its type. Pure function — JobManager owns the
 * iteration and the actual side-effect dispatch.
 *
 * "Overdue" depends on trigger kind:
 *   - cron: `schedule.nextRun <= now` (Scheduler / JobManager keep this updated)
 *   - interval: persisted `nextRun <= now`; rows created before interval due
 *     times were persisted fall back to `(lastRun ?? createdAt) + ms <= now`.
 *   - once: never overdue here. A `once` trigger that already fired
 *     consumed itself; if it never fired, the SchedulerService timer will.
 *
 * Catch-up policies:
 *   - skip-missed   : do NOT enqueue, but still emit missEvent (observability).
 *   - after-startup : enqueue once after `minutes * 60_000` ms; emit missEvent.
 *
 * `after-idle` is deferred (requires PowerMonitor.getSystemIdleTime API).
 */
export function computeCatchUpAction(
  schedule: JobScheduleSnapshot,
  handler: Pick<JobHandler, 'onMissed'>,
  nowMs: number
): CatchUpAction {
  const lastRunMs = schedule.lastRun ? Date.parse(schedule.lastRun) : null
  const firstDueMs = resolveFirstDueMs(schedule, lastRunMs)

  if (firstDueMs === null || firstDueMs > nowMs) {
    return { scheduleId: schedule.id, type: schedule.type, shouldEnqueue: false, enqueueDelayMs: 0, missEvent: null }
  }

  // Always build miss event when overdue + handler defines onMissed.
  // skip-missed still wants the event for observability / breaker logic.
  const missEvent: JobMissEvent | null = handler.onMissed
    ? {
        scheduleId: schedule.id,
        type: schedule.type,
        missedCount: countMissedFires(schedule, firstDueMs, nowMs),
        trigger: schedule.trigger,
        firstMissedAt: firstDueMs,
        detectedAt: nowMs,
        lastFireAt: lastRunMs
      }
    : null

  if (schedule.catchUpPolicy.kind === 'skip-missed') {
    logger.debug('Catch-up: skip-missed', { scheduleId: schedule.id, type: schedule.type })
    return { scheduleId: schedule.id, type: schedule.type, shouldEnqueue: false, enqueueDelayMs: 0, missEvent }
  }

  // after-startup
  const delayMs = schedule.catchUpPolicy.minutes * 60_000
  logger.debug('Catch-up: after-startup', { scheduleId: schedule.id, type: schedule.type, delayMs })
  return { scheduleId: schedule.id, type: schedule.type, shouldEnqueue: true, enqueueDelayMs: delayMs, missEvent }
}

/**
 * Due times from the first missed one through `nowMs`, capped at
 * `MAX_COUNTED_MISSED_FIRES`. Only called for an overdue schedule, so at least
 * one fire was missed.
 */
function countMissedFires(schedule: JobScheduleSnapshot, firstDueMs: number, nowMs: number): number {
  const trigger = schedule.trigger
  if (trigger.kind === 'interval') {
    return Math.min(MAX_COUNTED_MISSED_FIRES, Math.floor((nowMs - firstDueMs) / trigger.ms) + 1)
  }
  if (trigger.kind !== 'cron') return 1
  let cron: Cron | null = null
  try {
    cron = new Cron(trigger.expr, { timezone: trigger.timezone })
    let count = 1
    let cursor = new Date(firstDueMs)
    while (count < MAX_COUNTED_MISSED_FIRES) {
      const next = cron.nextRun(cursor)
      if (!next || next.getTime() > nowMs) break
      count++
      cursor = next
    }
    return count
  } catch (err) {
    logger.warn('Catch-up: could not count missed cron fires', { scheduleId: schedule.id, err: (err as Error).message })
    return 1
  } finally {
    cron?.stop()
  }
}

/**
 * Counts fires in the inclusive window, capped at the number recorded at detection.
 * For intervals the anchor is one period before the first missed fire when known.
 */
export function countFiresBetween(
  trigger: Trigger,
  fromMs: number,
  toMs: number,
  limit: number,
  intervalAnchorMs?: number
): number {
  if (toMs < fromMs || limit <= 0) return 0
  if (trigger.kind === 'interval') {
    if (trigger.ms <= 0) return 0
    if (intervalAnchorMs !== undefined && Number.isFinite(intervalAnchorMs)) {
      const nMax = Math.floor((toMs - intervalAnchorMs) / trigger.ms)
      if (nMax >= limit) {
        const nMin =
          fromMs <= intervalAnchorMs + trigger.ms ? 1 : Math.floor((fromMs - intervalAnchorMs - 1) / trigger.ms) + 1
        return Math.min(limit, Math.max(0, nMax - nMin + 1))
      }
    }
    // A manual run can move the anchor too late to explain the misses. Keep the previous upper bound.
    return Math.min(limit, Math.floor((toMs - fromMs) / trigger.ms) + 1)
  }
  if (trigger.kind === 'once') return trigger.at >= fromMs && trigger.at <= toMs ? Math.min(limit, 1) : 0
  if (trigger.kind === 'external') return 0
  let cron: Cron | null = null
  try {
    cron = new Cron(trigger.expr, { timezone: trigger.timezone })
    let count = 0
    let cursor = new Date(fromMs - 1)
    while (count < limit) {
      const next = cron.nextRun(cursor)
      if (!next || next.getTime() > toMs) break
      count++
      cursor = next
    }
    return count
  } catch (err) {
    logger.warn('Could not count cron fires', { expr: trigger.expr, err: (err as Error).message })
    return limit
  } finally {
    cron?.stop()
  }
}

function resolveFirstDueMs(schedule: JobScheduleSnapshot, lastRunMs: number | null): number | null {
  const { trigger, nextRun } = schedule
  if (trigger.kind !== 'interval' && trigger.kind !== 'cron') return null
  let dueMs = nextRun ? Date.parse(nextRun) : null
  // Older interval schedules did not persist nextRun.
  if (dueMs === null && trigger.kind === 'interval') {
    dueMs = (lastRunMs ?? Date.parse(schedule.createdAt)) + trigger.ms
  }
  return Number.isFinite(dueMs) ? dueMs : null
}
