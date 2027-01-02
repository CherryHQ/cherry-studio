import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { application } from '@application'
import {
  assertPluginValueCloneable,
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
  isDefinedServerPlugin,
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
import { parsePluginIdFromUiSharedCacheKey, pluginUiSharedCachePrefix } from '@shared/data/cache/pluginCacheKey'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import type { PluginStorageClearedEvent } from '@shared/ipc/schemas/plugin'
import type { EventPayload, WindowId } from '@shared/ipc/types'
import {
  type SurfaceBadgePresentation,
  surfaceBadgePresentation,
  type SurfaceWorkers
} from '@shared/utils/pluginSurfaces'

import { HookRegistry } from './HookRegistry'
import { createHostApiDispatcher } from './host/hostApi'
import type { HostApiIpcCaller, HostApiIpcRequest, ResolvedPluginCaller } from './host/ipcTransport'
import type { HostApiCallResponse } from './host/runtime'
import { HostedMcpServer } from './HostedMcpServer'
import { createPluginQueries, createServerCache } from './pluginCache'
import { createPluginModel } from './pluginModel'
import { pluginPaths } from './pluginPaths'
import { PLUGIN_PERSIST_CACHE_FILE, PluginPersistCacheStore } from './pluginPersistCache'
import { createServerPluginApi } from './serverPluginApi'
import { SurfacePublication } from './SurfacePublication'

const logger = loggerService.withContext('PluginRegistryService')
const surfaceBadgeTtl = 24 * 60 * 60_000
const surfaceBadgeRenewalInterval = 60 * 60_000
type StoredSurfaceBadge = { badge: SurfaceBadgePresentation; expiresAt: number }

function toLogError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

interface ActivationSession {
  readonly query: ServerPluginContext['query']
  clearMemory?(): void
  readonly generation: number
  readonly store: DisposableStore
  readonly asyncCleanups: Array<() => void | Promise<void>>
  readonly inFlightOperations: Set<Promise<void>>
  readonly lifetime: AbortController
  readonly mcp: Map<string, HostedMcpServer>
  setupComplete?: boolean
  registrationError?: Error
  rpc?: { router: AnyRouter }
  surfaces?: SurfacePublication
  disposed: boolean
}

interface RegistrationAccess {
  readonly displayName?: string
  allows(operation: string): boolean
  hook(id: string): 'allowed' | 'denied' | 'undeclared'
}

function beginOperation(session: ActivationSession) {
  const done = Promise.withResolvers<void>()
  session.inFlightOperations.add(done.promise)
  return () => {
    session.inFlightOperations.delete(done.promise)
    done.resolve()
  }
}

interface PluginRecord {
  access?: RegistrationAccess
  staged: boolean
  pageHtml?: string
  workers?: SurfaceWorkers
  failedCleanups?: ActivationSession['asyncCleanups']
  retrySetupCleanup?: () => Promise<void>
  readonly module: ServerPluginModule
  readonly version: string
  runtimeState: PluginRuntimeState
  generation: number
  lastError?: string
  activeSession: ActivationSession | null
  drainingPromise: Promise<void> | null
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
  private readonly hooks = new HookRegistry((id, generation, hookId) => {
    const record = this.plugins.get(id)
    if (
      record?.runtimeState === 'active' &&
      record.generation === generation &&
      (!record.access || record.access.hook(hookId) === 'allowed')
    )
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
  private readonly cacheEpochs = new Map<string, number>()
  private readonly bootId = randomUUID()
  private readonly persistCacheStore = new PluginPersistCacheStore((pluginId) =>
    path.join(application.getPath('feature.plugins.cache', pluginId), PLUGIN_PERSIST_CACHE_FILE)
  )
  private readonly surfaceBadgeStore = new PluginPersistCacheStore(
    (pluginId) => path.join(application.getPath('feature.plugins.cache', pluginId), 'surface-badges.json'),
    2 * 1024 * 1024
  )
  private readonly protectedDataPathProviders = new Set<(pluginId: string) => readonly string[]>()
  private readonly sharedCacheWriteValidator = (key: string, value: unknown): boolean => {
    const pluginId = parsePluginIdFromUiSharedCacheKey(key)
    if (!pluginId || value === undefined) return true
    if (typeof value !== 'object' || value === null || !('cacheEpoch' in value)) return false
    const incomingEpoch = (value as { readonly cacheEpoch?: unknown }).cacheEpoch
    if (typeof incomingEpoch !== 'number' || !Number.isInteger(incomingEpoch)) return false
    return incomingEpoch === this.getPluginCacheEpoch(pluginId)
  }

  private ensureSharedCacheWriteFence(): void {
    try {
      const cacheService = application.get('CacheService') as
        | { setSharedWriteValidator?: (validator?: (key: string, value: unknown) => boolean) => void }
        | undefined
      cacheService?.setSharedWriteValidator?.(this.sharedCacheWriteValidator)
    } catch {
      // CacheService may not be registered in minimal unit test containers.
    }
  }

  protected override onInit(): void {
    this.ensureSharedCacheWriteFence()
  }

  protected async onDestroy(): Promise<void> {
    try {
      const cacheService = application.get('CacheService') as
        | { setSharedWriteValidator?: (validator?: (key: string, value: unknown) => boolean) => void }
        | undefined
      cacheService?.setSharedWriteValidator?.(undefined)
    } catch {
      // Ignore missing CacheService in minimal test containers.
    }
    this._onDidActivate.dispose()
    this.hostApiDispatcher.dispose()
    for (const call of this.activeCalls.values()) call.abort()
    this.activeCalls.clear()
    for (const pluginId of [...this.plugins.keys()]) {
      await this.runAsyncCleanup(pluginId, async () => {
        await this.deactivatePlugin(pluginId, 'disposed')
      })
    }
    this.cacheEpochs.clear()
    this.persistCacheStore.clearAllMemoryMirrors()
    this.surfaceBadgeStore.clearAllMemoryMirrors()
  }

  async registerPlugin(mod: ServerPluginModule, { activate = true } = {}) {
    this.reserve(mod)
    return activate ? this.activatePlugin(mod.id) : this.getRuntime(mod.id)
  }

  private reserve(mod: ServerPluginModule) {
    assertValidPluginId(mod.id)
    if (!isDefinedServerPlugin(mod) || (mod.setup && mod.execution !== 'trusted-worker')) {
      throw new PluginError(PluginErrorCode.PERMISSION_DENIED, `Invalid server execution declaration for "${mod.id}"`)
    }
    if (this.plugins.has(mod.id)) {
      throw new PluginError(PluginErrorCode.CONFLICT, `Plugin "${mod.id}" is already registered`)
    }
    const record: PluginRecord = {
      staged: false,
      module: mod,
      version: mod.version ?? '0.0.1',
      runtimeState: 'dormant',
      generation: 0,
      activeSession: null,
      drainingPromise: null
    }
    this.plugins.set(mod.id, record)
    return record
  }

  // Failed setup can leave cleanup work before the activation owner receives a handle.
  retrySetupCleanup(pluginId: string) {
    return this.plugins.get(pluginId)?.retrySetupCleanup?.()
  }

  /** Register privately until the manager commits the verified installation. */
  async preparePlugin(
    mod: ServerPluginModule,
    generation: number,
    signal: AbortSignal,
    pageHtml?: string,
    workers?: SurfaceWorkers,
    access?: RegistrationAccess
  ) {
    signal.throwIfAborted()
    const retry = this.retrySetupCleanup(mod.id)
    if (retry) {
      await retry
      signal.throwIfAborted()
    }
    const record = this.reserve(mod)
    const id = mod.id
    record.staged = true
    record.access = access
    record.pageHtml = pageHtml
    record.workers = workers
    record.failedCleanups = []
    record.generation = generation - 1
    const dispose = async () => {
      if (this.plugins.get(id) !== record) return
      record.staged = true
      await this.deactivatePlugin(id)
      if (this.plugins.get(id) === record) this.plugins.delete(id)
    }
    // Setup may be waiting for its own onDispose callback to cancel an operation.
    const cancel = () => {
      void this.deactivatePlugin(id).catch((error) => logger.error('Plugin cancellation failed', toLogError(error)))
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const state = await this.activatePlugin(id)
      signal.throwIfAborted()
      if (state.runtimeState !== 'activating') throw new Error(state.lastError ?? 'Preparation interrupted')
      const assertReady = () => {
        const session = record.activeSession
        if (
          this.plugins.get(id) !== record ||
          record.runtimeState !== 'activating' ||
          record.generation !== generation ||
          !session
        )
          throw new Error('Stale server registration')
        // Setup can catch a registration error. Do not publish the rest of an incomplete activation.
        if (session.registrationError) throw session.registrationError
        if ([...session.mcp.values()].some((entry) => entry.signal.aborted)) throw new Error('Invalid MCP registration')
        if (workers && !session.surfaces) throw new Error('Missing Worker contribution')
        if (session.surfaces?.declaration.versionControl && !session.rpc)
          throw new Error('Missing version control RPC router')
        return session
      }
      // The package can release its router while the manager commits the installation.
      const prepared = assertReady()
      return {
        mcpKeys: [...prepared.mcp.keys()],
        switchState: (): 'busy' | 'restart' | 'live' => {
          const session = record.activeSession
          if (!session || record.runtimeState !== 'active' || this.plugins.get(id) !== record) return 'restart'
          // Host domains can retain a raw provider outside a tracked operation.
          for (const bucket of this.providers.values())
            for (const entry of bucket.values()) if (entry.pluginId === id) return 'restart'
          return session.inFlightOperations.size || session.surfaces?.hasPages ? 'busy' : 'live'
        },
        publish: (ids: ReadonlyMap<string, string>) => {
          signal.throwIfAborted()
          const session = assertReady()
          for (const [key, entry] of session.mcp) {
            const serverId = ids.get(key)
            if (!serverId) throw new Error('Missing hosted MCP component')
            entry.publish(serverId)
          }
          record.staged = false
          this.publishActivation(record)
        },
        dispose
      }
    } catch (error) {
      // Setup failed before the caller received a disposal handle. Keep it until cleanup succeeds.
      record.retrySetupCleanup = dispose
      await dispose()
      throw error
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  private publishActivation(record: PluginRecord) {
    record.runtimeState = 'active'
    this._onDidActivate.fire(record.module.id)
  }

  getHostedMcpServer(pluginId: string, serverId: string) {
    const record = this.plugins.get(pluginId)
    if (!record || record.staged || record.runtimeState !== 'active') return
    for (const entry of record.activeSession?.mcp.values() ?? []) if (entry.owns(serverId)) return entry
    return undefined
  }

  getSurfaces(pluginId: string, generation: number) {
    const record = this.plugins.get(pluginId)
    const session = record?.activeSession
    if (
      record?.staged ||
      record?.runtimeState !== 'active' ||
      session?.generation !== generation ||
      session.disposed ||
      session.lifetime.signal.aborted
    )
      return
    return session.surfaces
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

  getPluginCacheEpoch(pluginId: string): number {
    return this.cacheEpochs.get(pluginId) ?? 0
  }

  getClearToken(pluginId: string): { readonly bootId: string; readonly cacheEpoch: number } {
    return { bootId: this.bootId, cacheEpoch: this.getPluginCacheEpoch(pluginId) }
  }

  bumpPluginCacheEpoch(pluginId: string): number {
    const next = (this.cacheEpochs.get(pluginId) ?? 0) + 1
    this.cacheEpochs.set(pluginId, next)
    return next
  }

  /** Clears disposable memory/persisted/shared caches and advances the out-of-band cacheEpoch barrier. */
  clearPluginCacheStorage(pluginId: string): number {
    this.ensureSharedCacheWriteFence()
    const epoch = this.bumpPluginCacheEpoch(pluginId)
    const session = this.plugins.get(pluginId)?.activeSession
    session?.clearMemory?.()
    this.clearPersistedPluginCache(pluginId)
    this.clearSharedPluginCache(pluginId)
    if (session) {
      session.query.removeQueries({ type: 'inactive' })
      void session.query.resetQueries()
    }
    return epoch
  }

  private clearSharedPluginCache(pluginId: string): void {
    try {
      application.get('CacheService')?.deleteSharedByPrefix?.(pluginUiSharedCachePrefix(pluginId))
    } catch {
      // CacheService may be unavailable in minimal lifecycle teardown or unit tests.
    }
  }

  clearPluginCache(pluginId: string): { readonly bootId: string; readonly cacheEpoch: number } {
    const record = this.plugins.get(pluginId)
    if (!record) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    }
    const cacheEpoch = this.clearPluginCacheStorage(pluginId)
    // Broadcast committed epoch invalidation even if physical directory removal fails.
    try {
      this.purgePluginCacheDirectory(pluginId)
    } finally {
      record.activeSession?.surfaces?.invalidate()
      this.broadcastStorageCleared({ pluginId, scope: 'cache', cacheEpoch })
    }
    return { bootId: this.bootId, cacheEpoch }
  }

  /**
   * Allows host domains to declare live filesystem paths inside a plugin's data
   * directory that must not be removed during Clear Data or uninstall (inversion of control so
   * the plugin runtime stays decoupled from concrete host domains).
   */
  registerProtectedDataPathsProvider(provider: (pluginId: string) => readonly string[]): Disposable {
    this.protectedDataPathProviders.add(provider)
    return toDisposable(() => {
      this.protectedDataPathProviders.delete(provider)
    })
  }

  assertProtectedDataPathsReady(): void {
    // IPC can accept destructive requests before the workspace provider registers.
    if (!this.protectedDataPathProviders.size)
      throw new IpcError(IpcErrorCode.INTERNAL, 'Protected plugin paths unavailable')
  }

  getProtectedDataPaths(pluginId: string): string[] {
    this.assertProtectedDataPathsReady()
    const protectedPaths: string[] = []
    for (const provider of this.protectedDataPathProviders) {
      protectedPaths.push(...provider(pluginId))
    }
    return protectedPaths
  }

  async hasOnlyProtectedData(pluginId: string): Promise<boolean> {
    const target = this.pluginDirectory('feature.plugins.data', pluginId)
    if (!target || !(await fs.promises.lstat(target)).isDirectory()) return false
    const root = await fs.promises.realpath(target)
    const protectedPaths = this.getProtectedDataPaths(pluginId).map((item) => {
      const absolute = path.resolve(item)
      return absolute.startsWith(target + path.sep) ? path.join(root, path.relative(target, absolute)) : absolute
    })

    // A removed workspace can leave empty ancestors. Never follow links or claim unrelated siblings.
    const check = async (dir: string): Promise<boolean> => {
      if (!protectedPaths.some((item) => item.startsWith(dir + path.sep))) return false
      for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) return false
        const child = path.join(dir, entry.name)
        if (!protectedPaths.includes(child) && !(await check(child))) return false
      }
      return true
    }
    return check(root)
  }

  async purgePluginDataDirectory(pluginId: string, options?: { requireProtectedPaths: boolean }): Promise<void> {
    const paths = this.getProtectedDataPaths(pluginId)
    if (options?.requireProtectedPaths && !paths.length) throw new Error('Protected plugin paths unavailable')
    await this.prunePluginData(pluginId, paths)
  }

  /** Manager serializes the purge and any subsequent restart under its per-plugin lock. */
  async clearPluginData(
    pluginId: string,
    options?: { readonly includeSecrets?: boolean }
  ): Promise<{ readonly bootId: string; readonly cacheEpoch: number }> {
    const record = this.plugins.get(pluginId)
    if (!record) throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    await this.deactivatePlugin(pluginId)
    const dirErrors: Error[] = []
    const protectedDataPaths = this.getProtectedDataPaths(pluginId)
    const cacheEpoch = this.clearPluginCacheStorage(pluginId)
    const generation = this.purgePluginStorage(pluginId, options?.includeSecrets === true)
    try {
      this.purgePluginCacheDirectory(pluginId)
    } catch (err) {
      dirErrors.push(toLogError(err))
    }
    try {
      await this.prunePluginData(pluginId, protectedDataPaths)
    } catch (err) {
      dirErrors.push(toLogError(err))
    }
    // Broadcast with this clear operation's own captured cacheEpoch so overlapping clear_cache cannot alias it.
    this.broadcastStorageCleared({ pluginId, scope: 'data', generation, cacheEpoch })
    if (dirErrors.length > 0) {
      throw new IpcError(
        IpcErrorCode.INTERNAL,
        `Plugin database storage was cleared; failed to clear plugin directory: ${dirErrors.map((err) => err.message).join('; ')}`
      )
    }
    return { bootId: this.bootId, cacheEpoch }
  }

  getProvider<TProvider>(token: ProviderToken<TProvider>, id: string, pluginId?: string): TProvider | undefined {
    const bucket = this.providers.get(token.id)
    if (!bucket) return undefined
    if (pluginId !== undefined) {
      if (this.plugins.get(pluginId)?.staged) return undefined
      return bucket.get(`${pluginId}\0${id}`)?.provider as TProvider | undefined
    }
    for (const entry of bucket.values()) {
      if (entry.providerId === id && !this.plugins.get(entry.pluginId)?.staged) return entry.provider as TProvider
    }
    return undefined
  }

  /** Providers with the plugin that registered them, for host domains that must route calls back by plugin. */
  getProviderEntries<TProvider>(
    token: ProviderToken<TProvider>
  ): ReadonlyArray<{ readonly pluginId: string; readonly provider: TProvider }> {
    const bucket = this.providers.get(token.id)
    if (!bucket) return []
    return [...bucket.values()]
      .filter((entry) => !this.plugins.get(entry.pluginId)?.staged)
      .map((entry) => ({ pluginId: entry.pluginId, provider: entry.provider as TProvider }))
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

    const end = beginOperation(session)
    const lifetime = session.lifetime.signal
    try {
      return await task({
        pluginId,
        generation: session.generation,
        signal: signal ? AbortSignal.any([lifetime, signal]) : lifetime,
        requestId: randomUUID()
      })
    } finally {
      end()
    }
  }

  private checkHostAccess(record: PluginRecord, session: ActivationSession, operation: string) {
    if (record.activeSession !== session || record.runtimeState !== 'active' || session.lifetime.signal.aborted)
      throw new PluginError(PluginErrorCode.UNAVAILABLE, 'Inactive plugin', { outcome: 'not-dispatched' })
    if (!record.access?.allows(operation))
      throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Host operation not granted', {
        outcome: 'not-dispatched'
      })
  }

  private hostCallGuard(record: PluginRecord, session: ActivationSession) {
    if (!record.access) return
    return (operation: string) => {
      this.checkHostAccess(record, session, operation)
      return beginOperation(session)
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
      caller: { kind: 'plugin', pluginId, generation: session.generation, begin: this.hostCallGuard(record, session) },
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
    return this.getProviderEntries(token).map((entry) => entry.provider)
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
    if (
      !session ||
      record.runtimeState !== 'active' ||
      (req.generation !== undefined && req.generation !== session.generation) ||
      (caller && record.access && req.generation === undefined)
    ) {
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
      const end = record.access && beginOperation(session)
      const result = await Promise.race([
        invokePluginRpc(session.rpc.router, req.path, req.input, context).finally(end),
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

    await this.drainCleanups(pluginId, session.asyncCleanups.splice(0).reverse())
  }

  private async drainCleanups(pluginId: string, cleanups: ActivationSession['asyncCleanups']) {
    const failed = this.plugins.get(pluginId)?.failedCleanups
    const errors: unknown[] = []
    for (const cleanup of cleanups) {
      if (!failed) {
        await this.runAsyncCleanup(pluginId, cleanup)
        continue
      }
      try {
        await cleanup()
      } catch (error) {
        failed.push(cleanup)
        errors.push(error)
      }
    }
    if (errors.length) throw new AggregateError(errors, 'Plugin cleanup failed')
  }

  async activatePlugin(pluginId: string) {
    const record = this.plugins.get(pluginId)
    if (!record) throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    while (record.drainingPromise) await record.drainingPromise
    if (record.failedCleanups?.length) throw new Error('Plugin cleanup is still pending')
    if (record.runtimeState === 'active' || record.runtimeState === 'activating') return this.getRuntime(pluginId)

    record.generation += 1
    const generation = record.generation
    const lifetime = new AbortController()
    const session: ActivationSession = {
      query: createPluginQueries(lifetime.signal),
      generation,
      store: new DisposableStore(),
      asyncCleanups: [],
      inFlightOperations: new Set(),
      mcp: new Map(),
      lifetime,
      disposed: false
    }
    record.activeSession = session
    record.runtimeState = 'activating'
    record.lastError = undefined

    try {
      const teardown = await record.module.setup?.(this.createPluginContext(record, session))
      session.setupComplete = true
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
      for (const server of session.mcp.values()) session.asyncCleanups.push(() => server.drain())
      if (!record.staged) this.publishActivation(record)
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
      if (record.failedCleanups?.length) await this.drainCleanups(pluginId, record.failedCleanups.splice(0))
      if (ownsSession && session) {
        if (session.inFlightOperations.size) await Promise.all(session.inFlightOperations)
        record.generation += 1
        this.bumpPluginCacheEpoch(pluginId)
        this.clearSharedPluginCache(pluginId)
        deactivateGeneration = record.generation
        if (record.activeSession === session) {
          record.activeSession = null
        }
        await this.disposeActivationSession(pluginId, session)
      } else {
        if (!session && !priorDrain) {
          record.generation += 1
          this.bumpPluginCacheEpoch(pluginId)
          this.clearSharedPluginCache(pluginId)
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
    // Hide published providers immediately, but keep compensation handles valid until tracked work drains.
    const unavailable = () => isStale() || (record.staged && !session.inFlightOperations.size)
    const lifetime = session.lifetime.signal
    const memory = application.get('CacheService').createMemoryScope(lifetime, 500)
    session.clearMemory = () => memory.clear()

    return {
      pluginId,
      api: createServerPluginApi({
        begin: this.hostCallGuard(record, session),
        pluginId,
        generation,
        lifetime: session.lifetime.signal,
        isStale: unavailable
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
      query: session.query,
      model: createPluginModel(
        { id: pluginId, name: record.access?.displayName },
        lifetime,
        (grant) => this.checkHostAccess(record, session, grant),
        () => beginOperation(session)
      ),
      cache: createServerCache(
        pluginId,
        memory,
        this.persistCacheStore,
        () => this.getPluginCacheEpoch(pluginId),
        () => lifetime.aborted || unavailable()
      ),
      storage: this.createStorageHandle(pluginId, unavailable),
      secrets: this.createSecretsHandle(pluginId, unavailable),
      paths: pluginPaths(pluginId),
      system: {
        shellEnv: async (signal) => {
          if (unavailable()) {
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
          if (unavailable()) {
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
          if (unavailable()) return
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
          const validatedPayload =
            typeof event === 'string'
              ? (assertPluginValueCloneable(payload, 'Plugin event payload'), payload)
              : validatePluginEventPayload(event, payload)
          const resolvedScope = scope ?? options?.scope
          const meta =
            options !== undefined || (typeof event !== 'string' && hasPluginEventSchema(event))
              ? createPluginEventMeta(options)
              : undefined
          const envelope: EventPayload<'plugin.event'> = {
            pluginId,
            event: eventName,
            visibility,
            payload: validatedPayload,
            ...(resolvedScope !== undefined ? { scope: resolvedScope } : {}),
            ...meta
          }
          const ipc = application.get('IpcApiService')
          ipc.broadcast('plugin.event', envelope)
          if (!meta?.source && visibility !== 'public') return
          const receivers = visibility === 'public' ? this.plugins.values() : [record]
          for (const receiver of receivers) {
            const id = receiver.module.id
            const generation = receiver.generation
            this.getSurfaces(id, generation)?.onEvent(envelope, id === pluginId, ({ windowId, instance }) =>
              ipc.send(windowId, 'plugin.surface.invalidate', { pluginId: id, generation, instance })
            )
          }
        }
      },
      hooks: {
        tap: (token, handler, options) => {
          if (isStale()) return toDisposable(() => {})
          const { id } = token
          const access = record.access
          if (access?.hook(id) === 'undeclared')
            throw new PluginError(
              PluginErrorCode.PERMISSION_DENIED,
              `Plugin "${pluginId}" did not declare hook "${id}"`
            )
          const guarded: typeof handler = async (input, call) => {
            if (isStale() || session.lifetime.signal.aborted || access?.hook(id) !== 'allowed')
              throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Hook not granted')
            const end = beginOperation(session)
            try {
              return await handler(input, call)
            } finally {
              end()
            }
          }
          const disposable = this.hooks.tap(pluginId, generation, token, access ? guarded : handler, options?.onError)
          return session.store.add(disposable)
        }
      },
      registerMcpServer: (key, factory) => {
        if (isStale() || session.lifetime.signal.aborted || !record.staged || !record.access || session.setupComplete)
          throw new Error('Hosted MCP registration requires official package setup')
        if (
          typeof key !== 'string' ||
          !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/.test(key) ||
          typeof factory !== 'function' ||
          session.mcp.has(key)
        ) {
          session.registrationError = new Error('Invalid or duplicate MCP registration')
          throw session.registrationError
        }
        const server = new HostedMcpServer(pluginId, factory, session.lifetime.signal, () => beginOperation(session))
        session.mcp.set(key, server)
        return session.store.add(toDisposable(() => server.dispose()))
      },
      registerSurfaces: (provider) => {
        if (!record.staged || record.runtimeState !== 'activating' || isStale() || session.surfaces)
          throw new PluginError(
            PluginErrorCode.PERMISSION_DENIED,
            'Surface registration requires private server preparation'
          )
        let surfaces: SurfacePublication
        try {
          surfaces = new SurfacePublication(
            provider,
            record.pageHtml,
            record.workers,
            () => {
              this.surfaceBadgeStore.clear(pluginId)
              if (!record.staged)
                application.get('IpcApiService').broadcast('plugin.surface.reset', { pluginId, generation })
            },
            record.access?.allows.bind(record.access),
            ({ windowId, instance }) => {
              if (this.getSurfaces(pluginId, generation) === surfaces)
                application
                  .get('IpcApiService')
                  .send(windowId, 'plugin.surface.invalidate', { pluginId, generation, instance })
            },
            {
              epoch: () => this.getPluginCacheEpoch(pluginId),
              restore: ({ windowId, instance }, key, requestId) => {
                if (this.getSurfaces(pluginId, generation) !== surfaces) return
                const cached = key ? this.surfaceBadgeStore.get<StoredSurfaceBadge>(pluginId, key) : undefined
                const badge = surfaceBadgePresentation.safeParse(cached?.badge)
                const snapshot =
                  cached && cached.expiresAt > Date.now() && badge.success
                    ? { badge: badge.data, expiresAt: cached.expiresAt }
                    : null
                application.get('IpcApiService').send(windowId, 'plugin.surface.badge_cached', {
                  pluginId,
                  generation,
                  instance,
                  ...(requestId && { requestId }),
                  snapshot
                })
              },
              save: (key, badge) => {
                if (this.getSurfaces(pluginId, generation) !== surfaces) return
                if (!badge) {
                  this.surfaceBadgeStore.delete(pluginId, key)
                  return
                }
                const expiresAt = Date.now() + surfaceBadgeTtl
                const current = this.surfaceBadgeStore.get<StoredSurfaceBadge>(pluginId, key)
                if (
                  current &&
                  current.expiresAt > expiresAt - surfaceBadgeRenewalInterval &&
                  isDeepStrictEqual(current.badge, badge)
                )
                  return
                const entry: StoredSurfaceBadge = { badge, expiresAt }
                this.surfaceBadgeStore.set(pluginId, key, entry, {
                  ttlMs: surfaceBadgeTtl,
                  maxEntries: 256,
                  prefix: ''
                })
              }
            }
          )
        } catch (error) {
          session.registrationError = toLogError(error)
          throw error
        }
        const windows = application.get('WindowManager')
        const release = ({ id }: { id: WindowId }) => surfaces.releaseWindow(id)
        session.store.add(windows.onWindowDestroyed(release))
        session.store.add(windows.onWindowRendererReset(release))
        session.store.add(windows.onWindowReleasedToPool(release))
        session.lifetime.signal.addEventListener('abort', () => surfaces.dispose(), { once: true })
        session.surfaces = surfaces
        session.store.addCleanup(() => {
          session.surfaces = undefined
          surfaces.dispose()
        })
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
        if (unavailable()) return []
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

  broadcastStorageCleared(event: PluginStorageClearedEvent): void {
    const enriched: PluginStorageClearedEvent =
      event.scope === 'data'
        ? {
            ...event,
            cacheEpoch: event.cacheEpoch ?? this.getPluginCacheEpoch(event.pluginId),
            bootId: event.bootId ?? this.bootId
          }
        : {
            ...event,
            bootId: event.bootId ?? this.bootId
          }
    application.get('IpcApiService').broadcast('plugin.storage_cleared', enriched)
  }

  private resolveMaybeRealpath(targetPath: string): string {
    try {
      return fs.realpathSync(targetPath)
    } catch {
      return path.resolve(targetPath)
    }
  }

  private pluginDirectory(
    pathKey: 'feature.plugins.cache' | 'feature.plugins.data',
    pluginId: string
  ): string | undefined {
    if (!pluginId || pluginId.includes('..') || pluginId.includes('/') || pluginId.includes('\\')) return
    const root = path.resolve(application.getPath(pathKey))
    const target = path.resolve(application.getPath(pathKey, pluginId))
    if (target === root || !target.startsWith(`${root}${path.sep}`)) return
    return target
  }

  purgePluginCacheDirectory(pluginId: string): void {
    const target = this.pluginDirectory('feature.plugins.cache', pluginId)
    if (!target) return
    try {
      fs.rmSync(target, { recursive: true, force: true })
    } catch (error) {
      throw new IpcError(
        IpcErrorCode.INTERNAL,
        `Failed to clear plugin directory "${target}": ${toLogError(error).message}`
      )
    }
  }

  private async prunePluginData(pluginId: string, protectedPaths: readonly string[]): Promise<void> {
    const target = this.pluginDirectory('feature.plugins.data', pluginId)
    if (!target || !fs.existsSync(target)) return
    const resolvedTarget = this.resolveMaybeRealpath(target)
    const relevantProtected = protectedPaths
      .map((item) => this.resolveMaybeRealpath(item))
      .filter((item) => item === resolvedTarget || item.startsWith(`${resolvedTarget}${path.sep}`))
      // Released workspace rows can outlive their directories. Keep permission errors fatal.
      .filter((item) => fs.lstatSync(item, { throwIfNoEntry: false }))

    const pruneDirectory = async (dir: string): Promise<void> => {
      for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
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
          await pruneDirectory(entryPath)
          continue
        }
        await fs.promises.rm(entryPath, { recursive: true, force: true })
      }
    }

    try {
      if (relevantProtected.length > 0) {
        await pruneDirectory(target)
      } else {
        await fs.promises.rm(target, { recursive: true, force: true })
      }
    } catch (err) {
      const error = toLogError(err)
      logger.warn(`Failed to purge plugin directory "${target}" for "${pluginId}"`, error)
      throw new IpcError(IpcErrorCode.INTERNAL, `Failed to clear plugin directory "${target}": ${error.message}`)
    }
  }

  private clearPersistedPluginCache(pluginId: string): void {
    this.persistCacheStore.clear(pluginId)
    this.surfaceBadgeStore.clear(pluginId)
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
