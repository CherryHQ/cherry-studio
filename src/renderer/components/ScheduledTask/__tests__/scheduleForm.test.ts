import type { TFunction } from 'i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { TimeTrigger } from '@shared/data/api/schemas/jobs'

import {
  DEFAULT_SCHEDULE,
  formStateToTrigger,
  getScheduleErrors,
  getTriggerSummary,
  getUpcomingRuns,
  nextTimeRule,
  preserveCompatibleTriggerMetadata,
  type ScheduleFormState,
  scheduleInputsEqual,
  triggerToFormState
} from '../scheduleForm'

const formFor = (trigger: TimeTrigger): ScheduleFormState => ({ ...DEFAULT_SCHEDULE, ...triggerToFormState(trigger) })
const cron = (...exprs: string[]): TimeTrigger => ({ kind: 'cron', exprs })
const roundTrip = (...exprs: string[]) => formStateToTrigger(formFor(cron(...exprs)))

describe('scheduled task interval input', () => {
  it.each([90_000, 119_999])('keeps a saved %i ms interval distinct from a two-minute edit', (ms) => {
    const saved = formFor({ kind: 'interval', ms })
    expect(Math.round(Number(saved.intervalMinutes) * 60_000)).toBe(ms)

    const edited = { ...saved, intervalMinutes: '2' }
    expect(scheduleInputsEqual(saved, edited)).toBe(false)
    expect(formStateToTrigger(edited)).toEqual({ kind: 'interval', ms: 120_000 })
  })

  it('accepts the largest whole-minute interval that fits the trigger schema', () => {
    expect(formStateToTrigger({ ...DEFAULT_SCHEDULE, mode: 'interval', intervalMinutes: '150119987579' })).toEqual({
      kind: 'interval',
      ms: 9_007_199_254_740_000
    })
  })

  it.each(['150119987580', '0', '1.5'])('rejects an invalid interval of %s minutes before saving', (value) => {
    expect(formStateToTrigger({ ...DEFAULT_SCHEDULE, mode: 'interval', intervalMinutes: value })).toBeNull()
  })
})

describe('multi-rule schedule form', () => {
  it('turns every stored rule into a row and saves them back unchanged', () => {
    const form = formFor(cron('0 9 * * *', '30 18 * * 1-5'))
    expect(form.mode).toBe('times')
    expect(form.rules).toMatchObject([
      { type: 'time', hour: '09', minute: '00', days: ['0', '1', '2', '3', '4', '5', '6'] },
      { type: 'time', hour: '18', minute: '30', days: ['1', '2', '3', '4', '5'] }
    ])
    expect(formStateToTrigger(form)).toEqual(cron('0 9 * * *', '30 18 * * 1-5'))
  })

  it('splits a several-hour rule into rows and merges rows with the same minute and days', () => {
    expect(formFor(cron('0 9,18 * * 1-5')).rules).toHaveLength(2)
    expect(roundTrip('0 9,18 * * 1-5')).toEqual(cron('0 9,18 * * 1-5'))
  })

  it('keeps a rule the rows cannot draw as a cron row, in its place', () => {
    const form = formFor(cron('0 9 1 * *', '0 8 * * *'))
    expect(form.rules[0]).toMatchObject({ type: 'cron', expr: '0 9 1 * *' })
    expect(formStateToTrigger(form)).toEqual(cron('0 9 1 * *', '0 8 * * *'))
  })

  it('reads an hourly task as the hourly mode only when it is the only rule', () => {
    expect(formFor(cron('0 * * * *')).mode).toBe('hourly')
    expect(roundTrip('0 * * * *', '0 9 * * *')).toEqual(cron('0 * * * *', '0 9 * * *'))
  })

  it('writes a weekend rule with its day numbers', () => {
    expect(roundTrip('0 10 * * 6,0')).toEqual(cron('0 10 * * 0,6'))
  })

  it('adds the next hour on the same days, so a new row never repeats the last one', () => {
    const form = formFor(cron('30 18 * * 1-5'))
    const rules = [...form.rules, nextTimeRule(form.rules)]
    expect(formStateToTrigger({ ...form, rules })).toEqual(cron('30 18,19 * * 1-5'))
  })

  it('refuses to save a time without days or an invalid cron row, and names each problem', () => {
    const form = formFor(cron('0 9 * * *', '0 9 1 * *'))
    const [time, raw] = form.rules
    const noDays: ScheduleFormState = { ...form, rules: [{ ...time, days: [] } as typeof time, raw] }
    expect(formStateToTrigger(noDays)).toBeNull()
    expect(getScheduleErrors(noDays)).toEqual(['noDays'])

    const badCron: ScheduleFormState = { ...form, rules: [time, { ...raw, expr: '61 * * * *' } as typeof raw] }
    expect(formStateToTrigger(badCron)).toBeNull()
    expect(getScheduleErrors(badCron)).toEqual(['invalidCron'])
    expect(getScheduleErrors({ ...form, rules: [noDays.rules[0], badCron.rules[1]] })).toEqual([
      'noDays',
      'invalidCron'
    ])
  })

  it('applies every edited rule and keeps the saved timezone and run limit', () => {
    const saved: TimeTrigger = {
      kind: 'cron',
      exprs: ['0 9 * * *', '30 18 * * *'],
      timezone: 'Asia/Shanghai',
      limit: 5
    }
    expect(preserveCompatibleTriggerMetadata(saved, cron('0 10 * * *'))).toEqual({ ...saved, exprs: ['0 10 * * *'] })
    expect(preserveCompatibleTriggerMetadata(saved, { kind: 'once', at: 1 })).toEqual({ kind: 'once', at: 1 })
  })
})

