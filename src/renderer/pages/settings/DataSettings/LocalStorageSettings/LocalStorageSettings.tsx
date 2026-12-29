import { useNavigate } from '@tanstack/react-router'
import { ChevronRight, FolderOpen, RefreshCw } from 'lucide-react'
import type React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, HelpTooltip, Skeleton, Tooltip, ScrollArea } from '@cherrystudio/ui'
import { useDataChange } from '@data/hooks/useDataChange'
import { loggerService } from '@logger'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi } from '@renderer/ipc'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { formatFileSize } from '@renderer/utils/file'
import { cn } from '@renderer/utils/style'
import type { CacheCleanupGroup } from '@shared/types/cacheCleanup'
import type {
  LocalStorageCategoryKey,
  LocalStorageOverview,
  LocalStorageClonedRepo,
  LocalStorageOrphanDirectory,
  LocalStorageManagedEnvironment
} from '@shared/types/localStorage'

import { CLEANUP_OPTIONS, useOverviewCacheCleanup } from '../ClearCacheChecklist'
import type { LocalStorageSubview } from '../dataPanels'
import { dataSettingsFirstGroupClassName } from '../dataSettingsStyles'
import { ClonedRepositories } from './ClonedRepositories'
import { ManagedWorktrees } from './ManagedWorktrees'
import { StorageDirectoryRemovalDialog } from './StorageDirectoryRemovalDialog'
import { formatBytes, handleOpenPath, shortenHome } from './storageDisplay'
import { initialInventory } from './StorageInventory'
import { WorkspaceEnvironmentReleaseModal } from './WorkspaceEnvironmentReleaseModal'

const logger = loggerService.withContext('LocalStorageSettings')
type OverviewBarKey = Exclude<LocalStorageCategoryKey, 'cache_logs'> | CacheCleanupGroup

const OVERVIEW_CATEGORY_ORDER: readonly Exclude<LocalStorageCategoryKey, 'cache_logs'>[] = [
  'worktrees',
  'repos',
  'app_data',
  'local_models',
  'dependencies'
]

const SEGMENT_COLORS: Record<OverviewBarKey, string> = {
  worktrees: 'bg-chart-1',
  repos: 'bg-chart-4',
  app_data: 'bg-chart-3',
  local_models: 'bg-chart-2',
  dependencies: 'bg-chart-7',
  normal_cache: 'bg-chart-5',
  site_data: 'bg-chart-6',
  orphaned_data: 'bg-foreground-tertiary',
  logs: 'bg-chart-8',
  legacy_v1: 'bg-error'
}

const CATEGORY_LABEL_KEYS: Record<Exclude<LocalStorageCategoryKey, 'cache_logs'>, string> = {
  worktrees: 'settings.data.local_storage.overview.worktrees',
  repos: 'settings.data.local_storage.overview.repos',
  app_data: 'settings.data.local_storage.overview.app_data',
  local_models: 'settings.dependencies.localModels.title',
  dependencies: 'settings.dependencies.title'
}

interface LocalStorageSettingsProps {
  readonly view?: LocalStorageSubview
  readonly onViewChange: (view: LocalStorageSubview | undefined) => void
}

