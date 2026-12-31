import { useVirtualizer } from '@tanstack/react-virtual'
import { Bot, ChevronDown, FolderSearch, Import, Plus, Search } from 'lucide-react'
import type { FC, ReactNode, RefObject } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  ScrollArea,
  Skeleton
} from '@cherrystudio/ui'
import CollapsibleSearchBar from '@renderer/components/CollapsibleSearchBar'
import { settingsFlatDividerClassName } from '@renderer/components/settingsLayoutStyles'
import { SettingDivider, SettingGroup, SettingsPageHeader, SettingTitle } from '@renderer/components/SettingsPrimitives'
import type { ResourceItem, ResourceType } from '@renderer/types/resourceCatalog'
import { RESOURCE_TYPE_META } from '@renderer/utils/resourceCatalog'
import { cn } from '@renderer/utils/style'

import { ResourceCatalogSearchInput } from '../ResourceCatalogSearchInput'
import { ResourceCard } from './ResourceCards'

const GRID_GAP_PX = 12
const RESOURCE_CARD_ROW_ESTIMATE_PX = 92
const SKILL_LIST_ROW_ESTIMATE_PX = 64

interface Props {
  resources: ResourceItem[]
  /** True when a catalog-level filter hides otherwise available resources. */
  hasHiddenResources?: boolean
  isLoading?: boolean
  activeResourceType: ResourceType
  search: string
  onSearchChange: (v: string) => void
  onEdit: (r: ResourceItem) => void
  onDelete: (r: ResourceItem) => void
  onCreate: (type: ResourceType) => void
  onOpenSkillMarketplace: () => void
  onOpenSystemSkills?: () => void
  onCreateSkillWithAgent?: () => void
  onLaunchSkill?: (resource: ResourceItem) => void
  onManagePlugin?: (pluginId?: string) => void
  toolbarLeading?: ReactNode
  variant?: 'library' | 'settings'
  /** Page heading for the settings layout. */
  title?: ReactNode
  description?: ReactNode
  headerActions?: ReactNode
  addActions?: ReactNode
  toolbarFooter?: ReactNode
  splitSecondarySection?: {
    title: string
    predicate: (resource: ResourceItem) => boolean
  }
}

function getGridColumnCount(width: number) {
  if (width >= 1024) return 3
  if (width >= 640) return 2
  return 1
}

function useGridColumnCount(scrollRef: RefObject<HTMLDivElement | null>) {
  const [gridState, setGridState] = useState({ columnCount: 1, measured: false })

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return

    const update = () => {
      const columnCount = getGridColumnCount(el.clientWidth)
      setGridState((prev) =>
        prev.measured && prev.columnCount === columnCount ? prev : { columnCount, measured: true }
      )
    }

    update()

    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update)
      return () => window.removeEventListener('resize', update)
    }

    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [scrollRef])

  return gridState.columnCount
}

interface SkillAddActionsProps {
  onCreateWithAgent?: () => void
  onSearchMarketplace: () => void
  onSearchSystem?: () => void
  onImportLocal: () => void
  isSettings: boolean
}

