import { ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { type CanonicalToolCall, isPlainRecord, nonEmptyString } from '@cherrystudio/agent-runtime/tools'
import { Button, Tooltip } from '@cherrystudio/ui'
import { AssistantAvatarImage, AvatarGlyph } from '@renderer/components/Avatar/AssistantAvatarImage'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { cn } from '@renderer/utils/style'
import { CHERRY_IP_COLOR_IDS, CHERRY_IP_OUTFIT_IDS, tagCherryIpAvatar } from '@shared/utils/cherryIpAvatar'

import { useOptionalIsAgentToolFlowActive } from '../../MessageListProvider'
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

function fallbackAvatar(seed: string) {
  let hash = 0
  for (const char of seed) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0
  return tagCherryIpAvatar(
    CHERRY_IP_OUTFIT_IDS[hash % CHERRY_IP_OUTFIT_IDS.length],
    CHERRY_IP_COLOR_IDS[Math.floor(hash / CHERRY_IP_OUTFIT_IDS.length) % CHERRY_IP_COLOR_IDS.length]
  )
}

function SubagentAvatar({ agentId, role, fallback }: { agentId?: string; role?: string; fallback: string }) {
  const { agents } = useAgents({ includeDisabledLocal: true })
  const named = !agentId && role ? agents.filter((agent) => agent.name === role) : []
  const agent = agentId ? agents.find((agent) => agent.id === agentId) : named.length === 1 ? named[0] : undefined
  const avatar = agent?.configuration?.avatar
  return (
    <AssistantAvatarImage
      src={agent?.avatarSrc}
      alt=""
      size={16}
      className="rounded-full object-cover"
      fallback={<AvatarGlyph emoji={(typeof avatar === 'string' && avatar.trim()) || fallback} size={16} />}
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
  const isToolFlowActive = useOptionalIsAgentToolFlowActive()
  const isSelected = selected ?? (toolCallId ? (isToolFlowActive?.(toolCallId) ?? false) : false)
  const args: Record<string, unknown> = isPlainRecord(input) ? input : {}
  const subagent = canonicalTool?.kind === 'subagent' ? canonicalTool : undefined
  const agentId = nonEmptyString(args.agentId ?? args.agent_id)
  const role = nonEmptyString(subagent?.subagentType ?? args.subagent_type)
  const fallback = fallbackAvatar(toolCallId || title)
  const requestedModel = nonEmptyString(subagent?.model) ?? nonEmptyString(args.model)
  const running = status === 'streaming' || status === 'invoking'
  const stopped = status === 'cancelled'
  const failed = hasError || status === 'error'
  const working = !failed && !stopped && (running || status === 'pending')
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
    <Tooltip content={title} delay={600} asChild>
      <Button
        variant="ghost"
        aria-pressed={isSelected}
        onClick={onOpenFlow}
        className={cn(
          'h-8 w-full justify-start gap-1.5 rounded-md pr-2 pl-0 text-[13px] font-normal',
          (working || stopped) && 'text-muted-foreground',
          isSelected && 'bg-accent'
        )}>
        <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
          {agentId || role ? (
            <SubagentAvatar agentId={agentId} role={role} fallback={fallback} />
          ) : (
            <AvatarGlyph emoji={fallback} size={16} />
          )}
        </span>
        <span className={cn('min-w-0 flex-1 truncate text-left', working && 'text-muted-foreground')}>{title}</span>
        {requestedModel && (
          <span className="max-w-[55%] truncate text-xs text-muted-foreground" title={requestedModel}>
            {t('message.tools.subagent.requestedModel', { model: requestedModel })}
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
        <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      </Button>
    </Tooltip>
  )
}
