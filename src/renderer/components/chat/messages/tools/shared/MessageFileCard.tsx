import { ArrowUpRight, ChevronDown } from 'lucide-react'
import { type ComponentProps, type ReactNode, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { DiffFileSummary, DiffReviewTarget } from '@cherrystudio/protocol/ui/diff'
import { Button } from '@cherrystudio/ui'
import { getPathBasename } from '@renderer/components/chat/panes/artifactPanePath'
import { FileIcon } from '@renderer/components/icons/FileIcon'
import { cn } from '@renderer/utils/style'

export const COLLAPSED_FILE_CARD_LIMIT = 3

export interface DiffStatsTextProps {
  additions: number
  deletions: number
  partial?: boolean
  binary?: boolean
  title?: string
  className?: string
}

export function DiffStatsText({ additions, deletions, partial, binary, title, className }: DiffStatsTextProps) {
  const { t } = useTranslation()

  if (binary) {
    return (
      <span className={cn('shrink-0 text-xs text-muted-foreground', className)}>{t('agent.diff.binary_short')}</span>
    )
  }
  if (partial && additions === 0 && deletions === 0) {
    return <span className={cn('shrink-0 text-xs text-muted-foreground', className)}>{t('agent.diff.partial')}</span>
  }
  if (additions === 0 && deletions === 0) return null

  return (
    <span
      title={title}
      className={cn('inline-flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums', className)}>
      {additions > 0 ? <span className="text-success">+{additions}</span> : null}
      {deletions > 0 ? <span className="text-destructive">-{deletions}</span> : null}
    </span>
  )
}

export interface MessageFileCardProps extends Omit<ComponentProps<'div'>, 'title'> {
  path: string
  fileName: string
  title?: string
  ariaLabel?: string
  subtitle: ReactNode
  hoverSubtitle?: ReactNode
  onPrimaryClick?: () => void
  trailing?: ReactNode
}

/**
 * Shared message-footer file card matching the ReportArtifacts surface:
 * 0.5px border, subtle card fill, 32px FileIcon slot, title + hover-swapping subtitle,
 * and a composable trailing slot for diff counts, open-with actions, or both.
 */
export function MessageFileCard({
  path,
  fileName,
  title,
  ariaLabel,
  subtitle,
  hoverSubtitle,
  onPrimaryClick,
  trailing,
  className,
  ...divProps
}: MessageFileCardProps) {
  const showHoverSubtitle = Boolean(hoverSubtitle && onPrimaryClick)

  // The card shows focus for the primary button, whose own halo the card's overflow clip would cut.
  return (
    <div
      {...divProps}
      className={cn(
        'group/artifact flex w-full min-w-0 items-center overflow-hidden rounded-lg border-[0.5px] border-border bg-background-subtle transition-colors hover:bg-accent has-[>button:first-child:focus-visible]:outline-3',
        className
      )}>
      <button
        type="button"
        aria-disabled={!onPrimaryClick}
        onClick={onPrimaryClick}
        title={title ?? path}
        aria-label={ariaLabel}
        className="group/preview flex min-h-12 min-w-0 flex-1 cursor-pointer items-center gap-2.5 border-0 bg-transparent px-2.5 py-2 text-left outline-none aria-disabled:cursor-default">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-background">
          <FileIcon path={path} className="text-[20px]" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-medium text-[13px] text-foreground leading-5">{fileName}</span>
          <span aria-hidden className="grid min-w-0 text-muted-foreground text-xs leading-4">
            <span
              className={
                showHoverSubtitle
                  ? 'col-start-1 row-start-1 truncate group-hover/preview:invisible group-focus-visible/preview:invisible'
                  : 'col-start-1 row-start-1 truncate'
              }>
              {subtitle}
            </span>
            {showHoverSubtitle ? (
              <span className="invisible col-start-1 row-start-1 truncate group-hover/preview:visible group-focus-visible/preview:visible">
                {hoverSubtitle}
              </span>
            ) : null}
          </span>
        </span>
      </button>
      {trailing}
    </div>
  )
}

export interface MessageFileCardSectionProps<T> {
  label: ReactNode
  headerMeta?: ReactNode
  headerAction?: ReactNode
  items: readonly T[]
  renderItem: (item: T) => ReactNode
  collapsedLimit?: number
  testId?: string
  className?: string
}

export function MessageFileCardSection<T>({
  label,
  headerMeta,
  headerAction,
  items,
  renderItem,
  collapsedLimit = COLLAPSED_FILE_CARD_LIMIT,
  testId,
  className
}: MessageFileCardSectionProps<T>) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const listId = useId()
  const labelId = useId()
  const hiddenCount = items.length - collapsedLimit
  const visibleItems = expanded ? items : items.slice(0, collapsedLimit)

  return (
    <section
      aria-labelledby={labelId}
      data-testid={testId}
      className={cn('my-1 flex w-full flex-col gap-1.5', className)}>
      <div className="flex min-h-6 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <p id={labelId} className="font-medium text-muted-foreground">
            {label}
          </p>
          {headerMeta}
        </div>
        {headerAction}
      </div>
      <div id={listId} className="flex min-w-0 flex-col gap-1.5">
        {visibleItems.map(renderItem)}
      </div>
      {hiddenCount > 0 ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          aria-controls={listId}
          className="self-start text-muted-foreground"
          onClick={() => setExpanded((value) => !value)}>
          <ChevronDown aria-hidden className={expanded ? 'rotate-180' : undefined} />
          {expanded ? t('common.collapse') : t('chat.artifacts.show_remaining', { count: hiddenCount })}
        </Button>
      ) : null}
    </section>
  )
}

