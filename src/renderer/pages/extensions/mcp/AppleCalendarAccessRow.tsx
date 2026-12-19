import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'
import useSWRMutation from 'swr/mutation'

import { Button } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { CALENDAR_ACCESS_KEY } from '@renderer/hooks/useRequestCalendarAccessOnEnable'
import { ipcApi } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import type { CalendarAccessStatus } from '@shared/ipc/schemas/system'

const logger = loggerService.withContext('AppleCalendarAccessRow')

const STATUS_VIEW = {
  'not-determined': {
    label: 'settings.mcp.calendar_access.status.not_determined',
    hint: 'settings.mcp.calendar_access.hint.not_determined',
    tone: 'bg-muted text-muted-foreground',
    action: 'grant'
  },
  'full-access': {
    label: 'settings.mcp.calendar_access.status.full_access',
    hint: 'settings.mcp.calendar_access.hint.full_access',
    tone: 'border border-success-border bg-success-subtle text-success-subtle-foreground',
    action: null
  },
  denied: {
    label: 'settings.mcp.calendar_access.status.denied',
    hint: 'settings.mcp.calendar_access.hint.denied',
    tone: 'border border-error-border bg-error-subtle text-error-subtle-foreground',
    action: 'open_settings'
  },
  'write-only': {
    label: 'settings.mcp.calendar_access.status.write_only',
    hint: 'settings.mcp.calendar_access.hint.write_only',
    tone: 'border border-warning-border bg-warning-subtle text-warning-subtle-foreground',
    action: 'open_settings'
  },
  restricted: {
    label: 'settings.mcp.calendar_access.status.restricted',
    hint: 'settings.mcp.calendar_access.hint.restricted',
    tone: 'bg-muted text-muted-foreground',
    action: null
  }
} as const satisfies Record<CalendarAccessStatus, { label: string; hint: string; tone: string; action: string | null }>

/** Calendar access for the Apple Calendar server; rereads when the window regains focus. */
export function AppleCalendarAccessRow() {
  const { t } = useTranslation()
  const titleId = useId()
  const { data: status } = useSWR(CALENDAR_ACCESS_KEY, () => ipcApi.request(CALENDAR_ACCESS_KEY), {
    revalidateOnFocus: true,
    focusThrottleInterval: 0,
    dedupingInterval: 0,
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
    onError: (cause) => logger.warn('Calendar access query failed', cause)
  })
  const { trigger, isMutating } = useSWRMutation(
    CALENDAR_ACCESS_KEY,
    () => ipcApi.request('system.mac.request_calendar_access'),
    {
      populateCache: true,
      revalidate: false,
      throwOnError: false,
      onError: (cause) => logger.warn('Calendar access request failed', cause)
    }
  )

  if (!status) return null
  const view = STATUS_VIEW[status]

  return (
    <div
      role="group"
      aria-labelledby={titleId}
      className="flex min-w-0 flex-row items-center justify-between gap-4 rounded-md border border-border px-3 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-sm">
          <span id={titleId}>{t('settings.mcp.calendar_access.title')}</span>
          <span
            className={cn('inline-flex h-4.5 items-center rounded-[9px] px-1.5 text-[11px] leading-4.5', view.tone)}>
            {t(view.label)}
          </span>
        </div>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">{t(view.hint)}</p>
      </div>
      {view.action === 'grant' && (
        <Button type="button" className="min-h-8 shrink-0" disabled={isMutating} onClick={() => void trigger()}>
          {t('settings.mcp.calendar_access.grant')}
        </Button>
      )}
      {view.action === 'open_settings' && (
        <Button
          type="button"
          variant="outline"
          className="min-h-8 shrink-0"
          onClick={() =>
            void ipcApi
              .request('system.mac.open_calendar_settings')
              .catch((error) => logger.warn('Failed to open calendar settings', error as Error))
          }>
          {t('settings.mcp.calendar_access.open_settings')}
        </Button>
      )}
    </div>
  )
}
