import type { TFunction } from 'i18next'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import type { TimeTrigger } from '@shared/data/api/schemas/jobs'

import { getTriggerSummary } from './scheduleForm'

/** The calendar day an instant falls on in the system time zone. */
export const localDay = (iso: string) =>
  Temporal.Instant.from(iso).toZonedDateTimeISO(Temporal.Now.timeZoneId()).toPlainDate()

const dayOffset = (iso: string) => Temporal.Now.plainDateISO().until(localDay(iso)).days

export function createScheduledTaskFormat(t: TFunction, language: string | undefined) {
  // Format through Date: Temporal's toLocaleString drops patterns such as "12月22日" on Node 26, where tests run.
  const clock = (iso: string) =>
    new Date(iso).toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit', hour12: false })

  const dateTime = (iso: string) =>
    new Date(iso).toLocaleString(language, {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    })

  return {
    clock,
    dateTime,

    dateTimeWithZone(iso: string): string {
      // Some locales place an inline zone name mid-date ("10/16 GMT+8 21:00"); append it instead.
      const zone = new Intl.DateTimeFormat(language, { timeZoneName: 'short' })
        .formatToParts(Date.parse(iso))
        .find((part) => part.type === 'timeZoneName')?.value
      return zone ? `${dateTime(iso)} (${zone})` : dateTime(iso)
    },

    /** "Today 09:00", "Tomorrow 09:00" or a short date, for upcoming and next runs. */
    runWhen(iso: string): string {
      const offset = dayOffset(iso)
      if (offset === 0) return t('scheduledTasks.when.today', { time: clock(iso) })
      if (offset === 1) return t('scheduledTasks.when.tomorrow', { time: clock(iso) })
      if (offset === -1) return t('scheduledTasks.when.yesterday', { time: clock(iso) })
      return dateTime(iso)
    },

    day(iso: string): { label: string; shortDate?: string } {
      const offset = dayOffset(iso)
      const date = new Date(iso)
      if (offset === 0 || offset === -1) {
        return {
          label: t(offset === 0 ? 'scheduledTasks.day.today' : 'scheduledTasks.day.yesterday'),
          shortDate: date.toLocaleDateString(language, { month: 'short', day: 'numeric' })
        }
      }
      return { label: date.toLocaleDateString(language, { month: 'long', day: 'numeric', weekday: 'short' }) }
    },

    triggerSummary: (trigger: TimeTrigger) => getTriggerSummary(trigger, t, language)
  }
}

export type ScheduledTaskFormat = ReturnType<typeof createScheduledTaskFormat>

/** Scheduled task dates and schedules in the interface language, not the operating system's. */
export function useScheduledTaskFormat(): ScheduledTaskFormat {
  const { t, i18n } = useTranslation()
  const language = i18n.resolvedLanguage
  return useMemo(() => createScheduledTaskFormat(t, language), [t, language])
}
