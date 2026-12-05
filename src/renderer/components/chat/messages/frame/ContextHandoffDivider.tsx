import { ArrowLeftRight, Bot } from 'lucide-react'
import { memo, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { EmojiIcon, Tooltip } from '@cherrystudio/ui'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import { useAgent } from '@renderer/hooks/agent/useAgent'
import { ipcApi } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import { toFileUrl } from '@shared/utils/file'

export interface ContextHandoffAgentInfo {
  id?: string
  name: string
  type?: string
  emoji?: string
  avatarFileId?: string
}

export interface ContextHandoffDividerProps {
  state: 'pending' | 'committed'
  mode: 'full' | 'delta' | 'native_reuse'
  fromAgent?: ContextHandoffAgentInfo
  toAgent: ContextHandoffAgentInfo
  deltaMessageCount?: number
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

function HandoffAgentBadge({ agent }: { agent: ContextHandoffAgentInfo }) {
  const { agent: liveAgent } = useAgent(agent.id ?? null)
  const avatarFileUrl = useResolvedAvatarUrl(agent.avatarFileId, Boolean(liveAgent?.avatarSrc))
  const effectiveType = agent.type ?? liveAgent?.type
  const resolvedAvatarSrc = liveAgent?.avatarSrc ?? avatarFileUrl
  const resolvedEmoji = agent.emoji || liveAgent?.configuration?.avatar?.trim() || undefined

  let icon: React.ReactNode
  if (effectiveType === 'local') {
    icon = <LocalAgentIcon presetId={liveAgent?.localRuntime?.presetId} size={16} className="shrink-0" />
  } else if (resolvedAvatarSrc) {
    icon = (
      <AssistantAvatarImage
        src={resolvedAvatarSrc}
        alt=""
        size={16}
        className="size-4 shrink-0 rounded-full object-cover"
        fallback={
          resolvedEmoji ? (
            <EmojiIcon emoji={resolvedEmoji} size={16} className="shrink-0" />
          ) : (
            <Bot aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          )
        }
      />
    )
  } else if (resolvedEmoji) {
    icon = <EmojiIcon emoji={resolvedEmoji} size={16} className="shrink-0" />
  } else {
    icon = <Bot aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
  }

  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      {icon}
      <span className="max-w-36 truncate font-medium text-foreground">{agent.name}</span>
    </span>
  )
}

export const ContextHandoffDivider = memo(function ContextHandoffDivider({
  state,
  mode,
  fromAgent,
  toAgent,
  deltaMessageCount,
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
    <div
      data-ui="chat.handoff-divider"
      data-handoff-state={state}
      data-handoff-mode={mode}
      className={cn('my-3 flex w-full items-center gap-2.5', className)}
      role="separator"
      aria-label={label}>
      <div className="h-px flex-1 bg-border" aria-hidden="true" />
      <Tooltip content={tooltip} delay={300}>
        <span
          tabIndex={0}
          className="inline-flex max-w-full min-w-0 cursor-default items-center gap-1.5 rounded-sm px-1 text-xs text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
          <ArrowLeftRight aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="shrink-0">{label}</span>
          {fromAgent && (
            <>
              <HandoffAgentBadge agent={fromAgent} />
              <span aria-hidden="true" className="shrink-0">
                →
              </span>
            </>
          )}
          <HandoffAgentBadge agent={toAgent} />
        </span>
      </Tooltip>
      <div className="h-px flex-1 bg-border" aria-hidden="true" />
    </div>
  )
})
