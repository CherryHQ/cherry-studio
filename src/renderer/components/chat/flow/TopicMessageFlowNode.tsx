import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Popover, PopoverAnchor, PopoverContent } from '@cherrystudio/ui'
import { useDataChange, useQuery } from '@data/hooks/useDataApi'
import MessageContent from '@renderer/components/chat/messages/frame/MessageContent'
import { MessageContentProvider } from '@renderer/components/chat/messages/MessageContentProvider'
import { toMessageListItem } from '@renderer/components/chat/messages/utils/messageListItem'
import { EmptyState, LoadingState } from '@renderer/components/chat/primitives'
import { useTimer } from '@renderer/hooks/useTimer'
import { sharedMessageToUIMessage, uiMessagesToPartsMap } from '@renderer/utils/message/messageProjection'
import { cn } from '@renderer/utils/style'
import type { MessageRole, MessageStatus } from '@shared/data/types/message'

import { formatNodeTime, getModelShortLabel, getRoleLabel, getStatusLabel } from './topicMessageFlowPresentation'
import type { TopicMessageFlowNodeData } from './types'

const PREVIEW_OPEN_DELAY_MS = 300
const PREVIEW_CLOSE_DELAY_MS = 120
const PREVIEW_OPEN_TIMER_KEY = 'topic-message-flow-node-preview-open'
const PREVIEW_CLOSE_TIMER_KEY = 'topic-message-flow-node-preview-close'
const bodyXsTypographyClassName = 'text-[length:var(--font-size-body-xs)] leading-[var(--line-height-body-xs)]'
const bodySmTypographyClassName = 'text-[length:var(--font-size-body-sm)] leading-[var(--line-height-body-sm)]'

const roleClassNames: Record<MessageRole, string> = {
  user: 'border-success-border bg-success-subtle',
  assistant: 'border-info-border bg-info-subtle',
  system: 'border-border bg-muted/45',
  // The virtual root is never rendered as a flow node; entry exists only to satisfy the
  // exhaustive Record<MessageRole> type.
  root: 'border-border bg-muted/45'
}

const statusDotClassNames: Record<MessageStatus, string> = {
  pending: 'bg-warning',
  success: 'bg-success',
  error: 'bg-error',
  paused: 'border border-border-strong bg-muted'
}

export interface TopicMessageFlowNodePreviewCardProps {
  messageId: string
  open: boolean
  roleLabel: string
  statusLabel: string
  modelLabel: string
  timeLabel: string
}

export function TopicMessageFlowNodePreviewCard({
  messageId,
  open,
  roleLabel,
  statusLabel,
  modelLabel,
  timeLabel
}: TopicMessageFlowNodePreviewCardProps) {
  const { t } = useTranslation()
  const {
    data: message,
    error,
    isLoading,
    mutate
  } = useQuery('/messages/:id', {
    enabled: open,
    params: { id: messageId }
  })
  useDataChange('/messages/:id', (effects) => {
    if (open && effects.some((effect) => !effect.entityIds || effect.entityIds.includes(messageId))) {
      void mutate()
    }
  })
  const uiMessage = useMemo(() => (message ? sharedMessageToUIMessage(message) : null), [message])
  const messageItems = useMemo(
    () =>
      uiMessage && message
        ? [
            toMessageListItem(uiMessage, {
              topicId: message.topicId
            })
          ]
        : [],
    [message, uiMessage]
  )
  const partsByMessageId = useMemo(() => (uiMessage ? uiMessagesToPartsMap([uiMessage]) : {}), [uiMessage])
  const previewMessage = messageItems[0]

  return (
    <div className="flex min-h-0 flex-col">
      <div className="mb-3 flex min-w-0 items-start justify-between gap-3 border-b border-border-subtle pb-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              'shrink-0 rounded-3xs bg-muted px-1.5 py-0.5 font-medium text-foreground',
              bodyXsTypographyClassName
            )}>
            {roleLabel}
          </span>
          {modelLabel ? (
            <span className={cn('truncate font-mono text-foreground-tertiary', bodyXsTypographyClassName)}>
              {modelLabel}
            </span>
          ) : null}
        </div>
        <div className={cn('shrink-0 text-right text-foreground-tertiary', bodyXsTypographyClassName)}>
          <div>{statusLabel}</div>
          <time dateTime={message?.createdAt ?? undefined}>{timeLabel}</time>
        </div>
      </div>

      {error ? (
        <div
          className={cn('flex min-h-24 items-center justify-center text-destructive', bodySmTypographyClassName)}
          role="alert">
          {t('common.error')}
        </div>
      ) : isLoading || !message ? (
        <LoadingState
          className="min-h-24 justify-center"
          data-testid="topic-message-flow-preview-loading"
          label={t('common.loading')}
        />
      ) : previewMessage ? (
        <MessageContentProvider
          messages={messageItems}
          partsByMessageId={partsByMessageId}
          renderConfig={{ narrowMode: false, showMessageOutline: false }}>
          <div className={cn('min-w-0', bodySmTypographyClassName)}>
            <MessageContent message={previewMessage} />
          </div>
        </MessageContentProvider>
      ) : (
        <EmptyState className="min-h-24 py-4" compact title={t('common.no_results')} />
      )}
    </div>
  )
}

