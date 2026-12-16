import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import type { McpEventSubscriptionSummary } from '@shared/types/mcpEvents'

const logger = loggerService.withContext('McpEventTriggersPanel')
const CIRCUIT_BREAKER_LIMIT = 15

const STATUS_LABEL_KEYS: Record<McpEventSubscriptionSummary['status'], string> = {
  active: 'settings.mcp.events.status.active',
  paused: 'settings.mcp.events.status.paused',
  circuit_open: 'settings.mcp.events.status.circuit_open',
  error: 'settings.mcp.events.status.error',
  completed: 'settings.mcp.events.status.completed'
}

export interface McpEventTriggersPanelProps {
  selectedSubscriptionId?: string | null
  agentNames?: ReadonlyMap<string, string>
  onSelect?: (subscription: McpEventSubscriptionSummary) => void
  onDeleted?: (subscriptionId: string) => void
  onSubscriptionUpdated?: (subscription: McpEventSubscriptionSummary) => void
}

/**
 * Automations sidebar list for SEP-3415 MCP Event triggers: matches ScheduledTaskSidebar
 * selection styling, shows health & fire counter, and provides Pause/Resume/Delete + Kill Switch.
 */
export function McpEventTriggersPanel({
  selectedSubscriptionId,
  agentNames,
  onSelect,
  onDeleted,
  onSubscriptionUpdated
}: McpEventTriggersPanelProps = {}) {
  const { t } = useTranslation()
  const [subscriptions, setSubscriptions] = useState<McpEventSubscriptionSummary[]>([])
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let mounted = true
    void ipcApi
      .request('mcp.events.list_subscriptions', {})
      .then((list) => {
        if (mounted && Array.isArray(list)) {
          setSubscriptions(list.filter((item) => item.status !== 'completed'))
        }
      })
      .catch((error) => logger.warn('Failed to load MCP event triggers', error as Error))
    return () => {
      mounted = false
    }
  }, [])

  useIpcOn('mcp.events.subscription_updated', (updated) => {
    setSubscriptions((prev) => {
      const rest = prev.filter((item) => item.id !== updated.id)
      return updated.status === 'completed' ? rest : [updated, ...rest]
    })
    if (updated.status === 'completed') onDeleted?.(updated.id)
    else onSubscriptionUpdated?.(updated)
  })

  if (subscriptions.length === 0) return null

  const activeCount = subscriptions.filter((sub) => sub.status === 'active').length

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
    <div className="mt-2 border-t border-border-subtle pt-2" data-testid="mcp-event-triggers-panel">
      <div className="mb-1.5 flex items-center justify-between px-2">
        <span className="text-xs font-medium text-muted-foreground">{t('settings.mcp.events.title')}</span>
        {activeCount > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void runAction(() => ipcApi.request('mcp.events.kill_all'))}>
            {t('settings.mcp.events.kill_all')}
          </Button>
        )}
      </div>
      <div className="space-y-1">
        {subscriptions.map((sub) => {
          const selected = selectedSubscriptionId === sub.id
          const agentLabel = agentNames?.get(sub.agentId) ?? sub.agentId
          return (
            <div
              key={sub.id}
              className={cn(
                'space-y-1 rounded-lg px-2 py-1.5 text-xs transition-[color,background-color]',
                selected
                  ? 'bg-resource-list-row-selected text-resource-list-row-selected-foreground'
                  : 'hover:bg-resource-list-row-hover'
              )}>
              <div className="flex items-start justify-between gap-1.5">
                <button
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onSelect?.(sub)}
                  className="min-w-0 flex-1 cursor-pointer border-none bg-transparent p-0 text-left">
                  <div className={cn('truncate text-[13px] leading-5', selected ? 'font-medium' : 'font-normal')}>
                    {sub.serverName} · {sub.eventName}
                  </div>
                  <div className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                    <span className="truncate">{agentLabel}</span>
                    <span aria-hidden="true" className="shrink-0">
                      ·
                    </span>
                    <span className="shrink-0">{sub.deliveryMode}</span>
                    <span aria-hidden="true" className="shrink-0">
                      ·
                    </span>
                    <span className="shrink-0">
                      {sub.consecutiveAutoFires}/{CIRCUIT_BREAKER_LIMIT}
                    </span>
                  </div>
                </button>
                <Badge
                  variant={sub.status === 'circuit_open' || sub.status === 'error' ? 'destructive' : 'secondary'}
                  className="mt-0.5 shrink-0">
                  {t(STATUS_LABEL_KEYS[sub.status])}
                </Badge>
              </div>
              {sub.lastError && <p className="truncate text-destructive">{sub.lastError}</p>}
              <div className="flex items-center gap-1.5">
                {sub.status === 'active' ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      void runAction(() => ipcApi.request('mcp.events.pause_subscription', { subscriptionId: sub.id }))
                    }>
                    {t('settings.mcp.events.pause')}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      void runAction(() => ipcApi.request('mcp.events.resume_subscription', { subscriptionId: sub.id }))
                    }>
                    {t('settings.mcp.events.resume')}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    void runAction(async () => {
                      const deleted = await ipcApi.request('mcp.events.delete_subscription', {
                        subscriptionId: sub.id
                      })
                      if (deleted) {
                        setSubscriptions((prev) => prev.filter((item) => item.id !== sub.id))
                        onDeleted?.(sub.id)
                      }
                    })
                  }>
                  {t('common.delete')}
                </Button>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
