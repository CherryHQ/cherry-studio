import { useVirtualizer } from '@tanstack/react-virtual'
import { Check, ChevronRight, Download, Loader2 } from 'lucide-react'
import { type ComponentProps, memo, type MouseEvent, type ReactNode, useEffect, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Checkbox,
  Skeleton,
  Button,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  EmptyState,
  HorizontalScrollContainer,
  Spinner,
  ScrollArea
} from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

export function MarketplaceCategoryFilter({
  categories,
  category,
  onCategoryChange,
  categoryLabel,
  leading,
  className
}: {
  categories: string[]
  category: string
  onCategoryChange: (category: string) => void
  categoryLabel: (category: string) => string
  /** Rendered before the pills, e.g. the source picker that scopes them. */
  leading?: ReactNode
  className?: string
}) {
  const { t } = useTranslation()
  return (
    <div role="group" className={cn('mb-3 shrink-0 pr-4', className)} aria-label={t('marketplace.categories')}>
      <HorizontalScrollContainer
        gap="4px"
        scrollLeftLabel={t('settings.models.filter.scroll_left')}
        scrollRightLabel={t('settings.models.filter.scroll_right')}>
        {leading ? (
          <>
            {leading}
            <span aria-hidden className="mx-1.5 h-4 w-px shrink-0 self-center bg-border" />
          </>
        ) : null}
        {['', ...categories].map((group) => (
          <Button
            key={group}
            variant="ghost"
            size="sm"
            className={'shrink-0 rounded-full ' + (category === group ? 'bg-accent' : '')}
            aria-pressed={category === group}
            onClick={() => onCategoryChange(group)}>
            {group ? categoryLabel(group) : t('common.all')}
          </Button>
        ))}
      </HorizontalScrollContainer>
    </div>
  )
}

export const MarketplaceCard = memo(function MarketplaceCard({
  name,
  description,
  selectableDescription = false,
  icon,
  onOpen,
  action,
  children
}: {
  name: string
  description: ReactNode
  selectableDescription?: boolean
  icon: ReactNode
  onOpen: (event: MouseEvent<HTMLButtonElement>) => void
  action: ReactNode
  children?: ReactNode
}) {
  const nameId = useId()
  const descId = useId()

  if (selectableDescription) {
    return (
      <div
        data-testid="marketplace-card"
        className="relative isolate flex h-full min-h-20 min-w-0 items-center gap-3 rounded-xl p-3 transition-colors hover:bg-accent/50 focus-within:bg-accent/50 has-[[data-marketplace-card-trigger]:focus-visible]:outline-3">
        {icon}
        <div className="min-w-0 flex-1">
          <Button
            variant="ghost"
            data-marketplace-card-trigger
            aria-labelledby={`${nameId} ${descId}`}
            className="flex h-auto min-h-0 max-w-full justify-start p-0 text-left font-medium hover:bg-transparent focus-visible:bg-transparent focus-visible:outline-none after:absolute after:inset-0 after:rounded-xl after:content-['']"
            onClick={onOpen}>
            <span id={nameId} className="truncate text-sm" title={name}>
              {name}
            </span>
          </Button>
          <p
            id={descId}
            className="relative z-10 mt-0.5 line-clamp-2 cursor-text select-text break-words text-xs font-normal whitespace-normal text-muted-foreground">
            {description}
          </p>
          {children}
        </div>
        <div className="relative z-10 flex shrink-0 items-center gap-1.5">{action}</div>
      </div>
    )
  }

  return (
    <div
      data-testid="marketplace-card"
      className="flex h-full min-w-0 items-center gap-2 rounded-xl pr-3 transition-colors hover:bg-accent/50 focus-within:bg-accent/50">
      <Button
        variant="ghost"
        className="h-auto min-h-20 min-w-0 flex-1 justify-start gap-3 rounded-xl p-3 text-left hover:bg-transparent"
        onClick={onOpen}>
        {icon}
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium" title={name}>
            {name}
          </div>
          <p className="text-muted-foreground mt-0.5 line-clamp-2 text-xs font-normal whitespace-normal break-words">
            {description}
          </p>
          {children}
        </div>
      </Button>
      {action}
    </div>
  )
})

