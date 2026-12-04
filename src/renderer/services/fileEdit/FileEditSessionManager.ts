import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { fileObservationService } from '@renderer/services/fileObservation'
import { decodeFileText, encodeFileText, type DecodedFileText } from '@renderer/utils/fileTextSnapshot'
import type { FileHandle } from '@shared/data/types/file'
import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { FileEditBaseline, FileEditResource } from '@shared/ipc/schemas/fileEdit'

const logger = loggerService.withContext('FileEditSessionManager')

export interface SessionSnapshot {
  readonly sessionId: string
  readonly ownerId: string
  readonly locator: string
  readonly readError?: Error
  readonly draft: string
  readonly savedContent: string
  readonly savedSizeBytes: number
  readonly revision: number
  readonly saveCount: number
  readonly documentEpoch: number
  readonly bindingEpoch: number
  readonly isDirty: boolean
  readonly isSaving: boolean
  readonly conflict: boolean
  readonly saveError?: Error
  readonly metadataRecoveryPending: boolean
  readonly freshness: 'known' | 'unknown'
  readonly sealed: boolean
  readonly target: 'ready' | 'checking' | 'unverified' | 'retired'
}

interface DiskSnapshot extends DecodedFileText {
  baseline: FileEditBaseline
}
interface Session {
  resource: FileEditResource
  observation: ReturnType<typeof fileObservationService.get>
  releaseObservation?: () => void
  observationTimer?: ReturnType<typeof setTimeout>
  revalidation?: Promise<void>
  key: string
  path?: string
  disk: DiskSnapshot
  snapshot: SessionSnapshot
  listeners: Set<() => void>
  attachments: Set<symbol>
  binding?: symbol
  queue: Promise<void>
  pending: number
  timer?: ReturnType<typeof setTimeout>
  readGeneration: number
  transition: boolean
  needsRevalidation: boolean
  preparingRevalidation: boolean
  /** False while the owner saves explicitly; drafts still flush when the binding is released. */
  autoSave: boolean
}

export interface SessionLease {
  getSnapshot(): SessionSnapshot
  subscribe(listener: () => void): () => void
  readonly writable: boolean
  acceptEdit(text: string, documentEpoch?: number, bindingEpoch?: number): boolean
  setAutoSave(enabled: boolean): void
  flush(): Promise<void>
  discard(): Promise<void>
  reload(): Promise<void>
  keepLocal(): Promise<void>
  invalidate(): Promise<void>
  refresh(): Promise<void>
  release(): void
}

export interface FileMutationFinishOptions {
  /** Source paths confirmed displaced by a committed file operation. */
  displacedPaths: readonly string[]
}

export interface PreparedFileMutation {
  finish(options?: FileMutationFinishOptions): Promise<void>
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

class AcquisitionInterruptedError extends Error {}

function targetUnavailable(error: unknown): boolean {
  return (
    error instanceof IpcError &&
    (error.code === fileErrorCodes.EDIT_MISSING || error.code === fileErrorCodes.EDIT_TARGET_CHANGED)
  )
}

export class FileEditSessionManager {
  private readonly sessions = new Map<string, Session>()
  private readonly retiredDrafts = new Map<string, Session>()
  private readonly acquisitions = new Map<string, Promise<Session>>()
  private acquisitionEpoch = 0
  private mutationSettled?: Promise<void>
  private readonly ownerSeals = new Map<string, { settled: Promise<void>; resolve: () => void; draining: boolean }>()
  private readonly ownerSealEpochs = new Map<string, number>()
  private composing = false
  private readonly inventoryListeners = new Set<() => void>()
  private inventory: readonly SessionSnapshot[] = []
  readonly subscribe = (listener: () => void) => {
    this.inventoryListeners.add(listener)
    return () => {
      this.inventoryListeners.delete(listener)
    }
  }
  readonly getSnapshot = () => this.inventory

