import dayjs from 'dayjs'
import { ArrowUpRight, MousePointerClick, Sparkle, Target, Terminal } from 'lucide-react'
import type { FC, ReactNode } from 'react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Checkbox, Tooltip } from '@cherrystudio/ui'
import { useIcon } from '@cherrystudio/ui/icons'
import { deriveCherryIpStateFromMessage } from '@renderer/components/Avatar/deriveCherryIpState'
import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import { useTheme } from '@renderer/hooks/useTheme'
import type { Model } from '@renderer/types/model'
import { getModelLogoRef } from '@renderer/utils/model'
import { firstLetter, removeLeadingEmoji } from '@renderer/utils/naming'
import { isCherryIpAvatar } from '@shared/utils/cherryIpAvatar'

import { useMessageParts } from '../blocks/MessagePartsContext'
import {
  useMessageListActions,
  useMessageListMeta,
  useMessageListSelection,
  useMessageRenderConfig,
  useOptionalMessageListActions,
  useOptionalMessageListItemActivityState
} from '../MessageListProvider'
import { defaultMessageRenderConfig, type MessageListItem } from '../types'
import { getMessageListItemModel } from '../utils/messageListItem'
import MessageAvatar, { MESSAGE_MODEL_AVATAR_ICON_CLASS, MessageAvatarFrame } from './MessageAvatar'
import MessageTokens from './MessageTokens'

interface Props {
  message: MessageListItem
  model?: Model
  isGroupContextMessage?: boolean
  showModelIdentity?: boolean
  showHeader?: boolean
  actionsSlot?: ReactNode
  contentSlot?: ReactNode
  footerSlot?: ReactNode
}

const GoalRoundBadge: FC<{ round: number }> = ({ round }) => {
  const { t } = useTranslation()
  const label = t('agent.session_turn_origin.goal_round', { round })
  return (
    <Tooltip content={label}>
      <span className="text-foreground-tertiary flex h-5 max-w-[min(18rem,45vw)] min-w-0 items-center gap-1 text-xs">
        <Target aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">{label}</span>
      </span>
    </Tooltip>
  )
}

export const AgentSessionDeliveryBadge: FC<{
  delivery: NonNullable<MessageListItem['delivery']>
}> = ({ delivery }) => {
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions()
  const senderSessionLabel = delivery.senderSnapshot?.sessionName.trim() || delivery.sender.sessionId
  const senderAgentLabel = delivery.senderSnapshot?.agentName.trim() || delivery.sender.agentId
  const senderLabel = t('agent.session_delivery.from', {
    agent: senderAgentLabel,
    session: senderSessionLabel
  })
  const failed = delivery.status === 'failed' || delivery.outcome === 'failed'
  const failureLabel = failed ? t('agent.session_delivery.status.failed') : undefined
  const failureReason = failed ? delivery.error?.message : undefined
  const label = failureLabel ? `${senderLabel} · ${failureLabel}` : senderLabel
  const content = (
    <>
      <MousePointerClick aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">{senderLabel}</span>
      {failureLabel && (
        <Badge
          variant="outline"
          className="h-5 shrink-0 border-error-border bg-error-subtle px-1.5 text-error-subtle-foreground">
          {failureLabel}
        </Badge>
      )}
      {actions?.navigateToRoute ? <ArrowUpRight aria-hidden="true" className="size-3.5 shrink-0" /> : null}
    </>
  )

  const openSenderSession = () => {
    if (!actions?.navigateToRoute) return
    void actions.navigateToRoute({ path: '/app/agents', query: { sessionId: delivery.sender.sessionId } })
  }

  return (
    <Tooltip content={failureReason ? `${label} · ${failureReason}` : label}>
      {actions?.navigateToRoute ? (
        <button
          type="button"
          aria-label={label}
          aria-description={failureReason}
          className="text-foreground-tertiary hover:text-link focus-visible:text-link flex h-5 max-w-[min(18rem,45vw)] cursor-pointer items-center gap-1 text-xs hover:underline focus-visible:underline focus-visible:outline-hidden"
          onClick={openSenderSession}>
          {content}
        </button>
      ) : (
        <span className="text-foreground-tertiary flex h-5 max-w-[min(18rem,45vw)] items-center gap-1 text-xs">
          {content}
        </span>
      )}
    </Tooltip>
  )
}

