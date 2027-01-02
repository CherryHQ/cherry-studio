import fs from 'node:fs/promises'
import path from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'

import { application } from '@application'
import { hasPendingRestore } from '@data/db/restore/restoreJournal'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import type {
  AgentSessionContextRuntimeKind,
  AgentSessionContextRuntimeMeta
} from '@data/db/schemas/agentSessionContext'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { loggerService } from '@logger'
import { sweepOrphanSkillMounts } from '@main/ai/runtime/localAgentSkillMount'
import { listEntries, newestMtimeMs } from '@main/ai/runtime/orphanSessionReclaim'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { OrphanSessionReclaimOptions } from '@main/ai/runtime/types'

import { removeAgentDataDirectory } from './agentDataDirectory'
import { WORKSPACE_STORAGE_SUFFIXES } from './agentWorkspaceStorage'

const logger = loggerService.withContext('AgentOrphanSweep')

/** Per-agent dirs are named by `agent.id` (uuid v4). */
const AGENT_DIR_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Whether the sweep ever reclaims this agent's data directory. A fixed id such as `cherry-support` is never a candidate. */
export function isSweepableAgentDirectory(agentId: string): boolean {
  return AGENT_DIR_NAME.test(agentId)
}

/** Artifacts touched within this window are presumed in-flight (file-sweep parity). */
const FRESHNESS_GATE_MS = 5 * 60 * 1000

/** Bound per-sweep info log payload size while keeping reclaimed paths auditable. */
const MAX_LOGGED_REMOVED_PATHS = 50

export interface AgentSweepReport {
  removed: string[]
  /** Per-runtime failures — logged, never thrown; residue is retried next run. */
  failedDrivers: string[]
}

/**
 * Orphan sweep for the app-managed agent disk state. DB rows are the durable
 * source of truth (Recycle Bin RFC §4.2) for agent and workspace artifacts.
 * Runtime session artifacts additionally survive while the live runtime snapshot
 * claims their resume token, and are reclaimed once neither source claims them.
 *
 * Three passes, because the layouts differ:
 *  - `{agents.data}/{agent.id}` — per-agent identity/memory dirs. They sit next
 *    to the app-owned runtime roots (`.claude`, `.pi`, `system`), so
 *    only uuid-named children are ever candidates.
 *  - `{agents.system_workspaces}/{date}/{sessionId}` — app-owned session
 *    workspaces, claimed by `agent_workspace.path`. Workspace rows survive
 *    Delete and are removed at session purge.
 *  - each runtime driver's own session persistence, claimed by the union of
 *    active/pending `agent_session_context` native thread ids and the live runtime snapshot.
 *
 * Trashed sessions claim compressed workspaces and interrupted-operation artifacts
 * too, so restore stays lossless. Removal failures are logged for the next run.
 *
 * Every pass is freshness-gated: the keep-sets are one snapshot, so a dir created
 * before its claiming row commits would otherwise read as an orphan and be lost.
 */
export async function sweepAgentOrphans(signal?: AbortSignal): Promise<AgentSweepReport> {
  // Same stand-aside as the file sweeps: a staged restore puts agent dirs on disk
  // that the live DB does not claim yet — exactly what this sweep would delete.
  if (hasPendingRestore()) {
    logger.info('agent-orphan-sweep skipped — restore pending')
    return { removed: [], failedDrivers: [] }
  }

  const db = application.get('DbService').getDb()
  const options: OrphanSessionReclaimOptions = { freshnessGateMs: FRESHNESS_GATE_MS, now: Date.now() }
  const agentsRoot = application.getPath('feature.agents.data')
  const workspacesRoot = application.getPath('feature.agents.system_workspaces')
  const reclaimWorkspace = application.get('AgentWorkspaceStorageService').createOrphanSweep(options)

  const agentIds = new Set(
    db
      .select({ id: agentTable.id })
      .from(agentTable)
      .all()
      .map((row) => row.id)
  )
  const claimedWorkspaces = new Set(
    db
      .select({ path: agentWorkspaceTable.path })
      .from(agentWorkspaceTable)
      .all()
      .map((row) => path.resolve(row.path))
  )

  const removed: string[] = []
  let agentDirs = 0
  let workspaceDirs = 0

  for (const entry of await listEntries(agentsRoot)) {
    // Per entry: the roots can hold thousands of dirs, and a recursive rm is slow
    // enough that a cancel arriving mid-walk must not wait for the whole tree.
    signal?.throwIfAborted()
    if (!entry.isDirectory() || !isSweepableAgentDirectory(entry.name) || agentIds.has(entry.name)) continue
    if (await reclaimAgentDirectory(agentsRoot, entry.name, removed, options)) agentDirs++
  }

  // Sweep orphaned per-session Claude skill-mount snapshot directories for live agents.
  const activeSessionIds = db
    .select({ id: agentSessionTable.id })
    .from(agentSessionTable)
    .all()
    .map((row) => row.id)
  for (const agentId of agentIds) {
    signal?.throwIfAborted()
    await sweepOrphanSkillMounts(agentsRoot, agentId, activeSessionIds, options).catch((error) => {
      logger.warn('Failed to sweep orphan skill mounts', { agentId, error })
    })
  }

  for (const dateEntry of await listEntries(workspacesRoot)) {
    if (!dateEntry.isDirectory()) continue
    const dateDir = path.resolve(workspacesRoot, dateEntry.name)
    const candidates = new Set<string>()
    for (const sessionEntry of await listEntries(dateDir)) {
      signal?.throwIfAborted()
      if (
        !sessionEntry.isDirectory() &&
        !WORKSPACE_STORAGE_SUFFIXES.some((suffix) => sessionEntry.name.endsWith(suffix))
      )
        continue
      const sessionDir = path.resolve(dateDir, sessionEntry.name)
      const suffix = WORKSPACE_STORAGE_SUFFIXES.find((suffix) => sessionDir.endsWith(suffix))
      const workspace = suffix ? sessionDir.slice(0, -suffix.length) : sessionDir
      if (!claimedWorkspaces.has(workspace)) candidates.add(workspace)
    }
    for (const workspace of candidates) {
      signal?.throwIfAborted()
      try {
        const artifacts = await reclaimWorkspace(workspace)
        removed.push(...artifacts)
        if (artifacts.length) workspaceDirs++
      } catch (error) {
        logger.warn('Workspace orphan cleanup retained for retry', { workspace, error })
      }
    }
    const release = application.get('AgentWorkspaceStorageService').reserveWorkspaceStorage([dateDir])
    if (typeof release === 'function') {
      try {
        await removeIfEmpty(dateDir, removed)
      } finally {
        release()
      }
    }
  }

  signal?.throwIfAborted()
  const { runtimeSessions, failedDrivers } = await reclaimRuntimeSessions(removed, options, signal)

  logger.info('agent-orphan-sweep', {
    event: 'agent-orphan-sweep',
    agentDirs,
    workspaceDirs,
    runtimeSessions,
    removedCount: removed.length,
    removed: removed.slice(0, MAX_LOGGED_REMOVED_PATHS),
    ...(removed.length > MAX_LOGGED_REMOVED_PATHS ? { removedTruncated: true } : {})
  })
  return { removed, failedDrivers }
}

