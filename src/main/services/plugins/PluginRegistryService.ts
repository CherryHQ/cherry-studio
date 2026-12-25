import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { application } from '@application'
import {
  assertValidPluginId,
  assertValidPluginSettingKey,
  createPluginEventMeta,
  type Disposable,
  DisposableStore,
  hasPluginEventSchema,
  isDefinedPluginEvent,
  isValidPluginSettingKey,
  PLUGIN_SETTINGS_KEY_PREFIX,
  COMMAND_REPLACEMENT_SETTING,
  PluginError,
  PluginErrorCode,
  type PluginEventEmitOptions,
  type PluginRpcCallRequest,
  type PluginRpcCallResponse,
  type PluginRuntimeState,
  toDisposable,
  validatePluginEventPayload
} from '@cherrystudio/plugin-sdk'
import {
  type CallContext,
  type AnyRouter,
  createPluginCache,
  isDefinedServerPlugin,
  type PluginCacheHandle,
  invokePluginRpc,
  type PluginSecretsHandle,
  type PluginStorageHandle,
  type ProviderToken,
  type ServerPluginContext,
  type ServerPluginModule
} from '@cherrystudio/plugin-sdk/server'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { loggerService } from '@logger'
import { BaseService, Emitter, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { findExecutableInEnv } from '@main/utils/commandResolver'
import { getShellEnv } from '@main/utils/shellEnv'
import {
  getJsonByteLength,
  PLUGIN_MEMORY_CACHE_MAX_ENTRIES,
  PLUGIN_PERSIST_CACHE_MAX_BYTES
} from '@shared/data/cache/pluginCacheLimits'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import type { PluginStorageClearedEvent } from '@shared/ipc/schemas/plugin'
import type { WindowId } from '@shared/ipc/types'

import { HookRegistry } from './HookRegistry'
import { createHostApiDispatcher } from './host/hostApi'
import type { HostApiIpcCaller, HostApiIpcRequest, ResolvedPluginCaller } from './host/ipcTransport'
import type { HostApiCallResponse } from './host/runtime'
import { createServerPluginApi } from './serverPluginApi'

const logger = loggerService.withContext('PluginRegistryService')

function toLogError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

const PLUGIN_PERSIST_CACHE_FILE = 'persist-cache.json'

interface MemoryCacheEntry {
  value: unknown
  expiresAt?: number
}

interface PersistCacheEntry {
  readonly value: unknown
  readonly expiresAt?: number
  readonly sizeBytes: number
}

interface PluginPersistCacheState {
  readonly entries: Map<string, PersistCacheEntry>
  totalBytes: number
}

interface ActivationSession {
  readonly generation: number
  readonly store: DisposableStore
  readonly asyncCleanups: Array<() => void | Promise<void>>
  readonly inFlightOperations: Set<Promise<void>>
  readonly lifetime: AbortController
  rpc?: { router: AnyRouter }
  disposed: boolean
}

interface PluginRecord {
  readonly module: ServerPluginModule
  readonly version: string
  runtimeState: PluginRuntimeState
  generation: number
  lastError?: string
  activeSession: ActivationSession | null
  drainingPromise: Promise<void> | null
  readonly memoryCache: Map<string, MemoryCacheEntry>
}

/**
 * Owns server-side plugin registration, activation, monotonic
 * `generation` fencing, domain Hook Tokens, provider lookup, and oRPC dispatch.
 */
@Injectable('PluginRegistryService')
@ServicePhase(Phase.WhenReady)
export class PluginRegistryService extends BaseService {
  private readonly plugins = new Map<string, PluginRecord>()
  private readonly _onDidActivate = new Emitter<string>()
  readonly onDidActivate = this._onDidActivate.event
  private readonly hooks = new HookRegistry((id, generation) => {
    const record = this.plugins.get(id)
    if (record?.runtimeState === 'active' && record.generation === generation)
      return record.activeSession?.lifetime.signal
    return undefined
  })
  readonly observe = this.hooks.runObserver.bind(this.hooks)
  readonly collect = this.hooks.runCollector.bind(this.hooks)
  private readonly providers = new Map<
    string,
    Map<string, { pluginId: string; providerId: string; provider: unknown }>
  >()
  private readonly activeCalls = new Map<string, AbortController>()
  private readonly hostApiDispatcher = createHostApiDispatcher()
  private readonly settingsGenerations = new Map<string, number>()
  private readonly persistCacheStates = new Map<string, PluginPersistCacheState>()
  private readonly protectedDataPathProviders = new Set<(pluginId: string) => readonly string[]>()

  protected async onDestroy(): Promise<void> {
    this._onDidActivate.dispose()
    this.hostApiDispatcher.dispose()
    for (const call of this.activeCalls.values()) call.abort()
    this.activeCalls.clear()
    for (const pluginId of [...this.plugins.keys()]) {
      await this.deactivatePlugin(pluginId, 'disposed')
    }
    this.persistCacheStates.clear()
  }

  async registerPlugin(mod: ServerPluginModule, { activate = true } = {}) {
    assertValidPluginId(mod.id)
    if (
      !isDefinedServerPlugin(mod) ||
      ((mod.setup || mod.hooks?.length) && mod.execution !== 'trusted-worker') ||
      mod.hooks?.some((hook) => !hook.id || (hook.onError !== 'pass' && hook.onError !== 'deny'))
    ) {
      throw new PluginError(PluginErrorCode.PERMISSION_DENIED, `Invalid server execution declaration for "${mod.id}"`)
    }
    if (this.plugins.has(mod.id)) {
      throw new PluginError(PluginErrorCode.CONFLICT, `Plugin "${mod.id}" is already registered`)
    }
    const record: PluginRecord = {
      module: mod,
      version: mod.version ?? '0.0.1',
      runtimeState: 'dormant',
      generation: 0,
      activeSession: null,
      drainingPromise: null,
      memoryCache: new Map()
    }
    this.plugins.set(mod.id, record)
    return activate ? this.activatePlugin(mod.id) : this.getRuntime(mod.id)
  }

  getRuntime(pluginId: string): Pick<PluginRecord, 'runtimeState' | 'generation' | 'lastError'> {
    const record = this.plugins.get(pluginId)
    if (!record) return { runtimeState: 'dormant', generation: 0 }
    return {
      runtimeState: record.runtimeState,
      generation: record.generation,
      ...(record.lastError !== undefined ? { lastError: record.lastError } : {})
    }
  }

  clearPluginCache(pluginId: string): void {
    const record = this.plugins.get(pluginId)
    if (!record) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    }
    this.clearPluginCacheStorage(pluginId)
    this.purgePluginDirectory('feature.plugins.cache', pluginId)
    this.broadcastStorageCleared({ pluginId, scope: 'cache' })
  }

  /**
   * Allows host domains to declare live filesystem paths inside a plugin's data
   * directory that must not be removed during Clear Data (inversion of control so
   * the plugin runtime stays decoupled from concrete host domains).
   */
  registerProtectedDataPathsProvider(provider: (pluginId: string) => readonly string[]): Disposable {
    this.protectedDataPathProviders.add(provider)
    return toDisposable(() => {
      this.protectedDataPathProviders.delete(provider)
    })
  }

  getProtectedDataPaths(pluginId: string): string[] {
    const protectedPaths: string[] = []
    for (const provider of this.protectedDataPathProviders) {
      protectedPaths.push(...provider(pluginId))
    }
    return protectedPaths
  }

  /** Manager serializes the purge and any subsequent restart under its per-plugin lock. */
  async clearPluginData(pluginId: string, options?: { readonly includeSecrets?: boolean }): Promise<void> {
    const record = this.plugins.get(pluginId)
    if (!record) throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    await this.deactivatePlugin(pluginId)
    const dirErrors: Error[] = []
    const protectedDataPaths = this.getProtectedDataPaths(pluginId)
    this.clearPluginCacheStorage(pluginId)
    const generation = this.purgePluginStorage(pluginId, options?.includeSecrets === true)
    try {
      this.purgePluginDirectory('feature.plugins.cache', pluginId)
    } catch (err) {
      dirErrors.push(toLogError(err))
    }
    try {
      this.purgePluginDirectory('feature.plugins.data', pluginId, protectedDataPaths)
    } catch (err) {
      dirErrors.push(toLogError(err))
    }
    // Broadcast right after database purge commits so UI reloads cleared state even if folder removal fails.
    this.broadcastStorageCleared({ pluginId, scope: 'data', generation })
    if (dirErrors.length > 0) {
      throw new IpcError(
        IpcErrorCode.INTERNAL,
        `Plugin database storage was cleared; failed to clear plugin directory: ${dirErrors.map((err) => err.message).join('; ')}`
      )
    }
  }

  /** Clears in-memory/persisted disposable cache state without touching durable storage. */
  clearPluginCacheStorage(pluginId: string): void {
    this.plugins.get(pluginId)?.memoryCache.clear()
    this.clearPersistedPluginCache(pluginId)
  }

  getProvider<TProvider>(token: ProviderToken<TProvider>, id: string, pluginId?: string): TProvider | undefined {
    const bucket = this.providers.get(token.id)
    if (!bucket) return undefined
    if (pluginId !== undefined) {
      return bucket.get(`${pluginId}\0${id}`)?.provider as TProvider | undefined
    }
    for (const entry of bucket.values()) {
      if (entry.providerId === id) return entry.provider as TProvider
    }
    return undefined
  }

  /** Providers with the plugin that registered them, for host domains that must route calls back by plugin. */
  getProviderEntries<TProvider>(
    token: ProviderToken<TProvider>
  ): ReadonlyArray<{ readonly pluginId: string; readonly provider: TProvider }> {
    const bucket = this.providers.get(token.id)
    if (!bucket) return []
    return [...bucket.values()].map((entry) => ({ pluginId: entry.pluginId, provider: entry.provider as TProvider }))
  }

  /**
   * Executes a tracked host operation against `pluginId`. Deactivation aborts
   * `ctx.signal` and waits for tracked work (including compensating cleanup) to
   * finish before invalidating plugin handles and generation fencing.
   */
  async runPluginOperation<T>(
    pluginId: string,
    task: (ctx: CallContext) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    const record = this.plugins.get(pluginId)
    const session = record?.activeSession
    if (!session || record.runtimeState !== 'active') {
      throw new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin "${pluginId}" is not active`, {
        outcome: 'not-dispatched'
      })
    }

    const done = Promise.withResolvers<void>()
    session.inFlightOperations.add(done.promise)
    const lifetime = session.lifetime.signal
    try {
      return await task({
        pluginId,
        generation: session.generation,
        signal: signal ? AbortSignal.any([lifetime, signal]) : lifetime,
        requestId: randomUUID()
      })
    } finally {
      session.inFlightOperations.delete(done.promise)
      done.resolve()
    }
  }

  resolveTrustedPluginCaller(pluginId: string, generation: number): ResolvedPluginCaller {
    const record = this.plugins.get(pluginId)
    if (!record || record.module.execution !== 'trusted-worker') {
      return {
        ok: false,
        error: new PluginError(
          PluginErrorCode.PERMISSION_DENIED,
          `Plugin "${pluginId}" is not authorized to invoke Host APIs`,
          { outcome: 'not-dispatched' }
        )
      }
    }
    const session = record.activeSession
    if (record.runtimeState !== 'active' || !session || session.disposed || session.generation !== generation) {
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin "${pluginId}" is not active`, {
          outcome: 'not-dispatched'
        })
      }
    }
    return {
      ok: true,
      caller: { kind: 'plugin', pluginId, generation: session.generation },
      lifetime: session.lifetime.signal
    }
  }

  dispatchHostApi(
    request: HostApiIpcRequest,
    caller: Omit<HostApiIpcCaller, 'resolvePluginCaller'>
  ): Promise<HostApiCallResponse> {
    return this.hostApiDispatcher.dispatch(request, {
      ...caller,
      resolvePluginCaller: (pluginId, generation) => this.resolveTrustedPluginCaller(pluginId, generation)
    })
  }

  cancelHostApi(senderId: WindowId, callId: string): boolean {
    return this.hostApiDispatcher.cancel(senderId, callId)
  }

  getProviders<TProvider>(token: ProviderToken<TProvider>): readonly TProvider[] {
    const bucket = this.providers.get(token.id)
    if (!bucket) return []
    return [...bucket.values()].map((entry) => entry.provider as TProvider)
  }

  async invokeRpc(
    req: PluginRpcCallRequest,
    caller?: { senderId: WindowId; signal: AbortSignal }
  ): Promise<PluginRpcCallResponse> {
    if (caller?.signal.aborted) {
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.CANCELLED, 'Plugin RPC cancelled before dispatch', {
          outcome: 'not-dispatched'
        }).toJSON()
      }
    }
    const record = this.plugins.get(req.pluginId)
    const session = record?.activeSession
    if (!session || record.runtimeState !== 'active') {
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin "${req.pluginId}" is not active`, {
          outcome: 'not-dispatched'
        }).toJSON()
      }
    }

    const callId = req.callId ?? randomUUID()
    const key = JSON.stringify([caller?.senderId, callId])
    if (this.activeCalls.has(key)) {
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.CONFLICT, 'Duplicate active RPC call', {
          outcome: 'not-dispatched'
        }).toJSON()
      }
    }

    if (!session.rpc) {
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.NOT_FOUND, `Plugin "${req.pluginId}" has no registered RPC router`, {
          outcome: 'not-dispatched'
        }).toJSON()
      }
    }
    const controller = new AbortController()
    const signals = [controller.signal, session.lifetime.signal]
    if (caller) signals.push(caller.signal)
    const signal = AbortSignal.any(signals)
    this.activeCalls.set(key, controller)
    const context: CallContext = { signal, pluginId: req.pluginId, generation: session.generation, requestId: callId }

    // A handler can ignore cancellation. Detach its caller without waiting for a late result.
    const cancelled = Promise.withResolvers<void>()
    const onAbort = () => {
      this.activeCalls.delete(key)
      cancelled.resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await Promise.race([
        invokePluginRpc(session.rpc.router, req.path, req.input, context),
        cancelled.promise
      ])
      if (result && !signal.aborted && record.activeSession === session) return result
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.CANCELLED, 'Plugin RPC call cancelled after dispatch', {
          outcome: 'unknown'
        }).toJSON()
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (this.activeCalls.get(key) === controller) this.activeCalls.delete(key)
    }
  }

  cancelRpc(senderId: WindowId, callId: string): boolean {
    const key = JSON.stringify([senderId, callId])
    const active = this.activeCalls.get(key)
    if (!active) return false
    active.abort()
    return true
  }

  private async runAsyncCleanup(pluginId: string, cleanup: () => void | Promise<void>): Promise<void> {
    try {
      await cleanup()
    } catch (err) {
      logger.error(`Error running async cleanup for plugin "${pluginId}"`, toLogError(err))
    }
  }

  private async disposeActivationSession(pluginId: string, session: ActivationSession): Promise<void> {
    if (session.disposed) return
    session.disposed = true

    try {
      session.store.dispose()
    } catch (err) {
      logger.error(`Error disposing sync resources for plugin "${pluginId}"`, toLogError(err))
    }

    const cleanups = session.asyncCleanups.splice(0).reverse()
    for (const cleanup of cleanups) {
      await this.runAsyncCleanup(pluginId, cleanup)
    }
  }

  async activatePlugin(pluginId: string) {
    const record = this.plugins.get(pluginId)
    if (!record) throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    while (record.drainingPromise) await record.drainingPromise
    if (record.runtimeState === 'active' || record.runtimeState === 'activating') return this.getRuntime(pluginId)

    record.generation += 1
    const generation = record.generation
    const session: ActivationSession = {
      generation,
      store: new DisposableStore(),
      asyncCleanups: [],
      inFlightOperations: new Set(),
      lifetime: new AbortController(),
      disposed: false
    }
    record.activeSession = session
    record.runtimeState = 'activating'
    record.lastError = undefined

    try {
      const teardown = await record.module.setup?.(this.createPluginContext(record, session))
      if (
        session.disposed ||
        session.lifetime.signal.aborted ||
        record.activeSession !== session ||
        record.generation !== generation
      ) {
        if (typeof teardown === 'function') {
          await this.runAsyncCleanup(pluginId, teardown)
        }
        await this.disposeActivationSession(pluginId, session)
        return this.getRuntime(pluginId)
      }
      if (typeof teardown === 'function') {
        session.asyncCleanups.push(teardown)
      }
      record.runtimeState = 'active'
      this._onDidActivate.fire(pluginId)
    } catch (err) {
      if (
        session.disposed ||
        session.lifetime.signal.aborted ||
        record.activeSession !== session ||
        record.generation !== generation
      ) {
        logger.error(`Stale activation failed for plugin "${pluginId}"`, toLogError(err))
        await this.disposeActivationSession(pluginId, session)
        return this.getRuntime(pluginId)
      }
      record.lastError = err instanceof Error ? err.message : String(err)
      logger.error(`Failed to activate plugin "${pluginId}"`, toLogError(err))
      await this.deactivatePlugin(pluginId, 'faulted')
    }
    return this.getRuntime(pluginId)
  }

  async deactivatePlugin(
    pluginId: string,
    nextState: Extract<PluginRuntimeState, 'disposed' | 'faulted'> = 'disposed'
  ) {
    const record = this.plugins.get(pluginId)
    if (!record) throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)

    // Quiesce first: reject new dispatches via `draining`, abort in-flight RPCs
    // and tracked operations, then wait for tracked compensation before fencing handles.
    record.runtimeState = 'draining'
    const session = record.activeSession
    const ownsSession = session !== null && !session.lifetime.signal.aborted
    if (ownsSession) session.lifetime.abort()

    const priorDrain = record.drainingPromise
    let deactivateGeneration = record.generation
    const drainTask = (async () => {
      if (priorDrain) {
        await priorDrain.catch(() => {})
      }
      if (ownsSession && session) {
        if (session.inFlightOperations.size) await Promise.all(session.inFlightOperations)
        record.generation += 1
        deactivateGeneration = record.generation
        if (record.activeSession === session) {
          record.activeSession = null
        }
        await this.disposeActivationSession(pluginId, session)
      } else {
        if (!session && !priorDrain) {
          record.generation += 1
        }
        deactivateGeneration = record.generation
      }
    })()
    record.drainingPromise = drainTask

    try {
      await drainTask
    } finally {
      if (record.drainingPromise === drainTask) {
        record.drainingPromise = null
      }
    }

    if (record.activeSession === null && record.generation === deactivateGeneration) {
      record.runtimeState = nextState
    }
    return this.getRuntime(pluginId)
  }

  private createPluginContext(record: PluginRecord, session: ActivationSession): ServerPluginContext {
    const pluginId = record.module.id
    const generation = session.generation
    const pluginLogger = loggerService.withContext(`plugin:${pluginId}`)
    const isStale = () => session.disposed || record.activeSession !== session || record.generation !== generation
    const memoryCache = this.createMemoryCacheHandle(record, isStale)
    const persistCache = this.createPersistCacheHandle(pluginId, isStale)
    const cache = createPluginCache({ memoryCache, persistCache })

    return {
      pluginId,
      api: createServerPluginApi({
        pluginId,
        generation,
        lifetime: session.lifetime.signal,
        isStale
      }),
      version: record.version,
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
      memoryCache,
      persistCache,
      cache,
      storage: this.createStorageHandle(pluginId, isStale),
      secrets: this.createSecretsHandle(pluginId, isStale),
      paths: {
        cache: application.getPath('feature.plugins.cache', pluginId),
        data: application.getPath('feature.plugins.data', pluginId),
        userAssets: application.getPath('feature.plugins.user_assets', pluginId)
      },
      system: {
        shellEnv: async (signal) => {
          if (isStale()) {
            throw new PluginError(
              PluginErrorCode.UNAVAILABLE,
              `Plugin "${pluginId}" system handle is no longer active`,
              {
                outcome: 'not-dispatched'
              }
            )
          }
          return getShellEnv(signal)
        },
        findExecutable: async (name, signal) => {
          if (isStale()) {
            throw new PluginError(
              PluginErrorCode.UNAVAILABLE,
              `Plugin "${pluginId}" system handle is no longer active`,
              {
                outcome: 'not-dispatched'
              }
            )
          }
          return findExecutableInEnv(name, { signal })
        }
      },
      events: {
        emit: (event, payload, scope, options?: PluginEventEmitOptions) => {
          if (isStale()) return
          if (typeof event !== 'string') {
            if (!isDefinedPluginEvent(event) || event.pluginId !== pluginId) {
              const owner =
                typeof event === 'object' && event !== null && 'pluginId' in event
                  ? String((event as { pluginId?: unknown }).pluginId)
                  : 'unknown'
              throw new PluginError(
                PluginErrorCode.PERMISSION_DENIED,
                `Plugin "${pluginId}" cannot emit event owned by "${owner}"`,
                { outcome: 'not-dispatched' }
              )
            }
          }
          const eventName = typeof event === 'string' ? event : event.event
          const visibility = typeof event === 'string' ? 'private' : event.visibility
          const validatedPayload = typeof event === 'string' ? payload : validatePluginEventPayload(event, payload)
          const meta =
            options !== undefined || (typeof event !== 'string' && hasPluginEventSchema(event))
              ? createPluginEventMeta(options)
              : undefined
          application.get('IpcApiService').broadcast('plugin.event', {
            pluginId,
            event: eventName,
            visibility,
            payload: validatedPayload,
            ...(scope !== undefined ? { scope } : {}),
            ...meta
          })
        }
      },
      hooks: {
        tap: (token, handler) => {
          if (isStale()) return toDisposable(() => {})
          const declaration = record.module.hooks?.find((hook) => hook.id === token.id)
          if (!declaration)
            throw new PluginError(
              PluginErrorCode.PERMISSION_DENIED,
              `Plugin "${pluginId}" did not declare hook "${token.id}"`
            )
          const disposable = this.hooks.tap(pluginId, generation, token, handler, declaration.onError)
          return session.store.add(disposable)
        }
      },
      registerRpcRouter: (router) => {
        if (isStale()) return toDisposable(() => {})
        const registration = { router }
        session.rpc = registration
        return session.store.addCleanup(() => {
          if (session.rpc === registration) session.rpc = undefined
        })
      },
      registerProvider: <TProvider>(token: ProviderToken<TProvider>, provider: TProvider): Disposable => {
        if (isStale()) return toDisposable(() => {})
        const providerId = (provider as { id?: string }).id ?? pluginId
        const entryKey = `${pluginId}\0${providerId}`
        const bucket =
          this.providers.get(token.id) ?? new Map<string, { pluginId: string; providerId: string; provider: unknown }>()
        if (bucket.has(entryKey)) {
          throw new PluginError(
            PluginErrorCode.CONFLICT,
            `Provider "${token.id}:${pluginId}:${providerId}" is already registered`
          )
        }
        bucket.set(entryKey, { pluginId, providerId, provider })
        this.providers.set(token.id, bucket)
        return session.store.add(
          toDisposable(() => {
            const current = this.providers.get(token.id)
            if (current?.get(entryKey)?.provider === provider) {
              current.delete(entryKey)
            }
          })
        )
      },
      getProviders: <TProvider>(token: ProviderToken<TProvider>): readonly TProvider[] => {
        if (isStale()) return []
        return this.getProviders(token)
      },
      onDispose: (cleanup) => {
        if (isStale()) {
          void this.runAsyncCleanup(pluginId, cleanup)
          return toDisposable(() => {})
        }
        session.asyncCleanups.push(cleanup)
        return toDisposable(() => {
          const index = session.asyncCleanups.indexOf(cleanup)
          if (index >= 0) session.asyncCleanups.splice(index, 1)
        })
      }
    }
  }

  private createStorageHandle(pluginId: string, isStale: () => boolean): PluginStorageHandle {
    const validateKey = (key: string) => {
      if (key === PLUGIN_SETTINGS_KEY_PREFIX + COMMAND_REPLACEMENT_SETTING)
        throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Only the host can change command replacement consent')
      return key
    }
    // Runs synchronously with zero `await` between generation fence and SQLite Tx
    // so late in-flight calls cannot resurrect data after disable or clear_data.
    const runFenced = <T>(op: () => T): Promise<T> => {
      try {
        if (isStale()) {
          return Promise.reject(
            new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin "${pluginId}" storage handle is no longer active`, {
              outcome: 'not-dispatched'
            })
          )
        }
        return Promise.resolve(op())
      } catch (err) {
        return Promise.reject(err)
      }
    }

    return {
      kv: {
        get: <T = unknown>(key: string) => runFenced(() => pluginStorageService.getKv<T>(pluginId, key)),
        set: <T>(key: string, value: T) =>
          runFenced(() => pluginStorageService.setKv(pluginId, validateKey(key), value)),
        delete: (key: string) => runFenced(() => pluginStorageService.deleteKv(pluginId, validateKey(key))),
        list: (prefix?: string) => runFenced(() => pluginStorageService.listKv(pluginId, prefix))
      },
      entity: {
        get: <T = unknown>(entityType, entityId, namespace, key) =>
          runFenced(() => pluginStorageService.getEntity<T>(pluginId, entityType, entityId, namespace, key)),
        set: <T>(entityType, entityId, namespace, key, value: T) =>
          runFenced(() => pluginStorageService.setEntity(pluginId, entityType, entityId, namespace, key, value)),
        delete: (entityType, entityId, namespace, key) =>
          runFenced(() => pluginStorageService.deleteEntity(pluginId, entityType, entityId, namespace, key)),
        listByEntity: (entityType, entityId, namespace) =>
          runFenced(() => pluginStorageService.listByEntity(pluginId, entityType, entityId, namespace)),
        listByEntities: (entityType, entityIds, namespace, key) =>
          runFenced(() => pluginStorageService.listByEntities(pluginId, entityType, entityIds, namespace, key))
      },
      batch: (ops) =>
        runFenced(() => {
          for (const op of ops) if (op.op === 'setKv' || op.op === 'deleteKv') validateKey(op.key)
          return pluginStorageService.executeBatch(pluginId, ops)
        })
    }
  }

  private createSecretsHandle(pluginId: string, isStale: () => boolean): PluginSecretsHandle {
    const runFenced = <T>(op: () => T): Promise<T> => {
      try {
        if (isStale()) {
          return Promise.reject(
            new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin "${pluginId}" secrets handle is no longer active`, {
              outcome: 'not-dispatched'
            })
          )
        }
        return Promise.resolve(op())
      } catch (err) {
        return Promise.reject(err)
      }
    }

    return {
      get: (key) => runFenced(() => pluginStorageService.getSecret(pluginId, key)),
      set: (key, value) => runFenced(() => pluginStorageService.setSecret(pluginId, key, value)),
      delete: (key) => runFenced(() => pluginStorageService.deleteSecret(pluginId, key)),
      has: (key) => runFenced(() => pluginStorageService.hasSecret(pluginId, key)),
      listKeys: () => runFenced(() => pluginStorageService.listSecretKeys(pluginId))
    }
  }

  private createMemoryCacheHandle(record: PluginRecord, isStale: () => boolean): PluginCacheHandle {
    return {
      get: <T>(key: string): T | undefined => {
        const entry = record.memoryCache.get(key)
        if (!entry) return undefined
        if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
          record.memoryCache.delete(key)
          return undefined
        }
        return entry.value as T
      },
      set: (key, value, opts) => {
        if (isStale()) return
        if (record.memoryCache.size >= PLUGIN_MEMORY_CACHE_MAX_ENTRIES && !record.memoryCache.has(key)) {
          const oldest = record.memoryCache.keys().next().value
          if (oldest !== undefined) record.memoryCache.delete(oldest)
        }
        record.memoryCache.set(key, {
          value,
          ...(opts?.ttlMs !== undefined ? { expiresAt: Date.now() + opts.ttlMs } : {})
        })
      },
      delete: (key) => {
        if (isStale()) return
        record.memoryCache.delete(key)
      },
      clear: () => {
        if (isStale()) return
        record.memoryCache.clear()
      },
      deletePrefix: (prefix) => {
        if (isStale()) return
        for (const key of [...record.memoryCache.keys()]) {
          if (key.startsWith(prefix)) record.memoryCache.delete(key)
        }
      }
    }
  }

  private pluginPersistCacheFile(pluginId: string): string {
    return path.join(application.getPath('feature.plugins.cache', pluginId), PLUGIN_PERSIST_CACHE_FILE)
  }

  private ensurePersistCacheState(pluginId: string): PluginPersistCacheState {
    const existing = this.persistCacheStates.get(pluginId)
    if (existing) return existing
    const state: PluginPersistCacheState = { entries: new Map(), totalBytes: 0 }
    this.persistCacheStates.set(pluginId, state)
    this.loadPersistedPluginCache(pluginId, state)
    return state
  }

  private loadPersistedPluginCache(pluginId: string, state: PluginPersistCacheState): void {
    try {
      const file = this.pluginPersistCacheFile(pluginId)
      if (!fs.existsSync(file)) return
      if (fs.statSync(file).size > PLUGIN_PERSIST_CACHE_MAX_BYTES) {
        logger.warn(`Ignored oversized plugin persist cache file for "${pluginId}"`)
        return
      }
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [key, raw] of Object.entries(parsed)) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
        const record = raw as { value?: unknown; expiresAt?: unknown }
        if (!Object.prototype.hasOwnProperty.call(record, 'value')) continue
        const expiresAt =
          typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt) ? record.expiresAt : undefined
        if (expiresAt !== undefined && expiresAt <= Date.now()) continue
        const entry = { value: record.value, ...(expiresAt !== undefined ? { expiresAt } : {}) }
        const sizeBytes = getJsonByteLength(entry)
        if (sizeBytes === null) continue
        state.entries.set(key, { ...entry, sizeBytes })
        state.totalBytes += sizeBytes
      }
    } catch (error) {
      logger.warn(`Failed to load plugin persist cache for "${pluginId}"`, error as Error)
    }
  }

  private writePersistedPluginCache(pluginId: string, state: PluginPersistCacheState): void {
    const file = this.pluginPersistCacheFile(pluginId)
    try {
      if (state.entries.size === 0) {
        fs.rmSync(file, { force: true })
        return
      }
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const bucket: Record<string, { value: unknown; expiresAt?: number }> = {}
      for (const [key, entry] of state.entries) {
        bucket[key] = {
          value: entry.value,
          ...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {})
        }
      }
      const tempFile = `${file}.tmp`
      fs.writeFileSync(tempFile, JSON.stringify(bucket), 'utf8')
      fs.renameSync(tempFile, file)
    } catch (error) {
      logger.warn(`Failed to save plugin persist cache for "${pluginId}"`, error as Error)
    }
  }

  private createPersistCacheHandle(pluginId: string, isStale: () => boolean): PluginCacheHandle {
    return {
      get: <T>(key: string): T | undefined => {
        const state = this.ensurePersistCacheState(pluginId)
        const entry = state.entries.get(key)
        if (!entry) return undefined
        if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
          state.entries.delete(key)
          state.totalBytes -= entry.sizeBytes
          this.writePersistedPluginCache(pluginId, state)
          return undefined
        }
        return entry.value as T
      },
      set: (key, value, opts) => {
        if (isStale()) return
        const expiresAt = opts?.ttlMs !== undefined ? Date.now() + opts.ttlMs : undefined
        const serialized = { value, ...(expiresAt !== undefined ? { expiresAt } : {}) }
        const sizeBytes = getJsonByteLength(serialized)
        if (sizeBytes === null) {
          logger.warn(`Skipped non-serializable plugin persist cache write for "${pluginId}" key "${key}"`)
          return
        }
        const state = this.ensurePersistCacheState(pluginId)
        const existing = state.entries.get(key)
        const nextTotalBytes = state.totalBytes - (existing?.sizeBytes ?? 0) + sizeBytes
        if (nextTotalBytes > PLUGIN_PERSIST_CACHE_MAX_BYTES) {
          logger.warn(`Plugin persist cache for "${pluginId}" exceeded the 1 GiB limit`)
          return
        }
        if (existing) {
          state.entries.delete(key)
          state.totalBytes -= existing.sizeBytes
        }
        state.entries.set(key, { ...serialized, sizeBytes })
        state.totalBytes = nextTotalBytes
        this.writePersistedPluginCache(pluginId, state)
      },
      delete: (key) => {
        if (isStale()) return
        const state = this.ensurePersistCacheState(pluginId)
        const existing = state.entries.get(key)
        if (!existing) return
        state.entries.delete(key)
        state.totalBytes -= existing.sizeBytes
        this.writePersistedPluginCache(pluginId, state)
      },
      clear: () => {
        if (isStale()) return
        this.clearPersistedPluginCache(pluginId)
      },
      deletePrefix: (prefix) => {
        if (isStale()) return
        const state = this.ensurePersistCacheState(pluginId)
        let changed = false
        for (const key of [...state.entries.keys()]) {
          if (!key.startsWith(prefix)) continue
          const entry = state.entries.get(key)
          state.entries.delete(key)
          if (entry) state.totalBytes -= entry.sizeBytes
          changed = true
        }
        if (changed) this.writePersistedPluginCache(pluginId, state)
      }
    }
  }

  broadcastStorageCleared(event: PluginStorageClearedEvent): void {
    application.get('IpcApiService').broadcast('plugin.storage_cleared', event)
  }

  private resolveMaybeRealpath(targetPath: string): string {
    try {
      return fs.realpathSync(targetPath)
    } catch {
      return path.resolve(targetPath)
    }
  }

  private purgePluginDirectory(
    pathKey: 'feature.plugins.cache' | 'feature.plugins.data',
    pluginId: string,
    protectedPaths: readonly string[] = []
  ): void {
    if (!pluginId || pluginId.includes('..') || pluginId.includes('/') || pluginId.includes('\\')) return
    const root = path.resolve(application.getPath(pathKey))
    const target = path.resolve(application.getPath(pathKey, pluginId))
    if (target === root || !target.startsWith(`${root}${path.sep}`)) return
    if (!fs.existsSync(target)) return

    const resolvedTarget = this.resolveMaybeRealpath(target)
    const relevantProtected = protectedPaths
      .map((item) => this.resolveMaybeRealpath(item))
      .filter((item) => item === resolvedTarget || item.startsWith(`${resolvedTarget}${path.sep}`))

    const pruneDirectory = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const entryPath = path.join(dir, entry.name)
        const resolvedEntry = this.resolveMaybeRealpath(entryPath)
        const isProtectedOrInside = relevantProtected.some(
          (protectedPath) => resolvedEntry === protectedPath || resolvedEntry.startsWith(`${protectedPath}${path.sep}`)
        )
        if (isProtectedOrInside) continue
        const isAncestorOfProtected = relevantProtected.some((protectedPath) =>
          protectedPath.startsWith(`${resolvedEntry}${path.sep}`)
        )
        if (isAncestorOfProtected && entry.isDirectory()) {
          pruneDirectory(entryPath)
          continue
        }
        fs.rmSync(entryPath, { recursive: true, force: true })
      }
    }

    try {
      if (relevantProtected.length > 0) {
        pruneDirectory(target)
      } else {
        fs.rmSync(target, { recursive: true, force: true })
      }
    } catch (err) {
      const error = toLogError(err)
      logger.warn(`Failed to purge plugin directory "${target}" for "${pluginId}"`, error)
      throw new IpcError(IpcErrorCode.INTERNAL, `Failed to clear plugin directory "${target}": ${error.message}`)
    }
  }

  private clearPersistedPluginCache(pluginId: string): void {
    this.persistCacheStates.delete(pluginId)
    try {
      fs.rmSync(this.pluginPersistCacheFile(pluginId), { force: true })
    } catch (error) {
      logger.warn(`Failed to clear plugin persist cache for "${pluginId}"`, error as Error)
    }
  }

  purgePluginStorage(pluginId: string, includeSecrets: boolean): number {
    pluginStorageService.purgeForPlugin(pluginId, { includeSecrets })
    return this.invalidatePluginSettings(pluginId)
  }

  invalidatePluginSettings(pluginId: string): number {
    const generation = this.getSettingsGeneration(pluginId) + 1
    this.settingsGenerations.set(pluginId, generation)
    return generation
  }

  private getSettingsGeneration(pluginId: string): number {
    return this.settingsGenerations.get(pluginId) ?? 0
  }

  getPluginSettings(pluginId: string): { generation: number; values: Record<string, unknown> } {
    const entries = pluginStorageService.listKv(pluginId, PLUGIN_SETTINGS_KEY_PREFIX)
    const result: Record<string, unknown> = {}
    for (const entry of entries) {
      const fieldKey = entry.key.slice(PLUGIN_SETTINGS_KEY_PREFIX.length)
      if (!isValidPluginSettingKey(fieldKey)) continue
      Object.defineProperty(result, fieldKey, {
        value: entry.record.value,
        enumerable: true,
        writable: true,
        configurable: true
      })
    }
    return { generation: this.getSettingsGeneration(pluginId), values: result }
  }

  setPluginSetting(pluginId: string, key: string, value: unknown, generation: number): void {
    if (generation !== this.getSettingsGeneration(pluginId)) return
    assertValidPluginSettingKey(key)
    pluginStorageService.setKv(pluginId, `${PLUGIN_SETTINGS_KEY_PREFIX}${key}`, value)
    if (key === COMMAND_REPLACEMENT_SETTING)
      application.get('IpcApiService').broadcast('plugin.replacement_changed', { pluginId, enabled: value === true })
  }
}
