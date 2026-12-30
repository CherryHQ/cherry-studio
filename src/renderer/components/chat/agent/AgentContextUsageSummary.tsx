import { startCase } from 'es-toolkit'
import type { TFunction } from 'i18next'
import { ChevronRight } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import type {
  ContextCategoryKey,
  ContextResource,
  ContextTokenCount,
  OperationResult,
  ThreadContextUsage
} from '@cherrystudio/agent-runtime'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, ScrollArea, Tooltip } from '@cherrystudio/ui'
import { ContextUsageSummary } from '@renderer/components/chat/contextUsage'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { useMcpServers } from '@renderer/hooks/useMcpServer'
import { cn } from '@renderer/utils/style'
import { createDurationFormatter } from '@renderer/utils/time'
import { type AgentSessionStats, hasAgentSessionStats } from '@shared/ai/agentSessionStats'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'
import type { ContextUsageDisplayFormat } from '@shared/data/preference/preferenceTypes'

import { useOverviewDisclosure } from './useOverviewDisclosure'

const CATEGORY_KEYS: Record<ContextCategoryKey | 'output' | 'used' | 'buffer' | 'free', string> = {
  'system-prompt': 'agent.right_pane.info.context_categories.system_prompt',
  'system-tools': 'agent.right_pane.info.context_categories.system_tools',
  'mcp-tools': 'agent.right_pane.info.context_categories.mcp_tools',
  'mcp-instructions': 'agent.right_pane.info.context_categories.mcp_instructions',
  'memory-files': 'agent.right_pane.info.context_categories.memory_files',
  agents: 'agent.right_pane.info.context_categories.custom_agents',
  messages: 'agent.right_pane.info.context_categories.messages',
  skills: 'agent.right_pane.info.context_categories.skills',
  other: 'agent.right_pane.info.context_categories.plugins',
  output: 'agent.right_pane.info.context_categories.output',
  used: 'agent.right_pane.info.context_categories.used',
  buffer: 'agent.right_pane.info.context_categories.compact_buffer',
  free: 'agent.right_pane.info.context_categories.free_space'
}
const CATEGORY_KIND_ORDER = { total: -1, used: 0, output: 1, buffer: 2, free: 3, deferred: 4 }
const RESOURCE_GROUP_ORDER: ContextCategoryKey[] = [
  'mcp-tools',
  'memory-files',
  'agents',
  'skills',
  'system-tools',
  'system-prompt',
  'mcp-instructions',
  'messages',
  'other'
]
const CATEGORY_COLORS: Partial<Record<ContextCategoryKey, string>> = {
  messages: 'var(--chart-1)',
  'mcp-tools': 'var(--chart-2)',
  'memory-files': 'var(--chart-3)',
  'system-tools': 'var(--chart-4)',
  'system-prompt': 'var(--chart-5)'
}

interface UsageCategory extends ContextTokenCount {
  id: string
  label: string
  kind: keyof typeof CATEGORY_KIND_ORDER
  color: string
}

const categoryLabel = (t: TFunction, id: keyof typeof CATEGORY_KEYS) => t(CATEGORY_KEYS[id])
const formatTokens = (tokens: number) =>
  tokens.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 })

function resourceLabel(resource: ContextResource, serverNames: ReadonlyMap<string, string>): string {
  const name = resource.name.split(/[\\/]/).at(-1) ?? resource.name
  if (resource.category !== 'mcp-tools') return name
  const parsed = parseFunctionCallToolName(name)
  const serverId = resource.source || parsed?.serverPart
  const server = serverId ? (serverNames.get(serverId) ?? serverId) : undefined
  const tool = startCase(parsed?.toolPart ?? name.replace(/^mcp__/, '')).replace(
    /\b(Mcp|Js|Cli|Api|Url|Id|Json|Sql|Http)\b/g,
    (word) => word.toUpperCase()
  )
  return server ? `${server} · ${tool}` : tool
}

interface AgentContextUsageSummaryProps {
  usage: ThreadContextUsage | null
  percentage: number | null
  status?: OperationResult<ThreadContextUsage>['status'] | null
  className?: string
  isCompacting?: boolean
  modelName?: string
  /** Native session cost reported by a local CLI runtime. */
  cost?: { amount: number; currency: string } | null
  /** Aggregate session performance & cache statistics. */
  sessionStats?: AgentSessionStats | null
  /** The composer shows only the total; the status pane includes native details. */
  showCategories?: boolean
  tokenFormat?: ContextUsageDisplayFormat
}