/**
 * Hand each runtime its own reclamation, isolated: one runtime's failure must
 * not stop the others from reclaiming. The keep-set is read once, after every
 * purge transaction has committed.
 */
async function reclaimRuntimeSessions(
  removed: string[],
  options: OrphanSessionReclaimOptions,
  signal?: AbortSignal
): Promise<{ runtimeSessions: Record<string, number>; failedDrivers: string[] }> {
  const drivers = runtimeDriverRegistry.getAgentSessionDrivers().filter((driver) => driver.reclaimOrphanSessions)
  const piDurableDriver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')

  const runtimeService = application.isReady() ? application.get('AgentSessionRuntimeService') : undefined
  const keptResumeTokens = new Set([
    ...agentSessionContextService.listActiveNativeThreadIds(),
    ...(runtimeService?.listClaimedResumeTokens?.() ?? [])
  ])
  const runtimeSessions: Record<string, number> = {}
  const failedDrivers: string[] = []

  if (piDurableDriver?.reclaimDurableBackend) {
    for (const store of agentSessionContextService.reclaimableDurableStores()) {
      signal?.throwIfAborted()
      try {
        const paths = await piDurableDriver.reclaimDurableBackend(store.id)
        removed.push(...paths)
        runtimeSessions['pi-durable'] = (runtimeSessions['pi-durable'] ?? 0) + paths.length
      } catch (error) {
        logger.warn('Durable store autoGC failed — residue retried next sweep', { durableStoreId: store.id, error })
      }
    }
  }

  if (piDurableDriver?.compactDurableBackend) {
    for (const storeId of agentSessionContextService.listCompactionCandidateStoreIds()) {
      signal?.throwIfAborted()
      // A cached or synchronous compaction can resolve entirely in microtasks.
      await nextTurn()
      signal?.throwIfAborted()
      try {
        await piDurableDriver.compactDurableBackend(storeId)
      } catch (error) {
        logger.warn('Durable compaction deferred until next sweep', { storeId, error })
      }
    }
  }

  if (piDurableDriver?.reclaimOrphanDurableFiles) {
    try {
      const paths = await piDurableDriver.reclaimOrphanDurableFiles({
        freshnessGateMs: options.freshnessGateMs,
        now: options.now
      })
      removed.push(...paths)
      runtimeSessions['pi-durable'] = (runtimeSessions['pi-durable'] ?? 0) + paths.length
    } catch (error) {
      logger.warn('Orphan durable file sweep failed — residue retried next sweep', { error })
    }
  }

  for (const driver of drivers) {
    signal?.throwIfAborted()
    try {
      const result = await driver.reclaimOrphanSessions!(keptResumeTokens, options)
      removed.push(...result.removed)
      runtimeSessions[driver.type] = (runtimeSessions[driver.type] ?? 0) + result.removed.length
    } catch (error) {
      failedDrivers.push(driver.type)
      logger.warn('Runtime session reclaim failed — residue retried next sweep', { runtime: driver.type, error })
    }
  }

  return { runtimeSessions, failedDrivers }
}

