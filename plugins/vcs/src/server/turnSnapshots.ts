import { createHash } from 'node:crypto'
import path from 'node:path'

import { type CallOptions, PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { PluginCache, PluginCacheNamespace, ServerPluginLogger } from '@cherrystudio/plugin-sdk/server'
import type { AgentTurnAfterInput, AgentTurnBeforeInput } from '@cherrystudio/plugin-sdk/server/agent'

import type { VcsProvider } from '../contract'
import type { VcsTurnSnapshotsUpdatedPayload } from '../contract/events'
import { normalizeWorkspaceKeyPath } from './repo'
import type { CheckoutTracker, RepoEngineRegistry } from './repoEngine'
import { type VcsTurnSnapshotDto, type VcsTurnSnapshotIncompleteReason, VcsTurnSnapshotSchema } from './rpcContract'

const DEFAULT_SNAPSHOT_MAX_FILES = 10_000
/** Strictly below the host's 3s turn-before budget so baseline capture never finishes after tools start. */
const DEFAULT_BEFORE_SNAPSHOT_TIMEOUT_MS = 2_500
const DEFAULT_AFTER_SNAPSHOT_TIMEOUT_MS = 5_000
const MAX_STORED_TURNS_PER_WORKSPACE = 50

interface PendingTurnCapture {
  readonly turns: PluginCacheNamespace<VcsTurnSnapshotDto[]>
  readonly sessionId: string
  readonly assistantMessageId: string
  readonly workspacePath: string
  readonly checkoutKey: string
  readonly storageKey: string
  readonly startedAt: number
  readonly tracker?: CheckoutTracker
  readonly releaseTurnActive?: () => void
  beforeTreeOid?: string
  incompleteReason?: VcsTurnSnapshotIncompleteReason
}

function storageKeyForPath(normalizedPath: string): string {
  return 'workspace.' + createHash('sha256').update(normalizedPath).digest('hex').slice(0, 16)
}

function pendingKey(sessionId: string, assistantMessageId: string): string {
  return `${sessionId}:${assistantMessageId}`
}

function sortTurnsNewestFirst(turns: readonly VcsTurnSnapshotDto[]): VcsTurnSnapshotDto[] {
  return [...turns].sort((a, b) => b.completedAt - a.completedAt || b.turnNumber - a.turnNumber)
}

function classifyCaptureFailure(error: unknown, timedOut: boolean): VcsTurnSnapshotIncompleteReason {
  if (error instanceof PluginError) {
    if (error.code === PluginErrorCode.QUOTA_EXCEEDED) return 'baseline-skipped'
    if (error.code === PluginErrorCode.TIMEOUT) return 'baseline-timeout'
  }
  return timedOut ? 'baseline-timeout' : 'capture-failed'
}

async function awaitBounded(promise: Promise<void>, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted || timeoutMs <= 0) return false
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (completed: boolean) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      resolve(completed)
    }
    timer = setTimeout(() => finish(false), timeoutMs)
    if (signal) {
      onAbort = () => finish(false)
      signal.addEventListener('abort', onAbort, { once: true })
    }
    void promise.then(
      () => finish(true),
      () => finish(true)
    )
  })
}

export interface TurnSnapshotManager {
  onTurnBefore(input: AgentTurnBeforeInput, opts?: CallOptions): Promise<void>
  onTurnAfter(input: AgentTurnAfterInput, opts?: CallOptions): Promise<void>
  listTurns(
    workspacePath: string,
    opts?: { readonly sessionId?: string; readonly limit?: number }
  ): Promise<VcsTurnSnapshotDto[]>
}

/**
 * Captures shadow-index tree snapshots before and after each Agent turn in git
 * workspaces so users can inspect per-turn diffs (`最近一轮` / `轮次 >`).
 */
