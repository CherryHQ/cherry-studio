import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, lstatSync, openSync, realpathSync, unlinkSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

import * as z from 'zod'

import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import {
  agentWorkspaceEnvironmentService,
  containsResolvedPath,
  resolvePathVariantsSafe
} from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { loggerService } from '@logger'
import { newestMtimeMs } from '@main/ai/runtime/orphanSessionReclaim'
import type { OrphanSessionReclaimOptions } from '@main/ai/runtime/types'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import {
  atomicWriteFile,
  createPathContainmentCheck,
  createPathOverlapCheck,
  nearestExistingRealPathSync,
  type PathNameBehavior
} from '@main/utils/file'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import {
  workspaceUsageRecordSchema as usageRecord,
  type WorkspaceUsageRecord as UsageRecord
} from '@shared/types/workspaceUsage'
import { KeyedMutex } from '@shared/utils/async'

import * as storage from './agentWorkspaceStorage'

const logger = loggerService.withContext('AgentWorkspaceStorageService')
type Quiesce = (sessionId: string) => Promise<void>
type Workspace = { id: string; path: string }
type ArchiveRecord = Extract<storage.WorkspaceStorageRecord, { operation: 'archive' }>
type RestoreRecord = Extract<storage.WorkspaceStorageRecord, { operation: 'restore' }>
export type WorkspaceUsage = Pick<UsageRecord, 'sessionId' | 'owner'> & { cwd: string }

function probeNameBehavior(directory: string): PathNameBehavior {
  const name = `.cherry-path-${randomUUID()}-Aa-é`
  const probe = path.join(directory, name)
  const handle = openSync(probe, 'wx', 0o600)
  try {
    const stat = lstatSync(probe, { bigint: true })
    const aliases = (variant: string) => {
      try {
        const other = lstatSync(path.join(directory, variant), { bigint: true })
        return stat.dev === other.dev && stat.ino === other.ino
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      }
    }
    return { caseSensitive: !aliases(name.toUpperCase()), unicodeSensitive: !aliases(name.normalize('NFD')) }
  } finally {
    closeSync(handle)
    unlinkSync(probe)
  }
}

@Injectable('AgentWorkspaceStorageService')
@ServicePhase(Phase.WhenReady)
export class AgentWorkspaceStorageService extends BaseService {
  private readonly blockedRelocations = new Set<string>()
  private readonly usage = new Map<string, UsageRecord>()
  private readonly recoveredUsage = new Set<string>()
  private readonly uncertainUsage = new Set<string>()
  private readonly journalWrites = new KeyedMutex()
  private journalReady?: Promise<void>
  private journalFailure: 'recovery' | 'write' | null = null
  // Only this process can prove that admission failed or the owner already closed.
  private readonly journalOnlyRetries = new Set<string>()
  private readonly usageReleases = new Map<string, Promise<void>>()
  private pendingUsage = 0
  private reclaiming?: Promise<void>

  protected onInit(): Promise<void> {
    return this.loadUsageJournal()
  }

  protected async onStop(): Promise<void> {
    await this.loadUsageJournal()
    await this.journalWrites.runExclusive('usage', () => undefined)
  }

  private loadUsageJournal(): Promise<void> {
    return (this.journalReady ??= (async () => {
      try {
        const file = application.getPath('feature.agents.data', 'workspace-usage.json')
        if ((await stat(file)).size > 16 * 1024 * 1024) throw new Error('Workspace usage journal exceeds capacity')
        const records = z
          .array(usageRecord)
          .max(4096)
          .parse(JSON.parse(await readFile(file, 'utf8')))
        for (const record of records) {
          if (this.usage.has(record.id)) throw new Error('Duplicate workspace usage record')
          // Preparation is local filesystem work. Native launches acquire their own independent holds.
          if (record.owner.kind === 'preparation') continue
          this.usage.set(record.id, record)
          this.recoveredUsage.add(record.id)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.journalFailure = 'recovery'
          logger.error('Workspace usage recovery failed; automatic reclaim disabled', { error })
        }
      }
    })())
  }