export interface TopicMessageFlowHoverPopoverProps {
  readonly hoveredNode: TopicMessageFlowNodeData | null
  readonly anchorRect: DOMRect | null
}

export function TopicMessageFlowHoverPopover({ hoveredNode, anchorRect }: TopicMessageFlowHoverPopoverProps) {
  const { t } = useTranslation()
  const { clearTimeoutTimer, setTimeoutTimer } = useTimer()
  const [openNode, setOpenNode] = useState<TopicMessageFlowNodeData | null>(null)
  const [openRect, setOpenRect] = useState<DOMRect | null>(null)
  const popoverHoveredRef = useRef(false)

  const previewableNode =
    hoveredNode && !hoveredNode.isAwaitingInput && !hoveredNode.isContextBoundary ? hoveredNode : null

  useEffect(() => {
    clearTimeoutTimer(PREVIEW_OPEN_TIMER_KEY)
    clearTimeoutTimer(PREVIEW_CLOSE_TIMER_KEY)

    if (previewableNode && anchorRect) {
      if (openNode?.messageId === previewableNode.messageId) {
        setOpenNode(previewableNode)
        setOpenRect(anchorRect)
        return
      }
      setTimeoutTimer(
        PREVIEW_OPEN_TIMER_KEY,
        () => {
          setOpenNode(previewableNode)
          setOpenRect(anchorRect)
        },
        PREVIEW_OPEN_DELAY_MS
      )
      return
    }

    if (openNode && !popoverHoveredRef.current) {
      setTimeoutTimer(
        PREVIEW_CLOSE_TIMER_KEY,
        () => {
          setOpenNode(null)
          setOpenRect(null)
        },
        PREVIEW_CLOSE_DELAY_MS
      )
    }
  }, [anchorRect, clearTimeoutTimer, openNode, previewableNode, setTimeoutTimer])

  const handlePopoverEnter = useCallback(() => {
    popoverHoveredRef.current = true
    clearTimeoutTimer(PREVIEW_CLOSE_TIMER_KEY)
  }, [clearTimeoutTimer])

  const handlePopoverLeave = useCallback(() => {
    popoverHoveredRef.current = false
    clearTimeoutTimer(PREVIEW_OPEN_TIMER_KEY)
    setTimeoutTimer(
      PREVIEW_CLOSE_TIMER_KEY,
      () => {
        setOpenNode(null)
        setOpenRect(null)
      },
      PREVIEW_CLOSE_DELAY_MS
    )
  }, [clearTimeoutTimer, setTimeoutTimer])

  const open = Boolean(openNode && openRect)
  if (!open || !openNode || !openRect) return null

  const roleLabel = getRoleLabel(t, openNode.role, openNode.isContextBoundary)
  const statusLabel = getStatusLabel(t, openNode.status, openNode.isAwaitingInput)
  const modelLabel = getModelShortLabel(openNode.modelId)
  const timeLabel = formatNodeTime(openNode.createdAt)

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setOpenNode(null)
          setOpenRect(null)
        }
      }}>
      <PopoverAnchor asChild>
        <div
          aria-hidden="true"
          className="pointer-events-none fixed"
          style={{
            left: openRect.left,
            top: openRect.top,
            width: openRect.width,
            height: openRect.height
          }}
        />
      </PopoverAnchor>
      <PopoverContent
        align="center"
        className="z-80 max-h-[60vh] w-96 overflow-y-auto p-4"
        onMouseEnter={handlePopoverEnter}
        onMouseLeave={handlePopoverLeave}
        onOpenAutoFocus={(event) => event.preventDefault()}
        side="right"
        sideOffset={10}>
        <TopicMessageFlowNodePreviewCard
          messageId={openNode.messageId}
          modelLabel={modelLabel}
          open={open}
          roleLabel={roleLabel}
          statusLabel={statusLabel}
          timeLabel={timeLabel}
        />
      </PopoverContent>
    </Popover>
  )
}

export interface TopicMessageFlowNodeProps {
  id: string
  data: TopicMessageFlowNodeData
  selected?: boolean
}

