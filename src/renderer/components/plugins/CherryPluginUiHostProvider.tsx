import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'

import { DisposableStore, PluginError, PluginErrorCode, type PluginEventMeta } from '@cherrystudio/plugin-sdk'
import { type PluginUiHostBridge, PluginUiHostProvider } from '@cherrystudio/plugin-sdk/host'
import type { UiPluginModule } from '@cherrystudio/plugin-sdk/ui'
import { useSharedCache as useCherrySharedCache } from '@data/hooks/useCache'
import { LazyPluginDiffView } from '@renderer/components/diff/LazyPluginDiffView'
import { type PluginCommandContextKey, useCommandContextKey } from '@renderer/hooks/command'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import {
  readPluginUiPersistCacheValue,
  setPluginUiPersistCacheValue,
  subscribePluginUiPersistCache
} from '@renderer/services/plugins/pluginUiPersistCache'
import { pluginUiSharedCacheKey, readPluginUiCacheBucket } from '@renderer/services/plugins/pluginUiSharedCache'
import { getBuiltinUiPlugins } from '@renderer/services/plugins/registerBuiltinUiPlugins'
import type { RendererWindowCommandOverrides } from '@renderer/services/plugins/rendererPluginApi'
import {
  attachPluginI18nBridge,
  clearPluginUiCaches,
  type UiPluginRegistry,
  uiPluginRegistry,
  usePluginNamespaceTranslation
} from '@renderer/services/plugins/uiPluginRegistry'

import { createCherryPluginWindowCommands } from './cherryPluginWindowCommands'

const EMPTY_PLUGIN_SHARED_CACHE: Record<string, unknown> = {}

function usePluginPersistCacheBridge<T>(
  pluginId: string,
  key: string,
  initialValue: T
): readonly [T, (next: T | ((prev: T) => T)) => void] {
  const getSnapshot = useCallback(() => readPluginUiPersistCacheValue(pluginId, key), [key, pluginId])
  const storedValue = useSyncExternalStore(
    useCallback((listener) => subscribePluginUiPersistCache(pluginId, listener), [pluginId]),
    getSnapshot,
    getSnapshot
  )
  const value = (storedValue === undefined ? initialValue : storedValue) as T

  const setValue = useCallback(
    (next: T | ((prev: T) => T)) => {
      const currentRaw = readPluginUiPersistCacheValue(pluginId, key)
      const current = (currentRaw === undefined ? initialValue : currentRaw) as T
      const resolved = typeof next === 'function' ? (next as (prev: T) => T)(current) : next
      setPluginUiPersistCacheValue(pluginId, key, resolved)
    },
    [initialValue, key, pluginId]
  )

  return [value, setValue] as const
}

function usePluginSharedCacheBridge<T>(
  pluginId: string,
  key: string,
  initialValue: T
): readonly [T, (next: T | ((prev: T) => T)) => void] {
  const [bucket, setBucket] = useCherrySharedCache(pluginUiSharedCacheKey(pluginId), EMPTY_PLUGIN_SHARED_CACHE)
  const value = (Object.prototype.hasOwnProperty.call(bucket, key) ? bucket[key] : initialValue) as T

  const setValue = useCallback(
    (next: T | ((prev: T) => T)) => {
      setBucket((prev) => {
        const prevBucket = readPluginUiCacheBucket(prev)
        const current = (Object.prototype.hasOwnProperty.call(prevBucket, key) ? prevBucket[key] : initialValue) as T
        const resolved = typeof next === 'function' ? (next as (prev: T) => T)(current) : next
        return { ...prevBucket, [key]: resolved }
      })
    },
    [initialValue, key, setBucket]
  )

  return [value, setValue] as const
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
  signal?: AbortSignal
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

function subscribePluginEvent<TPayload>(
  pluginId: string,
  event: string,
  listener: (payload: TPayload, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta) => void,
  options?: { readonly requirePublic?: boolean }
): () => void {
  return ipcApi.on('plugin.event', (envelope) => {
    if (envelope.pluginId !== pluginId || envelope.event !== event) return
    if (options?.requirePublic && envelope.visibility !== 'public') return
    const meta =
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
    listener(envelope.payload as TPayload, envelope.scope, meta)
  })
}

export function CherryPluginUiHostProvider({
  children,
  registry = uiPluginRegistry,
  getBuiltins = getBuiltinUiPlugins,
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
  const bridge = useMemo<PluginUiHostBridge>(
    () => ({
      getApi: (id) => registry.getApi(id),
      subscribeApi: registry.subscribe,
      invokeRpc: invokePluginRpc,
      subscribeEvent: subscribePluginEvent,
      usePersistCache: usePluginPersistCacheBridge,
      useSharedCache: usePluginSharedCacheBridge,
      useContextKey: usePluginContextKeyBridge,
      useTranslation: usePluginTranslationBridge,
      DiffViewComponent: LazyPluginDiffView
    }),
    [registry]
  )

  useEffect(() => {
    const store = new DisposableStore()
    try {
      registry.setWindowOverrides(resolvedWindowOverrides)
      store.add(attachPluginI18nBridge(registry))
      for (const mod of getBuiltins()) {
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
        for (const item of list) void registry.sync(item, true)
      })
      .catch(() => {})
    return () => {
      active = false
      registry.releaseInstallations()
      store.dispose()
    }
  }, [registry, getBuiltins, resolvedWindowOverrides])

  useIpcOn('plugin.state_changed', (summary) => {
    void registry.sync(summary)
  })

  useIpcOn('plugin.storage_cleared', ({ pluginId, scope }) => {
    clearPluginUiCaches(pluginId, scope, registry)
  })

  return <PluginUiHostProvider bridge={bridge}>{children}</PluginUiHostProvider>
}
