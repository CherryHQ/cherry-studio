import { mkdir, readdir, stat, statfs } from 'node:fs/promises'
import path from 'node:path'

import { powerMonitor } from 'electron'
import { currentLoad, cpuTemperature, fsStats } from 'systeminformation'

import { application } from '@application'
import type { ModelTask } from '@cherrystudio/provider-registry'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { modelService } from '@data/services/ModelService'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, LifecycleState, Phase, ServicePhase } from '@main/core/lifecycle'
import { DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK, LOCAL_INFERENCE_RUNTIMES } from '@shared/data/presets/localModel'
import type {
  LocalModelBundleId,
  LocalModelDownloadResult,
  LocalModelStatusSnapshot
} from '@shared/data/presets/localModel'
import { LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY, LOCAL_MODEL_STATUS_CACHE_KEY } from '@shared/data/presets/localModel'

import { sampleGpu } from './acquisition/gpuHardware'
import { availableLlamaAccelerators, detectLlamaAcceleration } from './acquisition/llamaAcceleration'
import { readNpuName } from './acquisition/npuDetection'
import { getSharedArtifact, isArtifactSupported, type SharedArtifactId } from './acquisition/runtimeArtifacts'
import { installedArtifactDir, installedArtifactVersion } from './acquisition/runtimeStorage'
import { artifactRegistryOrder } from './acquisition/tarballArtifact'
import { resolveChatSettings, getStoredChatSettings, setChatRecommendations } from './capabilities/llm/chatSettings'
import { planChatRuntime, probeChatHost } from './capabilities/llm/hardware'
import type { ChatModelHost } from './capabilities/llm/memoryFit'
import { LLM_INCOMPATIBLE_RUNTIME } from './capabilities/llm/protocol'
import {
  type RecommendationHost,
  bestQuants,
  type QuantCandidate,
  recommendationsFor,
  matchOfficialProfile,
  profileSettings,
  resolveEffectiveChatFit
} from './capabilities/llm/recommendations'
import { taskHooksFor } from './capabilities/taskHooks'
import { installBundle, type ResolveDownloadSourcePreference } from './installation/BundleInstaller'
import { localModelStorageService } from './installation/LocalModelStorageService'
import {
  builtinModelRecords,
  LOCAL_MODEL_BUNDLES,
  describeChatBundle,
  findBuiltinBundle,
  sameChatRelease,
  type ChatBundle,
  runtimeUpgrade,
  type ChatModelRecord,
  type ModelBundle
} from './installation/modelBundles'
import {
  chatCandidates,
  currentSnapshot,
  chatVersions,
  displayedChat,
  resolveRuntimeUpdate,
  summarizeChatVersions
} from './installation/modelResolution'
import {
  chatDownloadSize,
  chatRuntimeDir,
  bundleRevision,
  getBundleStatus,
  isBundleSupported,
  type InstallationInterruption
} from './installation/modelResources'
import { runtimeArtifactManager } from './installation/RuntimeArtifactManager'
import { inferenceMetricsService } from './metrics/InferenceMetricsService'
import { resolveLocalInferenceProfile } from './runtime/inferenceAcceleration'
import { requiredArtifacts } from './runtime/modelRuntime'

const logger = loggerService.withContext('LocalModelService')

type ChatBackend = ChatModelHost['backend']

function chatBackends(active?: ChatBackend) {
  const usable = availableLlamaAccelerators()
  const candidates: ChatBackend[] = process.platform === 'darwin' ? ['metal', 'cpu'] : ['cuda', 'vulkan', 'cpu']
  const engines = candidates.map((backend) => ({
    backend,
    status:
      backend === active
        ? ('active' as const)
        : backend === 'metal' || backend === 'cpu' || usable.includes(backend)
          ? ('available' as const)
          : ('notApplicable' as const)
  }))
  return { engines, fellBackToCpu: false }
}

/** Walk a directory tree, classifying staging/temp files as cache bytes. */
async function measureTree(root: string, inStaging = false): Promise<{ dataBytes: number; cacheBytes: number }> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return { dataBytes: 0, cacheBytes: 0 }
  }
  let dataBytes = 0
  let cacheBytes = 0
  for (const entry of entries) {
    const full = path.join(root, entry.name)
    const isCache =
      inStaging ||
      entry.name === '.tmp' ||
      entry.name.endsWith('.part') ||
      entry.name.endsWith('.part.json') ||
      entry.name.includes('.tmp-')
    if (entry.isDirectory()) {
      const sub = await measureTree(full, isCache)
      dataBytes += sub.dataBytes
      cacheBytes += sub.cacheBytes
    } else if (entry.isFile()) {
      const info = await stat(full).catch(() => undefined)
      if (!info) continue
      if (isCache) cacheBytes += info.size
      else dataBytes += info.size
    }
  }
  return { dataBytes, cacheBytes }
}

/** Free space on the volume chat model weights download to; the directory may not exist yet. */
async function modelVolume() {
  let dir = application.getPath('feature.llm.models')
  for (;;) {
    try {
      const space = await statfs(dir)
      return { diskFreeBytes: space.bavail * space.bsize, diskTotalBytes: space.blocks * space.bsize }
    } catch {
      const parent = path.dirname(dir)
      if (parent === dir) return undefined
      dir = parent
    }
  }
}

