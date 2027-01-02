import { loggerService } from '@logger'

import { DownloadError } from '../acquisition/downloadEngine'
import {
  SHARED_ARTIFACTS,
  getSharedArtifact,
  getRuntimeRelease,
  isArtifactSupported,
  type SharedArtifactId,
  type SharedArtifact,
  type RuntimeArchive,
  type RuntimeAccelerator
} from '../acquisition/runtimeArtifacts'
import {
  artifactEntryPath,
  hasDriftedRuntimeReceipt,
  platformFilesInstalled,
  restoreRuntimeFiles,
  remainingArchiveBytes,
  importArchiveFiles,
  isArtifactInstalled,
  removeArtifact,
  sweepArtifactStaging
} from '../acquisition/runtimeStorage'
import { installRuntimeArchive, type ArtifactRegistryId } from '../acquisition/tarballArtifact'
import { sharedFiles } from './sharedFiles'

const logger = loggerService.withContext('RuntimeArtifactManager')

export interface RuntimeInstallPlan {
  readonly artifact: SharedArtifact
  readonly steps: readonly { archive: RuntimeArchive; required: boolean }[]
}

function transferWeight(steps: RuntimeInstallPlan['steps']) {
  return steps.reduce((sum, { archive }) => sum + (archive.downloadBytes ?? 1), 0)
}

interface ArtifactInstall {
  kind: 'install'
  steps: RuntimeInstallPlan['steps']
  controller: AbortController
  listeners: Set<(fraction: number) => void>
  progress: number
  promise: Promise<void>
  waiters: number
}

export type RuntimeSweepResult = 'restored' | 'unchanged' | 'busy'

interface RuntimeArtifactState {
  reservations: number
  operation?:
    | ArtifactInstall
    | { kind: 'import'; promise: Promise<void> }
    | { kind: 'sweep'; promise: Promise<RuntimeSweepResult> }
    | { kind: 'remove'; promise: Promise<void> }
}

class RuntimeArtifactManager {
  archivePath(digest: string) {
    return sharedFiles.path('runtime', digest)
  }

  ensureArchive(digest: string, signal: AbortSignal, download: (destination: string) => Promise<void>) {
    return sharedFiles.ensure('runtime', digest, signal, download)
  }

  sweepArchives(referenced: ReadonlySet<string>) {
    return sharedFiles.sweep('runtime', (digest) => referenced.has(digest))
  }

  private readonly states = new Map<SharedArtifactId, RuntimeArtifactState>()

  private state(id: SharedArtifactId): RuntimeArtifactState {
    let state = this.states.get(id)
    if (!state) {
      state = { reservations: 0 }
      this.states.set(id, state)
    }
    return state
  }

  // Admission and publication are synchronous. Defer I/O so reentrant callers see the operation.
  private run<T>(state: RuntimeArtifactState, task: () => Promise<T>): Promise<T> {
    const promise = Promise.resolve()
      .then(task)
      .finally(() => {
        if (state.operation?.promise === promise) state.operation = undefined
      })
    return promise
  }

  isReady(id: SharedArtifactId): boolean {
    return isArtifactInstalled(getSharedArtifact(id))
  }

  plan(ids: readonly SharedArtifactId[], backend: RuntimeAccelerator | undefined): RuntimeInstallPlan[] {
    const plans: RuntimeInstallPlan[] = []
    for (const id of ids) {
      const artifact = getSharedArtifact(id)
      const release = getRuntimeRelease(artifact)
      if (!release) throw new Error(`Unsupported runtime: ${id}`)
      const extras = backend ? (release.accelerators?.[backend] ?? []) : []
      const steps = [
        { archive: release.base, required: true },
        ...extras.map((archive) => ({ archive, required: false }))
      ].filter(({ archive }) => !platformFilesInstalled(artifact, archive))
      if (steps.length) plans.push({ artifact, steps })
    }
    return plans
  }

  downloadSize(plans: readonly RuntimeInstallPlan[]) {
    const breakdown = { runtime: 0, decoder: 0, accelerator: 0 }
    let archives = 0
    let extracted = 0
    for (const plan of plans) {
      for (const { archive: item, required } of plan.steps) {
        const remaining = remainingArchiveBytes(plan.artifact, item)
        if (remaining === undefined || item.installedBytes === undefined) return undefined
        const group = !required ? 'accelerator' : plan.artifact.id === 'ffmpeg' ? 'decoder' : 'runtime'
        breakdown[group] += remaining
        archives += remaining
        extracted += item.installedBytes
      }
    }
    return { archives, extracted, breakdown }
  }

  hasDriftedReceipt(id: SharedArtifactId): boolean {
    return hasDriftedRuntimeReceipt(getSharedArtifact(id))
  }