const TopicMessageFlowNode = ({ data, selected }: TopicMessageFlowNodeProps) => {
  const { t } = useTranslation()
  const roleLabel = getRoleLabel(t, data.role, data.isContextBoundary)
  const statusLabel = getStatusLabel(t, data.status, data.isAwaitingInput)
  const modelLabel = getModelShortLabel(data.modelId)
  const timeLabel = formatNodeTime(data.createdAt)
  const [open, setOpen] = useState(false)
  const { clearTimeoutTimer, setTimeoutTimer } = useTimer()
  const openTimerPendingRef = useRef(false)
  const hasOpenedDuringHoverRef = useRef(false)

  const clearOpenTimer = useCallback(() => {
    clearTimeoutTimer(PREVIEW_OPEN_TIMER_KEY)
    openTimerPendingRef.current = false
  }, [clearTimeoutTimer])

  const clearCloseTimer = useCallback(() => {
    clearTimeoutTimer(PREVIEW_CLOSE_TIMER_KEY)
  }, [clearTimeoutTimer])

  const scheduleOpen = useCallback(() => {
    clearCloseTimer()
    if (open || hasOpenedDuringHoverRef.current || openTimerPendingRef.current) return

    openTimerPendingRef.current = true
    setTimeoutTimer(
      PREVIEW_OPEN_TIMER_KEY,
      () => {
        openTimerPendingRef.current = false
        hasOpenedDuringHoverRef.current = true
        setOpen(true)
      },
      PREVIEW_OPEN_DELAY_MS
    )
  }, [clearCloseTimer, open, setTimeoutTimer])

  const keepOpen = useCallback(() => {
    clearCloseTimer()
  }, [clearCloseTimer])

  const scheduleClose = useCallback(() => {
    clearOpenTimer()
    clearCloseTimer()
    setTimeoutTimer(
      PREVIEW_CLOSE_TIMER_KEY,
      () => {
        setOpen(false)
        hasOpenedDuringHoverRef.current = false
      },
      PREVIEW_CLOSE_DELAY_MS
    )
  }, [clearCloseTimer, clearOpenTimer, setTimeoutTimer])

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <div
          className={cn(
            'group/topic-message-flow-node relative w-55 rounded-md border bg-card px-3 py-2 shadow-xs transition-[border-color,box-shadow,opacity]',
            roleClassNames[data.role],
            data.isContextBoundary && 'border-border bg-muted/45',
            data.isAwaitingInput && 'border-warning-border bg-warning-subtle',
            data.isActive &&
              (data.isAwaitingInput
                ? 'shadow-sm ring-2 ring-warning/25'
                : 'border-primary shadow-sm ring-2 ring-primary/20'),
            selected && !data.isActive && (data.isAwaitingInput ? 'ring-2 ring-warning/25' : 'ring-2 ring-primary/25'),
            data.isInactiveBranch && 'opacity-55'
          )}
          data-active={data.isActive ? 'true' : 'false'}
          data-message-id={data.messageId}
          data-on-active-path={data.isOnActivePath ? 'true' : 'false'}
          onMouseEnter={data.isAwaitingInput || data.isContextBoundary ? undefined : scheduleOpen}
          onMouseLeave={data.isAwaitingInput || data.isContextBoundary ? undefined : scheduleClose}
          onMouseMove={data.isAwaitingInput || data.isContextBoundary ? undefined : scheduleOpen}>
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                className={cn(
                  'shrink-0 rounded-3xs bg-background/70 px-1.5 py-0.5 font-medium text-foreground',
                  bodyXsTypographyClassName
                )}>
                {roleLabel}
              </span>
              {modelLabel ? (
                <span className={cn('truncate font-mono text-foreground-tertiary', bodyXsTypographyClassName)}>
                  {modelLabel}
                </span>
              ) : null}
            </div>
          </div>

          <p className={cn('mt-2 line-clamp-2 min-h-9 text-foreground', bodyXsTypographyClassName)}>
            {data.isContextBoundary ? t('chat.message.new.context') : data.preview || '-'}
          </p>

          <div
            className={cn(
              'mt-2 flex items-center justify-between gap-2 text-foreground-tertiary',
              bodyXsTypographyClassName
            )}>
            <span className="flex min-w-0 items-center gap-1.5">
              <span
                className={cn(
                  'size-1.5 shrink-0 rounded-full',
                  data.isAwaitingInput ? 'bg-warning' : statusDotClassNames[data.status]
                )}
              />
              <span className="truncate">{statusLabel}</span>
            </span>
            <time className="shrink-0" dateTime={data.createdAt}>
              {timeLabel}
            </time>
          </div>
        </div>
      </PopoverAnchor>
      <PopoverContent
        align="center"
        className="z-80 max-h-[60vh] w-96 overflow-y-auto p-4"
        onMouseEnter={keepOpen}
        onMouseLeave={scheduleClose}
        onOpenAutoFocus={(event) => event.preventDefault()}
        side="right"
        sideOffset={10}>
        {open && !data.isAwaitingInput && !data.isContextBoundary ? (
          <TopicMessageFlowNodePreviewCard
            messageId={data.messageId}
            modelLabel={modelLabel}
            open={open}
            roleLabel={roleLabel}
            statusLabel={statusLabel}
            timeLabel={timeLabel}
          />
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

export default memo(TopicMessageFlowNode)
