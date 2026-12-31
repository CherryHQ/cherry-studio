import { ChevronLeft, ChevronRight, FileSearch, List, Radio, SearchX, Tags } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR, { SWRConfig } from 'swr'

import {
  Badge,
  Button,
  SearchInput,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip
} from '@cherrystudio/ui'
import { useDataChange, useQuery } from '@data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import { getLocalAgentPreset } from '@shared/data/presets/localAgents'
import {
  REDACTION_LAYERS,
  type RedactionAuditRecord,
  type RedactionLayer,
  type RedactionLiveEvent,
  type RedactionOverviewStats,
  type RedactionRequestSourceType,
  type RedactionRetentionDays
} from '@shared/data/types/redaction'
import type { InputFor } from '@shared/ipc/types'

import { settingsSelectContentClassName } from '../../settingsStyles'
import { layerIndicators, RequestRoute } from './RedactionIndicators'
import { RedactionValueRow } from './RedactionValueRow'
import { auditTimestamp, RequestDetailDialog } from './RequestDetailDialog'

export interface AuditConsoleSectionProps {
  days: RedactionRetentionDays
  overview: RedactionOverviewStats | undefined
  enabled: boolean
}

type AuditViewMode = 'requests' | 'values' | 'live'
type LayerFilter = 'all' | RedactionLayer
type SourceFilter = 'all' | RedactionRequestSourceType

const MAX_LIVE_EVENTS = 50
const PAGE_SIZE = 50
const searchOptions = { revalidateOnFocus: false, revalidateOnReconnect: false, shouldRetryOnError: false }

function RequestRow({ row, onOpen }: { row: RedactionAuditRecord; onOpen?: (id: string) => void }) {
  const { t } = useTranslation()
  const time = new Date(row.createdAt).toISOString()
  const content = (
    <>
      <time
        dateTime={time}
        className="text-xs text-muted-foreground tabular-nums"
        title={auditTimestamp.format(row.createdAt)}>
        {time.slice(11, 16)}
        {!onOpen && <span className="block">UTC</span>}
      </time>
      <RequestRoute request={row} />
      <span className="col-start-2 row-start-2 flex flex-wrap items-center gap-3 @[540px]/redaction:col-auto @[540px]/redaction:row-auto">
        {row.status === 'degraded' && <Badge variant="warning">{t('settings.redaction.audit.degraded_badge')}</Badge>}
        {REDACTION_LAYERS.map((layer) => {
          const { icon: Icon, label, className, hits } = layerIndicators[layer]
          if (!row[hits]) return <span key={layer} aria-hidden className="hidden w-8 @[540px]/redaction:block" />
          return (
            <Tooltip key={layer} asChild content={t(label)}>
              <span className="inline-flex min-w-8 items-center gap-1.5 text-xs tabular-nums">
                <Icon className={cn('size-3.5', className)} aria-hidden />
                <span className="sr-only">{t(label)}</span>
                {row[hits]}
              </span>
            </Tooltip>
          )
        })}
      </span>
      <span className="col-start-3 row-span-2 row-start-1 flex items-center justify-end gap-2 text-[13px] font-semibold tabular-nums @[540px]/redaction:col-auto @[540px]/redaction:row-auto">
        <span className="sr-only">{t('settings.redaction.overview.stat_redacted')}</span>
        {row.redactedCount}
        {onOpen && (
          <ChevronRight
            className="size-3.5 text-muted-foreground group-hover:text-foreground motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5"
            aria-hidden
          />
        )}
      </span>
    </>
  )
  const rowClass =
    'grid w-full grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-2 py-3 text-left @[540px]/redaction:grid-cols-[3rem_minmax(0,1fr)_auto_3rem]'
  return onOpen ? (
    <button type="button" onClick={() => onOpen(row.id)} className={cn(rowClass, 'group cursor-pointer')}>
      {content}
    </button>
  ) : (
    <div className={rowClass}>{content}</div>
  )
}

