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
import { pluginStorageService } from '@data/services/PluginStorageService'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { ProxyService } from '@main/services/proxy/ProxyService'
import type { SandboxService } from '@main/services/SandboxService'

import { STDIO_RPC_METHODS, type PluginDeactivateReason } from '../sandboxEntries/protocol'
import {
  type CapabilityEventBroadcaster,
  type CapabilityPersistCacheAdapter,
  CapabilityRouter
} from './CapabilityRouter'
import {
  collectHostInternalLoopbackPorts,
  createPreferenceTlsPolicyProvider,
  type CustomCaFileInspection,
  inspectCustomCaFile as inspectCustomCaFileFromBoundary,
  type TlsPolicyProvider
} from './hostBoundaryResolvers'
import {
  type PluginConnectionResolution,
  PluginNetworkBroker,
  type PluginNetworkBrokerOptions
} from './PluginNetworkBroker'
import { PluginStorageStore } from './PluginStorageStore'
import { DEFAULT_TLS_TRUST_POLICY, type TlsTrustPolicy } from './pure/certValidation'
import { toSanitizedPluginError } from './pure/errorMapping'
import type { PluginActivationTarget, PluginPolicySnapshot, VerifiedCaller } from './types'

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
  readonly proxyService?: Pick<
    ProxyService,
    'appliedProxyKey' | 'createScopedDispatcher' | 'resolveActiveUpstreamProxyUrl'
  >
  readonly pluginsRoot?: string
  readonly sandboxPluginDir?: string
  readonly storageDir?: string
  readonly getTlsPolicy?: () => TlsTrustPolicy
  readonly resolveConnection?: PluginNetworkBrokerOptions['resolveConnection']
  readonly getInternalLoopbackPorts?: PluginNetworkBrokerOptions['getInternalLoopbackPorts']
  readonly dnsLookupFn?: PluginNetworkBrokerOptions['dnsLookupFn']
  readonly idleTimeoutMs?: number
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
}

interface DedicatedLease {
  readonly key: string
  readonly pluginId: string
  readonly generation: number
  readonly instance: SandboxInstance
  readonly boundCallers: Map<string, VerifiedCaller>
  effectivePolicy?: EffectivePolicy
  lastActiveAt: number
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
  readonly storageStore: PluginStorageStore
  readonly networkBroker: PluginNetworkBroker
  readonly capabilityRouter: CapabilityRouter

  private readonly pluginPolicies = new Map<string, PluginPolicySnapshot>()
  private readonly pluginConnections = new Map<string, Map<string, PluginConnectionRegistrationSpec>>()
  private readonly connectionResolvers = new Set<PluginConnectionResolver>()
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
    this.storageStore = new PluginStorageStore({ storageDir: options.storageDir })

    const proxyFacade: PluginNetworkBrokerOptions['proxyService'] = {
      get appliedProxyKey() {
        return options.proxyService?.appliedProxyKey ?? application.get('ProxyService').appliedProxyKey
      },
      createScopedDispatcher: (opts) => this.getProxyService().createScopedDispatcher(opts)
    }

    this.networkBroker = new PluginNetworkBroker({
      proxyService: proxyFacade,
      getTlsPolicy: () => this.getTlsPolicy(),
      resolvePluginPolicy: (pluginId) => ({
        grants: this.getPluginPolicy(pluginId).networkGrants
      }),
      resolveConnection: (pluginId, connectionId) => this.resolveConnection(pluginId, connectionId),
      getInternalLoopbackPorts: () => this.getInternalLoopbackPorts(),
      dnsLookupFn: options.dnsLookupFn
    })

