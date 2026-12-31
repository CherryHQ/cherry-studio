import { ArrowUp, ChevronRight, GripVertical, MessagesSquare, Pause, Pencil, Play, Terminal, X } from 'lucide-react'
import { motion } from 'motion/react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, ReorderableList, ScrollArea, Tooltip } from '@cherrystudio/ui'
import { type ChatInputTokenKind, type ChatTokenView } from '@renderer/components/composer/chatTokenView'
import { ComposerToken } from '@renderer/components/composer/tokenView'
import { isComposerInputTokenKind } from '@renderer/utils/composerTokenPolicy'
import { cn } from '@renderer/utils/style'
import type { AgentSessionPendingShellWakeup } from '@shared/ai/agentSessionShellWakeups'

import { excludeComposerDraftTokens } from './composerDraft'
import type { QueuedSessionDeliveryItem } from './queuedSessionDeliveries'
import type { FollowupQueueItem } from './useFollowupQueue'

const QUEUE_EASE = [0.23, 1, 0.32, 1] as const
const QUEUE_CSS_EASE = `cubic-bezier(${QUEUE_EASE.join(',')})`

interface QueuedFollowupsDockProps {
  items: FollowupQueueItem[]
  deliveries?: readonly QueuedSessionDeliveryItem[]
  shellWakeups?: readonly AgentSessionPendingShellWakeup[]
  onOpenDelivery?: (delivery: QueuedSessionDeliveryItem) => void
  paused?: boolean
  onTogglePause?: () => void
  onSteer?: (id: string) => void
  onEdit?: (id: string) => void
  onRemove: (id: string) => void
  onReorder: (nextItems: FollowupQueueItem[]) => void
  onDragStart?: () => void
  isSteerDisabled?: (item: FollowupQueueItem) => boolean
  steerDisabledReason?: string
}

/** Read-only chips for a queued draft's composer tokens (file / skill / knowledge / quote …). */
function DraftTokenChips({ item, hasText }: { item: FollowupQueueItem; hasText: boolean }) {
  const tokens = (item.draft?.tokens ?? []).filter((token) => isComposerInputTokenKind(token.kind))
  if (tokens.length === 0) return null
  return (
    <div className={cn('flex flex-wrap gap-1', hasText && 'mt-1')}>
      {tokens.map((token) => (
        <ComposerToken
          key={token.id}
          token={
            {
              id: token.id,
              kind: token.kind as ChatInputTokenKind,
              label: token.label,
              description: token.description,
              promptText: token.promptText,
              payload: token.payload
            } satisfies ChatTokenView
          }
        />
      ))}
    </div>
  )
}

function QueuedFollowupRow({
  item,
  dragging,
  onSteer,
  onEdit,
  onRemove,
  isSteerDisabled,
  steerDisabledReason
}: {
  item: FollowupQueueItem
  dragging: boolean
  onSteer?: (id: string) => void
  onEdit?: (id: string) => void
  onRemove: (id: string) => void
  isSteerDisabled?: (item: FollowupQueueItem) => boolean
  steerDisabledReason?: string
}) {
  const { t } = useTranslation()
  const previewText = item.draft
    ? excludeComposerDraftTokens(item.draft, (token) => isComposerInputTokenKind(token.kind)).text.trim()
    : item.payload.text
  const steerDisabled = item.editing || isSteerDisabled?.(item)

  return (
    <div className="group flex items-center gap-1.5 rounded-[12px] bg-muted/40 px-2 py-1.5">
      <span
        aria-hidden
        data-dragging={dragging ? 'true' : 'false'}
        className="text-muted-foreground flex shrink-0 cursor-grab items-center justify-center opacity-0 transition-opacity duration-150 group-hover:opacity-100 data-[dragging=true]:opacity-100">
        <GripVertical className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        {previewText ? <span className="line-clamp-2 text-sm text-foreground">{previewText}</span> : null}
        <DraftTokenChips item={item} hasText={Boolean(previewText)} />
      </div>
      {item.editing && <Badge variant="secondary">{t('chat.input.followup_queue.editing')}</Badge>}
      <div className="text-muted-foreground flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        {onSteer ? (
          <Tooltip
            placement="top"
            content={
              steerDisabled
                ? item.editing
                  ? t('chat.input.followup_queue.editing')
                  : (steerDisabledReason ?? t('chat.input.followup_queue.steer'))
                : t('chat.input.followup_queue.steer')
            }>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-7 shadow-none"
              aria-label={t('chat.input.followup_queue.steer')}
              disabled={steerDisabled}
              onClick={() => onSteer(item.id)}>
              <ArrowUp className="size-4" />
            </Button>
          </Tooltip>
        ) : null}
        {onEdit && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="size-7 shadow-none text-muted-foreground"
            aria-label={t('chat.input.followup_queue.edit')}
            onClick={() => onEdit(item.id)}>
            <Pencil className="size-4" />
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="size-7 shadow-none text-muted-foreground"
          aria-label={t('chat.input.followup_queue.remove')}
          onClick={() => onRemove(item.id)}>
          <X className="size-4" />
        </Button>
      </div>
    </div>
  )
}

