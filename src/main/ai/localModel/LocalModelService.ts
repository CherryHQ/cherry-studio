import { statfs } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { application } from '@application'
import { loggerService } from '@logger'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type {
  LocalModelBundleId,
  LocalModelCapability,
  LocalModelDownloadResult,
  LocalModelStatusSnapshot
} from '@shared/data/presets/localModel'
import {
  LOCAL_MODEL_CLOUD_CATALOG_REVISION_CACHE_KEY,
  LOCAL_MODEL_STATUS_CACHE_KEY
} from '@shared/data/presets/localModel'
import type { OutputFor } from '@shared/ipc/types'

import {
  detectLlamaAcceleration,
  llamaBackendState,
  readGpu,
  readLlamaGpuMemory,
  readMetalWorkingSetBytes
} from './acquisition/llamaAcceleration'
import { readNpuName } from './acquisition/npuDetection'
import { capabilityHooksFor } from './capabilities/capabilityHooks'
import { type ChatModelHost, chatModelMemoryFit } from './capabilities/llm/memoryFit'
import {
  ALL_MODEL_BUNDLE_IDS,
  defaultBundleForCapability,
  getAllKnownModelBundles,
  getModelBundle,
  getSharedArtifact
} from './catalog/catalog'
import { type CloudCatalogHostInfo, localModelCloudCatalog, resolveEffectiveChatFit } from './catalog/cloudCatalog'
import type { ModelBundle, SharedArtifactId } from './catalog/types'
import { BundleInstaller, type ResolveDownloadSourcePreference } from './installation/BundleInstaller'
import { localModelStorageService } from './installation/LocalModelStorageService'
import { isLocalInferenceHardwareAccelerationSupported } from './runtime/inferenceAcceleration'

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
  let dir = application.getPath(defaultBundleForCapability('llm').installDirKey)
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
  private catalogRefreshController: AbortController | null = null
  private catalogRefreshInFlight: Promise<void> | null = null
  private stopping = false

  private createInstaller(bundle: ModelBundle): BundleInstaller {
    return new BundleInstaller(
      bundle,
      capabilityHooksFor(bundle.capability, bundle.id),
      (snapshot) => this.publishStatus(bundle.id, snapshot),
      () => this.gcSharedArtifacts(),
      (signal) => this.waitForPathsSweep(bundle, signal)
    )
  }

  protected async onInit(): Promise<void> {
    this.stopping = false
    const tasks = getAllKnownModelBundles().map((bundle) => {
      const id = bundle.id
      const task = (async () => {
        try {
          await localModelStorageService.sweepStaleDownloads(bundle)
        } catch (error) {
          logger.warn('failed to sweep stale local model downloads', { bundle: id, error: String(error) })
        }
      })()
      const tracked = task.finally(() => {
        if (this.bundleSweeps.get(id) === tracked) this.bundleSweeps.delete(id)
        for (const artifact of bundle.requires) {
          const set = this.artifactBundleSweeps.get(artifact)
          set?.delete(tracked)
          if (set?.size === 0) this.artifactBundleSweeps.delete(artifact)
        }
      })
      this.bundleSweeps.set(id, tracked)
      for (const artifact of bundle.requires) {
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
    this.stopping = false
    // Files may have been added or deleted while the app was closed.
    await Promise.all(getAllKnownModelBundles().map((bundle) => this.installerFor(bundle.id).syncInstallState()))
    try {
      const { cloudHost } = await this.probeHostContext()
      localModelCloudCatalog.setHostInfo(cloudHost)
    } catch {
      // Non-fatal: listModels() also sets host context before querying overrides.
    }
    this.refreshCloudCatalogInBackground()
  }

  private refreshCloudCatalogInBackground(): void {
    if (this.stopping || this.catalogRefreshInFlight) return
    const controller = new AbortController()
    this.catalogRefreshController = controller
    const task = localModelCloudCatalog
      .maybeRefresh(controller.signal)
      .then((refreshed) => {
        if (!refreshed || this.stopping || controller.signal.aborted) return
        const rev = localModelCloudCatalog.getContentRevision()
        try {
          const cacheService = application.get('CacheService')
          const current = cacheService.getShared(LOCAL_MODEL_CLOUD_CATALOG_REVISION_CACHE_KEY) ?? 0
          if (rev > current) {
            cacheService.setShared(LOCAL_MODEL_CLOUD_CATALOG_REVISION_CACHE_KEY, rev)
          }
        } catch {
          // CacheService may be unavailable during shutdown or isolated tests.
        }
      })
      .catch(() => {})
      .finally(() => {
        if (this.catalogRefreshInFlight === task) this.catalogRefreshInFlight = null
        if (this.catalogRefreshController === controller) this.catalogRefreshController = null
      })
    this.catalogRefreshInFlight = task
  }

  protected async onStop(): Promise<void> {
    this.stopping = true
    this.catalogRefreshController?.abort()
    await Promise.all([
      ...[...this.installers.values()].map((installer) => installer.settle()),
      this.catalogRefreshInFlight?.catch(() => {})
    ])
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
    const cloudHost: CloudCatalogHostInfo = {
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
    // Always read the persisted local cloud cache synchronously and refresh in the background.
    const cloudOverrides = localModelCloudCatalog.getCachedOverrides(cloudHost)
    const activeDynamic = localModelCloudCatalog.getDynamicModels(cloudHost)
    const dynamicById = new Map(activeDynamic.map((item) => [item.id, item]))
    // Keep already-installed dynamic cloud models visible even if hardware or profile changed.
    for (const item of localModelCloudCatalog.getDynamicModels()) {
      if (!dynamicById.has(item.id) && localModelStorageService.scanBundleFiles(item.bundle).status === 'installed') {
        dynamicById.set(item.id, item)
      }
    }
    this.refreshCloudCatalogInBackground()
    const totalMemoryPoolBytes =
      host.totalBytes + (host.gpuMemory?.kind === 'dedicated' ? (host.gpuMemory.totalBytes ?? 0) : 0)

    const bundleEntries: Array<{
      id: LocalModelBundleId
      bundle: ModelBundle
      display?: OutputFor<'local_model.list'>['models'][number]['display']
    }> = [
      ...ALL_MODEL_BUNDLE_IDS.map((id) => ({ id, bundle: getModelBundle(id) })),
      ...[...dynamicById.values()].map((item) => ({ id: item.id, bundle: item.bundle, display: item.display }))
    ]

    const models: OutputFor<'local_model.list'>['models'] = bundleEntries.map(({ id, bundle, display }) => {
      const { capability, runtime, files, requires, tunedFor } = bundle
      const cloudEntry = cloudOverrides.get(id)
      const weightBytes = files.every((file) => file.sizeBytes !== undefined)
        ? files.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0)
        : undefined
      const chat = runtime?.chat
      if (!chat) {
        return {
          id,
          capability,
          weightBytes,
          ...(cloudEntry?.priority !== undefined && { priority: cloudEntry.priority }),
          ...(display && { display })
        }
      }
      const localFit = chatModelMemoryFit(
        chat,
        { ...host, engineVersion: getSharedArtifact(requires[0]).version },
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
        capability,
        weightBytes,
        tunedFor,
        ...(cloudEntry?.priority !== undefined && { priority: cloudEntry.priority }),
        fitSource,
        ...(display && { display }),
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
    const snapshot = this.installerFor(id).getStatusSnapshot()
    this.publishStatus(id, snapshot)
    return {
      status: snapshot.status,
      ...(snapshot.errorCode && { errorCode: snapshot.errorCode }),
      ...(snapshot.errorDetail && { errorDetail: snapshot.errorDetail }),
      ...(snapshot.hintCode && { hintCode: snapshot.hintCode })
    }
  }

  download(
    id: LocalModelBundleId,
    resolvePreference: ResolveDownloadSourcePreference
  ): Promise<LocalModelDownloadResult> {
    return this.installerFor(id).download(resolvePreference)
  }

  async cancel(id: LocalModelBundleId): Promise<void> {
    await this.installerFor(id).cancel()
  }

  async remove(id: LocalModelBundleId): Promise<Awaited<ReturnType<BundleInstaller['remove']>>> {
    const result = await this.installerFor(id).remove()
    if (result.removed) {
      localModelCloudCatalog.pruneRetainedModel(id)
    }
    return result
  }

  isDefaultModelReady(capability: LocalModelCapability): boolean {
    return this.isModelReady(defaultBundleForCapability(capability).id)
  }

  isModelReady(modelId: LocalModelBundleId): boolean {
    return this.installerFor(modelId).getStatus() === 'ready'
  }

  isHardwareAccelerationSupported(): boolean {
    return isLocalInferenceHardwareAccelerationSupported()
  }

  private installerFor(id: LocalModelBundleId): BundleInstaller {
    const latestBundle = getModelBundle(id)
    const existing = this.installers.get(id)
    if (existing) {
      if (existing.getBundle() === latestBundle || !existing.isIdle()) {
        return existing
      }
    }
    const installer = this.createInstaller(latestBundle)
    this.installers.set(id, installer)
    return installer
  }

  private waitForPathsSweep(bundle: ModelBundle, signal: AbortSignal): Promise<void> {
    const pending = new Set<Promise<void>>()
    const own = this.bundleSweeps.get(bundle.id)
    if (own) pending.add(own)
    for (const artifact of bundle.requires) {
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

  private publishStatus(id: LocalModelBundleId, snapshot: LocalModelStatusSnapshot): void {
    const cacheService = application.get('CacheService')
    const snapshots = cacheService.getShared(LOCAL_MODEL_STATUS_CACHE_KEY) ?? {}
    const bundle = getModelBundle(id)
    if (bundle.runtime?.chat && snapshot.status !== 'downloading' && snapshot.status !== 'unsupported') {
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
      !bundle.runtime?.chat &&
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

    for (const bundle of getAllKnownModelBundles()) {
      const installed = localModelStorageService.scanBundleFiles(bundle).status === 'installed'
      if (
        bundle.requires.includes('llama-server') &&
        (!installed || !localModelStorageService.isArtifactReady('llama-server')) &&
        localModelStorageService.legacyChatDir(bundle)
      ) {
        stillNeeded.add('node-llama-cpp')
      }
      for (const artifact of bundle.requires) {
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
