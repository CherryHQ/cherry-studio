import { Check, Ellipsis, Pause } from 'lucide-react'
import { type ReactNode, useId } from 'react'
import { useTranslation } from 'react-i18next'

import { Tooltip } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'
import type { RedactionFlowEdge, RedactionOverviewStats } from '@shared/data/types/redaction'

import { ProviderIcon, SourceIcon } from './RedactionIndicators'

interface FlowNode {
  id: string
  name: string
  count: number
  icon: ReactNode
  summary?: string
}

function groupProviders(edges: RedactionFlowEdge[]) {
  const providers = new Map<string, FlowNode>()
  for (const { providerId, providerName, redactedCount } of edges) {
    const node = providers.get(providerId)
    if (node) node.count += redactedCount
    else
      providers.set(providerId, {
        id: providerId,
        name: providerName,
        count: redactedCount,
        icon: <ProviderIcon id={providerId} />
      })
  }
  return [...providers.values()].sort((a, b) => b.count - a.count)
}

function Endpoints({ nodes }: { nodes: FlowNode[] }) {
  const { t } = useTranslation()
  const overflow = nodes.length > 3 ? nodes.slice(2) : []
  const visible = overflow.length
    ? [
        ...nodes.slice(0, 2),
        {
          id: 'overflow',
          name: t('settings.redaction.flow.more_items', { count: overflow.length }),
          count: overflow.reduce((sum, item) => sum + item.count, 0),
          icon: <Ellipsis className="size-4" />,
          summary: overflow
            .map(({ name, count, summary }) => [name, count.toLocaleString(), summary].filter(Boolean).join(' · '))
            .join('\n')
        }
      ]
    : nodes
  return (
    <div className="grid h-28 min-w-0 auto-rows-fr">
      {visible.map((node) => (
        <Tooltip
          key={node.id}
          asChild
          content={
            <span className="flex flex-col gap-1 whitespace-pre-line">
              <span>
                {node.name} · {t('settings.redaction.overview.stat_redacted')} {node.count.toLocaleString()}
              </span>
              {node.summary}
            </span>
          }>
          <span
            tabIndex={0}
            className={cn(
              'relative flex min-w-0 cursor-help items-center gap-1.5 rounded-md',
              visible.length === 1 && 'justify-center'
            )}>
            <span
              className={cn(
                'flex shrink-0 items-center justify-center',
                visible.length === 1 && 'size-9 rounded-xl border border-border bg-background'
              )}>
              {node.icon}
            </span>
            <span
              className={cn(
                'min-w-0 text-xs font-medium',
                visible.length === 1 && 'absolute inset-x-0 top-[calc(50%+24px)] text-center'
              )}>
              <span className="block truncate">{node.name}</span>
              <span className="block truncate text-[11px] font-normal text-muted-foreground tabular-nums">
                <span className="sr-only">{t('settings.redaction.overview.stat_redacted')} </span>
                {node.count.toLocaleString()}
              </span>
              {node.summary && <span className="sr-only">{node.summary}</span>}
            </span>
          </span>
        </Tooltip>
      ))}
    </div>
  )
}

function FlowLines({ count, outgoing, active }: { count: number; outgoing: boolean; active: boolean }) {
  const lanes = Math.min(3, Math.max(1, count))
  return (
    <g className={outgoing && active ? 'text-success' : 'text-muted-foreground'} fill="none" stroke="currentColor">
      {Array.from({ length: lanes }, (_, lane) => {
        const y = ((lane + 0.5) * 112) / lanes
        const center = 56 + (lane - (lanes - 1) / 2) * 16
        const offsets = lanes === 1 ? [-24, -12, 0, 12, 24] : [-5, 0, 5]
        return offsets.map((offset) => {
          const edgeY = y + offset / 6
          const gateY = center + offset
          const d = outgoing
            ? `M150 ${gateY} C218 ${gateY} 230 ${edgeY} 300 ${edgeY}`
            : `M0 ${edgeY} C70 ${edgeY} 82 ${gateY} 150 ${gateY}`
          return (
            <g key={`${lane}-${offset}`}>
              <path d={d} strokeOpacity={offset ? 0.28 : 0.56} vectorEffect="non-scaling-stroke" />
              {active && offset === 0 && (
                <path
                  d={d}
                  pathLength={100}
                  strokeWidth={2.5}
                  strokeLinecap="round"
                  strokeDasharray="2 29 2 67"
                  className={outgoing ? 'redaction-stream-out' : 'redaction-stream-in'}
                />
              )}
            </g>
          )
        })
      })}
    </g>
  )
}