  /** Installs every archive a bundle needs from a user-chosen folder, for offline machines. */
  async import(id: SharedArtifactId, sourceDir: string, backend?: RuntimeAccelerator): Promise<void> {
    const state = this.state(id)
    // Wait until the artifact is free, re-checking each time: another caller can take the slot while
    // this one is waiting, and copying two imports at once is what the single-operation guard exists
    // to prevent.
    while (state.operation) await state.operation.promise.catch(() => undefined)
    const promise = this.run(state, async () => {
      const artifact = getSharedArtifact(id)
      const release = getRuntimeRelease(artifact)
      if (!release) throw new Error(`Unsupported runtime: ${id}`)
      const archives = [release.base, ...(backend ? (release.accelerators?.[backend] ?? []) : [])]
      for (const archive of archives) {
        if (platformFilesInstalled(artifact, archive)) continue
        await importArchiveFiles(artifact, sourceDir, archive)
      }
    })
    state.operation = { kind: 'import', promise }
    await promise
  }

  async sweepAll(): Promise<SharedArtifactId[]> {
    const restored: SharedArtifactId[] = []
    await Promise.all(
      Object.values(SHARED_ARTIFACTS).map(({ id }) =>
        this.sweep(id)
          .then((result) => {
            if (result === 'restored') restored.push(id)
          })
          .catch((error) => {
            logger.warn('failed to sweep runtime staging', { id, error: String(error) })
          })
      )
    )
    return restored
  }

  async sweep(id: SharedArtifactId): Promise<RuntimeSweepResult> {
    const state = this.state(id)
    if (state.operation?.kind === 'sweep') return state.operation.promise
    if (state.operation || state.reservations) return 'busy'
    const promise = this.run(state, async () => {
      const artifact = getSharedArtifact(id)
      const restored = await restoreRuntimeFiles(artifact)
      try {
        await sweepArtifactStaging(artifact)
      } catch (error) {
        logger.warn('failed to sweep runtime staging', { id, error: String(error) })
      }
      return restored ? 'restored' : 'unchanged'
    })
    state.operation = { kind: 'sweep', promise }
    return promise
  }

  isSupported(id: SharedArtifactId): boolean {
    return isArtifactSupported(getSharedArtifact(id))
  }

  /** Absolute path to the artifact's loadable entry file (see {@link artifactEntryPath}). */
  entryPath(id: SharedArtifactId): string {
    return artifactEntryPath(getSharedArtifact(id))
  }

  /** Idempotent: returns immediately when already installed, and concurrent callers share
   * the one download. */
  async ensure(
    plan: RuntimeInstallPlan,
    signal: AbortSignal,
    onProgress: ((fraction: number) => void) | undefined,
    registryOrder: readonly [ArtifactRegistryId, ...ArtifactRegistryId[]]
  ): Promise<void> {
    const state = this.state(plan.artifact.id)
    const total = transferWeight(plan.steps)
    let remaining = plan.steps
    while (remaining.length) {
      signal.throwIfAborted()
      const current = state.operation
      if (current && (current.kind !== 'install' || current.controller.signal.aborted)) {
        await this.waitForOperation(current.promise, signal)
        continue
      }
      const steps = remaining.filter(({ archive }) => !platformFilesInstalled(plan.artifact, archive))
      if (!steps.length) return
      const install = current ?? this.createArtifactInstall(state, { ...plan, steps }, registryOrder)
      // Optional steps attempted by this transfer must not be retried in the same request.
      remaining = steps.filter(
        ({ archive }) =>
          !install.steps.some(
            (step) =>
              step.archive.tarballSha256 === archive.tarballSha256 &&
              step.archive.installSubdir === archive.installSubdir
          )
      )
      const weight = transferWeight(steps)
      const shared = weight - transferWeight(remaining)
      if (!shared) {
        await this.waitForOperation(install.promise, signal)
        continue
      }
      await this.awaitArtifactInstall(
        install,
        signal,
        onProgress ? (fraction) => onProgress((total - weight + fraction * shared) / total) : undefined
      )
    }
  }

  async reserve(ids: readonly SharedArtifactId[], signal: AbortSignal): Promise<() => void> {
    const acquired: RuntimeArtifactState[] = []
    const release = () => {
      for (const state of acquired) state.reservations--
      acquired.length = 0
    }
    try {
      for (const id of new Set(ids)) {
        const state = this.state(id)
        while (state.operation && state.operation.kind !== 'install') {
          await this.waitForOperation(state.operation.promise, signal)
        }
        signal.throwIfAborted()
        state.reservations++
        acquired.push(state)
      }
      return release
    } catch (error) {
      release()
      throw error
    }
  }

