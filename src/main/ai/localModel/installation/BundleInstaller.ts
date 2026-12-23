import fs from 'node:fs'
import path from 'node:path'

import type { BundleFile } from '@cherrystudio/provider-registry'
import { loggerService } from '@logger'
import type {
  LocalModelDownloadResult,
  LocalModelDownloadStage,
  LocalModelStatus,
  LocalModelStatusSnapshot
} from '@shared/data/presets/localModel'

import { downloadBundleFiles } from '../acquisition/bundleDownload'
import { LocalModelDownloadError, resumablePartialBytesSync } from '../acquisition/downloadEngine'
import { detectLlamaAcceleration } from '../acquisition/llamaAcceleration'
import { type DownloadSourcePreference, type ModelSourceId, modelSourceOrder } from '../acquisition/modelSource'
import { type ArtifactRegistryId, artifactRegistryOrder } from '../acquisition/tarballArtifact'
import { requiredArtifacts, videoDecoder } from '../runtime/modelRuntime'
import { assertChatDownloadSpace } from './chatDownloadSpace'
import { localModelStorageService } from './LocalModelStorageService'
import type { ChatBundle, ModelBundle } from './modelBundles'

const logger = loggerService.withContext('BundleInstaller')

export type ResolveDownloadSourcePreference = () => Promise<DownloadSourcePreference>
export type PublishLocalModelStatus = (snapshot: LocalModelStatusSnapshot) => void

interface DownloadAttempt {
  controller: AbortController
  phase: 'active' | 'draining'
  percent: number
  stage: LocalModelDownloadStage
  source?: string
  bytesPerSecond?: number
  etaSeconds?: number
  promise: Promise<LocalModelDownloadResult>
}

type DownloadOutcome =
  | { kind: 'result'; result: LocalModelDownloadResult; terminal: LocalModelStatusSnapshot }
  | { kind: 'error'; error: unknown; terminal: LocalModelStatusSnapshot }

/**
 * What a task contributes to installing and removing its own bundle. Everything
 * here is a question only the task can answer — the installer owns the rest.
 */
export interface TaskHooks {
  /**
   * Refuse removal while the model is still referenced (the embedding model backs
   * knowledge bases that cannot be re-indexed without it). Returns a release callback,
   * or undefined to decline.
   */
  acquireRemovalGuard?: () => (() => void) | undefined
  /**
   * Release the inference worker, run `after`, then allow it to respawn. Deleting weights
   * while a worker holds them open fails outright on Windows, and a request queued behind
   * the delete would otherwise respawn a worker onto files that are being removed.
   */
  terminateRuntimeThen: <T>(after: () => Promise<T>) => Promise<T>
  /** Housekeeping once the files are gone — e.g. clearing a preference that points at
   * the model, which would otherwise strand every consumer on an unavailable engine. */
  afterRemove?: () => Promise<void>
  /** Mirror whether the bundle is installed into state that exists only for installed models
   * (a model-selector row). Runs after a download completes, after removal, and at startup. */
  syncInstallState?: (installed: boolean) => Promise<void>
}

/**
 * The install lifecycle of one bundle: status, download with progress, cancellation and
 * removal. Generic over the catalog — a new model is a catalog entry plus its hooks, not
 * another copy of this class.
 *
 * Stateless across restarts: only the latest failure is held in memory so the UI can
 * recover during this run. Afterwards the files on disk are the whole truth.
 */
export class BundleInstaller {
  private attempt: DownloadAttempt | null = null
  private removalInFlight: Promise<{ removed: boolean }> | null = null
  private lastDownloadError: Pick<LocalModelStatusSnapshot, 'errorCode' | 'errorDetail'> | null = null
  private pausedByCancel = false
  private incompleteLogged = false

  constructor(
    private readonly bundle: ModelBundle,
    private readonly hooks: TaskHooks,
    private readonly publishStatus: PublishLocalModelStatus,
    private readonly finalizeSharedArtifacts: () => Promise<void>,
    private readonly waitForStartupSweep?: (signal: AbortSignal) => Promise<void>
  ) {}

  getBundle(): ModelBundle {
    return this.bundle
  }

  isIdle(): boolean {
    return this.attempt === null && this.removalInFlight === null
  }

  getStatus(): LocalModelStatus {
    return this.getStatusInfo().status
  }

  getStatusSnapshot(): LocalModelStatusSnapshot {
    const info = this.getStatusInfo()
    const attempt = this.attempt
    if (attempt && info.status === 'downloading') {
      return {
        ...info,
        percent: attempt.percent,
        stage: attempt.stage,
        source: attempt.source,
        ...(attempt.bytesPerSecond !== undefined && { bytesPerSecond: attempt.bytesPerSecond }),
        ...(attempt.etaSeconds !== undefined && { etaSeconds: attempt.etaSeconds })
      }
    }
    return { ...info, percent: info.status === 'ready' ? 100 : 0 }
  }