export type ScopedAutoGcTarget = {
  readonly id: string
  readonly runtimeKind: AgentSessionContextRuntimeKind
  readonly durableStoreId: string | null
  readonly runtimeMeta: AgentSessionContextRuntimeMeta | null
  readonly nativeThreadId: string | null
}

/**
 * Reclaim storage owned by explicitly `reclaimable` DB-tracked contexts outside the send hot path.
 * Bypasses heuristic mtime freshness gates while strictly enforcing claim, recovery, and sidecar gates.
 */
export async function runScopedAutoGc(targets: readonly ScopedAutoGcTarget[]): Promise<string[]> {
  if (targets.length === 0 || hasPendingRestore()) return []
  const seenStores = new Set<string>()
  const seenTranscripts = new Set<string>()
  const removed: string[] = []

  const piDurableDriver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')
  const claudeDriver = runtimeDriverRegistry.getAgentSessionDriver('claude-code')

  for (const target of targets) {
    if (hasPendingRestore()) return removed
    if (target.runtimeKind === 'pi-durable' && target.durableStoreId) {
      if (seenStores.has(target.durableStoreId) || !piDurableDriver?.reclaimDurableBackend) continue
      seenStores.add(target.durableStoreId)
      try {
        removed.push(...(await piDurableDriver.reclaimDurableBackend(target.durableStoreId)))
      } catch (error) {
        logger.warn('Scoped Durable autoGC failed — retained for periodic sweep', {
          durableStoreId: target.durableStoreId,
          error
        })
      }
    } else if (target.runtimeKind === 'claude-code' && target.nativeThreadId) {
      const configDir = target.runtimeMeta?.configDir ?? null
      const key = `${configDir ?? 'default'}:${target.nativeThreadId}`
      if (seenTranscripts.has(key) || !claudeDriver?.reclaimTranscript) continue
      seenTranscripts.add(key)
      try {
        removed.push(...(await claudeDriver.reclaimTranscript(target.id, target.nativeThreadId, configDir)))
      } catch (error) {
        logger.warn('Scoped Claude autoGC failed — retained for periodic sweep', {
          contextId: target.id,
          nativeThreadId: target.nativeThreadId,
          error
        })
      }
    }
  }
  return removed
}

export function enqueueScopedAutoGc(targets: readonly ScopedAutoGcTarget[]): void {
  if (targets.length === 0 || hasPendingRestore()) return
  const snapshot = targets.map((t) => ({
    id: t.id,
    runtimeKind: t.runtimeKind,
    durableStoreId: t.durableStoreId,
    runtimeMeta: t.runtimeMeta,
    nativeThreadId: t.nativeThreadId
  }))
  queueMicrotask(() => {
    void runScopedAutoGc(snapshot).catch((error) => {
      logger.warn('Async scoped autoGC pass failed — residue retained for periodic sweep', { error })
    })
  })
}

export async function reclaimPurgedRuntimeSessions(purgedResumeTokens: ReadonlySet<string>): Promise<void> {
  if (purgedResumeTokens.size === 0) return

  let claimedResumeTokens: ReadonlySet<string>
  try {
    claimedResumeTokens = application.get('AgentSessionRuntimeService').listClaimedResumeTokens()
  } catch (error) {
    logger.warn('Could not read active runtime claims — purged session artifacts left for sweep', { error })
    return
  }
  const tokensToReclaim = new Set([...purgedResumeTokens].filter((token) => !claimedResumeTokens.has(token)))
  if (tokensToReclaim.size === 0) return

  const removed: string[] = []
  for (const driver of runtimeDriverRegistry.getAgentSessionDrivers()) {
    if (!driver.reclaimPurgedSessions) continue
    try {
      const result = await driver.reclaimPurgedSessions(tokensToReclaim)
      removed.push(...result.removed)
    } catch (error) {
      logger.warn('Purged runtime session reclaim failed — residue retried next sweep', { runtime: driver.type, error })
    }
  }
  logger.info('agent-purge-reclaim', { tokens: tokensToReclaim.size, removed })
}

async function reclaimAgentDirectory(
  agentsRoot: string,
  agentId: string,
  removed: string[],
  options: OrphanSessionReclaimOptions
): Promise<boolean> {
  const dirPath = path.resolve(agentsRoot, agentId)
  const mtimeMs = await newestMtimeMs(dirPath)
  if (mtimeMs === null || options.now - mtimeMs <= options.freshnessGateMs) return false
  try {
    await removeAgentDataDirectory(agentsRoot, agentId)
    removed.push(dirPath)
    return true
  } catch (error) {
    logger.warn('Failed to reclaim orphan agent directory — retried next sweep', { dirPath, error })
    return false
  }
}

/** Non-recursive on purpose: ENOTEMPTY is the guard if a session repopulated the date dir mid-sweep. */
async function removeIfEmpty(dateDir: string, removed: string[]): Promise<void> {
  try {
    await fs.rmdir(dateDir)
    removed.push(dateDir)
  } catch {
    // Still in use (ENOTEMPTY) or already gone — nothing to reclaim this run.
  }
}
