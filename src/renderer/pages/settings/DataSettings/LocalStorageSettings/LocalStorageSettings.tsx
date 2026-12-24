import { useNavigate } from '@tanstack/react-router'
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Folder,
  FolderGit2,
  FolderOpen,
  GitBranch,
  MessageSquare,
  RefreshCw,
  Trash2
} from 'lucide-react'
import type React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { localStorageSettingsSlot } from '@cherrystudio/plugin-sdk/ui'
import {
  Badge,
  Button,
  EmptyState,
  HelpTooltip,
  SearchInput,
  Skeleton,
  ToggleGroup,
  ToggleGroupItem,
  Tooltip
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { PluginSchemaSettingsSection } from '@renderer/components/plugins/PluginSchemaSettingsSection'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import {
  uiPluginRegistry,
  usePluginNamespaceTranslation,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { formatFileSize } from '@renderer/utils/file'
import { cn } from '@renderer/utils/style'
import type { CacheCleanupGroup } from '@shared/types/cacheCleanup'
import type {
  LocalStorageCategoryKey,
  LocalStorageEnvironmentsSnapshot,
  LocalStorageManagedEnvironment,
  LocalStorageOrphanDirectory,
  LocalStorageOverview
} from '@shared/types/localStorage'

import { CLEANUP_OPTIONS, useOverviewCacheCleanup } from '../ClearCacheChecklist'
import type { LocalStorageSubview } from '../dataPanels'
import { DataSettingsSelect } from '../DataSettingsSelect'
import { dataSettingsFirstGroupClassName } from '../dataSettingsStyles'
import { type LocalStorageReleaseTarget, WorkspaceEnvironmentReleaseModal } from './WorkspaceEnvironmentReleaseModal'

const logger = loggerService.withContext('LocalStorageSettings')

/** Auto-release windows for idle, clean managed worktrees, in days (0 = off). */
export const WORKTREE_AUTO_RELEASE_DAYS = [0, 7, 14, 30, 90] as const

type EnvironmentFilter = 'all' | 'pending' | 'in_use' | 'orphan'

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

function shortenHome(fullPath: string, homePath?: string): string {
  if (!homePath || !fullPath.startsWith(homePath)) return fullPath
  const rel = fullPath.slice(homePath.length)
  return rel.startsWith('/') || rel.startsWith('\\') ? `~${rel}` : fullPath
}

function formatBytes(bytes: number | null, completeness: 'complete' | 'partial', unavailableText: string): string {
  if (bytes === null) return unavailableText
  const formatted = formatFileSize(bytes)
  return completeness === 'partial' ? `≥ ${formatted}` : formatted
}

function PluginRiskBadge({
  pluginId,
  messageKey,
  params
}: {
  readonly pluginId: string
  readonly messageKey: string
  readonly params?: Readonly<Record<string, string | number>>
}) {
  const { t } = usePluginNamespaceTranslation(pluginId)
  return (
    <Badge
      variant="outline"
      className="border-warning-border bg-warning-subtle px-1.5 py-0 text-xs font-normal text-warning-subtle-foreground">
      {t(messageKey, params)}
    </Badge>
  )
}

function StatusBadge({ status }: { readonly status: LocalStorageManagedEnvironment['status'] }) {
  const { t } = useTranslation()
  switch (status) {
    case 'in_use':
      return (
        <Badge variant="secondary" className="px-1.5 py-0 text-xs font-normal text-foreground">
          {t('settings.data.local_storage.status.in_use')}
        </Badge>
      )
    case 'safe':
      return (
        <Badge
          variant="outline"
          className="border-success-border bg-success-subtle px-1.5 py-0 text-xs font-normal text-success-subtle-foreground">
          {t('settings.data.local_storage.status.safe')}
        </Badge>
      )
    case 'risky':
      return (
        <Badge
          variant="outline"
          className="gap-1 border-warning-border bg-warning-subtle px-1.5 py-0 text-xs font-normal text-warning-subtle-foreground">
          <AlertTriangle className="size-3" />
          {t('settings.data.local_storage.status.risky')}
        </Badge>
      )
    case 'missing':
      return (
        <Tooltip content={t('settings.data.local_storage.worktrees.missing_hint')} asChild>
          <Badge variant="outline" className="cursor-help px-1.5 py-0 text-xs font-normal text-muted-foreground">
            {t('settings.data.local_storage.status.missing')}
          </Badge>
        </Tooltip>
      )
    case 'inaccessible':
      return (
        <Badge
          variant="outline"
          className="border-warning-border bg-warning-subtle px-1.5 py-0 text-xs font-normal text-warning-subtle-foreground">
          {t('settings.data.local_storage.status.inaccessible')}
        </Badge>
      )
    case 'unavailable':
      return (
        <Badge variant="outline" className="px-1.5 py-0 text-xs font-normal text-muted-foreground">
          {t('settings.data.local_storage.status.unavailable')}
        </Badge>
      )
  }
}

interface LocalStorageSettingsProps {
  readonly view?: LocalStorageSubview
  readonly onViewChange?: (view: LocalStorageSubview | undefined) => void
}

export const LocalStorageSettings: React.FC<LocalStorageSettingsProps> = ({ view, onViewChange }) => {
  const { t } = useTranslation()
  const { theme } = useTheme()
  const navigate = useNavigate()
  const [uncontrolledView, setUncontrolledView] = useState<LocalStorageSubview | undefined>(view)
  const activeView = onViewChange ? view : uncontrolledView
  const setActiveView = useCallback(
    (next: LocalStorageSubview | undefined) => {
      if (onViewChange) onViewChange(next)
      else setUncontrolledView(next)
    },
    [onViewChange]
  )

  const pluginSnapshot = useUiPluginRegistrySnapshot(uiPluginRegistry)
  const settingsSlotEntries = useMemo(() => {
    pluginSnapshot.version
    return uiPluginRegistry.getExtensions(localStorageSettingsSlot)
  }, [pluginSnapshot.version])

  const [overview, setOverview] = useState<LocalStorageOverview | null>(null)
  const [snapshot, setSnapshot] = useState<LocalStorageEnvironmentsSnapshot | null>(null)
  const [loadingOverview, setLoadingOverview] = useState(true)
  const [loadingEnvs, setLoadingEnvs] = useState(true)
  const [cleaningSafe, setCleaningSafe] = useState(false)
  const [reposExpanded, setReposExpanded] = useState(false)
  const [hoveredSegment, setHoveredSegment] = useState<OverviewBarKey | null>(null)
  const [filter, setFilter] = useState<EnvironmentFilter>('all')
  const [search, setSearch] = useState('')
  const [releaseTarget, setReleaseTarget] = useState<LocalStorageReleaseTarget | null>(null)
  const [modalOpen, setModalOpen] = useState(false)
  const [overviewRefreshTick, setOverviewRefreshTick] = useState(0)
  const [worktreeAutoReleaseDays, setWorktreeAutoReleaseDays] = usePreference(
    'data.local_storage.worktree_auto_release_days'
  )
  const mountedRef = useRef(true)
  const overviewReqIdRef = useRef(0)
  const envsReqIdRef = useRef(0)
  const cleaningSafeRef = useRef(false)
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
      logger.warn('Failed to inspect local storage overview', error as Error)
      toast.error(t('settings.data.local_storage.toast.load_failed'))
    } finally {
      if (mountedRef.current && requestId === overviewReqIdRef.current) {
        setLoadingOverview(false)
      }
    }
  }, [t])

  const refreshEnvironments = useCallback(async () => {
    const requestId = ++envsReqIdRef.current
    setLoadingEnvs(true)
    try {
      const next = await ipcApi.request('app.local_storage.list_environments')
      if (!mountedRef.current || requestId !== envsReqIdRef.current) return
      setSnapshot(next)
    } catch (error) {
      if (!mountedRef.current || requestId !== envsReqIdRef.current) return
      logger.warn('Failed to list managed workspace environments', error as Error)
      toast.error(t('settings.data.local_storage.toast.load_failed'))
    } finally {
      if (mountedRef.current && requestId === envsReqIdRef.current) {
        setLoadingEnvs(false)
      }
    }
  }, [t])

  const refreshAll = useCallback(() => {
    if (eventRefreshTimerRef.current !== null) {
      clearTimeout(eventRefreshTimerRef.current)
      eventRefreshTimerRef.current = null
    }
    setOverviewRefreshTick((tick) => tick + 1)
    void Promise.all([refreshOverview(), refreshEnvironments()])
  }, [refreshOverview, refreshEnvironments])

  const cacheCleanup = useOverviewCacheCleanup({
    overviewCacheGroups: overview?.cacheGroups,
    loadingOverview,
    hasOverview: overview !== null,
    refreshNonce: overviewRefreshTick,
    onRefreshOverview: refreshOverview
  })

  useEffect(() => {
    void Promise.all([refreshOverview(), refreshEnvironments()])
  }, [refreshOverview, refreshEnvironments])

  const scheduleRefreshAll = useCallback(() => {
    if (cleaningSafeRef.current) return
    if (eventRefreshTimerRef.current !== null) clearTimeout(eventRefreshTimerRef.current)
    eventRefreshTimerRef.current = setTimeout(() => {
      eventRefreshTimerRef.current = null
      refreshAll()
    }, 150)
  }, [refreshAll])

  useEffect(() => {
    const offEnv = ipcApi.on('agent.workspace.environment.changed', scheduleRefreshAll)
    const offStorage = ipcApi.on('app.local_storage.changed', scheduleRefreshAll)
    return () => {
      offEnv()
      offStorage()
    }
  }, [scheduleRefreshAll])

  const slotPluginIds = useMemo(
    () => new Set(settingsSlotEntries.map((entry) => entry.pluginId)),
    [settingsSlotEntries]
  )
  useIpcOn('plugin.storage_cleared', (event) => {
    if (event.scope !== 'data' || !slotPluginIds.has(event.pluginId)) return
    scheduleRefreshAll()
  })

  const handleOpenPath = (targetPath?: string) => {
    if (!targetPath) return
    void ipcApi.request('system.shell.open_path', targetPath)
  }

  const handleCopyPath = async (targetPath: string) => {
    try {
      await navigator.clipboard?.writeText(targetPath)
      toast.success(t('settings.data.local_storage.toast.path_copied'))
    } catch {
      toast.error(t('settings.data.local_storage.toast.action_failed'))
    }
  }

  const openReleaseModal = (target: LocalStorageReleaseTarget) => {
    setReleaseTarget(target)
    setModalOpen(true)
  }

  const environments = useMemo(() => snapshot?.environments ?? [], [snapshot])
  const orphanDirectories = useMemo(() => snapshot?.orphanDirectories ?? [], [snapshot])

  const counts = useMemo(() => {
    let pending = 0
    let inUse = 0
    let safe = 0
    for (const env of environments) {
      if (env.status === 'in_use') inUse += 1
      else pending += 1
      if (env.status === 'safe') safe += 1
    }
    return {
      all: environments.length + orphanDirectories.length,
      pending,
      inUse,
      orphan: orphanDirectories.length,
      safe
    }
  }, [environments, orphanDirectories])

  const handleCleanSafe = async () => {
    if (cleaningSafe || counts.safe === 0) return
    cleaningSafeRef.current = true
    setCleaningSafe(true)
    try {
      const result = await ipcApi.request('app.local_storage.clean_safe_environments')
      if (result.failedCount > 0) {
        toast.warning(
          t('settings.data.local_storage.toast.clean_safe_partial', {
            released: result.releasedCount,
            failed: result.failedCount,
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
      cleaningSafeRef.current = false
      if (mountedRef.current) {
        setCleaningSafe(false)
        refreshAll()
      }
    }
  }

  const normalizedQuery = search.trim().toLowerCase()

  const filteredEnvs = useMemo(() => {
    return environments.filter((env) => {
      if (filter === 'in_use' && env.status !== 'in_use') return false
      if (filter === 'pending' && env.status === 'in_use') return false
      if (filter === 'orphan') return false
      if (!normalizedQuery) return true
      const haystack = [
        env.workspaceName ?? '',
        env.workspacePath ?? '',
        env.branch ?? '',
        env.name,
        env.path,
        ...env.boundSessions.map((session) => session.name)
      ]
        .join(' ')
        .toLowerCase()
      return haystack.includes(normalizedQuery)
    })
  }, [environments, filter, normalizedQuery])

  const filteredOrphans = useMemo(() => {
    if (filter === 'in_use' || filter === 'pending') return []
    if (!normalizedQuery) return orphanDirectories
    return orphanDirectories.filter((dir) => `${dir.name} ${dir.path}`.toLowerCase().includes(normalizedQuery))
  }, [orphanDirectories, filter, normalizedQuery])

  const groupedEnvs = useMemo(() => {
    const groups = new Map<string, LocalStorageManagedEnvironment[]>()
    for (const env of filteredEnvs) {
      const label =
        env.workspaceName ||
        (env.workspacePath ? env.workspacePath.split(/[/\\]/).filter(Boolean).pop() : undefined) ||
        t('settings.data.local_storage.worktrees.unknown_workspace')
      const list = groups.get(label) ?? []
      list.push(env)
      groups.set(label, list)
    }
    return [...groups.entries()]
  }, [filteredEnvs, t])

  const unavailableText = t('settings.data.clear_cache.unavailable')
  const homePath = overview?.paths.homePath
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
  const worktreesRoot = snapshot?.worktreesRoot ?? overview?.paths.worktreesRoot ?? ''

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

  const filterTabs: Array<{ id: EnvironmentFilter; label: string; count: number }> = [
    { id: 'all', label: t('common.all'), count: counts.all },
    { id: 'pending', label: t('settings.data.local_storage.filter.pending'), count: counts.pending },
    { id: 'in_use', label: t('settings.data.local_storage.filter.in_use'), count: counts.inUse },
    { id: 'orphan', label: t('settings.data.local_storage.filter.orphan'), count: counts.orphan }
  ]

  const renderManagedRow = (env: LocalStorageManagedEnvironment) => {
    const displayPath = shortenHome(env.path, homePath)
    const sizeText = formatBytes(env.sizeBytes, env.sizeCompleteness, unavailableText)

    return (
      <div
        key={env.id}
        className="flex flex-col justify-between gap-2 py-1.5 @lg/settings:flex-row @lg/settings:items-center"
        data-testid={`local-storage-env-${env.id}`}>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate font-mono text-[13px] font-medium text-foreground">{env.branch ?? env.name}</span>
            <StatusBadge status={env.status} />
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            {env.pathStatus !== 'missing' ? (
              <button
                type="button"
                className="min-w-0 max-w-full cursor-pointer truncate rounded-sm font-mono text-xs text-muted-foreground hover:text-foreground"
                title={env.path}
                onClick={() => handleOpenPath(env.path)}>
                {displayPath}
              </button>
            ) : (
              <span className="min-w-0 max-w-full truncate font-mono text-xs text-muted-foreground" title={env.path}>
                {displayPath}
              </span>
            )}

            {env.boundSessions.map((session) => (
              <button
                key={session.id}
                type="button"
                onClick={() => {
                  if (session.trashed) {
                    void navigate({ to: '/settings/archive' })
                  } else {
                    void ipcApi.request('navigation.focus_or_open_conversation', {
                      target: { conversationType: 'agent', conversationId: session.id },
                      title: session.name
                    })
                  }
                }}
                className="inline-flex max-w-48 items-center gap-1 rounded-md bg-muted/60 px-2 py-0.5 text-xs text-link hover:bg-muted hover:underline">
                <MessageSquare className="size-3 shrink-0" />
                <span className="truncate">{session.name}</span>
                {session.trashed && (
                  <span className="shrink-0 text-muted-foreground">
                    ({t('settings.data.local_storage.worktrees.trashed_session')})
                  </span>
                )}
              </button>
            ))}

            {env.claimedByWorkspace && env.boundSessions.length === 0 && (
              <span className="text-xs text-muted-foreground">
                {t('settings.data.local_storage.worktrees.claimed_by_workspace')}
              </span>
            )}
          </div>

          {env.risks.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {env.risks.map((risk, index) => (
                <PluginRiskBadge
                  key={`${risk.messageKey}-${index}`}
                  pluginId={env.pluginId}
                  messageKey={risk.messageKey}
                  params={risk.params}
                />
              ))}
            </div>
          )}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1.5 @lg/settings:ml-0">
          <span className="mr-1 min-w-16 text-right text-xs tabular-nums text-muted-foreground">{sizeText}</span>
          {env.pathStatus !== 'missing' && (
            <Tooltip content={t('common.open')} asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-8 text-muted-foreground hover:text-foreground"
                aria-label={t('common.open')}
                onClick={() => handleOpenPath(env.path)}>
                <FolderOpen className="size-4" />
              </Button>
            </Tooltip>
          )}
          {env.status === 'in_use' ? (
            <Tooltip content={t('settings.data.local_storage.worktrees.in_use_tooltip')} asChild>
              <span className="inline-flex">
                <Button type="button" variant="outline" size="sm" className="h-8" disabled>
                  {t('settings.data.local_storage.action.release')}
                </Button>
              </span>
            </Tooltip>
          ) : env.status === 'missing' ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8"
              onClick={() => openReleaseModal({ kind: 'missing', environment: env })}>
              {t('settings.data.local_storage.action.clean_record')}
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={cn(
                'h-8',
                env.status === 'risky' && 'hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive'
              )}
              onClick={() => openReleaseModal({ kind: 'managed', environment: env })}>
              {t('settings.data.local_storage.action.release')}
            </Button>
          )}
        </div>
      </div>
    )
  }

  const renderOrphanRow = (dir: LocalStorageOrphanDirectory) => {
    const displayPath = shortenHome(dir.path, homePath)
    const sizeText = formatBytes(dir.sizeBytes, dir.sizeCompleteness, unavailableText)

    return (
      <div
        key={dir.path}
        className="flex flex-col justify-between gap-2 py-1.5 @lg/settings:flex-row @lg/settings:items-center"
        data-testid={`local-storage-orphan-${dir.name}`}>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="truncate font-mono text-[13px] font-medium text-foreground">{dir.name}</span>
            <Tooltip content={t('settings.data.local_storage.worktrees.orphan_hint')} asChild>
              <Badge variant="outline" className="cursor-help px-1.5 py-0 text-xs font-normal text-muted-foreground">
                {t('settings.data.local_storage.status.orphan')}
              </Badge>
            </Tooltip>
          </div>
          <button
            type="button"
            className="min-w-0 max-w-full cursor-pointer truncate rounded-sm font-mono text-xs text-muted-foreground hover:text-foreground"
            title={dir.path}
            onClick={() => handleOpenPath(dir.path)}>
            {displayPath}
          </button>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5 @lg/settings:ml-0">
          <span className="mr-1 min-w-16 text-right text-xs tabular-nums text-muted-foreground">{sizeText}</span>
          <Tooltip content={t('common.open')} asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-8 text-muted-foreground hover:text-foreground"
              aria-label={t('common.open')}
              onClick={() => handleOpenPath(dir.path)}>
              <FolderOpen className="size-4" />
            </Button>
          </Tooltip>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive"
            onClick={() => openReleaseModal({ kind: 'orphan', directory: dir })}>
            {t('common.delete')}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <>
      {activeView === 'worktrees' ? (
        <>
          <div className="mb-5 flex min-h-8 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 @2xl/settings:mb-6">
            <div className="flex min-w-0 items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="-ml-1.5 size-8 shrink-0 text-muted-foreground hover:text-foreground"
                aria-label={t('common.back')}
                title={t('common.back')}
                onClick={() => setActiveView(undefined)}>
                <ArrowLeft className="size-4" />
              </Button>
              <h1 className="truncate text-xl leading-7 font-semibold tracking-tight text-foreground">
                {t('settings.data.local_storage.worktrees.title')}
              </h1>
              <HelpTooltip content={t('settings.data.local_storage.help')} />
              <Tooltip content={t('settings.data.local_storage.action.refresh')} asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-7 text-muted-foreground hover:text-foreground"
                  aria-label={t('settings.data.local_storage.worktrees.refresh_aria')}
                  onClick={() => void refreshEnvironments()}
                  disabled={loadingEnvs}>
                  <RefreshCw className={cn('size-3.5', loadingEnvs && 'animate-spin')} />
                </Button>
              </Tooltip>
            </div>

            {worktreesRoot && (
              <div className="flex min-w-0 items-center gap-1">
                <button
                  type="button"
                  className="min-w-0 cursor-pointer truncate rounded-sm font-mono text-xs text-muted-foreground hover:text-foreground"
                  title={worktreesRoot}
                  onClick={() => handleOpenPath(worktreesRoot)}>
                  {shortenHome(worktreesRoot, homePath)}
                </button>
                <Tooltip content={t('settings.data.local_storage.action.copy_path')} asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="size-7 text-muted-foreground hover:text-foreground"
                    aria-label={t('settings.data.local_storage.action.copy_path')}
                    onClick={() => void handleCopyPath(worktreesRoot)}>
                    <Copy className="size-3.5" />
                  </Button>
                </Tooltip>
              </div>
            )}
          </div>

          <SettingGroup
            id="setting-data-local-storage-worktrees"
            theme={theme}
            variant="plain"
            className={cn(dataSettingsFirstGroupClassName, 'scroll-mt-6')}>
            <SettingDivider className={settingsFlatDividerClassName} />

            <SettingRow id="setting-data-local-storage-auto-release" className="scroll-mt-6">
              <div className="min-w-0 flex-1 space-y-0.5 pr-4">
                <SettingRowTitle>{t('settings.data.local_storage.auto_release.label')}</SettingRowTitle>
                <p className="text-xs leading-5 text-muted-foreground">
                  {t('settings.data.local_storage.auto_release.description')}
                </p>
              </div>
              <DataSettingsSelect
                label={t('settings.data.local_storage.auto_release.label')}
                value={worktreeAutoReleaseDays}
                onChange={(value) => void setWorktreeAutoReleaseDays(value)}
                options={WORKTREE_AUTO_RELEASE_DAYS.map((days) => ({
                  value: days,
                  label:
                    days === 0
                      ? t('settings.data.local_storage.auto_release.off')
                      : t('settings.data.local_storage.auto_release.days', { days })
                }))}
              />
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />

            {/* Single Toolbar Row */}
            <div className="flex flex-wrap items-center justify-between gap-2 py-1">
              <ToggleGroup
                type="single"
                size="sm"
                className="min-w-0 shrink-0"
                aria-label={t('settings.data.local_storage.filter.label')}
                value={filter}
                onValueChange={(value) => {
                  if (value) setFilter(value as EnvironmentFilter)
                }}>
                {filterTabs.map((tab) => (
                  <ToggleGroupItem key={tab.id} value={tab.id} className="h-8 gap-1.5 whitespace-nowrap px-2.5 text-xs">
                    <span>{tab.label}</span>
                    <span className="tabular-nums text-muted-foreground">{tab.count}</span>
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>

              <div className="ml-auto flex shrink-0 items-center gap-2">
                <SearchInput
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  onClear={() => setSearch('')}
                  clearLabel={t('common.clear')}
                  placeholder={t('settings.data.local_storage.search_placeholder')}
                  containerClassName="h-8 w-44 @xl/settings:w-48"
                  className="text-xs"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 shrink-0 whitespace-nowrap"
                  disabled={cleaningSafe || counts.safe === 0}
                  loading={cleaningSafe}
                  onClick={() => void handleCleanSafe()}>
                  <Trash2 className="size-3.5" />
                  {t('settings.data.local_storage.action.clean_safe', { count: counts.safe })}
                </Button>
              </div>
            </div>
            <SettingDivider className={settingsFlatDividerClassName} />

            {loadingEnvs && !snapshot ? (
              <div className="space-y-3 py-4">
                {[0, 1, 2].map((index) => (
                  <div key={index} className="flex items-center justify-between gap-4 py-1.5">
                    <div className="min-w-0 flex-1 space-y-2">
                      <Skeleton className="h-4 w-56 rounded" />
                      <Skeleton className="h-3 w-80 max-w-full rounded" />
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Skeleton className="h-4 w-14 rounded" />
                      <Skeleton className="h-8 w-16 rounded-md" />
                    </div>
                  </div>
                ))}
              </div>
            ) : groupedEnvs.length === 0 && filteredOrphans.length === 0 ? (
              <EmptyState
                compact
                title={t('settings.data.local_storage.worktrees.empty_title')}
                description={
                  counts.all === 0
                    ? t('settings.data.local_storage.worktrees.empty_all')
                    : t('settings.data.local_storage.worktrees.empty_filtered')
                }
              />
            ) : (
              <div className="pt-2">
                {groupedEnvs.map(([groupLabel, items]) => {
                  const groupBytes = items.reduce((sum, env) => sum + (env.sizeBytes ?? 0), 0)
                  return (
                    <div key={groupLabel} className="mt-5 first:mt-1.5">
                      <div className="flex items-center justify-between gap-2 pb-1">
                        <div className="flex min-w-0 items-center gap-2">
                          <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate text-xs font-medium text-foreground">{groupLabel}</span>
                          <span className="rounded bg-muted/70 px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
                            {items.length}
                          </span>
                        </div>
                        <span className="text-xs tabular-nums text-muted-foreground">{formatFileSize(groupBytes)}</span>
                      </div>
                      <SettingDivider className="my-1.5 bg-border/60" />
                      {items.map((env) => (
                        <div key={env.id}>
                          {renderManagedRow(env)}
                          <SettingDivider className="my-1.5 bg-border/60" />
                        </div>
                      ))}
                    </div>
                  )
                })}

                {filteredOrphans.length > 0 && (
                  <div className="mt-5 first:mt-1.5">
                    <div className="flex items-center justify-between gap-2 pb-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate text-xs font-medium text-foreground">
                          {t('settings.data.local_storage.worktrees.orphan_group')}
                        </span>
                        <span className="rounded bg-muted/70 px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
                          {filteredOrphans.length}
                        </span>
                      </div>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {formatFileSize(filteredOrphans.reduce((sum, dir) => sum + (dir.sizeBytes ?? 0), 0))}
                      </span>
                    </div>
                    <SettingDivider className="my-1.5 bg-border/60" />
                    {filteredOrphans.map((dir) => (
                      <div key={dir.path}>
                        {renderOrphanRow(dir)}
                        <SettingDivider className="my-1.5 bg-border/60" />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </SettingGroup>

          {settingsSlotEntries.map((entry, index) => (
            <ErrorBoundary key={`${entry.pluginId}:${entry.contribution.id}`}>
              {entry.contribution.schema.length > 0 && (
                <PluginSchemaSettingsSection
                  id={index === 0 ? 'setting-data-local-storage-worktree-settings' : undefined}
                  pluginId={entry.pluginId}
                  titleKey={entry.contribution.titleKey}
                  schema={entry.contribution.schema}
                  onSettingSaved={() => refreshAll()}
                  onStorageCleared={() => refreshAll()}
                />
              )}
            </ErrorBoundary>
          ))}
        </>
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
                    disabled={loadingOverview || loadingEnvs}>
                    <RefreshCw className={cn('size-3.5', (loadingOverview || loadingEnvs) && 'animate-spin')} />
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
              onClick={() => setActiveView('worktrees')}>
              <div className="flex min-w-0 flex-1 items-baseline gap-2.5">
                <SettingRowTitle className="shrink-0 gap-2">
                  <span className={cn('size-2 shrink-0 rounded-full', SEGMENT_COLORS.worktrees)} />
                  <span>{t('settings.data.local_storage.overview.worktrees')}</span>
                </SettingRowTitle>
                {snapshot && (
                  <span className="truncate text-xs tabular-nums text-muted-foreground">
                    {t('settings.data.local_storage.overview.worktree_counts', {
                      total: counts.all,
                      pending: counts.pending
                    })}
                  </span>
                )}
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
                      setActiveView('worktrees')
                    }}>
                    <span>{t('settings.data.local_storage.action.manage')}</span>
                    <ChevronRight className="size-3.5" />
                  </Button>
                </div>
              </div>
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />

            {/* Cloned Repos row + expandable list */}
            <div
              id="setting-data-local-storage-repos"
              className="scroll-mt-6"
              onMouseEnter={() => setHoveredSegment('repos')}
              onMouseLeave={() => setHoveredSegment(null)}>
              <SettingRow className={overviewRowClassName('repos')}>
                <div className="flex min-w-0 flex-1 items-baseline gap-2.5">
                  <SettingRowTitle className="shrink-0 gap-2">
                    <span className={cn('size-2 shrink-0 rounded-full', SEGMENT_COLORS.repos)} />
                    <span>{t('settings.data.local_storage.repos.title')}</span>
                  </SettingRowTitle>
                  {overview && (
                    <span className="truncate text-xs tabular-nums text-muted-foreground">
                      {t('settings.data.local_storage.overview.repo_count', { count: overview.clonedRepos.length })}
                    </span>
                  )}
                  {overview?.paths.reposRoot && (
                    <span
                      className="hidden truncate font-mono text-xs text-muted-foreground @xl/settings:inline"
                      title={overview.paths.reposRoot}>
                      {shortenHome(overview.paths.reposRoot, homePath)}
                    </span>
                  )}
                </div>
                <div className="ml-auto flex shrink-0 items-center gap-3">
                  {renderCategoryMetric('repos')}
                  <div className={overviewActionsClassName}>
                    <Tooltip content={t('common.open')} asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="size-8 text-muted-foreground hover:text-foreground"
                        aria-label={t('common.open')}
                        disabled={!overview?.paths.reposRoot}
                        onClick={() => handleOpenPath(overview?.paths.reposRoot)}>
                        <FolderOpen className="size-4" />
                      </Button>
                    </Tooltip>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-8 gap-1"
                      onClick={() => setReposExpanded((prev) => !prev)}>
                      <span>
                        {t(
                          reposExpanded
                            ? 'settings.data.local_storage.action.collapse'
                            : 'settings.data.local_storage.action.manage'
                        )}
                      </span>
                      {reposExpanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                    </Button>
                  </div>
                </div>
              </SettingRow>

              {reposExpanded && (
                <div className="my-2 rounded-lg border border-border-subtle bg-muted/25 px-3.5 py-1">
                  {!overview || overview.clonedRepos.length === 0 ? (
                    <div className="py-3 text-center text-xs text-muted-foreground">
                      {t('settings.data.local_storage.repos.empty')}
                    </div>
                  ) : (
                    overview.clonedRepos.map((repo, index) => (
                      <div key={repo.path}>
                        <div className="flex flex-wrap items-center justify-between gap-2 py-2">
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="truncate text-[13px] font-medium text-foreground">
                                {repo.displayPath}
                              </span>
                              {repo.inUse ? (
                                <Badge variant="secondary" className="px-1.5 py-0 text-xs font-normal">
                                  {repo.hasActiveCloneLock
                                    ? t('settings.data.local_storage.repos.cloning')
                                    : t('settings.data.local_storage.repos.in_use')}
                                </Badge>
                              ) : (
                                <Badge
                                  variant="outline"
                                  className="border-success-border bg-success-subtle px-1.5 py-0 text-xs font-normal text-success-subtle-foreground">
                                  {t('settings.data.local_storage.repos.unused')}
                                </Badge>
                              )}
                            </div>
                            <div className="truncate font-mono text-xs text-muted-foreground" title={repo.path}>
                              {shortenHome(repo.path, homePath)}
                            </div>
                          </div>
                          <div className="ml-auto flex shrink-0 items-center gap-1">
                            <span className="mr-1.5 text-xs tabular-nums text-muted-foreground">
                              {formatBytes(repo.sizeBytes, repo.sizeCompleteness, unavailableText)}
                            </span>
                            <Tooltip content={t('common.open')} asChild>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                className="size-8 text-muted-foreground hover:text-foreground"
                                aria-label={t('common.open')}
                                onClick={() => handleOpenPath(repo.path)}>
                                <FolderOpen className="size-4" />
                              </Button>
                            </Tooltip>
                            <Tooltip content={t('settings.data.local_storage.action.remove')} asChild>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                className="size-8 text-muted-foreground hover:text-destructive focus-visible:text-destructive"
                                aria-label={t('settings.data.local_storage.action.remove')}
                                disabled={repo.inUse}
                                onClick={() => openReleaseModal({ kind: 'repo', repo })}>
                                <Trash2 className="size-4" />
                              </Button>
                            </Tooltip>
                          </div>
                        </div>
                        {index < overview.clonedRepos.length - 1 && <SettingDivider className="my-1 bg-border/60" />}
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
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

      <WorkspaceEnvironmentReleaseModal
        target={releaseTarget}
        open={modalOpen}
        onOpenChange={setModalOpen}
        onCompleted={refreshAll}
      />
    </>
  )
}

export default LocalStorageSettings