  /** {@link getStatus} plus why an `error` status arose, for the cards' notice text. */
  getStatusInfo(): Omit<LocalModelStatusSnapshot, 'percent'> {
    if (!localModelStorageService.isBundleSupported(this.bundle)) return { status: 'unsupported' }
    if (this.attempt) return { status: 'downloading' }
    if (this.lastDownloadError) return { status: 'error', ...this.lastDownloadError }

    const state = localModelStorageService.scanBundleFiles(this.bundle)
    switch (state.status) {
      case 'installed':
        // Complete files without the shared runtime read as not-downloaded, not as an
        // error: Download re-fetches only the missing runtime, so the card must offer it
        // rather than a failure the user cannot act on.
        this.incompleteLogged = false
        return this.artifactsReady()
          ? { status: 'ready' }
          : { status: 'not_downloaded', hintCode: 'missing_shared_runtime' }
      case 'incomplete':
        if (this.pausedByCancel || (this.bundle.task === 'llm' && !localModelStorageService.isCommitted(this.bundle))) {
          return { status: 'not_downloaded' }
        }
        if (!this.incompleteLogged) {
          logger.warn('local model files are incomplete', { bundle: this.bundle.id, missing: state.missingFiles })
          this.incompleteLogged = true
        }
        return { status: 'error', errorCode: 'incomplete_cache' }
      default:
        this.incompleteLogged = false
        return { status: 'not_downloaded' }
    }
  }

  private artifactsReady(): boolean {
    return (
      localModelStorageService.isCommitted(this.bundle) &&
      requiredArtifacts(this.bundle.runtime).every((id) => localModelStorageService.isArtifactReady(id))
    )
  }

  private isDurablyReady(): boolean {
    return localModelStorageService.scanBundleFiles(this.bundle).status === 'installed' && this.artifactsReady()
  }

  async download(resolvePreference: ResolveDownloadSourcePreference): Promise<LocalModelDownloadResult> {
    if (this.removalInFlight) throw new Error(`Local model bundle ${this.bundle.id} is being removed.`)
    if (!localModelStorageService.isBundleSupported(this.bundle)) {
      throw new Error(`Local ${this.bundle.task} model download is not supported on this platform.`)
    }
    const active = this.attempt
    if (active) {
      if (active.phase === 'active') return active.promise
      await active.promise.catch(() => {})
      return this.download(resolvePreference)
    }

    this.lastDownloadError = null
    this.pausedByCancel = false
    const controller = new AbortController()
    const promise = Promise.resolve().then(() => this.runDownloadAttempt(controller, resolvePreference))
    this.attempt = { controller, phase: 'active', percent: 0, stage: 'preparing', promise }
    this.publishStatus({ status: 'downloading', percent: 0, stage: 'preparing' })
    return promise
  }

  private async runDownloadAttempt(
    controller: AbortController,
    resolvePreference: ResolveDownloadSourcePreference
  ): Promise<LocalModelDownloadResult> {
    const { signal } = controller
    let releaseReservations: (() => void) | undefined
    let outcome: DownloadOutcome
    let failure: { error: unknown } | null = null

    try {
      await this.waitForStartupSweep?.(signal)
      releaseReservations = await localModelStorageService.reserveArtifacts(
        requiredArtifacts(this.bundle.runtime),
        signal
      )
      const preference = await this.waitForSourcePreference(resolvePreference, signal)
      signal.throwIfAborted()
      await this.performDownload(signal, modelSourceOrder(preference), artifactRegistryOrder(preference))
    } catch (error) {
      failure = { error }
    }

    let durableReady = false
    try {
      if (this.bundle.task === 'llm') localModelStorageService.finishAttempt(this.bundle)
      durableReady = this.isDurablyReady()
    } catch (error) {
      failure ??= { error }
    }

    if (durableReady) {
      outcome = { kind: 'result', result: 'ready', terminal: { status: 'ready', percent: 100 } }
    } else if (signal.aborted) {
      outcome = {
        kind: 'result',
        result: 'cancelled',
        terminal: { status: 'not_downloaded', percent: 0 }
      }
    } else {
      const error = failure?.error ?? new Error(`Local model bundle ${this.bundle.id} is incomplete after download.`)
      logger.error(`local ${this.bundle.task} model download failed`, error)
      outcome = {
        kind: 'error',
        error,
        terminal: {
          status: 'error',
          percent: 0,
          errorCode: (error as NodeJS.ErrnoException)?.code === 'ENOSPC' ? 'insufficient_disk' : 'download_failed',
          ...(error instanceof LocalModelDownloadError && { errorDetail: error.toDetail() })
        }
      }
    }

    if (this.attempt?.controller === controller) this.attempt.phase = 'draining'
    releaseReservations?.()
    this.lastDownloadError =
      outcome.kind === 'error'
        ? { errorCode: outcome.terminal.errorCode, errorDetail: outcome.terminal.errorDetail }
        : null
    this.pausedByCancel = outcome.kind === 'result' && outcome.result === 'cancelled'
    if (outcome.kind === 'error' || outcome.result === 'cancelled') {
      await this.runSharedArtifactFinalizer()
    }

    if (outcome.kind === 'result' && outcome.result === 'ready') await this.syncInstallState(true)

    if (this.attempt?.controller === controller) this.attempt = null
    this.publishStatus(outcome.terminal)
    if (outcome.kind === 'error') throw outcome.error
    return outcome.result
  }

