import path from 'node:path'

import { application } from '@application'
import {
  agentDataDirectoryPath,
  assertAgentStorageDirectory,
  ensureAgentStorageDirectory
} from '@main/ai/agents/agentDataDirectory'
import { createInFlightWorkTracker } from '@main/core/concurrency/inFlightWork'
import { BaseService, type Disposable, Emitter, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { MemoryScope } from '@shared/types/memory'

import { isMemoryEditor, type MemoryAuthority } from './memoryAuthority'
import type { MemoryLegacyOriginal, MemoryMutationSource } from './memoryBackups'
import type { MemoryEntry, MemoryRevision, MemoryUse } from './memoryEntries'
import {
  finishExtractionInvalidation,
  stageExtractionInvalidation,
  withReconciledExtractionHistory
} from './memoryExtractionState'
import { memoryEntryPreview, memoryHash } from './memoryFiles'
import {
  type MemoryAccess,
  type MemoryApproval,
  type MemoryCommitResult,
  type MemoryMutation,
  MemoryStore
} from './MemoryStore'

export interface MemorySession extends Disposable {
  readonly scope: MemoryScope
  list(): ReturnType<MemoryStore['list']>
  entry(): ReturnType<MemoryStore['entry']>
  inspectHistory<T>(read: () => Promise<T>): Promise<T>
  validateModelReads(): Promise<void>
  assertRuntimeSafe(assertHistory?: (protection: string | null) => void): Promise<void>
  read(target: string, purpose?: MemoryUse): ReturnType<MemoryStore['read']>
  revisions(): ReturnType<MemoryStore['revisions']>
  prepareRevisions(
    receipt: string,
    revisions: readonly MemoryRevision[],
    additions?: readonly string[]
  ): ReturnType<MemoryStore['prepareRevisions']>
  commit(
    mutations: readonly MemoryMutation[],
    approve: MemoryApproval,
    readReceipts?: readonly string[],
    legacy?: MemoryLegacyOriginal,
    managedTargets?: readonly string[],
    onWriteStart?: () => void
  ): ReturnType<MemoryStore['commit']>
  previewClear(): ReturnType<MemoryStore['previewClear']>
  clear(token: string, approve: MemoryApproval): ReturnType<MemoryStore['clear']>
  previewRecovery(): ReturnType<MemoryStore['previewRecovery']>
  recover(token: string, approve: MemoryApproval): ReturnType<MemoryStore['recover']>
}

@Injectable('MemoryService')
@ServicePhase(Phase.WhenReady)
export class MemoryService extends BaseService {
  private readonly entrySnapshots = new Map<string, ReturnType<MemorySession['entry']>>()
  private readonly entryRevisions = new Map<string, string>()
  private readonly stores = new Map<string, Promise<MemoryStore>>()
  private readonly work = createInFlightWorkTracker()
  private readonly pauses = new Set<symbol>()
  private readonly sessions = new Set<Disposable>()
  private stopped = false
  private generation = 0
  private readonly changed = new Emitter<{
    scope: MemoryScope
    source: MemoryMutationSource
    result: MemoryCommitResult
  }>()
  readonly onChanged = this.changed.event
  private readonly invalidated = new Emitter<MemoryScope | undefined>()
  readonly onInvalidated = this.invalidated.event

  protected override onReady(): void {
    this.stopped = false
  }

  /** One entry snapshot per product conversation and scope, until application restart. */
  async entrySnapshot(contextId: string, session: MemorySession, assertHistory?: (protection: string | null) => void) {
    const scope = session.scope
    const key = JSON.stringify([contextId, scope.kind, scope.kind === 'private' ? scope.agentId : ''])
    await session.assertRuntimeSafe(assertHistory)
    const revision = memoryHash(Buffer.from(JSON.stringify(await session.revisions())))
    if (this.entryRevisions.get(key) !== revision) this.entrySnapshots.delete(key)
    this.entryRevisions.set(key, revision)
    let pending = this.entrySnapshots.get(key)
    if (!pending) {
      pending = session.entry().then(async (snapshot) => {
        await session.validateModelReads()
        return snapshot
      })
      this.entrySnapshots.set(key, pending)
      void pending.catch(() => {
        if (this.entrySnapshots.get(key) === pending) this.entrySnapshots.delete(key)
      })
    }
    const snapshot = await pending
    return session.inspectHistory(async () => {
      await session.assertRuntimeSafe(assertHistory)
      if (memoryHash(Buffer.from(JSON.stringify(await session.revisions()))) !== revision) {
        this.entrySnapshots.delete(key)
        throw new Error('Conversation memory changed')
      }
      return snapshot
    })
  }

  /** Authority objects are created only by main-process runtime/editor owners. */
  open(
    authority: MemoryAuthority,
    source: 'controlled' | 'dreaming' | 'migration' | 'extraction' = 'controlled',
    extractionSources?: readonly MemoryEntry['sources'][number][],
    earliestSourceAt?: number
  ): MemorySession {
    authority.assertAuthorized()
    const scope = Object.freeze({ ...authority.scope })
    const generation = this.generation
    let disposed = false
    const subscription = authority.onRevoked?.(() => {
      disposed = true
    })
    const release = {
      dispose: () => {
        disposed = true
        subscription?.dispose()
        this.sessions.delete(release)
      }
    }
    this.sessions.add(release)
    const access: MemoryAccess = {
      assertAuthorized: () => {
        if (disposed) throw new Error('Memory session expired')
        this.assertAvailable(generation)
        return authority.assertAuthorized()
      }
    }
    const run = <T>(
      operation: (store: MemoryStore) => Promise<T>,
      mode: 'active' | 'inspect' | 'recovery' = 'active'
    ): Promise<T> =>
      this.work.track(
        (async () => {
          access.assertAuthorized()
          if (mode !== 'recovery' && scope.kind === 'private' && source !== 'migration') {
            const migrated = await this.prepareAgent(scope.agentId)
            if (!migrated && mode === 'active')
              throw new Error('Private memory migration is incomplete; original FACT content is retained')
          }
          const store = await this.getStore(scope)
          access.assertAuthorized()
          return operation(store)
        })()
      )
    const notify = (source: MemoryMutationSource, result: MemoryCommitResult) => {
      if (scope.kind === 'shared' && result.batchId && (source === 'clear' || source === 'recovery')) {
        const changed =
          (source === 'clear' && !result.error) ||
          result.files.some((file) => file.outcome === 'applied' || file.outcome === 'pending')
        finishExtractionInvalidation(result.batchId, changed)
      }
      if (result.batchId || source === 'clear') this.changed.fire({ scope, source, result })
      return result
    }
    const validations: Array<() => Promise<void>> = []
    const validateModelReads = async () => {
      for (const validate of validations) await validate()
      access.assertAuthorized()
    }
    const read = (target: string, purpose: MemoryUse = 'current') =>
      run(async (store) => {
        if (isMemoryEditor(authority) || source === 'migration') return store.read(access, target)
        const view = await store.modelRead(
          access,
          target,
          source === 'extraction' ? 'extraction' : purpose,
          extractionSources,
          source !== 'controlled',
          earliestSourceAt
        )
        if (source === 'dreaming' && !view.receipt) throw new Error('Structured memory organization is not available')
        validations.push(view.validate)
        return view
      })
    return {
      scope,
      dispose: release.dispose,
      list: () => run((store) => store.list(access)),
      entry: () =>
        run(async (store) => {
          const view = await store.modelRead(access, 'MEMORY.md')
          validations.push(view.validate)
          return memoryEntryPreview(view.content ?? '')
        }),
      read,
      revisions: () => run((store) => store.revisions(access)),
      prepareRevisions: (receipt, revisions, additions) =>
        run((store) => {
          if (source !== 'extraction') throw new Error('Only extraction may prepare evidence-bound corrections')
          return store.prepareRevisions(access, receipt, revisions, additions)
        }),
      inspectHistory: (read) => run((store) => store.inspectHistory(read), 'inspect'),
      validateModelReads,
      assertRuntimeSafe: (assertHistory) => run((store) => store.assertRuntimeSafe(access, assertHistory), 'inspect'),
      commit: (mutations, approve, readReceipts, legacy, managedTargets, onWriteStart) =>
        run(async (store) =>
          notify(
            source,
            await store.commit(access, mutations, source, approve, {
              readReceipts,
              legacy,
              onWriteStart,
              clearTargets: managedTargets
            })
          )
        ),
      previewClear: () => run((store) => store.previewClear(access)),
      clear: (token, approve) =>
        run(async (store) => {
          const apply = async () => notify('clear', await store.clear(access, token, approve))
          return scope.kind === 'shared' ? withReconciledExtractionHistory(apply) : apply()
        }),
      previewRecovery: () => run((store) => store.previewRecovery(access), 'recovery'),
      recover: (token, approve) =>
        run(async (store) => {
          const apply = async () => notify('recovery', await store.recover(access, token, approve))
          return scope.kind === 'shared' ? withReconciledExtractionHistory(apply) : apply()
        }, 'recovery')
    }
  }

  /** Browsing must not initialize files or start a migration, even on a cold open. */
  inspectPrivateFiles<T>(
    agentId: string,
    caller: MemoryAccess,
    inspect: (files: Pick<MemorySession, 'list' | 'read'>) => Promise<T>
  ): Promise<T> {
    const generation = this.generation
    const access: MemoryAccess = {
      assertAuthorized: () => {
        this.assertAvailable(generation)
        return caller.assertAuthorized()
      }
    }
    const existingStore = async () => {
      const agents = application.getPath('feature.agents.data')
      const root = agentDataDirectoryPath(agents, agentId)
      await assertAgentStorageDirectory(agents, root)
      return new MemoryStore(root, path.join(application.getPath('feature.memory.backups'), 'agent', agentId))
    }
    return this.work.track(
      (async () => {
        access.assertAuthorized()
        const result = await inspect({
          list: async () => (await existingStore()).list(access),
          read: async (target) => (await existingStore()).read(access, target)
        })
        access.assertAuthorized()
        return result
      })()
    )
  }

  prepareAgent(agentId: string): Promise<boolean> {
    return this.work.track(
      (async () => {
        if (this.stopped || this.pauses.size) throw new Error('Memory operations are paused')
        return application.get('MemoryMigrationService').ensureAgent(agentId)
      })()
    )
  }

  pause(reason?: string): Disposable {
    const token = Symbol(reason)
    this.pauses.add(token)
    this.invalidated.fire(undefined)
    return { dispose: () => void this.pauses.delete(token) }
  }

  async drainInFlight(options: { timeoutMs: number }): Promise<{ settled: boolean }> {
    return { settled: await this.work.drain(options) }
  }

  /** A restored filesystem/database must never reuse receipts from the previous state. */
  invalidateAll(): void {
    this.generation++
    this.entrySnapshots.clear()
    this.entryRevisions.clear()
    this.invalidated.fire(undefined)
    for (const session of this.sessions) session.dispose()
  }

  protected async onStop(): Promise<void> {
    this.stopped = true
    this.invalidateAll()
    if (!(await this.work.drain())) throw new Error('Memory operations did not finish before shutdown')
    this.stores.clear()
  }

  protected onDestroy(): void {
    this.changed.dispose()
    this.invalidated.dispose()
  }

  private assertAvailable(generation: number): void {
    if (this.stopped || generation !== this.generation) throw new Error('Memory session expired')
    if (this.pauses.size) throw new Error('Memory operations are paused')
  }

  private async getStore(scope: MemoryScope): Promise<MemoryStore> {
    const key = scope.kind === 'shared' ? 'shared' : `agent/${scope.agentId}`
    let root: string
    if (scope.kind === 'private') {
      const agentsRoot = application.getPath('feature.agents.data')
      root = agentDataDirectoryPath(agentsRoot, scope.agentId)
      await ensureAgentStorageDirectory(agentsRoot, root)
    } else {
      root = application.getPath('feature.memory.data')
    }
    let pending = this.stores.get(key)
    if (!pending) {
      const backups = application.getPath('feature.memory.backups')
      const store = new MemoryStore(
        root,
        path.join(backups, key),
        path.dirname(backups),
        () => this.invalidated.fire(scope),
        scope.kind === 'shared'
          ? (id, changes) => {
              stageExtractionInvalidation(id, changes)
              if (!changes.length) finishExtractionInvalidation(id, true)
            }
          : undefined
      )
      pending = store.initialize().then(() => store)
      this.stores.set(key, pending)
      void pending.catch(() => {
        if (this.stores.get(key) === pending) this.stores.delete(key)
      })
    }
    return pending
  }
}
