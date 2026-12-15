import { mkdirSync } from 'node:fs'
import path from 'node:path'

import { application } from '@application'
import {
  assertValidPluginId,
  type Disposable,
  PluginError,
  PluginErrorCode,
  toDisposable
} from '@cherrystudio/plugin-sdk'
import type {
  EffectivePolicy,
  HostRpcBinding,
  JsonObject,
  JsonValue,
  RpcPeer,
  RpcSandboxInstance,
  SandboxCompletion,
  SandboxInstance,
  SandboxSpec
} from '@cherrystudio/sandbox/types'
import type { DbOrTx } from '@data/db/types'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { ProxyService } from '@main/services/proxy/ProxyService'
import type { SandboxService } from '@main/services/SandboxService'
import { type EntityType, EntityTypeSchema } from '@shared/data/types/entityType'

import {
  isRpcStreamFrame,
  isStreamErrorFrame,
  type PluginDeactivateReason,
  type RegisteredHookTap,
  STDIO_RPC_METHODS
} from '../sandboxEntries/protocol'
import {
  type CapabilityEventBroadcaster,
  type CapabilityPersistCacheAdapter,
  CapabilityRouter,
  type PluginStorageBackend
} from './CapabilityRouter'
import {
  collectHostInternalLoopbackPorts,
  createPreferenceTlsPolicyProvider,
  type CustomCaFileInspection,
  inspectCustomCaFile as inspectCustomCaFileFromBoundary,
  type TlsPolicyProvider
} from './hostBoundaryResolvers'
import {
  type PluginBrokerRoutingSnapshot,
  type PluginConnectionResolution,
  PluginNetworkBroker,
  type PluginNetworkBrokerOptions
} from './PluginNetworkBroker'
import { DEFAULT_TLS_TRUST_POLICY, type TlsTrustPolicy } from './pure/certValidation'
import { toSanitizedPluginError } from './pure/errorMapping'
import {
  mintVerifiedCaller,
  type PluginActivationTarget,
  type PluginPolicySnapshot,
  type VerifiedCaller
} from './types'

const logger = loggerService.withContext('PluginHostService')

export const DEFAULT_BUCKET1_IDLE_TIMEOUT_MS = 5 * 60 * 1000 // 5 minutes
export const DEFAULT_STARTUP_TIMEOUT_MS = 15_000
export const DEFAULT_STOP_GRACE_MS = 2_000
export const DEFAULT_STOP_TIMEOUT_MS = 5_000

const EMPTY_POLICY: PluginPolicySnapshot = {
  capabilityGrants: [],
  networkGrants: []
}

export interface PluginHostLifecycleBridge {
  isGenerationActive(pluginId: string, generation: number): boolean
  onPluginCrashed(pluginId: string, generation: number, error: string, exitCode?: number): void
}

export type PluginConnectionResolver = (
  pluginId: string,
  connectionId: string
) => Promise<PluginConnectionResolution | null> | PluginConnectionResolution | null

export type PluginEntityScopeResolver = (
  pluginId: string,
  entityType: EntityType,
  entityId: string,
  generation?: number
) => boolean

export interface PluginConnectionSecretHeaderSpec {
  readonly secretKey: string
  readonly prefix?: string
}

export interface PluginConnectionRegistrationSpec {
  readonly baseUrl: string
  readonly headers?: Readonly<Record<string, string>>
  readonly secretHeaders?: Readonly<Record<string, PluginConnectionSecretHeaderSpec>>
}

export interface PluginHostServiceOptions {
  readonly sandboxService?: Pick<SandboxService, 'getHostSupport' | 'createNodeSpec' | 'start'>
  readonly proxyService?: {
    readonly appliedProxyKey: ProxyService['appliedProxyKey']
    readonly createScopedDispatcher: (
      options?: Parameters<ProxyService['createScopedDispatcher']>[0],
      snapshot?: PluginBrokerRoutingSnapshot
    ) => ReturnType<ProxyService['createScopedDispatcher']>
    readonly resolveActiveUpstreamProxyUrl?: ProxyService['resolveActiveUpstreamProxyUrl']
    readonly getNodeRoutingSnapshot?: () => PluginBrokerRoutingSnapshot | undefined
    readonly ensureNodeRoutingReady?: () => Promise<PluginBrokerRoutingSnapshot>
  }
  readonly pluginsRoot?: string
  readonly sandboxPluginDir?: string
  readonly storageDir?: string
  readonly getTlsPolicy?: () => TlsTrustPolicy
  readonly resolveConnection?: PluginNetworkBrokerOptions['resolveConnection']
  readonly getInternalLoopbackPorts?: PluginNetworkBrokerOptions['getInternalLoopbackPorts']
  readonly dnsLookupFn?: PluginNetworkBrokerOptions['dnsLookupFn']
  readonly idleTimeoutMs?: number
  readonly storageBackend?: PluginStorageBackend
  readonly persistCache?: CapabilityPersistCacheAdapter
  readonly eventBroadcaster?: CapabilityEventBroadcaster
}

interface WorkerLeaseRecord {
  readonly pluginId: string
  readonly generation: number
  lastActiveAt: number
}

interface Bucket1Lease {
  readonly instance: RpcSandboxInstance
  readonly boundCallers: Map<string, VerifiedCaller>
  readonly workers: Map<string, WorkerLeaseRecord>
  effectivePolicy?: EffectivePolicy
  idleSince: number | null
  idleTimer: ReturnType<typeof setTimeout> | null
  intentionalStop: boolean
}

interface DedicatedLease {
  readonly key: string
  readonly pluginId: string
  readonly generation: number
  readonly instance: SandboxInstance
  readonly boundCallers: Map<string, VerifiedCaller>
  effectivePolicy?: EffectivePolicy
  lastActiveAt: number
  intentionalStop: boolean
}

const SANDBOX_RPC_LIMITS = {
  maxFrameBytes: 8 * 1024 * 1024,
  maxBufferedBytes: 16 * 1024 * 1024
} as const

function parseHookTaps(raw: { hookTokenIds?: unknown; hookTaps?: unknown } | null): {
  readonly hookTokenIds: readonly string[]
  readonly hookTaps: readonly RegisteredHookTap[]
} {
  const hookTokenIds = Array.isArray(raw?.hookTokenIds) ? raw.hookTokenIds.map(String) : []
  const hookTaps: RegisteredHookTap[] = Array.isArray(raw?.hookTaps)
    ? raw.hookTaps
        .filter(
          (item): item is { tapId: unknown; tokenId: unknown } =>
            typeof item === 'object' && item !== null && 'tapId' in item && 'tokenId' in item
        )
        .map((item) => ({ tapId: String(item.tapId), tokenId: String(item.tokenId) }))
    : hookTokenIds.map((tokenId) => ({ tapId: tokenId, tokenId }))
  return { hookTokenIds, hookTaps }
}
function workerKey(pluginId: string, generation: number): string {
  return `${pluginId}:${generation}`
}