  private async checkChatDownloadSpace(bundle: ChatBundle, pending: BundleFile[]): Promise<void> {
    const size = localModelStorageService.chatDownloadSize(bundle, pending)
    if (size && (size.weights || size.archives)) {
      await assertChatDownloadSpace(
        size,
        localModelStorageService.bundleInstallDir(bundle),
        path.dirname(localModelStorageService.artifactPath(requiredArtifacts(bundle.runtime)[0]))
      )
    }
  }

  private async performDownload(
    signal: AbortSignal,
    sourceOrder: readonly [ModelSourceId, ...ModelSourceId[]],
    registryOrder: readonly [ArtifactRegistryId, ...ArtifactRegistryId[]]
  ): Promise<void> {
    const { bundle } = this
    const pending = localModelStorageService.pendingBundleFiles(bundle)
    if (bundle.task === 'llm') {
      await detectLlamaAcceleration()
      await this.checkChatDownloadSpace(bundle, pending)
      signal.throwIfAborted()
    }
    const artifacts = requiredArtifacts(bundle.runtime)
    const artifactWeight = artifacts.reduce(
      (sum, id) => sum + (localModelStorageService.isArtifactReady(id) ? 0 : SHARED_ARTIFACT_WEIGHT),
      0
    )
    const filesWeight = pending.reduce((sum, file) => sum + file.weight, 0)
    const totalWeight = artifactWeight + filesWeight || 1
    let doneWeight = 0

    const report = (
      update: Partial<Pick<DownloadAttempt, 'percent' | 'stage' | 'source' | 'bytesPerSecond' | 'etaSeconds'>>
    ) => {
      const attempt = this.attempt
      if (attempt?.controller.signal !== signal) return
      Object.assign(attempt, update)
      this.publishStatus({
        status: 'downloading',
        percent: attempt.percent,
        stage: attempt.stage,
        source: attempt.source,
        ...(attempt.bytesPerSecond !== undefined && { bytesPerSecond: attempt.bytesPerSecond }),
        ...(attempt.etaSeconds !== undefined && { etaSeconds: attempt.etaSeconds })
      })
    }
    const advance = (fraction: number) => report({ percent: Math.round((100 * fraction) / totalWeight) })

    for (const id of artifacts) {
      if (localModelStorageService.isArtifactReady(id)) continue
      signal.throwIfAborted()
      report({ stage: 'runtime' })
      const base = doneWeight
      await localModelStorageService.ensureArtifact(
        id,
        signal,
        (fraction) => advance(base + SHARED_ARTIFACT_WEIGHT * fraction),
        registryOrder
      )
      doneWeight += SHARED_ARTIFACT_WEIGHT
      advance(doneWeight)
    }

    signal.throwIfAborted()
    if (bundle.task === 'llm') await localModelStorageService.beginRelease(bundle)
    if (pending.length > 0) {
      signal.throwIfAborted()
      report({ stage: 'weights' })
      const base = doneWeight
      const installDir = localModelStorageService.bundleInstallDir(bundle)
      const totalPendingBytes = pending.every((file) => 'sizeBytes' in file && file.sizeBytes !== undefined)
        ? pending.reduce((sum, file) => {
            const size = 'sizeBytes' in file && file.sizeBytes !== undefined ? file.sizeBytes : 0
            const reusable = file.derivation
              ? 0
              : Math.min(size, resumablePartialBytesSync(path.join(installDir, file.relPath), file.sha256))
            return sum + Math.max(0, size - reusable)
          }, 0)
        : undefined
      const samples: Array<{ at: number; bytes: number }> = []
      let reusableTransferredBytes = 0
      let lastSpeedPublishAt = 0
      const SPEED_WINDOW_MS = 2_000
      const SPEED_PUBLISH_INTERVAL_MS = 500
      const onBytes = (delta: number, reusableDelta = delta) => {
        reusableTransferredBytes = Math.max(0, reusableTransferredBytes + reusableDelta)
        if (delta <= 0) return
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
      await downloadBundleFiles(bundle, pending, {
        signal,
        installDir,
        sourceOrder,
        onProgress: (fraction) => advance(base + filesWeight * fraction),
        onFileVerified:
          bundle.task === 'llm' ? (file) => localModelStorageService.recordVerifiedFile(bundle, file) : undefined,
        onSource: (source) => report({ stage: 'weights', source }),
        onBytes,
        onVerifying: () => report({ stage: 'verifying', bytesPerSecond: undefined, etaSeconds: undefined }),
        onDiscardPartial:
          bundle.task === 'llm'
            ? () => this.checkChatDownloadSpace(bundle, localModelStorageService.pendingBundleFiles(bundle))
            : undefined
      })
    }
    if (bundle.task === 'llm') await localModelStorageService.commitRelease(bundle)
  }

  async cancel(): Promise<void> {
    const attempt = this.attempt
    if (!attempt) return
    if (attempt.phase === 'active') {
      attempt.phase = 'draining'
      attempt.controller.abort(new Error('download cancelled'))
    }
    await attempt.promise.catch(() => {})
  }

  /** Wait until nothing is touching the bundle's files: abort a download, let a removal finish. */
  async settle(): Promise<void> {
    await this.cancel()
    await this.removalInFlight?.catch(() => {})
  }

  private waitForSourcePreference(
    resolvePreference: ResolveDownloadSourcePreference,
    signal: AbortSignal
  ): Promise<DownloadSourcePreference> {
    if (signal.aborted) return Promise.reject(this.abortError(signal))

    return new Promise<DownloadSourcePreference>((resolve, reject) => {
      let settled = false
      const finish = (callback: () => void) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        callback()
      }
      const onAbort = () => finish(() => reject(this.abortError(signal)))

      signal.addEventListener('abort', onAbort, { once: true })
      Promise.resolve()
        .then(resolvePreference)
        .then(
          (preference) => finish(() => resolve(preference)),
          (error) => finish(() => reject(error))
        )
    })
  }