export function RedactionFlowDiagram({ overview, enabled }: { overview?: RedactionOverviewStats; enabled: boolean }) {
  const { t } = useTranslation()
  const id = useId()
  const sources = (overview?.sources ?? []).map((source) => ({
    id: `${source.sourceType}:${source.sourceName}`,
    name: source.sourceName,
    count: source.redactedCount,
    icon: <SourceIcon source={source.sourceType} />,
    summary: source.redactedCount
      ? t('settings.redaction.hero.source_summary_redacted', {
          checked: source.checkedRequestCount,
          redacted: source.redactedRequestCount,
          ruleOnly: source.ruleOnlyCount
        })
      : t('settings.redaction.hero.source_summary_clean', { checked: source.checkedRequestCount })
  }))
  const providers = groupProviders(overview?.flowEdges ?? [])
  const hasData = sources.length > 0
  const active = enabled && hasData

  return (
    <figure className="min-w-0">
      <div
        className={cn(
          'grid items-center',
          sources.length > 1 || providers.length > 1
            ? 'grid-cols-[27%_minmax(0,1fr)_27%] gap-x-2'
            : 'grid-cols-[22%_1fr_22%]'
        )}>
        <Endpoints nodes={sources} />
        <div className="relative flex h-28 items-center justify-center">
          <svg aria-hidden className="absolute inset-0 size-full" viewBox="0 0 300 112" preserveAspectRatio="none">
            <defs>
              <pattern id={id} width="12" height="12" patternUnits="userSpaceOnUse">
                <circle cx="6" cy="6" r="0.9" className="fill-border" />
              </pattern>
            </defs>
            <rect width="300" height="112" fill={`url(#${id})`} />
            {hasData && (
              <g key={overview?.checkedRequestCount}>
                <FlowLines count={sources.length} outgoing={false} active={active} />
                <FlowLines count={providers.length} outgoing active={active} />
              </g>
            )}
          </svg>
          <div className="relative flex size-20 items-center justify-center" aria-hidden>
            <svg
              viewBox="0 0 80 80"
              className={cn('absolute size-full', enabled ? 'text-success' : 'text-muted-foreground')}>
              <path
                id={id + '-shield'}
                d="M40 8 C49 14 57 16 66 18 V36 Q66 59 40 72 Q14 59 14 36 V18 C23 16 31 14 40 8Z"
                className="fill-background"
                stroke="currentColor"
                strokeWidth="1.5"
              />
              <use href={'#' + id + '-shield'} transform="translate(-6 -6) scale(1.15)" fill="none" opacity="0.16" />
            </svg>
            <ProviderIcon id="cherry" className="relative mb-1 size-8 [--icon-neutral-background:transparent]" />
            <span
              className={cn(
                'absolute right-2 bottom-2 flex size-5 items-center justify-center rounded-full border-2 border-background',
                enabled ? 'bg-success text-primary-foreground' : 'bg-muted text-muted-foreground'
              )}>
              {enabled ? <Check className="size-3 text-current" strokeWidth={3} /> : <Pause className="size-3" />}
            </span>
          </div>
        </div>
        <Endpoints nodes={providers} />
      </div>
      <figcaption className="mt-2 text-center text-xs text-muted-foreground">
        {!enabled
          ? t('settings.redaction.overview.inactive_title')
          : !overview
            ? t('common.loading')
            : hasData
              ? t('settings.redaction.flow.center_caption')
              : t('settings.redaction.flow.empty')}
      </figcaption>
    </figure>
  )
}
