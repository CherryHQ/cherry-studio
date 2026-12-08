import { startCase } from 'es-toolkit'
import type { TFunction } from 'i18next'
import { ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type {
  ContextCategoryKey,
  ContextResource,
  ContextTokenCount,
  OperationResult,
  ThreadContextUsage
} from '@cherrystudio/agent-runtime'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, ScrollArea } from '@cherrystudio/ui'
import { ContextUsageSummary } from '@renderer/components/chat/contextUsage'
import type { AgentSessionContextUsageUnavailableReason } from '@renderer/hooks/agent/useAgentSessionContextUsage'
import { useMcpServers } from '@renderer/hooks/useMcpServer'
import { cn } from '@renderer/utils/style'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'
import type { ContextUsageDisplayFormat } from '@shared/data/preference/preferenceTypes'

const CATEGORY_KEYS: Record<ContextCategoryKey | 'buffer' | 'free', string> = {
  'system-prompt': 'agent.right_pane.info.context_categories.system_prompt',
  'system-tools': 'agent.right_pane.info.context_categories.system_tools',
  'mcp-tools': 'agent.right_pane.info.context_categories.mcp_tools',
  'mcp-instructions': 'agent.right_pane.info.context_categories.mcp_instructions',
  'memory-files': 'agent.right_pane.info.context_categories.memory_files',
  agents: 'agent.right_pane.info.context_categories.custom_agents',
  messages: 'agent.right_pane.info.context_categories.messages',
  skills: 'agent.right_pane.info.context_categories.skills',
  other: 'agent.right_pane.info.context_categories.plugins',
  buffer: 'agent.right_pane.info.context_categories.compact_buffer',
  free: 'agent.right_pane.info.context_categories.free_space'
}
const CATEGORY_KIND_ORDER = { used: 0, buffer: 1, free: 2, deferred: 3 }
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

const UNAVAILABLE_LABEL_KEYS: Record<AgentSessionContextUsageUnavailableReason, string> = {
  compacted: 'agent.right_pane.info.context_details.unavailable_compacted',
  'model-changed': 'agent.right_pane.info.context_details.unavailable_model_changed',
  reset: 'agent.right_pane.info.context_details.unavailable_reset',
  unsupported: 'agent.right_pane.info.context_details.unsupported',
  'unknown-window': 'agent.right_pane.info.context_details.unavailable_window',
  'read-failed': 'agent.right_pane.info.context_details.read_failed'
}

interface AgentContextUsageSummaryProps {
  usage: ThreadContextUsage | null
  percentage: number | null
  status?: OperationResult<ThreadContextUsage>['status'] | null
  measuredAt?: number | null
  unavailableReason?: AgentSessionContextUsageUnavailableReason | null
  className?: string
  isCompacting?: boolean
  modelName?: string
  /** Native session cost reported by a local CLI runtime. */
  cost?: { amount: number; currency: string } | null
  /** The composer shows only the total; the status pane includes native details. */
  showCategories?: boolean
  tokenFormat?: ContextUsageDisplayFormat
}

export function AgentContextUsageSummary({
  usage,
  percentage,
  status,
  measuredAt,
  unavailableReason,
  className,
  isCompacting = false,
  modelName,
  cost,
  showCategories = true,
  tokenFormat
}: AgentContextUsageSummaryProps) {
  const { t, i18n } = useTranslation()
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
        ...(['reserved', 'free'] as const).flatMap((key) => {
          const count = usage?.[key]
          const kind = key === 'reserved' ? ('buffer' as const) : ('free' as const)
          return count
            ? [{ id: key, label: categoryLabel(t, kind), kind, ...count, color: 'var(--border-strong)' }]
            : []
        })
      ]
        .filter((category) => category.tokens > 0)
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
          segments: categories.filter((category) => category.kind === 'used' || category.kind === 'buffer')
        }
      : null
  const effectiveUnavailableReason = unavailableReason ?? (usage && !usage.used ? 'compacted' : null)
  const measuredLabel =
    measuredAt != null
      ? t('agent.right_pane.info.context_details.last_measured', {
          time: new Date(measuredAt).toLocaleTimeString(i18n?.resolvedLanguage, {
            hour: '2-digit',
            minute: '2-digit'
          })
        })
      : null
  return (
    <ContextUsageSummary
      title={t(showCategories ? 'agent.right_pane.info.context' : 'agent.right_pane.info.context_usage')}
      emptyLabel={
        usage?.used
          ? t('chat.message.token_details.tokens', { value: formatExact(usage.used.tokens) })
          : effectiveUnavailableReason
            ? t(UNAVAILABLE_LABEL_KEYS[effectiveUnavailableReason])
            : status === 'unsupported'
              ? t('agent.right_pane.info.context_usage_unsupported')
              : usage
                ? t('agent.right_pane.info.context_details.unavailable')
                : t('common.unknown')
      }
      data={data}
      className={className}
      summaryClassName={showCategories ? 'px-3' : undefined}
      collapsible={showCategories}
      tokenFormat={tokenFormat}
      description={[
        usage?.breakdown?.coverage === 'partial' && t('agent.right_pane.info.context_details.partial'),
        usage?.basis === 'last-request' && t('agent.right_pane.info.context_details.last_request'),
        measuredLabel
      ]
        .filter(Boolean)
        .join(' · ')}
      isBusy={isCompacting}>
      {measuredLabel && <p className={cn('text-muted-foreground', showCategories && 'px-3')}>{measuredLabel}</p>}
      {showCategories && (
        <AgentContextUsageDetails categories={categories} resources={usage?.resources} windowTokens={windowTokens} />
      )}
      {cost && costFormatter ? (
        <div
          className={cn(
            'flex items-center justify-between gap-3 border-t border-border-subtle pt-2 text-muted-foreground',
            showCategories && 'mx-3'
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
                      <span className="truncate" title={category.label}>
                        {category.label}
                      </span>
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
            <span className="min-w-0 truncate" title={name}>
              {name}
            </span>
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
