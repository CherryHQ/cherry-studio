import { CheckCircle2, CircleStop, Loader2, ShieldAlert, XCircle } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, Tooltip } from '@cherrystudio/ui'
import { renderAgentEntityIcon } from '@renderer/components/chat/resourceList/base'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { useAgentSessionContextUsage } from '@renderer/hooks/agent/useAgentSessionContextUsage'
import { useSession } from '@renderer/hooks/agent/useSession'
import { useModelById } from '@renderer/hooks/useModel'
import { cn } from '@renderer/utils/style'
import type { AgentDelegationListItem } from '@shared/ai/agentSessionDelivery'
import { normalizeSubagentDelegation } from '@shared/ai/agentSubagentDelegation'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { UniqueModelId } from '@shared/data/types/model'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import { useSessionDelegations } from './useSessionDelegations'

type EffortLabelKey =
  | 'assistants.settings.reasoning_effort.off'
  | 'assistants.settings.reasoning_effort.minimal'
  | 'assistants.settings.reasoning_effort.low'
  | 'assistants.settings.reasoning_effort.medium'
  | 'assistants.settings.reasoning_effort.high'
  | 'assistants.settings.reasoning_effort.xhigh'
  | 'assistants.settings.reasoning_effort.max'
  | 'assistants.settings.reasoning_effort.auto'

const REASONING_EFFORT_KEY_MAP: Partial<Record<ReasoningEffortOption, EffortLabelKey>> = {
  none: 'assistants.settings.reasoning_effort.off',
  minimal: 'assistants.settings.reasoning_effort.minimal',
  low: 'assistants.settings.reasoning_effort.low',
  medium: 'assistants.settings.reasoning_effort.medium',
  high: 'assistants.settings.reasoning_effort.high',
  xhigh: 'assistants.settings.reasoning_effort.xhigh',
  max: 'assistants.settings.reasoning_effort.max',
  auto: 'assistants.settings.reasoning_effort.auto'
}

function getSelectedModelId(item: AgentDelegationListItem): UniqueModelId | null {
  if (item.localModel?.kind === 'cherry') return item.localModel.modelId
  return (item.model as UniqueModelId | null | undefined) ?? null
}

function formatNativeModelName(modelId: string | null | undefined): string | undefined {
  if (!modelId) return undefined
  const trimmed = modelId.trim()
  if (!trimmed) return undefined
  const parts = trimmed.split('/')
  return parts[parts.length - 1] || trimmed
}

function sortDelegations(items: readonly AgentDelegationListItem[]): AgentDelegationListItem[] {
  return [...items].sort((a, b) => {
    if (a.terminal !== b.terminal) return a.terminal ? 1 : -1
    return b.createdAt.localeCompare(a.createdAt)
  })
}

export function formatCompactTokenCount(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens)
}

export function SubagentContextRing({ percentage, title }: { percentage: number; title?: string }) {
  const clamped = Math.min(100, Math.max(0, percentage))
  const label = clamped >= 100 ? '100%' : `${clamped.toFixed(1)}%`
  const r = 5.2
  const circumference = 2 * Math.PI * r
  const strokeDashoffset = circumference * (1 - clamped / 100)
  const colorClass = clamped >= 85 ? 'text-error' : clamped >= 65 ? 'text-warning' : 'text-info'

  return (
    <span
      title={title ?? label}
      className={cn('inline-flex shrink-0 items-center gap-1 text-[11px] font-medium tabular-nums', colorClass)}>
      <svg className="size-3.5 -rotate-90" viewBox="0 0 14 14" aria-hidden="true">
        <circle cx="7" cy="7" r={r} fill="none" stroke="currentColor" strokeWidth="1.8" className="opacity-20" />
        <circle
          cx="7"
          cy="7"
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={strokeDashoffset}
        />
      </svg>
      <span>{label}</span>
    </span>
  )
}

