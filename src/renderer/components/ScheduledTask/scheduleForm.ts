import { Cron } from 'croner'
import type { TFunction } from 'i18next'

import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { IntervalTriggerSchema, type TimeTrigger } from '@shared/data/api/schemas/jobs'
import type { ScheduledTaskEntity } from '@shared/data/types/agent'

/** How a task repeats. Only `times` holds several rules; the other modes store one trigger. */
export type ScheduleMode = 'times' | 'hourly' | 'interval' | 'once'

/**
 * One rule of a `times` schedule. A time rule is a clock time on chosen days of the week
 * (cron day numbers, `0` = Sunday); any other cron expression stays a raw cron rule.
 */
export type ScheduleRule =
  | { id: string; type: 'time'; hour: string; minute: string; days: string[] }
  | { id: string; type: 'cron'; expr: string }

export type ScheduleFormState = {
  mode: ScheduleMode
  rules: ScheduleRule[]
  intervalMinutes: string
  onceAt: string
  timeoutMinutes: string
}

export type ScheduleError = 'invalid' | 'invalidCron' | 'noDays'

export type TaskDraftSnapshot = {
  name: string
  prompt: string
  schedule: ScheduleFormState
  channelIds: string[]
  workspaceId: string | null
  reuseSession: boolean
  reuseSessionId: string | null
}

export const WEEKDAY_VALUES = ['0', '1', '2', '3', '4', '5', '6'] as const
const WORKDAYS = ['1', '2', '3', '4', '5']
const WEEKEND = ['0', '6']
const HOURLY_EXPR = '0 * * * *'

let lastRuleId = 0
export const newRuleId = () => `rule-${++lastRuleId}`

const pad = (value: number | string) => String(value).padStart(2, '0')

const dailyNineRule = (id: string): ScheduleRule => ({
  id,
  type: 'time',
  hour: '09',
  minute: '00',
  days: [...WEEKDAY_VALUES]
})

export const DEFAULT_SCHEDULE: ScheduleFormState = {
  mode: 'times',
  rules: [dailyNineRule('rule-default')],
  intervalMinutes: '',
  onceAt: '',
  timeoutMinutes: ''
}

export const parseScheduleDate = (value: string) => {
  if (!value) return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date
}

function isValidCronExpression(value: string): boolean {
  let cron: Cron | undefined
  try {
    cron = new Cron(value.trim(), { paused: true })
    return cron.nextRun() !== null
  } catch {
    return false
  } finally {
    cron?.stop()
  }
}

/** Parses a cron day-of-week field made of numbers and ranges; `null` for anything else. */
function parseDays(field: string): string[] | null {
  if (field === '*') return [...WEEKDAY_VALUES]
  const days = new Set<string>()
  for (const part of field.split(',')) {
    const match = /^(\d)(?:-(\d))?$/.exec(part)
    if (!match) return null
    const from = Number(match[1])
    const to = match[2] === undefined ? from : Number(match[2])
    if (to > 7 || from > to) return null
    for (let day = from; day <= to; day++) days.add(String(day % 7))
  }
  return WEEKDAY_VALUES.filter((day) => days.has(day))
}

const sameDays = (days: readonly string[], set: readonly string[]) =>
  days.length === set.length && set.every((day) => days.includes(day))

/** Names a day set the form and summaries call by one word; `null` for any other set. */
export function getDayPreset(days: readonly string[]): 'none' | 'daily' | 'weekdays' | 'weekend' | null {
  if (days.length === 0) return 'none'
  if (days.length === WEEKDAY_VALUES.length) return 'daily'
  if (sameDays(days, WORKDAYS)) return 'weekdays'
  if (sameDays(days, WEEKEND)) return 'weekend'
  return null
}

function formatDays(days: readonly string[]): string {
  const preset = getDayPreset(days)
  if (preset === 'daily') return '*'
  if (preset === 'weekdays') return '1-5'
  return [...days].sort().join(',')
}

/** `M H[,H…] * * DOW` with one minute value; other expressions are not time rules. */
function parseTimeExpression(expr: string): { minute: number; hours: number[]; days: string[] } | null {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts
  if (!/^\d{1,2}$/.test(minute) || Number(minute) > 59 || dayOfMonth !== '*' || month !== '*') return null
  const hours = hour.split(',')
  if (!hours.every((part) => /^\d{1,2}$/.test(part) && Number(part) <= 23)) return null
  const days = parseDays(dayOfWeek)
  if (!days) return null
  return { minute: Number(minute), hours: [...new Set(hours.map(Number))].sort((a, b) => a - b), days }
}

function expressionToRules(expr: string): ScheduleRule[] {
  const time = parseTimeExpression(expr)
  if (!time) return [{ id: newRuleId(), type: 'cron', expr }]
  return time.hours.map((hour) => ({
    id: newRuleId(),
    type: 'time',
    hour: pad(hour),
    minute: pad(time.minute),
    days: time.days
  }))
}