/**
 * Leaf component that subscribes to live streaming parts and turn activity ONLY
 * when the assistant message renders a Cherry IP preset avatar.
 */
const LiveCherryMessageAvatar: FC<{
  message: MessageListItem
  avatar: string
  fallback: string
  onErrorCapture: () => void
}> = memo(({ message, avatar, fallback, onErrorCapture }) => {
  const liveParts = useMessageParts(message.id)
  const activityState = useOptionalMessageListItemActivityState(message)
  const isTurnActive = activityState.isProcessing || activityState.isStreamLive || message.status === 'pending'
  const prevActiveRef = useRef(isTurnActive)
  const [justCompleted, setJustCompleted] = useState(false)

  useEffect(() => {
    const wasActive = prevActiveRef.current
    prevActiveRef.current = isTurnActive
    if (wasActive && !isTurnActive && message.status !== 'error' && message.status !== 'paused') {
      setJustCompleted(true)
      const timer = setTimeout(() => setJustCompleted(false), 3500)
      return () => clearTimeout(timer)
    }
    if (isTurnActive || message.status === 'error' || message.status === 'paused') {
      setJustCompleted(false)
    }
    return undefined
  }, [isTurnActive, message.status])

  const cherryState = useMemo(
    () => deriveCherryIpStateFromMessage(message.status, liveParts, justCompleted, isTurnActive),
    [message.status, liveParts, justCompleted, isTurnActive]
  )

  return (
    <MessageAvatar
      avatar={avatar}
      cherryState={cherryState}
      animated={isTurnActive || justCompleted}
      fallback={fallback}
      onErrorCapture={onErrorCapture}
    />
  )
})

LiveCherryMessageAvatar.displayName = 'LiveCherryMessageAvatar'

