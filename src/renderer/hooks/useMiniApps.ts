import { useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { cacheService } from '@data/CacheService'
import { dataApiService } from '@data/DataApiService'
import { useCache } from '@data/hooks/useCache'
import { useDataChange, useInvalidateCache, useMutation, useQuery } from '@data/hooks/useDataApi'
import { usePreference } from '@data/hooks/usePreference'
import { useReorder } from '@data/hooks/useReorder'
import { loggerService } from '@logger'
import { computeMinimalMoves } from '@renderer/data/utils/reorder'
import { useOptionalTabsContext } from '@renderer/hooks/tab'
import { useMiniAppRuntime } from '@renderer/hooks/useMiniAppRuntime'
import { useSidebarShortcuts } from '@renderer/hooks/useSidebarShortcuts'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { webviewRuntimeService } from '@renderer/services/WebviewRuntimeService'
import { miniAppIdFromTabUrl, miniAppResourceKey } from '@renderer/utils/miniAppKeepAlive'
import { createSidebarShortcutTarget, SIDEBAR_SHORTCUT_PROVIDER_IDS } from '@renderer/utils/sidebar'
import { DataApiErrorFactory, isDataApiError, toDataApiError } from '@shared/data/api/errors'
import type { CreateMiniAppDto, UpdateMiniAppDto } from '@shared/data/api/schemas/miniApps'
import type { MiniApp, MiniAppRegion, MiniAppStatus } from '@shared/data/types/miniApp'
import { resolveLocalizedText } from '@shared/types/miniAppManifest'
import { AsyncInitializer } from '@shared/utils/async'

/**
 * Data Flow Design:
 *
 * PRINCIPLE: Catalog filtering is a VIEW concern, not a DATA concern.
 *
 * - DataApi stores ALL apps (including hidden catalog entries) to preserve user preferences
 * - PRESETS_MINI_APPS is the preset data source containing region definitions
 * - This hook applies region filtering only when reading for UI display
 * - Mutations target individual apps by appId, never touching hidden apps
 */

/**
 * Check if app should be visible for the given region.
 *
 * Region-based visibility rules:
 * 1. CN users see the full catalog, with Kouzi replacing international Coze.
 * 2. Global users see presets that support Global. Presets without a region
 *    declaration retain the legacy CN-only default.
 * 3. User-added sites and installed local apps remain visible everywhere.
 */
const isVisibleForRegion = (app: MiniApp, region: MiniAppRegion): boolean => {
  if (app.kind === 'app') return true
  if (region === 'CN') return app.presetMiniAppId !== 'coze'

  if (!app.supportedRegions || app.supportedRegions.length === 0) {
    return app.presetMiniAppId === null
  }
  return app.supportedRegions.includes('Global')
}

function isVisibleStatus(status: MiniAppStatus): boolean {
  return status === 'enabled' || status === 'pinned'
}

function compareOrderKey(a: MiniApp, b: MiniApp): number {
  return a.orderKey < b.orderKey ? -1 : a.orderKey > b.orderKey ? 1 : 0
}

// Filter apps by region
const filterByRegion = (apps: MiniApp[], region: MiniAppRegion): MiniApp[] => {
  return apps.filter((app) => isVisibleForRegion(app, region))
}

const loadUserRegion = async (): Promise<MiniAppRegion> => {
  try {
    const country = await ipcApi.request('system.get_ip_country')
    return country.toUpperCase() === 'CN' ? 'CN' : 'Global'
  } catch (err) {
    // Default to CN so mainland China users — the primary audience — never
    // silently lose access to region-restricted apps they expect.
    const error = err as Error
    loggerService.withContext('detectUserRegion').error('Region detection failed, falling back to CN', {
      error: error.message,
      stack: error.stack,
      fallback: 'CN'
    })
    return 'CN'
  }
}

let regionDetection = new AsyncInitializer(loadUserRegion)

/**
 * @only_for_testing - Reset module-level region detection state between tests
 */
export const __resetRegionDetectionForTesting = () => {
  regionDetection = new AsyncInitializer(loadUserRegion)
}

const detectUserRegion = async (): Promise<MiniAppRegion> => regionDetection.get()

/**
 * V2 useMiniApps hook — DataApi + Preference + Cache
 */
// Module-level logger to avoid recreating on every render (rerender-defer-reads)
const logger = loggerService.withContext('useMiniApps')
/**
 * Process Promise.allSettled results: throw on partial failures so callers
 * can distinguish "all succeeded" from "partially failed", and invalidate
 * the cache to resync UI with DB after partial failures.
 */
async function settleAndInvalidate(
  results: PromiseSettledResult<MiniApp>[],
  invalidate: (path: string) => Promise<void>,
  label: string
): Promise<MiniApp[]> {
  const fulfilled = results.filter((r): r is PromiseFulfilledResult<MiniApp> => r.status === 'fulfilled')
  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')

  if (rejected.length > 0) {
    const failures = rejected.map((f) => {
      const err = toDataApiError(f.reason)
      return isDataApiError(err)
        ? { code: err.code, message: err.message }
        : { code: 'UNKNOWN', message: String(f.reason) }
    })
    logger.error(`${label}: ${rejected.length} of ${results.length} updates failed`, { failures })
    // Resync UI with DB — partial failures leave local state drifting
    await invalidate('/mini-apps')
    throw DataApiErrorFactory.invalidOperation(
      `${label}: ${rejected.length} of ${results.length} updates failed`,
      i18n.t('miniApp.update_partial_failure', { failed: rejected.length, total: results.length })
    )
  }

  return fulfilled.map((r) => r.value)
}

interface MiniAppActionsDeps {
  allApps: MiniApp[]
  tabsContext: ReturnType<typeof useOptionalTabsContext>
  invalidate: ReturnType<typeof useInvalidateCache>
  removeSidebarShortcut: ReturnType<typeof useSidebarShortcuts>['remove']
  postMiniApp: (input: { body: CreateMiniAppDto }) => Promise<MiniApp>
  applyMiniAppOrder: (orderedItems: MiniApp[]) => Promise<void>
  patchAppTrigger: (input: { params: { appId: string }; body: UpdateMiniAppDto }) => Promise<MiniApp>
  patchMiniAppOrderTrigger: (input: {
    params: { id: string }
    body: { before: string } | { after: string } | { position: 'first' | 'last' }
  }) => Promise<unknown>
  patchMiniAppOrderBatchTrigger: (input: {
    body: {
      moves: Array<{ id: string; anchor: { before: string } | { after: string } | { position: 'first' | 'last' } }>
    }
  }) => Promise<unknown>
  deleteAppTrigger: (input: { params: { appId: string } }) => Promise<unknown>
}

function createMiniAppActions(depsRef: { current: MiniAppActionsDeps }) {
  // Batch PATCH/DELETE via dataApiService (for Promise.allSettled batch ops where
  // a single template useMutation would share isMutating/error state incorrectly)
  const patchApp = async (appId: string, body: UpdateMiniAppDto) => {
    try {
      const result = await dataApiService.patch(`/mini-apps/${encodeURIComponent(appId)}`, { body })
      await depsRef.current.invalidate('/mini-apps')
      return result
    } catch (error) {
      logger.error('Failed to patch mini app', { appId, error: toDataApiError(error) })
      throw toDataApiError(error)
    }
  }

  /**
   * Single-item status flip. Use this for hide / show / pin / unpin actions.
   *
   * Command-style — caller names the row and the target state. No inference
   * about untouched rows, so region-filtered views can call this safely without
   * accidentally affecting rows the caller never saw.
   */
  const updateAppStatus = async (appId: string, status: MiniApp['status']) => {
    try {
      return await depsRef.current.patchAppTrigger({ params: { appId }, body: { status } })
    } catch (error) {
      logger.error('Failed to update app status', { appId, error: toDataApiError(error) })
      throw toDataApiError(error)
    }
  }

  const closeMiniAppTabs = (appId: string) => {
    if (cacheService.get('mini_app.split')?.appId === appId) cacheService.set('mini_app.split', null)
    const context = depsRef.current.tabsContext
    context?.closeTabs(context.tabs.filter((tab) => miniAppIdFromTabUrl(tab.url) === appId).map((tab) => tab.id))
    webviewRuntimeService.release(miniAppResourceKey(appId))
  }

  const hideMiniApp = async (appId: string) => {
    const updated = await updateAppStatus(appId, 'disabled')
    closeMiniAppTabs(appId)
    return updated
  }

  /**
   * Batch status flip. Each entry is an explicit {appId, status} change.
   * Rows not present in `updates` are not touched — there is no diff against
   * the current cache, so this is safe to call from a region-filtered context.
   *
   * Use for swap (move two columns) and reset (move all hidden back to
   * enabled). Single-row actions belong on `updateAppStatus`.
   *
   * Throws an aggregated {@link DataApiErrorFactory.invalidOperation} when one
   * or more PATCHes fail; the cache is invalidated either way so the UI
   * reconciles with the DB on the next render.
   */
  const setAppStatusBulk = async (updates: ReadonlyArray<{ appId: string; status: MiniApp['status'] }>) => {
    if (updates.length === 0) return Promise.resolve([] as MiniApp[])
    return Promise.allSettled(updates.map((u) => patchApp(u.appId, { status: u.status }))).then((results) =>
      settleAndInvalidate(results, depsRef.current.invalidate, 'setAppStatusBulk')
    )
  }

  const createCustomMiniApp = async (dto: CreateMiniAppDto) => {
    try {
      return await depsRef.current.postMiniApp({ body: dto })
    } catch (error) {
      logger.error('Failed to create custom mini app', { error: toDataApiError(error) })
      throw toDataApiError(error)
    }
  }

  const syncOpenedCustomMiniApp = (updated: MiniApp) => {
    const title = updated.nameKey ? i18n.t(updated.nameKey) : updated.name
    // Uploaded logo → main-resolved `logoSrc`; preset key → `logo`.
    const icon = updated.logoSrc ?? updated.logo
    const context = depsRef.current.tabsContext
    for (const tab of context?.tabs ?? []) {
      if (miniAppIdFromTabUrl(tab.url) === updated.appId) {
        context?.updateTab(tab.id, { title, icon })
      }
    }
  }

  const cleanupOpenedCustomMiniApp = (appId: string) => {
    closeMiniAppTabs(appId)
    depsRef.current.removeSidebarShortcut(createSidebarShortcutTarget(SIDEBAR_SHORTCUT_PROVIDER_IDS.MINI_APP, appId))
  }

  const updateCustomMiniApp = async (appId: string, dto: UpdateMiniAppDto) => {
    try {
      const updated = await depsRef.current.patchAppTrigger({ params: { appId }, body: dto })
      try {
        syncOpenedCustomMiniApp(updated)
      } catch (syncError) {
        logger.error('Failed to sync opened custom mini app after update', { appId, error: syncError })
      }
      return updated
    } catch (error) {
      logger.error('Failed to update custom mini app', { appId, error: toDataApiError(error) })
      throw toDataApiError(error)
    }
  }

  const refreshCustomMiniApp = async (appId: string) => {
    try {
      const updated = await dataApiService.get(`/mini-apps/${encodeURIComponent(appId)}`)
      syncOpenedCustomMiniApp(updated)
    } catch (syncError) {
      logger.error('Failed to sync custom mini app after logo update', { appId, error: syncError })
    }

    try {
      await depsRef.current.invalidate('/mini-apps')
    } catch (refreshError) {
      logger.error('Failed to refresh mini apps after logo update', { appId, error: refreshError })
    }
  }

  const removeCustomMiniApp = async (appId: string) => {
    try {
      const result = await depsRef.current.deleteAppTrigger({ params: { appId } })
      // The row is already gone; a cleanup failure must not report the
      // delete itself as failed.
      try {
        cleanupOpenedCustomMiniApp(appId)
      } catch (syncError) {
        logger.error('Failed to cleanup opened custom mini app after delete', { appId, error: syncError })
      }
      return result
    } catch (error) {
      logger.error('Failed to remove custom mini app', { appId, error: toDataApiError(error) })
      throw toDataApiError(error)
    }
  }

  /**
   * Reorder miniApps. Pass the new ordered list (typically from a drag-and-drop
   * callback). Internally diffs against current order and dispatches the
   * minimal set of `PATCH /:id/order` or `PATCH /order:batch` calls.
   */
  const reorderMiniApps = async (orderedApps: MiniApp[]) => {
    try {
      await depsRef.current.applyMiniAppOrder(orderedApps)
    } catch (error) {
      logger.error('Failed to reorder mini apps', { error: toDataApiError(error) })
      throw toDataApiError(error)
    }
  }

  /**
   * Reorder miniApps inside a status-backed list.
   *
   * Settings UI only passes the affected list, so compute moves against that
   * list's own order-key baseline. The service validates the same scopes:
   * `enabled` + `pinned` share the visible list; `disabled` stays hidden.
   */
  const reorderMiniAppsByStatus = async (status: MiniAppStatus | 'visible', orderedPartition: MiniApp[]) => {
    const { allApps, invalidate, patchMiniAppOrderBatchTrigger, patchMiniAppOrderTrigger } = depsRef.current
    const inScope = (app: MiniApp) => (status === 'visible' ? isVisibleStatus(app.status) : app.status === status)
    const orderedIds = new Set(orderedPartition.map((app) => app.appId))
    const currentPartition = allApps.filter((app) => orderedIds.has(app.appId) && inScope(app)).sort(compareOrderKey)
    const moves = computeMinimalMoves(currentPartition, orderedPartition, 'appId')
    if (moves.length === 0) return

    try {
      if (moves.length === 1) {
        const [move] = moves
        await patchMiniAppOrderTrigger({ params: { id: move.id }, body: move.anchor })
      } else {
        await patchMiniAppOrderBatchTrigger({ body: { moves } })
      }
    } catch (error) {
      await invalidate('/mini-apps')
      logger.error('Failed to reorder mini apps within status', { status, error: toDataApiError(error) })
      throw toDataApiError(error)
    }
  }

  return {
    updateAppStatus,
    hideMiniApp,
    setAppStatusBulk,
    createCustomMiniApp,
    updateCustomMiniApp,
    refreshCustomMiniApp,
    removeCustomMiniApp,
    reorderMiniApps,
    reorderMiniAppsByStatus
  }
}

export const useMiniApps = (options: { enabled?: boolean } = {}) => {
  const queryEnabled = options.enabled ?? true
  const { data, isLoading, error, mutate: refetch } = useQuery('/mini-apps', { enabled: queryEnabled })
  const { i18n: i18nInstance } = useTranslation()
  const language = i18nInstance.language
  // Main resolved `name` for the language at query time and the query is cached; a
  // language switch would otherwise leave every installed app under its old name.
  const rawApps: MiniApp[] = useMemo(
    () =>
      (data ?? []).map((app) =>
        app.kind === 'app' ? { ...app, name: resolveLocalizedText(app.nameI18n, language) } : app
      ),
    [data, language]
  )

  // Partition by status in single pass (js-combine-iterations)
  const { allApps, enabled, disabled, pinned } = useMemo(() => {
    const all: MiniApp[] = []
    const ena: MiniApp[] = []
    const dis: MiniApp[] = []
    const pin: MiniApp[] = []
    for (const app of rawApps) {
      all.push(app)
      if (app.status === 'enabled') ena.push(app)
      else if (app.status === 'disabled') dis.push(app)
      else if (app.status === 'pinned') pin.push(app)
    }
    return { allApps: all, enabled: ena, disabled: dis, pinned: pin }
  }, [rawApps])

  // === Region (Preference + Cache) ===
  const [miniAppRegionSetting] = usePreference('feature.mini_app.region')
  const [detectedRegion, setDetectedRegion] = useCache('mini_app.detected_region')

  const effectiveRegion: MiniAppRegion =
    miniAppRegionSetting === 'auto' ? (detectedRegion ?? 'CN') : miniAppRegionSetting === 'Global' ? 'Global' : 'CN'

  // Auto-detect region once per session
  useEffect(() => {
    if (!queryEnabled || miniAppRegionSetting !== 'auto' || detectedRegion) return
    let cancelled = false
    detectUserRegion()
      .then((region) => {
        if (!cancelled) setDetectedRegion(region)
      })
      .catch((err) => {
        const error = err as Error
        loggerService.withContext('useMiniApps').error('Region detection failed in effect, falling back to CN', {
          error: error.message,
          stack: error.stack,
          fallback: 'CN'
        })
        if (!cancelled) setDetectedRegion('CN')
      })
    return () => {
      cancelled = true
    }
  }, [detectedRegion, miniAppRegionSetting, queryEnabled, setDetectedRegion])

  // === Region-filtered views ===
  // Include pinned apps so they remain visible in the grid when pinned to launchpad/sidebar
  // Sort by orderKey to maintain consistent visible positions regardless of status
  const miniApps = useMemo(() => {
    const visibleApps = [...enabled, ...pinned]
    const regionFiltered = filterByRegion(visibleApps, effectiveRegion)
    return regionFiltered.sort(compareOrderKey)
  }, [enabled, effectiveRegion, pinned])
  const disabledApps = useMemo(() => filterByRegion(disabled, effectiveRegion), [disabled, effectiveRegion])

  const { openedKeepAliveMiniApps, currentMiniAppId, miniAppShow, splitOpen, splitMiniAppId } = useMiniAppRuntime()
  const { remove: removeSidebarShortcut } = useSidebarShortcuts()
  const tabsContext = useOptionalTabsContext()

  // === Mutations (DataApi) ===
  const invalidate = useInvalidateCache()

  // Fixed-path mutations (useMutation with auto-refresh)
  const { trigger: postMiniApp } = useMutation('POST', '/mini-apps', {
    refresh: ['/mini-apps']
  })

  // Fractional-indexing reorder per data-ordering-guide.md.
  // applyReorderedList computes minimal moves and dispatches to the right endpoint.
  const { applyReorderedList: applyMiniAppOrder } = useReorder('/mini-apps', { idKey: 'appId' })

  // Template-path mutations for single-item operations (per DataApi convention)
  const { trigger: patchAppTrigger } = useMutation('PATCH', '/mini-apps/:appId', {
    refresh: ['/mini-apps']
  })
  const { trigger: patchMiniAppOrderTrigger } = useMutation('PATCH', '/mini-apps/:id/order', {
    refresh: ['/mini-apps']
  })
  const { trigger: patchMiniAppOrderBatchTrigger } = useMutation('PATCH', '/mini-apps/order:batch', {
    refresh: ['/mini-apps']
  })
  const { trigger: deleteAppTrigger } = useMutation('DELETE', '/mini-apps/:appId', {
    refresh: ['/mini-apps']
  })

  const [depsRef] = useState<{ current: MiniAppActionsDeps }>(() => ({
    current: {
      allApps,
      tabsContext,
      invalidate,
      removeSidebarShortcut,
      postMiniApp,
      applyMiniAppOrder,
      patchAppTrigger,
      patchMiniAppOrderTrigger,
      patchMiniAppOrderBatchTrigger,
      deleteAppTrigger
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      allApps,
      tabsContext,
      invalidate,
      removeSidebarShortcut,
      postMiniApp,
      applyMiniAppOrder,
      patchAppTrigger,
      patchMiniAppOrderTrigger,
      patchMiniAppOrderBatchTrigger,
      deleteAppTrigger
    }
  }, [
    allApps,
    applyMiniAppOrder,
    deleteAppTrigger,
    depsRef,
    invalidate,
    patchAppTrigger,
    patchMiniAppOrderBatchTrigger,
    patchMiniAppOrderTrigger,
    postMiniApp,
    removeSidebarShortcut,
    tabsContext
  ])
  const [actions] = useState(() => createMiniAppActions(depsRef))

  return {
    allApps,
    miniApps,
    disabled: disabledApps,
    pinned,
    openedKeepAliveMiniApps,
    currentMiniAppId,
    miniAppShow,
    splitOpen,
    splitMiniAppId,
    isLoading,
    error,
    refetch,
    updateAppStatus: actions.updateAppStatus,
    hideMiniApp: actions.hideMiniApp,
    setAppStatusBulk: actions.setAppStatusBulk,
    createCustomMiniApp: actions.createCustomMiniApp,
    updateCustomMiniApp: actions.updateCustomMiniApp,
    refreshCustomMiniApp: actions.refreshCustomMiniApp,
    removeCustomMiniApp: actions.removeCustomMiniApp,
    reorderMiniApps: actions.reorderMiniApps,
    reorderMiniAppsByStatus: actions.reorderMiniAppsByStatus
  }
}

export type UseMiniAppsReturn = ReturnType<typeof useMiniApps>

/**
 * Converges `/mini-apps` after the writes DataApi cannot see: install, uninstall,
 * update apply and rollback commit through IpcApi, so no mutation invalidates the
 * query cache. Main publishes `notifyDataApiDataChange` after each commit; this is
 * the renderer half. Mounted ONCE per window by `useWindowRuntime`.
 */
export function useMiniAppListSync(): void {
  const invalidate = useInvalidateCache()
  useDataChange('/mini-apps', () => {
    void invalidate('/mini-apps')
  })
}
