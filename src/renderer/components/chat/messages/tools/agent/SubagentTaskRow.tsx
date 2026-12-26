import { CheckCircle2, ChevronRight, Circle, CircleStop, Loader2, TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { type CanonicalToolCall, isPlainRecord, nonEmptyString } from '@cherrystudio/agent-runtime/tools'
import { Button, Tooltip } from '@cherrystudio/ui'
import { AssistantAvatarImage, AvatarGlyph } from '@renderer/components/Avatar/AssistantAvatarImage'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { useTextOverflow } from '@renderer/hooks/useTextOverflow'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { cn } from '@renderer/utils/style'
import { deriveCherryIpAvatar } from '@shared/utils/cherryIpAvatar'

import { useOptionalIsAgentToolFlowActive, useOptionalMessageListMeta } from '../../MessageListProvider'
import type { ToolInput } from '../shared/agentToolTypes'
import type { ToolStatus } from '../shared/GenericTools'

export interface SubagentTaskRowProps {
  toolCallId?: string
  toolName?: string
  title: string
  input?: ToolInput | Record<string, unknown>
  canonicalTool?: CanonicalToolCall
  status?: ToolStatus
  hasError?: boolean
  selected?: boolean
  onOpenFlow: () => void
}

function SubagentAvatar({ agentId, role, fallback }: { agentId?: string; role?: string; fallback: string }) {
  const { agents } = useAgents({ includeDisabledLocal: true })
  const named = !agentId && role ? agents.filter((agent) => agent.name === role) : []
  const agent = agentId ? agents.find((agent) => agent.id === agentId) : named.length === 1 ? named[0] : undefined
  const emoji = agent ? getAgentAvatarFromConfiguration(agent.configuration, undefined, agent.id) : fallback
  return (
    <AssistantAvatarImage
      src={agent?.avatarSrc}
      alt=""
      size={16}
      className="rounded-full object-cover"
      fallback={<AvatarGlyph emoji={emoji} size={16} />}
    />
  )
}

export function SubagentTaskRow({
  toolCallId,
  input,
  canonicalTool,
  status,
  hasError = false,
  title,
  selected,
  onOpenFlow
}: SubagentTaskRowProps) {
  const { t } = useTranslation()
  const [titleRef, titleOverflows] = useTextOverflow<HTMLSpanElement>(title)
  const isToolFlowActive = useOptionalIsAgentToolFlowActive()
  const listMeta = useOptionalMessageListMeta()
  const isSelected = selected ?? (toolCallId ? (isToolFlowActive?.(toolCallId) ?? false) : false)
  const args: Record<string, unknown> = isPlainRecord(input) ? input : {}
  const subagent = canonicalTool?.kind === 'subagent' ? canonicalTool : undefined
  const agentId = nonEmptyString(args.agentId ?? args.agent_id)
  const role = nonEmptyString(subagent?.subagentType ?? args.subagent_type)
  const fallback = deriveCherryIpAvatar(toolCallId || title)
  const requestedModel = nonEmptyString(subagent?.model) ?? nonEmptyString(args.model)
  const modelBadgeLabel = requestedModel
    ? t('message.tools.subagent.requestedModel', { model: requestedModel })
    : listMeta?.activeModelLabel
  const subagentBadgeIcon = listMeta?.subagentBadgeIcon
  const running = status === 'streaming' || status === 'invoking'
  const stopped = status === 'cancelled'
  const failed = hasError || status === 'error'
  const working = !failed && !stopped && (running || status === 'pending')
  const Icon = failed
    ? TriangleAlert
    : working
      ? Loader2
      : status === 'done'
        ? CheckCircle2
        : stopped
          ? CircleStop
          : Circle
  const label = canonicalTool?.turnEnded
    ? t('local_agents.tool_result_unknown')
    : failed
      ? t('message.tools.status.failed')
      : running
        ? t('message.tools.status.running')
        : status === 'done'
          ? t('common.completed')
          : stopped
            ? t('message.tools.cancelled')
            : t('message.tools.pending')

  return (
    <Tooltip content={title} delay={600} isOpen={titleOverflows ? undefined : false} asChild>
      <Button
        variant="ghost"
        aria-pressed={isSelected}
        onClick={onOpenFlow}
        className={cn(
          'h-8 w-full justify-start gap-2 rounded-lg px-2 text-sm font-normal hover:bg-accent/70',
          (working || stopped) && 'text-muted-foreground',
          isSelected && 'bg-accent'
        )}>
        <span className="flex shrink-0 items-center">
          <Icon
            aria-hidden="true"
            className={cn(
              'lucide-custom size-3.5',
              failed ? 'text-error' : working ? 'text-info motion-safe:animate-spin' : 'text-muted-foreground'
            )}
          />
        </span>
        <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
          {agentId || role ? (
            <SubagentAvatar agentId={agentId} role={role} fallback={fallback} />
          ) : subagentBadgeIcon ? (
            <span className="flex shrink-0 items-center" data-testid="inline-subagent-agent-logo">
              {subagentBadgeIcon}
            </span>
          ) : (
            <AvatarGlyph emoji={fallback} size={16} />
          )}
        </span>
        {working ? (
          <span
            ref={titleRef}
            className="min-w-0 flex-1 truncate text-left text-[13px] font-medium text-muted-foreground">
            {title}
          </span>
        ) : (
          <span ref={titleRef} className="min-w-0 flex-1 truncate text-left text-[13px] font-medium text-foreground">
            {title}
          </span>
        )}
        {modelBadgeLabel && (
          <span
            className="inline-flex max-w-[160px] shrink-0 items-center truncate rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-medium leading-4 text-muted-foreground"
            title={requestedModel || modelBadgeLabel}>
            {modelBadgeLabel}
          </span>
        )}
        {status === 'done' && !failed && !canonicalTool?.turnEnded ? (
          <span className="sr-only">{label}</span>
        ) : (
          <span
            className={cn(
              'shrink-0 text-xs',
              failed ? 'text-error' : working ? 'text-foreground-tertiary' : 'text-muted-foreground'
            )}>
            {label}
          </span>
        )}
        <ChevronRight aria-hidden="true" className="lucide-custom size-3.5 shrink-0 text-muted-foreground" />
      </Button>
    </Tooltip>
  )
}
