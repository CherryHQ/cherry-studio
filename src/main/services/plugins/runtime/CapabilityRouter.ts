import { application } from '@application'
import {
  assertValidPluginId,
  type Disposable,
  PLUGIN_CAPABILITY_METHODS,
  type PluginCapabilityMethod,
  PluginError,
  PluginErrorCode,
  toDisposable
} from '@cherrystudio/plugin-sdk'
import type { PluginStorageBatchOp, PluginStoredRecord } from '@cherrystudio/plugin-sdk/server'
import type { JsonObject, JsonValue, RpcStreamSink } from '@cherrystudio/sandbox/types'
import type { DbOrTx } from '@data/db/types'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { loggerService } from '@logger'
import { type EntityType, EntityTypeSchema } from '@shared/data/types/entityType'

import { STDIO_RPC_METHODS } from '../sandboxEntries/protocol'
import type { PluginNetworkBroker } from './PluginNetworkBroker'
import { toSanitizedPluginError } from './pure/errorMapping'
import type { PluginPolicySnapshot, VerifiedCaller } from './types'

const logger = loggerService.withContext('CapabilityRouter')

export const DEFAULT_MAX_CONCURRENT_CAPABILITIES = 32
export const DEFAULT_MAX_AUDIT_ENTRIES = 200
export const DEFAULT_MAX_CAPABILITY_PAYLOAD_BYTES = 2 * 1024 * 1024 // 2 MiB
export const MAX_PLUGIN_CACHE_ENTRIES = 500

export const PHASE1_CAPABILITY_METHODS = Object.keys(PLUGIN_CAPABILITY_METHODS) as readonly PluginCapabilityMethod[]

export interface CapabilityAuditEntry {
  readonly timestamp: number
  readonly pluginId: string
  readonly generation: number
  readonly method: string
  readonly status: 'ok' | 'denied' | 'error'
  readonly durationMs: number
  readonly errorCode?: string
}

export interface PluginStorageBackend {
  getKv<T = unknown>(pluginId: string, key: string): PluginStoredRecord<T> | undefined
  setKv<T>(pluginId: string, key: string, value: T): { readonly revision: number }
  deleteKv(pluginId: string, key: string): void
  listKv(pluginId: string, prefix?: string): readonly { readonly key: string; readonly record: PluginStoredRecord }[]
  getEntity<T = unknown>(
    pluginId: string,
    entityType: EntityType,
    entityId: string,
    namespace: string,
    key: string
  ): PluginStoredRecord<T> | undefined
  setEntity<T>(
    pluginId: string,
    entityType: EntityType,
    entityId: string,
    namespace: string,
    key: string,
    value: T
  ): { readonly revision: number }
  deleteEntity(pluginId: string, entityType: EntityType, entityId: string, namespace: string, key: string): void
  listByEntity(
    pluginId: string,
    entityType: EntityType,
    entityId: string,
    namespace?: string
  ): readonly { readonly namespace: string; readonly key: string; readonly record: PluginStoredRecord }[]
  listByEntities(
    pluginId: string,
    entityType: EntityType,
    entityIds: readonly string[],
    namespace: string,
    key?: string
  ): Readonly<Record<string, readonly { readonly key: string; readonly record: PluginStoredRecord }[]>>
  executeBatch(pluginId: string, ops: readonly PluginStorageBatchOp[]): void
  executeBatchTx?(tx: DbOrTx, pluginId: string, ops: readonly PluginStorageBatchOp[]): void
  assertEntityExists?(entityType: EntityType, entityId: string): void
  purgeForPlugin(pluginId: string, options?: { readonly includeSecrets?: boolean }): void
}

export interface CapabilityCallContext {
  readonly caller: VerifiedCaller
  readonly policy: PluginPolicySnapshot
  readonly method: string
  readonly signal: AbortSignal
  readonly assertActive: () => void
}

export type CapabilityRequestHandler = (
  params: JsonObject,
  ctx: CapabilityCallContext
) => Promise<JsonValue> | JsonValue

export type CapabilityStreamHandler = (
  params: JsonObject,
  sink: RpcStreamSink,
  ctx: CapabilityCallContext
) => Promise<JsonValue | void>

export type CapabilityNotificationHandler = (params: JsonObject, ctx: CapabilityCallContext) => void | Promise<void>

export interface CapabilityPersistCacheAdapter {
  getAll(): Record<string, Record<string, MemoryCacheEntry>> | undefined
  setAll(next: Record<string, Record<string, MemoryCacheEntry>>): void
}

export interface CapabilityEventBroadcaster {
  emitPluginEvent(envelope: {
    readonly pluginId: string
    readonly event: string
    readonly payload: unknown
    readonly scope?: Readonly<Record<string, string>>
  }): void
}

export interface CapabilityRouterOptions {
  readonly storageBackend?: PluginStorageBackend
  readonly networkBroker: PluginNetworkBroker
  readonly isGenerationActive: (pluginId: string, generation: number) => boolean
  readonly resolvePolicy: (pluginId: string, generation?: number) => PluginPolicySnapshot
  readonly isEntityScopeAllowed?: (
    caller: VerifiedCaller,
    policy: PluginPolicySnapshot,
    entityType: EntityType,
    entityId: string
  ) => boolean
  readonly persistCache?: CapabilityPersistCacheAdapter
  readonly eventBroadcaster?: CapabilityEventBroadcaster
  readonly defaultMaxConcurrent?: number
  readonly defaultMaxAuditEntries?: number
  readonly maxPayloadBytes?: number
}

interface MemoryCacheEntry {
  readonly value: unknown
  readonly expiresAt?: number
}

interface StagedEntityOverlayEntry {
  readonly entityType: EntityType
  readonly entityId: string
  readonly namespace: string
  readonly key: string
  readonly record: PluginStoredRecord | null
}

interface StagedGenerationOverlay {
  readonly storageOps: PluginStorageBatchOp[]
  readonly kvOverlay: Map<string, PluginStoredRecord | null>
  readonly entityOverlay: Map<string, StagedEntityOverlayEntry>
  persistCacheCleared: boolean
  readonly persistCacheOverlay: Map<string, MemoryCacheEntry | null>
  nextVirtualRev: number
  sqlCommitted: boolean
}

function stagedKey(pluginId: string, generation: number): string {
  return `${pluginId}:${generation}`
}

function stagedEntityMapKey(entityType: EntityType, entityId: string, namespace: string, key: string): string {
  return `${entityType}\0${entityId}\0${namespace}\0${key}`
}

export interface HandlerRegistryChangeListener {
  onRequestAdded?(method: string): void
  onRequestRemoved?(method: string): void
  onStreamAdded?(method: string): void
  onStreamRemoved?(method: string): void
  onNotificationAdded?(method: string): void
  onNotificationRemoved?(method: string): void
}

