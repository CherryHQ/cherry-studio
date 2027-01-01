import { createContext, use, useCallback, useLayoutEffect, useState, useSyncExternalStore } from 'react'

import { ContextKeyStore } from '@renderer/services/command'
import { platform } from '@renderer/utils/platform'
import type { ContextReader, ContextValue } from '@shared/types/command'

import { CommandFocusScopeContext, readScopeContext } from './commandFocusScope'

export type PluginCommandContextKey = `plugin.${string}`

export type RendererCommandContextKey =
  | 'resource.focused'
  | 'input.focused'
  | 'platform'
  | 'feature.quick_assistant.enabled'
  | 'feature.selection.enabled'
  | 'feature.screenshot.enabled'
  | 'feature.interpretation.enabled'
  | 'chat.active'
  | 'topic.exists'
  | 'input.composing'
  | 'webview.focused'
  | 'agent.workbench.active'
  | PluginCommandContextKey

export type RegisterContextKey = (key: RendererCommandContextKey, value: ContextValue) => () => void

export const ContextKeySnapshotContext = createContext<ReadonlyMap<string, ContextValue> | null>(null)
export const ContextKeyRegisterContext = createContext<RegisterContextKey | null>(null)

export const rendererPlatform = platform ?? 'unknown'

const fallback = new ContextKeyStore(new Map([['platform', rendererPlatform]]))
export const ContextKeyStoreContext = createContext<ContextKeyStore>(fallback)

export function useCommandContextStore() {
  return use(ContextKeyStoreContext)
}

export function useCommandContextSnapshot(): ReadonlyMap<string, ContextValue> {
  const store = useCommandContextStore()
  const override = use(ContextKeySnapshotContext)
  useSyncExternalStore(
    useCallback((listener) => store.subscribe(undefined, listener), [store]),
    () => store.revision()
  )
  return override ?? store.snapshot()
}

const noSubscription = () => () => {}
const zeroVersion = () => 0

export function useCommandContextReader(referenced?: readonly string[], active = true): ContextReader {
  const [keys, setKeys] = useState(referenced)
  if (keys !== referenced && (keys?.length !== referenced?.length || keys?.some((key, i) => key !== referenced?.[i]))) {
    setKeys(referenced)
  }
  const scope = use(CommandFocusScopeContext)
  const store = useCommandContextStore()
  const override = use(ContextKeySnapshotContext)
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!active) return noSubscription()
      const release = store.subscribe(keys, listener)
      const releaseScope = scope?.subscribe(listener, keys)
      return () => {
        release()
        releaseScope?.()
      }
    },
    [active, keys, scope, store]
  )
  useSyncExternalStore(subscribe, active ? () => store.revision(keys) + (scope?.getVersion(keys) ?? 0) : zeroVersion)
  return readScopeContext(scope, override ?? store.get)
}

export function useCommandContextKey(key: RendererCommandContextKey, value: ContextValue): void {
  const register = use(ContextKeyRegisterContext)
  const scope = use(CommandFocusScopeContext)

  useLayoutEffect(() => {
    return scope ? scope.registerContext(key, value) : register?.(key, value)
  }, [key, register, scope, value])
}