type HostContext = {
  host: Omit<ChatModelHost, 'engineVersion'>
  cloudHost: RecommendationHost
}

interface DownloadOperation {
  phase: 'installing' | 'finalizing'
  target: ModelBundle
  repairAccelerator: boolean
  controller: AbortController
  promise: Promise<LocalModelDownloadResult>
}

type ModelOperation =
  | DownloadOperation
  | { phase: 'removing'; target: ModelBundle; promise: Promise<{ removed: boolean }> }

@Injectable('LocalModelService')
@DependsOn(['LlmInferenceService'])
@ServicePhase(Phase.Background)
export class LocalModelService extends BaseService {
  private readonly bundleSweeps = new Map<LocalModelBundleId, Promise<void>>()
  private readonly runtimeRecoveries = new Map<SharedArtifactId, Promise<void>>()
  private readonly attemptedRuntimeRecovery = new Set<SharedArtifactId>()
  private verification?: AbortController
  private readonly operations = new Map<LocalModelBundleId, ModelOperation>()
  private readonly interruptions = new Map<LocalModelBundleId, InstallationInterruption>()
  private registrationPending = false
  private recommendationHost?: HostContext

  // Shared runtime receipts and free space affect download plans for other models too.
  private notifyCatalogChange() {
    const cache = application.get('CacheService')
    cache.setShared(
      LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY,
      (cache.getShared(LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY) ?? 0) + 1
    )
  }

  private refreshRuntimeConsumers(restoredIds: readonly SharedArtifactId[], signal = this.verification?.signal) {
    if (restoredIds.length === 0 || signal?.aborted) return
    const restored = new Set(restoredIds)
    const affected = this.knownBundles().filter(
      (bundle) => !this.operations.has(bundle.id) && requiredArtifacts(bundle.runtime).some((id) => restored.has(id))
    )
    // The runtime is on disk now, so a failure remembered against it no longer describes the model.
    // Clearing only the importing bundle leaves every other consumer stuck at its own download error.
    for (const bundle of affected) {
      if (this.interruptions.has(bundle.id) && getBundleStatus(bundle, undefined).status === 'ready') {
        this.interruptions.delete(bundle.id)
      }
    }
    if (affected.length > 0) this.refreshCatalogStatuses(affected.map((bundle) => ({ bundle })))
    this.notifyCatalogChange()
  }

  private maybeRecoverDriftedRuntime(id: SharedArtifactId) {
    const signal = this.verification?.signal
    if (signal?.aborted || this.attemptedRuntimeRecovery.has(id)) return
    if (!runtimeArtifactManager.hasDriftedReceipt(id)) return
    this.attemptedRuntimeRecovery.add(id)
    const recovery = runtimeArtifactManager
      .sweep(id)
      .then((result) => {
        if (signal?.aborted) return
        if (result === 'busy') {
          this.attemptedRuntimeRecovery.delete(id)
          return
        }
        if (result !== 'restored') return
        this.attemptedRuntimeRecovery.delete(id)
        this.refreshRuntimeConsumers([id], signal)
      })
      .catch((error) => {
        if (!signal?.aborted) logger.warn('failed to recover drifted shared runtime', { id, error: String(error) })
      })
      .finally(() => {
        if (this.runtimeRecoveries.get(id) === recovery) this.runtimeRecoveries.delete(id)
      })
    this.runtimeRecoveries.set(id, recovery)
  }

  private recommendations(context: HostContext) {
    this.recommendationHost = context
    const snapshot = currentSnapshot()
    const candidates = chatCandidates(snapshot)
    const profile = matchOfficialProfile(context.cloudHost, snapshot.officialProfiles)
    const resident = application.get('LlmInferenceService').getResidentPlan()
    const assess = (record: ChatModelRecord, cloudContext?: number) => {
      const { bundle } = record
      const { settings } = resolveChatSettings(record, cloudContext)
      // The OS already subtracted the resident allocation from free memory. Reuse it before ranking.
      if (
        resident?.id === bundle.id &&
        resident.releaseId === bundle.releaseId &&
        resident.memory.contextSize === settings.contextSize &&
        resident.memory.mode === settings.memoryMode
      )
        return resident.memory
      const { host } = context
      const assessment = planChatRuntime(bundle, host, settings)
      return { ...assessment, fit: isBundleSupported(bundle) ? assessment.fit : ('unverified' as const) }
    }
    const assessments = new Map(
      [...candidates].map(([id, record]) => {
        const { contextSize } = profileSettings(profile, record.bundle.release)
        return [id, assess(record, contextSize)]
      })
    )
    const fits = new Map([...assessments].map(([id, assessment]) => [id, assessment.fit]))
    const overrides = recommendationsFor(context.cloudHost, snapshot, fits)
    setChatRecommendations(overrides)
    return { candidates, overrides, assessments, assess, resident }
  }