function hasCapabilityGrant(policy: PluginPolicySnapshot, method: string): boolean {
  const grants = policy.capabilityGrants
  return grants instanceof Set ? grants.has(method) : (grants as readonly string[]).includes(method)
}

function assertObjectRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Expected object for ${label}`, {
      outcome: 'not-dispatched'
    })
  }
  return value as Record<string, unknown>
}

function assertStringField(params: Record<string, unknown>, field: string): string {
  const val = params[field]
  if (typeof val !== 'string') {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Expected string for "${field}"`, {
      outcome: 'not-dispatched'
    })
  }
  return val
}

function parseHeadersMap(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined) return undefined
  const record = assertObjectRecord(raw, 'headers')
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(record)) {
    if (typeof v !== 'string') {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Header "${k}" value must be a string`, {
        outcome: 'not-dispatched'
      })
    }
    out[k] = v
  }
  return out
}

function decodeRequestBody(raw: unknown): string | Uint8Array | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') return raw
  if (raw instanceof Uint8Array) return raw
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>
    if (rec.bodyEncoding === 'base64' && typeof rec.body === 'string') {
      return new Uint8Array(Buffer.from(rec.body, 'base64'))
    }
    if (rec.type === 'Buffer' && Array.isArray(rec.data)) {
      return Uint8Array.from(rec.data.map(Number))
    }
    // Plain JSON-serialized Uint8Array has contiguous numeric string keys "0", "1", ...
    const keys = Object.keys(rec)
    if (keys.length > 0 && keys.every((k, idx) => k === String(idx) && typeof rec[k] === 'number')) {
      const bytes = new Uint8Array(keys.length)
      for (let i = 0; i < keys.length; i += 1) {
        bytes[i] = rec[keys[i]] as number
      }
      return bytes
    }
  }
  throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Unsupported request body format', {
    outcome: 'not-dispatched'
  })
}

function estimatePayloadBytes(params: JsonObject): number {
  try {
    return Buffer.byteLength(JSON.stringify(params), 'utf8')
  } catch {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Capability params must be JSON serializable', {
      outcome: 'not-dispatched'
    })
  }
}

function defaultPersistCacheAdapter(): CapabilityPersistCacheAdapter {
  return {
    getAll: () => {
      try {
        return application.get('CacheService').getPersist('plugin.persist_cache') as
          | Record<string, Record<string, MemoryCacheEntry>>
          | undefined
      } catch {
        return undefined
      }
    },
    setAll: (next) => {
      application.get('CacheService').setPersist('plugin.persist_cache', next)
    }
  }
}

function defaultEventBroadcaster(): CapabilityEventBroadcaster {
  return {
    emitPluginEvent: (envelope) => {
      try {
        application.get('IpcApiService').broadcast('plugin.event', envelope)
      } catch {
        // Headless test environments without IpcApiService ignore broadcasts gracefully.
      }
    }
  }
}

/**
 * Reverse plugin-to-host capability gateway shared across sandboxed and in-process plugins.
 * Enforces the 5-step Capability Gate:
 *   1. Unforgeable host identity binding (`VerifiedCaller`) + zero-`await` `isGenerationActive`
 *   2. Leaf `CapabilityGrant` authorization
 *   3. Automatic `pluginId` resource scope narrowing
 *   4. Per-plugin concurrency/payload quotas + `AbortSignal` propagation
 *   5. Sanitized error redaction + bounded per-plugin audit ring buffer
 */
export class CapabilityRouter {
  private readonly requestHandlers = new Map<string, CapabilityRequestHandler>()
  private readonly streamHandlers = new Map<string, CapabilityStreamHandler>()
  private readonly notificationHandlers = new Map<string, CapabilityNotificationHandler>()
  private readonly listeners = new Set<HandlerRegistryChangeListener>()

  private readonly memoryCaches = new Map<string, Map<string, MemoryCacheEntry>>()
  private readonly inFlightCounts = new Map<string, number>()
  private readonly activeControllers = new Map<string, Set<AbortController>>()
  private readonly auditLogs = new Map<string, CapabilityAuditEntry[]>()
  private readonly stagedWrites = new Map<string, StagedGenerationOverlay>()

  private readonly persistCache: CapabilityPersistCacheAdapter
  private readonly storageBackend: PluginStorageBackend
  private readonly eventBroadcaster: CapabilityEventBroadcaster
  private readonly defaultMaxConcurrent: number
  private readonly defaultMaxAuditEntries: number
  private readonly maxPayloadBytes: number

  constructor(private readonly options: CapabilityRouterOptions) {
    this.storageBackend = options.storageBackend ?? pluginStorageService
    this.persistCache = options.persistCache ?? defaultPersistCacheAdapter()
    this.eventBroadcaster = options.eventBroadcaster ?? defaultEventBroadcaster()
    this.defaultMaxConcurrent = options.defaultMaxConcurrent ?? DEFAULT_MAX_CONCURRENT_CAPABILITIES
    this.defaultMaxAuditEntries = options.defaultMaxAuditEntries ?? DEFAULT_MAX_AUDIT_ENTRIES
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_CAPABILITY_PAYLOAD_BYTES

    this.registerPhase1Builtins()
  }

  registerHandler(method: string, handler: CapabilityRequestHandler): Disposable {
    if (this.requestHandlers.has(method) || this.streamHandlers.has(method)) {
      throw new PluginError(PluginErrorCode.CONFLICT, `Capability handler "${method}" is already registered`)
    }
    this.requestHandlers.set(method, handler)
    for (const listener of this.listeners) listener.onRequestAdded?.(method)
    return toDisposable(() => {
      if (this.requestHandlers.get(method) === handler) {
        this.requestHandlers.delete(method)
        for (const listener of this.listeners) listener.onRequestRemoved?.(method)
      }
    })
  }

  registerStreamHandler(method: string, handler: CapabilityStreamHandler): Disposable {
    if (this.requestHandlers.has(method) || this.streamHandlers.has(method)) {
      throw new PluginError(PluginErrorCode.CONFLICT, `Capability stream handler "${method}" is already registered`)
    }
    this.streamHandlers.set(method, handler)
    for (const listener of this.listeners) listener.onStreamAdded?.(method)
    return toDisposable(() => {
      if (this.streamHandlers.get(method) === handler) {
        this.streamHandlers.delete(method)
        for (const listener of this.listeners) listener.onStreamRemoved?.(method)
      }
    })
  }

  registerNotificationHandler(method: string, handler: CapabilityNotificationHandler): Disposable {
    if (this.notificationHandlers.has(method)) {
      throw new PluginError(
        PluginErrorCode.CONFLICT,
        `Capability notification handler "${method}" is already registered`
      )
    }
    this.notificationHandlers.set(method, handler)
    for (const listener of this.listeners) listener.onNotificationAdded?.(method)
    return toDisposable(() => {
      if (this.notificationHandlers.get(method) === handler) {
        this.notificationHandlers.delete(method)
        for (const listener of this.listeners) listener.onNotificationRemoved?.(method)
      }
    })
  }

  subscribeHandlers(listener: HandlerRegistryChangeListener): Disposable {
    this.listeners.add(listener)
    return toDisposable(() => {
      this.listeners.delete(listener)
    })
  }

  listRequestMethods(): readonly string[] {
    return [...this.requestHandlers.keys()]
  }

  listStreamMethods(): readonly string[] {
    return [...this.streamHandlers.keys()]
  }

  listNotificationMethods(): readonly string[] {
    return [...this.notificationHandlers.keys()]
  }

  hasHandler(method: string): boolean {
    return this.requestHandlers.has(method) || this.streamHandlers.has(method) || this.notificationHandlers.has(method)
  }

  async invoke(method: string, params: JsonObject, caller: VerifiedCaller, signal?: AbortSignal): Promise<JsonValue> {
    const start = Date.now()
    const policy = this.runPreFlightGate(method, params, caller, start)

    const handler = this.requestHandlers.get(method)
    if (!handler) {
      const err = new PluginError(PluginErrorCode.NOT_FOUND, `Unknown capability method "${method}"`, {
        outcome: 'not-dispatched'
      })
      this.recordAudit(caller, method, 'error', Date.now() - start, policy.maxAuditEntries, err.code)
      throw err
    }

    const { ctx, cleanup } = this.beginExecution(method, caller, policy, signal)
    try {
      ctx.assertActive()
      const result = await handler(params, ctx)
      this.recordAudit(caller, method, 'ok', Date.now() - start, policy.maxAuditEntries)
      return result
    } catch (err) {
      const sanitized = toSanitizedPluginError(err, ctx.signal)
      this.recordAudit(
        caller,
        method,
        sanitized.code === PluginErrorCode.PERMISSION_DENIED ? 'denied' : 'error',
        Date.now() - start,
        policy.maxAuditEntries,
        sanitized.code
      )
      throw sanitized
    } finally {
      cleanup()
    }
  }

  async invokeStream(
    method: string,
    params: JsonObject,
    sink: RpcStreamSink,
    caller: VerifiedCaller,
    signal?: AbortSignal
  ): Promise<JsonValue | void> {
    const start = Date.now()
    const policy = this.runPreFlightGate(method, params, caller, start)

    const handler = this.streamHandlers.get(method)
    if (!handler) {
      const err = new PluginError(PluginErrorCode.NOT_FOUND, `Unknown capability stream method "${method}"`, {
        outcome: 'not-dispatched'
      })
      this.recordAudit(caller, method, 'error', Date.now() - start, policy.maxAuditEntries, err.code)
      throw err
    }

    const { ctx, cleanup } = this.beginExecution(method, caller, policy, signal)
    try {
      ctx.assertActive()
      const result = await handler(params, sink, ctx)
      this.recordAudit(caller, method, 'ok', Date.now() - start, policy.maxAuditEntries)
      return result
    } catch (err) {
      const sanitized = toSanitizedPluginError(err, ctx.signal)
      this.recordAudit(
        caller,
        method,
        sanitized.code === PluginErrorCode.PERMISSION_DENIED ? 'denied' : 'error',
        Date.now() - start,
        policy.maxAuditEntries,
        sanitized.code
      )
      throw sanitized
    } finally {
      cleanup()
    }
  }

  async notify(method: string, params: JsonObject, caller: VerifiedCaller): Promise<void> {
    const start = Date.now()
    let policy: PluginPolicySnapshot
    try {
      policy = this.runPreFlightGate(method, params, caller, start)
    } catch {
      return
    }

    const handler = this.notificationHandlers.get(method)
    if (!handler) {
      this.recordAudit(caller, method, 'error', Date.now() - start, policy.maxAuditEntries, PluginErrorCode.NOT_FOUND)
      return
    }

    let execution: { readonly ctx: CapabilityCallContext; readonly cleanup: () => void } | undefined
    try {
      execution = this.beginExecution(method, caller, policy)
      execution.ctx.assertActive()
      await handler(params, execution.ctx)
      this.recordAudit(caller, method, 'ok', Date.now() - start, policy.maxAuditEntries)
    } catch (err) {
      const sanitized = toSanitizedPluginError(err, execution?.ctx.signal)
      this.recordAudit(caller, method, 'error', Date.now() - start, policy.maxAuditEntries, sanitized.code)
    } finally {
      execution?.cleanup()
    }
  }

  abortGeneration(pluginId: string, generation: number): void {
    const key = `${pluginId}:${generation}`
    const controllers = this.activeControllers.get(key)
    if (!controllers) return
    const reason = new PluginError(PluginErrorCode.CANCELLED, 'Plugin generation aborted', { outcome: 'unknown' })
    for (const controller of controllers) {
      controller.abort(reason)
    }
    this.activeControllers.delete(key)
  }

  abortPlugin(pluginId: string): void {
    const prefix = `${pluginId}:`
    const reason = new PluginError(PluginErrorCode.CANCELLED, 'Plugin aborted', { outcome: 'unknown' })
    for (const [key, controllers] of this.activeControllers.entries()) {
      if (!key.startsWith(prefix)) continue
      for (const controller of controllers) {
        controller.abort(reason)
      }
      this.activeControllers.delete(key)
    }
    this.options.networkBroker.abortPlugin(pluginId)
  }

  abortAll(): void {
    const reason = new PluginError(PluginErrorCode.CANCELLED, 'Plugin host shutting down', { outcome: 'unknown' })
    for (const controllers of this.activeControllers.values()) {
      for (const controller of controllers) {
        controller.abort(reason)
      }
    }
    this.activeControllers.clear()
  }

  clearMemoryCache(pluginId: string): void {
    this.memoryCaches.delete(pluginId)
  }

  clearPersistCache(pluginId: string): void {
    const all = this.persistCache.getAll()
    if (!all || !(pluginId in all)) return
    const next = { ...all }
    delete next[pluginId]
    this.persistCache.setAll(next)
  }

  clearCaches(pluginId: string): void {
    this.clearMemoryCache(pluginId)
    this.clearPersistCache(pluginId)
  }

  purgePlugin(pluginId: string): void {
    this.abortPlugin(pluginId)
    this.clearCaches(pluginId)
    this.storageBackend.purgeForPlugin(pluginId)
    this.auditLogs.delete(pluginId)
  }

  getAuditLog(pluginId: string): readonly CapabilityAuditEntry[] {
    return [...(this.auditLogs.get(pluginId) ?? [])]
  }

  private runPreFlightGate(
    method: string,
    params: JsonObject,
    caller: VerifiedCaller,
    startedAt: number
  ): PluginPolicySnapshot {
    // Step 1: Host identity check + synchronous zero-await generation check.
    assertValidPluginId(caller.pluginId)
    if (!Number.isSafeInteger(caller.generation) || caller.generation <= 0) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid caller generation', {
        outcome: 'not-dispatched'
      })
    }

    const policy = this.options.resolvePolicy(caller.pluginId, caller.generation)

    if (!this.options.isGenerationActive(caller.pluginId, caller.generation)) {
      this.recordAudit(
        caller,
        method,
        'denied',
        Date.now() - startedAt,
        policy.maxAuditEntries,
        PluginErrorCode.UNAVAILABLE
      )
      throw new PluginError(
        PluginErrorCode.UNAVAILABLE,
        `Plugin "${caller.pluginId}" generation ${caller.generation} is not active`,
        { outcome: 'not-dispatched' }
      )
    }

    // Step 2: Leaf CapabilityGrant check.
    if (!hasCapabilityGrant(policy, method)) {
      this.recordAudit(
        caller,
        method,
        'denied',
        Date.now() - startedAt,
        policy.maxAuditEntries,
        PluginErrorCode.PERMISSION_DENIED
      )
      throw new PluginError(
        PluginErrorCode.PERMISSION_DENIED,
        `Plugin "${caller.pluginId}" lacks capability grant "${method}"`,
        { outcome: 'not-dispatched' }
      )
    }

    // Step 4 (pre-flight payload guard): reject oversized inbound RPC payloads before execution.
    const payloadBytes = estimatePayloadBytes(params)
    if (payloadBytes > this.maxPayloadBytes) {
      this.recordAudit(
        caller,
        method,
        'denied',
        Date.now() - startedAt,
        policy.maxAuditEntries,
        PluginErrorCode.QUOTA_EXCEEDED
      )
      throw new PluginError(
        PluginErrorCode.QUOTA_EXCEEDED,
        `Capability payload (${payloadBytes} bytes) exceeds ${this.maxPayloadBytes} byte cap`,
        { outcome: 'not-dispatched' }
      )
    }

    return policy
  }

  private beginExecution(
    method: string,
    caller: VerifiedCaller,
    policy: PluginPolicySnapshot,
    externalSignal?: AbortSignal
  ): { readonly ctx: CapabilityCallContext; readonly cleanup: () => void } {
    const maxConcurrent = policy.maxConcurrentCapabilities ?? this.defaultMaxConcurrent
    const current = this.inFlightCounts.get(caller.pluginId) ?? 0
    if (current >= maxConcurrent) {
      const err = new PluginError(
        PluginErrorCode.RATE_LIMITED,
        `Plugin "${caller.pluginId}" exceeded max concurrent capabilities (${maxConcurrent})`,
        { outcome: 'not-dispatched' }
      )
      this.recordAudit(caller, method, 'denied', 0, policy.maxAuditEntries, err.code)
      throw err
    }
    this.inFlightCounts.set(caller.pluginId, current + 1)

    const controller = new AbortController()
    const key = `${caller.pluginId}:${caller.generation}`
    const owned = this.activeControllers.get(key) ?? new Set<AbortController>()
    owned.add(controller)
    this.activeControllers.set(key, owned)

    const onExternalAbort = () => {
      controller.abort(
        externalSignal?.reason ?? new PluginError(PluginErrorCode.CANCELLED, 'Capability call cancelled')
      )
    }
    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort()
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }

    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
      owned.delete(controller)
      if (owned.size === 0) this.activeControllers.delete(key)
      const live = this.inFlightCounts.get(caller.pluginId) ?? 1
      if (live <= 1) this.inFlightCounts.delete(caller.pluginId)
      else this.inFlightCounts.set(caller.pluginId, live - 1)
    }

    const ctx: CapabilityCallContext = {
      caller,
      policy,
      method,
      signal: controller.signal,
      assertActive: () => {
        if (!this.options.isGenerationActive(caller.pluginId, caller.generation)) {
          throw new PluginError(
            PluginErrorCode.UNAVAILABLE,
            `Plugin "${caller.pluginId}" generation ${caller.generation} is no longer active`,
            { outcome: 'not-dispatched' }
          )
        }
        if (controller.signal.aborted) {
          throw (
            (controller.signal.reason instanceof PluginError ? controller.signal.reason : undefined) ??
            new PluginError(PluginErrorCode.CANCELLED, 'Capability call cancelled', { outcome: 'unknown' })
          )
        }
      }
    }

    return { ctx, cleanup }
  }

  private recordAudit(
    caller: VerifiedCaller,
    method: string,
    status: CapabilityAuditEntry['status'],
    durationMs: number,
    maxEntriesOverride?: number,
    errorCode?: string
  ): void {
    const limit = Math.max(1, maxEntriesOverride ?? this.defaultMaxAuditEntries)
    const list = this.auditLogs.get(caller.pluginId) ?? []
    list.push({
      timestamp: Date.now(),
      pluginId: caller.pluginId,
      generation: caller.generation,
      method,
      status,
      durationMs,
      ...(errorCode !== undefined ? { errorCode } : {})
    })
    while (list.length > limit) {
      list.shift()
    }
    this.auditLogs.set(caller.pluginId, list)
  }

  private registerPhase1Builtins(): void {
    // 1. plugin.log / plugin.event
    this.registerNotificationHandler(STDIO_RPC_METHODS.PLUGIN_LOG, (params, ctx) => {
      ctx.assertActive()
      const pluginLogger = loggerService.withContext(`plugin:${ctx.caller.pluginId}`)
      const level = params.level
      const message = typeof params.message === 'string' ? params.message : ''
      const meta =
        typeof params.meta === 'object' && params.meta !== null && !Array.isArray(params.meta)
          ? (params.meta as Record<string, unknown>)
          : undefined

      if (level === 'debug') pluginLogger.debug(message, meta)
      else if (level === 'warn') pluginLogger.warn(message, meta)
      else if (level === 'error') {
        const rawErr = params.error as { name?: unknown; message?: unknown } | undefined
        const errObj =
          rawErr && typeof rawErr === 'object'
            ? new Error(typeof rawErr.message === 'string' ? rawErr.message : 'Plugin error')
            : undefined
        if (errObj && typeof rawErr?.name === 'string') errObj.name = rawErr.name
        if (errObj && meta) pluginLogger.error(message, errObj, meta)
        else if (errObj) pluginLogger.error(message, errObj)
        else if (meta) pluginLogger.error(message, meta)
        else pluginLogger.error(message)
      } else {
        pluginLogger.info(message, meta)
      }
    })

    this.registerNotificationHandler(STDIO_RPC_METHODS.PLUGIN_EVENT, (params, ctx) => {
      ctx.assertActive()
      const event = assertStringField(params, 'event')
      const scope =
        typeof params.scope === 'object' && params.scope !== null && !Array.isArray(params.scope)
          ? (params.scope as Record<string, string>)
          : undefined
      this.eventBroadcaster.emitPluginEvent({
        pluginId: ctx.caller.pluginId,
        event,
        payload: params.payload,
        ...(scope !== undefined ? { scope } : {})
      })
    })

    // 2. cap.cache.*
    this.registerHandler(STDIO_RPC_METHODS.CAP_CACHE_GET, (params, ctx): JsonValue => {
      const tier = assertCacheTier(params.tier)
      const key = assertCacheKey(params.key)
      const pluginId = ctx.caller.pluginId
      if (tier === 'memory') {
        const bucket = this.memoryCaches.get(pluginId)
        const entry = bucket?.get(key)
        if (!entry) return { hit: false }
        if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
          bucket?.delete(key)
          return { hit: false }
        }
        return { hit: true, value: (entry.value === undefined ? null : entry.value) as JsonValue }
      }

      const overlay = this.getActiveOverlay(ctx.caller)
      if (overlay) {
        if (overlay.persistCacheOverlay.has(key)) {
          const staged = overlay.persistCacheOverlay.get(key) ?? null
          if (!staged || (staged.expiresAt !== undefined && staged.expiresAt <= Date.now())) {
            overlay.persistCacheOverlay.set(key, null)
            return { hit: false }
          }
          return { hit: true, value: (staged.value === undefined ? null : staged.value) as JsonValue }
        }
        if (overlay.persistCacheCleared) return { hit: false }
      }

      const bucket = this.readPersistCacheBucket(pluginId)
      const entry = bucket[key]
      if (!entry) return { hit: false }
      if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
        ctx.assertActive()
        if (overlay) {
          overlay.persistCacheOverlay.set(key, null)
        } else {
          delete bucket[key]
          this.writePersistCacheBucket(pluginId, bucket)
        }
        return { hit: false }
      }
      return { hit: true, value: (entry.value === undefined ? null : entry.value) as JsonValue }
    })

    this.registerHandler(STDIO_RPC_METHODS.CAP_CACHE_SET, (params, ctx) => {
      const tier = assertCacheTier(params.tier)
      const key = assertCacheKey(params.key)
      const ttlMs = params.ttlMs
      if (ttlMs !== undefined && (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs < 0)) {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'ttlMs must be a non-negative finite number')
      }
      const entry: MemoryCacheEntry = {
        value: params.value,
        ...(ttlMs !== undefined ? { expiresAt: Date.now() + ttlMs } : {})
      }

      ctx.assertActive()
      const pluginId = ctx.caller.pluginId
      if (tier === 'memory') {
        let bucket = this.memoryCaches.get(pluginId)
        if (!bucket) {
          bucket = new Map()
          this.memoryCaches.set(pluginId, bucket)
        }
        if (bucket.size >= MAX_PLUGIN_CACHE_ENTRIES && !bucket.has(key)) {
          const oldest = bucket.keys().next().value
          if (oldest !== undefined) bucket.delete(oldest)
        }
        bucket.set(key, entry)
        return null
      }

      const overlay = this.getActiveOverlay(ctx.caller)
      if (overlay) {
        overlay.persistCacheOverlay.set(key, entry)
        return null
      }

      const bucket = this.readPersistCacheBucket(pluginId)
      const keys = Object.keys(bucket)
      if (keys.length >= MAX_PLUGIN_CACHE_ENTRIES && !(key in bucket)) {
        delete bucket[keys[0]]
      }
      bucket[key] = entry
      this.writePersistCacheBucket(pluginId, bucket)
      return null
    })

    this.registerHandler(STDIO_RPC_METHODS.CAP_CACHE_DELETE, (params, ctx) => {
      const tier = assertCacheTier(params.tier)
      const key = assertCacheKey(params.key)
      ctx.assertActive()
      const pluginId = ctx.caller.pluginId
      if (tier === 'memory') {
        this.memoryCaches.get(pluginId)?.delete(key)
        return null
      }
      const overlay = this.getActiveOverlay(ctx.caller)
      if (overlay) {
        overlay.persistCacheOverlay.set(key, null)
        return null
      }
      const bucket = this.readPersistCacheBucket(pluginId)
      if (key in bucket) {
        delete bucket[key]
        this.writePersistCacheBucket(pluginId, bucket)
      }
      return null
    })

    this.registerHandler(STDIO_RPC_METHODS.CAP_CACHE_CLEAR, (params, ctx) => {
      const tier = assertCacheTier(params.tier)
      ctx.assertActive()
      if (tier === 'memory') {
        this.clearMemoryCache(ctx.caller.pluginId)
      } else {
        const overlay = this.getActiveOverlay(ctx.caller)
        if (overlay) {
          overlay.persistCacheCleared = true
          overlay.persistCacheOverlay.clear()
        } else {
          this.clearPersistCache(ctx.caller.pluginId)
        }
      }
      return null
    })

    // 3. cap.storage.* (zero await between synchronous assertActive and SQLite Tx)
    const store = this.storageBackend

    this.registerHandler(STDIO_RPC_METHODS.CAP_STORAGE_KV_GET, (params, ctx) => {
      const key = assertStringField(params, 'key')
      ctx.assertActive()
      return (this.readMergedKv(ctx.caller, key) ?? null) as unknown as JsonValue
    })

    this.registerHandler(STDIO_RPC_METHODS.CAP_STORAGE_KV_SET, (params, ctx) => {
      const key = assertStringField(params, 'key')
      ctx.assertActive()
      const overlay = this.getActiveOverlay(ctx.caller)
      if (!overlay) {
        return store.setKv(ctx.caller.pluginId, key, params.value)
      }
      const revision = overlay.nextVirtualRev--
      overlay.kvOverlay.set(key, { value: params.value, revision, updatedAt: Date.now() })
      overlay.storageOps.push({ op: 'setKv', key, value: params.value })
      return { revision }
    })

    this.registerHandler(STDIO_RPC_METHODS.CAP_STORAGE_KV_DELETE, (params, ctx) => {
      const key = assertStringField(params, 'key')
      ctx.assertActive()
      const overlay = this.getActiveOverlay(ctx.caller)
      if (!overlay) {
        store.deleteKv(ctx.caller.pluginId, key)
        return null
      }
      overlay.kvOverlay.set(key, null)
      overlay.storageOps.push({ op: 'deleteKv', key })
      return null
    })

    this.registerHandler(STDIO_RPC_METHODS.CAP_STORAGE_KV_LIST, (params, ctx) => {
      const prefix = params.prefix === undefined ? undefined : assertStringField(params, 'prefix')
      ctx.assertActive()
      const base = store.listKv(ctx.caller.pluginId, prefix)
      const overlay = this.getActiveOverlay(ctx.caller)
      if (!overlay || overlay.kvOverlay.size === 0) {
        return base as unknown as JsonValue
      }
      const merged = new Map(base.map((item) => [item.key, item.record]))
      for (const [k, v] of overlay.kvOverlay.entries()) {
        if (prefix !== undefined && !k.startsWith(prefix)) continue
        if (v === null) merged.delete(k)
        else merged.set(k, v)
      }
      return [...merged.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, record]) => ({ key: k, record })) as unknown as JsonValue
    })

    this.registerHandler(STDIO_RPC_METHODS.CAP_STORAGE_ENTITY_GET, (params, ctx) => {
      const entityType = assertValidEntityType(assertStringField(params, 'entityType'))
      const entityId = assertStringField(params, 'entityId')
      this.assertEntityScope(ctx, entityType, entityId)
      const namespace = assertStringField(params, 'namespace')
      const key = assertStringField(params, 'key')
      ctx.assertActive()
      return (this.readMergedEntity(ctx.caller, entityType, entityId, namespace, key) ?? null) as unknown as JsonValue
    })

    this.registerHandler(STDIO_RPC_METHODS.CAP_STORAGE_ENTITY_SET, (params, ctx) => {
      const entityType = assertValidEntityType(assertStringField(params, 'entityType'))
      const entityId = assertStringField(params, 'entityId')
      this.assertEntityScope(ctx, entityType, entityId)
      const namespace = assertStringField(params, 'namespace')
      const key = assertStringField(params, 'key')
      ctx.assertActive()
      const overlay = this.getActiveOverlay(ctx.caller)
      if (!overlay) {
        return store.setEntity(ctx.caller.pluginId, entityType, entityId, namespace, key, params.value)
      }
      store.assertEntityExists?.(entityType, entityId)
      const revision = overlay.nextVirtualRev--
      overlay.entityOverlay.set(stagedEntityMapKey(entityType, entityId, namespace, key), {
        entityType,
        entityId,
        namespace,
        key,
        record: { value: params.value, revision, updatedAt: Date.now() }
      })
      overlay.storageOps.push({ op: 'setEntity', entityType, entityId, namespace, key, value: params.value })
      return { revision }
    })

    this.registerHandler(STDIO_RPC_METHODS.CAP_STORAGE_ENTITY_DELETE, (params, ctx) => {
      const entityType = assertValidEntityType(assertStringField(params, 'entityType'))
      const entityId = assertStringField(params, 'entityId')
      this.assertEntityScope(ctx, entityType, entityId)
      const namespace = assertStringField(params, 'namespace')
      const key = assertStringField(params, 'key')
      ctx.assertActive()
      const overlay = this.getActiveOverlay(ctx.caller)
      if (!overlay) {
        store.deleteEntity(ctx.caller.pluginId, entityType, entityId, namespace, key)
        return null
      }
      overlay.entityOverlay.set(stagedEntityMapKey(entityType, entityId, namespace, key), {
        entityType,
        entityId,
        namespace,
        key,
        record: null
      })
      overlay.storageOps.push({ op: 'deleteEntity', entityType, entityId, namespace, key })
      return null
    })

    this.registerHandler(STDIO_RPC_METHODS.CAP_STORAGE_ENTITY_LIST_BY_ENTITY, (params, ctx) => {
      const entityType = assertValidEntityType(assertStringField(params, 'entityType'))
      const entityId = assertStringField(params, 'entityId')
      this.assertEntityScope(ctx, entityType, entityId)
      const namespace = params.namespace === undefined ? undefined : assertStringField(params, 'namespace')
      ctx.assertActive()
      const base = store.listByEntity(ctx.caller.pluginId, entityType, entityId, namespace)
      const overlay = this.getActiveOverlay(ctx.caller)
      if (!overlay || overlay.entityOverlay.size === 0) {
        return base as unknown as JsonValue
      }
      const merged = new Map<
        string,
        { readonly namespace: string; readonly key: string; readonly record: PluginStoredRecord }
      >(base.map((item) => [`${item.namespace}\0${item.key}`, item]))
      for (const entry of overlay.entityOverlay.values()) {
        if (entry.entityType !== entityType || entry.entityId !== entityId) continue
        if (namespace !== undefined && entry.namespace !== namespace) continue
        const mapKey = `${entry.namespace}\0${entry.key}`
        if (entry.record === null) merged.delete(mapKey)
        else merged.set(mapKey, { namespace: entry.namespace, key: entry.key, record: entry.record })
      }
      return [...merged.values()].sort(
        (a, b) => a.namespace.localeCompare(b.namespace) || a.key.localeCompare(b.key)
      ) as unknown as JsonValue
    })

    this.registerHandler(STDIO_RPC_METHODS.CAP_STORAGE_ENTITY_LIST_BY_ENTITIES, (params, ctx) => {
      const entityType = assertValidEntityType(assertStringField(params, 'entityType'))
      if (!Array.isArray(params.entityIds)) {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Expected array for "entityIds"')
      }
      const entityIds = params.entityIds.map((id) => {
        if (typeof id !== 'string') {
          throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Each entityId must be a string')
        }
        this.assertEntityScope(ctx, entityType, id)
        return id
      })
      const namespace = assertStringField(params, 'namespace')
      const key = params.key === undefined ? undefined : assertStringField(params, 'key')
      ctx.assertActive()
      const base = store.listByEntities(ctx.caller.pluginId, entityType, entityIds, namespace, key)
      const overlay = this.getActiveOverlay(ctx.caller)
      if (!overlay || overlay.entityOverlay.size === 0) {
        return base as unknown as JsonValue
      }
      const wantedIds = new Set(entityIds)
      const result: Record<string, Array<{ readonly key: string; readonly record: PluginStoredRecord }>> = {}
      const perEntity = new Map<string, Map<string, PluginStoredRecord>>()
      for (const [eid, rows] of Object.entries(base)) {
        perEntity.set(eid, new Map(rows.map((r) => [r.key, r.record])))
      }
      for (const entry of overlay.entityOverlay.values()) {
        if (entry.entityType !== entityType || !wantedIds.has(entry.entityId) || entry.namespace !== namespace) continue
        if (key !== undefined && entry.key !== key) continue
        const map = perEntity.get(entry.entityId) ?? new Map<string, PluginStoredRecord>()
        if (entry.record === null) map.delete(entry.key)
        else map.set(entry.key, entry.record)
        perEntity.set(entry.entityId, map)
      }
      for (const [eid, map] of perEntity.entries()) {
        if (map.size > 0) {
          result[eid] = [...map.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, record]) => ({ key: k, record }))
        }
      }
      return result as unknown as JsonValue
    })

    this.registerHandler(STDIO_RPC_METHODS.CAP_STORAGE_BATCH, (params, ctx) => {
      if (!Array.isArray(params.ops)) {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Expected array for "ops"')
      }
      for (const rawOp of params.ops) {
        if (typeof rawOp === 'object' && rawOp !== null && !Array.isArray(rawOp)) {
          const op = rawOp as Record<string, unknown>
          if (op.op === 'assertEntityRevision' || op.op === 'setEntity' || op.op === 'deleteEntity') {
            const entityType = assertValidEntityType(assertStringField(op, 'entityType'))
            const entityId = assertStringField(op, 'entityId')
            this.assertEntityScope(ctx, entityType, entityId)
          }
        }
      }
      ctx.assertActive()
      const ops = params.ops as unknown as readonly PluginStorageBatchOp[]
      const overlay = this.getActiveOverlay(ctx.caller)
      if (!overlay) {
        store.executeBatch(ctx.caller.pluginId, ops)
        return null
      }
      this.stageBatchOps(ctx.caller, overlay, ops)
      return null
    })

    // 4. cap.network.fetch & cap.network.stream
    this.registerHandler(STDIO_RPC_METHODS.CAP_NETWORK_FETCH, async (params, ctx) => {
      const url = assertStringField(params, 'url')
      const method = params.method === undefined ? undefined : assertStringField(params, 'method')
      const headers = parseHeadersMap(params.headers)
      const body = decodeRequestBody(params.body)
      const connectionId = params.connectionId === undefined ? undefined : assertStringField(params, 'connectionId')
      const redirect = parseRedirectMode(params.redirect)
      const timeoutMs =
        typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs) ? params.timeoutMs : undefined

      const res = await this.options.networkBroker.fetch({
        pluginId: ctx.caller.pluginId,
        generation: ctx.caller.generation,
        url,
        ...(method !== undefined ? { method } : {}),
        ...(headers !== undefined ? { headers } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(connectionId !== undefined ? { connectionId } : {}),
        ...(redirect !== undefined ? { redirect } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        signal: ctx.signal
      })

      return {
        status: res.status,
        headers: { ...res.headers },
        bodyEncoding: 'base64',
        body: res.body.byteLength > 0 ? Buffer.from(res.body).toString('base64') : ''
      }
    })

    this.registerStreamHandler(STDIO_RPC_METHODS.CAP_NETWORK_STREAM, async (params, sink, ctx) => {
      const url = assertStringField(params, 'url')
      const method = params.method === undefined ? undefined : assertStringField(params, 'method')
      const headers = parseHeadersMap(params.headers)
      const body = decodeRequestBody(params.body)
      const connectionId = params.connectionId === undefined ? undefined : assertStringField(params, 'connectionId')
      const redirect = parseRedirectMode(params.redirect)
      const timeoutMs =
        typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs) ? params.timeoutMs : undefined

      const adaptedSink: RpcStreamSink = {
        push: async (frame) => {
          if (
            typeof frame === 'object' &&
            frame !== null &&
            !Array.isArray(frame) &&
            frame.type === 'chunk' &&
            typeof frame.data === 'string'
          ) {
            await sink.push({ type: 'chunk', encoding: 'base64', data: frame.data })
            return
          }
          await sink.push(frame)
        }
      }

      await this.options.networkBroker.stream(
        {
          pluginId: ctx.caller.pluginId,
          generation: ctx.caller.generation,
          url,
          ...(method !== undefined ? { method } : {}),
          ...(headers !== undefined ? { headers } : {}),
          ...(body !== undefined ? { body } : {}),
          ...(connectionId !== undefined ? { connectionId } : {}),
          ...(redirect !== undefined ? { redirect } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          signal: ctx.signal
        },
        adaptedSink
      )
      return null
    })

    logger.debug('Registered Phase 1 built-in capability handlers')
  }

  beginStagedWrites(pluginId: string, generation: number): void {
    this.stagedWrites.set(stagedKey(pluginId, generation), {
      storageOps: [],
      kvOverlay: new Map(),
      entityOverlay: new Map(),
      persistCacheCleared: false,
      persistCacheOverlay: new Map(),
      nextVirtualRev: -1,
      sqlCommitted: false
    })
  }

  commitStagedWritesTx(tx: DbOrTx, pluginId: string, generation: number): void {
    const key = stagedKey(pluginId, generation)
    const overlay = this.stagedWrites.get(key)
    if (!overlay || overlay.sqlCommitted) return
    if (overlay.storageOps.length > 0) {
      if (this.storageBackend.executeBatchTx) {
        this.storageBackend.executeBatchTx(tx, pluginId, overlay.storageOps)
      } else {
        this.storageBackend.executeBatch(pluginId, overlay.storageOps)
      }
    }
    overlay.sqlCommitted = true
  }

  flushStagedPersistCache(pluginId: string, generation: number): void {
    const key = stagedKey(pluginId, generation)
    const overlay = this.stagedWrites.get(key)
    if (!overlay) return
    this.stagedWrites.delete(key)
    if (!overlay.persistCacheCleared && overlay.persistCacheOverlay.size === 0) return

    const bucket = overlay.persistCacheCleared ? {} : this.readPersistCacheBucket(pluginId)
    for (const [k, entry] of overlay.persistCacheOverlay.entries()) {
      if (entry === null) {
        delete bucket[k]
      } else {
        const keys = Object.keys(bucket)
        if (keys.length >= MAX_PLUGIN_CACHE_ENTRIES && !(k in bucket)) {
          delete bucket[keys[0]]
        }
        bucket[k] = entry
      }
    }
    if (Object.keys(bucket).length === 0) {
      this.clearPersistCache(pluginId)
    } else {
      this.writePersistCacheBucket(pluginId, bucket)
    }
  }

  commitStagedWrites(pluginId: string, generation: number): void {
    const overlay = this.stagedWrites.get(stagedKey(pluginId, generation))
    if (!overlay) return
    if (overlay.storageOps.length > 0 && !overlay.sqlCommitted) {
      if (this.storageBackend.executeBatchTx) {
        application.get('DbService').withWriteTx((tx) => this.commitStagedWritesTx(tx, pluginId, generation))
      } else {
        this.storageBackend.executeBatch(pluginId, overlay.storageOps)
        overlay.sqlCommitted = true
      }
    }
    this.flushStagedPersistCache(pluginId, generation)
  }

  discardStagedWrites(pluginId: string, generation?: number): void {
    if (generation !== undefined) {
      this.stagedWrites.delete(stagedKey(pluginId, generation))
      return
    }
    const prefix = `${pluginId}:`
    for (const key of this.stagedWrites.keys()) {
      if (key.startsWith(prefix)) {
        this.stagedWrites.delete(key)
      }
    }
  }

  private getActiveOverlay(caller: VerifiedCaller): StagedGenerationOverlay | undefined {
    const overlay = this.stagedWrites.get(stagedKey(caller.pluginId, caller.generation))
    return overlay && !overlay.sqlCommitted ? overlay : undefined
  }

  private readMergedKv(caller: VerifiedCaller, key: string): PluginStoredRecord | undefined {
    const overlay = this.getActiveOverlay(caller)
    if (overlay && overlay.kvOverlay.has(key)) {
      return overlay.kvOverlay.get(key) ?? undefined
    }
    return this.storageBackend.getKv(caller.pluginId, key)
  }

  private readMergedEntity(
    caller: VerifiedCaller,
    entityType: EntityType,
    entityId: string,
    namespace: string,
    key: string
  ): PluginStoredRecord | undefined {
    const overlay = this.getActiveOverlay(caller)
    if (overlay) {
      const mKey = stagedEntityMapKey(entityType, entityId, namespace, key)
      if (overlay.entityOverlay.has(mKey)) {
        return overlay.entityOverlay.get(mKey)?.record ?? undefined
      }
    }
    return this.storageBackend.getEntity(caller.pluginId, entityType, entityId, namespace, key)
  }

  private stageBatchOps(
    caller: VerifiedCaller,
    overlay: StagedGenerationOverlay,
    ops: readonly PluginStorageBatchOp[]
  ): void {
    const now = Date.now()
    for (const item of ops) {
      switch (item.op) {
        case 'assertKvRevision': {
          const current = this.readMergedKv(caller, item.key)
          const actual = current?.revision ?? null
          if (actual !== item.expectedRevision) {
            throw new PluginError(
              PluginErrorCode.CONFLICT,
              `KV revision conflict for key "${item.key}": expected ${String(item.expectedRevision)}, actual ${String(actual)}`,
              { outcome: 'response-received' }
            )
          }
          if (!overlay.kvOverlay.has(item.key)) {
            overlay.storageOps.push(item)
          }
          break
        }
        case 'setKv': {
          const revision = overlay.nextVirtualRev--
          overlay.kvOverlay.set(item.key, { value: item.value, revision, updatedAt: now })
          overlay.storageOps.push(item)
          break
        }
        case 'deleteKv':
          overlay.kvOverlay.set(item.key, null)
          overlay.storageOps.push(item)
          break
        case 'assertEntityRevision': {
          const current = this.readMergedEntity(caller, item.entityType, item.entityId, item.namespace, item.key)
          const actual = current?.revision ?? null
          if (actual !== item.expectedRevision) {
            throw new PluginError(
              PluginErrorCode.CONFLICT,
              `Entity state revision conflict for "${item.entityType}:${item.entityId}:${item.namespace}:${item.key}": expected ${String(item.expectedRevision)}, actual ${String(actual)}`,
              { outcome: 'response-received' }
            )
          }
          const mKey = stagedEntityMapKey(item.entityType, item.entityId, item.namespace, item.key)
          if (!overlay.entityOverlay.has(mKey)) {
            overlay.storageOps.push(item)
          }
          break
        }
        case 'setEntity': {
          this.storageBackend.assertEntityExists?.(item.entityType, item.entityId)
          const revision = overlay.nextVirtualRev--
          overlay.entityOverlay.set(stagedEntityMapKey(item.entityType, item.entityId, item.namespace, item.key), {
            entityType: item.entityType,
            entityId: item.entityId,
            namespace: item.namespace,
            key: item.key,
            record: { value: item.value, revision, updatedAt: now }
          })
          overlay.storageOps.push(item)
          break
        }
        case 'deleteEntity':
          overlay.entityOverlay.set(stagedEntityMapKey(item.entityType, item.entityId, item.namespace, item.key), {
            entityType: item.entityType,
            entityId: item.entityId,
            namespace: item.namespace,
            key: item.key,
            record: null
          })
          overlay.storageOps.push(item)
          break
      }
    }
  }

  private readPersistCacheBucket(pluginId: string): Record<string, MemoryCacheEntry> {
    const all = this.persistCache.getAll()
    return { ...all?.[pluginId] }
  }

  private writePersistCacheBucket(pluginId: string, bucket: Record<string, MemoryCacheEntry>): void {
    const all = { ...this.persistCache.getAll() }
    all[pluginId] = bucket
    this.persistCache.setAll(all)
  }

  private assertEntityScope(ctx: CapabilityCallContext, entityType: EntityType, entityId: string): void {
    const allowed = this.options.isEntityScopeAllowed
      ? this.options.isEntityScopeAllowed(ctx.caller, ctx.policy, entityType, entityId)
      : Boolean(ctx.policy.allowedEntityScopes?.[entityType]?.includes(entityId))
    if (!allowed) {
      throw new PluginError(
        PluginErrorCode.PERMISSION_DENIED,
        `Plugin "${ctx.caller.pluginId}" lacks scope for ${entityType}:${entityId}`,
        { outcome: 'not-dispatched' }
      )
    }
  }
}

function assertCacheTier(tier: unknown): 'memory' | 'persist' {
  if (tier === 'memory' || tier === 'persist') return tier
  throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Cache tier must be "memory" or "persist"', {
    outcome: 'not-dispatched'
  })
}

function assertValidEntityType(entityType: string): EntityType {
  const parsed = EntityTypeSchema.safeParse(entityType)
  if (!parsed.success) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid entity type "${entityType}"`, {
      outcome: 'not-dispatched'
    })
  }
  return parsed.data
}

function parseRedirectMode(value: unknown): 'error' | 'follow' | 'manual' | undefined {
  if (value === undefined) return undefined
  if (value === 'error' || value === 'follow' || value === 'manual') return value
  throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid redirect mode "${String(value)}"`, {
    outcome: 'not-dispatched'
  })
}

function assertCacheKey(key: unknown): string {
  if (typeof key !== 'string' || key.length === 0 || key.length > 256) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Cache key must be a non-empty string <= 256 characters', {
      outcome: 'not-dispatched'
    })
  }
  return key
}
