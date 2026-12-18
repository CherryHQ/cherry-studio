import { Cron } from 'croner'

import { loggerService } from '@logger'
import type { CronTrigger, JobScheduleSnapshot, Trigger } from '@shared/data/api/schemas/jobs'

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
export function computeCatchUpAction(schedule: JobScheduleSnapshot, handler: JobHandler, nowMs: number): CatchUpAction {
  const lastRunMs = schedule.lastRun ? Date.parse(schedule.lastRun) : null
  const isOverdue = isScheduleOverdue(schedule, lastRunMs, nowMs)

  if (!isOverdue) {
    return { scheduleId: schedule.id, type: schedule.type, shouldEnqueue: false, enqueueDelayMs: 0, missEvent: null }
  }

  // Always build miss event when overdue + handler defines onMissed.
  // skip-missed still wants the event for observability / breaker logic.
  const missEvent: JobMissEvent | null = handler.onMissed
    ? {
        scheduleId: schedule.id,
        type: schedule.type,
        missedCount: countMissedFires(schedule, lastRunMs, nowMs),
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
function countMissedFires(schedule: JobScheduleSnapshot, lastRunMs: number | null, nowMs: number): number {
  const trigger = schedule.trigger
  const nextRunMs = schedule.nextRun ? Date.parse(schedule.nextRun) : null
  if (trigger.kind === 'interval') {
    const firstDueMs = nextRunMs ?? (lastRunMs ?? Date.parse(schedule.createdAt)) + trigger.ms
    return Math.min(MAX_COUNTED_MISSED_FIRES, Math.floor((nowMs - firstDueMs) / trigger.ms) + 1)
  }
  if (trigger.kind !== 'cron' || nextRunMs === null) return 1
  try {
    return 1 + countCronFires(trigger, new Date(nextRunMs), nowMs, MAX_COUNTED_MISSED_FIRES - 1)
  } catch (err) {
    logger.warn('Catch-up: could not count missed cron fires', { scheduleId: schedule.id, err: (err as Error).message })
    return 1
  }
}

/**
 * How many of a trigger's fires fall in `[fromMs, toMs]`, at most `limit`. An interval's phase is
 * unknown here, so it counts the most fires that range can hold.
 */
export function countFiresBetween(trigger: Trigger, fromMs: number, toMs: number, limit: number): number {
  if (toMs < fromMs || limit <= 0) return 0
  if (trigger.kind === 'interval') return Math.min(limit, Math.floor((toMs - fromMs) / trigger.ms) + 1)
  if (trigger.kind === 'once') return trigger.at >= fromMs && trigger.at <= toMs ? Math.min(limit, 1) : 0
  if (trigger.kind === 'external') return 0
  try {
    return countCronFires(trigger, new Date(fromMs - 1), toMs, limit)
  } catch (err) {
    logger.warn('Could not count cron fires', { exprs: trigger.exprs, err: (err as Error).message })
    return limit
  }
}

/**
 * How many due times a cron trigger has after `after` and through `toMs`, at most `limit`.
 * Rules due at the same moment count once, as the scheduler fires them once.
 *
 * @throws The Croner parse error for an invalid expression or timezone
 */
function countCronFires(trigger: CronTrigger, after: Date, toMs: number, limit: number): number {
  const rules = trigger.exprs.map((expr) => new Cron(expr, { timezone: trigger.timezone }))
  try {
    // Each rule's next due time; only the rules due at a counted moment advance.
    const dues = rules.map((rule) => rule.nextRun(after))
    let count = 0
    while (count < limit) {
      let moment: number | null = null
      for (const due of dues) {
        if (due && (moment === null || due.getTime() < moment)) moment = due.getTime()
      }
      if (moment === null || moment > toMs) break
      count++
      for (const [i, due] of dues.entries()) {
        if (due?.getTime() === moment) dues[i] = rules[i].nextRun(due)
      }
    }
    return count
  } finally {
    for (const rule of rules) rule.stop()
  }
}

/**
 * Per-trigger overdue rule. Separated out so the trigger-kind switch is one
 * place and computeCatchUpAction stays focused on policy.
 */
function isScheduleOverdue(schedule: JobScheduleSnapshot, lastRunMs: number | null, nowMs: number): boolean {
  const trigger = schedule.trigger
  if (trigger.kind === 'cron') {
    const nextRunMs = schedule.nextRun ? Date.parse(schedule.nextRun) : null
    return nextRunMs !== null && nextRunMs <= nowMs
  }
  if (trigger.kind === 'interval') {
    const nextRunMs = schedule.nextRun ? Date.parse(schedule.nextRun) : null
    if (nextRunMs !== null) return nextRunMs <= nowMs
    // Compatibility for rows written before interval nextRun was persisted.
    const anchorMs = lastRunMs ?? Date.parse(schedule.createdAt)
    return anchorMs + trigger.ms <= nowMs
  }
  if (trigger.kind === 'external') {
    return false
  }
  // once: armed in SchedulerService via setTimeout. If it hasn't fired by now,
  // the timer is still pending — not overdue from catch-up's perspective.
  return false
}
