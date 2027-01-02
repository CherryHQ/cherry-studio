import path from 'node:path'

import type { BundleFile } from '@cherrystudio/provider-registry'
import { loggerService } from '@logger'
import type { LocalModelStatusSnapshot } from '@shared/data/presets/localModel'

import { downloadBundleFiles, type BundleDownloadOptions } from '../acquisition/bundleDownload'
import { DownloadError, resumablePartialBytesSync } from '../acquisition/downloadEngine'
import { detectLlamaAcceleration } from '../acquisition/llamaAcceleration'
import {
  type DownloadSourcePreference,
  type ModelSourceId,
  modelSourceHost,
  modelSourceOrder,
  readLocalModelDownloadSource
} from '../acquisition/modelSource'
import { type ArtifactRegistryId, artifactRegistryOrder } from '../acquisition/tarballArtifact'
import { LLM_INCOMPATIBLE_RUNTIME } from '../capabilities/llm/protocol'
import { requiredArtifacts } from '../runtime/modelRuntime'
import { assertChatDownloadSpace } from './chatDownloadSpace'
import { localModelStorageService } from './LocalModelStorageService'
import type { ChatBundle, ModelBundle } from './modelBundles'
import { type BundleCompatibility, chatDownloadSize, getBundleCompatibility, runtimeReady } from './modelResources'
import { runtimeArtifactManager, type RuntimeInstallPlan } from './RuntimeArtifactManager'
import { sharedFiles, waitFor } from './sharedFiles'

const logger = loggerService.withContext('BundleInstaller')

export type ResolveDownloadSourcePreference = () => Promise<DownloadSourcePreference>
export type PublishLocalModelStatus = (snapshot: LocalModelStatusSnapshot) => void

interface InstallationAttempt {
  target: ModelBundle
  signal: AbortSignal
  resolvePreference: ResolveDownloadSourcePreference
  onProgress: PublishLocalModelStatus
  startupSweep?: Promise<void>
  cpuOnly?: boolean
  repairAccelerator?: boolean
  replaceRelease?: (commit: () => Promise<void>) => Promise<void>
}

export type InstallationResult =
  | { kind: 'installed'; target: ModelBundle }
  | { kind: 'cancelled'; target: ModelBundle }
  | { kind: 'incompatible'; target: ModelBundle; error: Error }
  | {
      kind: 'failed'
      target: ModelBundle
      error: unknown
      detail: Pick<LocalModelStatusSnapshot, 'errorCode' | 'errorDetail'>
    }

function createIncompatibleBundleError(
  target: ModelBundle,
  compatibility: Extract<BundleCompatibility, { supported: false }>
): Error {
  if (compatibility.reason === 'incompatible_runtime') {
    const detail = compatibility.detail ? ` (${compatibility.detail})` : ''
    return Object.assign(
      new Error(`Local ${target.task} model ${target.id} is incompatible with the bundled runtime${detail}.`),
      {
        code: LLM_INCOMPATIBLE_RUNTIME,
        ...(compatibility.detail && { detail: compatibility.detail })
      }
    )
  }
  return new Error(`Local ${target.task} model download is not supported on this platform.`)
}

export async function installBundle(attempt: InstallationAttempt): Promise<InstallationResult> {
  const { target, signal, resolvePreference, onProgress } = attempt
  const preCompatibility = getBundleCompatibility(target)
  if (!preCompatibility.supported) throw createIncompatibleBundleError(target, preCompatibility)
  onProgress({ status: 'downloading', percent: 0, stage: 'preparing' })
  let releaseReservations: (() => void) | undefined
  let failure: unknown
  try {
    signal.throwIfAborted()
    if (attempt.startupSweep) await waitFor(attempt.startupSweep, signal)
    signal.throwIfAborted()
    releaseReservations = await runtimeArtifactManager.reserve(requiredArtifacts(target.runtime), signal)
    signal.throwIfAborted()
    const downloadSource = readLocalModelDownloadSource()
    const preference =
      downloadSource === 'huggingface'
        ? 'global-first'
        : downloadSource === 'hf-mirror' || downloadSource === 'modelscope'
          ? 'china-first'
          : await waitFor(Promise.resolve().then(resolvePreference), signal)
    signal.throwIfAborted()
    const preferredHost = downloadSource === 'auto' ? undefined : modelSourceHost(downloadSource)
    await performDownload(
      attempt,
      modelSourceOrder(preference, downloadSource),
      artifactRegistryOrder(preference),
      preferredHost
    )
  } catch (error) {
    failure = error
  }

  let installed = false
  let postCompatibility: BundleCompatibility = { supported: true }
  try {
    if (target.task === 'llm' && !attempt.repairAccelerator) localModelStorageService.finishAttempt(target)
    postCompatibility = getBundleCompatibility(target)
    installed =
      localModelStorageService.scanBundleFiles(target).status === 'installed' &&
      localModelStorageService.isCommitted(target) &&
      runtimeReady(target) &&
      postCompatibility.supported
  } catch (error) {
    failure ??= error
  }
  releaseReservations?.()

  if (attempt.repairAccelerator && signal.aborted) return { kind: 'cancelled', target }
  if (installed && (!failure || signal.aborted)) return { kind: 'installed', target }
  if (!postCompatibility.supported) {
    const error = failure instanceof Error ? failure : createIncompatibleBundleError(target, postCompatibility)
    return { kind: 'incompatible', target, error }
  }
  if ((failure as { code?: string } | undefined)?.code === LLM_INCOMPATIBLE_RUNTIME) {
    const error = failure instanceof Error ? failure : new Error(String(failure))
    return { kind: 'incompatible', target, error }
  }
  if (signal.aborted) {
    return { kind: 'cancelled', target }
  }
  const error = failure ?? new Error(`Local model bundle ${target.id} is incomplete after download.`)
  logger.error(`local ${target.task} model download failed`, error)
  return {
    kind: 'failed',
    target,
    error,
    detail: {
      errorCode: (error as NodeJS.ErrnoException)?.code === 'ENOSPC' ? 'insufficient_disk' : 'download_failed',
      ...(error instanceof DownloadError && {
        errorDetail: { target: error.target.slice(0, 256), attempts: error.attempts.slice(0, 4) }
      })
    }
  }
}

