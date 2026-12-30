import type { AnyContractRouter, ContractRouterClient } from '@orpc/contract'
import {
  createContext,
  createElement,
  type ReactNode,
  use,
  useMemo,
  useCallback,
  useEffect,
  useSyncExternalStore
} from 'react'

import {
  isDefinedPluginEvent,
  PluginError,
  PluginErrorCode,
  type PluginEventMeta,
  type PluginEventToken,
  validatePluginEventPayload
} from '@cherrystudio/plugin-sdk'
import type { PluginApi, WindowApi } from '@cherrystudio/plugin-sdk/api'
import { createRpcClient } from '@cherrystudio/plugin-sdk/page'
import type { PluginQueryOptions, PluginQueryResult } from '@renderer/types/pluginQuery'

export interface PluginUiHostBridge {
  getApi?(pluginId: string): PluginApi | undefined
  subscribeApi?(listener: () => void): () => void
  getGeneration?(pluginId: string): number | undefined
  invokeRpc(
    pluginId: string,
    path: readonly string[],
    input: unknown,
    signal?: AbortSignal,
    generation?: number
  ): Promise<unknown>
  subscribeEvent<TPayload>(
    pluginId: string,
    event: string,
    listener: (payload: TPayload, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta) => void,
    options?: { readonly requirePublic?: boolean }
  ): () => void
  usePersistCache<T>(pluginId: string, key: string, initialValue: T): readonly [T, (next: T | ((prev: T) => T)) => void]
  useSharedCache<T>(pluginId: string, key: string, initialValue: T): readonly [T, (next: T | ((prev: T) => T)) => void]
  useQuery<T>(
    pluginId: string,
    options: PluginQueryOptions<T>,
    subscribeEvent: BoundPluginScope['subscribeEvent']
  ): PluginQueryResult<T>
  useContextKey(key: `plugin.${string}`, value: boolean | number | string | undefined): void
  useTranslation(pluginId: string): { readonly t: (key: string, vars?: Record<string, unknown>) => string }
  readonly wrapScope?: (children: ReactNode) => ReactNode
}

export interface BoundPluginScope {
  readonly pluginId: string
  assertBridge(): void
  getApi(): PluginApi | null
  subscribeApi(listener: () => void): () => void
  invokeRpc(path: readonly string[], input: unknown, signal?: AbortSignal): Promise<unknown>
  subscribeEvent: {
    <TPayload>(
      event: PluginEventToken<TPayload>,
      listener: (payload: NoInfer<TPayload>, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta) => void
    ): () => void
    <TPayload = unknown>(
      event: string,
      listener: (payload: TPayload, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta) => void
    ): () => void
  }
  usePersistCache<T>(key: string, initialValue: T): readonly [T, (next: T | ((prev: T) => T)) => void]
  useSharedCache<T>(key: string, initialValue: T): readonly [T, (next: T | ((prev: T) => T)) => void]
  useQuery<T>(options: PluginQueryOptions<T>): PluginQueryResult<T>
  useContextKey(key: string, value: boolean | number | string | undefined): void
  useTranslation(): { readonly t: (key: string, vars?: Record<string, unknown>) => string }
}

const HostBridgeContext = createContext<PluginUiHostBridge | null>(null)
const BoundPluginScopeContext = createContext<BoundPluginScope | null>(null)
const noopUnsubscribe = () => {}

export function getPluginContextKey(pluginId: string, key: string): `plugin.${string}` {
  return `plugin.${pluginId}.${key}`
}

export function createPluginRpcClient<TContract extends AnyContractRouter>(
  pluginId: string,
  invokeRpc: PluginUiHostBridge['invokeRpc'],
  generation?: number
): ContractRouterClient<TContract> {
  return createRpcClient<TContract>((path, input, signal) =>
    generation === undefined
      ? invokeRpc(pluginId, path, input, signal)
      : invokeRpc(pluginId, path, input, signal, generation)
  )
}

export function PluginUiHostProvider({
  bridge,
  children
}: {
  readonly bridge: PluginUiHostBridge
  readonly children: ReactNode
}): ReactNode {
  return createElement(HostBridgeContext, { value: bridge }, children)
}

