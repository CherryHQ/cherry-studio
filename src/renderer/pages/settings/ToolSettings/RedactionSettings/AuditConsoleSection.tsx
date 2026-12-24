import { ArrowRight, ChevronRight, Eye, EyeOff, Radio, Search, ShieldPlus } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Input,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cherrystudio/ui'
import { useQuery } from '@data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type {
  RedactionAuditRecord,
  RedactionDistinctValueItem,
  RedactionLayer,
  RedactionLiveEvent,
  RedactionOverviewStats,
  RedactionRequestSourceType,
  RedactionRetentionDays
} from '@shared/data/types/redaction'

import { RequestDetailDialog } from './RequestDetailDialog'

export interface AuditConsoleSectionProps {
  days: RedactionRetentionDays
  overview: RedactionOverviewStats | undefined
}

type AuditViewMode = 'requests' | 'values' | 'live'
type LayerFilter = 'all' | RedactionLayer
type SourceFilter = 'all' | RedactionRequestSourceType

const MAX_LIVE_EVENTS = 50

const LAYER_SHORT_LABEL_KEYS: Record<RedactionLayer, string> = {
  secret: 'settings.redaction.layers.secrets.title',
  rule: 'settings.redaction.layers.rules.title',
  local_model: 'settings.redaction.audit.layer_local_model_short'
}

const LAYER_DOT_CLASSES: Record<RedactionLayer, string> = {
  secret: 'bg-info',
  rule: 'bg-foreground/70',
  local_model: 'bg-chart-5'
}

const LAYER_BADGE_CLASSES: Record<RedactionLayer, string> = {
  secret: 'bg-info-subtle text-info-subtle-foreground',
  rule: 'bg-background-subtle text-foreground',
  local_model: 'bg-background-subtle text-foreground'
}

function formatDayGroup(ts: number, todayLabel: string): string {
  const date = new Date(ts)
  const key = date.toISOString().slice(0, 10)
  const todayKey = new Date().toISOString().slice(0, 10)
  return key === todayKey ? todayLabel : key
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
}

function formatDisplayModelId(modelId: string, providerId: string): string {
  if (modelId.startsWith(`${providerId}::`)) return modelId.slice(providerId.length + 2)
  const sep = modelId.indexOf('::')
  return sep > 0 ? modelId.slice(sep + 2) : modelId
}

