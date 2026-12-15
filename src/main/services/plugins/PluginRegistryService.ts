import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { application } from '@application'
import {
  assertValidPluginId,
  assertValidPluginSettingKey,
  type Disposable,
  DisposableStore,
  isValidPluginSettingKey,
  PLUGIN_SETTINGS_KEY_PREFIX,
  COMMAND_REPLACEMENT_SETTING,
  type PluginDescriptorSummary,
  PluginError,
  PluginErrorCode,
  type PluginInstallState,
  type PluginRpcCallRequest,
  type PluginRpcCallResponse,
  type PluginRuntimeState,
  toDisposable
} from '@cherrystudio/plugin-sdk'
import {
  type CallContext,
  HookRegistry,
  isDefinedServerPlugin,
  type PluginCacheHandle,
  PluginRpcRouterRegistry,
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
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'

import { getBuiltinServerPlugins } from './registerBuiltinPlugins'

const logger = loggerService.withContext('PluginRegistryService')

function toLogError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

const MAX_PLUGIN_CACHE_ENTRIES = 500

interface MemoryCacheEntry {
  value: unknown
  expiresAt?: number
}

interface TrackedPluginOperation {
  readonly controller: AbortController
  readonly done: Promise<void>
}

interface ActivationSession {
  readonly generation: number
  readonly store: DisposableStore
  readonly asyncCleanups: Array<() => void | Promise<void>>
  readonly inFlightOperations: Set<TrackedPluginOperation>
  draining: boolean
  disposed: boolean
}

interface PluginRecord {
  readonly module: ServerPluginModule
  readonly version: string
  readonly builtin: boolean
  installState: PluginInstallState
  runtimeState: PluginRuntimeState
  generation: number
  lastError?: string
  activeSession: ActivationSession | null
  drainingPromise: Promise<void> | null
  readonly memoryCache: Map<string, MemoryCacheEntry>
}

interface ActiveRpcCall {
  readonly pluginId: string
  readonly controller: AbortController
}

/**
 * Owns server-side plugin registration, lifecycle state transitions, monotonic
 * `generation` fencing, domain Hook Tokens, provider lookup, and oRPC dispatch.
 */
@Injectable('PluginRegistryService')
@ServicePhase(Phase.WhenReady)
export class PluginRegistryService extends BaseService {
  private readonly plugins = new Map<string, PluginRecord>()
  private readonly _onDidActivate = new Emitter<string>()
  readonly onDidActivate = this._onDidActivate.event
  private readonly hooks = new HookRegistry()
  private readonly rpcRouters = new PluginRpcRouterRegistry()
  private readonly providers = new Map<
    string,
    Map<string, { pluginId: string; providerId: string; provider: unknown }>
  >()
  private readonly activeCalls = new Map<string, ActiveRpcCall>()
  private readonly clearDataLocks = new Map<string, Promise<void>>()
  private readonly protectedDataPathProviders = new Set<(pluginId: string) => readonly string[]>()

  protected async onReady(): Promise<void> {
    const disabledIds = this.readDisabledPluginIds()
    for (const mod of getBuiltinServerPlugins()) {
      await this.registerPlugin(mod, { builtin: true, enabled: !disabledIds.has(mod.id) })
    }
  }

  protected async onDestroy(): Promise<void> {
    this._onDidActivate.dispose()
    for (const call of this.activeCalls.values()) {
      call.controller.abort()
    }
    this.activeCalls.clear()
    for (const pluginId of [...this.plugins.keys()]) {
      await this.deactivatePlugin(pluginId, 'disposed')
    }
  }

  getHooks(): HookRegistry {
    return this.hooks
  }

  makeHookContext(pluginId: string, generation: number, signal?: AbortSignal): CallContext {
    return {
      signal: signal ?? new AbortController().signal,
      pluginId,
      generation,
      requestId: randomUUID()
    }
  }

  async registerPlugin(
    mod: ServerPluginModule,
    options?: { readonly builtin?: boolean; readonly enabled?: boolean }
  ): Promise<PluginDescriptorSummary> {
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
    const enabled = options?.enabled !== false
    const record: PluginRecord = {
      module: mod,
      version: mod.version ?? '0.0.1',
      builtin: options?.builtin ?? false,
      installState: enabled ? 'installed-enabled' : 'installed-disabled',
      runtimeState: 'dormant',
      generation: 0,
      activeSession: null,
      drainingPromise: null,
      memoryCache: new Map()
    }
    this.plugins.set(mod.id, record)
    if (enabled) {
      await this.activatePlugin(mod.id)
    }
    return this.toSummary(record)
  }

  async enablePlugin(pluginId: string): Promise<PluginDescriptorSummary> {
    const record = this.plugins.get(pluginId)
    if (!record) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    }
    await this.setPluginDisabled(pluginId, false)
    record.installState = 'installed-enabled'
    while (this.clearDataLocks.has(pluginId) || record.drainingPromise !== null) {
      await (this.clearDataLocks.get(pluginId) ?? record.drainingPromise)?.catch(() => {})
    }
    if (record.installState === 'installed-enabled' && record.runtimeState !== 'active') {
      await this.activatePlugin(pluginId)
    }
    const summary = this.toSummary(record)
    this.broadcastStateChanged(summary)
    return summary
  }

  async disablePlugin(pluginId: string): Promise<PluginDescriptorSummary> {
    const record = this.plugins.get(pluginId)
    if (!record) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    }
    await this.setPluginDisabled(pluginId, true)
    record.installState = 'installed-disabled'
    await this.deactivatePlugin(pluginId, 'disposed')
    const summary = this.toSummary(record)
    this.broadcastStateChanged(summary)
    return summary
  }

  clearPluginCache(pluginId: string): void {
    const record = this.plugins.get(pluginId)
    if (!record) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    }
    record.memoryCache.clear()
    this.clearPersistedPluginCache(pluginId)
    this.purgePluginDirectory('feature.plugins.cache', pluginId)
    this.broadcastStorageCleared(pluginId, 'cache')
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

  private async withClearDataLock<T>(pluginId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.clearDataLocks.get(pluginId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.catch(() => {}).then(() => current)
    this.clearDataLocks.set(pluginId, tail)
    await previous.catch(() => {})
    try {
      return await task()
    } finally {
      release()
      if (this.clearDataLocks.get(pluginId) === tail) {
        this.clearDataLocks.delete(pluginId)
      }
    }
  }

  /**
   * Purge caches, private plugin files, and durable SQLite storage (`plugin_kv`,
   * `plugin_entity_state`) for `pluginId`. Preserves `plugin_secret` unless
   * `includeSecrets: true` is set, respects any host-registered protected paths,
   * and never touches `feature.plugins.user_assets`. Quiesces active/draining
   * plugins and serializes concurrent Clear Data calls per `pluginId`.
   */
  async clearPluginData(pluginId: string, options?: { readonly includeSecrets?: boolean }): Promise<void> {
    const record = this.plugins.get(pluginId)
    if (!record) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    }
    await this.withClearDataLock(pluginId, async () => {
      const wasEnabled = record.installState === 'installed-enabled'
      if (
        record.runtimeState === 'active' ||
        record.runtimeState === 'activating' ||
        record.runtimeState === 'draining' ||
        record.activeSession !== null ||
        record.drainingPromise !== null
      ) {
        await this.deactivatePlugin(pluginId, 'disposed')
      } else {
        // Bump generation synchronously before purging so stale handles cannot write back.
        record.generation += 1
      }
      const dirErrors: Error[] = []
      try {
        const protectedDataPaths = this.getProtectedDataPaths(pluginId)
        record.memoryCache.clear()
        this.clearPersistedPluginCache(pluginId)
        pluginStorageService.purgeForPlugin(pluginId, { includeSecrets: options?.includeSecrets === true })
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
        this.broadcastStorageCleared(pluginId, 'data')
        if (dirErrors.length > 0) {
          throw new IpcError(
            IpcErrorCode.INTERNAL,
            `Plugin database storage was cleared; failed to clear plugin directory: ${dirErrors.map((err) => err.message).join('; ')}`
          )
        }
      } finally {
        if (wasEnabled && record.installState === 'installed-enabled') {
          await this.activatePlugin(pluginId)
        }
      }
    })
  }

  listPlugins(): PluginDescriptorSummary[] {
    return [...this.plugins.values()].map((record) => this.toSummary(record))
  }

  hasPlugin(pluginId: string): boolean {
    return this.plugins.has(pluginId)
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

  /** Call context for a host-initiated call into a plugin's current generation. */
  makeCallContext(pluginId: string, signal?: AbortSignal): CallContext {
    const record = this.plugins.get(pluginId)
    if (!record) throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    return this.makeHookContext(pluginId, record.generation, signal)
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
    if (
      !record ||
      !session ||
      session.disposed ||
      session.draining ||
      record.installState !== 'installed-enabled' ||
      record.runtimeState !== 'active'
    ) {
      throw new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin "${pluginId}" is not active`, {
        outcome: 'not-dispatched'
      })
    }

    const opController = new AbortController()
    const onCallerAbort = () => opController.abort(signal?.reason)
    if (signal) {
      if (signal.aborted) opController.abort(signal.reason)
      else signal.addEventListener('abort', onCallerAbort, { once: true })
    }

    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    const operation: TrackedPluginOperation = { controller: opController, done }
    session.inFlightOperations.add(operation)

    const ctx = this.makeHookContext(pluginId, session.generation, opController.signal)
    try {
      return await task(ctx)
    } finally {
      signal?.removeEventListener('abort', onCallerAbort)
      session.inFlightOperations.delete(operation)
      resolveDone()
    }
  }

  getProviders<TProvider>(token: ProviderToken<TProvider>): readonly TProvider[] {
    const bucket = this.providers.get(token.id)
    if (!bucket) return []
    return [...bucket.values()].map((entry) => entry.provider as TProvider)
  }

  async invokeRpc(req: PluginRpcCallRequest): Promise<PluginRpcCallResponse> {
    const record = this.plugins.get(req.pluginId)
    if (!record || record.installState !== 'installed-enabled' || record.runtimeState !== 'active') {
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin "${req.pluginId}" is not active`, {
          outcome: 'not-dispatched'
        }).toJSON()
      }
    }

    const callId = req.callId ?? randomUUID()
    const controller = new AbortController()
    this.activeCalls.set(callId, { pluginId: req.pluginId, controller })

    const context: CallContext = {
      signal: controller.signal,
      pluginId: req.pluginId,
      generation: record.generation,
      requestId: callId
    }

    try {
      return await this.rpcRouters.invoke(req.pluginId, req.path, req.input, context)
    } finally {
      this.activeCalls.delete(callId)
    }
  }

  cancelRpc(callId: string): boolean {
    const active = this.activeCalls.get(callId)
    if (!active) return false
    active.controller.abort()
    this.activeCalls.delete(callId)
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

  private async activatePlugin(pluginId: string): Promise<void> {
    const record = this.plugins.get(pluginId)
    if (!record || record.runtimeState === 'active' || record.runtimeState === 'activating') return

    record.generation += 1
    const generation = record.generation
    const session: ActivationSession = {
      generation,
      store: new DisposableStore(),
      asyncCleanups: [],
      inFlightOperations: new Set(),
      draining: false,
      disposed: false
    }
    record.activeSession = session
    record.runtimeState = 'activating'
    record.lastError = undefined

    if (!record.module.setup) {
      if (record.activeSession === session && record.installState === 'installed-enabled') {
        record.runtimeState = 'active'
        this._onDidActivate.fire(pluginId)
      }
      return
    }

    const ctx = this.createPluginContext(record, session)

    try {
      const teardown = await record.module.setup(ctx)
      if (
        session.disposed ||
        session.draining ||
        record.activeSession !== session ||
        record.generation !== generation
      ) {
        if (typeof teardown === 'function') {
          await this.runAsyncCleanup(pluginId, teardown)
        }
        await this.disposeActivationSession(pluginId, session)
        return
      }
      if (typeof teardown === 'function') {
        session.asyncCleanups.push(teardown)
      }
      if (record.installState === 'installed-enabled') {
        record.runtimeState = 'active'
        this._onDidActivate.fire(pluginId)
      }
    } catch (err) {
      if (
        session.disposed ||
        session.draining ||
        record.activeSession !== session ||
        record.generation !== generation
      ) {
        logger.error(`Stale activation failed for plugin "${pluginId}"`, toLogError(err))
        await this.disposeActivationSession(pluginId, session)
        return
      }
      record.lastError = err instanceof Error ? err.message : String(err)
      logger.error(`Failed to activate plugin "${pluginId}"`, toLogError(err))
      await this.deactivatePlugin(pluginId, 'faulted')
    }
  }

  private async deactivatePlugin(
    pluginId: string,
    nextState: Extract<PluginRuntimeState, 'disposed' | 'faulted'>
  ): Promise<void> {
    const record = this.plugins.get(pluginId)
    if (!record) return

    // Quiesce first: reject new dispatches via `draining`, abort in-flight RPCs
    // and tracked operations, then wait for tracked compensation before fencing handles.
    for (const [callId, active] of this.activeCalls.entries()) {
      if (active.pluginId === pluginId) {
        active.controller.abort()
        this.activeCalls.delete(callId)
      }
    }

    const session = record.activeSession
    const ownsSession = session !== null && !session.draining
    if (ownsSession) {
      session.draining = true
      for (const op of session.inFlightOperations) {
        op.controller.abort()
      }
    }
    record.runtimeState = 'draining'

    const priorDrain = record.drainingPromise
    let deactivateGeneration = record.generation
    const drainTask = (async () => {
      if (priorDrain) {
        await priorDrain.catch(() => {})
      }
      if (ownsSession && session) {
        while (session.inFlightOperations.size > 0) {
          await Promise.allSettled([...session.inFlightOperations].map((op) => op.done))
        }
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
  }

  private createPluginContext(record: PluginRecord, session: ActivationSession): ServerPluginContext {
    const pluginId = record.module.id
    const generation = session.generation
    const pluginLogger = loggerService.withContext(`plugin:${pluginId}`)
    const isStale = () => session.disposed || record.activeSession !== session || record.generation !== generation

    return {
      pluginId,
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
      memoryCache: this.createMemoryCacheHandle(record, isStale),
      persistCache: this.createPersistCacheHandle(pluginId, isStale),
      storage: this.createStorageHandle(pluginId, isStale),
      secrets: this.createSecretsHandle(pluginId, isStale),
      paths: {
        cache: application.getPath('feature.plugins.cache', pluginId),
        data: application.getPath('feature.plugins.data', pluginId),
        userAssets: application.getPath('feature.plugins.user_assets', pluginId),
        home: application.getPath('cherry.home')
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
        emit: (event, payload, scope) => {
          if (isStale()) return
          application.get('IpcApiService').broadcast('plugin.event', {
            pluginId,
            event,
            payload,
            ...(scope !== undefined ? { scope } : {})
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
        const disposable = this.rpcRouters.register(pluginId, generation, router)
        return session.store.add(disposable)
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
        if (record.memoryCache.size >= MAX_PLUGIN_CACHE_ENTRIES && !record.memoryCache.has(key)) {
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
      }
    }
  }

  private createPersistCacheHandle(pluginId: string, isStale: () => boolean): PluginCacheHandle {
    const readBucket = (): Record<string, MemoryCacheEntry> => {
      const all = application.get('CacheService').getPersist('plugin.persist_cache')
      return { ...all?.[pluginId] }
    }

    const writeBucket = (bucket: Record<string, MemoryCacheEntry>): void => {
      const cacheService = application.get('CacheService')
      const all = { ...cacheService.getPersist('plugin.persist_cache') }
      all[pluginId] = bucket
      cacheService.setPersist('plugin.persist_cache', all)
    }

    return {
      get: <T>(key: string): T | undefined => {
        const bucket = readBucket()
        const entry = bucket[key]
        if (!entry) return undefined
        if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
          delete bucket[key]
          writeBucket(bucket)
          return undefined
        }
        return entry.value as T
      },
      set: (key, value, opts) => {
        if (isStale()) return
        const bucket = readBucket()
        const keys = Object.keys(bucket)
        if (keys.length >= MAX_PLUGIN_CACHE_ENTRIES && !(key in bucket)) {
          delete bucket[keys[0]]
        }
        bucket[key] = {
          value,
          ...(opts?.ttlMs !== undefined ? { expiresAt: Date.now() + opts.ttlMs } : {})
        }
        writeBucket(bucket)
      },
      delete: (key) => {
        if (isStale()) return
        const bucket = readBucket()
        if (!(key in bucket)) return
        delete bucket[key]
        writeBucket(bucket)
      },
      clear: () => {
        if (isStale()) return
        this.clearPersistedPluginCache(pluginId)
      }
    }
  }

  private readDisabledPluginIds(): Set<string> {
    try {
      const ids = application.get('PreferenceService').get('feature.plugins.disabled_ids')
      return new Set(Array.isArray(ids) ? ids : [])
    } catch {
      return new Set()
    }
  }

  private async setPluginDisabled(pluginId: string, disabled: boolean): Promise<void> {
    const prefService = application.get('PreferenceService')
    const current = new Set(prefService.get('feature.plugins.disabled_ids') ?? [])
    const changed = disabled ? !current.has(pluginId) : current.has(pluginId)
    if (!changed) return
    if (disabled) current.add(pluginId)
    else current.delete(pluginId)
    await prefService.set('feature.plugins.disabled_ids', [...current].sort())
  }

  private broadcastStateChanged(summary: PluginDescriptorSummary): void {
    application.get('IpcApiService').broadcast('plugin.state_changed', summary)
  }

  private broadcastStorageCleared(pluginId: string, scope: 'cache' | 'data'): void {
    application.get('IpcApiService').broadcast('plugin.storage_cleared', { pluginId, scope })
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
    const cacheService = application.get('CacheService')
    const all = { ...cacheService.getPersist('plugin.persist_cache') }
    if (!(pluginId in all)) return
    delete all[pluginId]
    cacheService.setPersist('plugin.persist_cache', all)
  }

  private assertEnabled(pluginId: string) {
    if (this.plugins.get(pluginId)?.installState !== 'installed-enabled')
      throw new PluginError(PluginErrorCode.UNAVAILABLE)
  }

  readAtom(pluginId: string, key: string): unknown {
    this.assertEnabled(pluginId)
    return pluginStorageService.getKv(pluginId, 'atom.' + key)?.value
  }

  writeAtom(pluginId: string, key: string, value: unknown): void {
    this.assertEnabled(pluginId)
    pluginStorageService.setKv(pluginId, 'atom.' + key, value)
  }

  getPluginSettings(pluginId: string): Record<string, unknown> {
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
    return result
  }

  setPluginSetting(pluginId: string, key: string, value: unknown): void {
    assertValidPluginSettingKey(key)
    pluginStorageService.setKv(pluginId, `${PLUGIN_SETTINGS_KEY_PREFIX}${key}`, value)
    if (key === COMMAND_REPLACEMENT_SETTING)
      application.get('IpcApiService').broadcast('plugin.replacement_changed', { pluginId, enabled: value === true })
  }

  private toSummary(record: PluginRecord): PluginDescriptorSummary {
    return {
      id: record.module.id,
      version: record.version,
      builtin: record.builtin,
      installState: record.installState,
      runtimeState: record.runtimeState,
      generation: record.generation,
      ...(record.lastError !== undefined ? { lastError: record.lastError } : {})
    }
  }
}