function QueuedDeliveryRow({
  delivery,
  onOpen
}: {
  delivery: QueuedSessionDeliveryItem
  onOpen?: (delivery: QueuedSessionDeliveryItem) => void
}) {
  const { t } = useTranslation()
  const senderLabel = t('agent.session_delivery.from', {
    agent: delivery.senderAgentName,
    session: delivery.senderSessionName
  })
  const labelClassName = 'min-w-0 max-w-[55%] shrink-0 truncate text-left text-sm font-normal text-foreground'
  return (
    <div
      data-testid="queued-session-delivery"
      className="flex min-w-0 items-center gap-1.5 rounded-[12px] bg-muted/40 px-2 py-1.5">
      <MessagesSquare aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      {onOpen ? (
        <button
          type="button"
          title={t('message.tools.sessionCreate.open')}
          className={cn(
            labelClassName,
            'transition-colors hover:text-link hover:underline focus-visible:text-link focus-visible:underline focus-visible:outline-hidden'
          )}
          onClick={() => onOpen(delivery)}>
          {senderLabel}
        </button>
      ) : (
        <span className={labelClassName}>{senderLabel}</span>
      )}
      {delivery.previewText ? (
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{delivery.previewText}</span>
      ) : null}
    </div>
  )
}

function QueuedShellWakeupRow({ item }: { item: AgentSessionPendingShellWakeup }) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="queued-shell-wakeup"
      className="flex min-w-0 items-center gap-1.5 rounded-[12px] bg-muted/40 px-2 py-1.5">
      <Terminal aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      <span className="shrink-0 text-sm text-foreground">{t('chat.input.followup_queue.shell_wakeup')}</span>
      {item.command ? (
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{item.command}</span>
      ) : null}
    </div>
  )
}

/**
 * Dock above the input listing queued follow-up drafts and accepted cross-Session deliveries.
 * Follow-ups are drag-reorderable and editable; deliveries are read-only rows from their sender Session.
 */
