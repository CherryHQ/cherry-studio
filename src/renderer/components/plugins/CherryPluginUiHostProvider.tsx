import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo } from 'react'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { type PluginHostActions, type PluginUiHostBridge, PluginUiHostProvider } from '@cherrystudio/plugin-sdk/ui'
import { usePersistCache as useCherryPersistCache } from '@data/hooks/useCache'
import { type PluginCommandContextKey, useCommandContextKey } from '@renderer/hooks/command'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import {
  bootstrapBuiltinUiPlugins,
  clearPluginUiPersistCache,
  uiPluginRegistry,
  usePluginNamespaceTranslation
} from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'

function usePluginHostActionsBridge(): PluginHostActions {
  return useMemo<PluginHostActions>(
    () => ({
      notify: ({ level, title, description }) => {
        if (level === 'error') toast.error({ title, description })
        else if (level === 'warn') toast.warning({ title, description })
        else if (level === 'success') toast.success({ title, description })
        else toast.info({ title, description })
      },
      openExternalUrl: async (url) => {
        await openExternalWebsite(url)
      }
    }),
    []
  )
}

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
  signal?: AbortSignal,
  entityScopes?: Readonly<Record<string, readonly string[]>>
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
      callId,
      ...(entityScopes ? { entityScopes } : {})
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
  listener: (payload: TPayload, scope?: Readonly<Record<string, string>>) => void
): () => void {
  return ipcApi.on('plugin.event', (envelope) => {
    if (envelope.pluginId !== pluginId || envelope.event !== event) return
    listener(envelope.payload as TPayload, envelope.scope)
  })
}

const CHERRY_PLUGIN_UI_HOST_BRIDGE: PluginUiHostBridge = {
  useHostActions: usePluginHostActionsBridge,
  invokeRpc: invokePluginRpc,
  subscribeEvent: subscribePluginEvent,
  usePersistCache: usePluginPersistCacheBridge,
  useContextKey: usePluginContextKeyBridge,
  useTranslation: usePluginTranslationBridge
}

export function ScopedPluginUiHostProvider({
  entityScopes,
  children
}: {
  readonly entityScopes?: Readonly<Record<string, readonly string[]>>
  readonly children: ReactNode
}) {
  const bridge = useMemo<PluginUiHostBridge>(
    () =>
      entityScopes
        ? {
            ...CHERRY_PLUGIN_UI_HOST_BRIDGE,
            invokeRpc: (pluginId, path, input, signal) => invokePluginRpc(pluginId, path, input, signal, entityScopes)
          }
        : CHERRY_PLUGIN_UI_HOST_BRIDGE,
    [entityScopes]
  )
  return <PluginUiHostProvider bridge={bridge}>{children}</PluginUiHostProvider>
}

export function CherryPluginUiHostProvider({ children }: { readonly children: ReactNode }) {
  useEffect(() => {
    bootstrapBuiltinUiPlugins()
    let active = true
    void ipcApi
      .request('plugin.list')
      .then((list) => {
        if (!active || !Array.isArray(list)) return
        for (const item of list) {
          if (item.installState === 'installed-enabled') {
            uiPluginRegistry.enablePlugin(item.id)
          } else if (item.installState === 'installed-disabled') {
            uiPluginRegistry.disablePlugin(item.id)
          }
        }
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])

  useIpcOn('plugin.state_changed', (summary) => {
    if (summary.installState === 'installed-enabled') {
      uiPluginRegistry.enablePlugin(summary.id)
    } else if (summary.installState === 'installed-disabled') {
      uiPluginRegistry.disablePlugin(summary.id)
    }
  })

  useIpcOn('plugin.storage_cleared', ({ pluginId }) => {
    clearPluginUiPersistCache(pluginId)
  })

  return <PluginUiHostProvider bridge={CHERRY_PLUGIN_UI_HOST_BRIDGE}>{children}</PluginUiHostProvider>
}