/** Reads a stored trigger into the form; every cron rule becomes an editable rule. */
export function triggerToFormState(trigger: TimeTrigger): Omit<ScheduleFormState, 'timeoutMinutes'> {
  const base = { mode: 'times' as ScheduleMode, rules: [dailyNineRule(newRuleId())], intervalMinutes: '', onceAt: '' }
  if (trigger.kind === 'interval') {
    // Five decimal places in minutes keep sub-millisecond precision without displaying repeating decimals.
    return { ...base, mode: 'interval', intervalMinutes: String(Number((trigger.ms / 60_000).toFixed(5))) }
  }
  if (trigger.kind === 'once') {
    return { ...base, mode: 'once', onceAt: new Date(trigger.at).toISOString() }
  }
  if (trigger.exprs.length === 1 && trigger.exprs[0].trim() === HOURLY_EXPR) {
    return { ...base, mode: 'hourly' }
  }
  return { ...base, rules: trigger.exprs.flatMap(expressionToRules) }
}

/**
 * Turns the rules into cron expressions in row order. Time rules sharing a minute and days
 * merge into one expression, so a stored `0 9,18 * * *` saves back unchanged.
 */
function rulesToExpressions(rules: readonly ScheduleRule[]): string[] | null {
  if (rules.length === 0) return null
  const exprs: string[] = []
  const merged = new Map<string, { index: number; minute: string; days: string; hours: Set<number> }>()
  for (const rule of rules) {
    if (rule.type === 'cron') {
      const expr = rule.expr.trim()
      if (!isValidCronExpression(expr)) return null
      exprs.push(expr)
      continue
    }
    if (rule.days.length === 0) return null
    const days = formatDays(rule.days)
    const key = `${Number(rule.minute)}|${days}`
    const group = merged.get(key)
    if (group) {
      group.hours.add(Number(rule.hour))
      continue
    }
    merged.set(key, {
      index: exprs.length,
      minute: String(Number(rule.minute)),
      days,
      hours: new Set([Number(rule.hour)])
    })
    exprs.push('')
  }
  for (const group of merged.values()) {
    const hours = [...group.hours].sort((a, b) => a - b).join(',')
    exprs[group.index] = `${group.minute} ${hours} * * ${group.days}`
  }
  return [...new Set(exprs)]
}

export function formStateToTrigger(schedule: ScheduleFormState): TimeTrigger | null {
  switch (schedule.mode) {
    case 'hourly':
      return { kind: 'cron', exprs: [HOURLY_EXPR] }
    case 'interval': {
      const minutes = Number(schedule.intervalMinutes.trim())
      if (!Number.isInteger(minutes) || minutes <= 0) return null
      const interval = IntervalTriggerSchema.safeParse({ kind: 'interval', ms: minutes * 60_000 })
      return interval.success ? interval.data : null
    }
    case 'once': {
      const at = Date.parse(schedule.onceAt.trim())
      return Number.isFinite(at) ? { kind: 'once', at } : null
    }
    case 'times': {
      const exprs = rulesToExpressions(schedule.rules)
      return exprs ? { kind: 'cron', exprs } : null
    }
  }
}

export function isScheduleRuleValid(rule: ScheduleRule): boolean {
  return rule.type === 'cron' ? isValidCronExpression(rule.expr) : rule.days.length > 0
}

/** Every distinct reason the schedule cannot be saved; empty when it can. */
export function getScheduleErrors(schedule: ScheduleFormState): ScheduleError[] {
  if (formStateToTrigger(schedule)) return []
  if (schedule.mode !== 'times') return ['invalid']
  const errors = new Set<ScheduleError>()
  for (const rule of schedule.rules) {
    if (!isScheduleRuleValid(rule)) errors.add(rule.type === 'cron' ? 'invalidCron' : 'noDays')
  }
  return errors.size > 0 ? [...errors] : ['invalid']
}

/** A new time rule after the last one: the next hour, on the same days. */
export function nextTimeRule(rules: readonly ScheduleRule[]): ScheduleRule {
  const last = rules.findLast((rule) => rule.type === 'time')
  if (!last || last.type !== 'time') return dailyNineRule(newRuleId())
  return {
    id: newRuleId(),
    type: 'time',
    hour: pad((Number(last.hour) + 1) % 24),
    minute: last.minute,
    days: last.days
  }
}

