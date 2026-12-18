import { Cron } from 'croner'

import { loggerService } from '@logger'
import { BaseService, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { type CronTrigger, CronExpressionsSchema, type TimeTrigger } from '@shared/data/api/schemas/jobs'

const logger = loggerService.withContext('SchedulerService')

/**
 * setTimeout clamps delays above 2^31-1 ms to fire (near-)immediately, which
 * would turn a chained interval into a hot loop and a far-future once into an
 * early fire. `validateTrigger` rejects intervals beyond this bound.
 */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

/**
 * Longest single wait of a cron timer before it re-reads the wall clock, as
 * Croner does. Timers measure elapsed time on a clock that can stop while the
 * machine sleeps, so one long wait would fire hours late after a wake.
 */
const CRON_RECHECK_MS = 30_000

export type ScheduleCallback = () => void | Promise<void>

interface CronEntry {
  /** One timer-less Croner instance per expression, used only to compute dates. */
  rules: Cron[]
  callback: ScheduleCallback
  handle: ReturnType<typeof setTimeout> | undefined
  /** Due time the pending timer waits for; `null` once none is left. */
  dueAt: number | null
  runsLeft: number
  paused: boolean
  /** Callbacks in flight, natural or manual. */
  running: number
}

interface TimeoutEntry {
  handle: ReturnType<typeof setTimeout>
  kind: 'interval' | 'once'
  ms: number
  callback: ScheduleCallback
  nextRunAt: number
  running: boolean
}

/**
 * General-purpose stateless scheduler. Knows about "when" to fire a callback,
 * nothing about what the callback does. JobManager is its primary consumer but
 * any business module can use it directly for simple cron/interval/once needs.
 *
 * See `docs/dev/references/job-and-scheduler/scheduler-usage.md` for the decision
 * tree on when to use this vs `BaseService.registerInterval` vs raw setInterval.
 *
 * Internals:
 *   - `cron` Triggers run on one chained setTimeout per schedule. Each
 *     expression gets a timer-less Croner instance that only computes dates
 *     (timezone via Intl API); the schedule is due at the earliest of them,
 *     so rules due at the same moment fire once. A due time reached while
 *     paused or while a previous fire still runs is skipped, and a timer that
 *     wakes late fires once however many due times it passed. `limit` counts
 *     fires across all rules.
 *   - `once` Triggers use a single setTimeout that self-removes from the map
 *     before invoking the callback (re-entrant-safe).
 *   - `interval` Triggers use a chained setTimeout — handles slow callbacks
 *     without overlap and unrefs the loop. pause/resume are no-ops for these
 *     (callers should unregister + re-register to "pause"); the method warns.
 *   - No persistence. Re-register everything in `onReady` of each consumer
 *     after process restart.
 */
@Injectable('SchedulerService')
@ServicePhase(Phase.WhenReady)
export class SchedulerService extends BaseService {
  private cronJobs = new Map<string, CronEntry>()
  private intervalHandles = new Map<string, TimeoutEntry>()

  protected override onInit(): void {
    logger.info('SchedulerService initialized')
  }

  protected override onStop(): void {
    this.clearAll()
  }

  protected override onDestroy(): void {
    this.clearAll()
  }

  /**
   * Validate a trigger's scheduling semantics — nothing is
   * registered and no timer is created. Each cron expression and the IANA
   * timezone go through the same Croner construction path as `scheduleCron`
   * (constructed without a callback, so nothing is scheduled; `nextRun()`
   * forces the timezone conversion Croner otherwise defers; `.stop()` is
   * defensive), surfacing parser errors and rejecting an empty or repeating
   * rule list or a rule without a future run. Delays
   * beyond the setTimeout limit are rejected — Node would fire the timer
   * immediately, turning a chained interval into a hot loop and a far-future
   * once into an early fire. The once bound only needs to hold at validation
   * time: the remaining delay shrinks monotonically, so every later re-arm
   * stays under the limit too.
   *
   * @param trigger - Trigger config to validate
   * @throws `Error` naming the rule, wrapping the Croner / Intl parse error,
   *   for an invalid cron expression or unknown timezone; `RangeError` for an
   *   empty or repeating rule list, a rule without a future run, or an
   *   out-of-range interval / once
   */
  validateTrigger(trigger: TimeTrigger): void {
    if (trigger.kind === 'cron') {
      const rules = CronExpressionsSchema.safeParse(trigger.exprs)
      if (!rules.success) throw new RangeError(`Cron trigger rules: ${rules.error.issues[0].message}`)
      for (const expr of trigger.exprs) {
        let nextRun: Date | null
        try {
          const probe = new Cron(expr, { timezone: trigger.timezone })
          nextRun = probe.nextRun()
          probe.stop()
        } catch (err) {
          throw new Error(`Cron expression "${expr}": ${(err as Error).message}`, { cause: err })
        }
        if (nextRun === null) throw new RangeError(`Cron expression "${expr}" has no future occurrence`)
      }
      return
    }
    if (trigger.kind === 'interval' && trigger.ms > MAX_TIMER_DELAY_MS) {
      throw new RangeError(`interval of ${trigger.ms} ms exceeds the maximum timer delay (${MAX_TIMER_DELAY_MS} ms)`)
    }
    if (trigger.kind === 'once' && trigger.at - Date.now() > MAX_TIMER_DELAY_MS) {
      throw new RangeError(`once trigger is more than ${MAX_TIMER_DELAY_MS} ms in the future`)
    }
  }

  /**
   * Register a callback to fire on schedule. Calling `registerSchedule` twice
   * with the same `id` replaces the previous registration (the old timer is
   * stopped first).
   *
   * @param id - Unique identifier for this schedule; reused for `pause` / `resume` / `unregister` / `triggerNow`
   * @param trigger - Cron expression, repeating interval, or one-shot delay
   * @param callback - Function invoked on each fire; async callbacks are awaited (a cron skips due times reached while one runs)
   * @returns Disposable that unregisters when disposed; the service also auto-cleans on `onStop`
   */
  registerSchedule(id: string, trigger: TimeTrigger, callback: ScheduleCallback): Disposable {
    if (this.has(id)) this.unregister(id)

    if (trigger.kind === 'cron') {
      this.scheduleCron(id, trigger, callback)
    } else if (trigger.kind === 'once') {
      this.scheduleOnce(id, trigger.at, callback)
    } else {
      this.scheduleInterval(id, trigger.ms, callback)
    }

    logger.debug('Scheduled', { id, kind: trigger.kind })
    return { dispose: () => this.unregister(id) }
  }

  /**
   * Pause a cron schedule. No-op (with warn log) for `interval` / `once`:
   * those use chained setTimeout and cannot be paused — to "pause" them,
   * unregister and re-register when ready.
   *
   * @param id - Schedule identifier passed to `registerSchedule`
   */
  pause(id: string): void {
    const cron = this.cronJobs.get(id)
    if (cron) {
      cron.paused = true
      logger.debug('Paused cron', { id })
      return
    }
    if (this.intervalHandles.has(id)) {
      logger.warn('pause is a no-op for interval/once schedules — use unregister + re-register to "pause" instead', {
        id
      })
      return
    }
    logger.warn('pause called on unknown schedule id', { id })
  }

  /**
   * Resume a previously paused cron schedule. No-op (with warn log) for
   * `interval` / `once` schedules and unknown ids.
   *
   * @param id - Schedule identifier passed to `registerSchedule`
   */
  resume(id: string): void {
    const cron = this.cronJobs.get(id)
    if (cron) {
      if (cron.paused) {
        cron.paused = false
        // Skip the due times passed while paused, also those no timer check has reached yet.
        clearTimeout(cron.handle)
        this.armCron(id, cron)
      }
      logger.debug('Resumed cron', { id })
      return
    }
    if (this.intervalHandles.has(id)) {
      logger.warn('resume is a no-op for interval/once schedules', { id })
      return
    }
    logger.warn('resume called on unknown schedule id', { id })
  }

  /**
   * Stop a schedule and remove it from the registry. Idempotent — unknown
   * ids are silently ignored. Prefer disposing the `Disposable` returned by
   * `registerSchedule` when ownership is local.
   *
   * @param id - Schedule identifier passed to `registerSchedule`
   */
  unregister(id: string): void {
    const cron = this.cronJobs.get(id)
    if (cron) {
      clearTimeout(cron.handle)
      this.cronJobs.delete(id)
      logger.debug('Unregistered cron', { id })
      return
    }
    const interval = this.intervalHandles.get(id)
    if (interval) {
      clearTimeout(interval.handle)
      this.intervalHandles.delete(id)
      logger.debug('Unregistered interval/once', { id })
    }
  }

  /**
   * Fire a cron schedule immediately as an extra one-shot — does not affect
   * the natural fire calendar. Runs even while the schedule is paused or its
   * `limit` is spent, does not count toward `limit`, and resolves when the
   * callback completes. Not supported for `interval` / `once` schedules.
   *
   * @param id - Schedule identifier passed to `registerSchedule`
   * @returns `true` if a cron schedule was triggered; `false` if `id` is unknown or not a cron
   */
  async triggerNow(id: string): Promise<boolean> {
    const cron = this.cronJobs.get(id)
    if (!cron) {
      logger.warn('triggerNow only supported for cron schedules', { id })
      return false
    }
    await this.runCron(id, cron)
    return true
  }

  /**
   * Next automatic fire time for any registered schedule. A chained interval
   * installs its next timeout after the callback settles; while the callback
   * is running, this reports the due time it would receive if it settled at
   * the query instant. A cron reports the due time its timer waits for, the
   * earliest across its rules, also while paused, and `null` once its `limit`
   * is spent.
   *
   * @param id - Schedule identifier passed to `registerSchedule`
   * @returns The next fire `Date`, or `null` for an unknown or consumed id
   */
  getNextRun(id: string): Date | null {
    const cron = this.cronJobs.get(id)
    if (cron) return cron.dueAt === null ? null : new Date(cron.dueAt)
    const timeout = this.intervalHandles.get(id)
    if (timeout) {
      const nextRunAt = timeout.kind === 'interval' && timeout.running ? Date.now() + timeout.ms : timeout.nextRunAt
      return new Date(nextRunAt)
    }
    return null
  }

  /**
   * @param id - Schedule identifier
   * @returns `true` if a schedule with this id is registered (any kind)
   */
  has(id: string): boolean {
    return this.cronJobs.has(id) || this.intervalHandles.has(id)
  }

  // ---------------- Private ----------------

  private scheduleCron(id: string, trigger: CronTrigger, callback: ScheduleCallback): void {
    const entry: CronEntry = {
      rules: trigger.exprs.map((expr) => new Cron(expr, { timezone: trigger.timezone })),
      callback,
      handle: undefined,
      dueAt: null,
      runsLeft: trigger.limit ?? Infinity,
      paused: false,
      running: 0
    }
    this.cronJobs.set(id, entry)
    this.armCron(id, entry)
  }

  /** Earliest due time after `after` across the rules, or `null` once none is left. */
  private nextCronDue(entry: CronEntry, after: number): number | null {
    if (entry.runsLeft <= 0) return null
    let next: number | null = null
    for (const rule of entry.rules) {
      let due = rule.nextRun(new Date(after))?.getTime() ?? null
      // Inside a DST fall-back hour Croner 10 can answer with a due time already passed.
      while (due !== null && due <= after) {
        const later = rule.nextRun(new Date(due))?.getTime() ?? null
        due = later !== null && later > due ? later : null
      }
      if (due !== null && (next === null || due < next)) next = due
    }
    return next
  }

  /** Arm the timer for the first due time after now; no timer once none is left. */
  private armCron(id: string, entry: CronEntry): void {
    entry.dueAt = this.nextCronDue(entry, Date.now())
    this.waitCron(id, entry)
  }

  /** Wait for `entry.dueAt`, re-reading the wall clock at least every `CRON_RECHECK_MS`. */
  private waitCron(id: string, entry: CronEntry): void {
    entry.handle = undefined
    if (entry.dueAt === null) return
    const delay = Math.min(Math.max(0, entry.dueAt - Date.now()), CRON_RECHECK_MS)
    entry.handle = setTimeout(() => this.checkCron(id, entry), delay)
    entry.handle.unref?.()
  }

  private checkCron(id: string, entry: CronEntry): void {
    // unregister() clears the timer, but a replaced entry must never fire.
    if (this.cronJobs.get(id) !== entry || entry.dueAt === null) return
    if (Date.now() < entry.dueAt) {
      // Keep the due time: recomputing it after the clock moved back would repeat a fired one.
      this.waitCron(id, entry)
      return
    }
    const fire = !entry.paused && entry.running === 0
    if (fire) entry.runsLeft--
    // Arming from now skips the due times this timer passed while it slept; the callback reads the result.
    this.armCron(id, entry)
    if (fire) void this.runCron(id, entry)
  }

  private async runCron(id: string, entry: CronEntry): Promise<void> {
    entry.running++
    try {
      await entry.callback()
    } catch (err) {
      logger.error('cron callback error', { id, error: err })
    } finally {
      entry.running--
    }
  }

  private scheduleOnce(id: string, atMs: number, callback: ScheduleCallback): void {
    const delay = Math.max(0, atMs - Date.now())
    const handle = setTimeout(async () => {
      // Self-clean before invoking so a re-entrant registerSchedule(id, ...)
      // from inside the callback can install a new entry without conflict.
      this.intervalHandles.delete(id)
      try {
        await callback()
      } catch (err) {
        logger.error('once-schedule callback error', { id, error: err })
      }
    }, delay)
    handle.unref?.()
    this.intervalHandles.set(id, { handle, kind: 'once', ms: delay, callback, nextRunAt: atMs, running: false })
  }

  private scheduleInterval(id: string, ms: number, callback: ScheduleCallback): void {
    const fire = async (): Promise<void> => {
      const entry = this.intervalHandles.get(id)
      if (!entry || entry.kind !== 'interval') return
      entry.running = true
      try {
        await callback()
      } catch (err) {
        logger.error('interval-schedule callback error', { id, error: err })
      }
      // Re-arm only when this exact entry still owns the id. unregister()
      // removes it, while a re-entrant registerSchedule(id, ...) replaces it.
      if (this.intervalHandles.get(id) !== entry) return
      const nextRunAt = Date.now() + ms
      const nextHandle = setTimeout(fire, ms)
      nextHandle.unref?.()
      entry.handle = nextHandle
      entry.nextRunAt = nextRunAt
      entry.running = false
    }

    const nextRunAt = Date.now() + ms
    const handle = setTimeout(fire, ms)
    handle.unref?.()
    this.intervalHandles.set(id, { handle, kind: 'interval', ms, callback, nextRunAt, running: false })
  }

  private clearAll(): void {
    for (const [id, entry] of this.cronJobs) {
      clearTimeout(entry.handle)
      logger.debug('Stopped cron on shutdown', { id })
    }
    this.cronJobs.clear()
    for (const [id, entry] of this.intervalHandles) {
      clearTimeout(entry.handle)
      logger.debug('Cleared interval/once on shutdown', { id })
    }
    this.intervalHandles.clear()
  }
}
