import { ArrowLeftRight, ArrowRight, Bot, X } from 'lucide-react'
import { memo, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { AssistantAvatarImage, AvatarGlyph } from '@renderer/components/Avatar/AssistantAvatarImage'
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import { useAgent } from '@renderer/hooks/agent/useAgent'
import { ipcApi } from '@renderer/ipc'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { cn } from '@renderer/utils/style'
import { isBaseLocalAgent } from '@shared/ai/localAgent'
import type { ContextHandoffFromAgent, ContextHandoffMode } from '@shared/data/types/uiParts'
import { toFileUrl } from '@shared/utils/file'

import MessageTimelineMarker from '../blocks/MessageTimelineMarker'

export type ContextHandoffAgentInfo = ContextHandoffFromAgent

export interface ContextHandoffDividerProps {
  state: 'pending' | 'committed'
  mode: ContextHandoffMode
  fromAgent?: ContextHandoffAgentInfo
  toAgent: ContextHandoffAgentInfo
  deltaMessageCount?: number
  onCancel?: () => void
  className?: string
}

function useResolvedAvatarUrl(avatarFileId: string | undefined, skip: boolean): string | undefined {
  const [resolved, setResolved] = useState<{ fileId: string; url: string }>()

  useEffect(() => {
    if (!avatarFileId || skip) return
    let cancelled = false
    void ipcApi
      .request('file.batch_get_physical_paths', { ids: [avatarFileId] })
      .then((paths) => {
        if (cancelled) return
        const path = paths?.[avatarFileId]
        if (path) setResolved({ fileId: avatarFileId, url: toFileUrl(path) })
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [avatarFileId, skip])

  return avatarFileId && !skip && resolved?.fileId === avatarFileId ? resolved.url : undefined
}

function HandoffAgentBadge({
  agent,
  state
}: {
  agent: ContextHandoffAgentInfo
  state: ContextHandoffDividerProps['state']
}) {
  const { agent: liveAgent } = useAgent(agent.id ?? null)
  const avatarFileUrl = useResolvedAvatarUrl(agent.avatarFileId, Boolean(liveAgent?.avatarSrc))
  const effectiveType = agent.type ?? liveAgent?.type
  const resolvedAvatarSrc = liveAgent?.avatarSrc ?? avatarFileUrl
  const resolvedEmoji = liveAgent
    ? getAgentAvatarFromConfiguration(liveAgent.configuration, undefined, liveAgent.id)
    : agent.emoji?.trim() || undefined

  let icon: React.ReactNode
  if (effectiveType === 'local' && (liveAgent ? isBaseLocalAgent(liveAgent) : !agent.emoji && !agent.avatarFileId)) {
    icon = <LocalAgentIcon presetId={liveAgent?.localRuntime?.presetId} size={14} className="shrink-0" />
  } else if (resolvedAvatarSrc) {
    icon = (
      <AssistantAvatarImage
        src={resolvedAvatarSrc}
        alt=""
        size={14}
        className="size-3.5 shrink-0 rounded-full object-cover outline outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
        fallback={
          resolvedEmoji ? (
            <AvatarGlyph emoji={resolvedEmoji} size={14} className="shrink-0" />
          ) : (
            <Bot aria-hidden="true" strokeWidth={1.5} className="size-3 shrink-0" />
          )
        }
      />
    )
  } else if (resolvedEmoji) {
    icon = <AvatarGlyph emoji={resolvedEmoji} size={14} className="shrink-0" />
  } else {
    icon = <Bot aria-hidden="true" strokeWidth={1.5} className="size-3 shrink-0" />
  }

  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <span className="relative inline-flex size-3.5 shrink-0 items-center justify-center">
        {icon}
        <span
          aria-hidden="true"
          data-handoff-avatar-veil="true"
          className={cn(
            'pointer-events-none absolute inset-0 rounded-full transition-opacity duration-150 ease-out group-hover/handoff:opacity-0 group-focus-visible/handoff:opacity-0',
            state === 'committed' ? 'bg-background/50' : 'bg-background/35'
          )}
        />
      </span>
      <span className="max-w-36 truncate">{agent.name}</span>
    </span>
  )
}

export const ContextHandoffDivider = memo(function ContextHandoffDivider({
  state,
  mode,
  fromAgent,
  toAgent,
  deltaMessageCount,
  onCancel,
  className
}: ContextHandoffDividerProps) {
  const { t } = useTranslation()
  const label = state === 'pending' ? t('agent.session.handoff.pending') : t('agent.session.handoff.committed')
  const count = deltaMessageCount ?? 0

  const tooltip =
    state === 'pending'
      ? mode === 'delta'
        ? t('agent.session.handoff.pending_tooltip.delta', { count })
        : mode === 'native_reuse'
          ? t('agent.session.handoff.pending_tooltip.native_reuse')
          : t('agent.session.handoff.pending_tooltip.full')
      : mode === 'delta'
        ? t('agent.session.handoff.committed_tooltip.delta', { count })
        : mode === 'native_reuse'
          ? t('agent.session.handoff.committed_tooltip.native_reuse')
          : t('agent.session.handoff.committed_tooltip.full')

  return (
    <MessageTimelineMarker
      data-ui="chat.handoff-divider"
      data-handoff-state={state}
      data-handoff-mode={mode}
      aria-label={label}
      className={className}>
      <div className="inline-flex max-w-full min-w-0 items-center gap-0.5">
        <Tooltip asChild content={tooltip} delay={300}>
          <span
            tabIndex={0}
            className={cn(
              'group/handoff inline-flex max-w-full min-w-0 cursor-default items-center gap-1.5 rounded-sm px-1 text-xs font-normal transition-colors duration-150 ease-out focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset',
              state === 'committed'
                ? 'text-foreground-tertiary hover:text-muted-foreground focus-visible:text-muted-foreground'
                : 'text-muted-foreground hover:text-foreground focus-visible:text-foreground'
            )}>
            <ArrowLeftRight aria-hidden="true" strokeWidth={1.5} className="size-3 shrink-0" />
            <span className="shrink-0">{label}</span>
            {fromAgent && (
              <>
                <HandoffAgentBadge agent={fromAgent} state={state} />
                <ArrowRight aria-hidden="true" strokeWidth={1.5} className="size-3 shrink-0 rtl:-scale-x-100" />
              </>
            )}
            <HandoffAgentBadge agent={toAgent} state={state} />
          </span>
        </Tooltip>
        {state === 'pending' && onCancel ? (
          <Tooltip asChild content={t('agent.session.handoff.cancel')} delay={300}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="cancel-pending-handoff"
              aria-label={t('agent.session.handoff.cancel')}
              className="size-5 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
              onClick={onCancel}>
              <X aria-hidden="true" strokeWidth={1.75} className="size-3" />
            </Button>
          </Tooltip>
        ) : null}
      </div>
    </MessageTimelineMarker>
  )
})
