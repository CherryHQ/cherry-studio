import { statfs } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { application } from '@application'
import type { ModelTask } from '@cherrystudio/provider-registry'
import { loggerService } from '@logger'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK } from '@shared/data/presets/localModel'
import type {
  LocalModelBundleId,
  LocalModelDownloadResult,
  LocalModelStatusSnapshot
} from '@shared/data/presets/localModel'
import { LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY, LOCAL_MODEL_STATUS_CACHE_KEY } from '@shared/data/presets/localModel'

import {
  detectLlamaAcceleration,
  llamaBackendState,
  readGpu,
  readLlamaGpuMemory,
  readMetalWorkingSetBytes
} from './acquisition/llamaAcceleration'
import { readNpuName } from './acquisition/npuDetection'
import { getSharedArtifact, type SharedArtifactId } from './acquisition/runtimeArtifacts'
import { setChatRecommendations } from './capabilities/llm/chatSettings'
import { type ChatModelHost, chatModelMemoryFit } from './capabilities/llm/memoryFit'
import {
  type RecommendationHost,
  recommendationsFor,
  resolveEffectiveChatFit
} from './capabilities/llm/recommendations'
import { taskHooksFor } from './capabilities/taskHooks'
import { BundleInstaller, type ResolveDownloadSourcePreference } from './installation/BundleInstaller'
import { localModelStorageService } from './installation/LocalModelStorageService'
import {
  LOCAL_MODEL_BUNDLES,
  describeChatBundle,
  findBuiltinBundle,
  sameChatRelease,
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
import { isLocalInferenceHardwareAccelerationSupported } from './runtime/inferenceAcceleration'
import { requiredArtifacts } from './runtime/modelRuntime'

const logger = loggerService.withContext('LocalModelService')

type ChatBackend = ChatModelHost['backend']

/** Every backend this platform can run chat models on, and which one is in use. */
function chatBackends(active: ChatBackend) {
  if (process.platform === 'darwin') {
    return { engines: [{ backend: 'metal' as const, status: 'active' as const }], fellBackToCpu: false }
  }
  const { usable, fellBackToCpu } = llamaBackendState()
  const engines = (['cuda', 'vulkan', 'cpu'] as const).map((backend) => ({
    backend,
    status:
      backend === active
        ? ('active' as const)
        : backend === 'cpu' || usable.includes(backend)
          ? ('available' as const)
          : ('notApplicable' as const)
  }))
  return { engines, fellBackToCpu }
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

@Injectable('LocalModelService')
@ServicePhase(Phase.Background)
export class LocalModelService extends BaseService {
  private readonly bundleSweeps = new Map<LocalModelBundleId, Promise<void>>()
  private readonly artifactBundleSweeps = new Map<SharedArtifactId, Set<Promise<void>>>()
  private readonly installers = new Map<LocalModelBundleId, BundleInstaller>()

  private recommendationHost?: RecommendationHost

  private recommendations(host: RecommendationHost) {
    this.recommendationHost = host
    const snapshot = currentSnapshot()
    const overrides = recommendationsFor(host, snapshot)
    setChatRecommendations(overrides)
    return { snapshot, overrides }
  }

  private chats(selection?: ReturnType<LocalModelService['recommendations']>) {
    const candidates = chatCandidates(selection?.snapshot)
    const chats = new Map(candidates)
    if (selection?.snapshot.officialProfiles.length) {
      for (const [id, item] of chats) {
        const recommendation = selection.overrides.get(id)
        if (!item.bundle.release.preset && recommendation?.fit == null && recommendation?.priority === undefined)
          chats.delete(id)
      }
    }
    for (const [id, installer] of this.installers) {
      const bundle = installer.getBundle()
      if (!installer.isIdle() && bundle.task === 'llm') chats.set(id, describeChatBundle(bundle))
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

  private createInstaller(bundle: ModelBundle): BundleInstaller {
    return new BundleInstaller(
      bundle,
      taskHooksFor(bundle.task, bundle.id),
      (snapshot) => this.publishStatus(bundle, snapshot),
      () => this.gcSharedArtifacts(),
      (signal) => this.waitForPathsSweep(bundle, signal)
    )
  }

  protected async onInit(): Promise<void> {
    localModelStorageService.restoreInstallations()
    this.registerDisposable(
      application.get('ProviderRegistryUpdaterService').onDidUpdate(() => {
        if (this.recommendationHost) this.recommendations(this.recommendationHost)
        const cache = application.get('CacheService')
        cache.setShared(
          LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY,
          (cache.getShared(LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY) ?? 0) + 1
        )
      })
    )
    const tasks = this.knownBundles().map((bundle) => {
      const id = bundle.id
      const artifacts = requiredArtifacts(bundle.runtime)
      const task = (async () => {
        try {
          await localModelStorageService.sweepStaleDownloads(bundle)
        } catch (error) {
          logger.warn('failed to sweep stale local model downloads', { bundle: id, error: String(error) })
        }
      })()
      const tracked = task.finally(() => {
        if (this.bundleSweeps.get(id) === tracked) this.bundleSweeps.delete(id)
        for (const artifact of artifacts) {
          const set = this.artifactBundleSweeps.get(artifact)
          set?.delete(tracked)
          if (set?.size === 0) this.artifactBundleSweeps.delete(artifact)
        }
      })
      this.bundleSweeps.set(id, tracked)
      for (const artifact of artifacts) {
        let set = this.artifactBundleSweeps.get(artifact)
        if (!set) {
          set = new Set()
          this.artifactBundleSweeps.set(artifact, set)
        }
        set.add(tracked)
      }
      return tracked
    })
    await Promise.all(tasks)
  }

  protected async onAllReady(): Promise<void> {
    // Files may have been added or deleted while the app was closed.
    await Promise.all(this.knownBundles().map((bundle) => this.installerFor(bundle).syncInstallState()))
    try {
      const { cloudHost } = await this.probeHostContext()
      this.recommendations(cloudHost)
    } catch {
      // Non-fatal: listModels() also sets host context before querying overrides.
    }
  }

  protected async onStop(): Promise<void> {
    await Promise.all([...this.installers.values()].map((installer) => installer.settle()))
  }

  private async probeHostContext() {
    const acceleration = await detectLlamaAcceleration()
    const [gpuMemory, gpu, npu, diskFreeBytes, metalWorkingSetBytes] = await Promise.all([
      readLlamaGpuMemory(acceleration),
      readGpu(acceleration),
      readNpuName(),
      freeBytesForChatModels(),
      process.platform === 'darwin' ? readMetalWorkingSetBytes() : Promise.resolve(undefined)
    ])
    const host: Omit<ChatModelHost, 'engineVersion'> = {
      gpuMemory,
      availableBytes: process.availableMemory(),
      totalBytes: os.totalmem(),
      cpu: os.cpus()[0]?.model ?? '',
      backend: process.platform === 'darwin' ? 'metal' : (acceleration ?? 'cpu')
    }
    const cloudHost: RecommendationHost = {
      platform: process.platform,
      arch: process.arch,
      cpu: host.cpu,
      gpu: gpu?.name ?? null,
      ramBytes: host.totalBytes,
      vramBytes:
        process.platform === 'darwin'
          ? (metalWorkingSetBytes ?? null)
          : host.gpuMemory?.kind === 'dedicated'
            ? (host.gpuMemory.totalBytes ?? gpu?.dedicatedVramBytes ?? null)
            : (gpu?.dedicatedVramBytes ?? null)
    }
    return { host, gpu, npu, diskFreeBytes, cloudHost }
  }

  async listModels() {
    const { host, gpu, npu, diskFreeBytes, cloudHost } = await this.probeHostContext()
    const selection = this.recommendations(cloudHost)
    const totalMemoryPoolBytes =
      host.totalBytes + (host.gpuMemory?.kind === 'dedicated' ? (host.gpuMemory.totalBytes ?? 0) : 0)

    const bundleEntries: Array<{
      id: LocalModelBundleId
      bundle: ModelBundle
      display?: ChatModelRecord['display']
    }> = [...Object.values(LOCAL_MODEL_BUNDLES).map((bundle) => ({ id: bundle.id, bundle })), ...this.chats(selection)]

    const models = bundleEntries.map(({ id, bundle, display }) => {
      const { task, files } = bundle
      const weightBytes = files.every((file) => file.sizeBytes !== undefined)
        ? files.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0)
        : undefined
      if (task !== 'llm') return { id, task, weightBytes }
      const versions = chatVersions(id, chatCandidates(selection.snapshot))
      const { available } = versions
      const current = available && sameChatRelease(bundle, available.bundle) ? available : undefined
      const cloudEntry = current && selection.overrides.get(id)
      const chat = bundle.runtime.config
      const localFit = chatModelMemoryFit(
        chat,
        { ...host, engineVersion: getSharedArtifact(requiredArtifacts(bundle.runtime)[0]).version },
        weightBytes
      )
      const { fit, fitSource } = resolveEffectiveChatFit({
        cloudFit: cloudEntry?.fit,
        localFit,
        weightBytes,
        totalMemoryPoolBytes
      })
      return {
        id,
        task,
        weightBytes,
        versions: summarizeChatVersions(versions),
        tunedFor: (current?.bundle ?? bundle).tunedFor,
        ...(cloudEntry?.priority !== undefined && { priority: cloudEntry.priority }),
        fitSource,
        display: current?.display ?? display,
        memory: {
          bytes: chat.memoryBytes?.maxContext,
          contextSize: cloudEntry?.contextSize ?? chat.maxContextSize,
          fit
        }
      }
    })
    // The same snapshot the fit ratings were computed from, so the page can explain them.
    const { cpu, totalBytes, availableBytes, backend } = host
    return {
      host: {
        cpu,
        gpu: gpu?.name,
        gpuVendor: gpu?.vendor,
        npu,
        totalBytes,
        availableBytes,
        diskFreeBytes,
        backend,
        ...chatBackends(backend)
      },
      models
    }
  }

  refreshStatus(id: LocalModelBundleId): ReturnType<BundleInstaller['getStatusInfo']> {
    const installer = this.statusInstaller(id)
    const snapshot = installer.getStatusSnapshot()
    this.publishStatus(installer.getBundle(), snapshot)
    return {
      status: snapshot.status,
      ...(snapshot.errorCode && { errorCode: snapshot.errorCode }),
      ...(snapshot.errorDetail && { errorDetail: snapshot.errorDetail }),
      ...(snapshot.hintCode && { hintCode: snapshot.hintCode })
    }
  }

  async download(
    id: LocalModelBundleId,
    resolvePreference: ResolveDownloadSourcePreference
  ): Promise<LocalModelDownloadResult> {
    const bundle =
      this.activeBundle(id) ??
      findBuiltinBundle(id) ??
      chatCandidates().get(id)?.bundle ??
      localModelStorageService.getPendingInstallation(id)?.bundle
    if (!bundle) throw new Error(`No downloadable local model: ${id}`)
    const installer = this.installerFor(bundle)
    try {
      return await installer.download(resolvePreference)
    } finally {
      const local = localModelStorageService.getInstallation(id) ?? localModelStorageService.getPendingInstallation(id)
      if (local && local.bundle !== installer.getBundle() && installer.isIdle()) this.refreshStatus(id)
    }
  }

  async cancel(id: LocalModelBundleId): Promise<void> {
    await this.installers.get(id)?.cancel()
  }

  async remove(id: LocalModelBundleId): Promise<Awaited<ReturnType<BundleInstaller['remove']>>> {
    const bundle =
      this.activeBundle(id) ??
      findBuiltinBundle(id) ??
      localModelStorageService.getInstallation(id)?.bundle ??
      localModelStorageService.getPendingInstallation(id)?.bundle
    if (!bundle) {
      this.installers.delete(id)
      return { removed: true }
    }
    const result = await this.installerFor(bundle).remove()
    if (result.removed) this.installers.delete(id)
    return result
  }

  isDefaultModelReady(task: ModelTask): boolean {
    return this.isModelReady(DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK[task])
  }

  isModelReady(modelId: LocalModelBundleId): boolean {
    return this.statusInstaller(modelId).getStatus() === 'ready'
  }

  isHardwareAccelerationSupported(): boolean {
    return isLocalInferenceHardwareAccelerationSupported()
  }

  private activeBundle(id: LocalModelBundleId) {
    const installer = this.installers.get(id)
    return installer && !installer.isIdle() ? installer.getBundle() : undefined
  }

  private statusInstaller(id: LocalModelBundleId) {
    const bundle = this.activeBundle(id) ?? findBuiltinBundle(id) ?? displayedChat(chatVersions(id))?.bundle
    if (!bundle) throw new Error(`Unknown local model bundle: ${id}`)
    return this.installerFor(bundle)
  }

  private installerFor(bundle: ModelBundle): BundleInstaller {
    const existing = this.installers.get(bundle.id)
    if (existing && (!existing.isIdle() || existing.getBundle() === bundle)) return existing
    const installer = this.createInstaller(bundle)
    this.installers.set(bundle.id, installer)
    return installer
  }

  private waitForPathsSweep(bundle: ModelBundle, signal: AbortSignal): Promise<void> {
    const pending = new Set<Promise<void>>()
    const own = this.bundleSweeps.get(bundle.id)
    if (own) pending.add(own)
    for (const artifact of requiredArtifacts(bundle.runtime)) {
      for (const sweep of this.artifactBundleSweeps.get(artifact) ?? []) {
        pending.add(sweep)
      }
    }
    if (signal.aborted) return Promise.reject(this.abortError(signal))
    if (pending.size === 0) return Promise.resolve()

    const allSweeps = Promise.all(pending).then(() => undefined)
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        cleanup()
        reject(this.abortError(signal))
      }
      const cleanup = () => signal.removeEventListener('abort', onAbort)
      signal.addEventListener('abort', onAbort, { once: true })
      allSweeps.then(
        () => {
          cleanup()
          resolve()
        },
        (error) => {
          cleanup()
          reject(error)
        }
      )
    })
  }

  private abortError(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error('aborted')
  }

  private publishStatus(bundle: ModelBundle, snapshot: LocalModelStatusSnapshot): void {
    const { id } = bundle
    const cacheService = application.get('CacheService')
    const snapshots = cacheService.getShared(LOCAL_MODEL_STATUS_CACHE_KEY) ?? {}
    if (bundle.task === 'llm' && snapshot.status !== 'downloading' && snapshot.status !== 'unsupported') {
      const size = localModelStorageService.chatDownloadSize(bundle)
      if (size) {
        const totalWeights = bundle.files.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0)
        const keptBytes = snapshot.status === 'ready' ? 0 : totalWeights - size.weights
        snapshot = {
          ...snapshot,
          remainingDownloadBytes: size.weights + size.archives,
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
  }

  private async gcSharedArtifacts(): Promise<void> {
    const known = new Set<SharedArtifactId>()
    const stillNeeded = new Set<SharedArtifactId>()

    for (const bundle of this.knownBundles()) {
      const installed = localModelStorageService.scanBundleFiles(bundle).status === 'installed'
      for (const artifact of requiredArtifacts(bundle.runtime)) {
        known.add(artifact)
        if (installed) stillNeeded.add(artifact)
      }
    }

    for (const artifact of known) {
      if (stillNeeded.has(artifact)) continue
      try {
        await localModelStorageService.removeArtifactIfUnused(artifact)
      } catch (error) {
        logger.warn('failed to remove an unused shared runtime', { artifact, error: String(error) })
      }
    }
  }
}