export function AgentContextUsageSummary({
  usage,
  percentage,
  status,
  className,
  isCompacting = false,
  modelName,
  cost,
  sessionStats,
  showCategories = true,
  tokenFormat
}: AgentContextUsageSummaryProps) {
  const { t, i18n } = useTranslation()
  const disclosure = useOverviewDisclosure('context')
  const collapsedCacheSummary =
    showCategories && typeof sessionStats?.cacheHitRate === 'number'
      ? t('agent.right_pane.info.session_stats.cache_hit_short', {
          value: new Intl.NumberFormat(i18n.resolvedLanguage, {
            style: 'percent',
            maximumFractionDigits: 1
          }).format(sessionStats.cacheHitRate)
        })
      : undefined
  const costFormatter = cost
    ? new Intl.NumberFormat(i18n.resolvedLanguage, {
        style: 'currency',
        currency: cost.currency,
        currencyDisplay: 'code',
        minimumFractionDigits: 2,
        maximumFractionDigits: 4
      })
    : undefined
  const formatExact = (tokens: number) => tokens.toLocaleString(i18n.resolvedLanguage)
  const windowTokens = usage?.contextWindow ?? 0
  const hasUsedCategories = usage?.breakdown?.categories.some(
    (category) => category.occupancy === 'included' && category.tokens > 0
  )
  const categories: UsageCategory[] = showCategories
    ? [
        ...(usage?.breakdown?.categories ?? []).map((category) => ({
          id: category.id,
          label: `${category.key === 'other' ? (category.label ?? categoryLabel(t, 'other')) : categoryLabel(t, category.key)}${category.occupancy === 'deferred' ? ` (${t('agent.right_pane.info.context_details.deferred')})` : ''}`,
          kind: category.occupancy === 'deferred' ? ('deferred' as const) : ('used' as const),
          tokens: category.tokens,
          precision: category.precision,
          color: CATEGORY_COLORS[category.key] ?? 'var(--muted-foreground)'
        })),
        ...(['used', 'outputReservation', 'reserved', 'free'] as const).flatMap((key): UsageCategory[] => {
          if (key === 'used' && (!usage?.outputReservation || hasUsedCategories)) return []
          const count = usage?.[key]
          const kind =
            key === 'used' ? 'total' : key === 'outputReservation' ? 'output' : key === 'reserved' ? 'buffer' : 'free'
          const color =
            kind === 'output' ? 'var(--chart-4)' : kind === 'total' ? 'var(--primary)' : 'var(--border-strong)'
          return count
            ? [{ id: key, label: categoryLabel(t, kind === 'total' ? 'used' : kind), kind, ...count, color }]
            : []
        })
      ]
        .filter((category) => category.tokens > 0 || category.kind === 'free')
        .sort((a, b) => CATEGORY_KIND_ORDER[a.kind] - CATEGORY_KIND_ORDER[b.kind] || b.tokens - a.tokens)
    : []
  const data =
    usage?.used && windowTokens > 0 && percentage !== null
      ? {
          usedTokens: usage.used.tokens,
          estimated: usage.used.precision === 'estimated',
          maxTokens: windowTokens,
          percentage,
          modelName: modelName || usage.model,
          segments: categories.filter(
            (category) =>
              category.kind === 'output' ||
              category.kind === 'buffer' ||
              category.kind === 'total' ||
              category.kind === 'used'
          )
        }
      : null
  return (
    <ContextUsageSummary
      title={t(showCategories ? 'agent.right_pane.info.context' : 'agent.right_pane.info.context_usage')}
      emptyLabel={
        usage?.used
          ? t('chat.message.token_details.tokens', { value: formatExact(usage.used.tokens) })
          : status === 'unsupported'
            ? t('agent.right_pane.info.context_usage_unsupported')
            : usage
              ? t('agent.right_pane.info.context_details.unavailable')
              : t('common.unknown')
      }
      data={data}
      className={className}
      summaryClassName={showCategories ? 'px-3' : undefined}
      disclosure={showCategories ? disclosure : undefined}
      collapsedSummary={collapsedCacheSummary}
      tokenFormat={tokenFormat}
      description={[
        usage?.breakdown?.coverage === 'partial' && t('agent.right_pane.info.context_details.partial'),
        usage?.basis === 'last-request' && t('agent.right_pane.info.context_details.last_request')
      ]
        .filter(Boolean)
        .join(' · ')}
      isBusy={isCompacting}>
      {showCategories && (
        <AgentContextUsageDetails categories={categories} resources={usage?.resources} windowTokens={windowTokens} />
      )}
      {showCategories && sessionStats && hasAgentSessionStats(sessionStats) ? (
        <AgentSessionStatsRows stats={sessionStats} hasPrecedingDetails={Boolean(usage?.used)} />
      ) : null}
      {cost && costFormatter ? (
        <div
          className={cn(
            'flex items-center justify-between gap-3 text-muted-foreground',
            showCategories ? 'mx-3' : 'border-t border-border-subtle pt-2'
          )}>
          <span>{t('agent.right_pane.info.session_cost')}</span>
          <span className="shrink-0 tabular-nums">
            {cost.amount > 0 && cost.amount < 0.0001
              ? `<${costFormatter.format(0.0001)}`
              : costFormatter.format(cost.amount)}
          </span>
        </div>
      ) : null}
    </ContextUsageSummary>
  )
}

