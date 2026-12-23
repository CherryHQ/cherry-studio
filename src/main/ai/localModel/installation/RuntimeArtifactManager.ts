import { loggerService } from '@logger'
import { KeyedMutex } from '@shared/utils/async'

import { SHARED_ARTIFACTS, getSharedArtifact, type SharedArtifactId } from '../acquisition/runtimeArtifacts'
import {
  artifactEntryPath,
  artifactPlatformFiles,
  type ArtifactRegistryId,
  artifactStagingDir,
  installArtifact,
  pendingArtifactArchives,
  isArtifactInstalled,
  isArtifactSupported,
  removeArtifact,
  sweepArtifactStaging
} from '../acquisition/tarballArtifact'

const logger = loggerService.withContext('RuntimeArtifactManager')

interface ArtifactInstall {
  controller: AbortController
  listeners: Set<(fraction: number) => void>
  progress: number
  promise: Promise<void>
  start: () => void
  waiters: number
}

class RuntimeArtifactManager {
  /** One in-flight install per artifact, so an embedding and an OCR download racing for
   * the same runtime await a single fetch instead of both writing the same files. */
  private readonly artifactInstalls = new Map<SharedArtifactId, ArtifactInstall>()
  private readonly artifactReservations = new Map<SharedArtifactId, number>()
  private readonly artifactRemovals = new Map<SharedArtifactId, Promise<void>>()
  private readonly artifactSweeps = new Map<SharedArtifactId, Promise<void>>()
  private readonly artifactLifecycleGate = new KeyedMutex()

  isReady(id: SharedArtifactId): boolean {
    return isArtifactInstalled(getSharedArtifact(id))
  }

  downloadSize(ids: readonly SharedArtifactId[]) {
    let archives = 0
    let extracted = 0
    for (const id of ids) {
      if (this.isReady(id)) continue
      const artifact = getSharedArtifact(id)
      const platform = artifactPlatformFiles(artifact)
      if (!platform) return undefined
      for (const item of pendingArtifactArchives(artifact, platform)) {
        if (item.downloadBytes === undefined || item.installedBytes === undefined) return undefined
        archives += item.downloadBytes
        extracted += item.installedBytes
      }
    }
    return { archives, extracted }
  }

  async sweepAll(): Promise<void> {
    await Promise.all(
      Object.values(SHARED_ARTIFACTS).map(({ id }) =>
        this.sweep(id).catch((error) => {
          logger.warn('failed to sweep runtime staging', { id, error: String(error) })
        })
      )
    )
  }

  async sweep(id: SharedArtifactId): Promise<void> {
    const admission = await this.artifactLifecycleGate.runExclusive(id, () => {
      const existing = this.artifactSweeps.get(id)
      if (existing) return { kind: 'sweeping' as const, sweep: existing }
      if (
        (this.artifactReservations.get(id) ?? 0) > 0 ||
        this.artifactInstalls.has(id) ||
        this.artifactRemovals.has(id)
      ) {
        return { kind: 'active' as const }
      }

      let start!: () => void
      let started = false
      const operation = new Promise<void>((resolve, reject) => {
        start = () => {
          if (started) return
          started = true
          const artifact = getSharedArtifact(id)
          void sweepArtifactStaging(artifact, {
            tmpDir: artifactStagingDir(artifact),
            installed: isArtifactInstalled(artifact)
          }).then(resolve, reject)
        }
      })
      const sweep = operation.finally(() => {
        if (this.artifactSweeps.get(id) === sweep) this.artifactSweeps.delete(id)
      })
      this.artifactSweeps.set(id, sweep)
      return { kind: 'created' as const, sweep, start }
    })

    if (admission.kind === 'active') return
    if (admission.kind === 'created') admission.start()
    await admission.sweep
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
    id: SharedArtifactId,
    signal: AbortSignal,
    onProgress: ((fraction: number) => void) | undefined,
    registryOrder: readonly [ArtifactRegistryId, ...ArtifactRegistryId[]]
  ): Promise<void> {
    for (;;) {
      if (signal.aborted) throw this.abortError(signal)
      const admission = await this.artifactLifecycleGate.runExclusive(id, () => {
        if (signal.aborted) return { kind: 'aborted' as const }
        const sweep = this.artifactSweeps.get(id)
        if (sweep) return { kind: 'sweeping' as const, sweep }
        const removal = this.artifactRemovals.get(id)
        if (removal) return { kind: 'removing' as const, removal }
        if (this.isReady(id)) return { kind: 'ready' as const }

        let install = this.artifactInstalls.get(id)
        if (install?.controller.signal.aborted) return { kind: 'draining' as const, install }
        if (!install) {
          install = this.createArtifactInstall(id, registryOrder)
          this.artifactInstalls.set(id, install)
        }
        return { kind: 'installing' as const, install }
      })

      switch (admission.kind) {
        case 'aborted':
          throw this.abortError(signal)
        case 'ready':
          return
        case 'sweeping':
          try {
            await this.awaitWithAbort(admission.sweep, signal)
          } catch (error) {
            if (signal.aborted) throw error
          }
          break
        case 'removing':
          try {
            await this.awaitWithAbort(admission.removal, signal)
          } catch (error) {
            if (signal.aborted) throw error
          }
          break
        case 'draining':
          try {
            await this.awaitArtifactInstall(admission.install, signal)
          } catch (error) {
            if (signal.aborted) throw error
          }
          break
        case 'installing':
          admission.install.start()
          return this.awaitArtifactInstall(admission.install, signal, onProgress)
      }
    }
  }