  private abortError(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error('aborted')
  }

  private async runSharedArtifactFinalizer(): Promise<void> {
    try {
      await this.finalizeSharedArtifacts()
    } catch (error) {
      logger.warn('failed to clean up shared artifacts for a local model bundle', {
        bundle: this.bundle.id,
        error: String(error)
      })
    }
  }

  /** Without `installed`, reads it from disk. Never throws: the files stay the install state. */
  async syncInstallState(installed?: boolean): Promise<void> {
    const sync = this.hooks.syncInstallState
    if (!sync) return
    try {
      await sync(
        installed ??
          (this.getStatus() === 'ready' ||
            (this.bundle.task === 'llm' &&
              videoDecoder(this.bundle.runtime) !== undefined &&
              Boolean(localModelStorageService.chatRuntimeDir(this.bundle, false))))
      )
    } catch (error) {
      logger.warn('failed to sync local model install state', { bundle: this.bundle.id, error: String(error) })
    }
  }

  /**
   * Delete the bundle's files. Returns whether they were actually removed — a task
   * may refuse while the model is still in use.
   */
  async remove(): Promise<{ removed: boolean }> {
    if (this.removalInFlight) return this.removalInFlight
    this.removalInFlight = this.performRemove().finally(() => {
      this.removalInFlight = null
    })
    return this.removalInFlight
  }

  private async performRemove(): Promise<{ removed: boolean }> {
    const releaseGuard = this.hooks.acquireRemovalGuard?.()
    if (this.hooks.acquireRemovalGuard && !releaseGuard) {
      logger.info('skipped local model removal because it is in use or already being removed', {
        bundle: this.bundle.id
      })
      return { removed: false }
    }

    try {
      await this.cancel()
      this.pausedByCancel = false
      await this.waitForStartupSweep?.(new AbortController().signal)
      const root = localModelStorageService.bundleRootDir(this.bundle)
      await this.hooks.terminateRuntimeThen(() => fs.promises.rm(root, { recursive: true, force: true }))
      if (this.bundle.task === 'llm') localModelStorageService.forgetInstallation(this.bundle.id)
      this.lastDownloadError = null
      await this.hooks.afterRemove?.()
      await this.syncInstallState(false)
      await this.runSharedArtifactFinalizer()
      this.publishStatus({ status: 'not_downloaded', percent: 0 })
      return { removed: true }
    } finally {
      releaseGuard?.()
    }
  }
}

/**
 * Progress share of one shared runtime, against the bundle files' own weights (≈ MB).
 * The onnxruntime tarball is tens of MB, so it reads as a comparable slice rather than
 * a bar that jumps.
 */
const SHARED_ARTIFACT_WEIGHT = 20
