import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, lstatSync, openSync, readdirSync, realpathSync, unlinkSync } from 'node:fs'
import { readdir, readlink, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import {
  agentWorkspaceEnvironmentService,
  containsResolvedPath,
  resolvePathVariantsSafe
} from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { loggerService } from '@logger'
import {
  AgentSessionWorkspaceError,
  assertAgentSessionWorkspaceDirectory,
  ensureSystemWorkspaceDirectory
} from '@main/ai/runtime/agentSessionWorkspace'
import { newestMtimeMs } from '@main/ai/runtime/orphanSessionReclaim'
import type { OrphanSessionReclaimOptions } from '@main/ai/runtime/types'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { t } from '@main/i18n'
import {
  createPathContainmentCheck,
  createPathOverlapCheck,
  nearestExistingRealPathSync,
  type PathNameBehavior
} from '@main/utils/file'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import {
  AGENT_WORKSPACE_TYPE,
  type AgentWorkspaceCreateDefaults,
  type AgentWorkspaceEntity,
  type CreateEmptyAgentWorkspaceDto
} from '@shared/data/api/schemas/agentWorkspaces'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import {
  workspaceUsageRecordSchema as usageRecord,
  type WorkspaceUsageRecord as UsageRecord
} from '@shared/types/workspaceUsage'

import * as storage from './agentWorkspaceStorage'
import { createEmptyWorkspaceOnDisk, resolveGitExecutable } from './workspaceEmptyCreation'

const logger = loggerService.withContext('AgentWorkspaceStorageService')
const IGNORED_SYSTEM_WORKSPACE_METADATA = new Set(['.DS_Store', '.localized', 'Thumbs.db', 'desktop.ini'])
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

// Check live directories, never signal a process or infer ownership from a PID.
async function processDirectories(): Promise<string[]> {
  if (process.platform === 'win32') return [] // Managed terminal jobs terminate with their owning Job Object.
  const uid = process.getuid!()
  if (process.platform === 'darwin') {
    const { stdout } = await promisify(execFile)(
      '/usr/sbin/lsof',
      ['-nP', '-a', '-u', String(uid), '-d', 'cwd', '-Fn0'],
      { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }
    )
    const paths = stdout
      .split('\0')
      .filter((field) => field.startsWith('n/'))
      .map((field) => field.slice(1))
    if (!paths.length) throw new Error('Process working directories unavailable')
    return [...new Set(paths)]
  }
  const paths: string[] = []
  let sawSelf = false
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    try {
      if ((await stat('/proc/' + pid)).uid !== uid) continue
      paths.push(await readlink('/proc/' + pid + '/cwd'))
      if (pid === String(process.pid)) sawSelf = true
    } catch (error) {
      // A process can exit or deny cwd access independently of the rest of procfs.
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
  }
  if (!sawSelf) throw new Error('Process working directories unavailable')
  return [...new Set(paths)]
}

@Injectable('AgentWorkspaceStorageService')
@ServicePhase(Phase.WhenReady)
export class AgentWorkspaceStorageService extends BaseService {
  private readonly blockedRelocations = new Set<string>()
  private readonly usage = new Map<
    string,
    { record: UsageRecord; realPath: string; current?: string; uncertain?: boolean }
  >()
  private readonly reclaiming = new Map<(cwd: string) => boolean, Promise<void>>()

  async acquireUsage(input: WorkspaceUsage, options?: { waitForReclaim: boolean }): Promise<string> {
    const record = usageRecord.parse({ ...input, id: randomUUID() })
    for (;;) {
      const active = [...this.reclaiming].find(([contains]) => contains(record.cwd))
      if (!active) break
      if (!options?.waitForReclaim) throw new Error('Workspace reclaim is in progress; retry admission')
      await active[1]
    }
    this.usage.set(record.id, { record, realPath: nearestExistingRealPathSync(record.cwd) })
    return record.id
  }

  observeUsageCwd(id: string, cwd: string): void {
    const lease = this.usage.get(id)
    if (lease && path.isAbsolute(cwd)) lease.current = cwd
  }

  releaseUsage(id: string): void {
    const lease = this.usage.get(id)
    this.usage.delete(id)
    if (lease?.uncertain) this.notifyCleanupChanged()
  }

  cleanupStatus() {
    let count = 0
    for (const lease of this.usage.values()) if (lease.uncertain) count++
    return { count }
  }

  markUsageUnconfirmed(id: string): void {
    const lease = this.usage.get(id)
    if (!lease || lease.uncertain) return
    lease.uncertain = true
    this.notifyCleanupChanged()
  }

  private notifyCleanupChanged(): void {
    try {
      application.get('IpcApiService').broadcast('agent.workspace.cleanup_changed', undefined)
    } catch (error) {
      logger.warn('Could not notify windows of workspace cleanup change', { error })
    }
  }

  listUnconfirmedUsage(sessionId?: string): UsageRecord[] {
    return [...this.usage.values()].flatMap(({ record, uncertain }) =>
      uncertain && (sessionId === undefined || record.sessionId === sessionId)
        ? [{ ...record, owner: { ...record.owner } }]
        : []
    )
  }

  private inUse(contains: (cwd: string) => boolean): boolean {
    return [...this.usage.values()].some(
      ({ record, realPath, current }) => contains(realPath) || contains(record.cwd) || (!!current && contains(current))
    )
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

  registerWorkspace(workspacePath: string, options: { name?: string; icon?: string | null } = {}) {
    this.assertWorkspacePathRegistrable(workspacePath)
    return agentWorkspaceService.findOrCreateByPathResult(workspacePath, options).workspace
  }

  async getWorkspaceCreateDefaults(): Promise<AgentWorkspaceCreateDefaults> {
    const defaultProjectsDir = AbsoluteFilePathSchema.parse(application.getPath('feature.agents.projects'))
    const gitExecutable = await resolveGitExecutable()
    return {
      defaultProjectsDir,
      gitAvailable: gitExecutable !== null
    }
  }

  createEmptyWorkspace(input: CreateEmptyAgentWorkspaceDto): Promise<AgentWorkspaceEntity> {
    return createEmptyWorkspaceOnDisk(input, {
      defaultProjectsDir: application.getPath('feature.agents.projects'),
      assertRegistrable: (workspacePath) => this.assertWorkspacePathRegistrable(workspacePath),
      registerWorkspace: (workspacePath, options) => this.registerWorkspace(workspacePath, options),
      updateWorkspace: (workspaceId, patch) => agentWorkspaceService.update(workspaceId, patch)
    })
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

  /** Protects an environment during provisioning, rollback or release. */
  reserveEnvironmentPath(envPath: string): () => void {
    if ([...this.reservations].some((reservation) => reservation.overlaps(envPath))) {
      throw new Error('Workspace storage is in use; retry after the operation completes')
    }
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
    ownerPaths: string | readonly string[] = [],
    options?: { checkClaims?: boolean }
  ): ((() => void) & { contains: (candidate: string) => boolean }) | 'claimed' | 'in-use' | undefined {
    const managedRoot = application.getPath('feature.agents.system_workspaces')
    if (!existsSync(managedRoot)) return undefined
    const rootStat = lstatSync(managedRoot)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
      throw new Error('Workspace storage root must be a real directory')
    const root = realpathSync.native(managedRoot)
    const checkClaims = options?.checkClaims !== false
    const owners = (typeof ownerPaths === 'string' ? [ownerPaths] : ownerPaths).map((owner) => path.resolve(owner))
    const claims = checkClaims
      ? agentWorkspaceService
          .listStorageClaims()
          .filter((row) => row.type !== AGENT_WORKSPACE_TYPE.SYSTEM || !owners.includes(path.resolve(row.path)))
      : []
    const exactContains = createPathContainmentCheck(paths, new Map())
    if (checkClaims && claims.some((row) => exactContains(row.path))) return 'claimed'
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
    if (checkClaims) {
      for (const row of claims) {
        if (contains(row.path)) return 'claimed'
      }
    }
    const overlaps = createPathOverlapCheck(paths, behaviors)
    if (
      [...this.reservations].some((reservation) => paths.some(reservation.overlaps) || reservation.paths.some(overlaps))
    )
      return 'in-use'
    const reservation = { paths, overlaps, contains }
    this.reservations.add(reservation)
    return Object.assign(
      () => {
        this.reservations.delete(reservation)
      },
      { contains }
    )
  }

  workspaceStoragePaths(workspace: string): string[] {
    return ['', ...storage.WORKSPACE_STORAGE_SUFFIXES].map((suffix) => `${workspace}${suffix}`)
  }

  /** Ensures an active managed system workspace directory exists without colliding with storage recovery. */
  async ensureActiveSystemWorkspace(workspace: Workspace): Promise<void> {
    if (this.isRelocationBlocked(workspace.path)) {
      throw new AgentSessionWorkspaceError(
        t('agent.session.workspace_status.relocation_pending', { path: workspace.path })
      )
    }
    const root = path.resolve(application.getPath('feature.agents.system_workspaces'))
    const target = path.resolve(workspace.path)
    const relative = path.relative(root, target)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new AgentSessionWorkspaceError(t('agent.session.workspace_status.outside_root', { path: workspace.path }))
    }

    const paths = this.workspaceStoragePaths(workspace.path)
    let release: ReturnType<AgentWorkspaceStorageService['reserveWorkspaceStorage']>
    try {
      release = this.reserveWorkspaceStorage(paths, workspace.path, { checkClaims: false })
    } catch (error) {
      logger.warn('Failed to reserve system workspace storage', { workspace: workspace.path, error })
      throw new AgentSessionWorkspaceError(t('agent.session.workspace_status.inaccessible', { path: workspace.path }))
    }
    if (release === 'in-use') {
      logger.warn('System workspace storage is currently in use', { workspace: workspace.path })
      throw new AgentSessionWorkspaceError(
        t('agent.session.workspace_status.inaccessible', { path: workspace.path }),
        true
      )
    }
    if (typeof release === 'function') {
      try {
        let state: Awaited<ReturnType<AgentWorkspaceStorageService['inspect']>>
        try {
          state = await this.inspect(root, workspace)
        } catch (error) {
          logger.warn('Failed to inspect system workspace storage state', { workspace: workspace.path, error })
          throw new AgentSessionWorkspaceError(
            t('agent.session.workspace_status.inaccessible', { path: workspace.path })
          )
        }
        // Creating an empty folder while archive/restore/pending artifacts exist breaks restore.
        if (state?.record || state?.archive || state?.pending) {
          logger.warn('Refusing to materialize system workspace with pending storage state', {
            workspace: workspace.path,
            hasRecord: Boolean(state.record),
            hasArchive: state.archive,
            hasPending: state.pending
          })
          throw new AgentSessionWorkspaceError(
            t('agent.session.workspace_status.inaccessible', { path: workspace.path })
          )
        }
        if (!state?.directory) {
          await ensureSystemWorkspaceDirectory(workspace.path)
        }
        await assertAgentSessionWorkspaceDirectory(workspace.id, workspace.path)
        return
      } finally {
        release()
      }
    }

    if ([...this.reservations].some((reservation) => paths.some(reservation.overlaps))) {
      throw new AgentSessionWorkspaceError(
        t('agent.session.workspace_status.inaccessible', { path: workspace.path }),
        true
      )
    }
    await ensureSystemWorkspaceDirectory(workspace.path)
    await assertAgentSessionWorkspaceDirectory(workspace.id, workspace.path)
  }

  /**
   * Returns true when an unshared system workspace has user files or storage
   * sidecars on disk. Fails closed on unexpected filesystem errors so orphan
   * sweep never deletes files after a project switch.
   */
  hasSystemWorkspaceUserContentsSync(workspacePath: string): boolean {
    for (const artifact of this.workspaceStoragePaths(workspacePath).slice(1)) {
      try {
        lstatSync(artifact)
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        logger.warn('Failed to inspect system workspace storage sidecar', { workspace: workspacePath, artifact, error })
        return true
      }
    }
    try {
      const entries = readdirSync(workspacePath, { withFileTypes: true })
      return entries.some((entry) => !IGNORED_SYSTEM_WORKSPACE_METADATA.has(entry.name) || !entry.isFile())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      logger.warn('Failed to inspect system workspace directory contents', { workspace: workspacePath, error })
      return true
    }
  }

  /**
   * Fast read-only lstat check for active system workspaces so startup
   * reconciliation and orphan sweeps skip reserving/probing healthy directories.
   */
  async isHealthyActiveSystemWorkspace(workspacePath: string): Promise<boolean> {
    if (this.isRelocationBlocked(workspacePath)) return false
    const root = path.resolve(application.getPath('feature.agents.system_workspaces'))
    const target = path.resolve(workspacePath)
    const relative = path.relative(root, target)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false
    try {
      const rootStat = await storage.workspaceStat(root)
      if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) return false
      let current = root
      for (const segment of relative.split(path.sep)) {
        current = path.join(current, segment)
        const segmentStat = await storage.workspaceStat(current)
        if (!segmentStat || !segmentStat.isDirectory() || segmentStat.isSymbolicLink()) return false
      }
      for (const suffix of storage.WORKSPACE_STORAGE_SUFFIXES) {
        if (await storage.workspaceStat(`${workspacePath}${suffix}`)) return false
      }
      return true
    } catch {
      return false
    }
  }

  private async withSystemWorkspaceStorage<T>(workspace: string, operation: () => Promise<T>): Promise<T | undefined> {
    const release = this.reserveWorkspaceStorage(this.workspaceStoragePaths(workspace), workspace)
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

  async restoreWorkspaces<T>(requested: Workspace[], activate: () => T, quiesce: Quiesce): Promise<T> {
    // Sessions sharing one system workspace restore it once, under the first session's identity.
    const workspaces = requested.filter(
      (entry, index) => requested.findIndex((other) => other.path === entry.path) === index
    )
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

  createOrphanSweep(options: OrphanSessionReclaimOptions) {
    let snapshot: Promise<string[]> | undefined
    return (workspacePath: string) =>
      this.reclaimOrphanWorkspace(workspacePath, options, () => (snapshot ??= processDirectories()))
  }

  async reclaimOrphanWorkspace(
    workspacePath: string,
    options: OrphanSessionReclaimOptions,
    directories = processDirectories
  ): Promise<string[]> {
    const paths = this.workspaceStoragePaths(workspacePath)
    const release = this.reserveWorkspaceStorage(paths)
    if (typeof release !== 'function') return []
    const done = Promise.withResolvers<void>()
    const { contains } = release
    this.reclaiming.set(contains, done.promise)
    try {
      if (this.inUse(contains)) return []
      const artifacts: string[] = []
      for (const target of paths) {
        const newest = await newestMtimeMs(target)
        if (newest === null) continue
        if (options.now - newest <= options.freshnessGateMs) return []
        artifacts.push(target)
      }
      if (!artifacts.length) return []
      const workingDirectories = await directories()
      // OS cwd entries are physical paths. Don't resolve unrelated processes' paths on the main thread.
      const roots = paths.map(nearestExistingRealPathSync)
      if (
        workingDirectories.some((cwd) => roots.some((root) => cwd === root || cwd.startsWith(root + path.sep))) ||
        this.inUse(contains)
      )
        return []
      await this.purge({ id: path.basename(workspacePath), path: workspacePath })
      return artifacts
    } finally {
      this.reclaiming.delete(contains)
      release()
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