export function PluginScopeProvider({
  pluginId,
  children
}: {
  readonly pluginId: string
  readonly children: ReactNode
}): ReactNode {
  const bridge = use(HostBridgeContext)
  const readGeneration = () => bridge?.getGeneration?.(pluginId)
  const generation = useSyncExternalStore(
    bridge?.subscribeApi ?? (() => noopUnsubscribe),
    readGeneration,
    readGeneration
  )
  // Bind `pluginId` in closure so plugin components only receive frozen, capability-scoped handles.
  const scope = useMemo<BoundPluginScope>(() => {
    const requireBridge = (): PluginUiHostBridge => {
      if (!bridge) {
        throw new Error('Plugin UI hooks must run inside <PluginUiHostProvider>')
      }
      return bridge
    }
    const subscribeEvent: BoundPluginScope['subscribeEvent'] = <TPayload = unknown>(
      event: string | PluginEventToken<TPayload>,
      listener: (payload: TPayload, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta) => void
    ) => {
      const activeBridge = requireBridge()
      if (typeof event === 'string') {
        return activeBridge.subscribeEvent<TPayload>(pluginId, event, listener)
      }
      if (isDefinedPluginEvent(event)) {
        const wrapped = (payload: unknown, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta): void => {
          let validated: TPayload
          try {
            validated = validatePluginEventPayload(event, payload)
          } catch {
            // Drop payloads that do not satisfy the token's runtime wire schema.
            return
          }
          // Invoke subscriber outside the validation try/catch so listener throws are never swallowed.
          listener(validated, scope, meta)
        }
        if (event.pluginId === pluginId) {
          return activeBridge.subscribeEvent<TPayload>(pluginId, event.event, wrapped)
        }
        if (event.visibility !== 'public') {
          throw new PluginError(
            PluginErrorCode.PERMISSION_DENIED,
            'Cross-plugin event subscriptions require a public token from defineEvent()',
            { outcome: 'not-dispatched' }
          )
        }
        return activeBridge.subscribeEvent<TPayload>(event.pluginId, event.event, wrapped, { requirePublic: true })
      }
      throw new PluginError(
        PluginErrorCode.PERMISSION_DENIED,
        'Cross-plugin event subscriptions require a public token from defineEvent()',
        { outcome: 'not-dispatched' }
      )
    }

    return Object.freeze({
      pluginId,
      assertBridge() {
        requireBridge()
      },
      getApi() {
        return bridge?.getApi?.(pluginId) ?? null
      },
      subscribeApi(listener: () => void) {
        return bridge?.subscribeApi?.(listener) ?? noopUnsubscribe
      },
      invokeRpc(path: readonly string[], input: unknown, signal?: AbortSignal) {
        const host = requireBridge()
        return generation === undefined
          ? host.invokeRpc(pluginId, path, input, signal)
          : host.invokeRpc(pluginId, path, input, signal, generation)
      },
      subscribeEvent,
      usePersistCache<T>(key: string, initialValue: T) {
        return requireBridge().usePersistCache(pluginId, key, initialValue)
      },
      useSharedCache<T>(key: string, initialValue: T) {
        return requireBridge().useSharedCache(pluginId, key, initialValue)
      },
      useQuery<T>(options: PluginQueryOptions<T>) {
        return requireBridge().useQuery(pluginId, options, subscribeEvent)
      },
      useContextKey(key: string, value: boolean | number | string | undefined) {
        requireBridge().useContextKey(getPluginContextKey(pluginId, key), value)
      },
      useTranslation() {
        return requireBridge().useTranslation(pluginId)
      }
    })
  }, [bridge, pluginId, generation])

  const content = createElement(BoundPluginScopeContext, { value: scope }, children)
  return bridge?.wrapScope ? bridge.wrapScope(content) : content
}

export function useOptionalPluginUiHostBridge(): PluginUiHostBridge | null {
  return use(HostBridgeContext)
}