function SkillAddActions({
  onCreateWithAgent,
  onSearchMarketplace,
  onSearchSystem,
  onImportLocal,
  isSettings
}: SkillAddActionsProps) {
  const { t } = useTranslation()

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="default" size="sm" className={cn('shrink-0', isSettings && 'h-8')}>
          <Plus size={12} className="lucide-custom" />
          <span>{t(isSettings ? 'common.add' : 'library.skill_add.add')}</span>
          <ChevronDown size={12} className="text-primary-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40">
        {onCreateWithAgent ? (
          <DropdownMenuItem onSelect={onCreateWithAgent} className="gap-2">
            <Bot size={13} />
            <span>{t('library.skill_add.create_with_agent')}</span>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onSelect={onSearchMarketplace} className="gap-2">
          <Search size={13} />
          <span>{t('library.skill_add.online_search')}</span>
        </DropdownMenuItem>
        {onSearchSystem ? (
          <DropdownMenuItem onSelect={onSearchSystem} className="gap-2">
            <FolderSearch size={13} />
            <span>{t('library.skill_add.system_search')}</span>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onSelect={onImportLocal} className="gap-2">
          <Import size={13} />
          <span>{t('library.skill_add.local_import')}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export const ResourceGrid: FC<Props> = ({
  resources,
  hasHiddenResources = false,
  isLoading = false,
  activeResourceType,
  search,
  onSearchChange,
  onEdit,
  onDelete,
  onCreate,
  onOpenSkillMarketplace,
  onOpenSystemSkills,
  onCreateSkillWithAgent,
  onLaunchSkill,
  onManagePlugin,
  toolbarLeading,
  variant = 'library',
  title,
  description,
  headerActions,
  addActions: customAddActions,
  toolbarFooter,
  splitSecondarySection
}) => {
  const { t } = useTranslation()
  const hasNoMatches = Boolean(search) || hasHiddenResources
  const isSettings = variant === 'settings'
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const responsiveColumnCount = useGridColumnCount(contentRef)
  const columnCount = isSettings ? 1 : responsiveColumnCount
  const secondaryPredicate = isSettings ? splitSecondarySection?.predicate : undefined
  const { primaryResources, secondaryResources } = useMemo(() => {
    if (!secondaryPredicate) {
      return { primaryResources: resources, secondaryResources: [] as ResourceItem[] }
    }
    const primary: ResourceItem[] = []
    const secondary: ResourceItem[] = []
    for (const resource of resources) {
      if (secondaryPredicate(resource)) secondary.push(resource)
      else primary.push(resource)
    }
    return { primaryResources: primary, secondaryResources: secondary }
  }, [resources, secondaryPredicate])

  const resolvedAddActions =
    customAddActions ??
    (activeResourceType === 'skill' ? (
      <SkillAddActions
        onCreateWithAgent={onCreateSkillWithAgent}
        onSearchMarketplace={onOpenSkillMarketplace}
        onSearchSystem={onOpenSystemSkills}
        onImportLocal={() => onCreate('skill')}
        isSettings={isSettings}
      />
    ) : (
      <Button
        variant="default"
        size={isSettings ? 'default' : 'sm'}
        onClick={() => onCreate(activeResourceType)}
        className="shrink-0">
        <Plus size={isSettings ? 16 : 12} className="lucide-custom" />
        <span>{t('library.create_menu.create', { type: t(RESOURCE_TYPE_META[activeResourceType].labelKey) })}</span>
      </Button>
    ))

  const searchInput = (
    <ResourceCatalogSearchInput
      value={search}
      onValueChange={onSearchChange}
      placeholder={t('library.toolbar.search_placeholder')}
      className="max-w-64 min-w-0 flex-1"
    />
  )

  const settingsSearchInput = (
    <CollapsibleSearchBar
      onSearch={onSearchChange}
      value={search}
      placeholder={t('common.search')}
      label={t('common.search')}
      variant="settings"
    />
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        className={cn(
          'flex shrink-0 flex-col',
          isSettings ? 'mx-auto w-full max-w-5xl' : 'border-b border-border-subtle'
        )}>
        {isSettings ? (
          <>
            <SettingsPageHeader
              title={title}
              help={description}
              className={toolbarFooter ? 'mb-3' : 'mb-0'}
              actionLayout="toolbar"
              action={
                <>
                  {headerActions}
                  {toolbarLeading}
                  {settingsSearchInput}
                  {resolvedAddActions}
                </>
              }
            />
            <div className="flex min-w-0 flex-col px-4">
              {toolbarFooter}
              <SettingDivider className={cn(settingsFlatDividerClassName, Boolean(toolbarFooter) && 'mt-0')} />
            </div>
          </>
        ) : (
          <>
            <div className="flex h-12 shrink-0 items-center gap-2 px-5">
              {toolbarLeading && <div className="flex shrink-0 items-center">{toolbarLeading}</div>}
              {searchInput}

              <div className="flex-1" />

              <div className="flex shrink-0 items-center gap-2">{resolvedAddActions}</div>
            </div>
            {toolbarFooter ? (
              <div className="mt-3 flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle">
                {toolbarFooter}
              </div>
            ) : null}
          </>
        )}
      </div>

      {/* In settings, the top padding keeps the first row's focus halo inside the scroll clip; the margin cancels it. */}
      <ScrollArea
        viewportProps={{ ref: scrollRef }}
        className={cn('min-h-0 flex-1', isSettings && '-mt-[3px]')}
        contentProps={{ className: isSettings ? 'pt-[3px] pb-4' : 'px-5 py-4' }}>
        <div ref={contentRef} className={cn(isSettings && 'mx-auto w-full max-w-5xl px-4')}>
          {isLoading ? (
            <ResourceGridLoadingState columnCount={columnCount} resourceType={activeResourceType} variant={variant} />
          ) : resources.length === 0 ? (
            <EmptyState
              title={hasNoMatches ? t('library.empty_state.no_match_title') : t('library.empty_state.title')}
              description={
                hasNoMatches ? t('library.empty_state.no_match_description') : t('library.empty_state.description')
              }
              className="py-20"
            />
          ) : isSettings && splitSecondarySection ? (
            <>
              {primaryResources.length > 0 && (
                <VirtualizedResourceGrid
                  scrollRef={scrollRef}
                  columnCount={columnCount}
                  resources={primaryResources}
                  variant={variant}
                  onDelete={onDelete}
                  onEdit={onEdit}
                  onLaunchSkill={onLaunchSkill}
                  onManagePlugin={onManagePlugin}
                />
              )}
              {secondaryResources.length > 0 && (
                <SettingGroup
                  variant="plain"
                  className={cn('border-t-0 pt-0', primaryResources.length > 0 ? 'mt-6' : 'mt-0')}>
                  <SettingTitle>{splitSecondarySection.title}</SettingTitle>
                  <SettingDivider className={settingsFlatDividerClassName} />
                  {secondaryResources.map((resource) => (
                    <div key={resource.id}>
                      <ResourceCard
                        resource={resource}
                        variant={variant}
                        onDelete={onDelete}
                        onEdit={onEdit}
                        onLaunchSkill={onLaunchSkill}
                        onManagePlugin={onManagePlugin}
                      />
                      <SettingDivider className={settingsFlatDividerClassName} />
                    </div>
                  ))}
                </SettingGroup>
              )}
            </>
          ) : (
            <VirtualizedResourceGrid
              scrollRef={scrollRef}
              columnCount={columnCount}
              resources={resources}
              variant={variant}
              onDelete={onDelete}
              onEdit={onEdit}
              onLaunchSkill={onLaunchSkill}
              onManagePlugin={onManagePlugin}
            />
          )}
        </div>
      </ScrollArea>
    </div>
  )
}

function ResourceGridLoadingState({
  columnCount,
  resourceType,
  variant
}: {
  columnCount: number
  resourceType: ResourceType
  variant: NonNullable<Props['variant']>
}) {
  const count = Math.max(columnCount, 1) * 4
  const isSkillList = variant === 'settings' && resourceType === 'skill'

  return (
    <div
      className={cn('grid', !isSkillList && 'gap-3')}
      data-testid="resource-grid-loading"
      style={{ gridTemplateColumns: `repeat(${columnCount}, minmax(0, 1fr))` }}>
      {Array.from({ length: count }, (_, index) => (
        <div
          key={index}
          className={cn(!isSkillList && 'rounded-lg border border-border-subtle bg-card p-3.5')}
          style={
            resourceType === 'skill' && !isSkillList
              ? { backgroundColor: 'var(--settings-group-background, var(--card))' }
              : undefined
          }>
          <div className={cn('flex items-center gap-3', isSkillList && 'py-1')}>
            {!isSkillList && <Skeleton className="size-10 rounded-lg" />}
            <div className="min-w-0 flex-1 space-y-2">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-3 w-full" />
            </div>
          </div>
          {isSkillList && <SettingDivider className={settingsFlatDividerClassName} />}
        </div>
      ))}
    </div>
  )
}

interface VirtualizedResourceGridProps {
  scrollRef: RefObject<HTMLDivElement | null>
  columnCount: number
  resources: ResourceItem[]
  variant: 'library' | 'settings'
  onDelete: (r: ResourceItem) => void
  onEdit: (r: ResourceItem) => void
  onLaunchSkill?: (r: ResourceItem) => void
  onManagePlugin?: (pluginId?: string) => void
}

function VirtualizedResourceGrid({
  scrollRef,
  columnCount,
  resources,
  variant,
  onDelete,
  onEdit,
  onLaunchSkill,
  onManagePlugin
}: VirtualizedResourceGridProps) {
  const isSkillList = variant === 'settings' && columnCount === 1 && resources[0]?.type === 'skill'
  const rows = useMemo(() => {
    const nextRows: ResourceItem[][] = []
    for (let i = 0; i < resources.length; i += columnCount) {
      nextRows.push(resources.slice(i, i + columnCount))
    }
    return nextRows
  }, [columnCount, resources])

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => (isSkillList ? SKILL_LIST_ROW_ESTIMATE_PX : RESOURCE_CARD_ROW_ESTIMATE_PX + GRID_GAP_PX),
    overscan: 4
  })

  const grid = (
    <div style={{ height: rowVirtualizer.getTotalSize(), position: 'relative' }}>
      {rowVirtualizer.getVirtualItems().map((virtualRow) => {
        const row = rows[virtualRow.index] ?? []
        return (
          <div
            key={virtualRow.key}
            ref={rowVirtualizer.measureElement}
            data-index={virtualRow.index}
            className={cn('grid', !isSkillList && 'gap-3 pb-3')}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              gridTemplateColumns: `repeat(${columnCount}, minmax(0, 1fr))`,
              transform: `translateY(${virtualRow.start}px)`
            }}>
            {row.map((resource) => (
              <ResourceCard
                key={resource.id}
                resource={resource}
                variant={variant}
                onDelete={onDelete}
                onEdit={onEdit}
                onLaunchSkill={onLaunchSkill}
                onManagePlugin={onManagePlugin}
              />
            ))}
            {isSkillList && <SettingDivider className={settingsFlatDividerClassName} />}
          </div>
        )
      })}
    </div>
  )
  return isSkillList ? (
    <SettingGroup variant="plain" className="mt-0 border-t-0 pt-0">
      {grid}
    </SettingGroup>
  ) : (
    grid
  )
}

export default ResourceGrid