  setComposing(value: boolean): void {
    this.composing = value
  }
  private publishInventory(): void {
    const detached = [...this.sessions.values()].filter(
      (session) => !session.attachments.size && (session.snapshot.isDirty || session.snapshot.saveError)
    )
    this.inventory = [...detached, ...this.retiredDrafts.values()].map((session) => session.snapshot)
    for (const listener of this.inventoryListeners) listener()
  }
  async recover(sessionId: string, action: 'retry' | 'discard'): Promise<void> {
    if (this.mutationSettled) throw new Error('A file transition is already running')
    const retired = this.retiredDrafts.get(sessionId)
    if (retired) {
      if (action === 'retry') throw new Error('File edit target is unavailable')
      this.retiredDrafts.delete(sessionId)
      this.publish(retired, { draft: retired.disk.content, conflict: false, saveError: undefined })
      return
    }
    const session = [...this.sessions.values()].find((candidate) => candidate.snapshot.sessionId === sessionId)
    if (!session || session.attachments.size || this.ownerSeals.has(session.snapshot.ownerId)) return
    if (action === 'discard') await this.replace(session, 'discard')
    else {
      if (!this.canWrite(session)) throw new Error('File edit target is unavailable')
      await this.flush(session)
    }
  }

  async prepareMutation(): Promise<PreparedFileMutation> {
    if (this.composing || this.mutationSettled || this.ownerSeals.size)
      throw new Error('File editing is not ready for a transition')
    const affected = [...this.sessions.values()]
    if (affected.some((session) => session.transition)) throw new Error('A file transition is already running')
    const settlement = Promise.withResolvers<void>()
    this.mutationSettled = settlement.promise
    this.acquisitionEpoch++
    for (const session of affected) {
      session.transition = true
      session.readGeneration++
      this.cancelTimer(session)
      this.publish(session, { sealed: true })
    }
    const unseal = () => {
      for (const session of affected) {
        session.transition = false
        this.publish(session, { sealed: false })
        this.evict(session)
      }
      this.mutationSettled = undefined
      settlement.resolve()
    }
    // Sessions already parked in conflict/error keep their draft for recovery; they must not block other files.
    const flushable = affected.filter(
      ({ snapshot }) => snapshot.target === 'ready' && !snapshot.conflict && !snapshot.saveError
    )
    const results = await Promise.allSettled(flushable.map((session) => this.flush(session)))
    const failure = results.find((result) => result.status === 'rejected')
    if (failure?.status === 'rejected') {
      unseal()
      throw failure.reason
    }
    await Promise.all(affected.map((session) => session.queue))
    let finishing: Promise<void> | undefined
    return {
      finish: (options?: FileMutationFinishOptions) => {
        finishing ??= Promise.resolve().then(async () => {
          try {
            await Promise.all(
              affected.map(async (session) => {
                const { path } = session
                if (
                  path &&
                  options?.displacedPaths.some((source) => path === source || path.startsWith(`${source}/`))
                ) {
                  this.retire(session)
                } else if (!options || session.attachments.size) {
                  await this.invalidate(session, true)
                }
              })
            )
          } finally {
            unseal()
          }
        })
        return finishing
      }
    }
  }

