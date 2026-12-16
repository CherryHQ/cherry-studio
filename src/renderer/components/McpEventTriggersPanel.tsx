import { ChevronDown, ChevronRight } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button } from '@cherrystudio/ui'
import { useDataChange, useQuery } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import type { McpEventCatalogItem, McpEventSubscriptionSummary } from '@shared/types/mcpEvents'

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
  const { data: rawSubscriptions, refetch: refetchSubscriptions } = useQuery('/mcp-event-subscriptions', {
    query: {}
  })
  useDataChange('/mcp-event-subscriptions', () => void refetchSubscriptions())

  const subscriptions = useMemo(
    () => (Array.isArray(rawSubscriptions) ? rawSubscriptions.filter((item) => item.status !== 'completed') : []),
    [rawSubscriptions]
  )
  const [catalog, setCatalog] = useState<McpEventCatalogItem[]>([])
  const [catalogOpen, setCatalogOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const prevSubscriptionsRef = useRef<Map<string, McpEventSubscriptionSummary>>(new Map())

  useEffect(() => {
    const prevMap = prevSubscriptionsRef.current
    const nextMap = new Map<string, McpEventSubscriptionSummary>()
    for (const sub of subscriptions) {
      nextMap.set(sub.id, sub)
      const prev = prevMap.get(sub.id)
      if (
        prev &&
        (prev.updatedAt !== sub.updatedAt ||
          prev.status !== sub.status ||
          prev.deliveryMode !== sub.deliveryMode ||
          prev.consecutiveAutoFires !== sub.consecutiveAutoFires ||
          prev.lastError !== sub.lastError)
      ) {
        onSubscriptionUpdated?.(sub)
      }
    }
    for (const prevId of prevMap.keys()) {
      if (!nextMap.has(prevId)) {
        onDeleted?.(prevId)
      }
    }
    prevSubscriptionsRef.current = nextMap
  }, [onDeleted, onSubscriptionUpdated, subscriptions])

  useEffect(() => {
    let mounted = true
    void ipcApi
      .request('mcp.events.list_catalog', {})
      .then((items) => {
        if (mounted && Array.isArray(items)) {
          setCatalog(items)
        }
      })
      .catch((error) => logger.debug('Failed to load MCP event catalog', error as Error))
    return () => {
      mounted = false
    }
  }, [])

  useIpcOn('mcp.catalog.changed', (event) => {
    if (event.kind !== 'events') return
    void ipcApi
      .request('mcp.events.list_catalog', {})
      .then((items) => {
        if (Array.isArray(items)) setCatalog(items)
      })
      .catch((error) => logger.debug('Failed to refresh MCP event catalog', error as Error))
  })

  if (subscriptions.length === 0 && catalog.length === 0) return null

  const activeCount = subscriptions.filter((sub) => sub.status === 'active').length

  const runAction = async (work: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await work()
      void refetchSubscriptions()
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
                        prevSubscriptionsRef.current.delete(sub.id)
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
      {catalog.length > 0 && (
        <div className="mt-2 border-t border-border-subtle pt-1.5" data-testid="mcp-event-catalog-section">
          <button
            type="button"
            aria-expanded={catalogOpen}
            onClick={() => setCatalogOpen((prev) => !prev)}
            className="flex w-full cursor-pointer items-center justify-between gap-1.5 border-none bg-transparent px-2 py-1 text-left text-xs font-medium text-muted-foreground hover:text-foreground">
            <span className="inline-flex items-center gap-1">
              {catalogOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              {t('settings.mcp.events.catalog_title')}
            </span>
            <span className="tabular-nums">{catalog.length}</span>
          </button>
          {catalogOpen && (
            <ul className="mt-1 space-y-1 px-2">
              {catalog.map((item) => (
                <li
                  key={`${item.serverId}\0${item.name}`}
                  className="flex items-center justify-between gap-1.5 py-0.5 text-xs">
                  <span className="min-w-0 flex-1 truncate" title={item.description || item.name}>
                    {item.serverName} · {item.name}
                  </span>
                  <Badge variant={item.supported ? 'secondary' : 'outline'} className="shrink-0 text-[10px]">
                    {item.supported ? (item.preferredMode ?? 'push') : t('settings.mcp.events.unsupported')}
                  </Badge>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