function extractCallerIdentity(params: JsonObject): { readonly pluginId: string; readonly generation: number } | null {
  const raw = params.__caller
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec.pluginId !== 'string') return null
  if (typeof rec.generation !== 'number' || !Number.isSafeInteger(rec.generation) || rec.generation <= 0) return null
  return { pluginId: rec.pluginId, generation: rec.generation }
}

function stripCallerParam(params: JsonObject): JsonObject {
  if (!('__caller' in params)) return params
  const copy: JsonObject = {}
  for (const [k, v] of Object.entries(params)) {
    if (k !== '__caller') copy[k] = v
  }
  return copy
}

function throwIfActivationAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  throw new PluginError(PluginErrorCode.CANCELLED, 'Plugin activation aborted', { outcome: 'not-dispatched' })
}

async function awaitActivationStep<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfActivationAborted(signal)
  if (!signal) return await promise
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new PluginError(PluginErrorCode.CANCELLED, 'Plugin activation aborted', { outcome: 'not-dispatched' }))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

function isPolicyUnsupportedError(err: unknown): err is Error & { readonly code: string } {
  return err instanceof Error && (err as { code?: unknown }).code === 'POLICY_UNSUPPORTED'
}

function normalizeHostSandboxError(err: unknown, fallbackMessage: string): PluginError {
  if (err instanceof PluginError) return err
  if (isPolicyUnsupportedError(err)) {
    return new PluginError('POLICY_UNSUPPORTED', err.message, { outcome: 'not-dispatched', cause: err })
  }
  const message = err instanceof Error ? err.message : String(err)
  return new PluginError(PluginErrorCode.UNAVAILABLE, `${fallbackMessage}: ${message}`, {
    outcome: 'not-dispatched',
    cause: err
  })
}

/**
 * Layer 1A sandbox host service (`@DependsOn(['SandboxService', 'ProxyService'])`).
 * Owns Bucket 1 shared sandbox lease, Bucket 2..k dedicated sandbox leases,
 * `CapabilityRouter`, `PluginStorageStore`, and `PluginNetworkBroker`.
 * Never depends on `WindowManager`, `PluginRegistryService`, or Layer 2 services.
 */
