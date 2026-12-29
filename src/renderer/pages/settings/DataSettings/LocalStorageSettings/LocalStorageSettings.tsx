import { ChevronRight, RefreshCw } from 'lucide-react'
import type React from 'react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import type {
  LocalStorageCategoryKey,
  LocalStorageOverview,
  LocalStorageClonedRepo,
  LocalStorageOrphanDirectory,
  LocalStorageManagedEnvironment
} from '@shared/types/localStorage'

import { CLEANUP_OPTIONS, useOverviewCacheCleanup } from '../ClearCacheChecklist'
import { LOCAL_STORAGE_SUBVIEWS, type LocalStorageSubview } from '../dataPanels'
import { dataSettingsFirstGroupClassName } from '../dataSettingsStyles'
import { ClonedRepositories } from './ClonedRepositories'
import { ManagedWorktrees } from './ManagedWorktrees'
import { StorageBreakdown } from './StorageBreakdown'
import { StorageDirectoryRemovalDialog } from './StorageDirectoryRemovalDialog'
import { formatBytes, shortenHome } from './storageDisplay'
import { initialInventory, StorageBack } from './StorageInventory'
import { WorkspaceEnvironmentReleaseModal } from './WorkspaceEnvironmentReleaseModal'

const logger = loggerService.withContext('LocalStorageSettings')
const LocalModelsSection = lazy(() => import('../../DependenciesSettings/LocalModelsSection'))

const SEGMENT_COLORS: Record<LocalStorageCategoryKey, string> = {
  worktrees: 'bg-chart-1',
  repos: 'bg-chart-4',
  app_data: 'bg-chart-3',
  local_models: 'bg-chart-2',
  dependencies: 'bg-chart-5',
  cache_logs: 'bg-foreground-tertiary'
}

const CATEGORY_LABEL_KEYS: Record<LocalStorageCategoryKey, string> = {
  worktrees: 'settings.data.local_storage.overview.worktrees',
  repos: 'settings.data.local_storage.overview.repos',
  app_data: 'settings.data.local_storage.overview.app_data',
  local_models: 'settings.dependencies.localModels.title',
  dependencies: 'settings.dependencies.title',
  cache_logs: 'settings.data.local_storage.overview.cache_logs'
}

interface LocalStorageSettingsProps {
  readonly view?: LocalStorageSubview
  readonly onViewChange: (view: LocalStorageSubview | undefined) => void
}