export function AuditConsoleSection({ days, overview, enabled }: AuditConsoleSectionProps) {
  const { t } = useTranslation()
  const [mode, setMode] = useState<AuditViewMode>('requests')
  const [layerFilter, setLayerFilter] = useState<LayerFilter>('all')
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')
  const [providerFilter, setProviderFilter] = useState('all')
  const [search, setSearch] = useState('')
  const keyword = mode === 'live' ? '' : search.trim()
  const [searchReady, setSearchReady] = useState(false)
  useEffect(() => {
    if (!search.trim() || mode === 'live' || searchReady) return
    const timer = setTimeout(() => setSearchReady(true), 300)
    return () => clearTimeout(timer)
  }, [mode, search, searchReady])
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null)
  const [liveEvents, setLiveEvents] = useState<RedactionLiveEvent[]>([])
  const query = {
    days,
    ...(layerFilter !== 'all' ? { layer: layerFilter } : {}),
    ...(sourceFilter !== 'all' ? { sourceType: sourceFilter } : {}),
    ...(providerFilter !== 'all' ? { providerId: providerFilter } : {})
  }
  useEffect(
    () =>
      ipcApi.on('redaction.live_event', (event) => {
        setLiveEvents((prev) => [event, ...prev].slice(0, MAX_LIVE_EVENTS))
      }),
    []
  )

  const providers = useMemo(() => {
    const names = new Map<string, string>()
    for (const edge of overview?.flowEdges ?? []) names.set(edge.providerId, edge.providerName)
    for (const event of liveEvents) names.set(event.providerId, event.providerName)
    if (providerFilter !== 'all' && !names.has(providerFilter)) names.set(providerFilter, providerFilter)
    return [...names]
  }, [overview?.flowEdges, liveEvents, providerFilter])

  const filteredLiveEvents = liveEvents.filter((event) => {
    if (sourceFilter !== 'all' && event.sourceType !== sourceFilter) return false
    if (providerFilter !== 'all' && event.providerId !== providerFilter) return false
    if (layerFilter !== 'all' && !event[layerIndicators[layerFilter].hits]) return false
    const presetName = event.sourceType === 'agent' ? getLocalAgentPreset(event.sourceAgentPresetId)?.name : undefined
    return `${event.sourceName} ${presetName ?? ''} ${event.providerName} ${event.modelId}`
      .toLowerCase()
      .includes(search.trim().toLowerCase())
  })
  const filtered = layerFilter !== 'all' || sourceFilter !== 'all' || providerFilter !== 'all' || !!search.trim()
  const reset = () => {
    setSearch('')
    setLayerFilter('all')
    setSourceFilter('all')
    setProviderFilter('all')
  }
  const searchLabel = mode === 'live' ? t('common.search') : t('settings.redaction.audit.search_placeholder')
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl<AuditViewMode>
          aria-label={t('settings.redaction.audit.view_mode')}
          size="sm"
          value={mode}
          onValueChange={setMode}
          options={[
            {
              value: 'requests',
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <List className="size-3.5" />
                  {t('settings.redaction.audit.mode_requests')}
                </span>
              )
            },
            {
              value: 'values',
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <Tags className="size-3.5" />
                  {t('settings.redaction.audit.mode_values')}
                </span>
              )
            },
            {
              value: 'live',
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <Radio className={cn('size-3.5', enabled && 'text-success-subtle-foreground')} />
                  {t('settings.redaction.audit.mode_live')}
                </span>
              )
            }
          ]}
        />
        <div className="grid w-full min-w-0 grid-cols-2 gap-2 @[460px]/redaction:grid-cols-[1fr_1.1fr_1.6fr] @[690px]/redaction:ml-auto @[690px]/redaction:max-w-[27rem] @[690px]/redaction:flex-1">
          <Select value={sourceFilter} onValueChange={(value) => setSourceFilter(value as SourceFilter)}>
            <SelectTrigger
              className="h-8 w-full min-w-0 text-xs"
              aria-label={t('settings.redaction.audit.filter_source')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent className={settingsSelectContentClassName}>
              <SelectItem value="all">{t('settings.redaction.audit.all_sources')}</SelectItem>
              <SelectItem value="chat">{t('settings.redaction.audit.source_chat')}</SelectItem>
              <SelectItem value="agent">{t('settings.redaction.audit.source_agent')}</SelectItem>
              <SelectItem value="gateway">{t('settings.redaction.audit.source_gateway')}</SelectItem>
            </SelectContent>
          </Select>
          <Select value={providerFilter} onValueChange={setProviderFilter}>
            <SelectTrigger
              className="h-8 w-full min-w-0 text-xs"
              aria-label={t('settings.redaction.audit.filter_provider')}>
              <SelectValue placeholder={t('settings.redaction.audit.all_providers')} />
            </SelectTrigger>
            <SelectContent className={settingsSelectContentClassName}>
              <SelectItem value="all">{t('settings.redaction.audit.all_providers')}</SelectItem>
              {providers.map(([id, name]) => (
                <SelectItem key={id} value={id}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <SearchInput
            size="sm"
            containerClassName="col-span-2 h-8 min-w-0 @[460px]/redaction:col-span-1"
            className="text-xs"
            placeholder={searchLabel}
            aria-label={searchLabel}
            maxLength={120}
            value={search}
            onChange={(event) => {
              setSearchReady(false)
              setSearch(event.target.value)
            }}
            onClear={() => setSearch('')}
            clearLabel={t('common.clear')}
          />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {(['all', ...REDACTION_LAYERS] as const).map((layer) => {
          const indicator = layer === 'all' ? null : layerIndicators[layer]
          const count = indicator ? overview?.[indicator.hits] : overview?.redactedCount
          return (
            <Button
              key={layer}
              type="button"
              variant="ghost"
              size="sm"
              aria-pressed={layer === layerFilter}
              onClick={() => setLayerFilter(layer)}
              className="gap-1.5 px-2 text-muted-foreground aria-pressed:bg-accent aria-pressed:text-foreground">
              {indicator && <indicator.icon className={cn('lucide-custom size-3.5', indicator.className)} />}
              {indicator ? t(indicator.label) : t('settings.redaction.audit.filter_all')}
              <span className="tabular-nums">{count?.toLocaleString() ?? '—'}</span>
            </Button>
          )
        })}
      </div>
      {keyword && !searchReady ? (
        <div role="status" className="py-8 text-center text-xs text-muted-foreground">
          {t('common.loading')}
        </div>
      ) : (
        <AuditResults
          search={keyword}
          key={JSON.stringify([mode, query, !!keyword])}
          mode={mode}
          filters={query}
          filteredLiveEvents={filteredLiveEvents}
          enabled={enabled}
          filtered={filtered}
          reset={reset}
          onOpen={setSelectedRequestId}
        />
      )}
      <RequestDetailDialog
        requestId={selectedRequestId}
        onOpenChange={(open) => {
          if (!open) setSelectedRequestId(null)
        }}
      />
    </section>
  )
}

interface AuditResultsProps {
  mode: AuditViewMode
  filters: Omit<InputFor<'redaction.search_requests'>, 'search'>
  search: string
  filteredLiveEvents: RedactionLiveEvent[]
  enabled: boolean
  filtered: boolean
  reset: () => void
  onOpen: (id: string) => void
}

function AuditResults(props: AuditResultsProps) {
  const [offset, setOffset] = useState(0)
  const start = useRef<HTMLDivElement>(null)
  // Inactive pages can miss deletions. Keep the audit cache only for the visible page.
  return (
    <div ref={start}>
      <SWRConfig key={offset} value={{ provider: () => new Map() }}>
        <AuditPage
          {...props}
          offset={offset}
          onPageChange={(next) => {
            setOffset(next)
            start.current?.scrollIntoView({ block: 'start' })
          }}
        />
      </SWRConfig>
    </div>
  )
}

function AuditPage({
  mode,
  filters,
  search,
  filteredLiveEvents,
  enabled,
  filtered,
  reset,
  onOpen,
  offset,
  onPageChange
}: AuditResultsProps & { offset: number; onPageChange: (offset: number) => void }) {
  const { t } = useTranslation()
  // Fetch one extra row because the list endpoints do not return filtered totals.
  const query = { ...filters, offset, limit: PAGE_SIZE + 1 }
  const requestList = useQuery('/redaction/requests', { query, enabled: mode === 'requests' && !search })
  const valueList = useQuery('/redaction/values', { query, enabled: mode === 'values' && !search })
  // Each page owns its cache. Keep sensitive keywords out of DataApi diagnostics and SWR keys.
  const requestSearch = useSWR(
    mode === 'requests' && search ? 'redaction.search_requests' : null,
    () => ipcApi.request('redaction.search_requests', { ...query, search }),
    searchOptions
  )
  const valueSearch = useSWR(
    mode === 'values' && search ? 'redaction.search_values' : null,
    () => ipcApi.request('redaction.search_values', { ...query, search }),
    searchOptions
  )
  const requests = search ? requestSearch : requestList
  const values = search ? valueSearch : valueList
  const current = mode === 'live' ? null : mode === 'requests' ? requests : values
  useDataChange(['/redaction/requests', '/redaction/values'], () => void current?.mutate())

  const count = current?.data?.length
  const hasNext = (count ?? 0) > PAGE_SIZE
  // Retention or clearing the log can remove the last page while it is open.
  useEffect(() => {
    if (offset && count === 0) onPageChange(0)
  }, [offset, count, onPageChange])

  const groupedRequests = useMemo(() => {
    const groups = new Map<string, RedactionAuditRecord[]>()
    for (const row of requests.data?.slice(0, PAGE_SIZE) ?? []) {
      const day = new Date(row.createdAt).toISOString().slice(0, 10)
      const rows = groups.get(day) ?? []
      rows.push(row)
      groups.set(day, rows)
    }
    return [...groups]
  }, [requests.data])
  const today = new Date().toISOString().slice(0, 10)

  const empty = mode === 'live' ? !filteredLiveEvents.length : !current?.data?.length
  const EmptyIcon = filtered ? SearchX : mode === 'live' ? Radio : FileSearch

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {current?.error ? (
        <div role="alert" className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
          {t('settings.redaction.audit.load_failed')}
          <Button variant="outline" size="sm" onClick={() => void current.mutate()}>
            {t('common.retry')}
          </Button>
        </div>
      ) : current?.isLoading ? (
        <div role="status" className="py-8 text-center text-xs text-muted-foreground">
          {t('common.loading')}
        </div>
      ) : empty ? (
        <div
          role="status"
          className="flex flex-col items-center gap-2 border-t border-border-subtle py-10 text-center text-xs text-muted-foreground">
          <EmptyIcon className="mb-1 size-5" aria-hidden />
          {filtered
            ? t('common.no_results')
            : mode === 'requests'
              ? t('settings.redaction.audit.empty_requests')
              : mode === 'values'
                ? t('settings.redaction.audit.empty_values')
                : enabled
                  ? t('settings.redaction.audit.live_waiting')
                  : t('settings.redaction.overview.inactive_title')}
          {filtered && (
            <Button variant="outline" size="sm" onClick={reset}>
              {t('common.reset')}
            </Button>
          )}
        </div>
      ) : mode === 'requests' ? (
        groupedRequests.map(([day, rows]) => (
          <div key={day}>
            <h3 className="px-2 pb-2 text-xs font-medium text-muted-foreground">
              {day === today ? t('settings.redaction.hero.today') : day} (UTC)
            </h3>
            <div className="divide-y divide-border-subtle border-t border-border-subtle">
              {rows.map((row) => (
                <RequestRow key={row.id} row={row} onOpen={onOpen} />
              ))}
            </div>
          </div>
        ))
      ) : (
        <div className="divide-y divide-border-subtle border-t border-border-subtle">
          {mode === 'values'
            ? values.data?.slice(0, PAGE_SIZE).map((item) => <RedactionValueRow key={item.valueHash} item={item} />)
            : filteredLiveEvents.map((row) => <RequestRow key={row.id} row={row} />)}
        </div>
      )}
      {current && !current.isLoading && (offset > 0 || hasNext) && (
        <div className="flex items-center justify-end gap-2 border-t border-border-subtle pt-3">
          {count ? (
            <span className="text-xs text-muted-foreground tabular-nums" aria-live="polite">
              {offset + 1}–{offset + Math.min(count, PAGE_SIZE)}
            </span>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={offset === 0}
            onClick={() => onPageChange(offset - PAGE_SIZE)}>
            <ChevronLeft aria-hidden />
            {t('common.previous')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!hasNext}
            onClick={() => onPageChange(offset + PAGE_SIZE)}>
            {t('common.next')}
            <ChevronRight aria-hidden />
          </Button>
        </div>
      )}
    </div>
  )
}