  private chats(candidates = chatCandidates()) {
    const chats = new Map(candidates)
    for (const { target: bundle } of this.operations.values()) {
      if (bundle.task === 'llm') chats.set(bundle.id, describeChatBundle(bundle))
    }
    for (const id of localModelStorageService.localInstallationIds()) {
      const local = displayedChat(chatVersions(id, candidates))
      if (local) chats.set(id, local)
    }
    return [...chats.values()]
  }

  private knownBundles() {
    return [...Object.values(LOCAL_MODEL_BUNDLES), ...this.chats().map((item) => item.bundle)]
  }

  protected async onInit(): Promise<void> {
    this.verification = new AbortController()
    const { signal } = this.verification
    this.attemptedRuntimeRecovery.clear()
    localModelStorageService.restoreInstallations()
    this.registerDisposable(
      application.get('ProviderRegistryUpdaterService').onDidUpdate(() => {
        if (this.recommendationHost) this.recommendations(this.recommendationHost)
        this.notifyCatalogChange()
      })
    )
    const bundles = this.knownBundles()
    const sweeps = [
      runtimeArtifactManager.sweepAll().then((restored) => this.refreshRuntimeConsumers(restored, signal)),
      localModelStorageService.sweepWeights().catch((error) => logger.warn('Weight cleanup failed', { error })),
      runtimeArtifactManager
        .sweepArchives(localModelStorageService.referencedArchives())
        .catch((error) => logger.warn('Runtime cleanup failed', error as Error))
    ]
    for (const bundle of bundles) {
      const id = bundle.id
      const cleanup = localModelStorageService.sweepStaleDownloads(bundle).catch((error) => {
        logger.warn('failed to sweep stale local model downloads', { bundle: id, error: String(error) })
      })
      // Only operations on this model need to wait for a potentially multi-GB recheck.
      sweeps.push(cleanup)
      const sweep = cleanup
        .then(async () => {
          if (signal.aborted || bundle.task !== 'llm' || !localModelStorageService.getInstallation(id)) return
          if (!(await localModelStorageService.restoreVerifiedFiles(id, signal))) return
          if (signal.aborted || this.operations.has(id)) return
          this.refreshStatus(id)
          this.notifyCatalogChange()
        })
        .catch((error) => {
          if (!signal.aborted) logger.warn('Failed to reverify local model', { bundle: id, error })
        })
        .finally(() => {
          if (this.bundleSweeps.get(id) === sweep) this.bundleSweeps.delete(id)
        })
      this.bundleSweeps.set(id, sweep)
    }
    await Promise.all(sweeps)
  }

  protected async onAllReady(): Promise<void> {
    // Files may have been added or deleted while the app was closed.
    this.syncRegistration()
    try {
      this.recommendations(await this.probeHostContext())
    } catch {
      // Non-fatal: listModels() also sets host context before querying overrides.
    }
  }

  private async stopVerification() {
    this.verification?.abort()
    await Promise.allSettled([...this.bundleSweeps.values(), ...this.runtimeRecoveries.values()])
  }

  protected async onDestroy(): Promise<void> {
    await this.stopVerification()
  }

  protected async onStop(): Promise<void> {
    inferenceMetricsService.stop()
    await Promise.allSettled([
      this.stopVerification(),
      ...Array.from(this.operations.values(), async (operation) => {
        if (operation.phase === 'removing') await operation.promise
        else await this.cancelDownload(operation)
      })
    ])
  }

  private async probeHostContext() {
    const [host, npu, diskFreeBytes] = await Promise.all([
      probeChatHost(),
      readNpuName(),
      modelVolume().then((volume) => volume?.diskFreeBytes)
    ])
    const { gpu } = host
    const cloudHost: RecommendationHost = {
      platform: process.platform,
      arch: process.arch,
      cpu: host.cpu,
      gpu: gpu?.name ?? null,
      ramBytes: host.totalBytes,
      vramBytes:
        process.platform === 'darwin'
          ? host.gpuMemory?.kind === 'shared'
            ? (host.gpuMemory.limitBytes ?? null)
            : null
          : host.gpuMemory?.kind === 'dedicated'
            ? (host.gpuMemory.totalBytes ?? null)
            : null
    }
    return { host, gpu, npu, diskFreeBytes, cloudHost }
  }

