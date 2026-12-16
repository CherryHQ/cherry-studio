import { AlertCircle, ArrowUpRight, Pause, Play, Radio, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { McpEventSubscriptionSummary } from '@shared/types/mcpEvents'

const logger = loggerService.withContext('McpEventTriggerDetailView')
const CIRCUIT_BREAKER_LIMIT = 15

const STATUS_LABEL_KEYS: Record<McpEventSubscriptionSummary['status'], string> = {
  active: 'settings.mcp.events.status.active',
  paused: 'settings.mcp.events.status.paused',
  circuit_open: 'settings.mcp.events.status.circuit_open',
  error: 'settings.mcp.events.status.error',
  completed: 'settings.mcp.events.status.completed'
}

const LIFECYCLE_LABEL_KEYS: Record<McpEventSubscriptionSummary['lifecycle'], string> = {
  once: 'settings.mcp.events.detail.lifecycle_once',
  ttl: 'settings.mcp.events.detail.lifecycle_ttl',
  manual: 'settings.mcp.events.detail.lifecycle_manual',
  persistent: 'settings.mcp.events.detail.lifecycle_persistent'
}

function formatDateTime(ms: number | null, fallback: string): string {
  if (!ms) return fallback
  return new Date(ms).toLocaleString(undefined, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  })
}

export interface McpEventTriggerDetailViewProps {
  subscription: McpEventSubscriptionSummary
  agentName?: string
  onOpenSession?: (sessionId: string) => void
  onDeleted?: (subscriptionId: string) => void
}