  /**
   * Fail-closed, owner-scoped counterpart of {@link prepareMutation} for transitions that move an
   * owner's files underneath their sessions (notes directory relocation). Seals the owner's
   * sessions and blocks their acquisition, then flushes EVERY one of them: conflicted or
   * previously failed sessions are retried rather than skipped, and the first failure rejects so
   * the caller must abort the move. The seal is HELD after the drain until {@link releaseOwner}
   * (migration complete or aborted), so no edit or acquisition can slip between the flush
   * acknowledgement and the filesystem move. Drafts are never discarded - a rejected drain keeps
   * every conflicted/failed session sealed in place for recovery after release.
   *
   * Callers must capture live editor text (pre-flush callbacks, pending paste inserts) BEFORE
   * invoking this: once sealed, `acceptEdit` rejects new edits. Re-entrant while the seal is
   * held: a repeated drain re-flushes without dropping the seal.
   */
  async drainOwner(ownerId: string): Promise<void> {
    if (this.composing || this.mutationSettled) throw new Error('File editing is not ready for a transition')
    const existing = this.ownerSeals.get(ownerId)
    if (existing?.draining) throw new Error('A file transition is already running')
    const affected = [...this.sessions.values()].filter((session) => session.snapshot.ownerId === ownerId)
    if (affected.some((session) => session.transition)) throw new Error('A file transition is already running')
    let seal = existing
    if (!seal) {
      const gate = Promise.withResolvers<void>()
      seal = { settled: gate.promise, resolve: gate.resolve, draining: false }
      this.ownerSeals.set(ownerId, seal)
      this.ownerSealEpochs.set(ownerId, this.ownerSealEpoch(ownerId) + 1)
      for (const session of affected) {
        session.readGeneration++
        this.cancelTimer(session)
        this.publish(session, { sealed: true })
      }
    }
    seal.draining = true
    try {
      const results = await Promise.allSettled(affected.map((session) => this.flush(session)))
      const failure = results.find((result) => result.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
      await Promise.all(affected.map((session) => session.queue))
    } finally {
      seal.draining = false
    }
  }

  /**
   * Lifts a seal held by {@link drainOwner}: unseals the owner's sessions, releases waiting
   * acquisitions and evicts detached clean sessions. Idempotent - safe to call on migration
   * completion whether or not a drain succeeded, and a no-op when no seal is held. Retained
   * conflicted/failed sessions stay parked for the recovery flow.
   */
  releaseOwner(ownerId: string): void {
    const seal = this.ownerSeals.get(ownerId)
    if (!seal) return
    this.ownerSeals.delete(ownerId)
    seal.resolve()
    for (const session of [...this.sessions.values()]) {
      if (session.snapshot.ownerId !== ownerId || !session.snapshot.sealed) continue
      this.publish(session, { sealed: false })
      this.evict(session)
      // Observations received while sealed could not read the disk. Replay
      // them only for sessions still retained after release, using the normal
      // invalidation path so unsaved drafts retain conflict protection.
      if (session.needsRevalidation && this.sessions.get(session.key) === session) void this.invalidate(session)
    }
  }

  private ownerSealEpoch(ownerId: string): number {
    return this.ownerSealEpochs.get(ownerId) ?? 0
  }

  async acquire(ownerId: string, handle: FileHandle): Promise<SessionLease> {
    const locator = handle.kind === 'path' ? handle.path : handle.entryId
    const key = JSON.stringify([ownerId, handle.kind, locator])
    for (;;) {
      while (this.mutationSettled) await this.mutationSettled
      const ownerSeal = this.ownerSeals.get(ownerId)
      if (ownerSeal) {
        await ownerSeal.settled
        continue
      }
      const epoch = this.acquisitionEpoch
      const ownerEpoch = this.ownerSealEpoch(ownerId)
      const retained = this.sessions.get(key)
      if (retained) {
        const lease = this.attach(retained, true)
        await this.verifyRetainedTarget(retained)
        return lease
      }
      let opening = this.acquisitions.get(key)
      if (!opening) {
        opening = this.open(key, ownerId, locator, handle, epoch, ownerEpoch)
        this.acquisitions.set(key, opening)
      }
      try {
        const session = await opening
        if (this.mutationSettled || epoch !== this.acquisitionEpoch || this.ownerSealEpoch(ownerId) !== ownerEpoch)
          continue
        return this.attach(session)
      } catch (error) {
        if (!(error instanceof AcquisitionInterruptedError)) throw error
      } finally {
        if (this.acquisitions.get(key) === opening) this.acquisitions.delete(key)
      }
    }
  }

  listRetained(): readonly SessionSnapshot[] {
    return [...this.sessions.values(), ...this.retiredDrafts.values()].map((session) => session.snapshot)
  }

  private async verifyRetainedTarget(session: Session): Promise<void> {
    do {
      await session.queue
      while (this.mutationSettled) await this.mutationSettled
      if (session.snapshot.target === 'retired') return
      await this.invalidate(session)
    } while (session.snapshot.target === 'checking')
  }

  private async open(
    key: string,
    ownerId: string,
    locator: string,
    handle: FileHandle,
    epoch: number,
    ownerEpoch: number
  ): Promise<Session> {
    const interrupted = () =>
      this.mutationSettled || epoch !== this.acquisitionEpoch || this.ownerSealEpoch(ownerId) !== ownerEpoch
    const resource = await ipcApi.request('file.edit.open', { handle })
    const observation = fileObservationService.get(handle)
    let opened: Session | undefined
    const releaseObservation = observation.subscribe(() => {
      if (opened) void this.invalidate(opened)
    })
    try {
      await observation.whenReady().catch(() => {})
      if (interrupted()) throw new AcquisitionInterruptedError()
      let version = observation.getSnapshot().version
      let disk = await this.read(resource)
      for (let attempt = 0; version !== observation.getSnapshot().version; attempt++) {
        if (attempt === 2) throw new Error('File changed repeatedly during opening')
        version = observation.getSnapshot().version
        disk = await this.read(resource)
      }
      if (interrupted()) throw new AcquisitionInterruptedError()
      const session: Session = {
        key,
        path: handle.kind === 'path' ? handle.path : undefined,
        resource,
        observation,
        releaseObservation,
        disk,
        listeners: new Set(),
        attachments: new Set(),
        queue: Promise.resolve(),
        pending: 0,
        readGeneration: 0,
        transition: false,
        needsRevalidation: false,
        preparingRevalidation: false,
        autoSave: true,
        snapshot: {
          sessionId: crypto.randomUUID(),
          ownerId,
          locator,
          draft: disk.content,
          savedContent: disk.content,
          savedSizeBytes: disk.baseline.version.size,
          revision: 0,
          saveCount: 0,
          documentEpoch: 1,
          bindingEpoch: 0,
          isDirty: false,
          isSaving: false,
          conflict: false,
          metadataRecoveryPending: false,
          freshness: 'known',
          sealed: false,
          target: 'ready'
        }
      }
      opened = session
      this.sessions.set(key, session)
      return session
    } catch (error) {
      releaseObservation()
      await ipcApi
        .request('file.edit.close', { editId: resource.editId })
        .catch((closeError) => logger.error('Edit lease cleanup failed', asError(closeError)))
      throw error
    }
  }

  private attach(session: Session, checking = false): SessionLease {
    const attachment = Symbol('file attachment')
    session.attachments.add(attachment)
    if (checking) session.readGeneration++
    this.observe(session)
    session.binding = attachment
    this.publish(session, {
      bindingEpoch: session.snapshot.bindingEpoch + 1,
      target: checking ? 'checking' : session.snapshot.target
    })
    let released = false
    const current = () => !released && session.binding === attachment && !session.snapshot.sealed
    const writable = () => current() && this.canWrite(session)
    const command = (run: () => Promise<void>, allowed = writable) => {
      if (!allowed()) return Promise.reject(new Error('File editor binding is no longer writable'))
      return run()
    }
    return {
      getSnapshot: () => session.snapshot,
      subscribe: (listener) => {
        session.listeners.add(listener)
        return () => {
          session.listeners.delete(listener)
        }
      },
      get writable() {
        return writable()
      },
      acceptEdit: (
        text,
        documentEpoch = session.snapshot.documentEpoch,
        bindingEpoch = session.snapshot.bindingEpoch
      ) => {
        if (
          !writable() ||
          documentEpoch !== session.snapshot.documentEpoch ||
          bindingEpoch !== session.snapshot.bindingEpoch
        )
          return false
        const draft = text.replace(/\r\n?/g, '\n')
        if (draft === session.snapshot.draft) return true
        this.publish(session, { draft, revision: session.snapshot.revision + 1 })
        this.schedule(session)
        return true
      },
      setAutoSave: (enabled) => {
        if (!current() || session.autoSave === enabled) return
        session.autoSave = enabled
        if (enabled && session.snapshot.isDirty) this.schedule(session)
        else this.cancelTimer(session)
      },
      flush: () => command(() => this.flush(session)),
      discard: () => command(() => this.replace(session, 'discard'), current),
      reload: () => command(() => this.replace(session, 'reload')),
      keepLocal: () => command(() => this.replace(session, 'keep')),
      invalidate: () => this.invalidate(session),
      refresh: () =>
        command(async () => {
          await session.observation.refresh()
          await this.invalidate(session)
          if (session.snapshot.freshness !== 'known')
            throw session.snapshot.readError ?? new Error('File refresh failed')
        }, current),
      release: () => {
        if (released) return
        released = true
        session.attachments.delete(attachment)
        this.publishInventory()
        if (session.binding === attachment) {
          session.binding = undefined
          this.cancelTimer(session)
          if (
            this.canWrite(session) &&
            session.snapshot.isDirty &&
            !session.snapshot.saveError &&
            !session.snapshot.conflict
          )
            void this.flush(session).catch(() => {})
        }
        this.evict(session)
        if (!session.attachments.size && !session.pending) this.releaseObservationLater(session)
      }
    }
  }

  private publish(session: Session, patch: Partial<SessionSnapshot>): void {
    const bindingEpoch =
      patch.sealed !== undefined && patch.sealed !== session.snapshot.sealed
        ? session.snapshot.bindingEpoch + 1
        : (patch.bindingEpoch ?? session.snapshot.bindingEpoch)
    session.snapshot = { ...session.snapshot, ...patch, bindingEpoch }
    session.snapshot = { ...session.snapshot, isDirty: session.snapshot.draft !== session.disk.content }
    if (!this.canAutoSave(session)) this.cancelTimer(session)
    for (const listener of session.listeners) listener()
    this.publishInventory()
  }

  private async read(resource: FileEditResource): Promise<DiskSnapshot> {
    const result = await ipcApi.request('file.edit.read', { editId: resource.editId })
    return { ...decodeFileText(result.data), baseline: result.baseline }
  }

  private adoptBaseline(session: Session, disk: DiskSnapshot, patch?: Partial<SessionSnapshot>): void {
    session.disk = disk
    session.readGeneration++
    this.publish(session, {
      savedContent: disk.content,
      savedSizeBytes: disk.baseline.version.size,
      freshness: 'known',
      ...patch
    })
  }

  private cancelTimer(session: Session): void {
    clearTimeout(session.timer)
    session.timer = undefined
  }

  private canAutoSave(session: Session): boolean {
    return session.autoSave && this.canWrite(session) && !session.snapshot.saveError && !session.snapshot.conflict
  }

  private canWrite({ snapshot }: Session): boolean {
    return snapshot.target === 'ready' && !snapshot.sealed && !snapshot.readError
  }

  private schedule(session: Session): void {
    this.cancelTimer(session)
    if (!this.canAutoSave(session)) return
    session.timer = setTimeout(() => {
      void this.flush(session).catch(() => {})
    }, 800)
  }

  private enqueue(session: Session, run: () => Promise<void>): Promise<void> {
    this.observe(session)
    session.readGeneration++
    session.pending++
    this.publish(session, { isSaving: true })
    const task = session.queue.then(run)
    session.queue = task
      .catch(() => {})
      .then(() => {
        session.pending--
        this.publish(session, { isSaving: session.pending > 0 })
        this.evict(session)
        if (!session.attachments.size && !session.pending) this.releaseObservationLater(session)
        if (
          !session.pending &&
          session.needsRevalidation &&
          !session.snapshot.sealed &&
          this.sessions.get(session.key) === session
        )
          void this.invalidate(session)
      })
    return task
  }

  private flush(session: Session): Promise<void> {
    this.cancelTimer(session)
    const { draft } = session.snapshot
    const resource = session.resource
    return this.enqueue(session, async () => {
      try {
        if (session.snapshot.conflict) throw new IpcError(fileErrorCodes.STALE_VERSION, 'File has external changes')
        await this.save(session, draft, resource)
        this.publish(session, { saveError: undefined })
        if (session.snapshot.isDirty && session.pending === 1) this.schedule(session)
      } catch (error) {
        this.publish(session, { saveError: asError(error) })
        throw error
      }
    })
  }

  private async save(session: Session, text: string, resource = session.resource): Promise<void> {
    for (let retries = 0; retries < 4; retries++) {
      if (text === session.disk.content) return
      const disk = session.disk
      try {
        const result = await ipcApi.request('file.edit.write', {
          editId: resource.editId,
          expected: disk.baseline,
          data: encodeFileText(text, disk.lineEnding, disk.hasBom)
        })
        this.adoptBaseline(session, { ...disk, content: text, baseline: result.baseline })
        this.publish(session, {
          saveCount: session.snapshot.saveCount + 1,
          metadataRecoveryPending: result.metadataRecoveryPending,
          saveError: undefined
        })
        return
      } catch (error) {
        if (!(error instanceof IpcError) || error.code !== fileErrorCodes.STALE_VERSION) throw error
      }
      const current = await this.read(resource)
      if (current.content === text || current.baseline.contentHash === disk.baseline.contentHash) {
        this.adoptBaseline(session, current)
        continue
      }
      this.publish(session, { conflict: true })
      throw new IpcError(fileErrorCodes.STALE_VERSION, 'File has external changes')
    }
    throw new IpcError(fileErrorCodes.STALE_VERSION, 'File changed repeatedly during save')
  }

  private replace(session: Session, mode: 'discard' | 'reload' | 'keep'): Promise<void> {
    if (session.transition) return Promise.reject(new Error('File transition is already running'))
    session.transition = true
    this.cancelTimer(session)
    this.publish(session, { sealed: true })
    const { draft, revision } = session.snapshot
    return this.enqueue(session, async () => {
      try {
        if (mode !== 'discard') this.adoptBaseline(session, await this.read(session.resource))
        this.publish(session, { conflict: false, saveError: undefined, readError: undefined })
        if (mode === 'keep') await this.save(session, draft)
        else
          this.publish(session, {
            draft: session.disk.content,
            revision: revision + 1,
            documentEpoch: session.snapshot.documentEpoch + 1
          })
      } catch (error) {
        this.publish(session, { saveError: asError(error) })
        throw error
      } finally {
        session.transition = false
        this.publish(session, { sealed: false })
      }
    })
  }

  private invalidate(session: Session, preparing = false): Promise<void> {
    if (this.sessions.get(session.key) !== session) return Promise.resolve()
    session.needsRevalidation = true
    session.preparingRevalidation ||= preparing
    session.readGeneration++
    if (session.revalidation) return session.revalidation
    session.revalidation = Promise.resolve().then(async () => {
      try {
        do {
          const preparing = session.preparingRevalidation
          session.preparingRevalidation = false
          session.needsRevalidation = false
          await this.revalidate(session, preparing)
        } while (
          session.needsRevalidation &&
          !session.pending &&
          (!session.snapshot.sealed || session.preparingRevalidation) &&
          this.sessions.get(session.key) === session
        )
      } finally {
        session.revalidation = undefined
      }
    })
    return session.revalidation
  }

  private async revalidate(session: Session, preparing = false): Promise<void> {
    if (this.sessions.get(session.key) !== session) return
    if (session.pending || (session.snapshot.sealed && !preparing)) {
      session.needsRevalidation = true
      return
    }
    const checking = preparing || session.snapshot.target !== 'ready'
    this.publish(session, { freshness: 'unknown' })
    const generation = ++session.readGeneration
    const observedVersion = session.observation.getSnapshot().version
    const revision = session.snapshot.revision
    session.needsRevalidation = false
    try {
      await session.observation.whenReady().catch(() => {})
      if (generation !== session.readGeneration) return
      const disk = await this.read(session.resource)
      if (
        session.observation.getSnapshot().version !== observedVersion ||
        session.readGeneration !== generation ||
        session.snapshot.revision !== revision ||
        session.pending ||
        (session.snapshot.sealed && !preparing)
      )
        return
      if (session.snapshot.isDirty && disk.baseline.contentHash !== session.disk.baseline.contentHash) {
        this.publish(session, { target: 'ready', readError: undefined, freshness: 'known', conflict: true })
        return
      }
      const replaceDraft = !session.snapshot.isDirty && disk.content !== session.disk.content
      this.adoptBaseline(session, disk, {
        target: 'ready',
        readError: undefined,
        ...(replaceDraft && {
          draft: disk.content,
          revision: revision + 1,
          documentEpoch: session.snapshot.documentEpoch + 1
        })
      })
    } catch (error) {
      if (generation === session.readGeneration) {
        if (targetUnavailable(error)) this.retire(session, asError(error))
        else if (checking) this.publish(session, { target: 'unverified', readError: asError(error) })
        logger.warn('File edit observation read failed', {
          sessionId: session.snapshot.sessionId,
          error: asError(error)
        })
      }
    }
  }

  private observe(session: Session): void {
    clearTimeout(session.observationTimer)
    session.releaseObservation ??= session.observation.subscribe(() => {
      void this.invalidate(session)
    })
  }

  private releaseObservationLater(session: Session): void {
    if (!session.releaseObservation) return
    clearTimeout(session.observationTimer)
    session.observationTimer = setTimeout(() => {
      if (session.attachments.size || session.pending) return
      session.releaseObservation?.()
      session.releaseObservation = undefined
      this.publish(session, { freshness: 'unknown' })
    }, 10_000)
  }

  private retire(session: Session, readError?: Error): void {
    session.binding = undefined
    const patch = { target: 'retired', readError, freshness: 'unknown', sealed: false } as const
    this.close(session)
    if (session.snapshot.isDirty) this.retiredDrafts.set(session.snapshot.sessionId, session)
    this.publish(session, patch)
  }

  private evict(session: Session): void {
    if (
      session.attachments.size ||
      session.pending ||
      session.transition ||
      session.snapshot.isDirty ||
      session.snapshot.saveError
    )
      return
    if (this.sessions.get(session.key) !== session) return
    this.close(session)
    this.publishInventory()
  }

  private close(session: Session): void {
    this.sessions.delete(session.key)
    clearTimeout(session.observationTimer)
    session.releaseObservation?.()
    session.releaseObservation = undefined
    this.cancelTimer(session)
    session.readGeneration++
    void ipcApi
      .request('file.edit.close', { editId: session.resource.editId })
      .catch((error) => logger.error('Edit lease cleanup failed', asError(error)))
  }
}