export function AuditConsoleSection({ days, overview }: AuditConsoleSectionProps) {
  const { t } = useTranslation()

  const [mode, setMode] = useState<AuditViewMode>('requests')
  const [layerFilter, setLayerFilter] = useState<LayerFilter>('all')
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')
  const [providerFilter, setProviderFilter] = useState<string>('all')
  const [search, setSearch] = useState('')
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null)
  const [revealedMap, setRevealedMap] = useState<Record<string, string>>({})
  const [whitelistingHash, setWhitelistingHash] = useState<string | null>(null)
  const [liveEvents, setLiveEvents] = useState<RedactionLiveEvent[]>([])

  const queryParams = useMemo(
    () => ({
      days,
      ...(layerFilter !== 'all' ? { layer: layerFilter } : {}),
      ...(sourceFilter !== 'all' ? { sourceType: sourceFilter } : {}),
      ...(providerFilter !== 'all' ? { providerId: providerFilter } : {})
    }),
    [days, layerFilter, sourceFilter, providerFilter]
  )

  const keyword = mode === 'live' ? '' : search.trim()
  const { data: requestList } = useQuery('/redaction/requests', {
    query: queryParams,
    enabled: mode === 'requests' && !keyword
  })
  const { data: valueList } = useQuery('/redaction/values', {
    query: queryParams,
    enabled: mode === 'values' && !keyword
  })

  // Keep original-value keywords out of DataApi diagnostics and shared query caches.
  const [matches, setMatches] = useState<{
    requests?: RedactionAuditRecord[]
    values?: RedactionDistinctValueItem[]
    failed?: boolean
  }>()
  useEffect(() => {
    if (!keyword) return
    let active = true
    const timer = setTimeout(async () => {
      const input = { ...queryParams, search: keyword }
      try {
        const result =
          mode === 'requests'
            ? { requests: await ipcApi.request('redaction.search_requests', input) }
            : { values: await ipcApi.request('redaction.search_values', input) }
        if (active) setMatches(result)
      } catch {
        if (active) setMatches({ failed: true })
      }
    }, 300)
    return () => {
      active = false
      clearTimeout(timer)
      setMatches(undefined)
    }
  }, [mode, keyword, queryParams])

  const requestsData = keyword ? matches?.requests : requestList
  const valuesData = keyword ? matches?.values : valueList
  const requests = useMemo(() => (Array.isArray(requestsData) ? requestsData : []), [requestsData])
  const values = useMemo(() => (Array.isArray(valuesData) ? valuesData : []), [valuesData])

  useEffect(() => {
    const unsubscribe = ipcApi.on('redaction.live_event', (event) => {
      setLiveEvents((prev) => [event, ...prev].slice(0, MAX_LIVE_EVENTS))
    })
    return unsubscribe
  }, [])

  const providerOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const edge of overview?.flowEdges ?? []) {
      map.set(edge.providerId, edge.providerName)
    }
    return [...map.entries()].map(([id, name]) => ({ id, name }))
  }, [overview?.flowEdges])

  const groupedRequests = useMemo(() => {
    const groups = new Map<string, RedactionAuditRecord[]>()
    const todayLabel = t('settings.redaction.hero.today')
    for (const row of requests) {
      const label = formatDayGroup(row.createdAt, todayLabel)
      const list = groups.get(label) ?? []
      list.push(row)
      groups.set(label, list)
    }
    return [...groups.entries()]
  }, [requests, t])

  const filteredLiveEvents = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return liveEvents.filter((event) => {
      if (sourceFilter !== 'all' && event.sourceType !== sourceFilter) return false
      if (providerFilter !== 'all' && event.providerId !== providerFilter) return false
      if (layerFilter === 'secret' && event.secretHits === 0) return false
      if (layerFilter === 'rule' && event.ruleHits === 0) return false
      if (layerFilter === 'local_model' && event.localModelHits === 0) return false
      if (needle) {
        const hay = `${event.sourceName} ${event.providerName} ${event.modelId}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })
  }, [liveEvents, sourceFilter, providerFilter, layerFilter, search])

  const handleToggleReveal = async (valueHash: string) => {
    if (valueHash in revealedMap) {
      setRevealedMap((prev) => {
        const next = { ...prev }
        delete next[valueHash]
        return next
      })
      return
    }
    try {
      const result = await ipcApi.request('redaction.reveal_value', { valueHash })
      if (result.value !== null) {
        setRevealedMap((prev) => ({ ...prev, [valueHash]: result.value! }))
      } else {
        toast.error(t('settings.redaction.audit.reveal_unavailable'))
      }
    } catch {
      toast.error(t('settings.redaction.audit.reveal_unavailable'))
    }
  }

  const handleWhitelist = async (valueHash: string) => {
    setWhitelistingHash(valueHash)
    try {
      const result = await ipcApi.request('redaction.whitelist_by_hash', { valueHash })
      if (result.added) {
        toast.success(t('settings.redaction.whitelist.added'))
      } else {
        toast.error(t('settings.redaction.audit.reveal_unavailable'))
      }
    } catch {
      toast.error(t('common.save_failed'))
    } finally {
      setWhitelistingHash(null)
    }
  }

  const renderRequestRow = (row: RedactionAuditRecord, clickable: boolean, index = 0) => (
    <button
      key={row.id}
      type="button"
      disabled={!clickable}
      onClick={() => clickable && setSelectedRequestId(row.id)}
      style={{ animationDelay: `${160 + Math.min(index, 7) * 32}ms` }}
      className={cn(
        'cherry-redaction-fade-up flex w-full items-center justify-between gap-3 px-2 py-3 text-left transition-colors',
        clickable ? 'cursor-pointer hover:bg-background-subtle/70' : 'cursor-default'
      )}>
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="w-12 shrink-0 text-xs text-muted-foreground tabular-nums">{formatTime(row.createdAt)}</span>
        <span className="truncate text-xs font-medium text-foreground">{row.sourceName}</span>
        <ArrowRight className="size-3 shrink-0 text-muted-foreground" />
        <span className="truncate text-xs font-medium text-foreground">{row.providerName}</span>
        <span className="truncate text-xs text-muted-foreground">
          {formatDisplayModelId(row.modelId, row.providerId)}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {row.status === 'degraded' && (
          <span className="inline-flex items-center rounded-full bg-error-subtle px-2 py-0.5 text-[11px] font-medium text-error-subtle-foreground">
            {t('settings.redaction.audit.degraded_badge')}
          </span>
        )}
        {row.secretHits > 0 && (
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums',
              LAYER_BADGE_CLASSES.secret
            )}>
            <span className={cn('size-1.5 rounded-full', LAYER_DOT_CLASSES.secret)} />
            {t(LAYER_SHORT_LABEL_KEYS.secret)} ×{row.secretHits}
          </span>
        )}
        {row.ruleHits > 0 && (
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums',
              LAYER_BADGE_CLASSES.rule
            )}>
            <span className={cn('size-1.5 rounded-full', LAYER_DOT_CLASSES.rule)} />
            {t(LAYER_SHORT_LABEL_KEYS.rule)} ×{row.ruleHits}
          </span>
        )}
        {row.localModelHits > 0 && (
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums',
              LAYER_BADGE_CLASSES.local_model
            )}>
            <span className={cn('size-1.5 rounded-full', LAYER_DOT_CLASSES.local_model)} />
            {t(LAYER_SHORT_LABEL_KEYS.local_model)} ×{row.localModelHits}
          </span>
        )}
        <span className="min-w-6 text-right text-xs font-semibold text-foreground tabular-nums">
          {row.redactedCount}
        </span>
        {clickable && <ChevronRight className="size-3.5 text-muted-foreground" />}
      </div>
    </button>
  )

  return (
    <section className="cherry-redaction-fade-up flex flex-col gap-3.5" style={{ animationDelay: '120ms' }}>
      {/* Top toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl<AuditViewMode>
          aria-label={t('settings.redaction.audit.view_mode')}
          size="sm"
          value={mode}
          options={[
            { value: 'requests', label: t('settings.redaction.audit.mode_requests') },
            { value: 'values', label: t('settings.redaction.audit.mode_values') },
            {
              value: 'live',
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                  {t('settings.redaction.audit.mode_live')}
                </span>
              )
            }
          ]}
          onValueChange={setMode}
        />

        <div className="flex flex-wrap items-center gap-2">
          <Select value={sourceFilter} onValueChange={(v) => setSourceFilter(v as SourceFilter)}>
            <SelectTrigger className="h-8 w-28 text-xs" aria-label={t('settings.redaction.audit.filter_source')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('settings.redaction.audit.all_sources')}</SelectItem>
              <SelectItem value="chat">{t('settings.redaction.audit.source_chat')}</SelectItem>
              <SelectItem value="agent">{t('settings.redaction.audit.source_agent')}</SelectItem>
              <SelectItem value="gateway">{t('settings.redaction.audit.source_gateway')}</SelectItem>
            </SelectContent>
          </Select>

          <Select value={providerFilter} onValueChange={setProviderFilter}>
            <SelectTrigger className="h-8 w-32 text-xs" aria-label={t('settings.redaction.audit.filter_provider')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('settings.redaction.audit.all_providers')}</SelectItem>
              {providerOptions.map((provider) => (
                <SelectItem key={provider.id} value={provider.id}>
                  {provider.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <div className="relative">
            <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
            <Input
              className="h-8 w-48 pl-8 text-xs"
              placeholder={t('settings.redaction.audit.search_placeholder')}
              maxLength={120}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        </div>
      </div>

      {/* Soft borderless layer filter pills */}
      <div className="flex flex-wrap items-center gap-1.5">
        {(
          [
            {
              id: 'all' as const,
              label: t('settings.redaction.audit.filter_all'),
              count: overview?.redactedCount ?? 0
            },
            { id: 'secret' as const, label: t(LAYER_SHORT_LABEL_KEYS.secret), count: overview?.secretHits ?? 0 },
            { id: 'rule' as const, label: t(LAYER_SHORT_LABEL_KEYS.rule), count: overview?.ruleHits ?? 0 },
            {
              id: 'local_model' as const,
              label: t(LAYER_SHORT_LABEL_KEYS.local_model),
              count: overview?.localModelHits ?? 0
            }
          ] as const
        ).map((chip) => (
          <button
            key={chip.id}
            type="button"
            onClick={() => setLayerFilter(chip.id)}
            className={cn(
              'inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 text-xs transition-colors tabular-nums',
              layerFilter === chip.id
                ? 'bg-info-subtle font-medium text-info-subtle-foreground'
                : 'text-muted-foreground hover:bg-background-subtle hover:text-foreground'
            )}>
            {chip.id !== 'all' && <span className={cn('size-1.5 rounded-full', LAYER_DOT_CLASSES[chip.id])} />}
            <span>{chip.label}</span>
            <span>{chip.count}</span>
          </button>
        ))}
      </div>

      {/* Content */}
      {keyword && !matches && <div role="status">{t('common.loading')}</div>}
      {keyword && matches?.failed && <div role="alert">{t('common.error')}</div>}
      {mode === 'requests' && (!keyword || matches?.requests) && (
        <div className="flex flex-col gap-4">
          {groupedRequests.length === 0 ? (
            <div className="border-t border-border/50 py-10 text-center text-xs text-muted-foreground">
              {t('settings.redaction.audit.empty_requests')}
            </div>
          ) : (
            groupedRequests.map(([dayLabel, rows]) => (
              <div key={dayLabel} className="flex flex-col">
                <div className="px-2 pb-1.5 text-xs font-medium text-muted-foreground">{dayLabel}</div>
                <div className="flex flex-col divide-y divide-border/50 border-t border-border/50">
                  {rows.map((row, idx) => renderRequestRow(row, true, idx))}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {mode === 'values' && (!keyword || matches?.values) && (
        <div className="flex flex-col divide-y divide-border/50 border-t border-border/50">
          {values.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              {t('settings.redaction.audit.empty_values')}
            </div>
          ) : (
            values.map((item) => {
              const revealed = revealedMap[item.valueHash]
              return (
                <div key={item.valueHash} className="flex flex-wrap items-center justify-between gap-2 px-2 py-3">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <code className="truncate font-mono text-xs font-medium text-foreground">
                        {revealed !== undefined ? revealed : item.maskedPreview}
                      </code>
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
                          LAYER_BADGE_CLASSES[item.layer]
                        )}>
                        <span className={cn('size-1.5 rounded-full', LAYER_DOT_CLASSES[item.layer])} />
                        {t(LAYER_SHORT_LABEL_KEYS[item.layer])}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
                      <span>
                        {t('settings.redaction.audit.value_meta', {
                          occurrences: item.totalOccurrences,
                          requests: item.requestCount
                        })}
                      </span>
                      {item.providers.slice(0, 3).map((provider) => (
                        <span key={provider}>{provider}</span>
                      ))}
                    </div>
                  </div>

                  {item.canReveal && (
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-7"
                        aria-label={
                          revealed !== undefined
                            ? t('settings.redaction.audit.hide_original')
                            : t('settings.redaction.audit.reveal_original')
                        }
                        onClick={() => void handleToggleReveal(item.valueHash)}>
                        {revealed !== undefined ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 text-xs"
                        disabled={whitelistingHash === item.valueHash}
                        onClick={() => void handleWhitelist(item.valueHash)}>
                        <ShieldPlus className="mr-1 size-3" />
                        {t('settings.redaction.audit.add_whitelist')}
                      </Button>
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      )}

      {mode === 'live' && (
        <div className="flex flex-col border-t border-border/50">
          {filteredLiveEvents.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-10 text-center">
              <Radio className="size-4 animate-pulse text-success" />
              <span className="text-xs text-muted-foreground">{t('settings.redaction.audit.live_waiting')}</span>
            </div>
          ) : (
            <div className="flex flex-col divide-y divide-border/50">
              {filteredLiveEvents.map((event, idx) => renderRequestRow(event, false, idx))}
            </div>
          )}
        </div>
      )}

      <RequestDetailDialog
        requestId={selectedRequestId}
        open={selectedRequestId !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedRequestId(null)
        }}
      />
    </section>
  )
}
