import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'

import {
  assertPluginValueCloneable,
  DisposableStore,
  PluginError,
  PluginErrorCode,
  type PluginEventMeta
} from '@cherrystudio/plugin-sdk'
import { cacheService } from '@data/CacheService'
import { useSharedCacheValue } from '@data/hooks/useCache'
import { loggerService } from '@logger'
import { type PluginCommandContextKey, useCommandContextKey } from '@renderer/hooks/command'
import { type PluginUiHostBridge, PluginUiHostProvider } from '@renderer/hooks/plugins/pluginScope'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import {
  readPluginUiPersistCacheEpoch,
  readPluginUiPersistCacheValue,
  setPluginUiPersistCacheValue,
  subscribePluginUiPersistCache
} from '@renderer/services/plugins/pluginUiPersistCache'
import {
  isBoxedPluginSharedValue,
  PLUGIN_UI_SHARED_CACHE_MAX_KEYS,
  pluginUiSharedCacheEntryKey,
  pluginUiSharedCachePrefix
} from '@renderer/services/plugins/pluginUiSharedCache'
import type { RendererWindowCommandOverrides } from '@renderer/services/plugins/rendererPluginApi'
import {
  attachPluginI18nBridge,
  clearPluginUiCaches,
  type UiPluginRegistry,
  uiPluginRegistry,
  usePluginNamespaceTranslation
} from '@renderer/services/plugins/uiPluginRegistry'
import type { UiPluginModule } from '@renderer/utils/pluginUi'

import { createCherryPluginWindowCommands } from './cherryPluginWindowCommands'

function usePluginBarrier(registry: UiPluginRegistry, pluginId: string) {
  return useSyncExternalStore(
    useCallback((listener) => registry.onBarrierChange(pluginId, listener), [pluginId, registry]),
    useCallback(() => registry.getBarrier(pluginId), [pluginId, registry]),
    useCallback(() => registry.getBarrier(pluginId), [pluginId, registry])
  )
}

function createPluginPersistCacheBridge(registry: UiPluginRegistry): PluginUiHostBridge['usePersistCache'] {
  return function usePluginPersistCacheBridge<T>(
    pluginId: string,
    key: string,
    initialValue: T
  ): readonly [T, (next: T | ((prev: T) => T)) => void] {
    const capturedBarrier = usePluginBarrier(registry, pluginId)
    const subscribePersist = useCallback(
      (listener: () => void) => subscribePluginUiPersistCache(pluginId, listener),
      [pluginId]
    )
    const getSnapshot = useCallback(() => readPluginUiPersistCacheValue(pluginId, key), [key, pluginId])
    const getEpochSnapshot = useCallback(() => readPluginUiPersistCacheEpoch(pluginId), [pluginId])
    const storedValue = useSyncExternalStore(subscribePersist, getSnapshot, getSnapshot)
    const capturedLogicEpoch = useSyncExternalStore(subscribePersist, getEpochSnapshot, getEpochSnapshot)
    const value = (storedValue === undefined ? initialValue : storedValue) as T

    const setValue = useCallback(
      (next: T | ((prev: T) => T)) => {
        if (!registry.isBarrierCurrent(pluginId, capturedBarrier)) return
        const currentRaw = readPluginUiPersistCacheValue(pluginId, key)
        const current = (currentRaw === undefined ? initialValue : currentRaw) as T
        const resolved = typeof next === 'function' ? (next as (prev: T) => T)(current) : next
        setPluginUiPersistCacheValue(pluginId, key, resolved, { expectedEpoch: capturedLogicEpoch })
      },
      [capturedBarrier, capturedLogicEpoch, initialValue, key, pluginId]
    )

    return [value, setValue] as const
  }
}

function createPluginSharedCacheBridge(registry: UiPluginRegistry): PluginUiHostBridge['useSharedCache'] {
  return function usePluginSharedCacheBridge<T>(
    pluginId: string,
    key: string,
    initialValue: T
  ): readonly [T, (next: T | ((prev: T) => T)) => void] {
    const capturedBarrier = usePluginBarrier(registry, pluginId)
    const entryKey = pluginUiSharedCacheEntryKey(pluginId, key)
    // Zero-side-effect read: never writes `initialValue` back to shared cache on mount.
    const raw = useSharedCacheValue(entryKey)
    const value = (isBoxedPluginSharedValue(raw) ? raw.value : initialValue) as T

    const setValue = useCallback(
      (next: T | ((prev: T) => T)) => {
        if (!registry.isBarrierCurrent(pluginId, capturedBarrier)) return
        const currentRaw = cacheService.getShared(entryKey)
        const current = (isBoxedPluginSharedValue(currentRaw) ? currentRaw.value : initialValue) as T
        const resolved = typeof next === 'function' ? (next as (prev: T) => T)(current) : next
        // Reject uncloneable values before mutating local state so one bad write never poisons IPC.
        assertPluginValueCloneable(resolved, 'Plugin shared cache value')
        if (currentRaw === undefined) {
          const prefix = pluginUiSharedCachePrefix(pluginId)
          if (cacheService.countSharedByPrefix(prefix) >= PLUGIN_UI_SHARED_CACHE_MAX_KEYS) {
            throw new PluginError(
              PluginErrorCode.INVALID_ARGUMENT,
              `Plugin "${pluginId}" shared cache exceeded max key limit (${PLUGIN_UI_SHARED_CACHE_MAX_KEYS})`,
              { outcome: 'not-dispatched' }
            )
          }
        }
        // Carry authoritative Main cacheEpoch (isolated from renderer-local disposal bumps) so Main drops stale writes.
        cacheService.setShared(entryKey, { value: resolved, cacheEpoch: capturedBarrier.mainCacheEpoch })
      },
      [capturedBarrier, entryKey, initialValue, pluginId]
    )

    return [value, setValue] as const
  }
}