  async collectUnused(isReferenced: (id: SharedArtifactId) => boolean): Promise<void> {
    for (const { id } of Object.values(SHARED_ARTIFACTS)) {
      try {
        await this.removeIfUnused(id, isReferenced)
      } catch (error) {
        logger.warn('failed to remove an unused shared runtime', { id, error: String(error) })
      }
    }
  }

  /** Removes an artifact only after atomically excluding new users. */
  async removeIfUnused(id: SharedArtifactId, isReferenced: (id: SharedArtifactId) => boolean): Promise<boolean> {
    const state = this.state(id)
    // An import in flight owns the artifact's files; removal must wait for the next sweep rather than
    // pull them out from under the copy.
    if (state.reservations || state.operation?.kind === 'sweep' || state.operation?.kind === 'import') return false
    if (isReferenced(id)) return false
    const current = state.operation
    if (current?.kind === 'remove') {
      await current.promise
      return true
    }
    const promise = this.run(state, async () => {
      if (current?.kind === 'install') {
        current.controller.abort(new Error('shared artifact removed'))
        await current.promise.catch(() => {})
      }
      await removeArtifact(getSharedArtifact(id))
    })
    state.operation = { kind: 'remove', promise }
    await promise
    return true
  }

  private async executePlan(
    { artifact, steps }: RuntimeInstallPlan,
    signal: AbortSignal,
    onProgress: (fraction: number) => void,
    registryOrder: readonly [ArtifactRegistryId, ...ArtifactRegistryId[]]
  ): Promise<void> {
    const total = transferWeight(steps)
    let completed = 0
    for (const { archive, required } of steps) {
      signal.throwIfAborted()
      const size = archive.downloadBytes ?? 1
      try {
        await installRuntimeArchive(
          { artifact, archive },
          signal,
          (fraction) => onProgress((completed + fraction * size) / total),
          registryOrder
        )
      } catch (error) {
        if (signal.aborted || required || !(error instanceof DownloadError)) throw error
        // A failed companion makes the whole accelerator unavailable for this attempt.
        logger.warn('Optional accelerator unavailable, keeping CPU runtime', {
          packageName: archive.packageName,
          error
        })
        return
      }
      completed += size
    }
    signal.throwIfAborted()
  }

  private createArtifactInstall(
    state: RuntimeArtifactState,
    plan: RuntimeInstallPlan,
    registryOrder: readonly [ArtifactRegistryId, ...ArtifactRegistryId[]]
  ): ArtifactInstall {
    const controller = new AbortController()
    const install: ArtifactInstall = {
      kind: 'install',
      steps: plan.steps,
      controller,
      listeners: new Set(),
      progress: 0,
      waiters: 0,
      promise: this.run(state, () =>
        this.executePlan(
          plan,
          controller.signal,
          (fraction) => {
            install.progress = fraction
            for (const listener of install.listeners) listener(fraction)
          },
          registryOrder
        )
      )
    }
    state.operation = install
    return install
  }

  private awaitArtifactInstall(
    install: ArtifactInstall,
    signal: AbortSignal,
    onProgress?: (fraction: number) => void
  ): Promise<void> {
    if (signal.aborted) return this.abandonArtifactInstall(install, signal)

    const listener = (fraction: number) => {
      try {
        onProgress?.(fraction)
      } catch (error) {
        logger.warn('Runtime progress listener failed', { error })
      }
    }
    install.waiters += 1
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        if (settled) return
        settled = true
        install.waiters -= 1
        install.listeners.delete(listener)
        signal.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        cleanup()
        this.abandonArtifactInstall(install, signal).catch(reject)
      }

      signal.addEventListener('abort', onAbort, { once: true })
      if (onProgress) {
        install.listeners.add(listener)
        if (install.progress > 0) listener(install.progress)
      }
      install.promise.then(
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

  /** The last waiter to leave aborts the install and waits for it to drain, so a cancel
   * does not return while the staging directory is still being written or removed. */
  private async abandonArtifactInstall(install: ArtifactInstall, signal: AbortSignal): Promise<never> {
    if (install.waiters === 0) {
      install.controller.abort(this.abortError(signal))
      await install.promise.catch(() => {})
    }
    throw this.abortError(signal)
  }

  private abortError(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error('aborted')
  }

  private async waitForOperation(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const pending = Promise.withResolvers<void>()
    const cancel = () => pending.reject(this.abortError(signal))
    signal.addEventListener('abort', cancel, { once: true })
    // A failed cleanup or cancelled install still releases its slot.
    void promise.then(
      () => pending.resolve(),
      () => pending.resolve()
    )
    try {
      await pending.promise
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
}

export const runtimeArtifactManager = new RuntimeArtifactManager()