  private async persistUsage(records: UsageRecord[]): Promise<void> {
    const content = JSON.stringify(records)
    if (Buffer.byteLength(content) > 16 * 1024 * 1024) throw new Error('Workspace usage journal exceeds capacity')
    try {
      const file = application.getPath('feature.agents.data', 'workspace-usage.json')
      await atomicWriteFile(AbsoluteFilePathSchema.parse(file), content, {
        mode: 0o600
      })
      await storage.syncWorkspaceStorageDirectory(path.dirname(file))
      if (this.journalFailure === 'write') this.journalFailure = null
    } catch (error) {
      if (this.journalFailure !== 'recovery') this.journalFailure = 'write'
      throw error
    }
  }

  async acquireUsage(input: WorkspaceUsage, options?: { waitForReclaim: boolean }): Promise<string> {
    if (this.reclaiming && !options?.waitForReclaim)
      throw new Error('Workspace reclaim is in progress; retry admission')
    this.pendingUsage++
    try {
      if (this.reclaiming) await this.reclaiming
      await this.loadUsageJournal()
      return await this.journalWrites.runExclusive('usage', async () => {
        if (this.journalFailure) throw new Error('Workspace usage recovery requires verification')
        if (this.usage.size >= 4096) throw new Error('Workspace usage capacity exceeded')
        const record = usageRecord.parse({ ...input, id: randomUUID(), createdAt: Date.now() })
        try {
          await this.persistUsage([...this.usage.values(), record])
        } catch (error) {
          if (!this.journalFailure) throw error
          this.usage.set(record.id, record)
          this.markUsageUnconfirmed(record.id)
          this.journalOnlyRetries.add(record.id)
          throw error
        }
        this.usage.set(record.id, record)
        return record.id
      })
    } finally {
      this.pendingUsage--
    }
  }

  releaseUsage(id: string): Promise<void> {
    const pending = this.usageReleases.get(id)
    if (pending) return pending
    const release = (async () => {
      await this.loadUsageJournal()
      return this.journalWrites.runExclusive('usage', async () => {
        const record = this.usage.get(id)
        if (!record || this.recoveredUsage.has(id)) return
        try {
          await this.persistUsage([...this.usage.values()].filter((item) => item.id !== id))
          this.usage.delete(id)
          this.journalOnlyRetries.delete(id)
          if (this.uncertainUsage.delete(id)) this.notifyCleanupChanged()
        } catch (error) {
          this.markUsageUnconfirmed(id)
          this.journalOnlyRetries.add(id)
          throw error
        }
      })
    })().finally(() => this.usageReleases.delete(id))
    this.usageReleases.set(id, release)
    return release
  }

  async retryUsageJournal(id: string): Promise<boolean> {
    if (!this.journalOnlyRetries.has(id)) return false
    await this.releaseUsage(id)
    return true
  }

  async cleanupStatus(): Promise<{ count: number; recoveryFailed: boolean }> {
    await this.loadUsageJournal()
    return {
      count: new Set([...this.recoveredUsage, ...this.uncertainUsage]).size,
      recoveryFailed: this.journalFailure !== null
    }
  }

  markUsageUnconfirmed(id: string): void {
    if (!this.usage.has(id) || this.uncertainUsage.has(id)) return
    this.uncertainUsage.add(id)
    this.notifyCleanupChanged()
  }

  private notifyCleanupChanged(): void {
    try {
      application.get('IpcApiService').broadcast('agent.workspace.cleanup_changed', undefined)
    } catch (error) {
      logger.warn('Could not notify windows of workspace cleanup change', { error })
    }
  }

  async listUnconfirmedUsage(sessionId?: string): Promise<UsageRecord[]> {
    await this.loadUsageJournal()
    return [...new Set([...this.recoveredUsage, ...this.uncertainUsage])].flatMap((id) => {
      const record = this.usage.get(id)
      return record && (sessionId === undefined || record.sessionId === sessionId)
        ? [{ ...record, owner: { ...record.owner } }]
        : []
    })
  }

  blockRelocation(workspacePath: string): void {
    this.blockedRelocations.add(path.resolve(workspacePath))
  }

  isRelocationBlocked(workspacePath: string): boolean {
    return this.blockedRelocations.has(path.resolve(workspacePath))
  }

  completeRelocation(oldPath: string, newPath: string): void {
    this.blockedRelocations.delete(path.resolve(oldPath))
    this.blockedRelocations.delete(path.resolve(newPath))
  }

  private readonly reservations = new Set<{
    paths: readonly string[]
    overlaps: (candidate: string) => boolean
    contains: (candidate: string) => boolean
  }>()