function AgentContextUsageDetails({
  categories,
  resources,
  windowTokens
}: {
  categories: UsageCategory[]
  resources: ThreadContextUsage['resources']
  windowTokens: number
}) {
  const { t, i18n } = useTranslation()
  const formatExact = (tokens: number) => tokens.toLocaleString(i18n.resolvedLanguage)
  const groups = Map.groupBy(resources ?? [], (resource) => resource.category)
  const { mcpServers } = useMcpServers(undefined, { enabled: groups.has('mcp-tools') })
  const serverNames = new Map(mcpServers.map((server) => [server.id, server.name]))

  return (
    <>
      {categories.length > 0 && (
        <div className="px-3">
          <table
            className="w-full table-fixed border-separate border-spacing-y-1 text-muted-foreground"
            aria-label={t('agent.right_pane.info.context_usage')}>
            <tbody>
              {categories.map((category) => (
                <tr key={category.id}>
                  <th scope="row" className="w-1/2 pr-2 text-left font-normal">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="size-2 shrink-0 rounded-xs" style={{ background: category.color }} />
                      <OverflowTitle title={category.label}>
                        <span className="truncate">{category.label}</span>
                      </OverflowTitle>
                    </span>
                  </th>
                  <td
                    className="text-right tabular-nums"
                    title={[
                      formatExact(category.tokens),
                      category.precision === 'estimated' && t('chat.message.token_details.cost_estimated')
                    ]
                      .filter(Boolean)
                      .join(' · ')}>
                    {formatTokens(category.tokens)}
                  </td>
                  <td className="text-right text-foreground tabular-nums">
                    {category.kind === 'deferred' || windowTokens <= 0
                      ? '—'
                      : `${((category.tokens / windowTokens) * 100).toLocaleString(i18n.resolvedLanguage, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {groups.size > 0 && (
        <Accordion type="multiple">
          {RESOURCE_GROUP_ORDER.map((id) => {
            const resources = groups.get(id)
            if (!resources) return null
            const label = categoryLabel(t, id)
            return (
              <AccordionItem key={id} value={id} className="border-0 first:border-t-0">
                <AccordionTrigger className="group gap-2 px-3 py-2 text-xs font-normal text-muted-foreground [&>svg]:hidden">
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <ChevronRight
                      aria-hidden
                      className="size-3 shrink-0 transition-transform duration-150 group-data-[state=open]:rotate-90 motion-reduce:transition-none"
                    />
                    <span className="flex-1">{label}</span>
                    <span className="tabular-nums">{formatExact(resources.length)}</span>
                  </span>
                </AccordionTrigger>
                <AccordionContent className="pt-0 pb-2 text-xs">
                  <AgentContextResourceRows label={label} resources={resources} serverNames={serverNames} />
                </AccordionContent>
              </AccordionItem>
            )
          })}
        </Accordion>
      )}
    </>
  )
}

function AgentContextResourceRows({
  label,
  resources,
  serverNames
}: {
  label: string
  resources: ContextResource[]
  serverNames: ReadonlyMap<string, string>
}) {
  const { t, i18n } = useTranslation()
  return (
    <ScrollArea
      className="max-h-60"
      viewportProps={{ className: 'overflow-x-hidden', tabIndex: 0 }}
      contentProps={{ className: 'pl-8 pr-3', role: 'list', 'aria-label': label }}>
      {resources.map((resource) => {
        const name = resourceLabel(resource, serverNames)
        const tokens = resource.count?.tokens
        return (
          <div
            key={resource.id}
            role="listitem"
            className="flex min-w-0 items-center justify-between gap-3 py-1 text-muted-foreground">
            <OverflowTitle title={name}>
              <span className="min-w-0 truncate">{name}</span>
            </OverflowTitle>
            <span
              className="shrink-0 text-muted-foreground tabular-nums"
              title={[
                tokens?.toLocaleString(i18n.resolvedLanguage),
                resource.count?.precision === 'estimated' && t('chat.message.token_details.cost_estimated'),
                resource.state &&
                  t(
                    resource.state === 'loaded'
                      ? 'agent.right_pane.info.context_details.loaded'
                      : 'agent.right_pane.info.context_details.deferred'
                  )
              ]
                .filter(Boolean)
                .join(' · ')}>
              {tokens === undefined ? '—' : formatTokens(tokens)}
            </span>
          </div>
        )
      })}
    </ScrollArea>
  )
}

function AgentSessionStatsRows({
  stats,
  hasPrecedingDetails
}: {
  stats: AgentSessionStats
  hasPrecedingDetails: boolean
}) {
  const { t, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage
  const percentFormatter = useMemo(
    () => new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }),
    [locale]
  )
  const decimalFormatter = useMemo(() => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }), [locale])
  const durationFormatter = useMemo(() => createDurationFormatter(locale), [locale])

  const cacheTooltip =
    typeof stats.cacheHitRate === 'number'
      ? [
          `${t('chat.message.token_details.cache_read')} ${formatTokens(stats.cacheReadTokens)}`,
          stats.cacheWriteTokens > 0
            ? `${t('chat.message.token_details.cache_write')} ${formatTokens(stats.cacheWriteTokens)}`
            : undefined,
          `${t('chat.message.token_details.uncached')} ${formatTokens(stats.noCacheTokens)}`
        ]
          .filter(Boolean)
          .join(' · ')
      : undefined

  const tpsTooltip =
    typeof stats.tokensPerSecond === 'number'
      ? `${formatTokens(stats.measuredOutputTokens)} · ${durationFormatter(stats.generationDurationMs)}`
      : undefined

  const ttftTooltip =
    typeof stats.avgTimeFirstTokenMs === 'number'
      ? [
          typeof stats.latestTimeFirstTokenMs === 'number'
            ? t('agent.right_pane.info.session_stats.latest_ttft', {
                value: durationFormatter(stats.latestTimeFirstTokenMs)
              })
            : undefined,
          t('agent.right_pane.info.session_stats.invocation_count', { count: stats.ttftInvocationCount })
        ]
          .filter(Boolean)
          .join(' · ')
      : undefined

  const rows = [
    typeof stats.cacheHitRate === 'number'
      ? {
          id: 'cache-hit-rate',
          label: t('agent.right_pane.info.session_stats.cache_hit_rate'),
          value: percentFormatter.format(stats.cacheHitRate),
          tooltip: cacheTooltip
        }
      : null,
    typeof stats.tokensPerSecond === 'number'
      ? {
          id: 'tps',
          label: t('agent.right_pane.info.session_stats.tps'),
          value: t('chat.message.token_details.tokens_per_second_value', {
            value: decimalFormatter.format(stats.tokensPerSecond)
          }),
          tooltip: tpsTooltip
        }
      : null,
    typeof stats.avgTimeFirstTokenMs === 'number'
      ? {
          id: 'ttft',
          label: t('agent.right_pane.info.session_stats.ttft'),
          value: durationFormatter(stats.avgTimeFirstTokenMs),
          tooltip: ttftTooltip
        }
      : null
  ].filter((row): row is { id: string; label: string; value: string; tooltip: string | undefined } => row !== null)

  if (rows.length === 0) return null

  return (
    <dl
      data-testid="agent-session-stats"
      className={cn(
        'mx-3 space-y-1 text-muted-foreground',
        hasPrecedingDetails && 'border-t border-border-subtle pt-2'
      )}>
      {rows.map((row) => (
        <div key={row.id} className="flex items-center justify-between gap-3">
          <dt className="truncate">{row.label}</dt>
          <dd className="shrink-0 text-foreground tabular-nums">
            {row.tooltip ? (
              <Tooltip content={row.tooltip}>
                <span
                  tabIndex={0}
                  className="cursor-default rounded-xs focus-visible:outline focus-visible:outline-ring">
                  {row.value}
                </span>
              </Tooltip>
            ) : (
              row.value
            )}
          </dd>
        </div>
      ))}
    </dl>
  )
}