export interface TurnDiffFileCardSectionProps {
  turnId: string
  files: readonly DiffFileSummary[]
  partial?: boolean
  totalAdditions: number
  totalDeletions: number
  onReview: (target: DiffReviewTarget) => void
  label?: ReactNode
  testId?: string
}

export function TurnDiffReviewButton({
  turnId,
  onReview
}: {
  turnId: string
  onReview: (target: DiffReviewTarget) => void
}) {
  const { t } = useTranslation()
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
      onClick={() => onReview({ kind: 'turn', turnId })}>
      <span>{t('agent.diff.turn_bar.review')}</span>
      <ArrowUpRight size={13} aria-hidden />
    </Button>
  )
}

export function TurnDiffFileCardSection({
  turnId,
  files,
  partial = false,
  totalAdditions,
  totalDeletions,
  onReview,
  label,
  testId
}: TurnDiffFileCardSectionProps) {
  const { t } = useTranslation()
  const resolvedLabel =
    label ?? (partial ? t('agent.diff.partial') : t('agent.diff.turn_bar.files_changed', { count: files.length }))

  const headerMeta =
    !partial || totalAdditions > 0 || totalDeletions > 0 ? (
      <DiffStatsText
        additions={totalAdditions}
        deletions={totalDeletions}
        title={t('agent.diff.cumulative')}
        className="text-[11px]"
      />
    ) : null

  return (
    <MessageFileCardSection
      testId={testId ?? `agent-turn-diff-bar-${turnId}`}
      label={resolvedLabel}
      headerMeta={headerMeta}
      headerAction={<TurnDiffReviewButton turnId={turnId} onReview={onReview} />}
      items={files}
      renderItem={(file) => {
        const fileName = getPathBasename(file.path) || file.path
        const tooltip = file.previousPath ? `${file.previousPath} -> ${file.path}` : file.path
        return (
          <MessageFileCard
            key={file.path}
            path={file.path}
            fileName={fileName}
            title={tooltip}
            ariaLabel={`${t('agent.diff.turn_bar.review')} ${fileName}`}
            subtitle={file.path}
            hoverSubtitle={t('agent.diff.turn_bar.review')}
            onPrimaryClick={() => onReview({ kind: 'turn', turnId, filePath: file.path })}
            trailing={
              <span className="shrink-0 pr-3">
                <DiffStatsText
                  additions={file.additions}
                  deletions={file.deletions}
                  partial={file.partial}
                  binary={file.binary}
                />
              </span>
            }
          />
        )
      }}
    />
  )
}
