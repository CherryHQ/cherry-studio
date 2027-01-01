import { useRef } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  ScrollArea
} from '@cherrystudio/ui'
import { useDataChange, useQuery } from '@data/hooks/useDataApi'
import type { RedactionAuditStatus, RedactionDegradedReason } from '@shared/data/types/redaction'

import { RequestRoute } from './RedactionIndicators'
import { RedactionValueRow } from './RedactionValueRow'

export interface RequestDetailDialogProps {
  requestId: string | null
  onOpenChange: (open: boolean) => void
}

export const auditTimestamp = new Intl.DateTimeFormat(undefined, {
  timeZone: 'UTC',
  hourCycle: 'h23',
  dateStyle: 'medium',
  timeStyle: 'long'
})

const statusLabels = {
  redacted: 'settings.redaction.overview.stat_redacted',
  clean: 'settings.redaction.audit.clean',
  degraded: 'settings.redaction.audit.degraded_badge',
  bypassed: 'settings.redaction.audit.bypassed'
} as const satisfies Record<RedactionAuditStatus, string>

const reasonLabels = {
  entries_unavailable: 'settings.redaction.audit.reason.entries_unavailable',
  match_limit: 'settings.redaction.audit.reason.match_limit',
  model_failed: 'settings.redaction.audit.reason.model_failed',
  model_timeout: 'settings.redaction.audit.reason.model_timeout',
  regex_timeout: 'settings.redaction.audit.reason.regex_timeout',
  scan_failed: 'settings.redaction.audit.reason.scan_failed',
  scan_timeout: 'settings.redaction.audit.reason.scan_timeout'
} as const satisfies Record<RedactionDegradedReason, string>

export function RequestDetailDialog({ requestId, onOpenChange }: RequestDetailDialogProps) {
  const { t } = useTranslation()
  const opener = useRef<Element | null>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const { data, isLoading, error, refetch } = useQuery('/redaction/requests/:id', {
    params: { id: requestId ?? '' },
    enabled: Boolean(requestId),
    swrOptions: { keepPreviousData: false, dedupingInterval: 0 }
  })
  useDataChange('/redaction/requests', () => {
    if (requestId) void refetch()
  })
  const request = error ? undefined : data?.request

  return (
    <Dialog open={requestId !== null} onOpenChange={onOpenChange}>
      <DialogContent
        size="lg"
        motion="fade-scale"
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
        onOpenAutoFocus={(event) => {
          // The first action can reveal plaintext. Start keyboard users at the request summary.
          event.preventDefault()
          opener.current = document.activeElement
          title.current?.focus()
        }}
        onCloseAutoFocus={(event) => {
          if (opener.current instanceof HTMLElement && opener.current.isConnected) {
            event.preventDefault()
            opener.current.focus({ preventScroll: true })
          }
        }}
        closeLabel={t('common.close')}>
        <DialogHeader>
          <DialogTitle ref={title} tabIndex={-1} className="flex flex-wrap items-center gap-2">
            {t('settings.redaction.audit.detail_title')}
            {request && (
              <Badge variant={request.status === 'degraded' ? 'warning' : 'default'}>
                {t(statusLabels[request.status])}
              </Badge>
            )}
          </DialogTitle>
          <DialogDescription className="text-xs tabular-nums">
            {request
              ? auditTimestamp.format(request.createdAt)
              : isLoading
                ? t('settings.redaction.audit.detail_loading')
                : t('settings.redaction.audit.load_failed')}
          </DialogDescription>
        </DialogHeader>
        {!request && !isLoading && (
          <Button variant="outline" size="sm" className="justify-self-start" onClick={() => void refetch()}>
            {t('common.retry')}
          </Button>
        )}
        {request && data && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-background-subtle px-3 py-2.5">
              <RequestRoute request={request} />
              <span className="text-xs tabular-nums">
                {t('settings.redaction.audit.detail_counts', {
                  redacted: request.redactedCount,
                  restored: request.restoredCount,
                  unrestored: request.unrestoredCount
                })}
              </span>
            </div>
            {request.degradedReason && (
              <div className="rounded-lg border border-warning-border bg-warning-subtle px-3 py-2 text-xs wrap-anywhere text-warning-subtle-foreground">
                {t(reasonLabels[request.degradedReason])}
              </div>
            )}
            <ScrollArea className="max-h-[55dvh] min-h-0" contentProps={{ className: 'pr-1' }}>
              <div className="divide-y divide-border-subtle">
                {data.hits.length === 0
                  ? request.status === 'clean' && (
                      <div className="py-5 text-center text-xs text-muted-foreground">
                        {t('settings.redaction.audit.no_hits')}
                      </div>
                    )
                  : data.hits.map((hit) => <RedactionValueRow key={hit.id} item={hit} />)}
              </div>
            </ScrollArea>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
