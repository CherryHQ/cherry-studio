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
  ScrollArea
} from '@cherrystudio/ui'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { settingsFlatDividerClassName } from '@renderer/components/settingsLayoutStyles'
import { SettingDivider } from '@renderer/components/SettingsPrimitives'
import { cn } from '@renderer/utils/style'

export function MarketplaceFilterBar({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex min-w-0 shrink-0 flex-col">
      <div className="flex min-h-8 flex-col gap-2 @xl:flex-row @xl:items-center">
        {children}
        {actions}
      </div>
      <SettingDivider className={cn(settingsFlatDividerClassName, 'mt-2 mb-3')} />
    </div>
  )
}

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
    <div role="group" className={cn('min-w-0 flex-1', className)} aria-label={t('marketplace.categories')}>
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
  separateDescription = false,
  icon,
  onOpen,
  opensDialog = false,
  action,
  children
}: {
  name: string
  description: ReactNode
  separateDescription?: boolean
  icon: ReactNode
  onOpen?: (event: MouseEvent<HTMLButtonElement>) => void
  opensDialog?: boolean
  action: ReactNode
  children?: ReactNode
}) {
  const nameId = useId()
  const descId = useId()

  if (separateDescription && onOpen) {
    return (
      <div
        data-testid="marketplace-card"
        className="relative isolate flex h-full min-h-20 min-w-0 items-center gap-3 rounded-xl border border-border-subtle p-3 select-none has-[[data-marketplace-card-trigger]:focus-visible]:outline-3">
        {icon}
        <div className="min-w-0 flex-1">
          <Button
            variant="ghost"
            data-marketplace-card-trigger
            aria-labelledby={`${nameId} ${descId}`}
            className="flex h-auto min-h-0 max-w-full justify-start p-0 text-left font-medium after:absolute after:inset-0 after:rounded-xl after:content-[''] hover:bg-transparent focus-visible:bg-transparent focus-visible:outline-none"
            onClick={onOpen}>
            <OverflowTitle title={name}>
              <span id={nameId} className="truncate text-sm">
                {name}
              </span>
            </OverflowTitle>
          </Button>
          <p
            id={descId}
            className="relative z-10 mt-0.5 line-clamp-2 text-xs font-normal break-words whitespace-normal text-muted-foreground">
            {description}
          </p>
          {children}
        </div>
        <div className="relative z-10 flex shrink-0 items-center gap-1.5">{action}</div>
      </div>
    )
  }

  const body = (
    <>
      {icon}
      <div className="min-w-0 flex-1">
        <OverflowTitle title={name}>
          <div className="truncate text-sm font-medium">{name}</div>
        </OverflowTitle>
        <p className="mt-0.5 line-clamp-2 text-xs font-normal break-words whitespace-normal text-muted-foreground">
          {description}
        </p>
        {children}
      </div>
    </>
  )

  return (
    <div
      data-testid="marketplace-card"
      className="flex h-full min-w-0 items-center gap-2 rounded-xl border border-border-subtle pr-3 select-none">
      {onOpen ? (
        <Button
          variant="ghost"
          aria-label={opensDialog ? name : undefined}
          aria-haspopup={opensDialog ? 'dialog' : undefined}
          className="h-auto min-h-20 min-w-0 flex-1 justify-start gap-3 rounded-xl p-3 text-left hover:bg-transparent"
          onClick={onOpen}>
          {body}
        </Button>
      ) : (
        <div className="flex min-h-20 min-w-0 flex-1 items-center gap-3 p-3">{body}</div>
      )}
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
          <span className="min-w-0 flex-1 text-sm break-words">
            {name}
            {directory && <span className="block text-xs break-all text-muted-foreground">{directory}</span>}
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
          <p className="pr-6 pb-3 pl-9 text-[13px] leading-5 wrap-anywhere whitespace-pre-wrap text-muted-foreground">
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

export function MarketplaceCardAction({ className, ...props }: ComponentProps<typeof Button>) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      className={cn('size-7 shrink-0 rounded-full bg-background-subtle text-muted-foreground', className)}
      {...props}
    />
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
      <div className="grid grid-cols-1 gap-x-4 gap-y-2 @[720px]:grid-cols-2">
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
      className="extensions-page-scroll -mt-[3px] -ml-[3px] min-h-0 flex-1"
      contentProps={{ className: 'pt-[3px] pr-4 pb-4 pl-[3px]' }}
      data-testid="marketplace-virtual-grid">
      <div style={{ height: rows.getTotalSize(), position: 'relative' }}>
        {rows.getVirtualItems().map((row) => (
          <div
            key={row.key}
            ref={rows.measureElement}
            data-index={row.index}
            className="absolute top-0 left-0 grid w-full gap-4"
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

type VirtualSectionRow<T> =
  | { readonly type: 'heading'; readonly key: string; readonly title: string; readonly isFirstSection: boolean }
  | { readonly type: 'row'; readonly key: string; readonly items: readonly T[]; readonly isLastInSection: boolean }

export function MarketplaceVirtualSections<T extends { id: string }>({
  sections,
  renderItem,
  resetScrollKey,
  header
}: {
  sections: ReadonlyArray<{ readonly key: string; readonly title?: string; readonly items: readonly T[] }>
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
      className="extensions-page-scroll -mt-[3px] -ml-[3px] min-h-0 flex-1"
      contentProps={{ className: 'pt-[3px] pr-4 pb-4 pl-[3px]' }}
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
                    <h2 className={cn('pb-3 text-sm font-medium', !entry.isFirstSection && 'pt-7')}>{entry.title}</h2>
                  </div>
                )
              }
              return (
                <div
                  key={virtualRow.key}
                  ref={rowVirtualizer.measureElement}
                  data-index={virtualRow.index}
                  className={cn('absolute top-0 left-0 grid w-full gap-4', entry.isLastInSection ? 'pb-0' : 'pb-2')}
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
                <h2 key={entry.key} className={cn('pb-3 text-sm font-medium', !entry.isFirstSection && 'pt-7')}>
                  {entry.title}
                </h2>
              ) : (
                <div
                  key={entry.key}
                  className={cn('grid w-full gap-4', entry.isLastInSection ? 'pb-0' : 'pb-2')}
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
  const card = (
    <div className="flex h-21 items-center gap-3 rounded-xl border border-border-subtle px-3">
      <Skeleton className="size-10 rounded-xl" />
      <div className="flex-1 space-y-2">
        <Skeleton className="h-3 w-2/5" />
        <Skeleton className="h-2.5 w-3/5" />
        <Skeleton className="h-2.5 w-1/4" />
      </div>
    </div>
  )
  return (
    <div
      role="status"
      aria-label={t('common.loading')}
      className="grid grid-cols-1 gap-x-4 gap-y-2 @[720px]:grid-cols-2">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} aria-hidden>
          {card}
        </div>
      ))}
    </div>
  )
}

export function MarketplaceError({ message, retry }: { message?: string; retry: () => unknown }) {
  const { t } = useTranslation()
  return (
    <div role="alert" className="my-3 flex items-center justify-between gap-3 text-sm text-destructive">
      {message ?? t('marketplace.catalog_load_failed')}
      <Button variant="outline" size="sm" onClick={() => void retry()}>
        {t('common.retry')}
      </Button>
    </div>
  )
}

export function MarketplaceEmpty() {
  const { t } = useTranslation()
  return <EmptyState title={t('marketplace.no_results')} description={t('marketplace.no_results_description')} />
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
  icon,
  children
}: {
  name: string
  description: string
  type: string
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
              <OverflowTitle title={name}>
                <DialogTitle className="truncate">{name}</DialogTitle>
              </OverflowTitle>
              <Badge variant="secondary" className="shrink-0">
                {type}
              </Badge>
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
            <div className="text-xs text-muted-foreground">{label}</div>
            <OverflowTitle title={value}>
              <div className="mt-1 truncate text-sm font-medium">{value}</div>
            </OverflowTitle>
          </div>
        ))}
    </div>
  )
}
