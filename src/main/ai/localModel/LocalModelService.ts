import { statfs } from 'node:fs/promises'
import path from 'node:path'

import { application } from '@application'
import type { ModelTask } from '@cherrystudio/provider-registry'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { modelService } from '@data/services/ModelService'
import { loggerService } from '@logger'
import { BaseService, Injectable, LifecycleState, Phase, ServicePhase } from '@main/core/lifecycle'
import { DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK, LOCAL_INFERENCE_RUNTIMES } from '@shared/data/presets/localModel'
import type {
  LocalModelBundleId,
  LocalModelDownloadResult,
  LocalModelStatusSnapshot
} from '@shared/data/presets/localModel'
import { LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY, LOCAL_MODEL_STATUS_CACHE_KEY } from '@shared/data/presets/localModel'

import { availableLlamaAccelerators, readGpu } from './acquisition/llamaAcceleration'
import { readNpuName } from './acquisition/npuDetection'
import { getSharedArtifact, isArtifactSupported } from './acquisition/runtimeArtifacts'
import { getLocalChatSettings, getStoredChatSettings, setChatRecommendations } from './capabilities/llm/chatSettings'
import { planChatRuntime, probeChatHost } from './capabilities/llm/hardware'
import type { ChatModelHost } from './capabilities/llm/memoryFit'
import {
  type RecommendationHost,
  bestQuants,
  type QuantCandidate,
  recommendationsFor,
  resolveEffectiveChatFit
} from './capabilities/llm/recommendations'
import { taskHooksFor } from './capabilities/taskHooks'
import { installBundle, type ResolveDownloadSourcePreference } from './installation/BundleInstaller'
import { localModelStorageService } from './installation/LocalModelStorageService'
import {
  LOCAL_MODEL_BUNDLES,
  describeChatBundle,
  findBuiltinBundle,
  sameChatRelease,
  type ChatBundle,
  type ChatModelRecord,
  type ModelBundle
} from './installation/modelBundles'
import {
  chatCandidates,
  currentSnapshot,
  chatVersions,
  displayedChat,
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

/** Free space on the volume chat model weights download to; the directory may not exist yet. */
async function freeBytesForChatModels(): Promise<number | undefined> {
  let dir = application.getPath('feature.llm.models')
  for (;;) {
    try {
      const space = await statfs(dir)
      return space.bavail * space.bsize
    } catch {
      const parent = path.dirname(dir)
      if (parent === dir) return undefined
      dir = parent
    }
  }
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
@ServicePhase(Phase.Background)
export class LocalModelService extends BaseService {
  private readonly bundleSweeps = new Map<LocalModelBundleId, Promise<void>>()
  private readonly operations = new Map<LocalModelBundleId, ModelOperation>()
  private readonly interruptions = new Map<LocalModelBundleId, InstallationInterruption>()
  private registrationPending = false
  private recommendationHost?: RecommendationHost

  // Shared runtime receipts and free space affect download plans for other models too.
  private notifyCatalogChange() {
    const cache = application.get('CacheService')
    cache.setShared(
      LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY,
      (cache.getShared(LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY) ?? 0) + 1
    )
  }

  private recommendations(host: RecommendationHost) {
    this.recommendationHost = host
    const snapshot = currentSnapshot()
    const overrides = recommendationsFor(host, snapshot)
    setChatRecommendations(overrides)
    return { snapshot, overrides }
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
    localModelStorageService.restoreInstallations()
    this.registerDisposable(
      application.get('ProviderRegistryUpdaterService').onDidUpdate(() => {
        if (this.recommendationHost) this.recommendations(this.recommendationHost)
        this.notifyCatalogChange()
      })
    )
    const bundles = this.knownBundles()
    const sweeps = [runtimeArtifactManager.sweepAll()]
    for (const bundle of bundles) {
      const id = bundle.id
      const sweep = localModelStorageService
        .sweepStaleDownloads(bundle)
        .catch((error) => {
          logger.warn('failed to sweep stale local model downloads', { bundle: id, error: String(error) })
        })
        .finally(() => {
          if (this.bundleSweeps.get(id) === sweep) this.bundleSweeps.delete(id)
        })
      this.bundleSweeps.set(id, sweep)
      sweeps.push(sweep)
    }
    await Promise.all(sweeps)
  }

  protected async onAllReady(): Promise<void> {
    // Files may have been added or deleted while the app was closed.
    this.syncRegistration()
    try {
      const { cloudHost } = await this.probeHostContext()
      this.recommendations(cloudHost)
    } catch {
      // Non-fatal: listModels() also sets host context before querying overrides.
    }
  }

  protected async onStop(): Promise<void> {
    await Promise.allSettled(
      Array.from(this.operations.values(), async (operation) => {
        if (operation.phase === 'removing') await operation.promise
        else await this.cancelDownload(operation)
      })
    )
  }

  private async probeHostContext() {
    const [host, npu, diskFreeBytes] = await Promise.all([probeChatHost(), readNpuName(), freeBytesForChatModels()])
    const gpu = await readGpu(availableLlamaAccelerators()[0])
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
            ? (host.gpuMemory.totalBytes ?? gpu?.dedicatedVramBytes ?? null)
            : (gpu?.dedicatedVramBytes ?? null)
    }
    return { host, gpu, npu, diskFreeBytes, cloudHost }
  }

  async listModels() {
    const { host, gpu, npu, diskFreeBytes, cloudHost } = await this.probeHostContext()
    const { snapshot, overrides } = this.recommendations(cloudHost)
    const candidates = chatCandidates(snapshot)
    const resident = application.get('LlmInferenceService').getResidentPlan()
    const eligible: QuantCandidate[] = []
    const bundleEntries: Array<{
      id: LocalModelBundleId
      bundle: ModelBundle
      display?: ChatModelRecord['display']
    }> = [...Object.values(LOCAL_MODEL_BUNDLES).map((bundle) => ({ id: bundle.id, bundle })), ...this.chats(candidates)]

    const models = bundleEntries.map(({ id, bundle, display }) => {
      const { task, files } = bundle
      const weightBytes = files.every((file) => file.sizeBytes !== undefined)
        ? files.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0)
        : undefined
      if (task !== 'llm') return { id, task, weightBytes }
      const versions = chatVersions(id, candidates)
      const { available } = versions
      const current = available && sameChatRelease(bundle, available.bundle) ? available : undefined
      const cloudEntry = current && overrides.get(id)
      const update =
        versions.installed && available && !current && isBundleSupported(available.bundle)
          ? chatDownloadSize(available.bundle, this.runtimePlans(available.bundle))
          : undefined
      const { settings } = getLocalChatSettings(id, versions)
      // Free memory already excludes a resident model. Its original plan holds until reallocation.
      const loaded =
        resident?.id === id &&
        resident.releaseId === bundle.releaseId &&
        resident.memory.contextSize === settings.contextSize &&
        resident.memory.mode === (settings.memoryMode ?? 'balanced')
      const memory = loaded ? resident.memory : planChatRuntime(bundle, host, settings)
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
        versions: summarizeChatVersions(versions),
        updateBytes: update ? update.archives + update.weights : undefined,
        tunedFor: bundle.tunedFor,
        priority: cloudEntry?.priority,
        fitSource,
        display: current?.display ?? display,
        memory: { ...memory, fit }
      }
    })
    const preferred = eligible.filter((entry) => entry.priority !== undefined)
    const best = bestQuants(preferred.length ? preferred : eligible)
    for (const model of models) {
      if (!model.memory || best.has(model.id)) continue
      model.priority = undefined
      if (model.memory.fit === 'recommended') {
        model.memory.fit = 'runnable'
        model.fitSource = 'local'
      }
    }
    // The same snapshot the fit ratings were computed from, so the page can explain them.
    const { cpu, totalBytes, backend } = host
    // Metal's working set and shared GPU memory both draw from system RAM.
    const dedicated = host.gpuMemory?.kind === 'dedicated' ? host.gpuMemory : undefined
    const vramBytes =
      process.platform === 'darwin' || host.gpuMemory?.kind === 'shared'
        ? undefined
        : (dedicated?.totalBytes ?? gpu?.dedicatedVramBytes)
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
        backend,
        ...chatBackends(resident?.memory.backend)
      },
      models
    }
  }

  refreshStatus(id: LocalModelBundleId): ReturnType<typeof getBundleStatus> {
    const operation = this.operations.get(id)
    if (operation && operation.phase !== 'removing') return { status: 'downloading' }
    const bundle = this.statusBundle(id)
    const info = getBundleStatus(bundle, this.interruptions.get(id))
    if (
      bundle.task === 'llm' &&
      (this.registrationPending || Boolean(this.runnableChat(id)) !== modelService.isLocalChatAvailable(id))
    ) {
      this.syncRegistration()
    }
    const { missingAccelerator } = this.publishStatus(bundle, { ...info, percent: info.status === 'ready' ? 100 : 0 })
    return missingAccelerator ? { ...info, missingAccelerator } : info
  }

  async download(
    id: LocalModelBundleId,
    resolvePreference: ResolveDownloadSourcePreference,
    options: { repairAccelerator?: boolean; releaseId?: string } = {}
  ): Promise<LocalModelDownloadResult> {
    if (this.state === LifecycleState.Stopping || this.isStopped || this.isDestroyed) return 'cancelled'
    const { repairAccelerator = false, releaseId } = options
    const current = this.operations.get(id)
    if (current) {
      if (current.phase === 'removing') throw new Error(`Local model bundle ${id} is being removed.`)
      if (
        current.phase === 'installing' &&
        (!releaseId || releaseId === bundleRevision(current.target)) &&
        current.repairAccelerator === repairAccelerator
      )
        return current.promise
      await current.promise.catch(() => {})
      return this.download(id, resolvePreference, options)
    }

    const bundle = repairAccelerator
      ? localModelStorageService.getInstallation(id)?.bundle
      : (findBuiltinBundle(id) ??
        chatCandidates().get(id)?.bundle ??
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
    const result = await installBundle({
      replaceRelease: replacing
        ? (commit) => application.get('LlmInferenceService').replaceModelThen(target.id, controller.signal, commit)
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
    if (result.kind !== 'installed') {
      const revision = bundleRevision(target)
      this.interruptions.set(
        target.id,
        result.kind === 'failed' ? { revision, kind: 'failed', detail: result.detail } : { revision, kind: 'cancelled' }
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
    this.publishStatus(target, { status: 'ready', percent: 100 })
    return 'ready'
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
        this.operations.delete(id)
        releaseGuard?.()
        if (bundle.task === 'llm') this.notifyCatalogChange()
      })
    this.operations.set(id, { phase: 'removing', target: bundle, promise })
    return promise
  }

  isDefaultModelReady(task: ModelTask): boolean {
    return this.isModelReady(DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK[task])
  }

  isModelReady(modelId: LocalModelBundleId): boolean {
    if (this.operations.has(modelId)) return false
    return getBundleStatus(this.statusBundle(modelId), this.interruptions.get(modelId)).status === 'ready'
  }

  getRuntimeInfo() {
    return {
      onnxProvider: resolveLocalInferenceProfile(true).id,
      runtimes: LOCAL_INFERENCE_RUNTIMES.filter((id) => isArtifactSupported(getSharedArtifact(id))).map((id) => ({
        id,
        installed: runtimeArtifactManager.isReady(id)
      }))
    }
  }

  private statusBundle(id: LocalModelBundleId) {
    const bundle = this.operations.get(id)?.target ?? findBuiltinBundle(id) ?? displayedChat(chatVersions(id))?.bundle
    if (!bundle) throw new Error(`Unknown local model bundle: ${id}`)
    return bundle
  }

  private runtimePlans(bundle: ChatBundle) {
    const backend =
      getStoredChatSettings(bundle.id)?.memoryMode === 'cpu'
        ? undefined
        : availableLlamaAccelerators(bundle.runtime.engine)[0]
    return runtimeArtifactManager.plan(requiredArtifacts(bundle.runtime), backend)
  }

  private publishStatus(bundle: ModelBundle, snapshot: LocalModelStatusSnapshot) {
    const { id } = bundle
    const cacheService = application.get('CacheService')
    const snapshots = cacheService.getShared(LOCAL_MODEL_STATUS_CACHE_KEY) ?? {}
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
    cacheService.setShared(LOCAL_MODEL_STATUS_CACHE_KEY, { ...snapshots, [id]: snapshot })
    return snapshot
  }

  private collectUnusedRuntimes() {
    return runtimeArtifactManager.collectUnused((id) => localModelStorageService.referencesRuntime(id))
  }
}
