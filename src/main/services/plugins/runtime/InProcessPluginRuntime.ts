import {
  type Disposable,
  DisposableStore,
  PluginError,
  PluginErrorCode,
  type PluginRpcCallResponse,
  type ProviderToken,
  toDisposable
} from '@cherrystudio/plugin-sdk'
import {
  type HookHandler,
  type HookMode,
  type HookToken,
  type ServerPluginContext
} from '@cherrystudio/plugin-sdk/server'
import { loggerService } from '@logger'

import { toSanitizedPluginError } from './pure/errorMapping'
import type {
  ActivatedPluginHandle,
  HostActivationContext,
  PluginActivationTarget,
  PluginExecutionRuntime
} from './types'

const logger = loggerService.withContext('InProcessPluginRuntime')

function toLogError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { readonly [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function'
  )
}

/**
 * Bucket 0 runtime executing trusted first-party `ServerPluginModule` instances
 * directly inside the Main process with synchronous `HookRegistry` and `PluginRpcRouterRegistry`.
 */
export class InProcessPluginRuntime implements PluginExecutionRuntime {
  private readonly activeHandles = new Set<ActivatedPluginHandle>()

  async activate(target: PluginActivationTarget, hostCtx: HostActivationContext): Promise<ActivatedPluginHandle> {
    if (target.mode !== 'in-process') {
      throw new PluginError(
        PluginErrorCode.INVALID_ARGUMENT,
        `InProcessPluginRuntime cannot activate mode "${target.mode}"`,
        { outcome: 'not-dispatched' }
      )
    }

    const { pluginId, generation, version } = hostCtx
    const store = new DisposableStore()
    const hookStore = new DisposableStore()
    const asyncCleanups: Array<() => void | Promise<void>> = []
    const localHooks = new Map<string, HookHandler<unknown, unknown>[]>()
    const hookTokenIds: string[] = []
    let disposed = false
    let hooksRetired = false

    const isStale = () => disposed || hostCtx.isStale()

    const runAsyncCleanup = async (cleanup: () => void | Promise<void>): Promise<void> => {
      try {
        await cleanup()
      } catch (err) {
        logger.error(`Error running async cleanup for plugin "${pluginId}"`, toLogError(err))
      }
    }

    const deactivate = async (): Promise<void> => {
      if (disposed) return
      disposed = true
      hooksRetired = true
      this.activeHandles.delete(handle)
      localHooks.clear()

      try {
        hookStore.dispose()
        store.dispose()
      } catch (err) {
        logger.error(`Error disposing sync resources for plugin "${pluginId}"`, toLogError(err))
      }

      const cleanups = asyncCleanups.splice(0).reverse()
      for (const cleanup of cleanups) {
        await runAsyncCleanup(cleanup)
      }
    }

    const onActivationAbort = () => {
      if (disposed) return
      hooksRetired = true
      localHooks.clear()
      try {
        hookStore.dispose()
        store.dispose()
      } catch (err) {
        logger.error(`Error disposing aborted setup resources for plugin "${pluginId}"`, toLogError(err))
      }
    }
    if (hostCtx.activationAbortSignal) {
      if (hostCtx.activationAbortSignal.aborted) {
        onActivationAbort()
      } else {
        hostCtx.activationAbortSignal.addEventListener('abort', onActivationAbort, { once: true })
        store.addCleanup(() => hostCtx.activationAbortSignal?.removeEventListener('abort', onActivationAbort))
      }
    }

    const pluginLogger = loggerService.withContext(`plugin:${pluginId}`)
    const ctx: ServerPluginContext = {
      pluginId,
      version,
      logger: {
        debug: (msg, meta) => pluginLogger.debug(msg, meta),
        info: (msg, meta) => pluginLogger.info(msg, meta),
        warn: (msg, meta) => pluginLogger.warn(msg, meta),
        error: (msg, err, meta) => {
          if (err !== undefined && meta !== undefined) pluginLogger.error(msg, toLogError(err), meta)
          else if (err !== undefined) pluginLogger.error(msg, toLogError(err))
          else if (meta !== undefined) pluginLogger.error(msg, meta)
          else pluginLogger.error(msg)
        }
      },
      memoryCache: hostCtx.createMemoryCacheHandle(pluginId, isStale),
      persistCache: hostCtx.createPersistCacheHandle(pluginId, isStale),
      storage: hostCtx.createStorageHandle(pluginId, isStale),
      secrets: hostCtx.createSecretsHandle(pluginId, isStale),
      paths: hostCtx.getPluginPaths(pluginId),
      events: {
        emit: (event, payload, scope) => {
          if (isStale()) return
          hostCtx.emitEvent(pluginId, event, payload, scope)
        }
      },
      hooks: {
        tap: <TInput, TOutput, TMode extends HookMode>(
          token: HookToken<TInput, TOutput, TMode>,
          handler: HookHandler<TInput, TOutput>
        ): Disposable => {
          if (isStale()) return toDisposable(() => {})
          const list = localHooks.get(token.id) ?? []
          if (list.length === 0) {
            hookTokenIds.push(token.id)
          }
          const typedHandler = handler as HookHandler<unknown, unknown>
          list.push(typedHandler)
          localHooks.set(token.id, list)
          const disposable = hostCtx.hooks.tap(pluginId, generation, token, handler)
          return hookStore.add(
            toDisposable(() => {
              disposable.dispose()
              const current = localHooks.get(token.id)
              if (current) {
                const next = current.filter((item) => item !== typedHandler)
                if (next.length > 0) localHooks.set(token.id, next)
                else localHooks.delete(token.id)
              }
            })
          )
        }
      },
      registerRpcRouter: (router) => {
        if (isStale()) return toDisposable(() => {})
        const disposable = hostCtx.rpcRouters.register(pluginId, generation, router)
        return store.add(disposable)
      },
      registerProvider: <TProvider>(token: ProviderToken<TProvider>, provider: TProvider): Disposable => {
        if (isStale()) return toDisposable(() => {})
        const disposable = hostCtx.registerProvider(pluginId, token, provider)
        return store.add(disposable)
      },
      getProviders: <TProvider>(token: ProviderToken<TProvider>): readonly TProvider[] => {
        if (isStale()) return []
        return hostCtx.getProviders(token)
      },
      onDispose: (cleanup) => {
        if (isStale()) {
          void runAsyncCleanup(cleanup)
          return toDisposable(() => {})
        }
        asyncCleanups.push(cleanup)
        return toDisposable(() => {
          const index = asyncCleanups.indexOf(cleanup)
          if (index >= 0) asyncCleanups.splice(index, 1)
        })
      }
    }

    const handle: ActivatedPluginHandle = {
      pluginId,
      generation,
      hookTokenIds,
      retireHooks: () => {
        if (hooksRetired) return
        hooksRetired = true
        hookStore.dispose()
      },
      invokeRpc: async (rpcPath, input, callCtx): Promise<PluginRpcCallResponse> => {
        if (disposed) {
          return {
            ok: false,
            error: new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin "${pluginId}" is disposed`, {
              outcome: 'not-dispatched'
            }).toJSON()
          }
        }
        return await hostCtx.rpcRouters.invoke(pluginId, rpcPath, input, callCtx)
      },
      invokeRpcStream: async function* (rpcPath, input, callCtx): AsyncIterable<unknown> {
        if (disposed) {
          throw new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin "${pluginId}" is disposed`, {
            outcome: 'not-dispatched'
          })
        }
        const response = await hostCtx.rpcRouters.invoke(pluginId, rpcPath, input, callCtx)
        if (!response.ok) {
          throw PluginError.fromJSON(response.error)
        }
        if (isAsyncIterable(response.data)) {
          try {
            for await (const chunk of response.data) {
              if (callCtx.signal.aborted) {
                throw new PluginError(PluginErrorCode.CANCELLED, 'Plugin RPC stream cancelled', {
                  outcome: 'unknown'
                })
              }
              yield chunk
            }
            return
          } catch (err) {
            throw toSanitizedPluginError(err, callCtx.signal)
          }
        }
        yield response.data
      },
      invokeHook: async (tokenId, input, callCtx): Promise<unknown> => {
        const handlers = localHooks.get(tokenId)
        if (!handlers || handlers.length === 0) {
          throw new PluginError(PluginErrorCode.NOT_FOUND, `Hook "${tokenId}" is not registered on "${pluginId}"`, {
            outcome: 'not-dispatched'
          })
        }
        let result: unknown
        for (const handler of handlers) {
          result = await handler(input, callCtx)
        }
        return result
      },
      deactivate
    }

    if (!target.module.setup) {
      if (isStale()) {
        await deactivate()
      } else {
        this.activeHandles.add(handle)
      }
      return handle
    }

    try {
      const teardown = await target.module.setup(ctx)
      if (isStale()) {
        if (typeof teardown === 'function') {
          await runAsyncCleanup(teardown)
        }
        await deactivate()
        return handle
      }
      if (typeof teardown === 'function') {
        asyncCleanups.push(teardown)
      }
      this.activeHandles.add(handle)
      return handle
    } catch (err) {
      await deactivate()
      throw err
    }
  }

  async dispose(): Promise<void> {
    const handles = [...this.activeHandles]
    this.activeHandles.clear()
    await Promise.allSettled(handles.map((handle) => handle.deactivate({ reason: 'shutdown', graceMs: 2000 })))
  }
}
