import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { application } from '@application'
import {
  assertValidPluginId,
  assertValidPluginSettingKey,
  type Disposable,
  isValidPluginSettingKey,
  PLUGIN_SETTINGS_KEY_PREFIX,
  type PluginDescriptorSummary,
  PluginError,
  PluginErrorCode,
  type PluginInstallState,
  type PluginRpcCallRequest,
  type PluginRpcCallResponse,
  type PluginRuntimeState,
  type ProviderToken,
  toDisposable
} from '@cherrystudio/plugin-sdk'
import {
  type CallContext,
  HookRegistry,
  type PluginCacheHandle,
  PluginRpcRouterRegistry,
  type PluginSecretsHandle,
  type PluginStorageHandle,
  type ServerPluginModule
} from '@cherrystudio/plugin-sdk/server'
import type { SandboxLimits } from '@cherrystudio/sandbox/types'
import type { DbOrTx } from '@data/db/types'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { type EntityType, EntityTypeSchema } from '@shared/data/types/entityType'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'

import { getBuiltinServerPlugins } from './registerBuiltinPlugins'
import { PHASE1_CAPABILITY_METHODS } from './runtime/CapabilityRouter'
import { InProcessPluginRuntime } from './runtime/InProcessPluginRuntime'
import { DEFAULT_BUCKET1_IDLE_TIMEOUT_MS, type PluginHostService } from './runtime/PluginHostService'
import {
  createInitialLifecycleState,
  DEFAULT_LIFECYCLE_CONFIG,
  isGenerationActive as isMachineGenerationActive,
  type LifecycleMachineConfig,
  type PluginLifecycleEffect,
  type PluginLifecycleEvent,
  type PluginLifecycleState,
  transitionLifecycleState
} from './runtime/pure/lifecycleMachine'
import type { NetworkDestinationGrant } from './runtime/pure/networkPolicy'
import { SandboxedPluginRuntime } from './runtime/SandboxedPluginRuntime'
import type {
  ActivatedPluginHandle,
  HostActivationContext,
  PluginActivationTarget,
  PluginExecutionRuntime,
  PluginPolicySnapshot
} from './runtime/types'
import type { WorkerResourceLimits } from './sandboxEntries/protocol'

const logger = loggerService.withContext('PluginRegistryService')

const MAX_PLUGIN_CACHE_ENTRIES = 500
const DEFAULT_MAX_ACTIVE_SANDBOXED_PLUGINS = 8
const DEFAULT_DEACTIVATE_GRACE_MS = 2000

function toLogError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

function networkGrantIdentity(grant: NetworkDestinationGrant): string {
  return grant.kind === 'manifest-host'
    ? `manifest:${grant.host.trim().toLowerCase()}`
    : `connection:${grant.origin}:${grant.connectionId ?? ''}`
}

function intersectPluginPolicies(
  prev: PluginPolicySnapshot | undefined,
  next: PluginPolicySnapshot
): PluginPolicySnapshot {
  if (!prev) {
    return {
      ...next,
      capabilityGrants: [],
      networkGrants: [],
      allowedEntityScopes: undefined
    }
  }
  const nextCaps = new Set(next.capabilityGrants)
  const capabilityGrants = [...new Set(prev.capabilityGrants)].filter((grant) => nextCaps.has(grant))

  const nextNetKeys = new Set(next.networkGrants.map(networkGrantIdentity))
  const seenNetKeys = new Set<string>()
  const networkGrants: NetworkDestinationGrant[] = []
  for (const grant of prev.networkGrants) {
    const key = networkGrantIdentity(grant)
    if (nextNetKeys.has(key) && !seenNetKeys.has(key)) {
      seenNetKeys.add(key)
      networkGrants.push(grant)
    }
  }

  let allowedEntityScopes: Record<string, readonly string[]> | undefined
  if (prev.allowedEntityScopes && next.allowedEntityScopes) {
    allowedEntityScopes = {}
    for (const [entityType, prevIds] of Object.entries(prev.allowedEntityScopes)) {
      const nextIds = next.allowedEntityScopes[entityType]
      if (!nextIds) continue
      const nextIdSet = new Set(nextIds)
      const shared = prevIds.filter((id) => nextIdSet.has(id))
      if (shared.length > 0) {
        allowedEntityScopes[entityType] = shared
      }
    }
  }

  return {
    capabilityGrants,
    networkGrants,
    ...(allowedEntityScopes !== undefined ? { allowedEntityScopes } : {}),
    ...(next.maxConcurrentCapabilities !== undefined
      ? { maxConcurrentCapabilities: next.maxConcurrentCapabilities }
      : prev.maxConcurrentCapabilities !== undefined
        ? { maxConcurrentCapabilities: prev.maxConcurrentCapabilities }
        : {}),
    ...(next.maxAuditEntries !== undefined
      ? { maxAuditEntries: next.maxAuditEntries }
      : prev.maxAuditEntries !== undefined
        ? { maxAuditEntries: prev.maxAuditEntries }
        : {})
  }
}

function isSameRevisionTarget(a: PluginActivationTarget, b: PluginActivationTarget): boolean {
  if (a.mode !== b.mode || a.version !== b.version) {
    return false
  }
  if (a.mode === 'in-process' && b.mode === 'in-process') {
    return a.module === b.module
  }
  if (a.mode === 'sandbox-bucket-1' && b.mode === 'sandbox-bucket-1') {
    return a.entryPath === b.entryPath && a.pluginRoot === b.pluginRoot && a.revisionId === b.revisionId
  }
  if (a.mode === 'sandbox-dedicated' && b.mode === 'sandbox-dedicated') {
    return (
      a.entryPath === b.entryPath &&
      a.pluginRoot === b.pluginRoot &&
      a.revisionId === b.revisionId &&
      a.executable === b.executable
    )
  }
  return false
}

interface MemoryCacheEntry {
  value: unknown
  expiresAt?: number
}

interface PluginRecord {
  readonly id: string
  version: string
  readonly builtin: boolean
  installState: PluginInstallState
  lifecycleState: PluginLifecycleState<ActivatedPluginHandle>
  target: PluginActivationTarget
  readonly generationTargets: Map<number, PluginActivationTarget>
  runtime: PluginExecutionRuntime
  lastError?: string
  lastActiveAt: number
  retireTimer?: ReturnType<typeof setTimeout>
  readonly memoryCache: Map<string, MemoryCacheEntry>
  readonly inFlightCallsByGen: Map<number, Map<string, AbortController>>
}

interface ActiveRpcCall {
  readonly pluginId: string
  readonly generation: number
  readonly controller: AbortController
}

export interface RegisterSandboxedPluginOptions {
  readonly id: string
  readonly version?: string
  readonly entryPath?: string
  readonly pluginRoot?: string
  readonly revisionId?: string
  readonly mode?: 'sandbox-bucket-1' | 'sandbox-dedicated'
  readonly enabled?: boolean
  readonly lazy?: boolean
  readonly resourceLimits?: WorkerResourceLimits
  readonly policy?: PluginPolicySnapshot
  readonly executable?: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly read?: readonly string[]
  readonly write?: readonly string[]
  readonly denyRead?: readonly string[]
  readonly denyWrite?: readonly string[]
  readonly network?:
    | { readonly mode: 'deny' }
    | { readonly mode: 'proxy'; readonly targets: readonly { readonly host: string; readonly port: number }[] }
  readonly limits?: Partial<SandboxLimits>
  readonly channel?: 'stdio' | 'none'
}

export interface PluginRegistryServiceOptions {
  readonly hostService?: PluginHostService
  readonly lifecycleConfig?: Partial<LifecycleMachineConfig>
  readonly idleTimeoutMs?: number
  readonly idleCheckIntervalMs?: number
  readonly maxActiveSandboxedPlugins?: number
}

export interface PluginHostCallOptions {
  readonly entityScopes?: Readonly<Record<string, readonly string[]>>
}

function mapDeactivateReason(
  reason: Extract<PluginLifecycleEffect, { type: 'deactivate_handle' }>['reason']
): 'disable' | 'update' | 'uninstall' | 'reclaim' | 'shutdown' {
  switch (reason) {
    case 'disable':
      return 'disable'
    case 'uninstall':
      return 'uninstall'
    case 'reclaim':
      return 'reclaim'
    case 'drained':
    case 'retire_timeout':
    case 'superseded':
      return 'update'
  }
}

function toRuntimeState(state: PluginLifecycleState<ActivatedPluginHandle>): PluginRuntimeState {
  switch (state.kind) {
    case 'dormant':
      return 'dormant'
    case 'activating':
      return 'activating'
    case 'active':
    case 'updating':
      return 'active'
    case 'draining':
      return 'draining'
    case 'faulted':
      return 'faulted'
    case 'disposed':
      return 'disposed'
  }
}

/**
 * Owns server-side plugin registration, serialized lifecycle state transitions,
 * monotonic `generation` fencing, domain Hook Tokens, provider lookup, and oRPC dispatch.
 */
