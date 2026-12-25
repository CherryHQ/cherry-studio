import { CalendarCheck, CalendarDays, CalendarRange, Clock, Repeat, Timer, TimerReset } from 'lucide-react'

import { triggerToFormState } from '@renderer/components/ScheduledTask/scheduleForm'
import type { TimeTrigger } from '@shared/data/api/schemas/jobs'

const scheduleIcons = {
  hourly: Clock,
  daily: CalendarDays,
  weekdays: CalendarCheck,
  weekly: CalendarRange,
  interval: TimerReset,
  once: Timer,
  cron: Repeat
}

export function ScheduledTaskIcon({ trigger }: { trigger: TimeTrigger }) {
  const Icon = scheduleIcons[triggerToFormState(trigger).kind]
  return (
    <span aria-hidden className="grid size-8.5 shrink-0 place-items-center rounded-lg bg-muted">
      <Icon className="size-4.5 text-muted-foreground" />
    </span>
  )
}