describe('schedule summary and preview', () => {
  afterEach(() => vi.useRealTimers())

  const t = ((key: string, options?: Record<string, unknown>) => {
    const leaf = key.split('.').at(-1)
    if (leaf === 'ruleSeparator') return ' | '
    if (leaf === 'daySeparator') return '+'
    return options ? `${leaf}(${Object.values(options).join(' ')})` : leaf
  }) as unknown as TFunction

  it('summarizes every rule of a task', () => {
    expect(getTriggerSummary(cron('0 9,18 * * *', '0 10 * * 6,0', '0 9 1 * *'), t)).toBe(
      'daily(09:00, 18:00) | weekly(saturday+sunday 10:00) | 0 9 1 * *'
    )
  })

  it('lists the next runs across every rule in time order, once per minute', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2030-01-01T08:00:00Z'))
    const runs = getUpcomingRuns({ kind: 'cron', exprs: ['0 9 * * *', '0 9,12 * * *'], timezone: 'UTC' }, 3)
    expect(runs.map((date) => date.toISOString())).toEqual([
      '2030-01-01T09:00:00.000Z',
      '2030-01-01T12:00:00.000Z',
      '2030-01-02T09:00:00.000Z'
    ])
  })

  it('lists a seconds rule once per minute without crowding out later minutes', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'))
    const runs = getUpcomingRuns({ kind: 'cron', exprs: ['*/10 * * * * *', '0 9 * * *'], timezone: 'UTC' }, 3)
    expect(runs.map((date) => date.toISOString())).toEqual([
      '2030-01-01T00:00:10.000Z',
      '2030-01-01T00:01:00.000Z',
      '2030-01-01T00:02:00.000Z'
    ])
  })

  it('leaves out a run the repeated DST fall-back hour already passed', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    // 01:10 EST, after 01:30 EDT has already run.
    vi.setSystemTime(new Date('2026-11-01T06:10:00Z'))
    const runs = getUpcomingRuns({ kind: 'cron', exprs: ['30 1 * * *'], timezone: 'America/New_York' }, 2)
    expect(runs.map((date) => date.toISOString())).toEqual(['2026-11-02T06:30:00.000Z', '2026-11-03T06:30:00.000Z'])
  })
})