  assertWorkspacePathRegistrable(workspacePath: string): void {
    const trimmed = workspacePath.trim()
    if ([...this.reservations].some((reservation) => reservation.contains(trimmed))) {
      throw new Error('Workspace storage is in use; retry after the operation completes')
    }
    if (trimmed && path.isAbsolute(trimmed)) {
      const activeEnvPaths = agentWorkspaceEnvironmentService.listActivePaths()
      if (activeEnvPaths.length > 0) {
        const candidate = resolvePathVariantsSafe(trimmed)
        if (activeEnvPaths.some((envPath) => containsResolvedPath(resolvePathVariantsSafe(envPath), candidate))) {
          throw DataApiErrorFactory.conflict(
            `Workspace path '${trimmed}' is in use by an active workspace environment`,
            'Workspace'
          )
        }
      }
    }
  }

  registerWorkspace(workspacePath: string, options: { name?: string } = {}) {
    this.assertWorkspacePathRegistrable(workspacePath)
    return agentWorkspaceService.findOrCreateByPathResult(workspacePath, options).workspace
  }

  /** Runs workspace path admission synchronously outside `withWriteTx`, then enters the write transaction with no await gap. */
  runWithAdmittedWorkspace<T>(
    workspacePath: string | null | undefined,
    run: (tx: DbOrTx, resolveWorkspaceIdTx: () => string) => T
  ): T {
    if (workspacePath != null) {
      this.assertWorkspacePathRegistrable(workspacePath)
    }
    return application.get('DbService').withWriteTx((tx) =>
      run(tx, () => {
        if (workspacePath == null) {
          throw DataApiErrorFactory.validation({ path: ['Workspace path is required'] })
        }
        return agentWorkspaceService.findOrCreateByPathTx(tx, workspacePath).id
      })
    )
  }

  /** Reserves an environment directory against concurrent workspace registration while releasing. */
  reserveEnvironmentPath(envPath: string): () => void {
    const paths = [envPath]
    const reserved = resolvePathVariantsSafe(envPath)
    const reservation = {
      paths,
      overlaps: (candidate: string) => {
        const target = resolvePathVariantsSafe(candidate)
        return containsResolvedPath(reserved, target) || containsResolvedPath(target, reserved)
      },
      contains: (candidate: string) => containsResolvedPath(reserved, resolvePathVariantsSafe(candidate))
    }
    this.reservations.add(reservation)
    let released = false
    return () => {
      if (released) return
      released = true
      this.reservations.delete(reservation)
    }
  }

