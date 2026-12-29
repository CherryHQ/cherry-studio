import { LoaderCircle } from 'lucide-react'
import type React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { formatFileSize } from '@renderer/utils/file'
import { CACHE_CLEANUP_GROUPS, type CacheCleanupGroup } from '@shared/types/cacheCleanup'
import type { CacheCleanupGroupInspection, CacheCleanupSizeSnapshot } from '@shared/types/cacheCleanupIpc'

import {
  beginLegacyV1Cleanup,
  clearLegacyV1BrowserData,
  finalizeLegacyV1Cleanup,
  hasLegacyV1Marker,
  inspectLegacyV1BrowserData,
  mergeLegacyV1CleanupResults
} from './legacyV1BrowserData'

const logger = loggerService.withContext('ClearCacheChecklist')

export interface CleanupOptionState {
  loading: boolean
  inspection?: CacheCleanupGroupInspection
}

export const CLEANUP_OPTIONS = [
  {
    group: 'normal_cache',
    titleKey: 'settings.data.clear_cache.options.normal_cache.title',
    descriptionKey: 'settings.data.clear_cache.options.normal_cache.description'
  },
  {
    group: 'site_data',
    titleKey: 'settings.data.clear_cache.options.site_data.title',
    descriptionKey: 'settings.data.clear_cache.options.site_data.description'
  },
  {
    group: 'orphaned_data',
    titleKey: 'settings.data.clear_cache.options.orphaned_data.title',
    descriptionKey: 'settings.data.clear_cache.options.orphaned_data.description'
  },
  {
    group: 'logs',
    titleKey: 'settings.data.clear_cache.options.logs.title',
    descriptionKey: 'settings.data.clear_cache.options.logs.description'
  },
  {
    group: 'legacy_v1',
    titleKey: 'settings.data.clear_cache.options.legacy_v1.title',
    descriptionKey: 'settings.data.clear_cache.options.legacy_v1.description'
  }
] as const

export function mergeLegacySizes(
  mainInspection: CacheCleanupGroupInspection,
  browserSize: CacheCleanupSizeSnapshot
): CacheCleanupGroupInspection {
  const knownBytes = [mainInspection.size.bytes, browserSize.bytes].filter((bytes): bytes is number => bytes !== null)
  const bytes = knownBytes.length === 0 ? null : knownBytes.reduce((total, value) => total + value, 0)
  const completeness =
    mainInspection.size.completeness === 'partial' || browserSize.completeness === 'partial' ? 'partial' : 'complete'

  return {
    ...mainInspection,
    size: {
      bytes,
      accuracy: bytes === null ? 'unavailable' : 'estimated',
      completeness
    }
  }
}

const FAILED_BROWSER_SNAPSHOT: CacheCleanupSizeSnapshot = {
  bytes: null,
  accuracy: 'unavailable',
  completeness: 'partial'
}