export function createTurnSnapshotManager(deps: {
  readonly provider: Pick<VcsProvider, 'detectRepository' | 'captureTreeSnapshot' | 'getDiffSummary'> & {
    readonly engines?: RepoEngineRegistry
  }
  readonly engines?: RepoEngineRegistry
  readonly cache: PluginCache
  readonly logger?: Pick<ServerPluginLogger, 'debug' | 'warn'>
  readonly onSnapshotSaved?: (payload: VcsTurnSnapshotsUpdatedPayload) => void
  readonly maxFiles?: number
  readonly beforeTimeoutMs?: number
  readonly afterTimeoutMs?: number
}): TurnSnapshotManager {
  const maxFiles = deps.maxFiles ?? DEFAULT_SNAPSHOT_MAX_FILES
  const beforeTimeoutMs = deps.beforeTimeoutMs ?? DEFAULT_BEFORE_SNAPSHOT_TIMEOUT_MS
  const afterTimeoutMs = deps.afterTimeoutMs ?? DEFAULT_AFTER_SNAPSHOT_TIMEOUT_MS
  const engines = deps.engines ?? deps.provider.engines

  const pending = new Map<string, PendingTurnCapture>()
  const activeCheckoutTurns = new Map<string, Set<string>>()
  const inFlightBefore = new Map<string, Promise<void>>()
  const inFlightAfterBySession = new Map<string, Promise<void>>()
  const lastAfterByCheckout = new Map<string, { readonly generationKey: string; readonly treeOid: string }>()
  const openTurns = (storageKey: string) =>
    deps.cache.namespace<VcsTurnSnapshotDto[]>(`turn-snapshots:${storageKey}`, { persist: true, maxEntries: 1 })
  function readTurnsByKey(storageKey: string, turns = openTurns(storageKey)): VcsTurnSnapshotDto[] {
    const raw =
      turns.get('a') ??
      turns.get('b') ??
      deps.cache.namespace<VcsTurnSnapshotDto[]>('turn-snapshots', { persist: true }).get(storageKey)
    if (!Array.isArray(raw)) return []
    return raw.flatMap((item) => {
      const parsed = VcsTurnSnapshotSchema.safeParse(item)
      return parsed.success ? [parsed.data] : []
    })
  }

  function removeActiveTurn(checkoutKey: string, key: string): void {
    const activeSet = activeCheckoutTurns.get(checkoutKey)
    if (!activeSet) return
    activeSet.delete(key)
    if (activeSet.size === 0) activeCheckoutTurns.delete(checkoutKey)
  }

  async function runTurnBefore(input: AgentTurnBeforeInput, opts?: CallOptions): Promise<void> {
    const workspacePath = input.workspacePath?.trim()
    if (!workspacePath) return

    const key = pendingKey(input.sessionId, input.assistantMessageId)
    const storageKey = storageKeyForPath(normalizeWorkspaceKeyPath(workspacePath))
    const turns = openTurns(storageKey)
    const startedAt = Date.now()
    const deadline = startedAt + beforeTimeoutMs
    const callerSignal = opts?.signal as AbortSignal | undefined

    // Wait for a previous turn's after-snapshot in the same session so queued turns stay strictly ordered.
    const prevSessionAfter = inFlightAfterBySession.get(input.sessionId)
    let timedOutWaitingPrev = false
    if (prevSessionAfter) {
      const finished = await awaitBounded(prevSessionAfter, deadline - Date.now(), callerSignal)
      if (!finished) timedOutWaitingPrev = true
    }

    const detectTimeout = new AbortController()
    const detectLeft = Math.max(1, deadline - Date.now())
    const detectTimer = setTimeout(() => detectTimeout.abort(), detectLeft)
    const detectSignal = callerSignal ? AbortSignal.any([callerSignal, detectTimeout.signal]) : detectTimeout.signal
    let repoRoot: string | null = null
    let tracker: CheckoutTracker | undefined
    let releaseTurnActive: (() => void) | undefined
    try {
      if (engines) {
        // Avoid `detectRepository()` remote enumeration (6+ wasted CLI spawns per turn).
        const resolved = await engines.resolve(workspacePath, detectSignal).catch(() => null)
        if (resolved) {
          repoRoot = resolved.repo.root
          tracker = resolved.engine.tracker(resolved.repo.root, resolved.repo.gitDir)
          releaseTurnActive = resolved.engine.scheduler.markTurnActive()
        }
      } else {
        const repo = await deps.provider.detectRepository(workspacePath, { signal: detectSignal }).catch(() => null)
        repoRoot = repo?.root ?? null
      }
    } finally {
      clearTimeout(detectTimer)
    }
    if (!repoRoot) return

    const checkoutKey = normalizeWorkspaceKeyPath(repoRoot)
    const entry: PendingTurnCapture = {
      turns,
      sessionId: input.sessionId,
      assistantMessageId: input.assistantMessageId,
      workspacePath,
      checkoutKey,
      storageKey,
      startedAt,
      tracker,
      releaseTurnActive
    }
    pending.set(key, entry)

    let activeSet = activeCheckoutTurns.get(checkoutKey)
    if (!activeSet) {
      activeSet = new Set()
      activeCheckoutTurns.set(checkoutKey, activeSet)
    }
    const otherActiveKeys = [...activeSet].filter((activeKey) => activeKey !== key)
    if (otherActiveKeys.length > 0) {
      entry.incompleteReason = 'concurrent-overlap'
      for (const otherKey of otherActiveKeys) {
        const other = pending.get(otherKey)
        if (other && !other.incompleteReason) {
          other.incompleteReason = 'concurrent-overlap'
        }
      }
    }
    activeSet.add(key)

    if (entry.incompleteReason) return
    if (input.timing === 'already-running') {
      entry.incompleteReason = 'baseline-skipped'
      return
    }
    if (timedOutWaitingPrev || callerSignal?.aborted || Date.now() >= deadline) {
      entry.incompleteReason = 'baseline-timeout'
      return
    }

    // Fast path: when a worktree watcher tracks dirty generation and nothing changed since the prior turn,
    // reuse its `afterTreeOid` with zero Git spawns.
    const priorAfter = lastAfterByCheckout.get(checkoutKey)
    if (priorAfter && tracker?.isWatchingWorktree && tracker.generationKey === priorAfter.generationKey) {
      entry.beforeTreeOid = priorAfter.treeOid
      return
    }

    const remainingMs = Math.max(1, deadline - Date.now())
    const captureTimeout = new AbortController()
    const captureTimer = setTimeout(() => captureTimeout.abort(), remainingMs)
    const captureSignal = callerSignal ? AbortSignal.any([callerSignal, captureTimeout.signal]) : captureTimeout.signal
    try {
      const snapshot = await deps.provider.captureTreeSnapshot(
        workspacePath,
        { maxFiles, timeoutMs: remainingMs },
        { signal: captureSignal }
      )
      if (captureTimeout.signal.aborted || Date.now() > deadline) {
        if (!entry.incompleteReason) entry.incompleteReason = 'baseline-timeout'
        return
      }
      entry.beforeTreeOid = snapshot.treeOid
    } catch (error) {
      if (!entry.incompleteReason) {
        entry.incompleteReason = classifyCaptureFailure(error, captureTimeout.signal.aborted)
      }
      deps.logger?.debug('Failed to capture before-turn tree snapshot', {
        sessionId: input.sessionId,
        assistantMessageId: input.assistantMessageId,
        reason: entry.incompleteReason,
        error: error instanceof Error ? error.message : String(error)
      })
    } finally {
      clearTimeout(captureTimer)
    }
  }

  async function captureChanges(captured: PendingTurnCapture, opts?: CallOptions) {
    const beforeTreeOid = captured.beforeTreeOid
    if (captured.incompleteReason || !beforeTreeOid) return
    const after = await deps.provider.captureTreeSnapshot(
      captured.workspacePath,
      { maxFiles, timeoutMs: afterTimeoutMs },
      opts
    )
    if (captured.incompleteReason) return
    if (captured.tracker) {
      lastAfterByCheckout.set(captured.checkoutKey, {
        generationKey: captured.tracker.generationKey,
        treeOid: after.treeOid
      })
    }
    const summary =
      beforeTreeOid === after.treeOid
        ? []
        : await deps.provider.getDiffSummary(
            captured.workspacePath,
            {
              kind: 'turn',
              assistantMessageId: captured.assistantMessageId,
              beforeTreeOid,
              afterTreeOid: after.treeOid
            },
            opts
          )
    return {
      beforeTreeOid,
      afterTreeOid: after.treeOid,
      fileCount: summary.length,
      additions: summary.reduce((total, file) => total + file.additions, 0),
      deletions: summary.reduce((total, file) => total + file.deletions, 0)
    }
  }

  async function runTurnAfter(input: AgentTurnAfterInput, opts?: CallOptions): Promise<void> {
    const key = pendingKey(input.sessionId, input.assistantMessageId)
    const pendingWork = inFlightBefore.get(key)
    if (pendingWork) await pendingWork

    const captured = pending.get(key)
    if (!captured) return

    try {
      const changes = await captureChanges(captured, opts).catch((error: unknown) => {
        captured.incompleteReason ??= classifyCaptureFailure(error, false)
        deps.logger?.warn('Failed to capture after-turn tree snapshot', {
          sessionId: input.sessionId,
          assistantMessageId: input.assistantMessageId,
          reason: captured.incompleteReason
        })
      })

      // Cache access is synchronous. Re-read after capture so concurrent completions keep each other's rows.
      const existing = readTurnsByKey(captured.storageKey, captured.turns)
      const sameSession = existing.filter((item) => item.sessionId === input.sessionId)
      const previous = sameSession.find((item) => item.assistantMessageId === input.assistantMessageId)
      const base = {
        turnNumber: previous?.turnNumber ?? sameSession.reduce((max, item) => Math.max(max, item.turnNumber), 0) + 1,
        sessionId: input.sessionId,
        assistantMessageId: input.assistantMessageId,
        status: input.status,
        startedAt: captured.startedAt,
        completedAt: Date.now()
      }
      const entry: VcsTurnSnapshotDto =
        changes && !captured.incompleteReason
          ? { ...base, completeness: 'complete', ...changes }
          : { ...base, completeness: 'incomplete', incompleteReason: captured.incompleteReason ?? 'capture-failed' }
      const updated = sortTurnsNewestFirst([entry, ...existing.filter((item) => item !== previous)])
      // A failed set invalidates its key. Write to the unused slot so only a successful save evicts the old one.
      const nextSlot = captured.turns.get('a') ? 'b' : 'a'
      if (!captured.turns.set(nextSlot, updated.slice(0, MAX_STORED_TURNS_PER_WORKSPACE))) return
      deps.onSnapshotSaved?.({
        sessionId: input.sessionId,
        workspacePath: captured.workspacePath,
        assistantMessageId: input.assistantMessageId
      })
    } catch (error) {
      deps.logger?.warn('Failed to persist turn snapshot', {
        sessionId: input.sessionId,
        assistantMessageId: input.assistantMessageId,
        error: error instanceof Error ? error.message : String(error)
      })
    } finally {
      captured.releaseTurnActive?.()
      pending.delete(key)
      removeActiveTurn(captured.checkoutKey, key)
    }
  }

  return {
    async onTurnBefore(input, opts) {
      const key = pendingKey(input.sessionId, input.assistantMessageId)
      const work = runTurnBefore(input, opts)
        .catch((error) => {
          deps.logger?.debug('Failed to prepare before-turn tree snapshot', {
            sessionId: input.sessionId,
            assistantMessageId: input.assistantMessageId,
            error: error instanceof Error ? error.message : String(error)
          })
        })
        .finally(() => {
          if (inFlightBefore.get(key) === work) inFlightBefore.delete(key)
        })
      inFlightBefore.set(key, work)
      await work
    },

    async onTurnAfter(input, opts) {
      const prev = inFlightAfterBySession.get(input.sessionId) ?? Promise.resolve()
      const work = prev
        .catch(() => undefined)
        .then(() => runTurnAfter(input, opts))
        .finally(() => {
          if (inFlightAfterBySession.get(input.sessionId) === work) {
            inFlightAfterBySession.delete(input.sessionId)
          }
        })
      inFlightAfterBySession.set(input.sessionId, work)
      await work
    },

    async listTurns(workspacePath, opts) {
      const normalized = normalizeWorkspaceKeyPath(workspacePath)
      const resolved = path.resolve(workspacePath)
      const primaryKey = storageKeyForPath(normalized)
      let stored = readTurnsByKey(primaryKey)
      if (stored.length === 0 && normalized !== resolved) {
        stored = readTurnsByKey(storageKeyForPath(resolved))
      }

      const sessionFilter = opts?.sessionId?.trim()
      const filtered = sessionFilter ? stored.filter((item) => item.sessionId === sessionFilter) : stored
      const limit = opts?.limit ?? MAX_STORED_TURNS_PER_WORKSPACE
      return sortTurnsNewestFirst(filtered).slice(0, limit)
    }
  }
}