  /**
   * Returns the release function, or why the reservation was denied: 'claimed'
   * when a registered workspace's storage claim occupies a reserved path
   * (persists until the claim is removed), 'in-use' when another in-flight
   * operation holds the reservation (transient — safe to retry).
   */
  reserveWorkspaceStorage(
    paths: readonly string[],
    ownerPaths: string | readonly string[] = []
  ): (() => void) | 'claimed' | 'in-use' | undefined {
    const managedRoot = application.getPath('feature.agents.system_workspaces')
    if (!existsSync(managedRoot)) return undefined
    const rootStat = lstatSync(managedRoot)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
      throw new Error('Workspace storage root must be a real directory')
    const root = realpathSync.native(managedRoot)
    const owners = (typeof ownerPaths === 'string' ? [ownerPaths] : ownerPaths).map((owner) => path.resolve(owner))
    const claims = agentWorkspaceService
      .listStorageClaims()
      .filter((row) => row.type !== AGENT_WORKSPACE_TYPE.SYSTEM || !owners.includes(path.resolve(row.path)))
    const exactContains = createPathContainmentCheck(paths, new Map())
    if (claims.some((row) => exactContains(row.path))) return 'claimed'
    const behaviors = new Map<string, PathNameBehavior>()
    for (const target of paths) {
      let current = path.resolve(managedRoot)
      const relative = path.relative(current, path.dirname(target))
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error(`Workspace reservation is outside managed storage: ${target}`)
      }
      for (const segment of relative ? relative.split(path.sep) : []) {
        current = path.join(current, segment)
        try {
          const stat = lstatSync(current)
          if (stat.isSymbolicLink()) throw new Error(`Workspace reservation parent is linked: ${current}`)
          if (!stat.isDirectory()) break
        } catch (error) {
          if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
          break
        }
      }
      let parent = path.resolve(path.dirname(target))
      for (;;) {
        try {
          const stat = lstatSync(parent)
          if (stat.isSymbolicLink()) throw new Error(`Workspace reservation parent is linked: ${parent}`)
          if (stat.isDirectory()) break
        } catch (error) {
          if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
        }
        const next = path.dirname(parent)
        if (next === parent) throw new Error(`No workspace reservation parent: ${target}`)
        parent = next
      }
      parent = realpathSync.native(parent)
      if (parent !== root && !parent.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`)) {
        throw new Error(`Workspace reservation is outside managed storage: ${target}`)
      }
      if (!behaviors.has(parent)) behaviors.set(parent, probeNameBehavior(parent))
      const behavior = behaviors.get(parent)!
      let missing = nearestExistingRealPathSync(path.dirname(target))
      while (missing !== parent) {
        behaviors.set(missing, behavior)
        missing = path.dirname(missing)
      }
      behaviors.set(path.resolve(path.dirname(target)), behavior)
    }
    const contains = createPathContainmentCheck(paths, behaviors)
    for (const row of claims) {
      if (contains(row.path)) return 'claimed'
    }
    const overlaps = createPathOverlapCheck(paths, behaviors)
    if (
      [...this.reservations].some((reservation) => paths.some(reservation.overlaps) || reservation.paths.some(overlaps))
    )
      return 'in-use'
    const reservation = { paths, overlaps, contains }
    this.reservations.add(reservation)
    return () => {
      this.reservations.delete(reservation)
    }
  }

  workspaceStoragePaths(workspace: string): string[] {
    return ['', ...storage.WORKSPACE_STORAGE_SUFFIXES].map((suffix) => `${workspace}${suffix}`)
  }

  private async withSystemWorkspaceStorage<T>(
    workspace: string,
    operation: () => Promise<T>,
    orphan = false
  ): Promise<T | undefined> {
    const release = this.reserveWorkspaceStorage(this.workspaceStoragePaths(workspace), orphan ? [] : workspace)
    if (typeof release !== 'function') return undefined
    try {
      return await operation()
    } finally {
      release()
    }
  }

  /**
   * Returns why no pack happened when it does not: 'busy' when another
   * in-flight operation holds the storage reservation (transient — the caller
   * retries), 'blocked' when a registered workspace's claim overlaps and
   * packing is refused until that claim is removed. This lets the archive job
   * handler tell contention apart from a completed pack instead of settling
   * the task with the directory unpacked.
   */
  async archiveWorkspace(
    workspace: Workspace,
    quiesce: Quiesce,
    isStillArchivable?: () => boolean
  ): Promise<'archived' | 'busy' | 'blocked' | 'skipped'> {
    if (!existsSync(application.getPath('feature.agents.system_workspaces'))) await quiesce(workspace.id)
    const release = this.reserveWorkspaceStorage(this.workspaceStoragePaths(workspace.path), workspace.path)
    if (release === undefined) return 'archived' // no managed storage root: nothing to pack
    if (typeof release !== 'function') return release === 'claimed' ? 'blocked' : 'busy'
    try {
      await quiesce(workspace.id)
      // The strict close above can wait arbitrarily long; a purge committed
      // meanwhile must not be packed over. Revalidate the business state under
      // the reservation, after the close, before any packing starts (issue
      // #21645).
      if (isStillArchivable && !isStillArchivable()) return 'skipped'
      const root = application.getPath('feature.agents.system_workspaces')
      const state = await this.inspect(root, workspace)
      if (!state) return 'archived'
      if (state.record?.operation === 'restore') await this.commitRestore(root, workspace.path, state.record)
      else if (state.record?.operation === 'purge') throw new Error('Workspace deletion is pending')
      await this.archive(root, workspace)
      return 'archived'
    } finally {
      release()
    }
  }

  async restoreWorkspaces<T>(workspaces: Workspace[], activate: () => T, quiesce: Quiesce): Promise<T> {
    if (!workspaces.length) return activate()
    const root = application.getPath('feature.agents.system_workspaces')
    if (!existsSync(root)) {
      for (const workspace of workspaces) await quiesce(workspace.id)
      if (!existsSync(root)) return activate()
    }
    const paths = [...new Set(workspaces.map((workspace) => workspace.path))].sort()
    const release = this.reserveWorkspaceStorage(
      paths.flatMap((workspace) => this.workspaceStoragePaths(workspace)),
      paths
    )
    if (release === 'claimed')
      throw DataApiErrorFactory.conflict(
        'Another registered workspace occupies this session storage path; cannot safely restore this session',
        'Workspace'
      )
    if (typeof release !== 'function')
      throw DataApiErrorFactory.conflict('Workspace storage is in use; cannot safely restore this session', 'Workspace')
    try {
      const restored: Array<{ path: string; record: RestoreRecord }> = []
      for (const workspace of workspaces) {
        await quiesce(workspace.id)
        const record = await this.restore(root, workspace)
        if (record) restored.push({ path: workspace.path, record })
      }
      const result = activate()
      for (const workspace of restored) {
        try {
          await this.commitRestore(root, workspace.path, workspace.record)
        } catch (error) {
          logger.warn('Workspace restore cleanup retained for retry', { workspace: workspace.path, error })
        }
      }
      return result
    } finally {
      release()
    }
  }

  /**
   * `pack` replaces the inline compression of an archived workspace: callers
   * that must keep packing inside the archive queue's concurrency cap (the
   * trash sweep, per AC6) pass a callback that enqueues the pack instead of
   * running it here. The callback fires only after this workspace's storage
   * reservation is released, so an idle worker never sees the reservation it
   * would report as contention. Restore-record recovery always stays inline.
   */
  async reconcileWorkspace(
    workspace: Workspace,
    lifecycle: 'active' | 'archived',
    quiesce: Quiesce,
    options: { pack?: () => Promise<void> } = {}
  ): Promise<void> {
    let packNeeded = false
    await this.withSystemWorkspaceStorage(workspace.path, async () => {
      const root = application.getPath('feature.agents.system_workspaces')
      const state = await this.inspect(root, workspace)
      if (!state || (lifecycle === 'active' && !state.record)) return
      if (lifecycle === 'archived') await quiesce(workspace.id)
      if (state.record?.operation === 'restore') {
        const record = await this.restore(root, workspace)
        if (record && lifecycle === 'active') await this.commitRestore(root, workspace.path, record)
      } else if (lifecycle === 'archived') packNeeded = await this.archive(root, workspace, options.pack !== undefined)
      else throw new Error('Active session has an unfinished workspace storage operation')
    })
    // Enqueue only after the reservation is released: a worker starting before
    // release would read it as contention and spend a retry without packing.
    if (packNeeded && options.pack) await options.pack()
  }

  /**
   * Returns false when the cleanup was deferred: another in-flight operation
   * (e.g. an archive pack) holds the storage reservation, so the directory is
   * left for the orphan sweep. Callers that report reclamation success must
   * propagate this instead of silently claiming the files are gone.
   */
  async purgeWorkspace(workspace: Workspace, quiesce: Quiesce): Promise<boolean> {
    // Distinguish the two ways no reservation comes back: an absent managed
    // storage root means no workspace files exist at all — cleanup is COMPLETE,
    // not deferred (mirrors archiveWorkspace's 'archived' shortcut) — while
    // 'in-use'/'claimed' means a live conflict the orphan sweep retries.
    const release = this.reserveWorkspaceStorage(this.workspaceStoragePaths(workspace.path), [])
    if (release === undefined) return true
    if (typeof release !== 'function') return false
    try {
      await this.purge(workspace, quiesce)
      return true
    } finally {
      release()
    }
  }

  async reclaimOrphanWorkspace(workspacePath: string, options: OrphanSessionReclaimOptions): Promise<string[]> {
    await this.loadUsageJournal()
    if (this.journalFailure || this.pendingUsage || this.usage.size || this.reclaiming) return []
    const done = Promise.withResolvers<void>()
    this.reclaiming = done.promise
    try {
      return (
        (await this.withSystemWorkspaceStorage(
          workspacePath,
          async () => {
            const artifacts: string[] = []
            for (const target of this.workspaceStoragePaths(workspacePath)) {
              const newest = await newestMtimeMs(target)
              if (newest === null) continue
              if (options.now - newest <= options.freshnessGateMs) return []
              artifacts.push(target)
            }
            if (artifacts.length) await this.purge({ id: path.basename(workspacePath), path: workspacePath })
            return artifacts
          },
          true
        )) ?? []
      )
    } finally {
      this.reclaiming = undefined
      done.resolve()
    }
  }

  private async inspect(root: string, workspace: Workspace) {
    const state = await storage.inspectWorkspaceStorage(root, workspace.path)
    if (state?.record && state.record.sessionId !== workspace.id)
      throw new Error('Workspace operation belongs to another session')
    return state
  }

  /** Returns true when packing was deferred to the caller's queue callback. */
  private async archive(root: string, workspace: Workspace, deferPack?: boolean): Promise<boolean> {
    const state = await this.inspect(root, workspace)
    if (!state) return false
    let record = state.record
    if (record && record.operation !== 'archive') throw new Error('Workspace has another pending storage operation')
    if (deferPack) {
      // Pack work exists only when an interrupted pack resumes or unpacked
      // content remains; an already-packed workspace needs nothing enqueued.
      if (!record && !state.directory && !state.pending) return false
      if (!record && (state.archive || (state.directory && state.pending)))
        throw new Error('Workspace storage has unverified copies')
      return true
    }
    if (!record) {
      if (!state.directory && !state.pending) return false
      if (state.archive || (state.directory && state.pending))
        throw new Error('Workspace storage has unverified copies')
      record = {
        version: 1,
        operationId: randomUUID(),
        sessionId: workspace.id,
        operation: 'archive',
        phase: 'staging',
        directory: await storage.workspaceDirectoryIdentity(
          root,
          state.pending ? `${workspace.path}.archiving` : workspace.path
        )
      }
      await storage.writeWorkspaceStorageRecord(workspace.path, record)
    }
    await this.finishArchive(root, workspace.path, record)
    return false
  }

  private async finishArchive(root: string, workspace: string, initial: ArchiveRecord): Promise<void> {
    let record = initial
    const pending = `${workspace}.archiving`
    const temporary = `${workspace}.tar.gz.tmp`
    const archive = `${workspace}.tar.gz`
    if (record.phase === 'staging') {
      if (await storage.workspaceStat(workspace)) {
        await storage.assertWorkspaceDirectoryIdentity(root, workspace, record.directory)
        await storage.moveWorkspacePath(root, workspace, pending)
      } else await storage.assertWorkspaceDirectoryIdentity(root, pending, record.directory)
      record = { ...record, phase: 'packing' }
      await storage.writeWorkspaceStorageRecord(workspace, record)
    }
    if (record.phase === 'packing') {
      await storage.assertWorkspaceDirectoryIdentity(root, pending, record.directory)
      const archiveHash = await storage.packWorkspaceDirectory(pending, temporary)
      record = { ...record, phase: 'publishing', archiveHash }
      await storage.writeWorkspaceStorageRecord(workspace, record)
    }
    const published = await storage.workspaceStat(archive)
    if (!published || (await storage.workspaceArchiveHash(archive)) !== record.archiveHash) {
      if (published) {
        throw new Error('Workspace archive changed')
      }
      await storage.assertWorkspaceArchiveHash(temporary, record.archiveHash!)
      await storage.publishWorkspaceArchive(root, temporary, archive)
    }
    await storage.assertWorkspaceArchiveHash(archive, record.archiveHash!)
    await storage.removeWorkspaceArtifact(root, pending, record.directory)
    await storage.removeWorkspaceArtifact(root, temporary)
    await storage.clearWorkspaceStorageRecord(workspace)
  }

  private async restore(root: string, workspace: Workspace): Promise<RestoreRecord | undefined> {
    let state = await this.inspect(root, workspace)
    if (!state) return undefined
    let record = state.record
    if (record?.operation === 'purge') throw new Error('Workspace deletion is pending')
    if (record?.operation === 'archive' && record.phase === 'publishing') {
      await this.finishArchive(root, workspace.path, record)
      state = (await this.inspect(root, workspace))!
      record = undefined
    }
    if (record?.operation !== 'restore') {
      if (state.directory && state.pending) throw new Error('Workspace destination is occupied')
      if ((state.directory || state.pending) && state.archive && !record)
        throw new Error('Workspace destination is occupied')
      if (!state.directory && !state.pending && !state.archive) return undefined
      const source = state.pending ? 'pending' : state.directory ? 'directory' : 'archive'
      if (source === 'archive') await storage.validateWorkspaceArchive(`${workspace.path}.tar.gz`)
      if (record?.operation === 'archive') {
        await storage.assertWorkspaceDirectoryIdentity(
          root,
          source === 'pending' ? `${workspace.path}.archiving` : workspace.path,
          record.directory
        )
      }
      record = {
        version: 1,
        operationId: randomUUID(),
        sessionId: workspace.id,
        operation: 'restore',
        phase: 'preparing',
        source,
        ...(state.archive ? { archiveHash: await storage.workspaceArchiveHash(`${workspace.path}.tar.gz`) } : {}),
        ...(source !== 'archive'
          ? {
              directory: await storage.workspaceDirectoryIdentity(
                root,
                source === 'pending' ? `${workspace.path}.archiving` : workspace.path
              )
            }
          : {})
      }
      await storage.writeWorkspaceStorageRecord(workspace.path, record)
    }
    return this.finishRestore(root, workspace.path, record)
  }

  private async finishRestore(root: string, workspace: string, initial: RestoreRecord): Promise<RestoreRecord> {
    let record = initial
    const pending = `${workspace}.archiving`
    const archive = `${workspace}.tar.gz`
    const stage = path.join(`${workspace}.restoring`, record.operationId)
    if (record.archiveHash && (record.phase !== 'committed' || (await storage.workspaceStat(archive))))
      await storage.assertWorkspaceArchiveHash(archive, record.archiveHash)
    if (record.phase === 'preparing') {
      if (record.source === 'archive') {
        if (await storage.workspaceStat(workspace)) throw new Error('Workspace destination is occupied')
        await storage.ensureWorkspaceStage(root, stage)
        await storage.clearWorkspaceStage(root, stage)
        await storage.unpackWorkspaceArchive(archive, stage)
        record = { ...record, phase: 'prepared', directory: await storage.workspaceDirectoryIdentity(root, stage) }
      } else {
        await storage.assertWorkspaceDirectoryIdentity(
          root,
          record.source === 'pending' ? pending : workspace,
          record.directory!
        )
        record = { ...record, phase: record.source === 'directory' ? 'published' : 'prepared' }
      }
      await storage.writeWorkspaceStorageRecord(workspace, record)
    }
    if (record.phase === 'prepared') {
      if (!(await storage.workspaceStat(workspace))) {
        if (record.source === 'pending' && (await storage.workspaceStat(pending))) {
          await storage.assertWorkspaceDirectoryIdentity(root, pending, record.directory!)
          await storage.ensureWorkspaceStage(root, `${workspace}.restoring`)
          await storage.moveWorkspacePath(root, pending, stage)
        }
        await storage.assertWorkspaceDirectoryIdentity(root, stage, record.directory!)
        await storage.moveWorkspacePath(root, stage, workspace)
      }
      await storage.assertWorkspaceDirectoryIdentity(root, workspace, record.directory!)
      record = { ...record, phase: 'published' }
      await storage.writeWorkspaceStorageRecord(workspace, record)
    }
    await storage.assertWorkspaceDirectoryIdentity(root, workspace, record.directory!)
    return record
  }

  private async commitRestore(root: string, workspace: string, initial: RestoreRecord): Promise<void> {
    let record = await this.finishRestore(root, workspace, initial)
    if (record.phase !== 'committed') {
      record = { ...record, phase: 'committed' }
      await storage.writeWorkspaceStorageRecord(workspace, record)
    }
    if (await storage.workspaceStat(`${workspace}.archiving`)) {
      throw new Error('Workspace has unverified archive residue')
    }
    await storage.removeEmptyWorkspaceStage(`${workspace}.restoring`)
    await storage.removeWorkspaceArtifact(root, `${workspace}.tar.gz.tmp`)
    await storage.removeWorkspaceArtifact(root, `${workspace}.storage.json.tmp`)
    await storage.removeWorkspaceArtifact(root, `${workspace}.tar.gz`)
    await storage.clearWorkspaceStorageRecord(workspace)
  }

  private async purge(workspace: Workspace, quiesce?: Quiesce): Promise<void> {
    const root = application.getPath('feature.agents.system_workspaces')
    const state = await this.inspect(root, workspace)
    if (!state || !this.workspaceStoragePaths(workspace.path).some(existsSync)) return
    const record: storage.WorkspaceStorageRecord =
      state.record?.operation === 'purge'
        ? state.record
        : {
            version: 1,
            operationId: randomUUID(),
            sessionId: workspace.id,
            operation: 'purge',
            phase: 'deleting'
          }
    await storage.writeWorkspaceStorageRecord(workspace.path, record)
    await quiesce?.(record.sessionId)
    for (const target of this.workspaceStoragePaths(workspace.path)) {
      if (target !== `${workspace.path}.storage.json`) await storage.removeWorkspaceArtifact(root, target)
    }
    await storage.clearWorkspaceStorageRecord(workspace.path)
  }
}