/** Right-hand detail surface for an MCP Event subscription selected from the Automations sidebar. */
export function McpEventTriggerDetailView({
  subscription,
  agentName,
  onOpenSession,
  onDeleted
}: McpEventTriggerDetailViewProps) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)

  const runAction = async (work: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await work()
    } catch (error) {
      logger.warn('Failed to update MCP event subscription', error as Error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="h-full min-h-0 overflow-y-auto p-6" data-testid={`mcp-event-trigger-detail-${subscription.id}`}>
      <div className="mx-auto max-w-3xl space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border-subtle bg-card p-4">
          <div className="flex min-w-0 items-start gap-2.5">
            <Radio aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-primary" />
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate text-sm font-medium text-foreground">
                  {subscription.serverName} · {subscription.eventName}
                </h2>
                <Badge
                  variant={
                    subscription.status === 'circuit_open' || subscription.status === 'error'
                      ? 'destructive'
                      : 'secondary'
                  }>
                  {t(STATUS_LABEL_KEYS[subscription.status])}
                </Badge>
              </div>
              <p className="font-mono text-xs text-muted-foreground">{subscription.id}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {subscription.sessionId && onOpenSession && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => onOpenSession(subscription.sessionId!)}>
                {t('settings.mcp.events.open_session')}
                <ArrowUpRight aria-hidden="true" className="ml-1 size-3.5" />
              </Button>
            )}
            {subscription.status === 'active' ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void runAction(() =>
                    ipcApi.request('mcp.events.pause_subscription', { subscriptionId: subscription.id })
                  )
                }>
                <Pause aria-hidden="true" className="mr-1.5 size-3.5" />
                {t('settings.mcp.events.pause')}
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={busy}
                onClick={() =>
                  void runAction(() =>
                    ipcApi.request('mcp.events.resume_subscription', { subscriptionId: subscription.id })
                  )
                }>
                <Play aria-hidden="true" className="mr-1.5 size-3.5" />
                {t('settings.mcp.events.resume')}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void runAction(async () => {
                  const deleted = await ipcApi.request('mcp.events.delete_subscription', {
                    subscriptionId: subscription.id
                  })
                  if (deleted) onDeleted?.(subscription.id)
                })
              }>
              <Trash2 aria-hidden="true" className="mr-1.5 size-3.5" />
              {t('common.delete')}
            </Button>
          </div>
        </div>

        {(subscription.lastError || subscription.status === 'circuit_open') && (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 rounded-lg border border-error-border bg-error-subtle p-3 text-xs text-error-subtle-foreground">
            <div className="flex min-w-0 items-center gap-2">
              <AlertCircle aria-hidden="true" className="size-4 shrink-0" />
              <span className="break-words">
                {subscription.lastError ?? t('settings.mcp.events.status.circuit_open')}
              </span>
            </div>
            {subscription.status !== 'active' && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void runAction(() =>
                    ipcApi.request('mcp.events.resume_subscription', { subscriptionId: subscription.id })
                  )
                }>
                {t('settings.mcp.events.resume')}
              </Button>
            )}
          </div>
        )}

        <dl className="grid grid-cols-1 gap-3 rounded-lg border border-border-subtle bg-card p-4 text-xs sm:grid-cols-2">
          <div className="space-y-0.5">
            <dt className="text-muted-foreground">{t('settings.mcp.events.detail.scope')}</dt>
            <dd className="font-medium text-foreground">
              {subscription.scope === 'session'
                ? t('settings.mcp.events.detail.scope_session')
                : t('settings.mcp.events.detail.scope_agent')}
            </dd>
          </div>
          <div className="space-y-0.5">
            <dt className="text-muted-foreground">{t('settings.mcp.events.detail.agent')}</dt>
            <dd className="truncate font-medium text-foreground">{agentName ?? subscription.agentId}</dd>
          </div>
          <div className="space-y-0.5">
            <dt className="text-muted-foreground">{t('settings.mcp.events.detail.delivery')}</dt>
            <dd className="font-medium text-foreground">
              {subscription.deliveryMode === 'push'
                ? t('settings.mcp.events.detail.delivery_push')
                : t('settings.mcp.events.detail.delivery_poll')}
            </dd>
          </div>
          <div className="space-y-0.5">
            <dt className="text-muted-foreground">{t('settings.mcp.events.detail.lifecycle')}</dt>
            <dd className="font-medium text-foreground">{t(LIFECYCLE_LABEL_KEYS[subscription.lifecycle])}</dd>
          </div>
          <div className="space-y-0.5">
            <dt className="text-muted-foreground">{t('settings.mcp.events.detail.permission')}</dt>
            <dd className="font-medium text-foreground">
              {subscription.permissionProfile === 'elevated'
                ? t('settings.mcp.events.detail.permission_elevated')
                : t('settings.mcp.events.detail.permission_readonly')}
            </dd>
          </div>
          <div className="space-y-0.5">
            <dt className="text-muted-foreground">{t('settings.mcp.events.detail.debounce')}</dt>
            <dd className="font-medium text-foreground">{(subscription.debounceMs / 1000).toFixed(1)}s</dd>
          </div>
          <div className="space-y-0.5">
            <dt className="text-muted-foreground">{t('settings.mcp.events.detail.auto_fires')}</dt>
            <dd className="font-medium text-foreground">
              {subscription.consecutiveAutoFires} / {CIRCUIT_BREAKER_LIMIT}
            </dd>
          </div>
          <div className="space-y-0.5">
            <dt className="text-muted-foreground">{t('settings.mcp.events.detail.last_fired')}</dt>
            <dd className="font-medium text-foreground">
              {formatDateTime(subscription.lastFiredAt, t('settings.mcp.events.detail.never'))}
            </dd>
          </div>
          {subscription.expiresAt && (
            <div className="space-y-0.5">
              <dt className="text-muted-foreground">{t('settings.mcp.events.detail.expires_at')}</dt>
              <dd className="font-medium text-foreground">{formatDateTime(subscription.expiresAt, '-')}</dd>
            </div>
          )}
        </dl>

        <div className="space-y-1.5 rounded-lg border border-border-subtle bg-card p-4 text-xs">
          <div className="font-medium text-muted-foreground">{t('settings.mcp.events.detail.instruction')}</div>
          <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
            {subscription.instruction}
          </p>
        </div>
      </div>
    </div>
  )
}
