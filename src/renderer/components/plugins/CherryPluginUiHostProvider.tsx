import type { ReactNode } from 'react'
import { useCallback, useEffect } from 'react'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { type PluginUiHostBridge, PluginUiHostProvider } from '@cherrystudio/plugin-sdk/host'
import { usePersistCache as useCherryPersistCache } from '@data/hooks/useCache'
import { LazyPluginDiffView } from '@renderer/components/diff/LazyPluginDiffView'
import { type PluginCommandContextKey, useCommandContextKey } from '@renderer/hooks/command'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import {
  bootstrapBuiltinUiPlugins,
  clearPluginUiPersistCache,
  uiPluginRegistry,
  usePluginNamespaceTranslation
} from '@renderer/services/plugins/uiPluginRegistry'

import { cherryPluginWindowCommands } from './cherryPluginWindowCommands'

function readPluginUiCacheBucket(
  cacheMap: Record<string, Record<string, unknown>>,
  pluginId: string
): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(cacheMap, pluginId)) return {}
  const bucket = cacheMap[pluginId]
  return bucket && typeof bucket === 'object' && !Array.isArray(bucket) ? bucket : {}
}

function usePluginPersistCacheBridge<T>(
  pluginId: string,
  key: string,
  initialValue: T
): readonly [T, (next: T | ((prev: T) => T)) => void] {
  const [cacheMap, setCacheMap] = useCherryPersistCache('plugin.ui_persist_cache')
  const bucket = readPluginUiCacheBucket(cacheMap, pluginId)
  const value = (Object.prototype.hasOwnProperty.call(bucket, key) ? bucket[key] : initialValue) as T

  const setValue = useCallback(
    (next: T | ((prev: T) => T)) => {
      setCacheMap((prev) => {
        const prevBucket = readPluginUiCacheBucket(prev, pluginId)
        const current = (Object.prototype.hasOwnProperty.call(prevBucket, key) ? prevBucket[key] : initialValue) as T
        const resolved = typeof next === 'function' ? (next as (prev: T) => T)(current) : next
        return {
          ...prev,
          [pluginId]: {
            ...prevBucket,
            [key]: resolved
          }
        }
      })
    },
    [initialValue, key, pluginId, setCacheMap]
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
  listener: (payload: TPayload, scope?: Readonly<Record<string, string>>) => void,
  options?: { readonly requirePublic?: boolean }
): () => void {
  return ipcApi.on('plugin.event', (envelope) => {
    if (envelope.pluginId !== pluginId || envelope.event !== event) return
    if (options?.requirePublic && envelope.visibility !== 'public') return
    listener(envelope.payload as TPayload, envelope.scope)
  })
}

const CHERRY_PLUGIN_UI_HOST_BRIDGE: PluginUiHostBridge = {
  getApi: (id) => uiPluginRegistry.getApi(id),
  subscribeApi: uiPluginRegistry.subscribe,
  invokeRpc: invokePluginRpc,
  subscribeEvent: subscribePluginEvent,
  usePersistCache: usePluginPersistCacheBridge,
  useContextKey: usePluginContextKeyBridge,
  useTranslation: usePluginTranslationBridge,
  DiffViewComponent: LazyPluginDiffView
}

export function CherryPluginUiHostProvider({ children }: { readonly children: ReactNode }) {
  useEffect(() => {
    bootstrapBuiltinUiPlugins(cherryPluginWindowCommands)
    let active = true
    void ipcApi
      .request('plugin.list')
      .then((list) => {
        if (!active || !Array.isArray(list)) return
        for (const item of list) void uiPluginRegistry.sync(item, true)
      })
      .catch(() => {})
    return () => {
      active = false
      uiPluginRegistry.releaseInstallations()
    }
  }, [])

  useIpcOn('plugin.state_changed', (summary) => {
    void uiPluginRegistry.sync(summary)
  })

  useIpcOn('plugin.storage_cleared', ({ pluginId, scope }) => {
    clearPluginUiPersistCache(pluginId, scope)
  })

  return <PluginUiHostProvider bridge={CHERRY_PLUGIN_UI_HOST_BRIDGE}>{children}</PluginUiHostProvider>
}