  async reserve(ids: readonly SharedArtifactId[], signal: AbortSignal): Promise<() => void> {
    const acquired: SharedArtifactId[] = []
    try {
      for (const id of new Set(ids)) {
        for (;;) {
          if (signal.aborted) throw this.abortError(signal)
          const admission = await this.artifactLifecycleGate.runExclusive(id, () => {
            if (signal.aborted) return { kind: 'aborted' as const }
            const sweep = this.artifactSweeps.get(id)
            if (sweep) return { kind: 'sweeping' as const, sweep }
            const removal = this.artifactRemovals.get(id)
            if (removal) return { kind: 'removing' as const, removal }

            this.artifactReservations.set(id, (this.artifactReservations.get(id) ?? 0) + 1)
            return { kind: 'acquired' as const }
          })
          switch (admission.kind) {
            case 'aborted':
              throw this.abortError(signal)
            case 'acquired':
              acquired.push(id)
              break
            case 'sweeping':
              try {
                await this.awaitWithAbort(admission.sweep, signal)
              } catch (error) {
                if (signal.aborted) throw error
              }
              continue
            case 'removing':
              try {
                await this.awaitWithAbort(admission.removal, signal)
              } catch (error) {
                if (signal.aborted) throw error
              }
              continue
          }
          break
        }
      }
    } catch (error) {
      this.releaseArtifactReservations(acquired)
      throw error
    }

    let released = false
    return () => {
      if (released) return
      released = true
      this.releaseArtifactReservations(acquired)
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
    const admission = await this.artifactLifecycleGate.runExclusive(id, () => {
      if (this.artifactSweeps.has(id) || (this.artifactReservations.get(id) ?? 0) > 0 || isReferenced(id))
        return { kind: 'reserved' as const }

      const existing = this.artifactRemovals.get(id)
      if (existing) return { kind: 'removing' as const, removal: existing }

      let start!: () => void
      let started = false
      const operation = new Promise<void>((resolve, reject) => {
        start = () => {
          if (started) return
          started = true
          void this.performArtifactRemoval(id).then(resolve, reject)
        }
      })
      const removal = operation.finally(() => {
        if (this.artifactRemovals.get(id) === removal) this.artifactRemovals.delete(id)
      })
      this.artifactRemovals.set(id, removal)
      return { kind: 'removing' as const, removal, start }
    })
    if (admission.kind === 'reserved') return false

    admission.start?.()
    await admission.removal
    return true
  }

  private createArtifactInstall(
    id: SharedArtifactId,
    registryOrder: readonly [ArtifactRegistryId, ...ArtifactRegistryId[]]
  ): ArtifactInstall {
    const controller = new AbortController()
    const install: ArtifactInstall = {
      controller,
      listeners: new Set(),
      progress: 0,
      promise: Promise.resolve(),
      start: () => {},
      waiters: 0
    }
    let resolveInstall!: () => void
    let rejectInstall!: (error: unknown) => void
    const operation = new Promise<void>((resolve, reject) => {
      resolveInstall = resolve
      rejectInstall = reject
    })
    install.promise = operation.finally(() => {
      if (this.artifactInstalls.get(id) === install) this.artifactInstalls.delete(id)
    })
    let started = false
    install.start = () => {
      if (started) return
      started = true
      void installArtifact(
        getSharedArtifact(id),
        controller.signal,
        (fraction) => {
          install.progress = fraction
          for (const listener of install.listeners) listener(fraction)
        },
        registryOrder
      ).then(resolveInstall, rejectInstall)
    }
    return install
  }

  private awaitArtifactInstall(
    install: ArtifactInstall,
    signal: AbortSignal,
    onProgress?: (fraction: number) => void
  ): Promise<void> {
    if (signal.aborted) return this.abandonArtifactInstall(install, signal)

    const listener = onProgress ? (fraction: number) => onProgress(fraction) : undefined
    install.waiters += 1
    if (listener) {
      install.listeners.add(listener)
      if (install.progress > 0) listener(install.progress)
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        if (settled) return
        settled = true
        install.waiters -= 1
        if (listener) install.listeners.delete(listener)
        signal.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        cleanup()
        this.abandonArtifactInstall(install, signal).catch(reject)
      }

      signal.addEventListener('abort', onAbort, { once: true })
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

  private releaseArtifactReservations(ids: readonly SharedArtifactId[]): void {
    for (const id of ids) {
      const remaining = (this.artifactReservations.get(id) ?? 1) - 1
      if (remaining === 0) this.artifactReservations.delete(id)
      else this.artifactReservations.set(id, remaining)
    }
  }

  private async performArtifactRemoval(id: SharedArtifactId): Promise<void> {
    const install = this.artifactInstalls.get(id)
    if (install) {
      install.controller.abort(new Error('shared artifact removed'))
      await install.promise.catch(() => {})
    }
    await removeArtifact(getSharedArtifact(id))
  }

  private awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(this.abortError(signal))

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        cleanup()
        reject(this.abortError(signal))
      }
      const cleanup = () => signal.removeEventListener('abort', onAbort)

      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => {
          cleanup()
          resolve(value)
        },
        (error) => {
          cleanup()
          reject(error)
        }
      )
    })
  }
}

export const runtimeArtifactManager = new RuntimeArtifactManager()
