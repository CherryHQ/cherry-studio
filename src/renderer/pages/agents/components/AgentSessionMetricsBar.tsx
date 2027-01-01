import { ChevronDown, ChevronUp } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { usePreference } from '@data/hooks/usePreference'
import ComposerFloatingCapsule from '@renderer/components/composer/ComposerFloatingCapsule'
import { useAgentSessionStats } from '@renderer/hooks/agent/useAgentSessionStats'
import type { MessagePartRows } from '@renderer/utils/message/messagePartRows'
import { hasAgentSessionStats, type AgentSessionStats } from '@shared/ai/agentSessionStats'
import type { CherryUIMessage } from '@shared/data/types/message'

import { buildAgentSessionMetrics, type AgentSessionMetrics } from '../sessionMetrics'

interface AgentSessionMetricsBarProps {
  sessionId?: string
  messages: readonly CherryUIMessage[]
  partsByMessageId: MessagePartRows
  /** Older history is not loaded yet, so counts and token sums cover only the loaded messages. */
  partial?: boolean
}

/**
 * The main-process aggregate wins over the message summation: it counts non-gateway local turns,
 * excludes gateway double counts, and keeps the invocation time-to-first-token that runtime-format
 * message stats no longer carry.
 */
function mergeAggregate(counted: AgentSessionMetrics, aggregate: AgentSessionStats | null): AgentSessionMetrics {
  if (!aggregate || !hasAgentSessionStats(aggregate)) return counted
  const inputTokens = aggregate.cacheReadTokens + aggregate.cacheWriteTokens + aggregate.noCacheTokens
  return {
    ...counted,
    // A stats-less completed turn in the transcript still means the sums are lower bounds: the
    // aggregate cannot prove that every completed turn is represented, so keep the marker.
    ...(inputTokens > 0 ? { inputTokens } : {}),
    ...(aggregate.cacheHitRate !== null ? { cacheHitRate: aggregate.cacheHitRate } : {}),
    ...(aggregate.avgTimeFirstTokenMs !== null ? { timeFirstTokenMs: aggregate.avgTimeFirstTokenMs } : {}),
    ...(aggregate.tokensPerSecond !== null ? { tokensPerSecond: aggregate.tokensPerSecond } : {})
  }
}