export function QueuedFollowupsDock({
  items,
  deliveries,
  shellWakeups,
  onOpenDelivery,
  paused,
  onTogglePause,
  onSteer,
  onEdit,
  onRemove,
  onReorder,
  onDragStart,
  isSteerDisabled,
  steerDisabledReason
}: QueuedFollowupsDockProps) {
  const { t } = useTranslation()
  const [isExpanded, setIsExpanded] = useState(false)
  const [shouldAnimate, setShouldAnimate] = useState(false)
  const listId = useId()
  const transition = {
    type: 'tween' as const,
    duration: shouldAnimate ? 0.2 : 0,
    ease: QUEUE_EASE
  }
  const deliveryItems = deliveries ?? []
  const wakeupItems = shellWakeups ?? []
  const totalCount = items.length + deliveryItems.length + wakeupItems.length
  if (totalCount === 0) return null

  return (
    <motion.div
      layout
      layoutDependency={isExpanded}
      transition={transition}
      className="relative mx-2 mb-1.5 border-[0.5px] border-border p-1.5 backdrop-blur"
      style={{
        borderRadius: 16,
        originY: 1,
        backgroundColor: 'color-mix(in srgb, var(--background) 88%, transparent)'
      }}>
      <motion.div
        layout="position"
        layoutDependency={isExpanded}
        transition={transition}
        className={cn('flex items-center justify-between px-1.5', isExpanded && 'pb-1')}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="text-muted-foreground h-6 min-h-0 flex-1 justify-start gap-1 px-0 text-xs font-normal shadow-none transition-colors hover:bg-transparent"
          aria-expanded={isExpanded}
          aria-controls={listId}
          onClick={(event) => {
            setShouldAnimate(event.detail > 0 && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
            setIsExpanded((value) => !value)
          }}>
          {t('chat.input.followup_queue.title', { count: totalCount })}
          <span
            aria-hidden
            className="inline-flex"
            style={{
              transform: isExpanded ? 'rotate(90deg)' : 'rotate(0deg)',
              transitionProperty: 'transform',
              transitionDuration: `${transition.duration}s`,
              transitionTimingFunction: QUEUE_CSS_EASE
            }}>
            <ChevronRight className="size-3.5" />
          </span>
        </Button>
        {items.length > 0 && onTogglePause ? (
          <Tooltip
            placement="top"
            content={paused ? t('chat.input.followup_queue.resume') : t('chat.input.followup_queue.pause')}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-6 shadow-none"
              aria-label={paused ? t('chat.input.followup_queue.resume') : t('chat.input.followup_queue.pause')}
              onClick={onTogglePause}>
              {paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
            </Button>
          </Tooltip>
        ) : null}
      </motion.div>
      <motion.div
        id={listId}
        aria-hidden={!isExpanded}
        inert={!isExpanded}
        layout="position"
        layoutDependency={isExpanded}
        transition={transition}
        className="relative"
        style={{ height: isExpanded ? 'auto' : 0 }}>
        {/* flow-root stops the scroll area's negative margin from collapsing into the dock when collapsed. */}
        <motion.div layout="position" layoutDependency={isExpanded} transition={transition} className="flow-root">
          {/* The cancelled 3px padding keeps the rows' drag-stop focus halos inside the scroll viewport. */}
          <ScrollArea
            type="auto"
            className="-m-[3px] max-h-[calc(10rem+6px)] transition-[opacity,transform]"
            contentProps={{ className: 'p-[3px]' }}
            style={{
              opacity: isExpanded ? 1 : 0,
              transform: isExpanded ? 'translateY(0px)' : 'translateY(4px)',
              transitionDuration: `${transition.duration}s`,
              transitionTimingFunction: QUEUE_CSS_EASE
            }}>
            <div className="flex flex-col gap-1">
              {items.length > 0 ? (
                <ReorderableList
                  items={items}
                  getId={(item) => item.id}
                  onReorder={onReorder}
                  onDragStateChange={
                    onDragStart &&
                    ((dragging) => {
                      if (dragging) onDragStart()
                    })
                  }
                  direction="vertical"
                  gap={4}
                  // The row wrapper is the keyboard drag stop; match the row's rounded-[12px] so its halo does too.
                  itemStyle={{ borderRadius: 12 }}
                  renderItem={(item, _index, { dragging }) => (
                    <QueuedFollowupRow
                      item={item}
                      dragging={dragging}
                      onSteer={onSteer}
                      onEdit={onEdit}
                      onRemove={onRemove}
                      isSteerDisabled={isSteerDisabled}
                      steerDisabledReason={steerDisabledReason}
                    />
                  )}
                />
              ) : null}
              {wakeupItems.map((item) => (
                <QueuedShellWakeupRow key={item.id} item={item} />
              ))}
              {deliveryItems.map((delivery) => (
                <QueuedDeliveryRow key={delivery.id} delivery={delivery} onOpen={onOpenDelivery} />
              ))}
            </div>
          </ScrollArea>
        </motion.div>
      </motion.div>
    </motion.div>
  )
}