export function SkillMemberRow({
  name,
  directory,
  description,
  downloads = 0,
  installed,
  checked,
  disabled,
  onCheck,
  expanded,
  onExpand,
  failure,
  installing,
  loading,
  failed
}: {
  name: string
  directory?: string
  description?: string | null
  downloads?: number
  installed: boolean
  checked: boolean
  disabled: boolean
  onCheck: (value: boolean) => void
  expanded: boolean
  onExpand: () => void
  failure?: string
  installing?: boolean
  loading?: boolean
  failed?: boolean
}) {
  const { t, i18n } = useTranslation()
  return (
    <div className="rounded-lg hover:bg-accent/50 data-[expanded=true]:bg-background-subtle" data-expanded={expanded}>
      <div className="flex min-h-10 items-center gap-3 px-2">
        {installed ? (
          <Check className="size-4 text-muted-foreground" />
        ) : (
          <Checkbox
            aria-label={directory ? name + ' · ' + directory : name}
            checked={checked}
            disabled={disabled}
            onCheckedChange={(value) => onCheck(value === true)}
          />
        )}
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onExpand}
          className="flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-md py-2 text-left focus-visible:ring-2 focus-visible:ring-ring">
          <span className="min-w-0 flex-1 break-words text-sm">
            {name}
            {directory && <span className="block break-all text-xs text-muted-foreground">{directory}</span>}
            {failure && (
              <span role="alert" className="block text-xs text-error">
                {failure}
              </span>
            )}
          </span>
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            {installed ? (
              t('settings.skills.installed')
            ) : installing ? (
              <Loader2 className="size-4 animate-spin" />
            ) : downloads > 0 ? (
              <>
                <Download className="size-3" />
                {downloads.toLocaleString(i18n.language)}
              </>
            ) : null}
          </span>
          <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground in-aria-expanded:rotate-90" />
        </button>
      </div>
      {expanded &&
        (description ? (
          <p className="pr-6 pb-3 pl-9 text-[13px] leading-5 whitespace-pre-wrap wrap-anywhere text-muted-foreground">
            {description}
          </p>
        ) : loading ? (
          <div role="status" aria-label={t('common.loading')} className="space-y-2 pr-6 pb-3 pl-9">
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-2/3" />
          </div>
        ) : (
          !failed && (
            <p className="pb-3 pl-9 text-xs text-muted-foreground">{t('library.skill_detail.no_description')}</p>
          )
        ))}
    </div>
  )
}

/**
 * Card action. Icon-only by default; `label` renders an outlined text pill, and
 * `done` marks an installed item whose hover swaps in `doneHoverLabel`.
 */
export function MarketplaceCardAction({
  className,
  label,
  done = false,
  doneHoverLabel,
  children,
  ...props
}: ComponentProps<typeof Button> & { label?: string; done?: boolean; doneHoverLabel?: string }) {
  if (label) {
    return (
      <Button
        variant="ghost"
        size="sm"
        className={cn(
          'group/action h-7 min-w-15 shrink-0 gap-1 rounded-full border px-3 text-xs font-medium active:scale-[0.97] [&_svg]:size-3.5',
          done
            ? 'border-transparent bg-background-subtle text-muted-foreground'
            : 'border-border text-foreground hover:bg-accent',
          // Removal is previewed in text, not in alarm colors.
          done && doneHoverLabel && 'hover:bg-accent hover:text-foreground',
          className
        )}
        {...props}>
        <span className={cn('inline-flex items-center gap-1', done && doneHoverLabel && 'group-hover/action:hidden')}>
          {children}
          {label}
        </span>
        {done && doneHoverLabel ? <span className="hidden group-hover/action:inline">{doneHoverLabel}</span> : null}
      </Button>
    )
  }
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      className={cn(
        'size-7 shrink-0 rounded-full bg-foreground/7 text-muted-foreground hover:bg-foreground/12 hover:text-foreground',
        className
      )}
      {...props}>
      {children}
    </Button>
  )
}