@Injectable('PluginHostService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['SandboxService', 'ProxyService'])
export class PluginHostService extends BaseService {
  readonly networkBroker: PluginNetworkBroker
  readonly capabilityRouter: CapabilityRouter

  private readonly pluginDefaultPolicies = new Map<string, PluginPolicySnapshot>()
  private readonly pluginPoliciesByGen = new Map<string, PluginPolicySnapshot>()
  private readonly pluginConnections = new Map<string, Map<string, PluginConnectionRegistrationSpec>>()
  private readonly connectionResolvers = new Set<PluginConnectionResolver>()
  private readonly entityScopeBindings = new Map<string, Map<EntityType, Map<string, number>>>()
  private readonly entityScopeResolvers = new Set<PluginEntityScopeResolver>()
  private readonly internalLoopbackPortProviders = new Set<() => Iterable<number>>()
  private readonly activeWorkerKeys = new Set<string>()
  private readonly dedicatedLeases = new Map<string, DedicatedLease>()
  private readonly idleTimeoutMs: number

  private lifecycleBridge: PluginHostLifecycleBridge | null = null
  private tlsPolicyProvider: TlsPolicyProvider | null = null
  private bucket1Lease: Bucket1Lease | null = null
  private bucket1LaunchPromise: Promise<Bucket1Lease> | null = null
  private stopping = false

  constructor(private readonly options: PluginHostServiceOptions = {}) {
    super()
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_BUCKET1_IDLE_TIMEOUT_MS

    const proxyFacade: PluginNetworkBrokerOptions['proxyService'] = {
      get appliedProxyKey() {
        return options.proxyService?.appliedProxyKey ?? application.get('ProxyService').appliedProxyKey
      },
      getNodeRoutingSnapshot: () =>
        options.proxyService
          ? options.proxyService.getNodeRoutingSnapshot?.()
          : application.get('ProxyService').getNodeRoutingSnapshot(),
      ensureNodeRoutingReady: () =>
        options.proxyService
          ? (options.proxyService.ensureNodeRoutingReady?.() ??
            Promise.resolve(
              options.proxyService.getNodeRoutingSnapshot?.() ?? {
                version: 0,
                key: options.proxyService.appliedProxyKey ?? 'uninitialized',
                endpoint: null,
                bypassRules: []
              }
            ))
          : application.get('ProxyService').ensureNodeRoutingReady(),
      createScopedDispatcher: (opts, snapshot) => this.getProxyService().createScopedDispatcher(opts, snapshot)
    }

    this.networkBroker = new PluginNetworkBroker({
      proxyService: proxyFacade,
      getTlsPolicy: () => this.getTlsPolicy(),
      resolvePluginPolicy: (pluginId, generation) => ({
        grants: this.getPluginPolicy(pluginId, generation).networkGrants
      }),
      resolveConnection: (pluginId, connectionId) => this.resolveConnection(pluginId, connectionId),
      getInternalLoopbackPorts: () => this.getInternalLoopbackPorts(),
      dnsLookupFn: options.dnsLookupFn
    })

    this.capabilityRouter = new CapabilityRouter({
      storageBackend: options.storageBackend,
      networkBroker: this.networkBroker,
      isGenerationActive: (pluginId, generation) => this.isGenerationActive(pluginId, generation),
      resolvePolicy: (pluginId, generation) => this.getPluginPolicy(pluginId, generation),
      isEntityScopeAllowed: (caller, _policy, entityType, entityId) =>
        this.isEntityScopeAllowed(caller.pluginId, caller.generation, entityType, entityId),
      persistCache: options.persistCache,
      eventBroadcaster: options.eventBroadcaster
    })
  }

  protected async onInit(): Promise<void> {
    this.stopping = false
    this.networkBroker.reopen()
    if (!this.options.getTlsPolicy && !this.tlsPolicyProvider) {
      this.tlsPolicyProvider = createPreferenceTlsPolicyProvider({
        bundleOutputPath: this.resolveCustomCaBundlePath()
      })
    }
  }

  protected async onStop(): Promise<void> {
    this.stopping = true
    this.tlsPolicyProvider?.dispose()
    this.tlsPolicyProvider = null
    this.entityScopeBindings.clear()
    this.capabilityRouter.abortAll()

    const stopTasks: Promise<unknown>[] = []
    if (this.bucket1Lease) {
      const lease = this.bucket1Lease
      this.clearBucket1IdleTimer(lease)
      this.bucket1Lease = null
      for (const key of lease.workers.keys()) {
        this.activeWorkerKeys.delete(key)
      }
      lease.workers.clear()
      lease.boundCallers.clear()
      lease.intentionalStop = true
      stopTasks.push(lease.instance.stop().catch((err) => logger.warn('Error stopping Bucket 1 sandbox', err as Error)))
    }

    for (const [key, lease] of this.dedicatedLeases.entries()) {
      this.activeWorkerKeys.delete(key)
      lease.boundCallers.clear()
      lease.intentionalStop = true
      stopTasks.push(
        lease.instance.stop().catch((err) => logger.warn(`Error stopping dedicated sandbox "${key}"`, err as Error))
      )
    }
    this.dedicatedLeases.clear()

    await Promise.allSettled(stopTasks)
    await this.networkBroker.dispose()
  }

  setLifecycleBridge(bridge: PluginHostLifecycleBridge | null): void {
    this.lifecycleBridge = bridge
  }

  setPluginPolicy(pluginId: string, policy: PluginPolicySnapshot, generation?: number): void {
    assertValidPluginId(pluginId)
    if (generation !== undefined) {
      this.pluginPoliciesByGen.set(workerKey(pluginId, generation), policy)
      return
    }
    this.pluginDefaultPolicies.set(pluginId, policy)
  }

  getPluginPolicy(pluginId: string, generation?: number): PluginPolicySnapshot {
    if (generation !== undefined) {
      const genPolicy = this.pluginPoliciesByGen.get(workerKey(pluginId, generation))
      if (genPolicy) return genPolicy
    }
    return this.pluginDefaultPolicies.get(pluginId) ?? EMPTY_POLICY
  }

  removePluginPolicy(pluginId: string, generation?: number): void {
    if (generation !== undefined) {
      this.pluginPoliciesByGen.delete(workerKey(pluginId, generation))
      return
    }
    this.pluginDefaultPolicies.delete(pluginId)
    const prefix = `${pluginId}:`
    for (const key of this.pluginPoliciesByGen.keys()) {
      if (key.startsWith(prefix)) {
        this.pluginPoliciesByGen.delete(key)
      }
    }
  }

  clearPluginRuntimeData(pluginId: string): void {
    this.capabilityRouter.abortPlugin(pluginId)
    this.capabilityRouter.clearCaches(pluginId)
    this.capabilityRouter.discardStagedWrites(pluginId)
  }

  purgePluginData(pluginId: string): void {
    this.capabilityRouter.discardStagedWrites(pluginId)
    this.capabilityRouter.purgePlugin(pluginId)
    this.removePluginPolicy(pluginId)
    this.pluginConnections.delete(pluginId)
    this.entityScopeBindings.delete(pluginId)
  }

  beginStagedWrites(pluginId: string, generation: number): void {
    this.capabilityRouter.beginStagedWrites(pluginId, generation)
  }

  commitStagedWritesTx(tx: DbOrTx, pluginId: string, generation: number): void {
    this.capabilityRouter.commitStagedWritesTx(tx, pluginId, generation)
  }

  flushStagedPersistCache(pluginId: string, generation: number): void {
    this.capabilityRouter.flushStagedPersistCache(pluginId, generation)
  }

  commitStagedWrites(pluginId: string, generation: number): void {
    this.capabilityRouter.commitStagedWrites(pluginId, generation)
  }

  discardStagedWrites(pluginId: string, generation: number): void {
    this.capabilityRouter.discardStagedWrites(pluginId, generation)
  }

  /** Binds a trusted entity scope lease (`entityType:entityId`) for a plugin until disposed. */
  bindEntityScope(pluginId: string, entityType: EntityType, entityId: string): Disposable {
    assertValidPluginId(pluginId)
    const validatedType = EntityTypeSchema.parse(entityType)
    if (typeof entityId !== 'string' || entityId.length === 0) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Entity ID must be a non-empty string', {
        outcome: 'not-dispatched'
      })
    }

    let byType = this.entityScopeBindings.get(pluginId)
    if (!byType) {
      byType = new Map()
      this.entityScopeBindings.set(pluginId, byType)
    }
    let counts = byType.get(validatedType)
    if (!counts) {
      counts = new Map()
      byType.set(validatedType, counts)
    }
    counts.set(entityId, (counts.get(entityId) ?? 0) + 1)

    let disposed = false
    return toDisposable(() => {
      if (disposed) return
      disposed = true
      const currentByType = this.entityScopeBindings.get(pluginId)
      const currentCounts = currentByType?.get(validatedType)
      const prevCount = currentCounts?.get(entityId) ?? 0
      if (!currentCounts || prevCount <= 0) return
      if (prevCount === 1) {
        currentCounts.delete(entityId)
        if (currentCounts.size === 0) {
          currentByType!.delete(validatedType)
          if (currentByType!.size === 0) {
            this.entityScopeBindings.delete(pluginId)
          }
        }
      } else {
        currentCounts.set(entityId, prevCount - 1)
      }
    })
  }

  /** Registers an IoC resolver supplying host-trusted entity scopes for sandboxed plugins. */
  registerEntityScopeResolver(resolver: PluginEntityScopeResolver): Disposable {
    this.entityScopeResolvers.add(resolver)
    return toDisposable(() => {
      this.entityScopeResolvers.delete(resolver)
    })
  }

  isEntityScopeAllowed(
    pluginId: string,
    generation: number | undefined,
    entityType: EntityType,
    entityId: string
  ): boolean {
    if (this.getPluginPolicy(pluginId, generation).allowedEntityScopes?.[entityType]?.includes(entityId)) {
      return true
    }
    if ((this.entityScopeBindings.get(pluginId)?.get(entityType)?.get(entityId) ?? 0) > 0) {
      return true
    }
    for (const resolver of this.entityScopeResolvers) {
      if (resolver(pluginId, entityType, entityId, generation)) {
        return true
      }
    }
    return false
  }

  /** Inspects and validates a user-selected PEM/CRT custom CA file before persisting its path. */
  inspectCustomCaFile(filePath: string): CustomCaFileInspection {
    return inspectCustomCaFileFromBoundary(filePath)
  }

  /** Registers an IoC resolver for dynamic plugin `connectionId` credentials and `baseUrl`. */
  registerConnectionResolver(resolver: PluginConnectionResolver): Disposable {
    this.connectionResolvers.add(resolver)
    return toDisposable(() => {
      this.connectionResolvers.delete(resolver)
    })
  }

  /** Registers a host-managed connection entry whose `secretHeaders` resolve from `pluginStorageService` at dispatch. */
  registerPluginConnection(pluginId: string, connectionId: string, spec: PluginConnectionRegistrationSpec): Disposable {
    assertValidPluginId(pluginId)
    let bucket = this.pluginConnections.get(pluginId)
    if (!bucket) {
      bucket = new Map()
      this.pluginConnections.set(pluginId, bucket)
    }
    bucket.set(connectionId, spec)
    return toDisposable(() => {
      const current = this.pluginConnections.get(pluginId)
      if (current?.get(connectionId) === spec) {
        current.delete(connectionId)
      }
    })
  }

  /** Registers a provider reporting live host loopback ports that sandboxed plugins must never reach. */
  registerInternalLoopbackPortsProvider(provider: () => Iterable<number>): Disposable {
    this.internalLoopbackPortProviders.add(provider)
    return toDisposable(() => {
      this.internalLoopbackPortProviders.delete(provider)
    })
  }

  isGenerationActive(pluginId: string, generation: number): boolean {
    if (this.stopping) return false
    if (this.lifecycleBridge) {
      return this.lifecycleBridge.isGenerationActive(pluginId, generation)
    }
    return this.activeWorkerKeys.has(workerKey(pluginId, generation))
  }

  getSandboxStatus(): {
    readonly bucket1Running: boolean
    readonly bucket1WorkerCount: number
    readonly dedicatedCount: number
    readonly bucket1EffectivePolicy?: EffectivePolicy
  } {
    return {
      bucket1Running: this.bucket1Lease !== null,
      bucket1WorkerCount: this.bucket1Lease?.workers.size ?? 0,
      dedicatedCount: this.dedicatedLeases.size,
      ...(this.bucket1Lease?.effectivePolicy !== undefined
        ? { bucket1EffectivePolicy: this.bucket1Lease.effectivePolicy }
        : {})
    }
  }

  getDedicatedEffectivePolicy(pluginId: string, generation: number): EffectivePolicy | undefined {
    return this.dedicatedLeases.get(workerKey(pluginId, generation))?.effectivePolicy
  }

  async activatePlugin(
    target: Exclude<PluginActivationTarget, { mode: 'in-process' }>,
    generation: number,
    signal?: AbortSignal
  ): Promise<{
    readonly hookTokenIds: readonly string[]
    readonly hookTaps: readonly RegisteredHookTap[]
    readonly effectivePolicy?: EffectivePolicy
  }> {
    assertValidPluginId(target.pluginId)
    if (this.stopping) {
      throw new PluginError(PluginErrorCode.UNAVAILABLE, 'PluginHostService is shutting down', {
        outcome: 'not-dispatched'
      })
    }
    throwIfActivationAborted(signal)
    if (target.policy) {
      this.setPluginPolicy(target.pluginId, target.policy, generation)
    }

    if (target.mode === 'sandbox-dedicated') {
      try {
        const launched = await this.launchDedicatedPlugin(target, generation, signal)
        return {
          hookTokenIds: launched.hookTokenIds,
          hookTaps: launched.hookTaps,
          effectivePolicy: launched.effectivePolicy
        }
      } catch (err) {
        this.removePluginPolicy(target.pluginId, generation)
        throw err
      }
    }

    let lease: Bucket1Lease
    try {
      lease = await awaitActivationStep(this.ensureBucket1Sandbox(), signal)
    } catch (err) {
      this.removePluginPolicy(target.pluginId, generation)
      throw err
    }
    this.clearBucket1IdleTimer(lease)
    lease.idleSince = null

    const key = workerKey(target.pluginId, generation)
    const caller = mintVerifiedCaller({
      pluginId: target.pluginId,
      generation,
      instanceId: lease.instance.id,
      ownerId: lease.instance.ownerId
    })

    lease.boundCallers.set(key, caller)
    lease.workers.set(key, {
      pluginId: target.pluginId,
      generation,
      lastActiveAt: Date.now()
    })
    this.activeWorkerKeys.add(key)

    try {
      const raw = (await lease.instance.rpc.request(
        STDIO_RPC_METHODS.PLUGIN_ACTIVATE,
        {
          pluginId: target.pluginId,
          generation,
          version: target.version,
          entryPath: target.entryPath,
          ...(target.pluginRoot !== undefined ? { pluginRoot: target.pluginRoot } : {}),
          ...(target.resourceLimits !== undefined
            ? { resourceLimits: target.resourceLimits as unknown as JsonObject }
            : {})
        },
        ...(signal ? [{ signal }] : [])
      )) as { hookTokenIds?: unknown; hookTaps?: unknown } | null
      throwIfActivationAborted(signal)

      const { hookTokenIds, hookTaps } = parseHookTaps(raw)
      return {
        hookTokenIds,
        hookTaps,
        ...(lease.effectivePolicy !== undefined ? { effectivePolicy: lease.effectivePolicy } : {})
      }
    } catch (err) {
      lease.boundCallers.delete(key)
      lease.workers.delete(key)
      this.activeWorkerKeys.delete(key)
      this.removePluginPolicy(target.pluginId, generation)
      if (lease.workers.size === 0) {
        lease.idleSince = Date.now()
        this.scheduleBucket1IdleTimer(lease)
      }
      throw toSanitizedPluginError(err, signal)
    }
  }

  async launchDedicatedPlugin(
    target: Extract<PluginActivationTarget, { mode: 'sandbox-dedicated' }>,
    generation: number,
    signal?: AbortSignal
  ): Promise<{
    readonly instance: SandboxInstance
    readonly effectivePolicy: EffectivePolicy
    readonly hookTokenIds: readonly string[]
    readonly hookTaps: readonly RegisteredHookTap[]
  }> {
    assertValidPluginId(target.pluginId)
    if (this.stopping) {
      throw new PluginError(PluginErrorCode.UNAVAILABLE, 'PluginHostService is shutting down', {
        outcome: 'not-dispatched'
      })
    }

    const sandboxService = this.getSandboxService()
    const support = sandboxService.getHostSupport()
    if (!support.supported) {
      throw new PluginError(
        PluginErrorCode.UNAVAILABLE,
        `Sandbox runtime is unavailable on this host: ${support.reason}`,
        { outcome: 'not-dispatched' }
      )
    }

    if (!target.executable && !target.args && !target.entryPath) {
      throw new PluginError(
        PluginErrorCode.INVALID_ARGUMENT,
        `Dedicated JS plugin "${target.pluginId}" requires entryPath`,
        { outcome: 'not-dispatched' }
      )
    }

    if (target.policy) {
      this.setPluginPolicy(target.pluginId, target.policy, generation)
    }

    try {
      throwIfActivationAborted(signal)
      const tlsPolicy = this.getTlsPolicy()
      let network: SandboxSpec['network'] = { mode: 'deny' }
      if (target.network?.mode === 'proxy') {
        const proxyService = this.getProxyService()
        const upstreamProxyUrl =
          typeof proxyService.resolveActiveUpstreamProxyUrl === 'function'
            ? await awaitActivationStep(proxyService.resolveActiveUpstreamProxyUrl(), signal)
            : undefined
        network = {
          mode: 'proxy',
          targets: target.network.targets,
          ...(upstreamProxyUrl !== undefined ? { upstreamProxyUrl } : {}),
          ...(upstreamProxyUrl !== undefined && tlsPolicy.mode === 'append-custom-ca'
            ? { upstreamProxyCa: tlsPolicy.rootCAs }
            : {})
        }
      }

      const sandboxPluginDir = this.resolveSandboxPluginDir()
      const supervisorEntryPath = path.join(sandboxPluginDir, 'extHostSupervisor.mjs')
      const pluginsParentRoot = path.dirname(target.pluginRoot)
      const cwd = target.cwd ?? target.pluginRoot

      const readSet = new Set<string>([sandboxPluginDir, target.pluginRoot, ...(target.read ?? [])])
      const env: Record<string, string> = { ...target.env }

      if (tlsPolicy.mode === 'append-custom-ca' && tlsPolicy.bundleFilePath) {
        readSet.add(tlsPolicy.bundleFilePath)
        env.NODE_EXTRA_CA_CERTS = tlsPolicy.bundleFilePath
        env.SSL_CERT_FILE = tlsPolicy.bundleFilePath
        env.REQUESTS_CA_BUNDLE = tlsPolicy.bundleFilePath
      }

      const channel = target.channel ?? 'stdio'
      const ownerId = `plugin-host:dedicated:${target.pluginId}:${generation}`
      const limits = {
        startupTimeoutMs: DEFAULT_STARTUP_TIMEOUT_MS,
        stopGraceMs: DEFAULT_STOP_GRACE_MS,
        stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS,
        ...target.limits
      }

      let spec: SandboxSpec
      if (target.executable) {
        spec = {
          ownerId,
          environmentId: 'native',
          runtimeProfileId: 'mxc-command-v1',
          command: {
            executable: target.executable,
            args: [...(target.args ?? [])],
            cwd,
            env
          },
          filesystem: {
            read: [...readSet],
            write: target.write ? [...target.write] : [],
            denyRead: target.denyRead ? [...target.denyRead] : [],
            denyWrite: target.denyWrite ? [...target.denyWrite] : []
          },
          network,
          channel,
          limits: {
            cleanupTimeoutMs: 5000,
            ioDrainTimeoutMs: 1000,
            ioBufferBytes: 65536,
            ...limits
          }
        }
      } else {
        spec = await awaitActivationStep(
          sandboxService.createNodeSpec({
            ownerId,
            channel,
            cwd,
            args: target.args ? [...target.args] : [supervisorEntryPath, '--plugins-root', pluginsParentRoot],
            read: [...readSet],
            write: target.write ? [...target.write] : [],
            denyRead: target.denyRead,
            denyWrite: target.denyWrite,
            env,
            network,
            limits
          }),
          signal
        )
      }

      throwIfActivationAborted(signal)

      const key = workerKey(target.pluginId, generation)
      const boundCallers = new Map<string, VerifiedCaller>()
      const onUnexpectedExit = (completion: SandboxCompletion) => {
        const activeLease = this.dedicatedLeases.get(key)
        if (!activeLease || activeLease.instance !== instance) return
        this.dedicatedLeases.delete(key)
        this.activeWorkerKeys.delete(key)
        boundCallers.clear()
        if (!this.stopping && !activeLease.intentionalStop) {
          this.lifecycleBridge?.onPluginCrashed(
            target.pluginId,
            generation,
            `Dedicated sandbox exited (${completion.reason})`,
            completion.target.exitCode
          )
        }
      }

      let instance: SandboxInstance
      let cleanupRpcBinding: (() => void) | undefined
      try {
        if (spec.channel === 'stdio') {
          const rpcBinding = this.createHostRpcBindingWithCleanup(ownerId, boundCallers, () => instance.id)
          cleanupRpcBinding = rpcBinding.dispose
          instance = sandboxService.start(spec as SandboxSpec & { channel: 'stdio' }, {
            rpc: rpcBinding.binding,
            ...(signal ? { signal } : {})
          })
        } else {
          instance = sandboxService.start(spec as SandboxSpec & { channel: 'none' }, signal ? { signal } : undefined)
        }
      } catch (err) {
        cleanupRpcBinding?.()
        throw normalizeHostSandboxError(err, `Failed to start dedicated sandbox for "${target.pluginId}"`)
      }

      const caller = mintVerifiedCaller({
        pluginId: target.pluginId,
        generation,
        instanceId: instance.id,
        ownerId
      })
      boundCallers.set(key, caller)
      this.activeWorkerKeys.add(key)

      const lease: DedicatedLease = {
        key,
        pluginId: target.pluginId,
        generation,
        instance,
        boundCallers,
        lastActiveAt: Date.now(),
        intentionalStop: false
      }
      this.dedicatedLeases.set(key, lease)
      void instance.completion
        .then((completion) => {
          cleanupRpcBinding?.()
          onUnexpectedExit(completion)
        })
        .catch(() => {
          cleanupRpcBinding?.()
        })

      try {
        const ready = await awaitActivationStep(instance.ready, signal)
        lease.effectivePolicy = ready.effectivePolicy

        let hookTokenIds: readonly string[] = []
        let hookTaps: readonly RegisteredHookTap[] = []
        if (instance.channel === 'stdio' && target.entryPath) {
          const raw = (await instance.rpc.request(
            STDIO_RPC_METHODS.PLUGIN_ACTIVATE,
            {
              pluginId: target.pluginId,
              generation,
              version: target.version,
              entryPath: target.entryPath,
              pluginRoot: target.pluginRoot,
              ...(target.resourceLimits !== undefined
                ? { resourceLimits: target.resourceLimits as unknown as JsonObject }
                : {})
            },
            ...(signal ? [{ signal }] : [])
          )) as { hookTokenIds?: unknown; hookTaps?: unknown } | null
          throwIfActivationAborted(signal)
          const parsed = parseHookTaps(raw)
          hookTokenIds = parsed.hookTokenIds
          hookTaps = parsed.hookTaps
        }

        return {
          instance,
          effectivePolicy: ready.effectivePolicy,
          hookTokenIds,
          hookTaps
        }
      } catch (err) {
        cleanupRpcBinding?.()
        this.dedicatedLeases.delete(key)
        this.activeWorkerKeys.delete(key)
        boundCallers.clear()
        lease.intentionalStop = true
        await instance.stop().catch(() => undefined)
        throw normalizeHostSandboxError(err, `Dedicated sandbox failed ready/activate for "${target.pluginId}"`)
      }
    } catch (err) {
      this.removePluginPolicy(target.pluginId, generation)
      throw err
    }
  }

  async deactivatePlugin(
    pluginId: string,
    generation: number,
    opts?: { readonly reason?: PluginDeactivateReason; readonly graceMs?: number }
  ): Promise<void> {
    const key = workerKey(pluginId, generation)
    this.capabilityRouter.abortGeneration(pluginId, generation)
    this.activeWorkerKeys.delete(key)

    const dedicated = this.dedicatedLeases.get(key)
    if (dedicated) {
      this.dedicatedLeases.delete(key)
      dedicated.boundCallers.clear()
      if (dedicated.instance.channel === 'stdio' && !this.stopping && opts?.graceMs !== 0) {
        const timeoutMs = Math.max(100, opts?.graceMs ?? DEFAULT_STOP_GRACE_MS)
        await dedicated.instance.rpc
          .request(
            STDIO_RPC_METHODS.PLUGIN_DEACTIVATE,
            {
              pluginId,
              generation,
              reason: opts?.reason ?? 'disable',
              graceMs: opts?.graceMs ?? DEFAULT_STOP_GRACE_MS
            },
            { timeoutMs }
          )
          .catch(() => undefined)
      }
      dedicated.intentionalStop = true
      await dedicated.instance.stop().catch(() => undefined)
      this.removePluginPolicy(pluginId, generation)
      return
    }

    const lease = this.bucket1Lease
    if (!lease) {
      this.removePluginPolicy(pluginId, generation)
      return
    }
    const hadWorker = lease.workers.delete(key)
    lease.boundCallers.delete(key)
    if (!hadWorker) {
      this.removePluginPolicy(pluginId, generation)
      return
    }

    if (lease.workers.size === 0) {
      lease.idleSince = Date.now()
      this.scheduleBucket1IdleTimer(lease)
    }

    const timeoutMs = Math.max(100, opts?.graceMs ?? DEFAULT_STOP_GRACE_MS) + 1000
    await lease.instance.rpc
      .request(
        STDIO_RPC_METHODS.PLUGIN_DEACTIVATE,
        {
          pluginId,
          generation,
          reason: opts?.reason ?? 'disable',
          graceMs: opts?.graceMs ?? DEFAULT_STOP_GRACE_MS
        },
        { timeoutMs }
      )
      .catch(() => undefined)
    this.removePluginPolicy(pluginId, generation)
  }

  async invokeRpc(params: {
    readonly pluginId: string
    readonly generation: number
    readonly path: readonly string[]
    readonly input: unknown
    readonly signal?: AbortSignal
    readonly requestId?: string
    readonly idempotencyKey?: string
  }): Promise<JsonValue> {
    const peer = this.resolvePeerAndTouch(params.pluginId, params.generation)
    return await peer.request(
      STDIO_RPC_METHODS.PLUGIN_RPC_CALL,
      {
        pluginId: params.pluginId,
        generation: params.generation,
        path: [...params.path],
        ...(params.input !== undefined ? { input: params.input as JsonValue } : {}),
        ...(params.requestId !== undefined ? { requestId: params.requestId } : {}),
        ...(params.idempotencyKey !== undefined ? { idempotencyKey: params.idempotencyKey } : {})
      },
      { signal: params.signal }
    )
  }

  async *invokeRpcStream(params: {
    readonly pluginId: string
    readonly generation: number
    readonly path: readonly string[]
    readonly input: unknown
    readonly signal?: AbortSignal
    readonly requestId?: string
    readonly idempotencyKey?: string
  }): AsyncIterable<unknown> {
    const peer = this.resolvePeerAndTouch(params.pluginId, params.generation)
    const stream = peer.requestStream(
      STDIO_RPC_METHODS.PLUGIN_RPC_STREAM,
      {
        pluginId: params.pluginId,
        generation: params.generation,
        path: [...params.path],
        ...(params.input !== undefined ? { input: params.input as JsonValue } : {}),
        ...(params.requestId !== undefined ? { requestId: params.requestId } : {}),
        ...(params.idempotencyKey !== undefined ? { idempotencyKey: params.idempotencyKey } : {})
      },
      { signal: params.signal }
    )

    try {
      for await (const chunk of stream) {
        if (isRpcStreamFrame(chunk)) {
          if (chunk.type === 'error') {
            throw PluginError.fromJSON(chunk.error)
          }
          yield chunk.data
          continue
        }
        if (isStreamErrorFrame(chunk)) {
          throw PluginError.fromJSON(chunk.error)
        }
        yield chunk
      }
      await stream.done
    } catch (err) {
      throw toSanitizedPluginError(err, params.signal)
    }
  }

  async invokeHook(params: {
    readonly pluginId: string
    readonly generation: number
    readonly tokenId: string
    readonly tapId?: string
    readonly input: unknown
    readonly signal?: AbortSignal
    readonly requestId?: string
  }): Promise<JsonValue> {
    const peer = this.resolvePeerAndTouch(params.pluginId, params.generation)
    return await peer.request(
      STDIO_RPC_METHODS.PLUGIN_HOOK_INVOKE,
      {
        pluginId: params.pluginId,
        generation: params.generation,
        tokenId: params.tokenId,
        ...(params.tapId !== undefined ? { tapId: params.tapId } : {}),
        ...(params.input !== undefined ? { input: params.input as JsonValue } : {}),
        ...(params.requestId !== undefined ? { requestId: params.requestId } : {})
      },
      { signal: params.signal }
    )
  }

  /**
   * Reclaims idle Bucket 1 sandbox process when zero workers remain active past `idleTimeoutMs`.
   * Returns `{ stoppedBucket1: true }` when the shared Bucket 1 process is torn down to 0 processes.
   */
  async reclaimIdleWorkers(now = Date.now()): Promise<{ readonly stoppedBucket1: boolean }> {
    const lease = this.bucket1Lease
    if (!lease) return { stoppedBucket1: false }
    if (lease.workers.size > 0) return { stoppedBucket1: false }
    if (lease.idleSince === null || now - lease.idleSince < this.idleTimeoutMs) {
      return { stoppedBucket1: false }
    }

    this.clearBucket1IdleTimer(lease)
    this.bucket1Lease = null
    lease.boundCallers.clear()
    lease.intentionalStop = true
    await lease.instance.stop().catch((err) => logger.warn('Failed to stop idle Bucket 1 sandbox', err as Error))
    return { stoppedBucket1: true }
  }

  private resolvePeerAndTouch(pluginId: string, generation: number): RpcPeer {
    const key = workerKey(pluginId, generation)
    const dedicated = this.dedicatedLeases.get(key)
    if (dedicated) {
      if (dedicated.instance.channel !== 'stdio') {
        throw new PluginError(PluginErrorCode.UNAVAILABLE, `Dedicated sandbox "${key}" does not expose stdio RPC`, {
          outcome: 'not-dispatched'
        })
      }
      dedicated.lastActiveAt = Date.now()
      return dedicated.instance.rpc
    }

    const lease = this.bucket1Lease
    const worker = lease?.workers.get(key)
    if (!lease || !worker) {
      throw new PluginError(PluginErrorCode.UNAVAILABLE, `Sandboxed plugin "${key}" is not active`, {
        outcome: 'not-dispatched'
      })
    }
    worker.lastActiveAt = Date.now()
    return lease.instance.rpc
  }

  private async ensureBucket1Sandbox(): Promise<Bucket1Lease> {
    if (this.bucket1Lease) return this.bucket1Lease
    if (this.bucket1LaunchPromise) return await this.bucket1LaunchPromise

    const launchPromise = (async (): Promise<Bucket1Lease> => {
      const sandboxService = this.getSandboxService()
      const support = sandboxService.getHostSupport()
      if (!support.supported) {
        throw new PluginError(
          PluginErrorCode.UNAVAILABLE,
          `Sandbox runtime is unavailable on this host: ${support.reason}`,
          { outcome: 'not-dispatched' }
        )
      }

      const sandboxPluginDir = this.resolveSandboxPluginDir()
      const supervisorEntryPath = path.join(sandboxPluginDir, 'extHostSupervisor.mjs')
      const pluginsRoot = this.resolvePluginsRoot()
      mkdirSync(pluginsRoot, { recursive: true })

      const spec = await sandboxService.createNodeSpec({
        ownerId: 'plugin-host:bucket-1',
        channel: 'stdio',
        cwd: pluginsRoot,
        args: [supervisorEntryPath, '--plugins-root', pluginsRoot],
        read: [sandboxPluginDir, pluginsRoot],
        write: [],
        network: { mode: 'deny' },
        limits: {
          startupTimeoutMs: DEFAULT_STARTUP_TIMEOUT_MS,
          stopGraceMs: DEFAULT_STOP_GRACE_MS,
          stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS
        }
      })

      const boundCallers = new Map<string, VerifiedCaller>()
      const rpcBinding = this.createHostRpcBindingWithCleanup('plugin-host:bucket-1', boundCallers, () => instance.id)
      const instance = sandboxService.start(spec, {
        rpc: rpcBinding.binding
      })

      const lease: Bucket1Lease = {
        instance,
        boundCallers,
        workers: new Map(),
        idleSince: Date.now(),
        idleTimer: null,
        intentionalStop: false
      }

      void instance.completion
        .then((completion) => {
          rpcBinding.dispose()
          this.handleBucket1Completion(lease, completion)
        })
        .catch(() => {
          rpcBinding.dispose()
        })

      try {
        const ready = await instance.ready
        lease.effectivePolicy = ready.effectivePolicy
        this.bucket1Lease = lease
        return lease
      } catch (err) {
        rpcBinding.dispose()
        lease.intentionalStop = true
        await instance.stop().catch(() => undefined)
        throw normalizeHostSandboxError(err, 'Failed to initialize Bucket 1 sandbox')
      }
    })()

    this.bucket1LaunchPromise = launchPromise
    try {
      return await launchPromise
    } finally {
      if (this.bucket1LaunchPromise === launchPromise) {
        this.bucket1LaunchPromise = null
      }
    }
  }

  private handleBucket1Completion(lease: Bucket1Lease, completion: SandboxCompletion): void {
    if (this.bucket1Lease !== lease) return
    this.clearBucket1IdleTimer(lease)
    this.bucket1Lease = null

    const crashedWorkers = [...lease.workers.values()]
    lease.workers.clear()
    lease.boundCallers.clear()

    for (const worker of crashedWorkers) {
      const key = workerKey(worker.pluginId, worker.generation)
      this.activeWorkerKeys.delete(key)
      this.capabilityRouter.abortGeneration(worker.pluginId, worker.generation)
      if (!this.stopping && !lease.intentionalStop) {
        this.lifecycleBridge?.onPluginCrashed(
          worker.pluginId,
          worker.generation,
          `Bucket 1 sandbox exited unexpectedly (${completion.reason})`,
          completion.target.exitCode
        )
      }
    }
  }

  private scheduleBucket1IdleTimer(lease: Bucket1Lease): void {
    this.clearBucket1IdleTimer(lease)
    if (this.stopping || this.idleTimeoutMs <= 0) return
    lease.idleTimer = setTimeout(() => {
      lease.idleTimer = null
      void this.reclaimIdleWorkers(Date.now())
    }, this.idleTimeoutMs)
    lease.idleTimer.unref()
  }

  private clearBucket1IdleTimer(lease: Bucket1Lease): void {
    if (lease.idleTimer !== null) {
      clearTimeout(lease.idleTimer)
      lease.idleTimer = null
    }
  }

  private createHostRpcBindingWithCleanup(
    ownerId: string,
    boundCallers: Map<string, VerifiedCaller>,
    getInstanceId: () => string
  ): { readonly binding: HostRpcBinding; readonly dispose: () => void } {
    let cleanupFn: (() => void) | undefined
    const dispose = () => {
      cleanupFn?.()
      cleanupFn = undefined
    }

    const binding: HostRpcBinding = {
      limits: SANDBOX_RPC_LIMITS,
      authorize: async ({ kind, method }) => {
        if (kind === 'request') {
          return method.startsWith(STDIO_RPC_METHODS.CAP_PREFIX)
        }
        if (kind === 'notification') {
          return (
            method === STDIO_RPC_METHODS.PLUGIN_LOG ||
            method === STDIO_RPC_METHODS.PLUGIN_EVENT ||
            method === STDIO_RPC_METHODS.PLUGIN_CRASHED
          )
        }
        return false
      },
      configure: (peer: RpcPeer) => {
        const resolveVerifiedCaller = (params: JsonObject): VerifiedCaller => {
          const raw = extractCallerIdentity(params)
          if (!raw) {
            throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Missing caller identity', {
              outcome: 'not-dispatched'
            })
          }
          const key = workerKey(raw.pluginId, raw.generation)
          const bound = boundCallers.get(key)
          if (!bound || bound.instanceId !== getInstanceId() || bound.ownerId !== ownerId) {
            throw new PluginError(
              PluginErrorCode.PERMISSION_DENIED,
              `Caller "${key}" is not bound to sandbox instance`,
              { outcome: 'not-dispatched' }
            )
          }
          if (this.bucket1Lease && this.bucket1Lease.boundCallers === boundCallers) {
            const worker = this.bucket1Lease.workers.get(key)
            if (worker) worker.lastActiveAt = Date.now()
          } else {
            const dedicated = this.dedicatedLeases.get(key)
            if (dedicated) dedicated.lastActiveAt = Date.now()
          }
          return bound
        }

        const boundHandles = new Map<string, { dispose(): void }>()

        const bindRequest = (method: string) => {
          if (boundHandles.has(`req:${method}`)) return
          const reg = peer.handle(method, async (params, signal) => {
            try {
              const caller = resolveVerifiedCaller(params)
              const cleanParams = stripCallerParam(params)
              const data = await this.capabilityRouter.invoke(method, cleanParams, caller, signal)
              return { __capEnvelope: true, ok: true, data }
            } catch (err) {
              return {
                __capEnvelope: true,
                ok: false,
                error: toSanitizedPluginError(err, signal).toJSON()
              } as unknown as JsonValue
            }
          })
          boundHandles.set(`req:${method}`, reg)
        }

        const bindStream = (method: string) => {
          if (boundHandles.has(`stream:${method}`)) return
          const reg = peer.handleStream(method, async (params, sink, signal) => {
            try {
              const caller = resolveVerifiedCaller(params)
              const cleanParams = stripCallerParam(params)
              return await this.capabilityRouter.invokeStream(method, cleanParams, sink, caller, signal)
            } catch (err) {
              await sink.push({
                type: 'error',
                error: toSanitizedPluginError(err, signal).toJSON()
              } as unknown as JsonValue)
              return null
            }
          })
          boundHandles.set(`stream:${method}`, reg)
        }

        const bindNotification = (method: string) => {
          if (boundHandles.has(`notify:${method}`)) return
          const reg = peer.on(method, (params) => {
            try {
              const caller = resolveVerifiedCaller(params)
              const cleanParams = stripCallerParam(params)
              void this.capabilityRouter.notify(method, cleanParams, caller)
            } catch {
              // Drop unauthenticated notifications silently.
            }
          })
          boundHandles.set(`notify:${method}`, reg)
        }

        for (const method of this.capabilityRouter.listRequestMethods()) bindRequest(method)
        for (const method of this.capabilityRouter.listStreamMethods()) bindStream(method)
        for (const method of this.capabilityRouter.listNotificationMethods()) bindNotification(method)

        const subscription = this.capabilityRouter.subscribeHandlers({
          onRequestAdded: (method) => bindRequest(method),
          onRequestRemoved: (method) => {
            boundHandles.get(`req:${method}`)?.dispose()
            boundHandles.delete(`req:${method}`)
          },
          onStreamAdded: (method) => bindStream(method),
          onStreamRemoved: (method) => {
            boundHandles.get(`stream:${method}`)?.dispose()
            boundHandles.delete(`stream:${method}`)
          },
          onNotificationAdded: (method) => bindNotification(method),
          onNotificationRemoved: (method) => {
            boundHandles.get(`notify:${method}`)?.dispose()
            boundHandles.delete(`notify:${method}`)
          }
        })

        const crashListener = peer.on(STDIO_RPC_METHODS.PLUGIN_CRASHED, (params) => {
          const pluginId = typeof params.pluginId === 'string' ? params.pluginId : ''
          const generation =
            typeof params.generation === 'number' && Number.isSafeInteger(params.generation) ? params.generation : -1
          if (!pluginId || generation <= 0) return
          const key = workerKey(pluginId, generation)
          if (!boundCallers.has(key)) return

          boundCallers.delete(key)
          this.activeWorkerKeys.delete(key)
          this.removePluginPolicy(pluginId, generation)
          this.capabilityRouter.abortGeneration(pluginId, generation)

          if (this.bucket1Lease && this.bucket1Lease.boundCallers === boundCallers) {
            this.bucket1Lease.workers.delete(key)
            if (this.bucket1Lease.workers.size === 0) {
              this.bucket1Lease.idleSince = Date.now()
              this.scheduleBucket1IdleTimer(this.bucket1Lease)
            }
          }

          const message = typeof params.message === 'string' ? params.message : 'Plugin worker crashed'
          const exitCode = typeof params.exitCode === 'number' ? params.exitCode : undefined
          this.lifecycleBridge?.onPluginCrashed(pluginId, generation, message, exitCode)
        })

        cleanupFn = () => {
          subscription.dispose()
          crashListener.dispose()
          for (const handle of boundHandles.values()) handle.dispose()
          boundHandles.clear()
        }

        return undefined
      }
    }

    return { binding, dispose }
  }

  private getSandboxService(): Pick<SandboxService, 'getHostSupport' | 'createNodeSpec' | 'start'> {
    return this.options.sandboxService ?? application.get('SandboxService')
  }

  private getProxyService(): NonNullable<PluginHostServiceOptions['proxyService']> {
    return this.options.proxyService ?? application.get('ProxyService')
  }

  private getTlsPolicy(): TlsTrustPolicy {
    return this.options.getTlsPolicy?.() ?? this.tlsPolicyProvider?.getPolicy() ?? DEFAULT_TLS_TRUST_POLICY
  }

  private async resolveConnection(pluginId: string, connectionId: string): Promise<PluginConnectionResolution | null> {
    if (this.options.resolveConnection) {
      const resolved = await this.options.resolveConnection(pluginId, connectionId)
      if (resolved) return resolved
    }

    for (const resolver of this.connectionResolvers) {
      const resolved = await resolver(pluginId, connectionId)
      if (resolved) return resolved
    }

    const spec = this.pluginConnections.get(pluginId)?.get(connectionId)
    if (!spec) return null

    const headers: Record<string, string> = { ...spec.headers }
    if (spec.secretHeaders) {
      for (const [headerName, secretSpec] of Object.entries(spec.secretHeaders)) {
        const secretValue = pluginStorageService.getSecret(pluginId, secretSpec.secretKey)
        if (!secretValue) return null
        headers[headerName] = secretSpec.prefix ? `${secretSpec.prefix}${secretValue}` : secretValue
      }
    }

    return {
      baseUrl: spec.baseUrl,
      headers
    }
  }

  private getInternalLoopbackPorts(): ReadonlySet<number> {
    if (this.options.getInternalLoopbackPorts) {
      const provided = this.options.getInternalLoopbackPorts()
      return provided instanceof Set ? provided : new Set(provided)
    }
    return collectHostInternalLoopbackPorts(this.internalLoopbackPortProviders)
  }

  private resolveCustomCaBundlePath(): string | undefined {
    try {
      const runtimeDir = this.options.storageDir ?? application.getPath('feature.plugins.runtime')
      return path.join(runtimeDir, 'custom-ca-bundle.pem')
    } catch {
      return undefined
    }
  }

  private resolvePluginsRoot(): string {
    return this.options.pluginsRoot ?? application.getPath('feature.plugins.packages')
  }

  private resolveSandboxPluginDir(): string {
    return this.options.sandboxPluginDir ?? application.getPath('app.sandbox_plugin.dir')
  }
}
