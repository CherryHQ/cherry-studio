import { ArrowUp, GripVertical, Pause, Pencil, Play, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, ReorderableList, Tooltip } from '@cherrystudio/ui'
import { type ChatInputTokenKind, type ChatTokenView } from '@renderer/components/composer/chatTokenView'
import { ComposerToken } from '@renderer/components/composer/tokenView'
import { isComposerInputTokenKind } from '@renderer/utils/composerTokenPolicy'
import { cn } from '@renderer/utils/style'

import { ComposerDockCard } from './ComposerDockCard'
import { excludeComposerDraftTokens } from './composerDraft'
import type { FollowupQueueItem } from './useFollowupQueue'

interface QueuedFollowupsDockProps {
  items: FollowupQueueItem[]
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
          <Tooltip placement="top" content={t('chat.input.followup_queue.edit')}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-7 shadow-none text-muted-foreground"
              aria-label={t('chat.input.followup_queue.edit')}
              onClick={() => onEdit(item.id)}>
              <Pencil className="size-4" />
            </Button>
          </Tooltip>
        )}
        <Tooltip placement="top" content={t('chat.input.followup_queue.remove')}>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="size-7 shadow-none text-muted-foreground"
            aria-label={t('chat.input.followup_queue.remove')}
            onClick={() => onRemove(item.id)}>
            <X className="size-4" />
          </Button>
        </Tooltip>
      </div>
    </div>
  )
}

/**
 * Dock above the input listing queued follow-up drafts (queue mode). Items are drag-reorderable;
 * each can be steered into the running turn, edited back into the composer, or removed. Local queues can pause auto-drain. Renders via `ComposerSurface.queueContent`.
 */
export function QueuedFollowupsDock({
  items,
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
  if (items.length === 0) return null

  return (
    <ComposerDockCard
      title={t('chat.input.followup_queue.title', { count: items.length })}
      headerActions={
        onTogglePause ? (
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
        ) : null
      }>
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
    </ComposerDockCard>
  )
}