export function MarketplaceGrid<T extends { id: string }>({
  items,
  renderItem,
  virtualized = false,
  resetScrollKey
}: {
  items: readonly T[]
  renderItem: (item: T) => ReactNode
  virtualized?: boolean
  resetScrollKey?: string
}) {
  const [element, setElement] = useState<HTMLDivElement | null>(null)
  const [columns, setColumns] = useState(1)
  useEffect(() => {
    if (!element || !virtualized) return
    setColumns(element.clientWidth >= 720 ? 2 : 1)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => setColumns(entry.contentRect.width >= 720 ? 2 : 1))
    observer.observe(element)
    return () => observer.disconnect()
  }, [element, virtualized])
  useEffect(() => {
    if (element && resetScrollKey !== undefined) {
      element.scrollTo?.({ top: 0 })
    }
  }, [element, resetScrollKey])
  const rows = useVirtualizer({
    count: virtualized ? Math.ceil(items.length / columns) : 0,
    getScrollElement: () => element,
    estimateSize: () => 88,
    getItemKey: (index) => items[index * columns].id,
    overscan: 5,
    gap: 8,
    enabled: virtualized
  })
  if (!virtualized)
    return (
      <div className="grid grid-cols-1 gap-x-6 gap-y-2 @[720px]:grid-cols-2">
        {items.map((item) => (
          <div key={item.id} className="min-w-0">
            {renderItem(item)}
          </div>
        ))}
      </div>
    )
  // Negative margins with matching padding leave focus halos 3px of room inside the clip.
  return (
    <ScrollArea
      viewportProps={{ ref: setElement }}
      className="-mt-[3px] -ml-[3px] min-h-0 flex-1"
      contentProps={{ className: 'pt-[3px] pr-1 pb-4 pl-[3px]' }}
      data-testid="marketplace-virtual-grid">
      <div style={{ height: rows.getTotalSize(), position: 'relative' }}>
        {rows.getVirtualItems().map((row) => (
          <div
            key={row.key}
            ref={rows.measureElement}
            data-index={row.index}
            className="absolute top-0 left-0 grid w-full gap-x-6"
            style={{
              transform: 'translateY(' + row.start + 'px)',
              gridTemplateColumns: 'repeat(' + columns + ', minmax(0, 1fr))'
            }}>
            {items.slice(row.index * columns, (row.index + 1) * columns).map((item) => (
              <div key={item.id} className="min-w-0">
                {renderItem(item)}
              </div>
            ))}
          </div>
        ))}
      </div>
    </ScrollArea>
  )
}

// Cards bleed 12px past the content edge so their text lines up with the heading.
function SectionHeading({ entry }: { entry: { title: string; count?: number; isFirstSection: boolean } }) {
  return (
    <h2 className={cn('px-3 pb-3 text-sm font-medium', !entry.isFirstSection && 'pt-7')}>
      {entry.title}
      {entry.count !== undefined ? (
        <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">{entry.count}</span>
      ) : null}
    </h2>
  )
}

type VirtualSectionRow<T> =
  | {
      readonly type: 'heading'
      readonly key: string
      readonly title: string
      readonly count?: number
      readonly isFirstSection: boolean
    }
  | { readonly type: 'row'; readonly key: string; readonly items: readonly T[]; readonly isLastInSection: boolean }

