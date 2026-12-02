import os from 'node:os'

import { application } from '@application'
import { loggerService } from '@logger'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type {
  LocalModelBundleId,
  LocalModelCapability,
  LocalModelDownloadResult,
  LocalModelStatusSnapshot
} from '@shared/data/presets/localModel'
import { LOCAL_MODEL_STATUS_CACHE_KEY } from '@shared/data/presets/localModel'

import { detectLlamaAcceleration, readLlamaGpuMemory, selectedLlamaAcceleration } from './acquisition/llamaAcceleration'
import { artifactPlatformFiles } from './acquisition/tarballArtifact'
import { capabilityHooksFor } from './capabilities/capabilityHooks'
import { type ChatModelHost, chatModelMemoryFit } from './capabilities/llm/memoryFit'
import { ALL_MODEL_BUNDLE_IDS, defaultBundleForCapability, getModelBundle, getSharedArtifact } from './catalog/catalog'
import type { ModelBundle, SharedArtifactId } from './catalog/types'
import { BundleInstaller, type ResolveDownloadSourcePreference } from './installation/BundleInstaller'
import { localModelStorageService } from './installation/LocalModelStorageService'
import { isLocalInferenceHardwareAccelerationSupported } from './runtime/inferenceAcceleration'

const logger = loggerService.withContext('LocalModelService')

@Injectable('LocalModelService')
@ServicePhase(Phase.Background)
export class LocalModelService extends BaseService {
  private readonly bundleSweeps = new Map<LocalModelBundleId, Promise<void>>()
  private readonly artifactBundleSweeps = new Map<SharedArtifactId, Set<Promise<void>>>()

  private readonly installers = Object.fromEntries(
    ALL_MODEL_BUNDLE_IDS.map((id) => {
      const bundle = getModelBundle(id)
      return [
        id,
        new BundleInstaller(
          bundle,
          capabilityHooksFor(bundle.capability, id),
          (snapshot) => this.publishStatus(id, snapshot),
          () => this.gcSharedArtifacts(),
          (signal) => this.waitForPathsSweep(bundle, signal)
        )
      ]
    })
  ) as Record<LocalModelBundleId, BundleInstaller>

  protected async onInit(): Promise<void> {
    const tasks = ALL_MODEL_BUNDLE_IDS.map((id) => {
      const bundle = getModelBundle(id)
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
    // Files may have been added or deleted while the app was closed.
    await Promise.all(ALL_MODEL_BUNDLE_IDS.map((id) => this.installerFor(id).syncInstallState()))
  }

  protected async onStop(): Promise<void> {
    await Promise.all(ALL_MODEL_BUNDLE_IDS.map((id) => this.installerFor(id).settle()))
  }

  async listModels() {
    const acceleration = await detectLlamaAcceleration()
    const host: ChatModelHost = {
      gpuMemory: await readLlamaGpuMemory(acceleration),
      availableBytes: process.availableMemory(),
      totalBytes: os.totalmem(),
      cpu: os.cpus()[0]?.model ?? '',
      backend: process.platform === 'darwin' ? 'metal' : (acceleration ?? 'cpu'),
      engineVersion: getSharedArtifact('node-llama-cpp').version
    }
    return ALL_MODEL_BUNDLE_IDS.map((id) => {
      const { capability, runtime, files, chatValidationPending } = getModelBundle(id)
      const chat = runtime?.chat
      if (!chat && !chatValidationPending) return { id, capability }
      return {
        id,
        capability,
        chatValidationPending,
        memory: {
          bytes: chat?.memoryBytes?.maxContext,
          contextSize: chat?.maxContextSize,
          fit: chatModelMemoryFit(
            chat,
            host,
            files.reduce((sum, file) => sum + ('sizeBytes' in file ? file.sizeBytes : 0), 0)
          )
        }
      }
    })
  }

  refreshStatus(id: LocalModelBundleId): ReturnType<BundleInstaller['getStatusInfo']> {
    const snapshot = this.installerFor(id).getStatusSnapshot()
    this.publishStatus(id, snapshot)
    return {
      status: snapshot.status,
      ...(snapshot.errorCode && { errorCode: snapshot.errorCode }),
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
    return this.installerFor(id).remove()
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
    return this.installers[id]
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
    if (
      (bundle.runtime?.chat || bundle.chatValidationPending) &&
      snapshot.status !== 'downloading' &&
      (snapshot.status !== 'unsupported' || bundle.chatValidationPending)
    ) {
      const pending = localModelStorageService.pendingBundleFiles(bundle)
      const runtimeSizes = bundle.requires
        .filter((item) => !localModelStorageService.isArtifactReady(item))
        .flatMap((item) => {
          const platform = artifactPlatformFiles(getSharedArtifact(item))
          const acceleration = selectedLlamaAcceleration()
          const extra = acceleration ? (platform?.accelerators?.[acceleration] ?? []) : []
          return [platform?.downloadBytes, ...extra.map((archive) => archive.downloadBytes)]
        })
      const sizes = [...pending.map((file) => ('sizeBytes' in file ? file.sizeBytes : undefined)), ...runtimeSizes]
      if (sizes.every((size): size is number => size !== undefined)) {
        snapshot = { ...snapshot, remainingDownloadBytes: sizes.reduce((total, size) => total + size, 0) }
      }
    }
    cacheService.setShared(LOCAL_MODEL_STATUS_CACHE_KEY, { ...snapshots, [id]: snapshot })
  }

  private async gcSharedArtifacts(): Promise<void> {
    const known = new Set<SharedArtifactId>()
    const stillNeeded = new Set<SharedArtifactId>()

    for (const id of ALL_MODEL_BUNDLE_IDS) {
      const installed = localModelStorageService.scanBundleFiles(getModelBundle(id)).status === 'installed'
      for (const artifact of getModelBundle(id).requires) {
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