async function checkChatDownloadSpace(
  bundle: ChatBundle,
  pending: BundleFile[],
  plans: RuntimeInstallPlan[]
): Promise<void> {
  const size = chatDownloadSize(bundle, plans, pending)
  if (size && (size.weights || size.archives || size.extracted)) {
    const artifact = requiredArtifacts(bundle.runtime)[0]
    await assertChatDownloadSpace(
      size,
      localModelStorageService.bundleInstallDir(bundle),
      artifact
        ? path.dirname(runtimeArtifactManager.entryPath(artifact))
        : localModelStorageService.bundleInstallDir(bundle)
    )
  }
}

async function performDownload(
  attempt: InstallationAttempt,
  sourceOrder: readonly [ModelSourceId, ...ModelSourceId[]],
  registryOrder: readonly [ArtifactRegistryId, ...ArtifactRegistryId[]],
  preferredHost?: string
): Promise<void> {
  const { target: bundle, signal, onProgress } = attempt
  let pending = localModelStorageService.pendingBundleFiles(bundle)
  const backend = bundle.task === 'llm' && !attempt.cpuOnly ? await detectLlamaAcceleration() : undefined
  signal.throwIfAborted()
  const plans = runtimeArtifactManager.plan(requiredArtifacts(bundle.runtime), backend)
  if (attempt.repairAccelerator && (pending.length || !backend || !runtimeReady(bundle))) {
    throw new Error('Cannot repair acceleration without the installed release')
  }
  if (bundle.task === 'llm') {
    await checkChatDownloadSpace(bundle, pending, plans)
    signal.throwIfAborted()
  }
  const artifactWeight = plans.length * SHARED_ARTIFACT_WEIGHT
  let filesWeight = pending.reduce((sum, file) => sum + file.weight, 0)
  const totalWeight = artifactWeight + filesWeight || 1
  let doneWeight = 0

  let progress: LocalModelStatusSnapshot = { status: 'downloading', percent: 0, stage: 'preparing' }
  const report = (update: Partial<LocalModelStatusSnapshot>) => {
    if (signal.aborted) return
    if (update.stage && update.stage !== progress.stage) {
      progress = { status: 'downloading', percent: progress.percent }
    }
    progress = { ...progress, ...update }
    onProgress(progress)
  }
  const advance = (weight: number, runtimeFraction?: number) =>
    report({
      percent: Math.round((100 * weight) / totalWeight),
      ...(runtimeFraction !== undefined && { runtimePercent: Math.round(100 * runtimeFraction) })
    })

  for (const [index, plan] of plans.entries()) {
    signal.throwIfAborted()
    report({ stage: 'runtime', runtimePercent: Math.round((100 * index) / plans.length) })
    const base = doneWeight
    await runtimeArtifactManager.ensure(
      plan,
      signal,
      (fraction) => advance(base + SHARED_ARTIFACT_WEIGHT * fraction, (index + fraction) / plans.length),
      registryOrder
    )
    doneWeight += SHARED_ARTIFACT_WEIGHT
    advance(doneWeight, (index + 1) / plans.length)
  }

  signal.throwIfAborted()
  if (bundle.task === 'llm') {
    if (attempt.repairAccelerator) return
    await localModelStorageService.beginRelease(bundle)
    const archive = pending.find((file) => file.key === 'runtime')
    if (archive) {
      report({ stage: 'runtime', runtimePercent: 0 })
      const destination = localModelStorageService.bundleFilePath(bundle, archive)
      const download = (target: string) =>
        downloadBundleFiles(bundle, [{ ...archive, relPath: path.basename(target) }], {
          installDir: path.dirname(target),
          sourceOrder,
          signal,
          onSource: (source) => report({ source }),
          onProgress: (fraction) => advance(doneWeight + archive.weight * fraction, fraction)
        })
      if (destination === runtimeArtifactManager.archivePath(archive.sha256)) {
        await runtimeArtifactManager.ensureArchive(archive.sha256, signal, download)
      } else await download(destination)
      signal.throwIfAborted()
      await localModelStorageService.recordVerifiedFile(bundle, archive)
      filesWeight -= archive.weight
      doneWeight += archive.weight
      pending = pending.filter((file) => file !== archive)
      advance(doneWeight, 1)
    }
  }
  if (pending.length > 0) {
    signal.throwIfAborted()
    const base = doneWeight
    let resumedWeight = 0
    const installDir = localModelStorageService.bundleInstallDir(bundle)
    const totalPendingBytes = pending.every((file) => 'sizeBytes' in file && file.sizeBytes !== undefined)
      ? pending.reduce((sum, file) => {
          const size = 'sizeBytes' in file && file.sizeBytes !== undefined ? file.sizeBytes : 0
          const reusable = file.derivation
            ? 0
            : resumablePartialBytesSync(
                localModelStorageService.bundleFilePath(bundle, file),
                file.sha256,
                undefined,
                size
              )
          if (size > 0) resumedWeight += file.weight * (reusable / size)
          return sum + size - reusable
        }, 0)
      : undefined
    report({ stage: 'weights', percent: Math.round((100 * (base + resumedWeight)) / totalWeight) })
    const samples: Array<{ at: number; bytes: number }> = []
    let weightSource: string | undefined
    let reusableTransferredBytes = 0
    let lastSpeedPublishAt = 0
    const SPEED_WINDOW_MS = 2_000
    const SPEED_PUBLISH_INTERVAL_MS = 500
    const onBytes = (delta: number, reusableDelta = delta) => {
      reusableTransferredBytes = Math.max(0, reusableTransferredBytes + reusableDelta)
      if (delta <= 0) return
      // A failed checksum can retry the same mirror without another source event.
      if (progress.stage === 'verifying') report({ stage: 'weights', source: weightSource })
      const now = Date.now()
      samples.push({ at: now, bytes: delta })
      while (samples.length > 0 && now - samples[0].at > SPEED_WINDOW_MS) samples.shift()
      if (now - lastSpeedPublishAt < SPEED_PUBLISH_INTERVAL_MS) return
      const windowSpanMs = samples.length > 1 ? now - samples[0].at : 0
      if (windowSpanMs < 250) return
      const windowBytes = samples.reduce((sum, sample) => sum + sample.bytes, 0)
      const bytesPerSecond = Math.round((windowBytes * 1000) / windowSpanMs)
      const remainingBytes =
        totalPendingBytes !== undefined ? Math.max(0, totalPendingBytes - reusableTransferredBytes) : 0
      const etaSeconds =
        totalPendingBytes !== undefined && bytesPerSecond > 0 && remainingBytes > 0
          ? Math.ceil(remainingBytes / bytesPerSecond)
          : undefined
      lastSpeedPublishAt = now
      report({ stage: 'weights', bytesPerSecond, etaSeconds })
    }
    const options: BundleDownloadOptions = {
      signal,
      installDir,
      sourceOrder,
      preferredHost,
      onProgress: (fraction) => advance(base + filesWeight * fraction),
      onFileVerified:
        bundle.task === 'llm' ? (file) => localModelStorageService.recordVerifiedFile(bundle, file) : undefined,
      onSource: (source) => {
        weightSource = source
        report({ stage: 'weights', source })
      },
      onBytes,
      onVerifying: () => report({ stage: 'verifying' }),
      onDiscardPartial:
        bundle.task === 'llm'
          ? () => checkChatDownloadSpace(bundle, localModelStorageService.pendingBundleFiles(bundle), [])
          : undefined
    }
    const [weight] = pending
    if (
      bundle.task === 'llm' &&
      pending.length === 1 &&
      weight.key === 'weights' &&
      localModelStorageService.bundleFilePath(bundle, weight) === sharedFiles.path('weights', weight.sha256)
    ) {
      await sharedFiles.ensure('weights', weight.sha256, signal, async (destination) => {
        await downloadBundleFiles(bundle, [{ ...weight, relPath: path.basename(destination) }], {
          ...options,
          installDir: path.dirname(destination),
          onFileVerified: undefined
        })
      })
      signal.throwIfAborted()
      await localModelStorageService.recordVerifiedFile(bundle, weight)
    } else await downloadBundleFiles(bundle, pending, options)
  }
  if (bundle.task === 'llm') {
    signal.throwIfAborted()
    const postCompatibility = getBundleCompatibility(bundle)
    if (!postCompatibility.supported) throw createIncompatibleBundleError(bundle, postCompatibility)
    const commit = () => localModelStorageService.commitRelease(bundle)
    if (attempt.replaceRelease) await attempt.replaceRelease(commit)
    else await commit()
  }
}

/**
 * Progress share of one shared runtime, against the bundle files' own weights (≈ MB).
 * The onnxruntime tarball is tens of MB, so it reads as a comparable slice rather than
 * a bar that jumps.
 */
const SHARED_ARTIFACT_WEIGHT = 20
