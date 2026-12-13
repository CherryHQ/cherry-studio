import { Cron } from 'croner'
import dayjs from 'dayjs'
import { ChevronLeft, ChevronRight, Plus, X } from 'lucide-react'
import { type FC, Fragment, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

// PROTOTYPE — throwaway, never merge. How a user edits several schedule rules on one scheduled task.
// Variants: baseline (today) · A rule rows · B alarm entries (time + day pills) · C day groups + time chips.
// The dialog blocks clicks outside it, so the switcher sits inline and the choice lives in localStorage.
import {
  Button,
  DateTimePicker,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SegmentedControl,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  ToggleGroup,
  ToggleGroupItem
} from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import {
  formStateToTrigger,
  getTriggerSummary,
  getWeekdayLabel,
  parseScheduleDate,
  scheduleForKind,
  type ScheduleFormState,
  type ScheduleKind,
  triggerToFormState
} from './scheduleForm'

// ---------------------------------------------------------------------------
// Variant + sample store
// ---------------------------------------------------------------------------

const VARIANTS = [
  { key: 'baseline', name: '单条规则' },
  { key: 'A', name: '规则行列表' },
  { key: 'B', name: '闹钟式：时间 + 重复日' },
  { key: 'C', name: '日期分组 + 时间标签' }
] as const
export type MultiRuleProtoVariant = (typeof VARIANTS)[number]['key']

const SAMPLES = [
  { key: 'new', name: '新建', exprs: ['0 9 * * *'] },
  { key: 'twice', name: '早晚两次', exprs: ['0 9 * * *', '30 18 * * *'] },
  { key: 'agent', name: '智能体创建', exprs: ['0 9 * * 1-5', '0 11 * * 0,6', '*/40 8-11 * * *'] }
] as const
type SampleKey = (typeof SAMPLES)[number]['key']

const VARIANT_KEY = 'prototype.multiRuleSchedule.variant'
const SAMPLE_KEY = 'prototype.multiRuleSchedule.sample'
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
const emit = () => listeners.forEach((listener) => listener())
const readVariant = (): MultiRuleProtoVariant =>
  VARIANTS.find((v) => v.key === localStorage.getItem(VARIANT_KEY))?.key ?? 'A'
const readSample = (): SampleKey => SAMPLES.find((s) => s.key === localStorage.getItem(SAMPLE_KEY))?.key ?? 'twice'

export function useMultiRuleProtoVariant() {
  return useSyncExternalStore(subscribe, readVariant)
}
function useSample() {
  return useSyncExternalStore(subscribe, readSample)
}

export const MultiRulePrototypeSwitcher: FC = () => {
  const variant = useMultiRuleProtoVariant()
  const sample = useSample()
  if (!import.meta.env.DEV) return null
  const index = VARIANTS.findIndex((v) => v.key === variant)
  const step = (delta: number) => {
    localStorage.setItem(VARIANT_KEY, VARIANTS[(index + delta + VARIANTS.length) % VARIANTS.length].key)
    emit()
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-amber-500/60 border-dashed bg-amber-500/5 px-2 py-1 text-xs">
      <span className="font-semibold text-amber-600">原型</span>
      <button
        type="button"
        aria-label="上一个方案"
        className="rounded p-1 hover:bg-foreground/10"
        onClick={() => step(-1)}>
        <ChevronLeft className="size-3.5" />
      </button>
      <span className="min-w-36 text-center font-medium">
        {variant === 'baseline' ? '现状' : variant} · {VARIANTS[index].name}
      </span>
      <button
        type="button"
        aria-label="下一个方案"
        className="rounded p-1 hover:bg-foreground/10"
        onClick={() => step(1)}>
        <ChevronRight className="size-3.5" />
      </button>
      {variant !== 'baseline' && (
        <>
          <span className="mx-1 h-4 w-px bg-border" />
          <span className="text-muted-foreground">样例</span>
          {SAMPLES.map((s) => (
            <button
              key={s.key}
              type="button"
              className={cn(
                'rounded px-1.5 py-0.5',
                s.key === sample ? 'bg-foreground text-background' : 'hover:bg-foreground/10'
              )}
              onClick={() => {
                localStorage.setItem(SAMPLE_KEY, s.key)
                emit()
              }}>
              {s.name}
            </button>
          ))}
          <span className="ml-auto text-muted-foreground">保存不写入</span>
        </>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Shared cron helpers (logic only; each variant owns its layout)
// ---------------------------------------------------------------------------

const pad = (n: number | string) => String(n).padStart(2, '0')
const HOURS = Array.from({ length: 24 }, (_, h) => pad(h))
const MINUTES = Array.from({ length: 60 }, (_, m) => pad(m))
const DAY_ORDER = ['1', '2', '3', '4', '5', '6', '0']
const DAY_SHORT: Record<string, string> = {
  '1': '一',
  '2': '二',
  '3': '三',
  '4': '四',
  '5': '五',
  '6': '六',
  '0': '日'
}
const WEEKDAYS = ['1', '2', '3', '4', '5']
const WEEKEND = ['6', '0']

function parseDow(field: string): string[] | null {
  if (field === '*') return [...DAY_ORDER]
  const days = new Set<string>()
  for (const part of field.split(',')) {
    const match = /^(\d)(?:-(\d))?$/.exec(part)
    if (!match) return null
    const from = Number(match[1])
    const to = match[2] ? Number(match[2]) : from
    if (from > 7 || to > 7 || from > to) return null
    for (let day = from; day <= to; day++) days.add(String(day % 7))
  }
  return DAY_ORDER.filter((day) => days.has(day))
}

const sameDays = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((day) => b.includes(day))

function formatDow(days: readonly string[]) {
  if (days.length === 7) return '*'
  if (sameDays(days, WEEKDAYS)) return '1-5'
  return days
    .map(Number)
    .sort((a, b) => a - b)
    .join(',')
}

function daysLabel(days: readonly string[]) {
  if (days.length === 0) return '未选日期'
  if (days.length === 7) return '每天'
  if (sameDays(days, WEEKDAYS)) return '工作日'
  if (sameDays(days, WEEKEND)) return '周末'
  return `每周${days.map((day) => DAY_SHORT[day]).join('、')}`
}

/** `M H1,H2 * * DOW` with a single minute; anything else stays raw cron. */
function parseSimple(expr: string): { minute: number; hours: number[]; days: string[] } | null {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const [minute, hour, dom, month, dow] = parts
  if (!/^\d{1,2}$/.test(minute) || Number(minute) > 59 || dom !== '*' || month !== '*') return null
  const hours = hour.split(',')
  if (!hours.every((h) => /^\d{1,2}$/.test(h) && Number(h) <= 23)) return null
  const days = parseDow(dow)
  return days ? { minute: Number(minute), hours: hours.map(Number), days } : null
}

function nextRuns(exprs: readonly string[], count = 5): Date[] {
  const byMinute = new Map<number, Date>()
  for (const expr of exprs) {
    try {
      const cron = new Cron(expr, { paused: true })
      for (const date of cron.nextRuns(count)) byMinute.set(Math.floor(date.getTime() / 60_000), date)
      cron.stop()
    } catch {
      // Invalid rules simply contribute nothing to the preview.
    }
  }
  return [...byMinute.values()].sort((a, b) => a.getTime() - b.getTime()).slice(0, count)
}

/** Part of the proposed design: the upcoming runs across every rule. */
const UpcomingRuns: FC<{ exprs: readonly string[] }> = ({ exprs }) => {
  const runs = nextRuns(exprs)
  return (
    <p className="text-muted-foreground text-xs">
      接下来：{runs.length > 0 ? runs.map((date) => dayjs(date).format('M月D日 ddd HH:mm')).join(' · ') : '无'}
    </p>
  )
}

/** Prototype-only state readout: what would be stored. */
const StoredState: FC<{ exprs: readonly string[]; extra?: string }> = ({ exprs, extra }) => (
  <div className="rounded-md border border-amber-500/40 border-dashed px-2 py-1 font-mono text-[11px] text-muted-foreground">
    存储 · {extra ?? (exprs.length > 0 ? exprs.join('  |  ') : '（空）')}
  </div>
)

const TimePair: FC<{ hour: string; minute: string; onChange: (hour: string, minute: string) => void }> = ({
  hour,
  minute,
  onChange
}) => (
  <div className="flex items-center gap-1">
    <Select value={hour} onValueChange={(h) => onChange(h, minute)}>
      <SelectTrigger aria-label="小时" className="w-[4.5rem]">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {HOURS.map((h) => (
            <SelectItem key={h} value={h}>
              {h}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
    <span className="text-muted-foreground">:</span>
    <Select value={minute} onValueChange={(m) => onChange(hour, m)}>
      <SelectTrigger aria-label="分钟" className="w-[4.5rem]">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {MINUTES.map((m) => (
            <SelectItem key={m} value={m}>
              {m}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  </div>
)

const RemoveButton: FC<{ label: string; onClick: () => void }> = ({ label, onClick }) => (
  <Button variant="ghost" size="icon-sm" aria-label={label} onClick={onClick}>
    <X className="size-3.5" />
  </Button>
)

let nextId = 1
const newId = () => nextId++

// ---------------------------------------------------------------------------
// Variant A — rule rows: today's row, repeated
// ---------------------------------------------------------------------------

type TimeSelectComponent = FC<{
  value: string
  disabled?: boolean
  hourWidth?: number
  onChange: (value: string) => void
}>
type RuleA = ScheduleFormState & { id: number }
const SINGLE_ONLY: ScheduleKind[] = ['interval', 'once']

const VariantA: FC<{ exprs: readonly string[]; TimeSelect: TimeSelectComponent }> = ({ exprs, TimeSelect }) => {
  const { t } = useTranslation()
  const [rules, setRules] = useState<RuleA[]>(() =>
    exprs.map((expr) => ({ ...triggerToFormState({ kind: 'cron', expr }), timeoutMinutes: '', id: newId() }))
  )
  const update = (id: number, next: ScheduleFormState) =>
    setRules((prev) => prev.map((rule) => (rule.id === id ? { ...next, id } : rule)))
  const triggers = rules.map((rule) => formStateToTrigger(rule))
  const cronExprs = triggers.flatMap((trigger) => (trigger?.kind === 'cron' ? [trigger.expr] : []))
  const singleOnly = rules.length === 1 && SINGLE_ONLY.includes(rules[0].kind)

  return (
    <div className="flex flex-col gap-2">
      <span className="font-medium text-sm">{t('agent.tasks.frequency.label')}</span>
      <div className="grid grid-cols-[8.5rem_20rem_auto] items-center gap-x-3 gap-y-2">
        {rules.map((rule) => (
          <Fragment key={rule.id}>
            <Select
              value={rule.kind}
              onValueChange={(kind) => update(rule.id, scheduleForKind(kind as ScheduleKind, rule))}>
              <SelectTrigger aria-label="频率类型" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="hourly">{t('agent.tasks.schedule.hourly')}</SelectItem>
                  <SelectItem value="daily">{t('agent.tasks.schedule.daily')}</SelectItem>
                  <SelectItem value="weekdays">{t('agent.tasks.schedule.weekdaysOnly')}</SelectItem>
                  <SelectItem value="weekly">{t('agent.tasks.schedule.weekly')}</SelectItem>
                  {rules.length === 1 && (
                    <>
                      <SelectItem value="interval">{t('agent.tasks.schedule.interval')}</SelectItem>
                      <SelectItem value="once">{t('agent.tasks.schedule.once')}</SelectItem>
                    </>
                  )}
                  <SelectItem value="cron">{t('agent.tasks.schedule.cron')}</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
            <div className="flex min-w-0 items-center gap-2">
              {(rule.kind === 'daily' || rule.kind === 'weekdays') && (
                <TimeSelect
                  hourWidth={96}
                  value={rule.value}
                  onChange={(value) => update(rule.id, { ...rule, value })}
                />
              )}
              {rule.kind === 'weekly' && (
                <>
                  <Select value={rule.weekday} onValueChange={(weekday) => update(rule.id, { ...rule, weekday })}>
                    <SelectTrigger aria-label="星期" className="w-24">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {DAY_ORDER.map((day) => (
                          <SelectItem key={day} value={day}>
                            {getWeekdayLabel(day, t)}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                  <TimeSelect
                    hourWidth={96}
                    value={rule.value}
                    onChange={(value) => update(rule.id, { ...rule, value })}
                  />
                </>
              )}
              {rule.kind === 'cron' && (
                <Input
                  className="w-full font-mono"
                  value={rule.value}
                  aria-label="Cron 表达式"
                  onChange={(event) => update(rule.id, { ...rule, value: event.target.value })}
                />
              )}
              {rule.kind === 'interval' && (
                <InputGroup className="w-full">
                  <InputGroupInput
                    value={rule.value}
                    aria-label="间隔分钟"
                    onChange={(event) => update(rule.id, { ...rule, value: event.target.value })}
                  />
                  <InputGroupAddon align="inline-end">
                    <InputGroupText>{t('agent.tasks.intervalUnit')}</InputGroupText>
                  </InputGroupAddon>
                </InputGroup>
              )}
              {rule.kind === 'once' && (
                <DateTimePicker
                  value={parseScheduleDate(rule.value)}
                  granularity="minute"
                  format="yyyy-MM-dd HH:mm"
                  onChange={(date) => date && update(rule.id, { ...rule, value: date.toISOString() })}
                />
              )}
            </div>
            {rules.length > 1 ? (
              <RemoveButton
                label="删除规则"
                onClick={() => setRules((prev) => prev.filter((entry) => entry.id !== rule.id))}
              />
            ) : (
              <span />
            )}
          </Fragment>
        ))}
      </div>
      {!singleOnly && (
        <Button
          variant="ghost"
          size="sm"
          className="self-start text-muted-foreground"
          onClick={() =>
            setRules((prev) => [
              ...prev,
              { kind: 'daily', value: '18:00', weekday: '1', timeoutMinutes: '', id: newId() }
            ])
          }>
          <Plus className="size-3.5" />
          添加规则
        </Button>
      )}
      {singleOnly ? (
        <p className="text-muted-foreground text-xs">间隔和一次性任务只能有一条规则</p>
      ) : (
        <UpcomingRuns exprs={cronExprs} />
      )}
      <StoredState exprs={cronExprs} extra={singleOnly ? JSON.stringify(triggers[0]) : undefined} />
      <p className="text-[11px] text-muted-foreground">
        列表摘要：{triggers.map((trigger) => (trigger ? getTriggerSummary(trigger, t) : '无效')).join('；')}
      </p>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Variant B — alarm entries: each entry is one time + the days it repeats on
// ---------------------------------------------------------------------------

type EntryB =
  | { id: number; type: 'time'; hour: string; minute: string; days: string[] }
  | { id: number; type: 'cron'; expr: string }
type ModeB = 'times' | 'hourly' | 'interval' | 'once'

function toEntriesB(exprs: readonly string[]): EntryB[] {
  return exprs.flatMap<EntryB>((expr) => {
    const simple = parseSimple(expr)
    if (!simple) return [{ id: newId(), type: 'cron', expr }]
    return simple.hours.map((hour) => ({
      id: newId(),
      type: 'time' as const,
      hour: pad(hour),
      minute: pad(simple.minute),
      days: simple.days
    }))
  })
}

function fromEntriesB(entries: readonly EntryB[]): string[] {
  const groups = new Map<string, { minute: string; dow: string; hours: Set<number> }>()
  const crons: string[] = []
  for (const entry of entries) {
    if (entry.type === 'cron') {
      crons.push(entry.expr)
      continue
    }
    if (entry.days.length === 0) continue
    const dow = formatDow(entry.days)
    const key = `${entry.minute}|${dow}`
    const group = groups.get(key) ?? { minute: entry.minute, dow, hours: new Set<number>() }
    group.hours.add(Number(entry.hour))
    groups.set(key, group)
  }
  const merged = [...groups.values()].map(
    (group) => `${Number(group.minute)} ${[...group.hours].sort((a, b) => a - b).join(',')} * * ${group.dow}`
  )
  return [...merged, ...crons]
}

const VariantB: FC<{ exprs: readonly string[] }> = ({ exprs }) => {
  const [mode, setMode] = useState<ModeB>(exprs.length === 1 && exprs[0] === '0 * * * *' ? 'hourly' : 'times')
  const [entries, setEntries] = useState<EntryB[]>(() => toEntriesB(exprs))
  const patch = (id: number, next: Partial<EntryB>) =>
    setEntries((prev) => prev.map((entry) => (entry.id === id ? ({ ...entry, ...next } as EntryB) : entry)))
  const remove = (id: number) => setEntries((prev) => prev.filter((entry) => entry.id !== id))
  const stored = mode === 'times' ? fromEntriesB(entries) : mode === 'hourly' ? ['0 * * * *'] : []

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-3">
        <span className="font-medium text-sm">执行频率</span>
        <SegmentedControl<ModeB>
          size="sm"
          value={mode}
          onValueChange={setMode}
          options={[
            { value: 'times', label: '定时' },
            { value: 'hourly', label: '每小时' },
            { value: 'interval', label: '间隔' },
            { value: 'once', label: '一次' }
          ]}
        />
      </div>
      {mode === 'times' && (
        <>
          <div className="grid grid-cols-[auto_auto_4rem_auto] items-center justify-start gap-x-3 gap-y-2">
            {entries.map((entry) => (
              <Fragment key={entry.id}>
                {entry.type === 'time' ? (
                  <>
                    <TimePair
                      hour={entry.hour}
                      minute={entry.minute}
                      onChange={(hour, minute) => patch(entry.id, { hour, minute })}
                    />
                    <ToggleGroup
                      type="multiple"
                      variant="pills"
                      size="sm"
                      value={entry.days}
                      onValueChange={(days) =>
                        patch(entry.id, { days: DAY_ORDER.filter((day) => days.includes(day)) })
                      }>
                      {DAY_ORDER.map((day) => (
                        <ToggleGroupItem key={day} value={day} aria-label={`周${DAY_SHORT[day]}`} className="w-8 px-0">
                          {DAY_SHORT[day]}
                        </ToggleGroupItem>
                      ))}
                    </ToggleGroup>
                    <span
                      className={cn('text-xs', entry.days.length === 0 ? 'text-destructive' : 'text-muted-foreground')}>
                      {daysLabel(entry.days)}
                    </span>
                  </>
                ) : (
                  <>
                    <Input
                      className="col-span-2 w-full font-mono"
                      value={entry.expr}
                      aria-label="Cron 表达式"
                      onChange={(event) => patch(entry.id, { expr: event.target.value })}
                    />
                    <span className="text-muted-foreground text-xs">Cron</span>
                  </>
                )}
                {entries.length > 1 ? <RemoveButton label="删除这条规则" onClick={() => remove(entry.id)} /> : <span />}
              </Fragment>
            ))}
          </div>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              onClick={() => {
                const last = [...entries].reverse().find((entry) => entry.type === 'time')
                setEntries((prev) => [
                  ...prev,
                  {
                    id: newId(),
                    type: 'time',
                    hour: '18',
                    minute: '00',
                    days: last?.type === 'time' ? last.days : [...DAY_ORDER]
                  }
                ])
              }}>
              <Plus className="size-3.5" />
              添加时间
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              onClick={() => setEntries((prev) => [...prev, { id: newId(), type: 'cron', expr: '0 9 1 * *' }])}>
              <Plus className="size-3.5" />
              Cron 表达式
            </Button>
          </div>
          <UpcomingRuns exprs={stored} />
        </>
      )}
      {mode === 'hourly' && <p className="text-muted-foreground text-xs">每小时整点运行</p>}
      {mode === 'interval' && (
        <InputGroup className="w-40">
          <InputGroupInput defaultValue="60" aria-label="间隔分钟" />
          <InputGroupAddon align="inline-end">
            <InputGroupText>分钟</InputGroupText>
          </InputGroupAddon>
        </InputGroup>
      )}
      {mode === 'once' && <DateTimePicker granularity="minute" format="yyyy-MM-dd HH:mm" onChange={() => {}} />}
      <StoredState exprs={stored} extra={mode === 'interval' || mode === 'once' ? `单条 ${mode}` : undefined} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Variant C — day groups: pick the days once, then any number of time chips
// ---------------------------------------------------------------------------

type DaysC = 'daily' | 'weekdays' | 'weekends' | 'weekly' | 'hourly' | 'cron' | 'interval' | 'once'
type GroupC = { id: number; days: DaysC; weekday: string; times: string[]; expr: string }
const DAYS_C_LABEL: Record<DaysC, string> = {
  daily: '每天',
  weekdays: '工作日',
  weekends: '周末',
  weekly: '每周',
  hourly: '每小时',
  cron: 'Cron 表达式',
  interval: '间隔',
  once: '一次'
}
const TIME_DAYS: DaysC[] = ['daily', 'weekdays', 'weekends', 'weekly']

function toGroupsC(exprs: readonly string[]): GroupC[] {
  const groups: GroupC[] = []
  for (const expr of exprs) {
    if (expr.trim() === '0 * * * *') {
      groups.push({ id: newId(), days: 'hourly', weekday: '1', times: [], expr: '' })
      continue
    }
    const simple = parseSimple(expr)
    const days: DaysC | null = !simple
      ? null
      : simple.days.length === 7
        ? 'daily'
        : sameDays(simple.days, WEEKDAYS)
          ? 'weekdays'
          : sameDays(simple.days, WEEKEND)
            ? 'weekends'
            : simple.days.length === 1
              ? 'weekly'
              : null
    if (!simple || !days) {
      groups.push({ id: newId(), days: 'cron', weekday: '1', times: [], expr })
      continue
    }
    const weekday = days === 'weekly' ? simple.days[0] : '1'
    const times = simple.hours.map((hour) => `${pad(hour)}:${pad(simple.minute)}`)
    const existing = groups.find((group) => group.days === days && group.weekday === weekday)
    if (existing) existing.times = [...new Set([...existing.times, ...times])].sort()
    else groups.push({ id: newId(), days, weekday, times: times.sort(), expr: '' })
  }
  return groups
}

function fromGroupsC(groups: readonly GroupC[]): string[] {
  return groups.flatMap((group) => {
    if (group.days === 'hourly') return ['0 * * * *']
    if (group.days === 'cron') return group.expr.trim() ? [group.expr.trim()] : []
    if (!TIME_DAYS.includes(group.days)) return []
    const dow = { daily: '*', weekdays: '1-5', weekends: '0,6', weekly: group.weekday }[group.days as string]
    const byMinute = new Map<number, number[]>()
    for (const time of group.times) {
      const [hour, minute] = time.split(':').map(Number)
      byMinute.set(minute, [...(byMinute.get(minute) ?? []), hour])
    }
    return [...byMinute].map(([minute, hours]) => `${minute} ${hours.sort((a, b) => a - b).join(',')} * * ${dow}`)
  })
}

const AddTimeChip: FC<{ onAdd: (time: string) => void }> = ({ onAdd }) => {
  const [open, setOpen] = useState(false)
  const [hour, setHour] = useState('18')
  const [minute, setMinute] = useState('00')
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex h-7 items-center gap-1 rounded-full border border-border border-dashed px-2.5 text-muted-foreground text-xs hover:text-foreground">
          <Plus className="size-3" />
          时间
        </button>
      </PopoverTrigger>
      <PopoverContent className="flex w-auto items-center gap-2 p-2">
        <TimePair
          hour={hour}
          minute={minute}
          onChange={(h, m) => {
            setHour(h)
            setMinute(m)
          }}
        />
        <Button
          size="sm"
          onClick={() => {
            onAdd(`${hour}:${minute}`)
            setOpen(false)
          }}>
          添加
        </Button>
      </PopoverContent>
    </Popover>
  )
}

const VariantC: FC<{ exprs: readonly string[] }> = ({ exprs }) => {
  const { t } = useTranslation()
  const [groups, setGroups] = useState<GroupC[]>(() => toGroupsC(exprs))
  const patch = (id: number, next: Partial<GroupC>) =>
    setGroups((prev) => prev.map((group) => (group.id === id ? { ...group, ...next } : group)))
  const stored = fromGroupsC(groups)
  const single = groups.length === 1 && (groups[0].days === 'interval' || groups[0].days === 'once')

  return (
    <div className="flex flex-col gap-2">
      <span className="font-medium text-sm">执行频率</span>
      {groups.map((group) => (
        <div key={group.id} className="flex flex-col gap-2 rounded-lg border border-border/60 p-2.5">
          <div className="flex items-center gap-2">
            <Select value={group.days} onValueChange={(days) => patch(group.id, { days: days as DaysC })}>
              <SelectTrigger aria-label="日期" className="w-32">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {(Object.keys(DAYS_C_LABEL) as DaysC[])
                    .filter((days) => groups.length === 1 || (days !== 'interval' && days !== 'once'))
                    .map((days) => (
                      <SelectItem key={days} value={days}>
                        {DAYS_C_LABEL[days]}
                      </SelectItem>
                    ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            {group.days === 'weekly' && (
              <Select value={group.weekday} onValueChange={(weekday) => patch(group.id, { weekday })}>
                <SelectTrigger aria-label="星期">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {DAY_ORDER.map((day) => (
                      <SelectItem key={day} value={day}>
                        {getWeekdayLabel(day, t)}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            )}
            <span className="flex-1" />
            {groups.length > 1 && (
              <RemoveButton
                label="删除这组"
                onClick={() => setGroups((prev) => prev.filter((g) => g.id !== group.id))}
              />
            )}
          </div>
          {TIME_DAYS.includes(group.days) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {group.times.map((time) => (
                <span
                  key={time}
                  className="inline-flex h-7 items-center gap-0.5 rounded-full bg-foreground/[0.07] pr-1 pl-2.5 font-medium text-xs tabular-nums">
                  {time}
                  <button
                    type="button"
                    aria-label={`删除 ${time}`}
                    className="rounded-full p-0.5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
                    onClick={() => patch(group.id, { times: group.times.filter((entry) => entry !== time) })}>
                    <X className="size-3" />
                  </button>
                </span>
              ))}
              <AddTimeChip onAdd={(time) => patch(group.id, { times: [...new Set([...group.times, time])].sort() })} />
            </div>
          )}
          {group.days === 'cron' && (
            <Input
              className="w-56 font-mono"
              value={group.expr}
              aria-label="Cron 表达式"
              onChange={(event) => patch(group.id, { expr: event.target.value })}
            />
          )}
          {group.days === 'hourly' && <p className="text-muted-foreground text-xs">每小时整点运行</p>}
          {group.days === 'interval' && (
            <InputGroup className="w-40">
              <InputGroupInput defaultValue="60" aria-label="间隔分钟" />
              <InputGroupAddon align="inline-end">
                <InputGroupText>分钟</InputGroupText>
              </InputGroupAddon>
            </InputGroup>
          )}
          {group.days === 'once' && (
            <DateTimePicker granularity="minute" format="yyyy-MM-dd HH:mm" onChange={() => {}} />
          )}
        </div>
      ))}
      {!single && (
        <Button
          variant="ghost"
          size="sm"
          className="self-start text-muted-foreground"
          onClick={() =>
            setGroups((prev) => [...prev, { id: newId(), days: 'weekends', weekday: '6', times: ['11:00'], expr: '' }])
          }>
          <Plus className="size-3.5" />
          添加其他日期
        </Button>
      )}
      {!single && <UpcomingRuns exprs={stored} />}
      <StoredState exprs={stored} extra={single ? `单条 ${groups[0].days}` : undefined} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

export const MultiRuleSchedulePrototype: FC<{
  variant: Exclude<MultiRuleProtoVariant, 'baseline'>
  TimeSelect: TimeSelectComponent
}> = ({ variant, TimeSelect }) => {
  const sample = useSample()
  const exprs = SAMPLES.find((s) => s.key === sample)!.exprs
  const key = `${variant}-${sample}`
  if (variant === 'A') return <VariantA key={key} exprs={exprs} TimeSelect={TimeSelect} />
  if (variant === 'B') return <VariantB key={key} exprs={exprs} />
  return <VariantC key={key} exprs={exprs} />
}