  async listModels() {
    const { host, gpu, npu, diskFreeBytes, cloudHost } = await this.probeHostContext()
    const { candidates, overrides, assessments, assess, resident } = this.recommendations({ host, cloudHost })
    const eligible: QuantCandidate[] = []
    const bundleEntries = [...builtinModelRecords, ...this.chats(candidates)]
    const models = bundleEntries.map(({ id, bundle, display }) => {
      const { task } = bundle
      const files = bundle.task === 'llm' ? bundle.release.files : bundle.files
      const weightBytes = files.every((file) => file.sizeBytes !== undefined)
        ? files.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0)
        : undefined
      if (task !== 'llm') return { id, task, weightBytes, display }
      const versions = chatVersions(id, candidates)
      const { available } = versions
      const current = available && sameChatRelease(bundle, available.bundle) ? available : undefined
      const cloudEntry = current && overrides.get(id)
      const upgrade = resolveRuntimeUpdate(versions.installed?.bundle, available?.bundle)
      const update =
        versions.installed &&
        available &&
        !current &&
        upgrade?.releaseId !== available.bundle.releaseId &&
        isBundleSupported(available.bundle)
          ? chatDownloadSize(available.bundle, this.runtimePlans(available.bundle))
          : undefined
      const memory = (current && assessments.get(id)) ?? assess(describeChatBundle(bundle))
      const { fit, fitSource } = resolveEffectiveChatFit(memory.fit, cloudEntry?.fit)
      const { modelId, quant, engine } = bundle.release
      const tuned = bundle.tunedFor !== undefined && bundle.tunedFor === gpu?.vendor
      if (fit === 'recommended' && (!bundle.tunedFor || tuned) && isBundleSupported(bundle)) {
        eligible.push({
          id,
          modelId,
          quant,
          priority: cloudEntry?.priority,
          tuned,
          mlx: engine === 'mlx',
          weightBytes: weightBytes ?? 0
        })
      }
      return {
        id,
        task,
        weightBytes,
        versions: summarizeChatVersions(versions, upgrade),
        updateBytes: update ? update.archives + update.weights : undefined,
        tunedFor: bundle.tunedFor,
        ...(cloudEntry?.priority !== undefined && { priority: cloudEntry.priority }),
        fitSource,
        display: current?.display ?? display,
        memory: { ...memory, fit }
      }
    })
    const preferred = eligible.filter((entry) => entry.priority !== undefined)
    const best = bestQuants(preferred.length ? preferred : eligible)
    for (const model of models) {
      if (model.task !== 'llm' || best.has(model.id)) continue
      if (model.memory.fit === 'runnable' && host.backend === 'cpu') continue
      delete model.priority
      if (model.memory.fit === 'recommended') {
        model.memory.fit = 'runnable'
        model.fitSource = 'local'
      }
    }
    // The same snapshot the fit ratings were computed from, so the page can explain them.
    const { cpu, totalBytes } = host
    this.refreshCatalogStatuses(bundleEntries)
    // Metal's working set and shared GPU memory both draw from system RAM.
    const dedicated = host.gpuMemory?.kind === 'dedicated' ? host.gpuMemory : undefined
    const vramBytes = process.platform === 'darwin' ? undefined : dedicated?.totalBytes
    return {
      host: {
        platform: process.platform,
        arch: process.arch,
        vram: vramBytes ? { totalBytes: vramBytes, freeBytes: dedicated?.freeBytes } : undefined,
        cpu,
        gpu: gpu?.name,
        gpuVendor: gpu?.vendor,
        npu,
        totalBytes,
        availableBytes: host.availableBytes ?? 0,
        diskFreeBytes,
        backend: host.backend,
        ...chatBackends(resident?.memory.backend)
      },
      models
    }
  }

  private needsRegistration(bundle: ModelBundle) {
    return (
      bundle.task === 'llm' &&
      (this.registrationPending ||
        Boolean(this.runnableChat(bundle.id)) !== modelService.isLocalChatAvailable(bundle.id))
    )
  }

  private refreshCatalogStatuses(entries: readonly { bundle: ModelBundle }[]) {
    const cache = application.get('CacheService')
    const snapshots = { ...cache.getShared(LOCAL_MODEL_STATUS_CACHE_KEY) }
    let sync = false
    for (const { bundle } of entries) {
      const { id } = bundle
      // A disk scan cannot describe an in-flight install, replacement or removal.
      if (this.operations.has(id)) continue
      const info = getBundleStatus(bundle, this.interruptions.get(id))
      if (info.hintCode === 'missing_shared_runtime') {
        for (const artifactId of requiredArtifacts(bundle.runtime)) {
          if (!runtimeArtifactManager.isReady(artifactId)) this.maybeRecoverDriftedRuntime(artifactId)
        }
      }
      snapshots[id] = this.statusSnapshot(bundle, { ...info, percent: info.status === 'ready' ? 100 : 0 })
      sync ||= this.needsRegistration(bundle)
    }
    if (sync) this.syncRegistration()
    cache.setShared(LOCAL_MODEL_STATUS_CACHE_KEY, snapshots)
  }

  refreshStatus(id: LocalModelBundleId): ReturnType<typeof getBundleStatus> {
    const operation = this.operations.get(id)
    if (operation && operation.phase !== 'removing') return { status: 'downloading' }
    const bundle = this.statusBundle(id)
    const info = getBundleStatus(bundle, this.interruptions.get(id))
    if (info.hintCode === 'missing_shared_runtime') {
      for (const artifactId of requiredArtifacts(bundle.runtime)) {
        if (!runtimeArtifactManager.isReady(artifactId)) this.maybeRecoverDriftedRuntime(artifactId)
      }
    }
    if (this.needsRegistration(bundle)) this.syncRegistration()
    const { missingAccelerator } = this.publishStatus(bundle, { ...info, percent: info.status === 'ready' ? 100 : 0 })
    return missingAccelerator ? { ...info, missingAccelerator } : info
  }

  async download(
    id: LocalModelBundleId,
    resolvePreference: ResolveDownloadSourcePreference,
    options: { repairAccelerator?: boolean; releaseId?: string; runtimeOnly?: boolean } = {}
  ): Promise<LocalModelDownloadResult> {
    if (this.state === LifecycleState.Stopping || this.isStopped || this.isDestroyed) return 'cancelled'
    const { repairAccelerator = false, releaseId, runtimeOnly = false } = options
    const current = this.operations.get(id)
    if (current) {
      if (current.phase === 'removing') throw new Error(`Local model bundle ${id} is being removed.`)
      if (
        current.phase === 'installing' &&
        !runtimeOnly &&
        (!releaseId || releaseId === bundleRevision(current.target)) &&
        current.repairAccelerator === repairAccelerator
      )
        return current.promise
      await current.promise.catch(() => {})
      return this.download(id, resolvePreference, options)
    }

    const installed = localModelStorageService.getInstallation(id)?.bundle
    const available = chatCandidates().get(id)?.bundle
    const upgrade = runtimeOnly ? resolveRuntimeUpdate(installed, available) : runtimeUpgrade(installed, available)
    if (
      runtimeOnly &&
      (!upgrade || localModelStorageService.pendingBundleFiles(upgrade).some((file) => file.key !== 'runtime'))
    ) {
      throw new Error('No compatible runtime update available')
    }
    const bundle = repairAccelerator
      ? installed
      : (upgrade ??
        (installed?.weightsDir && installed.releaseId === available?.releaseId ? installed : undefined) ??
        findBuiltinBundle(id) ??
        available ??
        localModelStorageService.getPendingInstallation(id)?.bundle)
    if (!bundle) throw new Error(`No downloadable local model: ${id}`)
    if (releaseId && (repairAccelerator || bundle.task !== 'llm' || releaseId !== bundle.releaseId)) {
      throw new Error('The available model release changed. Refresh the catalog and try again.')
    }
    const pending = Promise.withResolvers<LocalModelDownloadResult>()
    const operation: DownloadOperation = {
      phase: 'installing',
      target: bundle,
      repairAccelerator,
      controller: new AbortController(),
      promise: pending.promise.finally(() => {
        if (this.operations.get(id) !== operation) return
        this.operations.delete(id)
        const local =
          localModelStorageService.getInstallation(id) ?? localModelStorageService.getPendingInstallation(id)
        if (local && bundle.task === 'llm' && !sameChatRelease(local.bundle, bundle)) this.refreshStatus(id)
        if (bundle.task === 'llm') this.notifyCatalogChange()
      })
    }
    this.interruptions.delete(id)
    this.operations.set(id, operation)
    // Register before publishing progress so a synchronous observer joins the same operation.
    pending.resolve(this.runDownload(operation, resolvePreference))
    return operation.promise
  }

  private async runDownload(
    operation: DownloadOperation,
    resolvePreference: ResolveDownloadSourcePreference
  ): Promise<LocalModelDownloadResult> {
    const { target, controller } = operation
    const previous = target.task === 'llm' && localModelStorageService.getInstallation(target.id)
    const replacing = previous && target.task === 'llm' && !sameChatRelease(previous.bundle, target)
    try {
      const result = await installBundle({
        replaceRelease: replacing
          ? (commit) => {
              const service = application.get('LlmInferenceService')
              return target.task === 'llm' && target.weightsDir
                ? service.replaceRuntime(target.id, controller.signal, commit, () =>
                    localModelStorageService.restoreRelease(previous)
                  )
                : service.replaceModelThen(target.id, controller.signal, commit)
            }
          : undefined,
        target,
        repairAccelerator: operation.repairAccelerator,
        cpuOnly: target.task === 'llm' && getStoredChatSettings(target.id)?.memoryMode === 'cpu',
        signal: controller.signal,
        resolvePreference,
        startupSweep: this.bundleSweeps.get(target.id),
        onProgress: (snapshot) => {
          if (operation.phase === 'installing') this.publishStatus(target, snapshot)
        }
      })
      operation.phase = 'finalizing'
      if (operation.repairAccelerator) {
        const info = getBundleStatus(target)
        this.publishStatus(target, {
          ...info,
          percent: info.status === 'ready' ? 100 : 0,
          ...(result.kind === 'failed' && result.detail)
        })
        if (result.kind === 'failed') throw result.error
        return result.kind === 'cancelled' ? 'cancelled' : 'ready'
      }
      if (result.kind === 'incompatible') {
        await this.collectUnusedRuntimes()
        this.syncRegistration()
        this.publishStatus(target, { ...getBundleStatus(target), percent: 0 })
        throw result.error
      }
      if (result.kind !== 'installed') {
        const revision = bundleRevision(target)
        this.interruptions.set(
          target.id,
          result.kind === 'failed'
            ? { revision, kind: 'failed', detail: result.detail }
            : { revision, kind: 'cancelled' }
        )
      }
      if (result.kind !== 'installed' || replacing) await this.collectUnusedRuntimes()
      this.syncRegistration()
      if (result.kind === 'failed') {
        this.publishStatus(target, { status: 'error', percent: 0, ...result.detail })
        throw result.error
      }
      if (result.kind === 'cancelled') {
        this.publishStatus(target, { status: 'not_downloaded', percent: 0 })
        return 'cancelled'
      }
      const info = getBundleStatus(target)
      if (info.status !== 'ready') {
        this.publishStatus(target, { ...info, percent: 0 })
        throw Object.assign(
          new Error(`Local model bundle ${target.id} is not ready after installation (${info.status}).`),
          ...(info.hintCode === 'incompatible_runtime' ? [{ code: LLM_INCOMPATIBLE_RUNTIME }] : [])
        )
      }
      this.publishStatus(target, { status: 'ready', percent: 100 })
      return 'ready'
    } finally {
      for (const artifactId of requiredArtifacts(target.runtime)) this.attemptedRuntimeRecovery.delete(artifactId)
    }
  }

  async cancel(id: LocalModelBundleId): Promise<void> {
    const current = this.operations.get(id)
    if (current && current.phase !== 'removing') await this.cancelDownload(current)
  }

  private async cancelDownload(current: DownloadOperation) {
    current.phase = 'finalizing'
    current.controller.abort(new Error('download cancelled'))
    await current.promise.catch(() => {})
  }

  private runnableChat(id: string) {
    const installation = localModelStorageService.getInstallation(id)
    return installation && chatRuntimeDir(installation.bundle, false) ? installation.llmModel : undefined
  }

  private syncRegistration(): void {
    try {
      const runnable: ChatModelRecord['llmModel'][] = []
      for (const id of localModelStorageService.localInstallationIds()) {
        const model = this.runnableChat(id)
        if (model) runnable.push(model)
      }
      const changed = modelService.syncLocalChatModels(runnable)
      this.registrationPending = false
      if (changed) {
        notifyDataApiDataChange([{ endpoint: '/models', kind: 'membership' }, { endpoint: '/models/:uniqueModelId*' }])
      }
    } catch (error) {
      this.registrationPending = true
      logger.warn('failed to sync local chat models', { error: String(error) })
    }
  }

  async remove(id: LocalModelBundleId): Promise<{ removed: boolean }> {
    const current = this.operations.get(id)
    if (current?.phase === 'removing') return current.promise
    const bundle =
      current?.target ??
      findBuiltinBundle(id) ??
      localModelStorageService.getInstallation(id)?.bundle ??
      localModelStorageService.getPendingInstallation(id)?.bundle
    if (!bundle) {
      this.interruptions.delete(id)
      return { removed: true }
    }
    const hooks = taskHooksFor(bundle.task, id)
    const releaseGuard = hooks.acquireRemovalGuard?.()
    if (hooks.acquireRemovalGuard && !releaseGuard) return { removed: false }
    const promise = Promise.resolve()
      .then(async () => {
        if (current) await this.cancelDownload(current)
        await this.bundleSweeps.get(id)
        await hooks.terminateRuntimeThen(() => localModelStorageService.removeBundle(bundle))
        await hooks.afterRemove?.()
        this.syncRegistration()
        await this.collectUnusedRuntimes()
        this.interruptions.delete(id)
        this.publishStatus(bundle, { status: 'not_downloaded', percent: 0 })
        return { removed: true }
      })
      .finally(() => {
        for (const artifactId of requiredArtifacts(bundle.runtime)) this.attemptedRuntimeRecovery.delete(artifactId)
        this.operations.delete(id)
        releaseGuard?.()
        if (bundle.task === 'llm') this.notifyCatalogChange()
      })
    this.operations.set(id, { phase: 'removing', target: bundle, promise })
    return promise
  }

  /** Imports the shared runtimes a bundle needs from a folder, for offline machines. */
  async importRuntime(id: LocalModelBundleId, sourceDir: string): Promise<void> {
    const bundle =
      findBuiltinBundle(id) ??
      localModelStorageService.getInstallation(id)?.bundle ??
      localModelStorageService.getPendingInstallation(id)?.bundle
    if (!bundle) throw new Error(`Unknown local model bundle: ${id}`)
    const imported: SharedArtifactId[] = []
    for (const artifactId of new Set(requiredArtifacts(bundle.runtime))) {
      if (runtimeArtifactManager.isReady(artifactId)) continue
      await runtimeArtifactManager.import(artifactId, sourceDir)
      imported.push(artifactId)
    }
    // The disk is the whole truth now: a remembered download failure must stop masking the import,
    // or the card keeps showing the download error over a runtime that is actually installed.
    this.interruptions.delete(id)
    this.refreshStatus(id)
    // Other models can need the same shared runtime; they were failing for the same reason.
    this.refreshRuntimeConsumers(imported)
  }

  isDefaultModelReady(task: ModelTask): boolean {
    return this.isModelReady(DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK[task])
  }

  isModelReady(modelId: LocalModelBundleId): boolean {
    if (this.operations.has(modelId)) return false
    return getBundleStatus(this.statusBundle(modelId), this.interruptions.get(modelId)).status === 'ready'
  }

  async sampleHardware() {
    const apple = process.platform === 'darwin'
    const residency = application.get('LlmInferenceService')?.residency?.()
    const pids = residency?.session?.pids ?? []
    const sampledModelId = residency?.id
    const [load, native, preferredBackend, disk, io, temperature] = await Promise.all([
      currentLoad().catch(() => undefined),
      inferenceMetricsService.sample(pids).catch(() => undefined),
      apple ? undefined : detectLlamaAcceleration().catch(() => undefined),
      modelVolume(),
      process.platform === 'win32' ? undefined : fsStats().catch(() => undefined),
      apple ? undefined : cpuTemperature().catch(() => undefined)
    ])
    // On macOS sampleGpu() only reads utilization and memory from ioreg, never GPU temperature.
    const needsFallbackGpu = !apple || native?.gpu === undefined || native?.gpuBytes === undefined
    const graphics = needsFallbackGpu ? await sampleGpu(preferredBackend).catch(() => undefined) : undefined
    const nonnegative = (value?: number | null) =>
      value != null && Number.isFinite(value) && value >= 0 ? value : undefined
    const percent = (value?: number) => (value !== undefined && value <= 100 ? nonnegative(value) : undefined)
    return {
      ...disk,
      readBps: nonnegative(io?.rx_sec),
      writeBps: nonnegative(io?.wx_sec),
      cpu: percent(load?.currentLoad),
      cpuUser: percent(load?.currentLoadUser),
      cpuSystem: percent(load?.currentLoadSystem),
      cores: load?.cpus.length,
      gpu: percent(native?.gpu ?? graphics?.gpu),
      gpuBytes: nonnegative(native?.gpuBytes ?? graphics?.gpuBytes),
      vramFreeBytes: graphics?.vramFreeBytes,
      cpuTemp: nonnegative(native?.cpuTemp ?? temperature?.main),
      gpuTemp: nonnegative(native?.gpuTemp ?? graphics?.gpuTemp),
      thermal: apple ? powerMonitor.getCurrentThermalState() : undefined,
      npuPowerWatts: nonnegative(native?.npuPowerWatts),
      npuReadBps: nonnegative(native?.npuReadBps),
      npuWriteBps: nonnegative(native?.npuWriteBps),
      ...(native?.modelMetrics && {
        modelMetrics: {
          ...(sampledModelId && { modelId: sampledModelId }),
          ...native.modelMetrics
        }
      }),
      availableBytes: process.availableMemory()
    }
  }

  getRuntimeInfo() {
    return {
      onnxProvider: resolveLocalInferenceProfile(true).id,
      runtimes: LOCAL_INFERENCE_RUNTIMES.filter((id) => isArtifactSupported(getSharedArtifact(id))).map((id) => {
        const artifact = getSharedArtifact(id)
        const ready = runtimeArtifactManager.isReady(id)
        if (!ready) this.maybeRecoverDriftedRuntime(id)
        const installedVersion = ready ? artifact.version : installedArtifactVersion(artifact)
        return {
          id,
          installed: ready || installedVersion !== undefined,
          version: installedVersion ?? artifact.version,
          ...(!ready && installedVersion !== undefined && { availableVersion: artifact.version })
        }
      })
    }
  }

  async updateSharedRuntime(
    id: (typeof LOCAL_INFERENCE_RUNTIMES)[number],
    resolvePreference: ResolveDownloadSourcePreference
  ): Promise<void> {
    if (this.state === LifecycleState.Stopping || this.isStopped || this.isDestroyed) return
    const artifact = getSharedArtifact(id)
    if (!isArtifactSupported(artifact)) throw new Error(`Unsupported runtime: ${id}`)
    const preferred = id === 'llama-server' ? await detectLlamaAcceleration() : undefined
    const plans = runtimeArtifactManager.plan([id], preferred)
    try {
      if (plans.length > 0) {
        const llm = application.get('LlmInferenceService')
        const residency = llm.residency()
        if (residency?.session?.engine === id) await llm.unload(residency.id)
        const registryOrder = artifactRegistryOrder(await resolvePreference())
        await runtimeArtifactManager.ensure(plans[0], new AbortController().signal, undefined, registryOrder)
      }
      await localModelStorageService.syncRuntimeVersion(id, artifact.version)
      this.refreshCatalogStatuses([...builtinModelRecords, ...this.chats()])
      this.syncRegistration()
    } finally {
      this.attemptedRuntimeRecovery.delete(id)
    }
  }

  resolveModelOpenTarget(id: LocalModelBundleId): { kind: 'dir' | 'file'; path: string } | null {
    const bundle = localModelStorageService.getInstallation(id)?.bundle ?? findBuiltinBundle(id)
    return bundle ? localModelStorageService.resolveOpenTarget(bundle) : null
  }

  resolveRuntimeOpenDir(id: (typeof LOCAL_INFERENCE_RUNTIMES)[number]): string | null {
    const artifact = getSharedArtifact(id)
    if (!runtimeArtifactManager.isReady(id) && installedArtifactVersion(artifact) === undefined) return null
    return installedArtifactDir(artifact) ?? null
  }

  modelsRootDir(): string {
    return path.dirname(application.getPath('feature.llm.models'))
  }

  async ensureModelsRootDir(): Promise<string> {
    const dir = this.modelsRootDir()
    await mkdir(dir, { recursive: true })
    return dir
  }

  async getStorageInfo() {
    const modelsDir = this.modelsRootDir()
    const [modelsTree, ...runtimeTrees] = await Promise.all([
      measureTree(modelsDir),
      ...LOCAL_INFERENCE_RUNTIMES.map((id) => measureTree(application.getPath(getSharedArtifact(id).installDirKey)))
    ])
    const runtimesBytes = runtimeTrees.reduce((sum, item) => sum + item.dataBytes, 0)
    const cacheBytes = modelsTree.cacheBytes + runtimeTrees.reduce((sum, item) => sum + item.cacheBytes, 0)
    return {
      modelsDir,
      modelsBytes: modelsTree.dataBytes,
      runtimesBytes,
      cacheBytes
    }
  }

  async cleanCache(): Promise<{ freedBytes: number }> {
    const signal = this.verification?.signal
    this.attemptedRuntimeRecovery.clear()
    const before = await this.getStorageInfo()
    const beforeTotal = before.modelsBytes + before.runtimesBytes + before.cacheBytes
    const bundleCleanups = this.knownBundles().map(async (bundle) => {
      const { id } = bundle
      if (this.operations.has(id)) return
      const pending = this.bundleSweeps.get(id)
      if (pending) return pending

      const sweep = localModelStorageService
        .sweepStaleDownloads(bundle)
        .catch((error) => logger.warn('failed to sweep stale local model downloads', { bundle: id, error }))
        .finally(() => this.bundleSweeps.delete(id))
      this.bundleSweeps.set(id, sweep)
      await sweep
    })
    let restoredRuntimes: SharedArtifactId[] = []
    await Promise.all([
      ...bundleCleanups,
      localModelStorageService.sweepWeights().catch((error) => logger.warn('Weight cleanup failed', { error })),
      runtimeArtifactManager
        .sweepArchives(localModelStorageService.referencedArchives())
        .catch((error) => logger.warn('Runtime cleanup failed', error as Error)),
      runtimeArtifactManager.sweepAll().then((restored) => {
        restoredRuntimes = restored
      }),
      this.collectUnusedRuntimes()
    ])
    this.refreshRuntimeConsumers(restoredRuntimes, signal)
    const after = await this.getStorageInfo()
    const afterTotal = after.modelsBytes + after.runtimesBytes + after.cacheBytes
    return { freedBytes: Math.max(0, beforeTotal - afterTotal) }
  }

  private statusBundle(id: LocalModelBundleId) {
    const bundle = this.operations.get(id)?.target ?? findBuiltinBundle(id) ?? displayedChat(chatVersions(id))?.bundle
    if (!bundle) throw new Error(`Unknown local model bundle: ${id}`)
    return bundle
  }

  private runtimePlans(bundle: ChatBundle) {
    const backend = getStoredChatSettings(bundle.id)?.memoryMode === 'cpu' ? undefined : availableLlamaAccelerators()[0]
    return runtimeArtifactManager.plan(requiredArtifacts(bundle.runtime), backend)
  }

  private publishStatus(bundle: ModelBundle, snapshot: LocalModelStatusSnapshot) {
    const { id } = bundle
    const cacheService = application.get('CacheService')
    const snapshots = cacheService.getShared(LOCAL_MODEL_STATUS_CACHE_KEY) ?? {}
    const status = this.statusSnapshot(bundle, snapshot)
    cacheService.setShared(LOCAL_MODEL_STATUS_CACHE_KEY, { ...snapshots, [id]: status })
    return status
  }

  private statusSnapshot(bundle: ModelBundle, snapshot: LocalModelStatusSnapshot) {
    if (
      bundle.task === 'llm' &&
      snapshot.status !== 'downloading' &&
      snapshot.status !== 'unsupported' &&
      isBundleSupported(bundle)
    ) {
      const plans = this.runtimePlans(bundle)
      if (plans.some((plan) => plan.steps.some((step) => !step.required)))
        snapshot = { ...snapshot, missingAccelerator: true }
      const size = chatDownloadSize(bundle, plans)
      if (size) {
        const totalWeights = bundle.files.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0)
        const keptBytes = snapshot.status === 'ready' ? 0 : totalWeights - size.weights
        snapshot = {
          ...snapshot,
          remainingDownloadBytes: size.weights + size.archives,
          downloadPlan: size.downloadPlan,
          ...(keptBytes > 0 && { keptBytes })
        }
      }
    } else if (
      bundle.task !== 'llm' &&
      snapshot.status !== 'downloading' &&
      snapshot.status !== 'unsupported' &&
      snapshot.status !== 'ready'
    ) {
      const keptBytes = localModelStorageService.keptBundleBytes(bundle)
      if (keptBytes > 0) snapshot = { ...snapshot, keptBytes }
    }
    return snapshot
  }

  private collectUnusedRuntimes() {
    return runtimeArtifactManager.collectUnused((id) => localModelStorageService.referencesRuntime(id))
  }
}