    this.capabilityRouter = new CapabilityRouter({
      storageStore: this.storageStore,
      networkBroker: this.networkBroker,
      isGenerationActive: (pluginId, generation) => this.isGenerationActive(pluginId, generation),
      resolvePolicy: (pluginId) => this.getPluginPolicy(pluginId),
      persistCache: options.persistCache,
      eventBroadcaster: options.eventBroadcaster
    })
  }

  protected async onInit(): Promise<void> {
    this.stopping = false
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
      stopTasks.push(lease.instance.stop().catch((err) => logger.warn('Error stopping Bucket 1 sandbox', err as Error)))
    }

    for (const [key, lease] of this.dedicatedLeases.entries()) {
      this.activeWorkerKeys.delete(key)
      lease.boundCallers.clear()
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

  setPluginPolicy(pluginId: string, policy: PluginPolicySnapshot): void {
    assertValidPluginId(pluginId)
    this.pluginPolicies.set(pluginId, policy)
  }

  getPluginPolicy(pluginId: string): PluginPolicySnapshot {
    return this.pluginPolicies.get(pluginId) ?? EMPTY_POLICY
  }

  removePluginPolicy(pluginId: string): void {
    this.pluginPolicies.delete(pluginId)
  }

  purgePluginData(pluginId: string): void {
    this.capabilityRouter.purgePlugin(pluginId)
    this.pluginPolicies.delete(pluginId)
    this.pluginConnections.delete(pluginId)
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
    generation: number
  ): Promise<{ readonly hookTokenIds: readonly string[]; readonly effectivePolicy?: EffectivePolicy }> {
    assertValidPluginId(target.pluginId)
    if (this.stopping) {
      throw new PluginError(PluginErrorCode.UNAVAILABLE, 'PluginHostService is shutting down', {
        outcome: 'not-dispatched'
      })
    }
    if (target.policy) {
      this.setPluginPolicy(target.pluginId, target.policy)
    }

    if (target.mode === 'sandbox-dedicated') {
      const launched = await this.launchDedicatedPlugin(target, generation)
      return {
        hookTokenIds: launched.hookTokenIds,
        effectivePolicy: launched.effectivePolicy
      }
    }

    const lease = await this.ensureBucket1Sandbox()
    this.clearBucket1IdleTimer(lease)
    lease.idleSince = null

    const key = workerKey(target.pluginId, generation)
    const caller: VerifiedCaller = {
      pluginId: target.pluginId,
      generation,
      instanceId: lease.instance.id,
      ownerId: lease.instance.ownerId
    }

    lease.boundCallers.set(key, caller)
    lease.workers.set(key, {
      pluginId: target.pluginId,
      generation,
      lastActiveAt: Date.now()
    })
    this.activeWorkerKeys.add(key)

    try {
      const raw = (await lease.instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_ACTIVATE, {
        pluginId: target.pluginId,
        generation,
        version: target.version,
        entryPath: target.entryPath,
        ...(target.pluginRoot !== undefined ? { pluginRoot: target.pluginRoot } : {}),
        ...(target.resourceLimits !== undefined
          ? { resourceLimits: target.resourceLimits as unknown as JsonObject }
          : {})
      })) as { hookTokenIds?: unknown } | null

      const hookTokenIds = Array.isArray(raw?.hookTokenIds) ? raw.hookTokenIds.map(String) : []
      return {
        hookTokenIds,
        ...(lease.effectivePolicy !== undefined ? { effectivePolicy: lease.effectivePolicy } : {})
      }
    } catch (err) {
      lease.boundCallers.delete(key)
      lease.workers.delete(key)
      this.activeWorkerKeys.delete(key)
      if (lease.workers.size === 0) {
        lease.idleSince = Date.now()
        this.scheduleBucket1IdleTimer(lease)
      }
      throw toSanitizedPluginError(err)
    }
  }

  async launchDedicatedPlugin(
    target: Extract<PluginActivationTarget, { mode: 'sandbox-dedicated' }>,
    generation: number
  ): Promise<{
    readonly instance: SandboxInstance
    readonly effectivePolicy: EffectivePolicy
    readonly hookTokenIds: readonly string[]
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

    if (target.policy) {
      this.setPluginPolicy(target.pluginId, target.policy)
    }

    const tlsPolicy = this.getTlsPolicy()
    let network: SandboxSpec['network'] = { mode: 'deny' }
    if (target.network?.mode === 'proxy') {
      const upstreamProxyUrl = await this.getProxyService().resolveActiveUpstreamProxyUrl()
      network = {
        mode: 'proxy',
        targets: target.network.targets,
        ...(upstreamProxyUrl !== undefined ? { upstreamProxyUrl } : {})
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
      spec = await sandboxService.createNodeSpec({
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
      })
    }

    const key = workerKey(target.pluginId, generation)
    const boundCallers = new Map<string, VerifiedCaller>()
    const onUnexpectedExit = (completion: SandboxCompletion) => {
      if (this.dedicatedLeases.get(key)?.instance !== instance) return
      this.dedicatedLeases.delete(key)
      this.activeWorkerKeys.delete(key)
      boundCallers.clear()
      if (!this.stopping && completion.reason !== 'stopped') {
        this.lifecycleBridge?.onPluginCrashed(
          target.pluginId,
          generation,
          `Dedicated sandbox exited (${completion.reason})`,
          completion.target.exitCode
        )
      }
    }

    let instance: SandboxInstance
    try {
      if (spec.channel === 'stdio') {
        instance = sandboxService.start(spec as SandboxSpec & { channel: 'stdio' }, {
          rpc: this.createHostRpcBinding(ownerId, boundCallers, () => instance.id)
        })
      } else {
        instance = sandboxService.start(spec as SandboxSpec & { channel: 'none' })
      }
    } catch (err) {
      throw normalizeHostSandboxError(err, `Failed to start dedicated sandbox for "${target.pluginId}"`)
    }

    const caller: VerifiedCaller = {
      pluginId: target.pluginId,
      generation,
      instanceId: instance.id,
      ownerId
    }
    boundCallers.set(key, caller)
    this.activeWorkerKeys.add(key)

    const lease: DedicatedLease = {
      key,
      pluginId: target.pluginId,
      generation,
      instance,
      boundCallers,
      lastActiveAt: Date.now()
    }
    this.dedicatedLeases.set(key, lease)
    void instance.completion.then(onUnexpectedExit).catch(() => undefined)

    try {
      const ready = await instance.ready
      lease.effectivePolicy = ready.effectivePolicy

      let hookTokenIds: string[] = []
      if (instance.channel === 'stdio' && target.entryPath) {
        const raw = (await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_ACTIVATE, {
          pluginId: target.pluginId,
          generation,
          version: target.version,
          entryPath: target.entryPath,
          pluginRoot: target.pluginRoot,
          ...(target.resourceLimits !== undefined
            ? { resourceLimits: target.resourceLimits as unknown as JsonObject }
            : {})
        })) as { hookTokenIds?: unknown } | null
        if (Array.isArray(raw?.hookTokenIds)) {
          hookTokenIds = raw.hookTokenIds.map(String)
        }
      }

      return {
        instance,
        effectivePolicy: ready.effectivePolicy,
        hookTokenIds
      }
    } catch (err) {
      this.dedicatedLeases.delete(key)
      this.activeWorkerKeys.delete(key)
      boundCallers.clear()
      await instance.stop().catch(() => undefined)
      throw normalizeHostSandboxError(err, `Dedicated sandbox failed ready/activate for "${target.pluginId}"`)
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
      await dedicated.instance.stop().catch(() => undefined)
      return
    }

    const lease = this.bucket1Lease
    if (!lease) return
    const hadWorker = lease.workers.delete(key)
    lease.boundCallers.delete(key)
    if (!hadWorker) return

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
        input: (params.input === undefined ? null : params.input) as JsonValue,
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
        input: (params.input === undefined ? null : params.input) as JsonValue,
        ...(params.requestId !== undefined ? { requestId: params.requestId } : {}),
        ...(params.idempotencyKey !== undefined ? { idempotencyKey: params.idempotencyKey } : {})
      },
      { signal: params.signal }
    )

    try {
      for await (const chunk of stream) {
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
        input: (params.input === undefined ? null : params.input) as JsonValue,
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
      const instance = sandboxService.start(spec, {
        rpc: this.createHostRpcBinding('plugin-host:bucket-1', boundCallers, () => instance.id)
      })

      const lease: Bucket1Lease = {
        instance,
        boundCallers,
        workers: new Map(),
        idleSince: Date.now(),
        idleTimer: null
      }

      void instance.completion
        .then((completion) => this.handleBucket1Completion(lease, completion))
        .catch(() => undefined)

      try {
        const ready = await instance.ready
        lease.effectivePolicy = ready.effectivePolicy
        this.bucket1Lease = lease
        return lease
      } catch (err) {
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
      if (!this.stopping && completion.reason !== 'stopped') {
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

  private createHostRpcBinding(
    ownerId: string,
    boundCallers: Map<string, VerifiedCaller>,
    getInstanceId: () => string
  ): HostRpcBinding {
    return {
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
            const caller = resolveVerifiedCaller(params)
            const cleanParams = stripCallerParam(params)
            return await this.capabilityRouter.invoke(method, cleanParams, caller, signal)
          })
          boundHandles.set(`req:${method}`, reg)
        }

        const bindStream = (method: string) => {
          if (boundHandles.has(`stream:${method}`)) return
          const reg = peer.handleStream(method, async (params, sink, signal) => {
            const caller = resolveVerifiedCaller(params)
            const cleanParams = stripCallerParam(params)
            return await this.capabilityRouter.invokeStream(method, cleanParams, sink, caller, signal)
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

        // Cleanup subscriptions when peer closes (if peer exposes .closed).
        const closedPromise = (peer as unknown as { closed?: Promise<void> }).closed
        if (closedPromise) {
          void closedPromise.then(() => {
            subscription.dispose()
            crashListener.dispose()
            for (const handle of boundHandles.values()) handle.dispose()
            boundHandles.clear()
          })
        }

        return undefined
      }
    }
  }

  private getSandboxService(): Pick<SandboxService, 'getHostSupport' | 'createNodeSpec' | 'start'> {
    return this.options.sandboxService ?? application.get('SandboxService')
  }

  private getProxyService(): Pick<
    ProxyService,
    'appliedProxyKey' | 'createScopedDispatcher' | 'resolveActiveUpstreamProxyUrl'
  > {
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
      const storageRoot = this.options.storageDir ?? application.getPath('feature.plugins.storage')
      return path.join(storageRoot, '_host', 'custom-ca-bundle.pem')
    } catch {
      return undefined
    }
  }

  private resolvePluginsRoot(): string {
    return this.options.pluginsRoot ?? application.getPath('feature.plugins.root')
  }

  private resolveSandboxPluginDir(): string {
    return this.options.sandboxPluginDir ?? application.getPath('app.sandbox_plugin.dir')
  }
}