export function SubagentModelPill({ label, title }: { label: string; title?: string }) {
  return (
    <span
      title={title ?? label}
      className="inline-flex max-w-[104px] shrink-0 items-center truncate rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-medium leading-4 text-muted-foreground">
      {label}
    </span>
  )
}

function SubagentDelegationRow({
  item,
  targetAgent,
  onSelect,
  onCancel
}: {
  item: AgentDelegationListItem
  targetAgent?: AgentEntity
  onSelect: (item: AgentDelegationListItem) => void
  onCancel?: (item: AgentDelegationListItem) => Promise<void> | void
}) {
  const { t } = useTranslation()
  const [cancelling, setCancelling] = useState(false)
  const selectedModelId = getSelectedModelId(item)
  const { model } = useModelById(selectedModelId)
  const contextUsage = useAgentSessionContextUsage(item.targetSessionId)

  const title = item.sessionName || item.agentName || t('message.tools.sessionCreate.untitled')
  const modelLabel =
    formatNativeModelName(item.activeModelName) ??
    model?.name ??
    (item.localModel?.kind === 'native' ? formatNativeModelName(item.localModel.modelId) : undefined) ??
    formatNativeModelName(contextUsage.usage?.model)
  const effortKey = item.delivery.reasoningEffort ? REASONING_EFFORT_KEY_MAP[item.delivery.reasoningEffort] : undefined
  const effortLabel = effortKey ? t(effortKey) : undefined
  const tooltipParts = [item.agentName, modelLabel, effortLabel].filter(Boolean)
  const metaTooltip = tooltipParts.join(' · ')

  const usedTokens = contextUsage.usage?.used?.tokens
  const maxTokens = contextUsage.maxTokens
  const usagePercentage =
    typeof usedTokens === 'number' && typeof maxTokens === 'number' && maxTokens > 0
      ? Math.min(100, Math.max(0, (usedTokens / maxTokens) * 100))
      : null

  const hasPendingApproval = !item.terminal && (item.approvals.length > 0 || (item.reviewingApprovals?.length ?? 0) > 0)
  const isCancelled = item.delivery.error?.code === 'CANCELLED' || item.delivery.outcome === 'interrupted'
  const isFailed = !isCancelled && (item.delivery.outcome === 'failed' || item.delivery.status === 'failed')

  let statusIcon = <CheckCircle2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
  let attentionBadge: string | undefined
  let attentionBadgeClass = 'text-muted-foreground'

  if (hasPendingApproval) {
    statusIcon = <ShieldAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
    attentionBadge =
      item.approvals.length > 0
        ? t('chat.message.flow.status.awaiting_input')
        : t('agent.delegation.reviewing_permission')
    attentionBadgeClass = 'border-warning-border bg-warning-subtle text-warning-subtle-foreground'
  } else if (isCancelled) {
    statusIcon = <CircleStop className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    attentionBadge = t('message.tools.cancelled')
  } else if (isFailed) {
    statusIcon = <XCircle className="size-3.5 shrink-0 text-error" aria-hidden="true" />
    attentionBadge = t('message.tools.error')
    attentionBadgeClass = 'border-error-border bg-error-subtle text-error-subtle-foreground'
  } else if (!item.terminal) {
    statusIcon = <Loader2 className="size-3.5 shrink-0 motion-safe:animate-spin text-info" aria-hidden="true" />
  }

  const handleCancel = async () => {
    if (!onCancel || cancelling) return
    setCancelling(true)
    try {
      await onCancel(item)
    } finally {
      setCancelling(false)
    }
  }

  return (
    <div className="group flex min-h-8 items-center gap-1 rounded-lg px-1 py-0.5 transition-colors hover:bg-accent/70">
      <button
        type="button"
        data-testid="right-pane-subagent-item"
        title={title}
        onClick={() => onSelect(item)}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm px-1 py-1 text-left">
        {statusIcon}
        {targetAgent ? (
          <span className="flex shrink-0 items-center" data-testid="subagent-agent-logo" aria-hidden="true">
            {renderAgentEntityIcon('emoji', targetAgent, null, 15)}
          </span>
        ) : null}
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium leading-5 text-foreground">{title}</span>
        <span className="flex shrink-0 items-center gap-1.5">
          {attentionBadge ? (
            <Badge
              variant="outline"
              className={cn('h-4.5 shrink-0 px-1.5 font-normal text-[10px]', attentionBadgeClass)}>
              {attentionBadge}
            </Badge>
          ) : usagePercentage !== null ? (
            <SubagentContextRing
              percentage={usagePercentage}
              title={
                typeof usedTokens === 'number'
                  ? `${formatCompactTokenCount(usedTokens)} / ${formatCompactTokenCount(maxTokens!)}`
                  : undefined
              }
            />
          ) : typeof usedTokens === 'number' ? (
            <span className="shrink-0 text-[11px] font-medium tabular-nums text-muted-foreground">
              {formatCompactTokenCount(usedTokens)}
            </span>
          ) : null}
          {modelLabel ? <SubagentModelPill label={modelLabel} title={metaTooltip || modelLabel} /> : null}
        </span>
      </button>
      {!item.terminal && onCancel ? (
        <Tooltip content={t('common.cancel')}>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('common.cancel')}
            disabled={cancelling}
            onClick={() => void handleCancel()}
            className="size-6 shrink-0 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100">
            <CircleStop className="size-3.5" />
          </Button>
        </Tooltip>
      ) : null}
    </div>
  )
}