/** The next `count` runs across every rule, one per minute, at most the trigger's `limit`. */
export function getUpcomingRuns(trigger: TimeTrigger | null, count: number): Date[] {
  if (trigger?.kind !== 'cron') return []
  const byMinute = new Map<number, Date>()
  const now = new Date()
  for (const expr of trigger.exprs) {
    const cron = new Cron(expr, { paused: true, timezone: trigger.timezone })
    let after = now
    for (let i = 0; i < count; i++) {
      let date = cron.nextRun(after)
      // Inside a DST fall-back hour Croner 10 can answer with a run already passed; the scheduler skips it too.
      while (date && date <= after) {
        const later = cron.nextRun(date)
        date = later && later > date ? later : null
      }
      if (!date) break
      const minute = Math.floor(date.getTime() / 60_000)
      if (!byMinute.has(minute)) byMinute.set(minute, date)
      // Continue from the minute's end: a seconds rule would otherwise fill every slot with one minute.
      after = new Date((minute + 1) * 60_000 - 1)
    }
    cron.stop()
  }
  return [...byMinute.values()]
    .sort((a, b) => a.getTime() - b.getTime())
    .slice(0, Math.min(count, trigger.limit ?? count))
}

export function taskToDraftSnapshot(task: ScheduledTaskEntity): TaskDraftSnapshot {
  return {
    name: task.name,
    prompt: task.prompt,
    schedule: {
      ...triggerToFormState(task.trigger),
      timeoutMinutes: task.timeoutMinutes > 0 ? task.timeoutMinutes.toString() : ''
    },
    channelIds: task.channelIds ?? [],
    workspaceId: task.workspace.type === AGENT_WORKSPACE_TYPE.USER ? task.workspace.workspaceId : null,
    reuseSession: task.reuseSession,
    reuseSessionId: task.reuseSessionId
  }
}

const ruleKey = (rule: ScheduleRule) =>
  rule.type === 'cron' ? `cron:${rule.expr}` : `time:${rule.hour}:${rule.minute}:${[...rule.days].sort().join(',')}`

/** Whether two forms describe the same schedule; values hidden by the mode are ignored. */
export function scheduleInputsEqual(a: ScheduleFormState, b: ScheduleFormState): boolean {
  if (a.mode !== b.mode) return false
  switch (a.mode) {
    case 'hourly':
      return true
    case 'interval':
      return a.intervalMinutes === b.intervalMinutes
    case 'once':
      return a.onceAt === b.onceAt
    case 'times':
      return stringArraysEqual(a.rules.map(ruleKey), b.rules.map(ruleKey))
  }
}

export function stringArraysEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

/** Applies an edited schedule to the saved trigger, keeping its timezone and run limit. */
export function preserveCompatibleTriggerMetadata(previous: TimeTrigger, next: TimeTrigger): TimeTrigger {
  if (previous.kind === 'cron' && next.kind === 'cron') return { ...previous, exprs: next.exprs }
  if (previous.kind === 'interval' && next.kind === 'interval') return { ...previous, ms: next.ms }
  return next
}

export function getWeekdayLabel(weekday: string, t: TFunction) {
  const labels: Record<string, string> = {
    '0': t('agent.tasks.schedule.weekdays.sunday'),
    '1': t('agent.tasks.schedule.weekdays.monday'),
    '2': t('agent.tasks.schedule.weekdays.tuesday'),
    '3': t('agent.tasks.schedule.weekdays.wednesday'),
    '4': t('agent.tasks.schedule.weekdays.thursday'),
    '5': t('agent.tasks.schedule.weekdays.friday'),
    '6': t('agent.tasks.schedule.weekdays.saturday')
  }
  return labels[weekday] ?? weekday
}

function getExpressionSummary(expr: string, t: TFunction): string {
  if (expr.trim() === HOURLY_EXPR) return t('agent.tasks.schedule.summary.hourly')
  const parsed = parseTimeExpression(expr)
  if (!parsed) return expr
  const time = parsed.hours.map((hour) => `${pad(hour)}:${pad(parsed.minute)}`).join(', ')
  const { days } = parsed
  const preset = getDayPreset(days)
  if (preset === 'daily') return t('agent.tasks.schedule.summary.daily', { time })
  if (preset === 'weekdays') return t('agent.tasks.schedule.summary.weekdays', { time })
  // Monday first, matching how the summaries already name the working week.
  const weekday = [...days]
    .sort((a, b) => ((Number(a) + 6) % 7) - ((Number(b) + 6) % 7))
    .map((day) => getWeekdayLabel(day, t))
    .join(t('agent.tasks.schedule.summary.daySeparator'))
  return t('agent.tasks.schedule.summary.weekly', { weekday, time })
}

export function getTriggerSummary(trigger: TimeTrigger, t: TFunction) {
  switch (trigger.kind) {
    case 'interval':
      return t('agent.tasks.schedule.summary.interval', { count: Number((trigger.ms / 60_000).toFixed(5)) })
    case 'once':
      return new Date(trigger.at).toLocaleString()
    case 'cron':
      return trigger.exprs
        .map((expr) => getExpressionSummary(expr, t))
        .join(t('agent.tasks.schedule.summary.ruleSeparator'))
  }
}