export const LocalStorageSettings: React.FC<LocalStorageSettingsProps> = ({ view, onViewChange }) => {
  const { t } = useTranslation()
  const { theme } = useTheme()
  const navigate = useNavigate()
  const [overview, setOverview] = useState<LocalStorageOverview | null>(null)
  const [loadingOverview, setLoadingOverview] = useState(true)
  const [repos, setRepos] = useState(initialInventory)
  const [worktrees, setWorktrees] = useState(initialInventory)
  const [hoveredSegment, setHoveredSegment] = useState<OverviewBarKey | null>(null)
  const [overviewRefreshTick, setOverviewRefreshTick] = useState(0)
  const [releaseTarget, setReleaseTarget] = useState<
    LocalStorageManagedEnvironment | LocalStorageOrphanDirectory | LocalStorageClonedRepo | null
  >(null)
  const [cleaningSafe, setCleaningSafe] = useState(false)
  const cleaningSafeRef = useRef(false)
  const mountedRef = useRef(true)
  const overviewReqIdRef = useRef(0)
  const eventRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (eventRefreshTimerRef.current !== null) {
        clearTimeout(eventRefreshTimerRef.current)
        eventRefreshTimerRef.current = null
      }
    }
  }, [])

  const refreshOverview = useCallback(async () => {
    const requestId = ++overviewReqIdRef.current
    setLoadingOverview(true)
    try {
      const next = await ipcApi.request('app.local_storage.inspect_overview')
      if (!mountedRef.current || requestId !== overviewReqIdRef.current) return
      setOverview(next)
    } catch (error) {
      if (!mountedRef.current || requestId !== overviewReqIdRef.current) return
      setOverview(null)
      logger.warn('Failed to inspect local storage overview', error as Error)
      toast.error(t('settings.data.local_storage.toast.load_failed'))
    } finally {
      if (mountedRef.current && requestId === overviewReqIdRef.current) {
        setLoadingOverview(false)
      }
    }
  }, [t])

  const refreshAll = useCallback(() => {
    if (eventRefreshTimerRef.current !== null) {
      clearTimeout(eventRefreshTimerRef.current)
      eventRefreshTimerRef.current = null
    }
    setOverviewRefreshTick((tick) => tick + 1)
    void refreshOverview()
  }, [refreshOverview])

  const cacheCleanup = useOverviewCacheCleanup({
    overviewCacheGroups: overview?.cacheGroups,
    loadingOverview,
    hasOverview: overview !== null,
    refreshNonce: overviewRefreshTick,
    onRefreshOverview: refreshOverview
  })

  useEffect(() => {
    void refreshOverview()
  }, [refreshOverview])

  const scheduleRefreshAll = useCallback(() => {
    if (eventRefreshTimerRef.current !== null) clearTimeout(eventRefreshTimerRef.current)
    if (cleaningSafeRef.current) return
    eventRefreshTimerRef.current = setTimeout(() => {
      eventRefreshTimerRef.current = null
      refreshAll()
    }, 150)
  }, [refreshAll])

  useDataChange('/agent-workspaces', (effects) => {
    if (effects.some((effect) => effect.kind === 'membership')) scheduleRefreshAll()
  })

  useEffect(() => {
    const offStorage = ipcApi.on('app.local_storage.changed', scheduleRefreshAll)
    const offEnv = ipcApi.on('agent.workspace.environment.changed', scheduleRefreshAll)
    return () => {
      offStorage()
      offEnv()
    }
  }, [scheduleRefreshAll])
  const unavailableText = t('settings.data.clear_cache.unavailable')
  const handleCleanSafe = async (safe: readonly LocalStorageManagedEnvironment[]) => {
    if (cleaningSafe || !safe.length) return
    setCleaningSafe(true)
    const homePath = overview?.paths.homePath
    try {
      const estimate = formatBytes(
        safe.every((item) => item.sizeBytes !== null)
          ? safe.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0)
          : null,
        safe.some((item) => item.sizeCompleteness === 'partial') ? 'partial' : 'complete',
        unavailableText
      )
      const confirmed = await popup.confirm({
        title: t('settings.data.local_storage.action.clean_safe', { count: safe.length }),
        content: (
          <div className="space-y-3">
            <p className="font-medium">{t('settings.data.local_storage.estimated', { size: estimate })}</p>
            <ScrollArea className="max-h-[35vh]">
              <ul className="space-y-2">
                {safe.map((item) => (
                  <li key={item.id} className="flex items-baseline justify-between gap-3">
                    <div className="min-w-0 break-all">
                      {item.workspaceName && <span className="text-muted-foreground">{item.workspaceName} / </span>}
                      {item.label ?? item.name}
                      <div title={item.path} className="truncate text-xs text-muted-foreground">
                        {shortenHome(item.path, homePath)}
                      </div>
                    </div>
                    <span className="shrink-0 tabular-nums">
                      {formatBytes(item.sizeBytes, item.sizeCompleteness, unavailableText)}
                    </span>
                  </li>
                ))}
              </ul>
            </ScrollArea>
            <p className="text-destructive">{t('settings.data.local_storage.modal.ignored_warning')}</p>
          </div>
        ),
        okText: t('settings.data.local_storage.modal.confirm_delete'),
        cancelText: t('common.cancel'),
        okButtonProps: { danger: true }
      })
      if (!confirmed || !mountedRef.current) return
      cleaningSafeRef.current = true
      const result = await ipcApi.request('app.local_storage.clean_safe_environments', {
        environmentIds: safe.map((item) => item.id)
      })
      if (result.failedCount > 0 || result.skippedCount > 0) {
        toast.warning(
          t('settings.data.local_storage.toast.clean_safe_partial', {
            released: result.releasedCount,
            failed: result.failedCount,
            skipped: result.skippedCount,
            size: formatFileSize(result.freedBytes)
          })
        )
      } else {
        toast.success(
          t('settings.data.local_storage.toast.clean_safe_success', {
            count: result.releasedCount,
            size: formatFileSize(result.freedBytes)
          })
        )
      }
    } catch (error) {
      logger.error('Failed to clean safe workspace environments', error as Error)
      toast.error(t('settings.data.local_storage.toast.action_failed'))
    } finally {
      if (mountedRef.current) {
        setCleaningSafe(false)
        if (cleaningSafeRef.current) refreshAll()
      }
      cleaningSafeRef.current = false
    }
  }

  const categoryMap = useMemo(() => {
    const map = new Map<LocalStorageCategoryKey, LocalStorageOverview['categories'][number]>()
    for (const cat of overview?.categories ?? []) map.set(cat.key, cat)
    return map
  }, [overview])

  const visibleCacheOptions = useMemo(
    () => CLEANUP_OPTIONS.filter(({ group }) => cacheCleanup.visibleGroups.includes(group)),
    [cacheCleanup.visibleGroups]
  )
  const allCacheLoaded =
    overview !== null &&
    visibleCacheOptions.length > 0 &&
    visibleCacheOptions.every(({ group }) => !cacheCleanup.getOptionState(group).loading)
  const nonCacheBytes = OVERVIEW_CATEGORY_ORDER.reduce((sum, key) => sum + (categoryMap.get(key)?.bytes ?? 0), 0)
  const cacheBytesSum = visibleCacheOptions.reduce(
    (sum, { group }) => sum + (cacheCleanup.getOptionState(group).inspection?.size.bytes ?? 0),
    0
  )
  const displayTotalBytes = allCacheLoaded ? nonCacheBytes + cacheBytesSum : (overview?.totalBytes ?? 0)
  const displayCompleteness: 'complete' | 'partial' =
    overview?.completeness === 'partial' ||
    (!allCacheLoaded && !overview) ||
    visibleCacheOptions.some(({ group }) => {
      const state = cacheCleanup.getOptionState(group)
      return (
        !state.loading && (state.inspection?.size.bytes === null || state.inspection?.size.completeness === 'partial')
      )
    })
      ? 'partial'
      : 'complete'

  const barSegments: Array<{ key: OverviewBarKey; label: string; bytes: number; color: string }> = [
    ...OVERVIEW_CATEGORY_ORDER.map((key) => ({
      key,
      label: t(CATEGORY_LABEL_KEYS[key]),
      bytes: categoryMap.get(key)?.bytes ?? 0,
      color: SEGMENT_COLORS[key]
    })),
    ...(allCacheLoaded
      ? visibleCacheOptions.map(({ group, titleKey }) => ({
          key: group,
          label: t(titleKey),
          bytes: cacheCleanup.getOptionState(group).inspection?.size.bytes ?? 0,
          color: SEGMENT_COLORS[group]
        }))
      : (categoryMap.get('cache_logs')?.bytes ?? 0) > 0
        ? [
            {
              key: 'normal_cache' as const,
              label: t('settings.data.local_storage.overview.cache_logs'),
              bytes: categoryMap.get('cache_logs')?.bytes ?? 0,
              color: SEGMENT_COLORS.normal_cache
            }
          ]
        : [])
  ]
  const worktreesRoot = overview?.paths.environmentRoots.length === 1 ? overview.paths.environmentRoots[0] : undefined
  const renderCategoryMetric = (key: Exclude<LocalStorageCategoryKey, 'cache_logs'>) => {
    const cat = categoryMap.get(key)
    const sizeLabel = !cat
      ? loadingOverview
        ? '—'
        : unavailableText
      : formatBytes(cat.bytes, cat.completeness, unavailableText)
    const pct = displayTotalBytes > 0 && cat?.bytes != null ? Math.round((cat.bytes / displayTotalBytes) * 100) : 0
    return (
      <div className="flex shrink-0 items-baseline justify-end gap-1.5">
        <span className="text-[13px] font-medium tabular-nums text-foreground">{sizeLabel}</span>
        <span className="w-8 text-right text-xs tabular-nums text-muted-foreground">{pct >= 1 ? `${pct}%` : ''}</span>
      </div>
    )
  }

  const overviewRowClassName = (key: OverviewBarKey) =>
    cn('-mx-2 rounded-md px-2 py-1.5 transition-colors duration-150', hoveredSegment === key && 'bg-muted/40')

  const overviewActionsClassName = 'flex shrink-0 items-center justify-end gap-1.5 @lg/settings:w-48'

  return (
    <>
      {view === 'repos' ? (
        <ClonedRepositories
          onRelease={setReleaseTarget}
          state={repos}
          onChange={setRepos}
          overview={overview}
          onBack={() => onViewChange(undefined)}
          refreshTick={overviewRefreshTick}
        />
      ) : view === 'worktrees' ? (
        <ManagedWorktrees
          state={worktrees}
          onChange={setWorktrees}
          overview={overview}
          onBack={() => onViewChange(undefined)}
          onRelease={setReleaseTarget}
          onCleanSafe={handleCleanSafe}
          cleaningSafe={cleaningSafe}
          refreshAll={refreshAll}
          refreshTick={overviewRefreshTick}
        />
      ) : (
        <>
          <SettingsPageHeader
            title={t('settings.data.local_storage.title')}
            help={t('settings.data.local_storage.help')}
            className="mb-5"
          />

          {/* Group 1: Storage Overview */}
          <SettingGroup
            id="setting-data-local-storage-overview"
            theme={theme}
            variant="plain"
            className={cn(dataSettingsFirstGroupClassName, 'scroll-mt-6')}>
            <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
              <div className="flex items-center gap-1">
                <SettingTitle role="heading" aria-level={2}>
                  {t('settings.data.local_storage.overview.title')}
                </SettingTitle>
                <Tooltip content={t('settings.data.local_storage.action.refresh')} asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="size-7 text-muted-foreground hover:text-foreground"
                    aria-label={t('settings.data.local_storage.overview.refresh_aria')}
                    onClick={refreshAll}
                    disabled={loadingOverview}>
                    <RefreshCw className={cn('size-3.5', loadingOverview && 'animate-spin')} />
                  </Button>
                </Tooltip>
              </div>
              {overview && (
                <span className="text-xs tabular-nums text-muted-foreground">
                  {overview.disk.freeBytes !== null
                    ? t('settings.data.local_storage.overview.summary_with_free', {
                        total: formatBytes(displayTotalBytes, displayCompleteness, unavailableText),
                        free: formatFileSize(overview.disk.freeBytes)
                      })
                    : t('settings.data.local_storage.overview.summary', {
                        total: formatBytes(displayTotalBytes, displayCompleteness, unavailableText)
                      })}
                </span>
              )}
            </div>
            <SettingDivider className={settingsFlatDividerClassName} />

            {/* Capacity Bar */}
            <div className="py-2.5">
              {loadingOverview && !overview ? (
                <Skeleton className="h-2.5 w-full rounded-full" />
              ) : (
                <div className="flex h-2.5 w-full gap-1 overflow-hidden rounded-full bg-muted/60">
                  {displayTotalBytes > 0 &&
                    barSegments.map((segment) => {
                      if (segment.bytes <= 0) return null
                      const dimmed = hoveredSegment !== null && hoveredSegment !== segment.key
                      return (
                        <div
                          key={segment.key}
                          onMouseEnter={() => setHoveredSegment(segment.key)}
                          onMouseLeave={() => setHoveredSegment(null)}
                          className={cn(
                            'h-full min-w-1.5 rounded-full transition-all duration-200',
                            segment.color,
                            dimmed && 'opacity-25'
                          )}
                          style={{ flexGrow: segment.bytes }}
                          title={`${segment.label}: ${formatFileSize(segment.bytes)}`}
                        />
                      )
                    })}
                </div>
              )}
            </div>
            <SettingDivider className={settingsFlatDividerClassName} />

            {/* Worktrees row */}
            <SettingRow
              className={cn(overviewRowClassName('worktrees'), 'cursor-pointer')}
              onMouseEnter={() => setHoveredSegment('worktrees')}
              onMouseLeave={() => setHoveredSegment(null)}
              onClick={() => onViewChange('worktrees')}>
              <div className="flex min-w-0 flex-1 items-baseline gap-2.5">
                <SettingRowTitle className="shrink-0 gap-2">
                  <span className={cn('size-2 shrink-0 rounded-full', SEGMENT_COLORS.worktrees)} />
                  <span>{t('settings.data.local_storage.overview.worktrees')}</span>
                </SettingRowTitle>
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-3">
                {renderCategoryMetric('worktrees')}
                <div className={overviewActionsClassName}>
                  <Tooltip content={t('common.open')} asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="size-8 text-muted-foreground hover:text-foreground"
                      aria-label={t('common.open')}
                      disabled={!worktreesRoot}
                      onClick={(event) => {
                        event.stopPropagation()
                        handleOpenPath(worktreesRoot)
                      }}>
                      <FolderOpen className="size-4" />
                    </Button>
                  </Tooltip>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8 gap-1"
                    onClick={(event) => {
                      event.stopPropagation()
                      onViewChange('worktrees')
                    }}>
                    <span>{t('settings.data.local_storage.action.manage')}</span>
                    <ChevronRight className="size-3.5" />
                  </Button>
                </div>
              </div>
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />

            <SettingRow
              id="setting-data-local-storage-repos"
              className={cn(overviewRowClassName('repos'), 'cursor-pointer')}
              onClick={() => onViewChange('repos')}>
              <SettingRowTitle className="gap-2">
                <span className={cn('size-2 shrink-0 rounded-full', SEGMENT_COLORS.repos)} />
                {t('settings.data.local_storage.repos.title')}
              </SettingRowTitle>
              <div className="ml-auto flex shrink-0 items-center gap-3">
                {renderCategoryMetric('repos')}
                <div className={overviewActionsClassName}>
                  <Button type="button" variant="outline" size="sm" className="h-8 gap-1">
                    {t('settings.data.local_storage.action.manage')}
                    <ChevronRight className="size-3.5" />
                  </Button>
                </div>
              </div>
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />

            {/* App data row */}
            <SettingRow
              className={overviewRowClassName('app_data')}
              onMouseEnter={() => setHoveredSegment('app_data')}
              onMouseLeave={() => setHoveredSegment(null)}>
              <SettingRowTitle className="gap-2">
                <span className={cn('size-2 shrink-0 rounded-full', SEGMENT_COLORS.app_data)} />
                <span>{t('settings.data.local_storage.overview.app_data')}</span>
              </SettingRowTitle>
              <div className="ml-auto flex shrink-0 items-center gap-3">
                {renderCategoryMetric('app_data')}
                <div className={overviewActionsClassName}>
                  <Tooltip content={t('common.open')} asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="size-8 text-muted-foreground hover:text-foreground"
                      aria-label={t('common.open')}
                      disabled={!overview?.paths.appDataPath}
                      onClick={() => handleOpenPath(overview?.paths.appDataPath)}>
                      <FolderOpen className="size-4" />
                    </Button>
                  </Tooltip>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8"
                    onClick={() => void navigate({ to: '/settings/data', search: { panel: 'data' }, replace: true })}>
                    {t('settings.data.data.title')}
                  </Button>
                </div>
              </div>
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />

            {/* Local Models row */}
            <SettingRow
              className={overviewRowClassName('local_models')}
              onMouseEnter={() => setHoveredSegment('local_models')}
              onMouseLeave={() => setHoveredSegment(null)}>
              <SettingRowTitle className="gap-2">
                <span className={cn('size-2 shrink-0 rounded-full', SEGMENT_COLORS.local_models)} />
                <span>{t('settings.dependencies.localModels.title')}</span>
              </SettingRowTitle>
              <div className="ml-auto flex shrink-0 items-center gap-3">
                {renderCategoryMetric('local_models')}
                <div className={overviewActionsClassName}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8"
                    onClick={() => void navigate({ to: '/settings/local-models' })}>
                    {t('settings.dependencies.localModels.title')}
                  </Button>
                </div>
              </div>
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />

            {/* Dependencies / Local Tools row */}
            <SettingRow
              className={overviewRowClassName('dependencies')}
              onMouseEnter={() => setHoveredSegment('dependencies')}
              onMouseLeave={() => setHoveredSegment(null)}>
              <SettingRowTitle className="gap-2">
                <span className={cn('size-2 shrink-0 rounded-full', SEGMENT_COLORS.dependencies)} />
                <span>{t('settings.dependencies.title')}</span>
              </SettingRowTitle>
              <div className="ml-auto flex shrink-0 items-center gap-3">
                {renderCategoryMetric('dependencies')}
                <div className={overviewActionsClassName}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8"
                    onClick={() => void navigate({ to: '/settings/dependencies' })}>
                    {t('settings.dependencies.title')}
                  </Button>
                </div>
              </div>
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />

            {/* Cache & Logs rows expanded directly inside Storage Overview */}
            <div id="setting-data-local-storage-clear-cache" className="scroll-mt-6">
              {visibleCacheOptions.map(({ group, titleKey, descriptionKey }) => {
                const effectiveState = cacheCleanup.getOptionState(group)
                const effectiveInspection = effectiveState.inspection
                const bytes = effectiveInspection?.size.bytes ?? null
                const pct = displayTotalBytes > 0 && bytes != null ? Math.round((bytes / displayTotalBytes) * 100) : 0
                const isRowDisabled =
                  !overview ||
                  effectiveState.loading ||
                  cacheCleanup.cleaning ||
                  (group !== 'legacy_v1' &&
                    effectiveInspection?.size.bytes === 0 &&
                    effectiveInspection.size.completeness === 'complete')

                return (
                  <div key={group} data-testid={`local-storage-cache-${group}`}>
                    <SettingRow
                      className={overviewRowClassName(group)}
                      onMouseEnter={() => setHoveredSegment(group)}
                      onMouseLeave={() => setHoveredSegment(null)}>
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        <SettingRowTitle className="shrink-0 gap-2">
                          <span className={cn('size-2 shrink-0 rounded-full', SEGMENT_COLORS[group])} />
                          <span>{t(titleKey)}</span>
                        </SettingRowTitle>
                        <HelpTooltip content={t(descriptionKey)} />
                      </div>
                      <div className="ml-auto flex shrink-0 items-center gap-3">
                        <div className="flex shrink-0 items-baseline justify-end gap-1.5">
                          <span className="flex items-center gap-1 text-[13px] font-medium tabular-nums text-foreground">
                            {cacheCleanup.renderSize(effectiveState)}
                          </span>
                          <span className="w-8 text-right text-xs tabular-nums text-muted-foreground">
                            {pct >= 1 ? `${pct}%` : ''}
                          </span>
                        </div>
                        <div className={overviewActionsClassName}>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className={cn(
                              'h-8',
                              group === 'legacy_v1' &&
                                'hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive'
                            )}
                            disabled={isRowDisabled}
                            loading={cacheCleanup.cleaningGroup === group}
                            onClick={() => void cacheCleanup.clearSingleGroup(group)}>
                            {t('common.clear')}
                          </Button>
                        </div>
                      </div>
                    </SettingRow>
                    <SettingDivider className={settingsFlatDividerClassName} />
                  </div>
                )
              })}
            </div>
          </SettingGroup>
        </>
      )}
      {releaseTarget &&
        ('status' in releaseTarget ? (
          <WorkspaceEnvironmentReleaseModal
            key={releaseTarget.id}
            environment={releaseTarget}
            onClose={() => setReleaseTarget(null)}
            onCompleted={refreshAll}
          />
        ) : (
          <StorageDirectoryRemovalDialog
            target={releaseTarget}
            onClose={() => setReleaseTarget(null)}
            onCompleted={refreshAll}
          />
        ))}
    </>
  )
}

export default LocalStorageSettings