const MessageHeader: FC<Props> = memo(
  ({
    model,
    message,
    isGroupContextMessage,
    showModelIdentity = false,
    showHeader = true,
    actionsSlot,
    contentSlot,
    footerSlot
  }) => {
    const { theme } = useTheme()
    const actions = useMessageListActions()
    const meta = useMessageListMeta()
    const renderConfig = useMessageRenderConfig() ?? defaultMessageRenderConfig
    const selection = useMessageListSelection()
    const userName = renderConfig.userName
    const assistantProfile = meta.assistantProfile
    const { t } = useTranslation()
    const messageStyle = renderConfig.messageStyle
    const isBubbleStyle = messageStyle === 'bubble'

    const isMultiSelectMode = selection?.isMultiSelectMode ?? false
    const selectedMessageIds = selection?.selectedMessageIds

    const isSelected = selectedMessageIds?.includes(message.id)

    const messageModel = useMemo(() => getMessageListItemModel(message), [message])
    const displayModel = messageModel ?? model
    const displayModelName = displayModel?.name || displayModel?.id
    const ModelIcon = useIcon(useMemo(() => getModelLogoRef(displayModel), [displayModel]))

    const isAssistantMessage = message.role === 'assistant'
    const delivery = message.delivery
    const isSubagentDelivery = !isAssistantMessage && Boolean(delivery?.delegation && delivery?.inReplyTo)
    const senderProfile = isSubagentDelivery && delivery ? meta.authorProfiles?.get(delivery.sender.agentId) : undefined

    // Names remain historical; adapters may supply current avatars for authors that still exist.
    const authorSnapshot = message.messageSnapshot
    const authorName = isSubagentDelivery
      ? delivery!.senderSnapshot?.agentName.trim() || senderProfile?.name || delivery!.sender.agentId
      : authorSnapshot
        ? authorSnapshot.name
        : assistantProfile?.name
    const authorIcon = isSubagentDelivery
      ? senderProfile?.avatarIcon
      : !authorSnapshot || authorSnapshot.id === assistantProfile?.id
        ? assistantProfile?.avatarIcon
        : undefined
    const snapshotAvatarSrc = authorSnapshot?.avatarFileId
      ? meta.assistantAvatarSources?.get(authorSnapshot.avatarFileId)
      : undefined
    const avatarSource = isSubagentDelivery
      ? (senderProfile?.avatar ?? meta.authorAvatars?.get(delivery!.sender.agentId))
      : authorSnapshot
        ? (meta.authorAvatars?.get(authorSnapshot.id) ?? snapshotAvatarSrc ?? authorSnapshot.emoji)
        : assistantProfile?.avatar
    const [failedAvatarKey, setFailedAvatarKey] = useState<string>()
    const avatarKey = `${message.id}:${avatarSource}`
    const authorAvatar = failedAvatarKey === avatarKey ? authorSnapshot?.emoji : avatarSource
    const getUserName = useCallback(() => {
      if (message.role === 'system') return t('chat.message.system')
      if (message.role === 'assistant' || isSubagentDelivery) {
        return authorName || displayModel?.name || displayModel?.id || ''
      }

      return userName || t('common.you')
    }, [authorName, displayModel, isSubagentDelivery, message.role, t, userName])

    const hiddenContentHoverClass = isAssistantMessage
      ? 'group-hover/header:opacity-100'
      : 'group-hover/message:opacity-100'
    const hiddenActionsHoverClass = isAssistantMessage
      ? 'group-hover/header:pointer-events-auto group-hover/header:opacity-100'
      : 'group-hover/message:pointer-events-auto group-hover/message:opacity-100'

    const username = useMemo(() => removeLeadingEmoji(getUserName()), [getUserName])
    const avatarName = useMemo(() => firstLetter(authorName ?? username ?? '').toUpperCase(), [authorName, username])

    const hasBodySlot = !!contentSlot || !!footerSlot
    const openProfile = isAssistantMessage
      ? actions.toggleAuthorProfile
      : isSubagentDelivery
        ? undefined
        : actions.openUserProfile

    const isPresetAvatar = (isAssistantMessage || isSubagentDelivery) && isCherryIpAvatar(authorAvatar)
    const assistantAvatar = authorIcon ? (
      <MessageAvatarFrame>{authorIcon}</MessageAvatarFrame>
    ) : authorAvatar ? (
      isPresetAvatar ? (
        <LiveCherryMessageAvatar
          message={message}
          avatar={authorAvatar}
          fallback={authorSnapshot?.emoji || avatarName}
          onErrorCapture={() => setFailedAvatarKey(avatarKey)}
        />
      ) : (
        <MessageAvatar
          avatar={authorAvatar}
          fallback={authorSnapshot?.emoji || avatarName}
          onErrorCapture={() => setFailedAvatarKey(avatarKey)}
        />
      )
    ) : ModelIcon ? (
      <MessageAvatarFrame className="bg-background">
        <ModelIcon className={MESSAGE_MODEL_AVATAR_ICON_CLASS} aria-hidden="true" />
      </MessageAvatarFrame>
    ) : (
      <MessageAvatar
        fallback={avatarName}
        fallbackAvatarStyle={{
          border: 'none',
          filter: theme === 'dark' ? 'invert(0.05)' : undefined
        }}
      />
    )

    const avatar =
      isAssistantMessage || isSubagentDelivery ? assistantAvatar : <MessageAvatar avatar={meta.userProfile?.avatar} />

    return (
      <div
        className={`${showHeader ? 'message-header' : 'message-continuation'} group/header relative flex gap-2.5 ${hasBodySlot ? 'mb-0 items-start' : 'mb-2 items-center'}`}>
        {!showHeader ? (
          <span aria-hidden className="w-9 shrink-0" />
        ) : message.role === 'system' ? (
          <MessageAvatarFrame className="bg-muted text-muted-foreground">
            <Terminal className={MESSAGE_MODEL_AVATAR_ICON_CLASS} aria-hidden="true" />
          </MessageAvatarFrame>
        ) : openProfile ? (
          <button
            type="button"
            aria-label={t('chat.profile_pane.open', { name: isAssistantMessage ? authorName || username : username })}
            onClick={() => void openProfile()}
            className="shrink-0 cursor-pointer rounded-full transition-opacity hover:opacity-80">
            {avatar}
          </button>
        ) : (
          avatar
        )}
        <div
          className={hasBodySlot ? 'message-body-column flex min-h-0 min-w-0 flex-1 flex-col' : 'flex min-w-0 flex-1'}>
          {showHeader && (
            <div key="identity" className="flex w-full min-w-0 items-center gap-1.5">
              <span
                className="truncate text-[14.5px] leading-5 font-semibold"
                style={{
                  color: isBubbleStyle && theme === 'dark' ? 'white' : 'var(--foreground)'
                }}>
                {username}
              </span>
              {!isAssistantMessage && delivery && !isSubagentDelivery && (
                <AgentSessionDeliveryBadge delivery={delivery} />
              )}
              {isSubagentDelivery && (
                <Badge
                  variant="secondary"
                  className="h-5 shrink-0 px-1.5 font-normal text-[11px] text-muted-foreground">
                  {t('agent.toolPermission.subagent')}
                </Badge>
              )}
              {isSubagentDelivery && (delivery?.status === 'failed' || delivery?.outcome === 'failed') && (
                <Tooltip content={delivery?.error?.message || t('agent.session_delivery.status.failed')}>
                  <Badge
                    variant="outline"
                    className="h-5 shrink-0 border-error-border bg-error-subtle px-1.5 text-error-subtle-foreground">
                    {t('agent.session_delivery.status.failed')}
                  </Badge>
                </Tooltip>
              )}
              {isAssistantMessage && message.turnOrigin?.kind === 'goal-round' && (
                <GoalRoundBadge round={message.turnOrigin.round} />
              )}
              {isAssistantMessage && showModelIdentity && displayModelName && (
                <span className="text-foreground-tertiary flex min-w-0 shrink items-center gap-1 text-xs leading-5">
                  <span aria-hidden="true" className="shrink-0">
                    <ModelAvatar className="rounded-full" model={displayModel} size={16} />
                  </span>
                  <span className="truncate">{displayModelName}</span>
                </span>
              )}
              {isGroupContextMessage && (
                <Tooltip content={t('chat.message.useful.tip')}>
                  <Sparkle className="shrink-0" fill="var(--primary)" strokeWidth={0} size={16} />
                </Tooltip>
              )}
              <div
                className={`message-header-info-wrap text-foreground-tertiary flex shrink-0 items-center gap-1 text-[10px] leading-none opacity-0 transition-opacity duration-150 focus-within:opacity-100 no-hover:opacity-100 ${hiddenContentHoverClass}`}>
                <span>{dayjs(message?.updatedAt ?? message.createdAt).format('MM/DD HH:mm')}</span>
                {renderConfig.showEstimatedTokens &&
                  isBubbleStyle &&
                  !isAssistantMessage &&
                  message.stats !== undefined && (
                    <>
                      |
                      <MessageTokens message={message} />
                    </>
                  )}
              </div>
              {actionsSlot && (
                <div
                  className={`message-header-actions pointer-events-none ml-auto flex shrink-0 items-center gap-1 opacity-0 transition-opacity duration-150 focus-within:pointer-events-auto focus-within:opacity-100 no-hover:pointer-events-auto no-hover:opacity-100 ${hiddenActionsHoverClass}`}>
                  {actionsSlot}
                </div>
              )}
            </div>
          )}
          {contentSlot && (
            <div
              key="body"
              className={`message-body-content min-h-0 max-w-full min-w-0 flex-1 ${showHeader ? 'mt-2' : ''}`}>
              {contentSlot}
            </div>
          )}
          {footerSlot && (
            <div key="footer" className="message-footer-slot mt-auto min-w-0 shrink-0">
              {footerSlot}
            </div>
          )}
        </div>
        {isMultiSelectMode && (
          <Checkbox
            data-message-select-checkbox
            checked={isSelected}
            onCheckedChange={(checked) => actions.selectMessage?.(message.id, checked === true)}
            className="absolute top-0 right-0"
          />
        )}
      </div>
    )
  }
)

MessageHeader.displayName = 'MessageHeader'

export default MessageHeader