/** A missing activation inside a plugin scope must never fall back to host authority. */
export function usePluginScopeId(): string | null {
  return use(BoundPluginScopeContext)?.pluginId ?? null
}

export function useOptionalBoundPluginScope(): BoundPluginScope | null {
  return use(BoundPluginScopeContext)
}

function useRequiredPluginScope(): BoundPluginScope {
  const scope = use(BoundPluginScopeContext)
  const bridge = use(HostBridgeContext)
  if (!scope) {
    if (!bridge) {
      throw new Error('Plugin UI hooks must run inside <PluginUiHostProvider>')
    }
    throw new Error('Plugin UI hooks must run inside <PluginScopeProvider>')
  }
  scope.assertBridge()
  return scope
}

const noopSubscribe = () => () => {}

export function usePluginApi(): PluginApi | null {
  const scope = useOptionalBoundPluginScope()
  const subscribe = useCallback(
    (listener: () => void) => (scope ? scope.subscribeApi(listener) : noopSubscribe()),
    [scope]
  )
  const getSnapshot = useCallback(() => scope?.getApi() ?? null, [scope])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useAgent() {
  return usePluginApi()?.agent ?? null
}

export function useWorkspace() {
  return usePluginApi()?.workspace ?? null
}

export function useWindow(): WindowApi | null {
  return usePluginApi()?.window ?? null
}

export function usePluginRpcClient<TContract extends AnyContractRouter>(): ContractRouterClient<TContract> {
  const scope = useRequiredPluginScope()
  return useMemo(
    () =>
      createPluginRpcClient<TContract>(scope.pluginId, (_id, path, input, signal) =>
        scope.invokeRpc(path, input, signal)
      ),
    [scope]
  )
}

export interface PluginEventSubscriber {
  <TPayload>(
    event: PluginEventToken<TPayload>,
    handler: (payload: NoInfer<TPayload>, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta) => void
  ): () => void
  <TPayload = unknown>(
    event: string,
    handler: (payload: TPayload, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta) => void
  ): () => void
}

export function usePluginEventSubscriber(): PluginEventSubscriber {
  return useRequiredPluginScope().subscribeEvent
}

export function usePluginEvent<TPayload>(
  event: PluginEventToken<TPayload>,
  handler: (payload: NoInfer<TPayload>, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta) => void
): void
export function usePluginEvent<TPayload = unknown>(
  event: string,
  handler: (payload: TPayload, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta) => void
): void
export function usePluginEvent<TPayload = unknown>(
  event: string | PluginEventToken<TPayload>,
  handler: (payload: TPayload, scope?: Readonly<Record<string, string>>, meta?: PluginEventMeta) => void
): void {
  const scope = useRequiredPluginScope()
  useEffect(() => {
    if (typeof event === 'string') return scope.subscribeEvent<TPayload>(event, handler)
    return scope.subscribeEvent<TPayload>(event, handler)
  }, [scope, event, handler])
}

export function usePersistCache<T>(key: string, initialValue: T): readonly [T, (next: T | ((prev: T) => T)) => void] {
  return useRequiredPluginScope().usePersistCache(key, initialValue)
}

/** Cross-window, plugin-scoped in-memory cache with per-key sync and read-only default mounts. */
export function useSharedCache<T>(key: string, initialValue: T): readonly [T, (next: T | ((prev: T) => T)) => void] {
  return useRequiredPluginScope().useSharedCache(key, initialValue)
}

export function usePluginContextKey(key: string, value: boolean | number | string | undefined): void {
  useRequiredPluginScope().useContextKey(key, value)
}

export function usePluginTranslation(): {
  readonly t: (key: string, vars?: Record<string, unknown>) => string
} {
  return useRequiredPluginScope().useTranslation()
}

/**
 * Host-managed query hook backed by the host renderer's SWR runtime and per-plugin
 * bounded cache provider, automatically fenced by `(generation, cacheEpoch)` barriers.
 */
export function usePluginQuery<T>(options: PluginQueryOptions<T>): PluginQueryResult<T> {
  return useRequiredPluginScope().useQuery(options)
}