@Injectable('PluginRegistryService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['PluginHostService'])
export class PluginRegistryService extends BaseService {
  private readonly plugins = new Map<string, PluginRecord>()
  private readonly hooks = new HookRegistry()
  private readonly rpcRouters = new PluginRpcRouterRegistry()
  private readonly providers = new Map<
    string,
    Map<string, { pluginId: string; providerId: string; provider: unknown }>
  >()
  private readonly activeCalls = new Map<string, ActiveRpcCall>()
  private readonly generationHighWater = new Map<string, number>()
  private readonly pendingActivationAborts = new Map<string, AbortController>()
  private readonly protectedDataPathProviders = new Set<(pluginId: string) => readonly string[]>()
  private readonly lifecycleQueues = new Map<string, Promise<void>>()
  private readonly pendingCallReservations = new Map<string, number>()

  private readonly inProcessRuntime = new InProcessPluginRuntime()
  private readonly lifecycleConfig: LifecycleMachineConfig
  private readonly idleTimeoutMs: number
  private readonly idleCheckIntervalMs: number
  private readonly maxActiveSandboxedPlugins: number

  private sandboxedRuntime: SandboxedPluginRuntime | null = null
  private shutdownCompleted = false

  constructor(private readonly options: PluginRegistryServiceOptions = {}) {
    super()
    this.lifecycleConfig = { ...DEFAULT_LIFECYCLE_CONFIG, ...options.lifecycleConfig }
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_BUCKET1_IDLE_TIMEOUT_MS
    this.idleCheckIntervalMs =
      options.idleCheckIntervalMs ?? Math.max(1000, Math.min(30_000, Math.floor(this.idleTimeoutMs / 2)))
    this.maxActiveSandboxedPlugins = options.maxActiveSandboxedPlugins ?? DEFAULT_MAX_ACTIVE_SANDBOXED_PLUGINS
  }

  protected async onInit(): Promise<void> {
    this.shutdownCompleted = false
    const host = this.getHostService()
    if (host) {
      this.sandboxedRuntime = new SandboxedPluginRuntime(host)
      host.setLifecycleBridge({
        isGenerationActive: (pluginId, generation) => this.isGenerationActive(pluginId, generation),
        onPluginCrashed: (pluginId, generation, error) => {
          void this.handlePluginCrashed(pluginId, generation, error)
        }
      })
    }
  }

  protected async onReady(): Promise<void> {
    const disabledIds = this.readDisabledPluginIds()
    for (const mod of getBuiltinServerPlugins()) {
      await this.registerPlugin(mod, { builtin: true, enabled: !disabledIds.has(mod.id) })
    }
    if (this.idleTimeoutMs > 0 && this.idleCheckIntervalMs > 0) {
      this.registerInterval(() => {
        void this.reclaimIdlePlugins()
      }, this.idleCheckIntervalMs)
    }
  }

  protected async onStop(): Promise<void> {
    await this.shutdownAllPlugins()
    this.getHostService()?.setLifecycleBridge(null)
  }

  protected async onDestroy(): Promise<void> {
    await this.shutdownAllPlugins()
    this.getHostService()?.setLifecycleBridge(null)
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

  isGenerationActive(pluginId: string, generation: number): boolean {
    const record = this.plugins.get(pluginId)
    if (!record) return false
    if (
      record.installState === 'installed-disabled' ||
      record.installState === 'uninstalling' ||
      record.installState === 'uninstalled'
    ) {
      return false
    }
    return isMachineGenerationActive(record.lifecycleState, generation)
  }

  getLifecycleState(pluginId: string): PluginLifecycleState<ActivatedPluginHandle> | undefined {
    return this.plugins.get(pluginId)?.lifecycleState
  }

  async registerPlugin(
    mod: ServerPluginModule,
    options?: { readonly builtin?: boolean; readonly enabled?: boolean }
  ): Promise<PluginDescriptorSummary> {
    assertValidPluginId(mod.id)
    if (this.plugins.has(mod.id)) {
      throw new PluginError(PluginErrorCode.CONFLICT, `Plugin "${mod.id}" is already registered`)
    }
    const enabled = options?.enabled !== false
    const version = mod.version ?? '0.0.1'
    const record: PluginRecord = {
      id: mod.id,
      version,
      builtin: options?.builtin ?? false,
      installState: enabled ? 'installed-enabled' : 'installed-disabled',
      lifecycleState: createInitialLifecycleState(this.generationHighWater.get(mod.id) ?? 0),
      target: {
        mode: 'in-process',
        pluginId: mod.id,
        version,
        module: mod
      },
      generationTargets: new Map(),
      runtime: this.inProcessRuntime,
      lastActiveAt: Date.now(),
      memoryCache: new Map(),
      inFlightCallsByGen: new Map()
    }
    this.plugins.set(mod.id, record)
    if (enabled) {
      await this.activatePlugin(mod.id)
    }
    return this.toSummary(record)
  }

  isBuiltinPlugin(pluginId: string): boolean {
    return this.plugins.get(pluginId)?.builtin === true
  }

  async registerSandboxedPlugin(options: RegisterSandboxedPluginOptions): Promise<PluginDescriptorSummary> {
    assertValidPluginId(options.id)
    if (this.plugins.has(options.id)) {
      throw new PluginError(PluginErrorCode.CONFLICT, `Plugin "${options.id}" is already registered`)
    }
    const mode = options.mode ?? 'sandbox-bucket-1'
    if (mode === 'sandbox-dedicated' && !options.executable && !options.args && !options.entryPath) {
      throw new PluginError(
        PluginErrorCode.INVALID_ARGUMENT,
        `Dedicated JS plugin "${options.id}" requires entryPath`,
        { outcome: 'not-dispatched' }
      )
    }
    const runtime = this.getOrCreateSandboxedRuntime()
    const enabled = options.enabled !== false
    const version = options.version ?? '0.0.1'
    const policy: PluginPolicySnapshot = options.policy ?? {
      capabilityGrants: PHASE1_CAPABILITY_METHODS,
      networkGrants: []
    }
    this.getHostService()?.setPluginPolicy(options.id, policy)

    const target: PluginActivationTarget =
      mode === 'sandbox-dedicated'
        ? {
            mode: 'sandbox-dedicated',
            pluginId: options.id,
            version,
            pluginRoot: options.pluginRoot ?? options.cwd ?? '.',
            ...(options.revisionId !== undefined ? { revisionId: options.revisionId } : {}),
            ...(options.entryPath !== undefined ? { entryPath: options.entryPath } : {}),
            ...(options.executable !== undefined ? { executable: options.executable } : {}),
            ...(options.args !== undefined ? { args: options.args } : {}),
            ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
            ...(options.env !== undefined ? { env: options.env } : {}),
            ...(options.read !== undefined ? { read: options.read } : {}),
            ...(options.write !== undefined ? { write: options.write } : {}),
            ...(options.denyRead !== undefined ? { denyRead: options.denyRead } : {}),
            ...(options.denyWrite !== undefined ? { denyWrite: options.denyWrite } : {}),
            ...(options.network !== undefined ? { network: options.network } : {}),
            ...(options.limits !== undefined ? { limits: options.limits } : {}),
            ...(options.resourceLimits !== undefined ? { resourceLimits: options.resourceLimits } : {}),
            ...(options.channel !== undefined ? { channel: options.channel } : {}),
            policy
          }
        : {
            mode: 'sandbox-bucket-1',
            pluginId: options.id,
            version,
            entryPath: options.entryPath ?? 'index.mjs',
            ...(options.pluginRoot !== undefined ? { pluginRoot: options.pluginRoot } : {}),
            ...(options.revisionId !== undefined ? { revisionId: options.revisionId } : {}),
            ...(options.resourceLimits !== undefined ? { resourceLimits: options.resourceLimits } : {}),
            policy
          }

    const highWaterGen = this.generationHighWater.get(options.id) ?? 0
    const record: PluginRecord = {
      id: options.id,
      version,
      builtin: false,
      installState: enabled ? 'installed-enabled' : 'installed-disabled',
      lifecycleState: enabled
        ? createInitialLifecycleState(highWaterGen)
        : { kind: 'disposed', generation: highWaterGen, reason: 'disabled' },
      target,
      generationTargets: new Map(),
      runtime,
      lastActiveAt: Date.now(),
      memoryCache: new Map(),
      inFlightCallsByGen: new Map()
    }
    this.plugins.set(options.id, record)

    if (enabled && options.lazy === false) {
      await this.activatePlugin(options.id)
    }
    return this.toSummary(record)
  }

  async enablePlugin(
    pluginId: string,
    options?: {
      readonly activate?: boolean
      readonly persistPreference?: boolean
      readonly broadcast?: boolean
    }
  ): Promise<PluginDescriptorSummary> {
    const record = this.plugins.get(pluginId)
    if (!record) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    }
    if (options?.persistPreference !== false) {
      await this.setPluginDisabled(pluginId, false)
    }

    await this.enqueueLifecycleOp(pluginId, async () => {
      if (record.installState === 'uninstalling' || record.installState === 'uninstalled') return
      record.installState = 'installed-enabled'
      if (record.lifecycleState.kind === 'disposed' && record.lifecycleState.reason === 'disabled') {
        await this.applyTransition(record, { type: 'enable' }, { broadcast: false })
      }
    })

    if (
      options?.activate !== false &&
      record.installState === 'installed-enabled' &&
      (record.lifecycleState.kind === 'dormant' || record.lifecycleState.kind === 'activating')
    ) {
      await this.activatePlugin(pluginId)
    }

    const summary = this.toSummary(record)
    if (options?.broadcast !== false) {
      this.broadcastStateChanged(summary)
    }
    return summary
  }

  async disablePlugin(
    pluginId: string,
    options?: { readonly persistPreference?: boolean; readonly broadcast?: boolean }
  ): Promise<PluginDescriptorSummary> {
    const record = this.plugins.get(pluginId)
    if (!record) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    }
    // Synchronous zero-await Quiesce before any persistence wait or queued teardown.
    const previousInstallState = record.installState
    record.installState = 'installed-disabled'
    this.abortPendingActivationsForPlugin(pluginId)

    if (options?.persistPreference !== false) {
      try {
        await this.setPluginDisabled(pluginId, true)
      } catch (err) {
        if (this.plugins.get(pluginId) === record && record.installState === 'installed-disabled') {
          record.installState = previousInstallState
        }
        throw err
      }
    }

    await this.enqueueLifecycleOp(pluginId, async () => {
      record.installState = 'installed-disabled'
      this.clearRetireTimer(record)
      const transition = await this.applyTransition(record, { type: 'disable' }, { broadcast: false })
      const drainingGen = record.lifecycleState.kind === 'draining' ? record.lifecycleState.generation : undefined
      if (transition.nextState.kind === 'draining' && drainingGen !== undefined) {
        await this.applyTransition(record, { type: 'drain_complete', generation: drainingGen }, { broadcast: false })
      }
    })

    const summary = this.toSummary(record)
    if (options?.broadcast !== false) {
      this.broadcastStateChanged(summary)
    }
    return summary
  }

  async retryPlugin(pluginId: string): Promise<PluginDescriptorSummary> {
    const record = this.plugins.get(pluginId)
    if (!record) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    }

    await this.enqueueLifecycleOp(pluginId, async () => {
      if (record.lifecycleState.kind !== 'faulted') return
      record.lastError = undefined
      await this.applyTransition(record, { type: 'retry' }, { broadcast: true })
    })

    return this.toSummary(record)
  }

  getPluginTarget(pluginId: string): PluginActivationTarget | undefined {
    return this.plugins.get(pluginId)?.target
  }

  getReferencedPluginRoots(pluginId: string): ReadonlySet<string> {
    const roots = new Set<string>()
    const record = this.plugins.get(pluginId)
    if (!record) return roots
    if ('pluginRoot' in record.target && record.target.pluginRoot) {
      roots.add(record.target.pluginRoot)
    }
    for (const target of record.generationTargets.values()) {
      if ('pluginRoot' in target && target.pluginRoot) {
        roots.add(target.pluginRoot)
      }
    }
    return roots
  }

  finishReplacementRollback(pluginId: string, nextInstallState: 'installed-enabled' | 'installed-disabled'): void {
    const record = this.plugins.get(pluginId)
    if (!record) return
    if (record.installState === 'updating') {
      record.installState = nextInstallState
      this.broadcastStateChanged(this.toSummary(record))
    }
  }

  commitStagedWritesTx(tx: DbOrTx, pluginId: string, generation: number): void {
    this.getHostService()?.commitStagedWritesTx?.(tx, pluginId, generation)
  }

  flushStagedPersistCache(pluginId: string, generation: number): void {
    this.getHostService()?.flushStagedPersistCache?.(pluginId, generation)
  }

  discardStagedWrites(pluginId: string, generation: number): void {
    this.getHostService()?.discardStagedWrites?.(pluginId, generation)
  }

  async updatePlugin(
    pluginId: string,
    next?: {
      readonly version?: string
      readonly target?: PluginActivationTarget
      readonly policy?: PluginPolicySnapshot
      readonly allowDisabled?: boolean
      readonly activateIfDormant?: boolean
      readonly revokeImmediate?: boolean
      readonly throwOnFailure?: boolean
      readonly isReplacement?: boolean
      readonly deferStagedCommit?: boolean
      readonly holdUpdatingOnFailure?: boolean
      readonly onCandidateGeneration?: (generation: number) => void
    }
  ): Promise<PluginDescriptorSummary> {
    const record = this.plugins.get(pluginId)
    if (!record) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    }
    if (
      record.installState !== 'installed-enabled' &&
      !(record.installState === 'installed-disabled' && next?.allowDisabled) &&
      !(record.installState === 'updating' && next?.allowDisabled)
    ) {
      throw new PluginError(PluginErrorCode.UNAVAILABLE, `Cannot update disabled plugin "${pluginId}"`, {
        outcome: 'not-dispatched'
      })
    }

    const baseTarget = next?.target ?? record.target
    const nextVersion = next?.version ?? next?.target?.version ?? baseTarget.version ?? record.version
    const mergedPolicy = next?.policy ?? ('policy' in baseTarget ? baseTarget.policy : undefined)
    const nextTarget: PluginActivationTarget =
      baseTarget.mode === 'in-process'
        ? { ...baseTarget, version: nextVersion }
        : {
            ...baseTarget,
            version: nextVersion,
            ...(mergedPolicy !== undefined ? { policy: mergedPolicy } : {})
          }

    if (record.lifecycleState.kind !== 'active') {
      const host = this.getHostService()
      const state = record.lifecycleState

      if (state.kind === 'activating') {
        const activatingGen = state.generation
        const activatingTarget = record.generationTargets.get(activatingGen) ?? record.target
        const sameRevision = !next?.isReplacement && isSameRevisionTarget(activatingTarget, nextTarget)

        const reconciledActivating =
          nextTarget.mode !== 'in-process' && nextTarget.policy
            ? this.reconcileGenerationPolicy(
                record,
                activatingGen,
                nextTarget,
                Boolean(next?.revokeImmediate),
                Boolean(next?.isReplacement)
              )
            : undefined

        if (sameRevision && !next?.throwOnFailure) {
          record.target = nextTarget
          record.version = nextVersion
          if (nextTarget.mode !== 'in-process' && nextTarget.policy) {
            host?.setPluginPolicy(pluginId, nextTarget.policy)
          }
          return this.toSummary(record)
        }

        if (!sameRevision && next?.revokeImmediate && reconciledActivating) {
          host?.setPluginPolicy(pluginId, reconciledActivating)
          if (record.target.mode !== 'in-process') {
            record.target = { ...record.target, policy: reconciledActivating }
          }
        }

        // Cross-revision or validated upgrade during suspended activation: keep `record.target` at v1 until cutover.
        let resolveHandle!: (handle: ActivatedPluginHandle) => void
        let rejectHandle!: (err: unknown) => void
        const nextPromise = new Promise<ActivatedPluginHandle>((resolve, reject) => {
          resolveHandle = resolve
          rejectHandle = reject
        })
        void nextPromise.catch(() => undefined)

        let replaceGen = 0
        let fellThrough = false
        await this.enqueueLifecycleOp(pluginId, async () => {
          if (record.lifecycleState.kind !== 'activating') {
            fellThrough = true
            return
          }
          record.installState = 'updating'
          const transition = await this.applyTransition(
            record,
            { type: 'replace_activating_start', handlePromise: nextPromise },
            { broadcast: false }
          )
          replaceGen = transition.nextState.generation
          record.generationTargets.set(replaceGen, nextTarget)
          if (nextTarget.mode !== 'in-process' && nextTarget.policy) {
            host?.setPluginPolicy(pluginId, nextTarget.policy, replaceGen)
          }
          host?.beginStagedWrites?.(pluginId, replaceGen)
          next?.onCandidateGeneration?.(replaceGen)
        })

        if (fellThrough) {
          return this.updatePlugin(pluginId, next)
        }
        if (replaceGen === 0) {
          return this.toSummary(record)
        }

        const activationAbort = this.createPendingActivationAbort(pluginId, replaceGen)
        const hostCtx = this.buildHostActivationContext(record, replaceGen, nextVersion, activationAbort.signal)
        let newHandle: ActivatedPluginHandle
        try {
          newHandle = await record.runtime.activate(nextTarget, hostCtx)
          resolveHandle(newHandle)
        } catch (err) {
          rejectHandle(err)
          host?.discardStagedWrites?.(pluginId, replaceGen)
          host?.removePluginPolicy(pluginId, replaceGen)
          record.generationTargets.delete(replaceGen)
          const message = err instanceof Error ? err.message : String(err)
          await this.enqueueLifecycleOp(pluginId, async () => {
            if (!next?.holdUpdatingOnFailure && record.installState === 'updating') {
              record.installState = 'installed-enabled'
            }
            record.lastError = message
            await this.applyTransition(
              record,
              { type: 'activate_failure', generation: replaceGen, error: message },
              { broadcast: true }
            )
          })
          if (next?.throwOnFailure) {
            throw err
          }
          return this.toSummary(record)
        } finally {
          this.clearPendingActivationAbort(pluginId, replaceGen, activationAbort)
        }

        await this.enqueueLifecycleOp(pluginId, async () => {
          if (record.installState === 'updating') record.installState = 'installed-enabled'
          const isMatching =
            record.lifecycleState.kind === 'activating' && record.lifecycleState.generation === replaceGen
          if (isMatching) {
            if (!next?.deferStagedCommit) {
              host?.commitStagedWrites?.(pluginId, replaceGen)
            }
            record.target = nextTarget
            record.version = nextVersion
            record.lastError = undefined
            const resolvedTarget = record.generationTargets.get(replaceGen) ?? nextTarget
            if (resolvedTarget.mode !== 'in-process' && resolvedTarget.policy) {
              host?.setPluginPolicy(pluginId, resolvedTarget.policy, replaceGen)
              host?.setPluginPolicy(pluginId, resolvedTarget.policy)
            }
          } else {
            host?.discardStagedWrites?.(pluginId, replaceGen)
            host?.removePluginPolicy(pluginId, replaceGen)
            record.generationTargets.delete(replaceGen)
          }
          await this.applyTransition(
            record,
            { type: 'activate_success', generation: replaceGen, handle: newHandle },
            { broadcast: true }
          )
        })
        return this.toSummary(record)
      }

      if (state.kind === 'updating') {
        if (nextTarget.mode !== 'in-process' && nextTarget.policy) {
          this.reconcileGenerationPolicy(
            record,
            state.generation,
            nextTarget,
            Boolean(next?.revokeImmediate),
            Boolean(next?.isReplacement)
          )
          this.reconcileGenerationPolicy(
            record,
            state.previous.generation,
            nextTarget,
            Boolean(next?.revokeImmediate),
            Boolean(next?.isReplacement)
          )
        }
        const updatingTarget = record.generationTargets.get(state.generation) ?? nextTarget
        if (next?.isReplacement || !isSameRevisionTarget(updatingTarget, nextTarget) || next?.throwOnFailure) {
          await state.nextPromise.catch(() => undefined)
          return this.updatePlugin(pluginId, next)
        }
        return this.toSummary(record)
      }

      record.target = nextTarget
      record.version = nextVersion
      if (nextTarget.mode !== 'in-process' && nextTarget.policy) {
        host?.setPluginPolicy(pluginId, nextTarget.policy)
      }
      if (
        record.installState === 'installed-enabled' &&
        record.lifecycleState.kind === 'dormant' &&
        next?.activateIfDormant !== false
      ) {
        await this.activatePlugin(pluginId)
      }
      return this.toSummary(record)
    }

    let resolveHandle!: (handle: ActivatedPluginHandle) => void
    let rejectHandle!: (err: unknown) => void
    const nextPromise = new Promise<ActivatedPluginHandle>((resolve, reject) => {
      resolveHandle = resolve
      rejectHandle = reject
    })
    void nextPromise.catch(() => undefined)

    if (
      record.lifecycleState.kind === 'active' &&
      next?.revokeImmediate &&
      nextTarget.mode !== 'in-process' &&
      nextTarget.policy
    ) {
      // Security revocation always preempts graceful draining for active generations without expanding older revisions.
      const prevGen = record.lifecycleState.generation
      const reconciledPrev = this.reconcileGenerationPolicy(
        record,
        prevGen,
        nextTarget,
        true,
        Boolean(next?.isReplacement)
      )
      if (reconciledPrev) {
        const host = this.getHostService()
        host?.setPluginPolicy(pluginId, reconciledPrev)
        if (record.target.mode !== 'in-process') {
          record.target = { ...record.target, policy: reconciledPrev }
        }
      }
      if (record.lifecycleState.retiring) {
        this.reconcileGenerationPolicy(
          record,
          record.lifecycleState.retiring.generation,
          nextTarget,
          true,
          Boolean(next?.isReplacement)
        )
      }
    }

    let updateGen = 0
    await this.enqueueLifecycleOp(pluginId, async () => {
      if (record.lifecycleState.kind !== 'active') return
      record.installState = 'updating'
      await this.applyTransition(record, { type: 'update_start', nextPromise }, { broadcast: false })
      updateGen = record.lifecycleState.generation
      record.generationTargets.set(updateGen, nextTarget)
      if (nextTarget.mode !== 'in-process' && nextTarget.policy) {
        this.getHostService()?.setPluginPolicy(pluginId, nextTarget.policy, updateGen)
      }
      this.getHostService()?.beginStagedWrites?.(pluginId, updateGen)
      next?.onCandidateGeneration?.(updateGen)
    })

    if (updateGen === 0) {
      return this.toSummary(record)
    }

    const activationAbort = this.createPendingActivationAbort(pluginId, updateGen)
    const hostCtx = this.buildHostActivationContext(record, updateGen, nextVersion, activationAbort.signal)
    let newHandle: ActivatedPluginHandle
    try {
      newHandle = await record.runtime.activate(nextTarget, hostCtx)
      resolveHandle(newHandle)
    } catch (err) {
      rejectHandle(err)
      this.getHostService()?.discardStagedWrites?.(pluginId, updateGen)
      this.getHostService()?.removePluginPolicy(pluginId, updateGen)
      record.generationTargets.delete(updateGen)
      const message = err instanceof Error ? err.message : String(err)
      await this.enqueueLifecycleOp(pluginId, async () => {
        if (!next?.holdUpdatingOnFailure && record.installState === 'updating') {
          record.installState = 'installed-enabled'
        }
        record.lastError = message
        await this.applyTransition(
          record,
          { type: 'update_failure', generation: updateGen, error: message },
          { broadcast: true }
        )
      })
      if (next?.throwOnFailure) {
        throw err
      }
      return this.toSummary(record)
    } finally {
      this.clearPendingActivationAbort(pluginId, updateGen, activationAbort)
    }

    await this.enqueueLifecycleOp(pluginId, async () => {
      if (record.installState === 'updating') record.installState = 'installed-enabled'
      const isMatchingUpdate =
        record.lifecycleState.kind === 'updating' && record.lifecycleState.generation === updateGen
      if (isMatchingUpdate) {
        if (!next?.deferStagedCommit) {
          this.getHostService()?.commitStagedWrites?.(pluginId, updateGen)
        }
        const resolvedTarget = record.generationTargets.get(updateGen) ?? nextTarget
        record.target = resolvedTarget
        record.version = resolvedTarget.version
        record.lastError = undefined
        if (resolvedTarget.mode !== 'in-process' && resolvedTarget.policy) {
          this.getHostService()?.setPluginPolicy(pluginId, resolvedTarget.policy, updateGen)
          this.getHostService()?.setPluginPolicy(pluginId, resolvedTarget.policy)
        }
      } else {
        this.getHostService()?.discardStagedWrites?.(pluginId, updateGen)
        this.getHostService()?.removePluginPolicy(pluginId, updateGen)
        record.generationTargets.delete(updateGen)
      }
      await this.applyTransition(
        record,
        { type: 'update_success', generation: updateGen, handle: newHandle, now: Date.now() },
        { broadcast: true }
      )

      if (record.lifecycleState.kind === 'active' && record.lifecycleState.retiring) {
        // Detach retiring generation's hooks at cutover so new hook events do not double-fire.
        record.lifecycleState.retiring.handle.retireHooks?.()
        const retiringGen = record.lifecycleState.retiring.generation
        const inFlight = record.inFlightCallsByGen.get(retiringGen)
        if (!inFlight || inFlight.size === 0) {
          this.clearRetireTimer(record)
          await this.applyTransition(record, { type: 'retire_complete', generation: retiringGen }, { broadcast: false })
        }
      }
    })

    return this.toSummary(record)
  }

  async uninstallPlugin(
    pluginId: string,
    options?: { readonly persistPreference?: boolean; readonly broadcast?: boolean }
  ): Promise<PluginDescriptorSummary> {
    const record = this.plugins.get(pluginId)
    if (!record) {
      throw new PluginError(PluginErrorCode.NOT_FOUND, `Unknown plugin "${pluginId}"`, {
        outcome: 'not-dispatched'
      })
    }
    if (record.builtin) {
      throw new PluginError(PluginErrorCode.PERMISSION_DENIED, `Built-in plugin "${pluginId}" cannot be uninstalled`, {
        outcome: 'not-dispatched'
      })
    }

    // Synchronous zero-await Quiesce before waiting on preference persistence or lifecycle queue.
    record.installState = 'uninstalling'
    this.abortPendingActivationsForPlugin(pluginId)

    if (options?.persistPreference !== false) {
      await this.setPluginDisabled(pluginId, false).catch(() => undefined)
    }

    await this.enqueueLifecycleOp(pluginId, async () => {
      this.clearRetireTimer(record)
      record.installState = 'uninstalling'
      await this.applyTransition(record, { type: 'uninstall' }, { broadcast: false })
      const drainingGen = record.lifecycleState.kind === 'draining' ? record.lifecycleState.generation : undefined
      if (record.lifecycleState.kind === 'draining' && drainingGen !== undefined) {
        await this.applyTransition(record, { type: 'drain_complete', generation: drainingGen }, { broadcast: false })
      }
      record.installState = 'uninstalled'
    })

    const summary = this.toSummary(record)
    this.plugins.delete(pluginId)
    if (options?.broadcast !== false) {
      this.broadcastStateChanged(summary)
    }
    return summary
  }

  /** Removes runtime registration without purging durable plugin storage (used when an upgrade drops server entry). */
  async unregisterPluginRuntime(pluginId: string): Promise<void> {
    const record = this.plugins.get(pluginId)
    if (!record || record.builtin) return

    record.installState = 'installed-disabled'
    this.abortPendingActivationsForPlugin(pluginId)

    await this.enqueueLifecycleOp(pluginId, async () => {
      this.clearRetireTimer(record)
      const transition = await this.applyTransition(record, { type: 'disable' }, { broadcast: false })
      const drainingGen = record.lifecycleState.kind === 'draining' ? record.lifecycleState.generation : undefined
      if (transition.nextState.kind === 'draining' && drainingGen !== undefined) {
        await this.applyTransition(record, { type: 'drain_complete', generation: drainingGen }, { broadcast: false })
      }
      this.getHostService()?.removePluginPolicy(pluginId)
    })

    this.plugins.delete(pluginId)
  }

  async reclaimIdlePlugins(
    now = Date.now(),
    options?: { readonly excludePluginId?: string }
  ): Promise<{
    readonly reclaimedPlugins: readonly string[]
    readonly stoppedBucket1: boolean
  }> {
    const candidates: PluginRecord[] = []
    const activeSandboxed: PluginRecord[] = []

    for (const record of this.plugins.values()) {
      if (record.target.mode === 'in-process') continue
      if (record.lifecycleState.kind === 'active') {
        activeSandboxed.push(record)
        const totalInFlight = this.getTotalInFlightCount(record)
        if (
          record.id !== options?.excludePluginId &&
          totalInFlight === 0 &&
          now - record.lastActiveAt >= this.idleTimeoutMs
        ) {
          candidates.push(record)
        }
      }
    }

    // Also evict oldest idle sandboxed plugins if above maxActiveSandboxedPlugins cap.
    const candidateIds = new Set(candidates.map((r) => r.id))
    if (activeSandboxed.length - candidates.length > this.maxActiveSandboxedPlugins) {
      const remainingIdle = activeSandboxed
        .filter(
          (r) => r.id !== options?.excludePluginId && !candidateIds.has(r.id) && this.getTotalInFlightCount(r) === 0
        )
        .sort((a, b) => a.lastActiveAt - b.lastActiveAt)
      let excess = activeSandboxed.length - candidates.length - this.maxActiveSandboxedPlugins
      for (const rec of remainingIdle) {
        if (excess <= 0) break
        candidates.push(rec)
        candidateIds.add(rec.id)
        excess -= 1
      }
    }

    const reclaimedPlugins: string[] = []
    for (const record of candidates) {
      await this.enqueueLifecycleOp(record.id, async () => {
        if (record.lifecycleState.kind !== 'active' || this.getTotalInFlightCount(record) > 0) return
        this.clearRetireTimer(record)
        await this.applyTransition(record, { type: 'reclaim_idle' }, { broadcast: true })
        reclaimedPlugins.push(record.id)
      })
    }

    const hostResult = await this.getHostService()?.reclaimIdleWorkers(now)
    return {
      reclaimedPlugins,
      stoppedBucket1: hostResult?.stoppedBucket1 ?? false
    }
  }

  clearPluginCache(pluginId: string): void {
    const record = this.plugins.get(pluginId)
    if (!record) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    }
    this.clearPluginCacheData(pluginId, record)
    this.purgePluginDirectoryIfConfigured('feature.plugins.cache', pluginId)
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

  /**
   * Purge caches, private plugin files, and durable SQLite storage (`plugin_kv`,
   * `plugin_entity_state`) for `pluginId`. Preserves `plugin_secret` unless
   * `includeSecrets: true` is set, respects any host-registered protected paths,
   * and never touches `feature.plugins.user_assets`. Quiesces active/draining
   * plugins and serializes inside the single per-plugin lifecycle queue.
   */
  async clearPluginData(pluginId: string, options?: { readonly includeSecrets?: boolean }): Promise<void> {
    const record = this.plugins.get(pluginId)
    if (!record) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    }

    let deferredDirError: IpcError | undefined
    await this.enqueueLifecycleOp(pluginId, async () => {
      if (record.installState === 'uninstalling' || record.installState === 'uninstalled') return
      const wasEnabled = record.installState === 'installed-enabled'
      const wasRunning =
        record.lifecycleState.kind === 'activating' ||
        record.lifecycleState.kind === 'active' ||
        record.lifecycleState.kind === 'updating'
      this.clearRetireTimer(record)
      if (wasRunning) {
        const transition = await this.applyTransition(record, { type: 'disable' }, { broadcast: false })
        if (transition.nextState.kind === 'draining') {
          await this.applyTransition(
            record,
            { type: 'drain_complete', generation: transition.nextState.generation },
            { broadcast: false }
          )
        }
      }

      const dirErrors: Error[] = []
      try {
        const protectedDataPaths = this.getProtectedDataPaths(pluginId)
        this.clearPluginCacheData(pluginId, record)
        this.getHostService()?.clearPluginRuntimeData(pluginId)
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
          deferredDirError = new IpcError(
            IpcErrorCode.INTERNAL,
            `Plugin database storage was cleared; failed to clear plugin directory: ${dirErrors.map((err) => err.message).join('; ')}`
          )
        }
      } finally {
        if (
          record.installState === 'installed-enabled' &&
          record.lifecycleState.kind === 'disposed' &&
          record.lifecycleState.reason === 'disabled'
        ) {
          await this.applyTransition(record, { type: 'enable' }, { broadcast: false })
        }
        const shouldReactivate =
          wasEnabled &&
          record.installState === 'installed-enabled' &&
          (record.target.mode === 'in-process' || wasRunning)
        if (shouldReactivate) {
          await this.activateRecordDirect(record)
        }
      }
    })

    if (deferredDirError) {
      throw deferredDirError
    }
  }

  listPlugins(): PluginDescriptorSummary[] {
    return [...this.plugins.values()].map((record) => this.toSummary(record))
  }

  getPlugin(pluginId: string): PluginDescriptorSummary | undefined {
    const record = this.plugins.get(pluginId)
    return record ? this.toSummary(record) : undefined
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
    return this.makeHookContext(pluginId, record.lifecycleState.generation, signal)
  }

  getProviders<TProvider>(token: ProviderToken<TProvider>): readonly TProvider[] {
    const bucket = this.providers.get(token.id)
    if (!bucket) return []
    return [...bucket.values()].map((entry) => entry.provider as TProvider)
  }

  /** Binds a trusted entity scope lease (`entityType:entityId`) for host-mediated plugin calls. */
  bindEntityScope(pluginId: string, entityType: EntityType, entityId: string): Disposable {
    const record = this.plugins.get(pluginId)
    if (!record) {
      throw new PluginError(PluginErrorCode.NOT_FOUND, `Unknown plugin "${pluginId}"`, {
        outcome: 'not-dispatched'
      })
    }
    const host = this.getHostService()
    if (!host) {
      return toDisposable(() => undefined)
    }
    return host.bindEntityScope(pluginId, entityType, entityId)
  }

  private acquireCallEntityScopes(
    pluginId: string,
    entityScopes?: Readonly<Record<string, readonly string[]>>
  ): Disposable {
    const host = this.getHostService()
    if (!host || !entityScopes) {
      return toDisposable(() => undefined)
    }
    const leases: Disposable[] = []
    try {
      for (const [rawType, entityIds] of Object.entries(entityScopes)) {
        const entityType = EntityTypeSchema.parse(rawType)
        for (const entityId of entityIds) {
          leases.push(host.bindEntityScope(pluginId, entityType, entityId))
        }
      }
    } catch (err) {
      for (const lease of leases) lease.dispose()
      throw err
    }
    return toDisposable(() => {
      for (const lease of leases) lease.dispose()
    })
  }

  private reservePendingCall(pluginId: string): () => void {
    this.pendingCallReservations.set(pluginId, (this.pendingCallReservations.get(pluginId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (this.pendingCallReservations.get(pluginId) ?? 0) - 1
      if (next <= 0) this.pendingCallReservations.delete(pluginId)
      else this.pendingCallReservations.set(pluginId, next)
    }
  }

  async invokeRpc(req: PluginRpcCallRequest, hostOptions?: PluginHostCallOptions): Promise<PluginRpcCallResponse> {
    const releaseReservation = this.reservePendingCall(req.pluginId)
    const scopeLease = this.acquireCallEntityScopes(req.pluginId, hostOptions?.entityScopes)
    try {
      const callId = req.callId ?? randomUUID()
      const pendingController = new AbortController()
      this.activeCalls.set(callId, { pluginId: req.pluginId, generation: 0, controller: pendingController })

      let resolved: Awaited<ReturnType<PluginRegistryService['resolveActiveCallHandle']>>
      try {
        resolved = await this.awaitActiveCallHandleWithCancel(req.pluginId, pendingController.signal)
      } catch (err) {
        this.activeCalls.delete(callId)
        throw err
      }

      if (pendingController.signal.aborted) {
        this.activeCalls.delete(callId)
        return {
          ok: false,
          error: new PluginError(PluginErrorCode.CANCELLED, 'Plugin RPC call was cancelled before dispatch', {
            outcome: 'not-dispatched'
          }).toJSON()
        }
      }

      if (!resolved) {
        this.activeCalls.delete(callId)
        return {
          ok: false,
          error: new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin "${req.pluginId}" is not active`, {
            outcome: 'not-dispatched'
          }).toJSON()
        }
      }

      const { record, handle, generation } = resolved
      record.lastActiveAt = Date.now()
      const controller = this.trackCallStart(record, generation, callId, pendingController)

      const context: CallContext = {
        signal: controller.signal,
        pluginId: req.pluginId,
        generation,
        requestId: callId
      }

      try {
        return await handle.invokeRpc(req.path, req.input, context)
      } finally {
        this.trackCallEnd(record, generation, callId)
      }
    } finally {
      scopeLease.dispose()
      releaseReservation()
    }
  }

  async *invokeRpcStream(req: PluginRpcCallRequest, hostOptions?: PluginHostCallOptions): AsyncIterable<unknown> {
    const releaseReservation = this.reservePendingCall(req.pluginId)
    const scopeLease = this.acquireCallEntityScopes(req.pluginId, hostOptions?.entityScopes)
    try {
      const callId = req.callId ?? randomUUID()
      const pendingController = new AbortController()
      this.activeCalls.set(callId, { pluginId: req.pluginId, generation: 0, controller: pendingController })

      let resolved: Awaited<ReturnType<PluginRegistryService['resolveActiveCallHandle']>>
      try {
        resolved = await this.awaitActiveCallHandleWithCancel(req.pluginId, pendingController.signal)
      } catch (err) {
        this.activeCalls.delete(callId)
        throw err
      }

      if (pendingController.signal.aborted) {
        this.activeCalls.delete(callId)
        throw new PluginError(PluginErrorCode.CANCELLED, 'Plugin RPC stream was cancelled before dispatch', {
          outcome: 'not-dispatched'
        })
      }

      if (!resolved) {
        this.activeCalls.delete(callId)
        throw new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin "${req.pluginId}" is not active`, {
          outcome: 'not-dispatched'
        })
      }

      const { record, handle, generation } = resolved
      record.lastActiveAt = Date.now()
      const controller = this.trackCallStart(record, generation, callId, pendingController)

      const context: CallContext = {
        signal: controller.signal,
        pluginId: req.pluginId,
        generation,
        requestId: callId
      }

      try {
        for await (const chunk of handle.invokeRpcStream(req.path, req.input, context)) {
          yield chunk
        }
      } finally {
        this.trackCallEnd(record, generation, callId)
      }
    } finally {
      scopeLease.dispose()
      releaseReservation()
    }
  }

  cancelRpc(callId: string): boolean {
    const active = this.activeCalls.get(callId)
    if (!active) return false
    active.controller.abort()
    this.activeCalls.delete(callId)
    const record = this.plugins.get(active.pluginId)
    if (active.generation > 0) {
      record?.inFlightCallsByGen.get(active.generation)?.delete(callId)
    }
    return true
  }

  private awaitActiveCallHandleWithCancel(
    pluginId: string,
    signal: AbortSignal
  ): Promise<Awaited<ReturnType<PluginRegistryService['resolveActiveCallHandle']>>> {
    if (signal.aborted) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      const onAbort = () => resolve(null)
      signal.addEventListener('abort', onAbort, { once: true })
      void this.resolveActiveCallHandle(pluginId).then(
        (handle) => {
          signal.removeEventListener('abort', onAbort)
          resolve(handle)
        },
        (err) => {
          signal.removeEventListener('abort', onAbort)
          reject(err)
        }
      )
    })
  }

  private async resolveActiveCallHandle(pluginId: string): Promise<{
    readonly record: PluginRecord
    readonly handle: ActivatedPluginHandle
    readonly generation: number
  } | null> {
    const record = this.plugins.get(pluginId)
    if (!record || (record.installState !== 'installed-enabled' && record.installState !== 'updating')) return null

    if (record.target.mode !== 'in-process' && record.installState === 'installed-enabled') {
      if (record.lifecycleState.kind === 'dormant') {
        await this.activatePlugin(pluginId)
      } else if (record.lifecycleState.kind === 'activating') {
        await record.lifecycleState.handlePromise.catch(() => undefined)
      }
    }

    const state = record.lifecycleState
    if (state.kind === 'active') {
      return { record, handle: state.handle, generation: state.generation }
    }
    if (state.kind === 'updating') {
      return { record, handle: state.previous.handle, generation: state.previous.generation }
    }
    return null
  }

  private trackCallStart(
    record: PluginRecord,
    generation: number,
    callId: string,
    existingController?: AbortController
  ): AbortController {
    const controller = existingController ?? new AbortController()
    this.activeCalls.set(callId, { pluginId: record.id, generation, controller })
    let genMap = record.inFlightCallsByGen.get(generation)
    if (!genMap) {
      genMap = new Map()
      record.inFlightCallsByGen.set(generation, genMap)
    }
    genMap.set(callId, controller)
    return controller
  }

  private trackCallEnd(record: PluginRecord, generation: number, callId: string): void {
    this.activeCalls.delete(callId)
    const genMap = record.inFlightCallsByGen.get(generation)
    if (genMap) {
      genMap.delete(callId)
      if (genMap.size === 0) {
        record.inFlightCallsByGen.delete(generation)
        if (record.lifecycleState.kind === 'active' && record.lifecycleState.retiring?.generation === generation) {
          void this.enqueueLifecycleOp(record.id, async () => {
            if (record.lifecycleState.kind === 'active' && record.lifecycleState.retiring?.generation === generation) {
              const remaining = record.inFlightCallsByGen.get(generation)
              if (!remaining || remaining.size === 0) {
                this.clearRetireTimer(record)
                await this.applyTransition(record, { type: 'retire_complete', generation }, { broadcast: false })
              }
            }
          })
        }
      }
    }
  }

  private getTotalInFlightCount(record: PluginRecord): number {
    let total = this.pendingCallReservations.get(record.id) ?? 0
    for (const map of record.inFlightCallsByGen.values()) {
      total += map.size
    }
    return total
  }

  private async activatePlugin(pluginId: string): Promise<void> {
    const record = this.plugins.get(pluginId)
    if (!record) return

    let resolveHandle!: (handle: ActivatedPluginHandle) => void
    let rejectHandle!: (err: unknown) => void
    let handlePromise!: Promise<ActivatedPluginHandle>
    let generation = 0
    let shouldActivate = false
    let activationTarget!: PluginActivationTarget
    let activationVersion = record.version

    await this.enqueueLifecycleOp(pluginId, async () => {
      if (record.installState !== 'installed-enabled') return
      if (record.lifecycleState.kind === 'active') return
      if (record.lifecycleState.kind === 'activating') {
        handlePromise = record.lifecycleState.handlePromise
        return
      }
      if (record.lifecycleState.kind !== 'dormant') return

      handlePromise = new Promise<ActivatedPluginHandle>((resolve, reject) => {
        resolveHandle = resolve
        rejectHandle = reject
      })
      void handlePromise.catch(() => undefined)

      record.lastError = undefined
      await this.applyTransition(record, { type: 'activate_start', handlePromise }, { broadcast: false })
      generation = record.lifecycleState.generation
      activationTarget = record.target
      activationVersion = record.version
      record.generationTargets.set(generation, activationTarget)
      shouldActivate = true
    })

    if (!shouldActivate) {
      if (handlePromise) {
        await handlePromise.catch(() => undefined)
      }
      return
    }

    const activationAbort = this.createPendingActivationAbort(pluginId, generation)
    const hostCtx = this.buildHostActivationContext(record, generation, activationVersion, activationAbort.signal)

    let handle: ActivatedPluginHandle
    try {
      handle = await record.runtime.activate(activationTarget, hostCtx)
      resolveHandle(handle)
    } catch (err) {
      rejectHandle(err)
      this.getHostService()?.removePluginPolicy(pluginId, generation)
      record.generationTargets.delete(generation)
      const message = err instanceof Error ? err.message : String(err)
      await this.enqueueLifecycleOp(pluginId, async () => {
        const endState = this.plugins.get(record.id)?.lifecycleState
        if (endState?.kind === 'activating' && endState.generation === generation) {
          record.lastError = message
          logger.error(`Failed to activate plugin "${pluginId}"`, toLogError(err))
        } else {
          logger.error(`Stale activation failed for plugin "${pluginId}"`, toLogError(err))
        }
        await this.applyTransition(
          record,
          { type: 'activate_failure', generation, error: message },
          { broadcast: false }
        )
      })
      return
    } finally {
      this.clearPendingActivationAbort(pluginId, generation, activationAbort)
    }

    await this.enqueueLifecycleOp(pluginId, async () => {
      const isMatchingActivation =
        record.lifecycleState.kind === 'activating' && record.lifecycleState.generation === generation
      if (isMatchingActivation) {
        record.lastActiveAt = Date.now()
        const genTarget = record.generationTargets.get(generation)
        if (genTarget && genTarget.mode !== 'in-process' && genTarget.policy) {
          this.getHostService()?.setPluginPolicy(pluginId, genTarget.policy, generation)
        }
      } else {
        this.getHostService()?.removePluginPolicy(pluginId, generation)
        record.generationTargets.delete(generation)
      }
      await this.applyTransition(record, { type: 'activate_success', generation, handle }, { broadcast: false })
    })

    if (record.target.mode !== 'in-process' && record.lifecycleState.kind === 'active') {
      void this.reclaimIdlePlugins(Date.now(), { excludePluginId: record.id })
    }
  }

  /**
   * Executes a full dormant -> active transition while the caller already holds
   * `enqueueLifecycleOp(record.id)` so queued operations cannot interleave before reactivation.
   */
  private async activateRecordDirect(record: PluginRecord): Promise<void> {
    if (record.installState !== 'installed-enabled' || record.lifecycleState.kind !== 'dormant') {
      return
    }
    let resolveHandle!: (handle: ActivatedPluginHandle) => void
    let rejectHandle!: (err: unknown) => void
    const handlePromise = new Promise<ActivatedPluginHandle>((resolve, reject) => {
      resolveHandle = resolve
      rejectHandle = reject
    })
    void handlePromise.catch(() => undefined)

    record.lastError = undefined
    const activationTarget = record.target
    const activationVersion = record.version
    const startTransition = await this.applyTransition(
      record,
      { type: 'activate_start', handlePromise },
      { broadcast: false }
    )
    const generation = startTransition.nextState.generation
    record.generationTargets.set(generation, activationTarget)

    const activationAbort = this.createPendingActivationAbort(record.id, generation)
    const hostCtx = this.buildHostActivationContext(record, generation, activationVersion, activationAbort.signal)
    let handle: ActivatedPluginHandle
    try {
      handle = await record.runtime.activate(activationTarget, hostCtx)
      resolveHandle(handle)
    } catch (err) {
      rejectHandle(err)
      this.getHostService()?.removePluginPolicy(record.id, generation)
      record.generationTargets.delete(generation)
      const message = err instanceof Error ? err.message : String(err)
      const currentState = this.plugins.get(record.id)?.lifecycleState
      if (currentState?.kind === 'activating' && currentState.generation === generation) {
        record.lastError = message
        logger.error(`Failed to activate plugin "${record.id}"`, toLogError(err))
      }
      await this.applyTransition(record, { type: 'activate_failure', generation, error: message }, { broadcast: false })
      return
    } finally {
      this.clearPendingActivationAbort(record.id, generation, activationAbort)
    }

    const endState = this.plugins.get(record.id)?.lifecycleState
    if (endState?.kind === 'activating' && endState.generation === generation) {
      record.lastActiveAt = Date.now()
      const genTarget = record.generationTargets.get(generation)
      if (genTarget && genTarget.mode !== 'in-process' && genTarget.policy) {
        this.getHostService()?.setPluginPolicy(record.id, genTarget.policy, generation)
      }
    } else {
      this.getHostService()?.removePluginPolicy(record.id, generation)
      record.generationTargets.delete(generation)
    }
    const endTransition = await this.applyTransition(
      record,
      { type: 'activate_success', generation, handle },
      { broadcast: false }
    )
    if (record.target.mode !== 'in-process' && endTransition.nextState.kind === 'active') {
      void this.reclaimIdlePlugins(Date.now(), { excludePluginId: record.id })
    }
  }

  private async handlePluginCrashed(pluginId: string, generation: number, error: string): Promise<void> {
    const record = this.plugins.get(pluginId)
    if (!record) return

    await this.enqueueLifecycleOp(pluginId, async () => {
      this.clearRetireTimer(record)
      if (
        record.lifecycleState.kind === 'activating' ||
        record.lifecycleState.kind === 'active' ||
        record.lifecycleState.kind === 'updating'
      ) {
        if (record.lifecycleState.generation === generation) {
          record.lastError = error
        }
      }
      await this.applyTransition(
        record,
        { type: 'worker_crashed', generation, now: Date.now(), error },
        { broadcast: true }
      )
    })
  }

  private async handleRetireTimeout(pluginId: string, retiringGeneration: number): Promise<void> {
    const record = this.plugins.get(pluginId)
    if (!record) return

    await this.enqueueLifecycleOp(pluginId, async () => {
      record.retireTimer = undefined
      if (
        record.lifecycleState.kind !== 'active' ||
        record.lifecycleState.retiring?.generation !== retiringGeneration
      ) {
        return
      }
      await this.applyTransition(
        record,
        { type: 'retire_timeout', generation: retiringGeneration },
        { broadcast: false }
      )
    })
  }

  private async applyTransition(
    record: PluginRecord,
    event: PluginLifecycleEvent<ActivatedPluginHandle>,
    options: { readonly broadcast: boolean }
  ): Promise<{ readonly nextState: PluginLifecycleState<ActivatedPluginHandle> }> {
    const { nextState, effects } = transitionLifecycleState(record.lifecycleState, event, this.lifecycleConfig)
    record.lifecycleState = nextState
    const nextHighWater =
      nextState.kind === 'active'
        ? Math.max(nextState.generation, nextState.highWaterGeneration ?? nextState.generation)
        : nextState.generation
    this.generationHighWater.set(record.id, Math.max(this.generationHighWater.get(record.id) ?? 0, nextHighWater))

    for (const effect of effects) {
      switch (effect.type) {
        case 'begin_activation':
        case 'publish_routes':
          break
        case 'abort_in_flight': {
          this.abortCallsForGeneration(record, effect.generation)
          break
        }
        case 'deactivate_handle': {
          record.generationTargets.delete(effect.generation)
          await effect.handle.deactivate({
            reason: mapDeactivateReason(effect.reason),
            graceMs: DEFAULT_DEACTIVATE_GRACE_MS
          })
          break
        }
        case 'dispose_handle': {
          record.generationTargets.delete(effect.generation)
          await effect.handle.deactivate({
            reason: 'disable',
            graceMs: effect.reason === 'crashed' ? 0 : DEFAULT_DEACTIVATE_GRACE_MS
          })
          break
        }
        case 'schedule_retire_deadline': {
          this.clearRetireTimer(record)
          const delayMs = Math.max(0, effect.deadlineAt - Date.now())
          record.retireTimer = setTimeout(() => {
            void this.handleRetireTimeout(record.id, effect.generation)
          }, delayMs)
          record.retireTimer.unref()
          break
        }
        case 'revoke_and_purge': {
          record.generationTargets.clear()
          this.clearPluginCacheData(record.id, record)
          this.getHostService()?.purgePluginData(record.id)
          this.purgeSqliteStorageIfAvailable(record.id, true)
          this.purgePluginDirectoryIfConfigured('feature.plugins.cache', record.id)
          this.purgePluginDirectoryIfConfigured(
            'feature.plugins.data',
            record.id,
            this.getProtectedDataPaths(record.id)
          )
          break
        }
        case 'broadcast_state': {
          if (options.broadcast) {
            this.broadcastStateChanged(this.toSummary(record))
          }
          break
        }
      }
    }

    return { nextState }
  }

  private createPendingActivationAbort(pluginId: string, generation: number): AbortController {
    const controller = new AbortController()
    this.pendingActivationAborts.set(`${pluginId}:${generation}`, controller)
    return controller
  }

  private clearPendingActivationAbort(pluginId: string, generation: number, controller: AbortController): void {
    const key = `${pluginId}:${generation}`
    if (this.pendingActivationAborts.get(key) === controller) {
      this.pendingActivationAborts.delete(key)
    }
  }

  private abortPendingActivationsForPlugin(pluginId: string): void {
    const prefix = `${pluginId}:`
    for (const [key, controller] of this.pendingActivationAborts.entries()) {
      if (key.startsWith(prefix)) {
        controller.abort()
      }
    }
  }

  private reconcileGenerationPolicy(
    record: PluginRecord,
    generation: number,
    nextTarget: PluginActivationTarget,
    revokeImmediate: boolean,
    forceCrossRevision = false
  ): PluginPolicySnapshot | undefined {
    const host = this.getHostService()
    if (!host || nextTarget.mode === 'in-process' || !nextTarget.policy) return undefined
    const genTarget = record.generationTargets.get(generation)
    let resolvedPolicy: PluginPolicySnapshot
    if (!forceCrossRevision && genTarget && isSameRevisionTarget(genTarget, nextTarget)) {
      resolvedPolicy = nextTarget.policy
      host.setPluginPolicy(record.id, resolvedPolicy, generation)
      record.generationTargets.set(generation, nextTarget)
    } else {
      const genBaseline =
        (genTarget && 'policy' in genTarget ? genTarget.policy : undefined) ??
        host.getPluginPolicy(record.id, generation)
      resolvedPolicy = intersectPluginPolicies(genBaseline, nextTarget.policy)
      host.setPluginPolicy(record.id, resolvedPolicy, generation)
      if (genTarget && genTarget.mode !== 'in-process') {
        record.generationTargets.set(generation, { ...genTarget, policy: resolvedPolicy })
      }
    }
    if (revokeImmediate) {
      this.abortInFlightGenerationTraffic(record, generation)
    }
    return resolvedPolicy
  }

  private abortInFlightGenerationTraffic(record: PluginRecord, generation: number): void {
    const genMap = record.inFlightCallsByGen.get(generation)
    if (genMap) {
      for (const [callId, controller] of genMap.entries()) {
        controller.abort()
        this.activeCalls.delete(callId)
      }
      record.inFlightCallsByGen.delete(generation)
    }
    this.getHostService()?.capabilityRouter?.abortGeneration(record.id, generation)
  }

  private abortCallsForGeneration(record: PluginRecord, generation: number): void {
    this.pendingActivationAborts.get(`${record.id}:${generation}`)?.abort()
    this.abortInFlightGenerationTraffic(record, generation)
  }

  private clearRetireTimer(record: PluginRecord): void {
    if (record.retireTimer !== undefined) {
      clearTimeout(record.retireTimer)
      record.retireTimer = undefined
    }
  }

  private async enqueueLifecycleOp<T>(pluginId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.lifecycleQueues.get(pluginId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    this.lifecycleQueues.set(pluginId, tail)

    await previous
    try {
      return await fn()
    } finally {
      release()
      if (this.lifecycleQueues.get(pluginId) === tail) {
        this.lifecycleQueues.delete(pluginId)
      }
    }
  }

  private async shutdownAllPlugins(): Promise<void> {
    if (this.shutdownCompleted) return
    this.shutdownCompleted = true

    for (const call of this.activeCalls.values()) {
      call.controller.abort()
    }
    this.activeCalls.clear()

    for (const record of [...this.plugins.values()]) {
      this.clearRetireTimer(record)
      record.inFlightCallsByGen.clear()
      const state = record.lifecycleState
      if (state.kind === 'active') {
        if (state.retiring) {
          await state.retiring.handle.deactivate({ reason: 'shutdown', graceMs: DEFAULT_DEACTIVATE_GRACE_MS })
        }
        await state.handle.deactivate({ reason: 'shutdown', graceMs: DEFAULT_DEACTIVATE_GRACE_MS })
      } else if (state.kind === 'updating') {
        await state.previous.handle.deactivate({ reason: 'shutdown', graceMs: DEFAULT_DEACTIVATE_GRACE_MS })
      }
      record.lifecycleState = {
        kind: 'disposed',
        generation: state.generation + 1,
        reason: 'disabled'
      }
    }

    await this.inProcessRuntime.dispose()
    await this.sandboxedRuntime?.dispose()
  }

  private buildHostActivationContext(
    record: PluginRecord,
    generation: number,
    version: string,
    activationAbortSignal?: AbortSignal
  ): HostActivationContext {
    const isStale = () => !this.isGenerationActive(record.id, generation)

    const trackedHooks = {
      tap: ((tapPluginId, tapGeneration, token, handler) =>
        this.hooks.tap(tapPluginId, tapGeneration, token, async (input, callCtx) => {
          const callId = callCtx.requestId ?? randomUUID()
          record.lastActiveAt = Date.now()
          const controller = this.trackCallStart(record, tapGeneration, callId)
          if (callCtx.signal.aborted) controller.abort()
          const onAbort = () => controller.abort()
          callCtx.signal.addEventListener('abort', onAbort, { once: true })
          try {
            return await handler(input, { ...callCtx, signal: controller.signal })
          } finally {
            callCtx.signal.removeEventListener('abort', onAbort)
            record.lastActiveAt = Date.now()
            this.trackCallEnd(record, tapGeneration, callId)
          }
        })) as HookRegistry['tap']
    } as HookRegistry

    return {
      pluginId: record.id,
      generation,
      version,
      hooks: trackedHooks,
      rpcRouters: this.rpcRouters,
      ...(activationAbortSignal !== undefined ? { activationAbortSignal } : {}),
      isStale,
      createMemoryCacheHandle: (_pluginId, staleFn) => this.createMemoryCacheHandle(record, staleFn),
      createPersistCacheHandle: (pluginId, staleFn) => this.createPersistCacheHandle(pluginId, staleFn),
      createStorageHandle: (pluginId, staleFn) => this.createStorageHandle(pluginId, staleFn),
      createSecretsHandle: (pluginId, staleFn) => this.createSecretsHandle(pluginId, staleFn),
      getPluginPaths: (pluginId) => ({
        cache: this.safeGetPluginPath('feature.plugins.cache', pluginId),
        data: this.safeGetPluginPath('feature.plugins.data', pluginId),
        userAssets: this.safeGetPluginPath('feature.plugins.user_assets', pluginId)
      }),
      emitEvent: (pluginId, event, payload, scope) => {
        application.get('IpcApiService').broadcast('plugin.event', {
          pluginId,
          event,
          payload,
          ...(scope !== undefined ? { scope } : {})
        })
      },
      registerProvider: <TProvider>(
        pluginId: string,
        token: ProviderToken<TProvider>,
        provider: TProvider
      ): Disposable => {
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
        return toDisposable(() => {
          const current = this.providers.get(token.id)
          if (current?.get(entryKey)?.provider === provider) {
            current.delete(entryKey)
          }
        })
      },
      getProviders: <TProvider>(token: ProviderToken<TProvider>): readonly TProvider[] => {
        return this.getProviders(token)
      }
    }
  }

  private createStorageHandle(pluginId: string, isStale: () => boolean): PluginStorageHandle {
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
        set: <T>(key: string, value: T) => runFenced(() => pluginStorageService.setKv(pluginId, key, value)),
        delete: (key: string) => runFenced(() => pluginStorageService.deleteKv(pluginId, key)),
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
      batch: (ops) => runFenced(() => pluginStorageService.executeBatch(pluginId, ops))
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

  private clearPluginCacheData(pluginId: string, record: PluginRecord): void {
    record.memoryCache.clear()
    this.clearPersistedPluginCache(pluginId)
    this.getHostService()?.capabilityRouter?.clearCaches?.(pluginId)
  }

  private safeGetPluginPath(
    pathKey: 'feature.plugins.cache' | 'feature.plugins.data' | 'feature.plugins.user_assets',
    pluginId: string
  ): string {
    try {
      return application.getPath(pathKey, pluginId)
    } catch {
      return path.join(os.tmpdir(), 'cherry-plugins', pathKey, pluginId)
    }
  }

  private purgePluginDirectoryIfConfigured(
    pathKey: 'feature.plugins.cache' | 'feature.plugins.data',
    pluginId: string,
    protectedPaths: readonly string[] = []
  ): void {
    try {
      application.getPath(pathKey)
    } catch {
      return
    }
    this.purgePluginDirectory(pathKey, pluginId, protectedPaths)
  }

  private purgeSqliteStorageIfAvailable(pluginId: string, includeSecrets: boolean): void {
    try {
      application.get('DbService')
    } catch {
      return
    }
    pluginStorageService.purgeForPlugin(pluginId, { includeSecrets })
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
    try {
      application.get('IpcApiService').broadcast('plugin.state_changed', summary)
    } catch {
      // Headless unit tests without IpcApiService ignore broadcasts gracefully.
    }
  }

  private broadcastStorageCleared(pluginId: string, scope: 'cache' | 'data'): void {
    try {
      application.get('IpcApiService').broadcast('plugin.storage_cleared', { pluginId, scope })
    } catch {
      // Headless unit tests without IpcApiService ignore broadcasts gracefully.
    }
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
    try {
      const cacheService = application.get('CacheService')
      const all = { ...cacheService.getPersist('plugin.persist_cache') }
      if (!(pluginId in all)) return
      delete all[pluginId]
      cacheService.setPersist('plugin.persist_cache', all)
    } catch {
      // Headless unit tests without CacheService ignore persisted cache clearing gracefully.
    }
  }

  private getHostService(): PluginHostService | undefined {
    if (this.options.hostService) return this.options.hostService
    try {
      return application.get('PluginHostService')
    } catch {
      return undefined
    }
  }

  private getOrCreateSandboxedRuntime(): SandboxedPluginRuntime {
    if (this.sandboxedRuntime) return this.sandboxedRuntime
    const host = this.getHostService()
    if (!host) {
      throw new PluginError(PluginErrorCode.UNAVAILABLE, 'PluginHostService is unavailable', {
        outcome: 'not-dispatched'
      })
    }
    this.sandboxedRuntime = new SandboxedPluginRuntime(host)
    return this.sandboxedRuntime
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
  }

  private toSummary(record: PluginRecord): PluginDescriptorSummary {
    return {
      id: record.id,
      version: record.version,
      builtin: record.builtin,
      installState: record.installState,
      runtimeState: toRuntimeState(record.lifecycleState),
      generation: record.lifecycleState.generation,
      ...(record.lastError !== undefined ? { lastError: record.lastError } : {})
    }
  }
}
