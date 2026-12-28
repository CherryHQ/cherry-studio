import dayjs from 'dayjs'
import { ArrowUpRight, MessagesSquare, Sparkle, Terminal } from 'lucide-react'
import type { FC, ReactNode } from 'react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Checkbox, Tooltip } from '@cherrystudio/ui'
import { deriveCherryIpStateFromMessage } from '@renderer/components/Avatar/deriveCherryIpState'
import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import { useModelLogo } from '@renderer/components/icons/useModelLogo'
import { useTextOverflow } from '@renderer/hooks/useTextOverflow'
import { useTheme } from '@renderer/hooks/useTheme'
import type { Model } from '@renderer/types/model'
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
import { getSessionDeliveryProblem } from '../tools/agent/sessionDeliveryStatus'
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
  /** Off drops the avatar column and the author name. The model, badges, and context mark stay in the header. */
  showAuthor?: boolean
  actionsSlot?: ReactNode
  contentSlot?: ReactNode
  footerSlot?: ReactNode
}

export const AgentSessionDeliveryBadge: FC<{
  delivery: NonNullable<MessageListItem['delivery']>
}> = ({ delivery }) => {
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions('frame')
  const senderSessionLabel = delivery.senderSnapshot?.sessionName.trim() || delivery.sender.sessionId
  const senderAgentLabel = delivery.senderSnapshot?.agentName.trim() || delivery.sender.agentId
  const senderLabel = t('agent.session_delivery.from', {
    agent: senderAgentLabel,
    session: senderSessionLabel
  })
  const [senderRef, senderOverflows] = useTextOverflow<HTMLSpanElement>(senderLabel)
  const failureLabel = getSessionDeliveryProblem(delivery.status, delivery.outcome, t)
  const failureReason = failureLabel ? delivery.error?.message : undefined
  const label = failureLabel ? `${senderLabel} · ${failureLabel}` : senderLabel
  const content = (
    <>
      <MessagesSquare aria-hidden="true" className="size-3.5 shrink-0" />
      <span ref={senderRef} className="min-w-0 truncate">
        {senderLabel}
      </span>
      {failureLabel && <span className="shrink-0 text-xs text-error">{failureLabel}</span>}
      {actions?.navigateToRoute ? <ArrowUpRight aria-hidden="true" className="size-3.5 shrink-0" /> : null}
    </>
  )

  const openSenderSession = () => {
    if (!actions?.navigateToRoute) return
    void actions.navigateToRoute({ path: '/app/agents', query: { sessionId: delivery.sender.sessionId } })
  }

  return (
    <Tooltip
      content={failureReason ? `${label} · ${failureReason}` : label}
      isOpen={senderOverflows || failureReason ? undefined : false}>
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
  // Turn-aware flags, not raw message status: after Stop the topic turn is terminal
  // even while a stale pending row is still being replaced by history.
  const isTurnActive = activityState.isActiveTurnProcessing || activityState.isStreamLive
  const isTerminalStatus = message.status === 'paused' || message.status === 'error' || message.status === 'success'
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
      animated={(isTurnActive && !isTerminalStatus) || justCompleted}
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
    showAuthor = true,
    actionsSlot,
    contentSlot,
    footerSlot
  }) => {
    const { theme } = useTheme()
    const actions = useMessageListActions('frame')
    const meta = useMessageListMeta()
    const renderConfig = useMessageRenderConfig() ?? defaultMessageRenderConfig
    const simplified = renderConfig.presentation === 'simplified'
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
    // Producing author (assistant/agent) snapshotted at creation — shown first; the model is secondary.
    // Once a snapshot exists the header is frozen: consult the live profile only when it's entirely absent,
    // so editing/deleting the live entity never changes a past message's name or avatar.
    const ModelIcon = useModelLogo(displayModel)

    // Names remain historical; adapters may supply current avatars for authors that still exist.
    const authorSnapshot = message.messageSnapshot
    // A fallback reply names the model that answered it, so its provider must come from that same model.
    const producingModel = authorSnapshot?.answeredModel ?? authorSnapshot?.model
    const displayProviderName = producingModel?.providerName
    const modelIdentityLabel =
      displayModelName && displayProviderName ? `${displayModelName} | ${displayProviderName}` : displayModelName
    const authorName = authorSnapshot ? authorSnapshot.name : assistantProfile?.name
    const isCurrentAuthor = !authorSnapshot || authorSnapshot.id === assistantProfile?.id
    const authorIcon = isCurrentAuthor ? assistantProfile?.avatarIcon : undefined
    const snapshotAvatarSrc = authorSnapshot?.avatarFileId
      ? meta.assistantAvatarSources?.get(authorSnapshot.avatarFileId)
      : undefined
    const avatarSource = authorSnapshot
      ? (meta.authorAvatars?.get(authorSnapshot.id) ?? snapshotAvatarSrc ?? authorSnapshot.emoji)
      : assistantProfile?.avatar
    const [failedAvatarKey, setFailedAvatarKey] = useState<string>()
    const avatarKey = `${message.id}:${avatarSource}`
    const authorAvatar = failedAvatarKey === avatarKey ? authorSnapshot?.emoji : avatarSource
    const getUserName = useCallback(() => {
      if (message.role === 'system') return t('chat.message.system')
      if (message.role === 'assistant') {
        return authorName || displayModel?.name || displayModel?.id || ''
      }

      return userName || t('common.you')
    }, [authorName, displayModel, message.role, t, userName])

    const isAssistantMessage = message.role === 'assistant'
    const delivery = message.delivery
    const headerVisible =
      showHeader && (!simplified || (!isAssistantMessage && !!delivery) || isGroupContextMessage || !!actionsSlot)
    const hiddenContentHoverClass = isAssistantMessage
      ? 'group-hover/header:opacity-100'
      : 'group-hover/message:opacity-100'
    const hiddenActionsHoverClass = isAssistantMessage
      ? 'group-hover/header:pointer-events-auto group-hover/header:opacity-100'
      : 'group-hover/message:pointer-events-auto group-hover/message:opacity-100'

    const username = useMemo(() => removeLeadingEmoji(getUserName()), [getUserName])
    const avatarName = useMemo(() => firstLetter(authorName ?? username ?? '').toUpperCase(), [authorName, username])

    const hasBodySlot = !!contentSlot || !!footerSlot
    const openProfile = isAssistantMessage ? actions.toggleAuthorProfile : actions.openUserProfile

    const isPresetAvatar = isAssistantMessage && isCherryIpAvatar(authorAvatar)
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

    const avatar = isAssistantMessage ? assistantAvatar : <MessageAvatar avatar={meta.userProfile?.avatar} />

    return (
      <div
        className={`${headerVisible ? 'message-header' : 'message-continuation'} group/header relative flex gap-2.5 ${hasBodySlot ? 'mb-0 items-start' : 'mb-2 items-center'}`}>
        {simplified || !showAuthor ? null : !showHeader ? (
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
          {headerVisible && (
            <div key="identity" className="flex w-full min-w-0 items-center gap-1.5">
              {!simplified && showAuthor && (
                <span
                  className="truncate text-[14.5px] leading-5 font-semibold"
                  style={{
                    color: isBubbleStyle && theme === 'dark' ? 'white' : 'var(--foreground)'
                  }}>
                  {username}
                </span>
              )}
              {!isAssistantMessage && delivery && <AgentSessionDeliveryBadge delivery={delivery} />}
              {!simplified && isAssistantMessage && showModelIdentity && modelIdentityLabel && (
                <span
                  className="text-foreground-tertiary flex min-w-0 shrink items-center gap-1 text-xs leading-5"
                  title={modelIdentityLabel}>
                  <span aria-hidden="true" className="shrink-0">
                    <ModelAvatar className="rounded-full" model={displayModel} size={16} />
                  </span>
                  <span className="min-w-0 truncate">{displayModelName}</span>
                  {displayProviderName ? (
                    <>
                      <span aria-hidden="true" className="shrink-0">
                        |
                      </span>
                      <span className="min-w-0 max-w-[min(9rem,28vw)] truncate">{displayProviderName}</span>
                    </>
                  ) : null}
                </span>
              )}
              {isGroupContextMessage && (
                <Tooltip content={t('chat.message.useful.tip')}>
                  <Sparkle className="shrink-0" fill="var(--primary)" strokeWidth={0} size={16} />
                </Tooltip>
              )}
              {!simplified && (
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
              )}
              {actionsSlot && (
                <div
                  className={`message-header-actions pointer-events-none ml-auto flex shrink-0 items-center gap-1 opacity-0 transition-opacity duration-150 focus-within:pointer-events-auto focus-within:opacity-100 no-hover:pointer-events-auto no-hover:opacity-100 empty:hidden ${hiddenActionsHoverClass}`}>
                  {actionsSlot}
                </div>
              )}
            </div>
          )}
          {contentSlot && (
            <div
              key="body"
              className={`message-body-content min-h-0 max-w-full min-w-0 flex-1 ${headerVisible ? 'mt-2' : isMultiSelectMode ? 'pr-8' : ''}`}>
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