function usePluginContextKeyBridge(key: PluginCommandContextKey, value: boolean | number | string | undefined): void {
  useCommandContextKey(key, value)
}

function usePluginTranslationBridge(pluginId: string): {
  readonly t: (key: string, vars?: Record<string, unknown>) => string
} {
  return usePluginNamespaceTranslation(pluginId)
}

let nextCallSeq = 0

async function invokePluginRpc(
  pluginId: string,
  path: readonly string[],
  input: unknown,
  signal?: AbortSignal,
  generation?: number
): Promise<unknown> {
  if (signal?.aborted) {
    throw new PluginError(PluginErrorCode.CANCELLED, 'Plugin RPC call was aborted before dispatch', {
      outcome: 'not-dispatched'
    })
  }
  const callId = `rpc-${Date.now()}-${++nextCallSeq}`
  const onAbort = () => {
    void ipcApi.request('plugin.rpc.cancel', { callId }).catch(() => {})
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await ipcApi.request('plugin.rpc.call', {
      pluginId,
      ...(generation && { generation }),
      path: [...path],
      input,
      callId
    })
    if (response.ok) return response.data
    throw PluginError.fromJSON(response.error)
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

const logger = loggerService.withContext('CherryPluginUiHostProvider')

function subscribePluginEvent<TPayload>(
  pluginId: string,
  event: string,
  listener: (payload: TPayload, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta) => void,
  options?: { readonly requirePublic?: boolean }
): () => void {
  return ipcApi.on('plugin.event', (envelope) => {
    if (envelope.pluginId !== pluginId || envelope.event !== event) return
    if (options?.requirePublic && envelope.visibility !== 'public') return
    const meta: PluginEventMeta | undefined =
      envelope.eventId !== undefined ||
      envelope.occurredAt !== undefined ||
      envelope.source !== undefined ||
      envelope.version !== undefined
        ? {
            ...(envelope.eventId !== undefined ? { eventId: envelope.eventId } : {}),
            ...(envelope.occurredAt !== undefined ? { occurredAt: envelope.occurredAt } : {}),
            ...(envelope.source !== undefined ? { source: envelope.source } : {}),
            ...(envelope.version !== undefined ? { version: envelope.version } : {})
          }
        : undefined
    try {
      listener(envelope.payload as TPayload, envelope.scope, meta)
    } catch (error) {
      // Isolate throwing subscribers so other controls still receive the event.
      logger.warn(`Plugin UI event subscriber failed for "${pluginId}:${event}"`, error as Error)
    }
  })
}

const loadSurfaces = () => import('./surfaceModule')

export function CherryPluginUiHostProvider({
  children,
  registry = uiPluginRegistry,
  getBuiltins,
  windowOverrides
}: {
  readonly children: ReactNode
  readonly registry?: UiPluginRegistry
  readonly getBuiltins?: () => readonly UiPluginModule[]
  readonly windowOverrides?: RendererWindowCommandOverrides
}) {
  const resolvedWindowOverrides = useMemo(
    () => windowOverrides ?? createCherryPluginWindowCommands(registry),
    [registry, windowOverrides]
  )
  const bridge = useMemo<PluginUiHostBridge>(() => {
    const usePersistCache = createPluginPersistCacheBridge(registry)
    const useSharedCache = createPluginSharedCacheBridge(registry)

    return {
      getApi: (id) => registry.getApi(id),
      subscribeApi: registry.subscribe,
      getBarrier: (id) => registry.getBarrier(id),
      subscribeBarrier: (id, listener) => registry.onBarrierChange(id, listener),
      invokeRpc: invokePluginRpc,
      subscribeEvent: subscribePluginEvent,
      usePersistCache,
      useSharedCache,
      useContextKey: usePluginContextKeyBridge,
      useTranslation: usePluginTranslationBridge
    }
  }, [registry])

  useEffect(() => {
    const store = new DisposableStore()
    try {
      registry.setWindowOverrides(resolvedWindowOverrides)
      store.add(attachPluginI18nBridge(registry))
      for (const mod of getBuiltins?.() ?? []) {
        store.add(registry.registerPlugin(mod, { enabled: false }))
      }
    } catch (error) {
      store.dispose()
      throw error
    }

    let active = true
    void ipcApi
      .request('plugin.list')
      .then((list) => {
        if (!active || !Array.isArray(list)) return
        for (const item of list) void registry.sync(item, true, loadSurfaces)
      })
      .catch(() => {})
    return () => {
      active = false
      registry.releaseInstallations()
      store.dispose()
    }
  }, [registry, getBuiltins, resolvedWindowOverrides])

  useIpcOn('plugin.state_changed', (summary) => {
    void registry.sync(summary, false, loadSurfaces)
  })

  // Listens here because settings can be closed while the account changes.
  useIpcOn('plugin.surface.reset', ({ pluginId }) => registry.changeAccount(pluginId))

  useIpcOn('plugin.storage_cleared', (event) => {
    // Main broadcast already reaches every window; clear local caches without rebroadcast loops.
    clearPluginUiCaches(event.pluginId, event.scope, registry, event.cacheEpoch, {
      broadcast: false,
      clearToken:
        event.bootId !== undefined || event.cacheEpoch !== undefined
          ? { bootId: event.bootId, cacheEpoch: event.cacheEpoch }
          : undefined
    })
  })

  return <PluginUiHostProvider bridge={bridge}>{children}</PluginUiHostProvider>
}