export const LocalStorageSettings: React.FC<LocalStorageSettingsProps> = ({ view, onViewChange }) => {
  const { t } = useTranslation()
  const { theme } = useTheme()
  const [overview, setOverview] = useState<LocalStorageOverview | null>(null)
  const [loadingOverview, setLoadingOverview] = useState(true)
  const [repos, setRepos] = useState(initialInventory)
  const [worktrees, setWorktrees] = useState(initialInventory)
  const [hoveredSegment, setHoveredSegment] = useState<LocalStorageCategoryKey | null>(null)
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

  const cacheRows = CLEANUP_OPTIONS.filter(({ group }) => cacheCleanup.visibleGroups.includes(group)).map((option) => ({
    ...option,
    state: cacheCleanup.getOptionState(option.group)
  }))
  const cacheReady = overview !== null && cacheRows.every(({ state }) => !state.loading)
  const cachePartial = cacheRows.some(
    ({ state }) => state.inspection?.size.bytes == null || state.inspection.size.completeness === 'partial'
  )
  const cacheBytes = cacheReady
    ? cacheRows.reduce((sum, { state }) => sum + (state.inspection?.size.bytes ?? 0), 0)
    : (categoryMap.get('cache_logs')?.bytes ?? 0)
  const segments = [...LOCAL_STORAGE_SUBVIEWS, 'cache_logs' as const].map((key) => ({
    key,
    bytes: key === 'cache_logs' ? cacheBytes : (categoryMap.get(key)?.bytes ?? 0),
    partial: key === 'cache_logs' && cacheReady ? cachePartial : categoryMap.get(key)?.completeness === 'partial'
  }))
  const displayTotalBytes = cacheReady
    ? segments.reduce((sum, part) => sum + part.bytes, 0)
    : (overview?.totalBytes ?? 0)
  const displayCompleteness =
    overview?.completeness === 'partial' || (cacheReady && cachePartial) ? 'partial' : 'complete'
  const models = categoryMap.get('local_models')
  const back = () => onViewChange(undefined)
  const backAndRefresh = () => {
    back()
    refreshAll()
  }

  return (
    <>
      {view === 'repos' ? (
        <ClonedRepositories
          onRelease={setReleaseTarget}
          state={repos}
          onChange={setRepos}
          overview={overview}
          onBack={back}
          refreshTick={overviewRefreshTick}
        />
      ) : view === 'worktrees' ? (
        <ManagedWorktrees
          state={worktrees}
          onChange={setWorktrees}
          overview={overview}
          onBack={back}
          onRelease={setReleaseTarget}
          onCleanSafe={handleCleanSafe}
          cleaningSafe={cleaningSafe}
          refreshAll={refreshAll}
          refreshTick={overviewRefreshTick}
        />
      ) : view === 'local_models' ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-x-2">
            <StorageBack onBack={backAndRefresh} />
            {models && (
              <span className="mb-2 px-4 text-xs tabular-nums text-muted-foreground">
                {t('settings.usage.rollup.total')} {formatBytes(models.bytes, models.completeness, unavailableText)}
              </span>
            )}
          </div>
          <Suspense fallback={<Skeleton className="mx-4 h-12" />}>
            <div className="min-h-0 flex-1">
              <LocalModelsSection initialView="local" />
            </div>
          </Suspense>
        </>
      ) : view ? (
        <StorageBreakdown
          view={view}
          overview={overview}
          loading={loadingOverview}
          refresh={refreshAll}
          onBack={view === 'dependencies' ? backAndRefresh : back}
        />
      ) : (
        <>
          <SettingsPageHeader
            title={
              <>
                {t('settings.data.local_storage.title')}
                <Tooltip content={t('settings.data.local_storage.action.refresh')} asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="size-7 text-muted-foreground"
                    aria-label={t('settings.data.local_storage.overview.refresh_aria')}
                    onClick={refreshAll}
                    disabled={loadingOverview || cacheCleanup.cleaning}>
                    <RefreshCw className={cn('size-3.5', loadingOverview && 'animate-spin')} />
                  </Button>
                </Tooltip>
              </>
            }
            help={t('settings.data.local_storage.help')}
          />
          <SettingGroup
            id="setting-data-local-storage-overview"
            theme={theme}
            variant="plain"
            className={cn(dataSettingsFirstGroupClassName, 'scroll-mt-6')}>
            {!overview && !loadingOverview ? (
              <SettingRow role="alert" className="mb-5 text-sm text-muted-foreground">
                {t('settings.data.local_storage.toast.load_failed')}
                <Button size="sm" variant="outline" onClick={refreshAll}>
                  {t('common.retry')}
                </Button>
              </SettingRow>
            ) : (
              <>
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span className="text-[13px] text-muted-foreground">
                      {t('settings.data.local_storage.overview.used')}
                    </span>
                    {overview ? (
                      <span className="text-2xl font-semibold tracking-tight tabular-nums">
                        {formatBytes(displayTotalBytes, displayCompleteness, unavailableText)}
                      </span>
                    ) : (
                      <Skeleton className="h-7 w-24" />
                    )}
                  </div>
                  {overview?.disk.freeBytes != null && (
                    <span className="text-[13px] tabular-nums text-muted-foreground">
                      {t('settings.data.local_storage.overview.free', {
                        size: formatFileSize(overview.disk.freeBytes)
                      })}
                    </span>
                  )}
                </div>
                {overview ? (
                  <div className="mt-3 mb-6 flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full bg-muted/60">
                    {segments.map(
                      ({ key, bytes, partial }) =>
                        bytes > 0 && (
                          <Tooltip
                            key={key}
                            asChild
                            content={
                              t(CATEGORY_LABEL_KEYS[key]) +
                              ' · ' +
                              formatBytes(bytes, partial ? 'partial' : 'complete', unavailableText)
                            }>
                            <div
                              className={cn(
                                'h-full min-w-1 transition-opacity',
                                SEGMENT_COLORS[key],
                                hoveredSegment && hoveredSegment !== key && 'opacity-25'
                              )}
                              style={{ flexGrow: bytes }}
                              onMouseEnter={() => setHoveredSegment(key)}
                              onMouseLeave={() => setHoveredSegment(null)}
                            />
                          </Tooltip>
                        )
                    )}
                  </div>
                ) : (
                  <Skeleton className="mt-3 mb-6 h-2.5 w-full rounded-full" />
                )}
              </>
            )}
            <SettingTitle role="heading" aria-level={2} className="mb-2">
              {t('settings.data.local_storage.overview.categories')}
            </SettingTitle>
            {LOCAL_STORAGE_SUBVIEWS.map((key) => {
              const category = categoryMap.get(key)
              return (
                <div key={key}>
                  <SettingDivider className={settingsFlatDividerClassName} />
                  <button
                    type="button"
                    id={key === 'repos' ? 'setting-data-local-storage-repos' : undefined}
                    className={cn(
                      'group -mx-2 flex w-[calc(100%+1rem)] cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-start text-[13px] transition-colors hover:bg-muted/40 focus-visible:bg-muted/40',
                      hoveredSegment === key && 'bg-muted/40'
                    )}
                    onMouseEnter={() => setHoveredSegment(key)}
                    onMouseLeave={() => setHoveredSegment(null)}
                    onFocus={() => setHoveredSegment(key)}
                    onBlur={() => setHoveredSegment(null)}
                    onClick={() => onViewChange(key)}>
                    <span className={cn('size-2 shrink-0 rounded-full', SEGMENT_COLORS[key])} />
                    <span className="min-w-0 flex-1 wrap-anywhere">{t(CATEGORY_LABEL_KEYS[key])}</span>
                    <span className="shrink-0 font-medium tabular-nums">
                      {category ? (
                        formatBytes(category.bytes, category.completeness, unavailableText)
                      ) : loadingOverview ? (
                        <Skeleton className="h-4 w-16" />
                      ) : (
                        unavailableText
                      )}
                    </span>
                    <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground group-hover:text-foreground @lg/settings:ms-4">
                      {t(
                        key === 'app_data'
                          ? 'settings.data.local_storage.action.view'
                          : 'settings.data.local_storage.action.manage'
                      )}
                      <ChevronRight className="size-3.5 rtl:rotate-180" />
                    </span>
                  </button>
                </div>
              )
            })}
            <SettingDivider className={settingsFlatDividerClassName} />
          </SettingGroup>

          <SettingGroup
            id="setting-data-local-storage-clear-cache"
            theme={theme}
            variant="plain"
            className={cn(dataSettingsFirstGroupClassName, 'scroll-mt-6')}
            onMouseEnter={() => setHoveredSegment('cache_logs')}
            onMouseLeave={() => setHoveredSegment(null)}>
            <SettingTitle role="heading" aria-level={2} className="mb-2 flex-wrap gap-2">
              <span className="flex items-center gap-2.5">
                <span className={cn('size-2 rounded-full', SEGMENT_COLORS.cache_logs)} />
                {t('settings.data.local_storage.overview.cache_logs')}
              </span>
              {cacheReady && (
                <span role="status" className="text-xs font-normal tabular-nums text-muted-foreground">
                  {cachePartial
                    ? t('settings.data.clear_cache.total_partial', { size: formatFileSize(cacheBytes) })
                    : t('settings.data.local_storage.estimated', { size: formatFileSize(cacheBytes) })}
                </span>
              )}
            </SettingTitle>
            {cacheRows.map((row) => {
              const { group, titleKey, descriptionKey, state } = row
              const size = state.inspection?.size
              const disabled =
                !size ||
                state.loading ||
                cacheCleanup.cleaning ||
                (group !== 'legacy_v1' && size.bytes === 0 && size.completeness === 'complete')
              const warn = group === 'site_data' || group === 'legacy_v1'
              return (
                <div key={group} data-testid={`local-storage-cache-${group}`}>
                  <SettingDivider className={settingsFlatDividerClassName} />
                  <SettingRow className="py-1">
                    <div className="min-w-0 flex-1 basis-36">
                      <SettingRowTitle id={`storage-cache-label-${group}`}>
                        {t(titleKey)}
                        {!warn && <HelpTooltip content={t(descriptionKey)} />}
                      </SettingRowTitle>
                      {warn && <p className="mt-1 text-xs leading-5 text-muted-foreground">{t(descriptionKey)}</p>}
                    </div>
                    <div className="ms-auto flex max-w-full items-center gap-4">
                      <span className="flex items-center gap-1 text-end text-[13px] tabular-nums">
                        {cacheCleanup.renderSize(state)}
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={cn(
                          'h-8 shrink-0',
                          warn && 'hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive'
                        )}
                        aria-describedby={`storage-cache-label-${group}`}
                        disabled={disabled}
                        loading={cacheCleanup.cleaningGroup === group}
                        onClick={() => void cacheCleanup.clearSingleGroup(row)}>
                        {t('common.clear')}
                      </Button>
                    </div>
                  </SettingRow>
                </div>
              )
            })}
            <SettingDivider className={settingsFlatDividerClassName} />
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