export function AgentSessionMetricsBar({
  sessionId,
  messages,
  partsByMessageId,
  partial = false
}: AgentSessionMetricsBarProps) {
  const { t, i18n } = useTranslation()
  const [showMetricsBar] = usePreference('agent.session.show_metrics_bar')
  const [expanded, setExpanded] = useState(false)
  // The caller hands over new collections whenever history changes, so the visibility gate has to live
  // inside the memo: aggregating first and discarding the result would traverse the transcript on every
  // update while the bar is hidden.
  const counted = useMemo(
    () => (showMetricsBar ? buildAgentSessionMetrics(messages, partsByMessageId) : null),
    [showMetricsBar, messages, partsByMessageId]
  )
  const aggregate = useAgentSessionStats(showMetricsBar ? sessionId : undefined)
  const metrics = useMemo(() => (counted ? mergeAggregate(counted, aggregate) : null), [counted, aggregate])

  const compactFormatter = useMemo(
    () => new Intl.NumberFormat(i18n.resolvedLanguage, { notation: 'compact', maximumFractionDigits: 1 }),
    [i18n.resolvedLanguage]
  )
  // Compact rounding can overstate a lower bound (25,960 reads as 26K), so a partial history shows exact counts.
  const exactFormatter = useMemo(() => new Intl.NumberFormat(i18n.resolvedLanguage), [i18n.resolvedLanguage])
  const decimalFormatter = useMemo(
    () => new Intl.NumberFormat(i18n.resolvedLanguage, { maximumFractionDigits: 1 }),
    [i18n.resolvedLanguage]
  )
  const percentFormatter = useMemo(
    () => new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'percent', maximumFractionDigits: 0 }),
    [i18n.resolvedLanguage]
  )

  if (!showMetricsBar || !counted || !metrics || messages.length === 0) return null

  const unavailable = t('chat.message.token_details.unavailable')
  // While older history is unloaded the sums are lower bounds, so mark them as such.
  const atLeast = partial ? '≥' : ''
  // Token sums are lower bounds too when some completed turns carry no recorded usage.
  const tokenAtLeast = partial || metrics.usageIncomplete ? '≥' : ''
  const formatTokens = (value?: number) =>
    value === undefined
      ? unavailable
      : `${tokenAtLeast}${(partial || metrics.usageIncomplete ? exactFormatter : compactFormatter).format(value)}`
  // Rates and timings average over the loaded messages only, and skip turns with no recorded stats
  // (copied fork history); mark them approximate in both cases.
  const approx = partial || metrics.usageIncomplete ? '~' : ''
  const formatFirstToken = (ms?: number) =>
    ms === undefined ? unavailable : `${approx}${decimalFormatter.format(ms / 1000)}s`
  const formatThroughput = (value?: number) =>
    value === undefined
      ? unavailable
      : t('chat.message.token_details.tokens_per_second_value', { value: `${approx}${decimalFormatter.format(value)}` })
  const formatCacheHit = (value?: number) =>
    value === undefined ? unavailable : `${approx}${percentFormatter.format(value)}`

  const summary = [
    t('agent.session.metrics.turns', { value: `${atLeast}${metrics.turns}` }),
    t('agent.session.metrics.steps', { value: `${atLeast}${metrics.toolSteps}` }),
    t('agent.session.metrics.input', { value: formatTokens(metrics.inputTokens) }),
    t('agent.session.metrics.cache_hit', { value: formatCacheHit(metrics.cacheHitRate) }),
    t('agent.session.metrics.first_token', { value: formatFirstToken(metrics.timeFirstTokenMs) }),
    formatThroughput(metrics.tokensPerSecond)
  ].join(' · ')

  const tooltip = [
    t('agent.session.metrics.scope'),
    partial ? t('agent.session.metrics.partial') : undefined,
    metrics.usageIncomplete ? t('agent.session.metrics.usage_incomplete') : undefined
  ]
    .filter(Boolean)
    .join(' ')

  const details = [
    { label: t('chat.message.token_details.output'), value: formatTokens(metrics.outputTokens) },
    { label: t('chat.message.token_details.cache_read'), value: formatTokens(metrics.cacheReadTokens) },
    { label: t('chat.message.token_details.cache_write'), value: formatTokens(metrics.cacheWriteTokens) }
  ]

  return (
    <div
      className="pointer-events-none flex w-full flex-col items-center gap-1 px-4 pb-2"
      data-testid="agent-session-metrics-bar"
      role="region"
      aria-label={t('agent.session.metrics.label')}>
      <ComposerFloatingCapsule className="max-w-full">
        <button
          type="button"
          aria-expanded={expanded}
          title={tooltip}
          aria-label={`${summary}. ${
            expanded ? t('chat.message.token_details.less_details') : t('chat.message.token_details.more_details')
          }`}
          onClick={() => setExpanded((value) => !value)}
          className="flex min-w-0 items-center gap-2 tabular-nums">
          <span className="truncate text-muted-foreground">{summary}</span>
          {expanded ? <ChevronUp size={14} className="shrink-0" /> : <ChevronDown size={14} className="shrink-0" />}
        </button>
      </ComposerFloatingCapsule>
      {expanded && (
        <ComposerFloatingCapsule className="h-auto flex-wrap gap-x-4 gap-y-1 py-1.5 text-xs tabular-nums">
          {details.map((detail) => (
            <span key={detail.label}>
              <span className="text-muted-foreground">{detail.label} </span>
              {detail.value}
            </span>
          ))}
          {/* The collapsed summary ellipsizes in a narrow pane, so repeat every figure here. */}
          <span className="w-full break-words" data-testid="agent-session-metrics-full-summary">
            {summary}
          </span>
          <span className="w-full text-muted-foreground">{t('agent.session.metrics.scope')}</span>
          <span className="w-full text-muted-foreground">{t('agent.session.metrics.note')}</span>
          {partial && <span className="w-full text-muted-foreground">{t('agent.session.metrics.partial')}</span>}
          {metrics.usageIncomplete && (
            <span className="w-full text-muted-foreground">{t('agent.session.metrics.usage_incomplete')}</span>
          )}
        </ComposerFloatingCapsule>
      )}
    </div>
  )
}