export function useOverviewCacheCleanup({
  overviewCacheGroups,
  loadingOverview,
  hasOverview,
  refreshNonce,
  onRefreshOverview
}: {
  readonly overviewCacheGroups: readonly CacheCleanupGroupInspection[] | undefined
  readonly loadingOverview: boolean
  readonly hasOverview: boolean
  readonly refreshNonce: number
  readonly onRefreshOverview: () => Promise<void>
}) {
  const { t } = useTranslation()
  const [legacyMarker, setLegacyMarker] = useState<boolean>(hasLegacyV1Marker)
  const [localScanNonce, setLocalScanNonce] = useState(0)
  const [scannedKey, setScannedKey] = useState<string | null>(null)
  const [legacyBrowserSize, setLegacyBrowserSize] = useState<CacheCleanupSizeSnapshot | undefined>(undefined)
  const [legacyBrowserLoading, setLegacyBrowserLoading] = useState(false)
  const [cleaningGroup, setCleaningGroup] = useState<CacheCleanupGroup | null>(null)
  const [refreshingGroups, setRefreshingGroups] = useState<ReadonlySet<CacheCleanupGroup>>(() => new Set())
  const mountedRef = useRef(true)
  const scanGenerationRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setLegacyMarker(hasLegacyV1Marker())
  }, [refreshNonce])

  const groupMap = useMemo(() => {
    const map = new Map<CacheCleanupGroup, CacheCleanupGroupInspection>()
    for (const entry of overviewCacheGroups ?? []) {
      map.set(entry.group, entry)
    }
    return map
  }, [overviewCacheGroups])

  const mainLegacy = groupMap.get('legacy_v1')
  const needsLegacyScan =
    legacyMarker || (mainLegacy?.size.bytes ?? 0) > 0 || mainLegacy?.size.completeness === 'partial'
  const currentScanKey = `${refreshNonce}:${localScanNonce}`
  const legacyScanPending = needsLegacyScan && (legacyBrowserLoading || scannedKey !== currentScanKey)

  useEffect(() => {
    if (!needsLegacyScan) {
      setLegacyBrowserLoading(false)
      return
    }
    if (scannedKey === currentScanKey) return

    const controller = new AbortController()
    const generation = ++scanGenerationRef.current
    setLegacyBrowserLoading(true)

    void inspectLegacyV1BrowserData(controller.signal)
      .catch((error: unknown) => {
        if (controller.signal.aborted) throw error
        logger.warn('Failed to inspect legacy v1 browser data', { error })
        return FAILED_BROWSER_SNAPSHOT
      })
      .then((snapshot) => {
        if (!mountedRef.current || controller.signal.aborted || generation !== scanGenerationRef.current) return
        setLegacyBrowserSize(snapshot)
        setScannedKey(currentScanKey)
        setLegacyBrowserLoading(false)
      })
      .catch(() => {
        // Aborted scan; superseded or unmounted.
      })

    return () => {
      controller.abort()
    }
  }, [currentScanKey, needsLegacyScan, scannedKey])

  const visibleGroups = useMemo(
    () => CACHE_CLEANUP_GROUPS.filter((group) => group !== 'legacy_v1' || needsLegacyScan),
    [needsLegacyScan]
  )

  const getOptionState = useCallback(
    (group: CacheCleanupGroup): CleanupOptionState => {
      if ((!hasOverview && loadingOverview) || refreshingGroups.has(group)) {
        return { loading: true }
      }
      const mainInspection = groupMap.get(group)
      if (!mainInspection) {
        return { loading: loadingOverview }
      }
      if (group === 'legacy_v1') {
        if (loadingOverview || legacyScanPending || !legacyBrowserSize) {
          return { loading: true }
        }
        return {
          loading: false,
          inspection: mergeLegacySizes(mainInspection, legacyBrowserSize)
        }
      }
      return {
        loading: false,
        inspection: mainInspection
      }
    },
    [groupMap, hasOverview, legacyBrowserSize, legacyScanPending, loadingOverview, refreshingGroups]
  )

  const confirmLegacyV1Delete = useCallback(async () => {
    const confirmed = await popup.confirm({
      title: t('settings.data.clear_cache.legacy_delete_warning.title'),
      content: (
        <Alert
          type="error"
          showIcon
          className="shadow-none"
          message={t('settings.data.clear_cache.legacy_delete_warning.message')}
          description={t('settings.data.clear_cache.legacy_delete_warning.description')}
        />
      ),
      icon: null,
      okText: t('settings.data.clear_cache.legacy_delete_warning.confirm'),
      cancelText: t('common.cancel'),
      okButtonProps: { danger: true },
      maskClosable: false,
      closable: false
    })
    return Boolean(confirmed) && mountedRef.current
  }, [t])

  const runSingleCleanup = useCallback(
    async (group: CacheCleanupGroup, name: string) => {
      try {
        const isLegacy = group === 'legacy_v1'
        const legacyMarkerReady = !isLegacy || beginLegacyV1Cleanup()
        const mainResult = legacyMarkerReady
          ? await ipcApi.request('app.cache_cleanup.run', { groups: [group] })
          : { results: [] }
        const results = [...mainResult.results]

        if (isLegacy && legacyMarkerReady) {
          const legacyIndex = results.findIndex((item) => item.group === 'legacy_v1')
          const mainLegacyResult = results[legacyIndex]
          if (mainLegacyResult) {
            try {
              results[legacyIndex] = finalizeLegacyV1Cleanup(
                mergeLegacyV1CleanupResults(
                  mainLegacyResult,
                  await clearLegacyV1BrowserData(() =>
                    toast.warning(t('settings.data.clear_cache.waiting_for_legacy_database'))
                  )
                )
              )
            } catch (error) {
              logger.error('Legacy browser data cleanup failed', error as Error)
              results[legacyIndex] = { group: 'legacy_v1', status: 'failed' }
            }
          }
        } else if (isLegacy) {
          results.push({ group: 'legacy_v1', status: 'failed' })
        }

        const status = results.find((item) => item.group === group)?.status
        if (status === 'cleared') {
          toast.success(t('settings.data.clear_cache.success', { name }))
        } else if (status === 'not_found') {
          toast.info(t('settings.data.clear_cache.not_found', { name }))
        } else if (status === 'skipped') {
          toast.warning(t('settings.data.clear_cache.skipped', { name }))
        } else if (status === 'failed' || !status) {
          toast.error(t('settings.data.clear_cache.error'))
        } else {
          toast.warning(t('settings.data.clear_cache.partial_success'))
        }
      } catch (error) {
        logger.error('Cache cleanup failed', error as Error)
        toast.error(t('settings.data.clear_cache.error'))
      }
    },
    [t]
  )

  const clearSingleGroup = useCallback(
    async ({ group, titleKey }: (typeof CLEANUP_OPTIONS)[number]) => {
      if (cleaningGroup !== null) return
      if (group === 'legacy_v1' && !(await confirmLegacyV1Delete())) return
      if (group === 'site_data') {
        const confirmed = await popup.confirm({
          title: t(titleKey),
          content: t('settings.data.clear_cache.options.site_data.description'),
          okText: t('common.clear'),
          cancelText: t('common.cancel'),
          okButtonProps: { danger: true }
        })
        if (!confirmed || !mountedRef.current) return
      }

      setCleaningGroup(group)
      setRefreshingGroups((prev) => {
        const next = new Set(prev)
        next.add(group)
        return next
      })
      try {
        await runSingleCleanup(group, t(titleKey))
        if (mountedRef.current) {
          setLegacyMarker(hasLegacyV1Marker())
          if (group === 'legacy_v1') {
            setLegacyBrowserSize(undefined)
            setLocalScanNonce((nonce) => nonce + 1)
          }
        }
        await onRefreshOverview()
      } finally {
        // Reset even while hidden by React Activity; otherwise the busy guards stay latched.
        setCleaningGroup(null)
        setRefreshingGroups((prev) => {
          const next = new Set(prev)
          next.delete(group)
          return next
        })
      }
    },
    [cleaningGroup, confirmLegacyV1Delete, onRefreshOverview, runSingleCleanup, t]
  )

  const renderSize = useCallback(
    (state: CleanupOptionState): React.ReactNode => {
      if (state.loading) {
        return (
          <>
            <LoaderCircle className="size-3.5 animate-spin" />
            {t('settings.data.clear_cache.calculating')}
          </>
        )
      }

      const size = state.inspection?.size
      if (!size || size.bytes === null) return t('settings.data.clear_cache.unavailable')

      const formatted = formatFileSize(size.bytes)
      if (size.completeness === 'partial') return t('settings.data.clear_cache.total_partial', { size: formatted })
      return size.accuracy === 'estimated'
        ? t('settings.data.clear_cache.approximately', { size: formatted })
        : formatted
    },
    [t]
  )

  return {
    visibleGroups,
    cleaning: cleaningGroup !== null,
    cleaningGroup,
    getOptionState,
    clearSingleGroup,
    renderSize
  }
}