export function MarketplaceVirtualSections<T extends { id: string }>({
  sections,
  renderItem,
  resetScrollKey,
  header
}: {
  sections: ReadonlyArray<{
    readonly key: string
    readonly title?: string
    readonly count?: number
    readonly items: readonly T[]
  }>
  renderItem: (item: T) => ReactNode
  resetScrollKey?: string
  header?: ReactNode
}) {
  const [element, setElement] = useState<HTMLDivElement | null>(null)
  const [viewportSize, setViewportSize] = useState({ height: 0, columns: 1 })
  const columns = viewportSize.columns
  const isVirtualized = viewportSize.height > 0

  useEffect(() => {
    if (!element) return
    const updateSize = (width: number, height: number) => {
      const nextColumns = width >= 720 ? 2 : 1
      setViewportSize((prev) =>
        prev.height === height && prev.columns === nextColumns ? prev : { height, columns: nextColumns }
      )
    }
    updateSize(element.clientWidth, element.clientHeight)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      updateSize(entry.contentRect.width, entry.contentRect.height)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [element])

  useEffect(() => {
    if (element && resetScrollKey !== undefined) {
      element.scrollTo?.({ top: 0 })
    }
  }, [element, resetScrollKey])

  const virtualRows = useMemo<VirtualSectionRow<T>[]>(() => {
    const rows: VirtualSectionRow<T>[] = []
    sections.forEach((section, sectionIndex) => {
      if (section.title) {
        rows.push({
          type: 'heading',
          key: `heading:${section.key}`,
          title: section.title,
          count: section.count,
          isFirstSection: sectionIndex === 0
        })
      }
      for (let i = 0; i < section.items.length; i += columns) {
        rows.push({
          type: 'row',
          key: `row:${section.key}:${section.items[i].id}`,
          items: section.items.slice(i, i + columns),
          isLastInSection: i + columns >= section.items.length
        })
      }
    })
    return rows
  }, [columns, sections])

  const rowVirtualizer = useVirtualizer({
    count: isVirtualized ? virtualRows.length : 0,
    getScrollElement: () => element,
    estimateSize: (index) => (virtualRows[index]?.type === 'heading' ? 40 : 88),
    getItemKey: (index) => virtualRows[index].key,
    overscan: 5,
    enabled: isVirtualized
  })

  return (
    <ScrollArea
      viewportProps={{ ref: setElement }}
      className="-mt-[3px] -ml-[3px] min-h-0 flex-1"
      contentProps={{ className: 'pt-[3px] pr-1 pb-4 pl-[3px]' }}
      data-testid="marketplace-virtual-sections">
      {header}
      {virtualRows.length > 0 ? (
        isVirtualized ? (
          <div style={{ height: rowVirtualizer.getTotalSize(), position: 'relative' }}>
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const entry = virtualRows[virtualRow.index]
              if (!entry) return null
              if (entry.type === 'heading') {
                return (
                  <div
                    key={virtualRow.key}
                    ref={rowVirtualizer.measureElement}
                    data-index={virtualRow.index}
                    className="absolute top-0 left-0 w-full"
                    style={{ transform: `translateY(${virtualRow.start}px)` }}>
                    <SectionHeading entry={entry} />
                  </div>
                )
              }
              return (
                <div
                  key={virtualRow.key}
                  ref={rowVirtualizer.measureElement}
                  data-index={virtualRow.index}
                  className={cn('absolute top-0 left-0 grid w-full gap-x-6', entry.isLastInSection ? 'pb-0' : 'pb-2')}
                  style={{
                    transform: `translateY(${virtualRow.start}px)`,
                    gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`
                  }}>
                  {entry.items.map((item) => (
                    <div key={item.id} className="min-w-0">
                      {renderItem(item)}
                    </div>
                  ))}
                </div>
              )
            })}
          </div>
        ) : (
          <div>
            {virtualRows.slice(0, 20).map((entry) =>
              entry.type === 'heading' ? (
                <SectionHeading key={entry.key} entry={entry} />
              ) : (
                <div
                  key={entry.key}
                  className={cn('grid w-full gap-x-6', entry.isLastInSection ? 'pb-0' : 'pb-2')}
                  style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
                  {entry.items.map((item) => (
                    <div key={item.id} className="min-w-0">
                      {renderItem(item)}
                    </div>
                  ))}
                </div>
              )
            )}
          </div>
        )
      ) : null}
    </ScrollArea>
  )
}

export function MarketplaceSkeleton({ count }: { count: number }) {
  const { t } = useTranslation()
  return (
    <div
      role="status"
      aria-label={t('common.loading')}
      className="grid grid-cols-1 gap-x-4 gap-y-2 @[720px]:grid-cols-2">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex h-21 items-center gap-3 rounded-xl border border-border-subtle px-3">
          <Skeleton className="size-10 rounded-xl" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-3 w-2/5" />
            <Skeleton className="h-2.5 w-3/5" />
            <Skeleton className="h-2.5 w-1/4" />
          </div>
        </div>
      ))}
    </div>
  )
}

export function MarketplaceLoadState({
  loading,
  error,
  empty,
  retry
}: {
  loading?: boolean
  error?: unknown
  empty: boolean
  retry?: () => unknown
}) {
  const { t } = useTranslation()
  if (error)
    return (
      <div role="alert" className="text-error my-3 flex items-center justify-between gap-3 text-sm">
        {t('marketplace.catalog_load_failed')}
        <Button variant="outline" size="sm" onClick={() => void retry?.()}>
          {t('common.retry')}
        </Button>
      </div>
    )
  if (loading)
    return (
      <div className="flex h-24 items-center justify-center">
        <Spinner text={t('common.loading')} />
      </div>
    )
  if (empty)
    return <EmptyState title={t('marketplace.no_results')} description={t('marketplace.no_results_description')} />
  return null
}

export function MarketplaceDetailContent({ className, ...props }: ComponentProps<typeof DialogContent>) {
  const { t } = useTranslation()
  return (
    <DialogContent
      size="default"
      motion="fade-scale"
      closeLabel={t('common.close')}
      className={cn(
        'flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 [--dialog-close-top:1.4375rem]',
        className
      )}
      {...props}
    />
  )
}

export function MarketplaceDetailHeader({
  name,
  description,
  type,
  category,
  icon,
  children
}: {
  name: string
  description: string
  type: string
  /** Shown as a quieter badge beside the type. */
  category?: string
  icon: ReactNode
  children?: ReactNode
}) {
  return (
    <>
      <DialogDescription className="sr-only">{description}</DialogDescription>
      <DialogHeader className="border-b border-border-subtle py-4 pr-14 pl-5">
        <div className="flex items-center gap-3">
          {icon}
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <DialogTitle className="truncate" title={name}>
                {name}
              </DialogTitle>
              <Badge variant="secondary" className="shrink-0">
                {type}
              </Badge>
              {category ? (
                <Badge variant="outline" className="shrink-0 border-border-subtle">
                  {category}
                </Badge>
              ) : null}
            </div>
            {children}
          </div>
        </div>
      </DialogHeader>
    </>
  )
}

export function MarketplaceDetailBody({ children }: { children: ReactNode }) {
  return (
    <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'space-y-4 px-5 py-4' }}>
      {children}
    </ScrollArea>
  )
}

export function MarketplaceDetailFooter({ children }: { children: ReactNode }) {
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border-subtle px-5 py-3.5">
      {children}
    </div>
  )
}

export function MarketplaceDetailProperties({ items }: { items: { label: string; value: string }[] }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,100px),1fr))] gap-2">
      {items
        .filter(({ value }) => value)
        .map(({ label, value }) => (
          <div key={label} className="min-w-0 rounded-lg bg-background-subtle px-3 py-2">
            <div className="text-muted-foreground text-xs">{label}</div>
            <div className="mt-1 truncate text-sm font-medium" title={value}>
              {value}
            </div>
          </div>
        ))}
    </div>
  )
}
