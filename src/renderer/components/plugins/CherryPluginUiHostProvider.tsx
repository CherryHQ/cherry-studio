import type { ReactNode } from 'react'
import { createContext, use, useCallback, useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import {
  type PluginHostActions,
  type PluginUiHostBridge,
  PluginUiHostProvider,
  type SessionScope
} from '@cherrystudio/plugin-sdk/ui'
import { usePersistCache as useCherryPersistCache } from '@data/hooks/useCache'
import { type PluginCommandContextKey, useCommandContextKey } from '@renderer/hooks/command'
import { ipcApi } from '@renderer/ipc'
import { bootstrapBuiltinUiPlugins } from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'

interface PluginSessionBridgeValue {
  readonly scope: SessionScope | null
  readonly actions?: Partial<PluginHostActions>
}

const PluginSessionBridgeContext = createContext<PluginSessionBridgeValue>({ scope: null })

export function PluginSessionScopeProvider({
  scope,
  actions,
  children
}: {
  readonly scope: SessionScope | null
  readonly actions?: Partial<PluginHostActions>
  readonly children: ReactNode
}) {
  const value = useMemo<PluginSessionBridgeValue>(() => ({ scope, actions }), [actions, scope])
  return <PluginSessionBridgeContext value={value}>{children}</PluginSessionBridgeContext>
}

function toPluginContextKey(key: string): PluginCommandContextKey {
  if (key.startsWith('vcs.') || key.startsWith('codeHosting.') || key.startsWith('plugin.')) {
    return key as PluginCommandContextKey
  }
  return `plugin.${key}`
}

function usePluginSessionScope(): SessionScope | null {
  return use(PluginSessionBridgeContext).scope
}

function usePluginHostActionsBridge(): PluginHostActions {
  const scopedActions = use(PluginSessionBridgeContext).actions
  return useMemo<PluginHostActions>(
    () => ({
      openRightPanel: (panelId) => scopedActions?.openRightPanel?.(panelId),
      openFileInEditor: (filePath, line) => scopedActions?.openFileInEditor?.(filePath, line),
      sendAgentPrompt: async (prompt, opts) => {
        if (scopedActions?.sendAgentPrompt) {
          await scopedActions.sendAgentPrompt(prompt, opts)
        }
      },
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
    [scopedActions]
  )
}

function usePluginPersistCacheBridge<T>(
  namespaceKey: string,
  initialValue: T
): readonly [T, (next: T | ((prev: T) => T)) => void] {
  const [cacheMap, setCacheMap] = useCherryPersistCache('plugin.ui_persist_cache')
  const value = (namespaceKey in cacheMap ? cacheMap[namespaceKey] : initialValue) as T

  const setValue = useCallback(
    (next: T | ((prev: T) => T)) => {
      setCacheMap((prev) => {
        const current = (namespaceKey in prev ? prev[namespaceKey] : initialValue) as T
        const resolved = typeof next === 'function' ? (next as (prev: T) => T)(current) : next
        return { ...prev, [namespaceKey]: resolved }
      })
    },
    [initialValue, namespaceKey, setCacheMap]
  )

  return [value, setValue] as const
}

function usePluginContextKeyBridge(key: string, value: boolean | number | string | undefined): void {
  useCommandContextKey(toPluginContextKey(key), value)
}

function usePluginTranslationBridge(pluginId: string): {
  readonly t: (key: string, vars?: Record<string, unknown>) => string
} {
  const { t } = useTranslation([`plugin:${pluginId}`, 'translation'])
  return useMemo(
    () => ({
      t: (key: string, vars?: Record<string, unknown>) => String(t(key, vars))
    }),
    [t]
  )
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
  listener: (payload: TPayload, meta: { readonly sessionId?: string }) => void
): () => void {
  return ipcApi.on('plugin.event', (envelope) => {
    if (envelope.pluginId !== pluginId || envelope.event !== event) return
    listener(envelope.payload as TPayload, {
      ...(envelope.sessionId !== undefined ? { sessionId: envelope.sessionId } : {})
    })
  })
}

const CHERRY_PLUGIN_UI_HOST_BRIDGE: PluginUiHostBridge = {
  useSessionScope: usePluginSessionScope,
  useHostActions: usePluginHostActionsBridge,
  invokeRpc: invokePluginRpc,
  subscribeEvent: subscribePluginEvent,
  usePersistCache: usePluginPersistCacheBridge,
  useContextKey: usePluginContextKeyBridge,
  useTranslation: usePluginTranslationBridge
}

export function CherryPluginUiHostProvider({ children }: { readonly children: ReactNode }) {
  useEffect(() => {
    bootstrapBuiltinUiPlugins()
  }, [])

  return <PluginUiHostProvider bridge={CHERRY_PLUGIN_UI_HOST_BRIDGE}>{children}</PluginUiHostProvider>
}