export function AgentSubagentsList({
  delegations,
  onSelect,
  onCancel
}: {
  delegations: readonly AgentDelegationListItem[]
  onSelect?: (item: AgentDelegationListItem) => void
  onCancel?: (item: AgentDelegationListItem) => Promise<void> | void
}) {
  const { agents } = useAgents({ includeDisabledLocal: true })
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]))
  const sorted = sortDelegations(delegations)

  return (
    <div className="space-y-0.5" data-testid="right-pane-subagents-list">
      {sorted.map((item) => (
        <SubagentDelegationRow
          key={item.requestId}
          item={item}
          targetAgent={agentsById.get(item.agentId)}
          onSelect={(row) => onSelect?.(row)}
          onCancel={onCancel}
        />
      ))}
    </div>
  )
}

/**
 * Toolbar status dot for delegated subagents. Gated on subagent configuration or
 * active in-flight delegations so single-agent sessions avoid extra polling IPC traffic on mount.
 */
export function useSessionDelegationsIndicator(sessionId?: string, agentId?: string): 'warning' | 'active' | undefined {
  const { session } = useSession(sessionId ?? null)
  const configuredMembers =
    normalizeSubagentDelegation(session?.subagentDelegation ?? undefined, agentId)?.members ?? []
  const [latchedSessionId, setLatchedSessionId] = useState<string | null>(null)
  const shouldSubscribe = Boolean(sessionId) && (configuredMembers.length > 0 || latchedSessionId === sessionId)
  const { delegations } = useSessionDelegations(shouldSubscribe ? sessionId : null)
  const hasInFlight = delegations.some((item) => !item.terminal)

  useEffect(() => {
    if (!sessionId) {
      setLatchedSessionId(null)
      return
    }
    if (hasInFlight) {
      if (latchedSessionId !== sessionId) setLatchedSessionId(sessionId)
    } else if (configuredMembers.length === 0 && latchedSessionId === sessionId) {
      setLatchedSessionId(null)
    }
  }, [configuredMembers.length, hasInFlight, latchedSessionId, sessionId])

  if (
    delegations.some(
      (item) => !item.terminal && (item.approvals.length > 0 || (item.reviewingApprovals?.length ?? 0) > 0)
    )
  ) {
    return 'warning'
  }
  if (hasInFlight) return 'active'
  return undefined
}
