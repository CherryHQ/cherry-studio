import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'

import type { ServerPluginLogger } from '@cherrystudio/plugin-sdk/server'

import { type Git, GitCommandError } from './git'
import type { GitRepo } from './repo'
import { type RepoEngine, type RepoEngineRegistry } from './repoEngine'

export type GitAutoIndexMaintenanceMode = 'derived-indexes' | 'incremental-repack' | 'off'

export interface RepoHealthThresholds {
  readonly midxPackThreshold: number
  readonly repackPackThreshold: number
  readonly commitGraphStaleMs: number
}

export const DEFAULT_REPO_HEALTH_THRESHOLDS: RepoHealthThresholds = {
  midxPackThreshold: 32,
  repackPackThreshold: 200,
  commitGraphStaleMs: 24 * 60 * 60 * 1000
}

const DEFAULT_MIN_PROBE_INTERVAL_MS = 60 * 60 * 1000
const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000
const MAINTENANCE_TIMEOUT_MS = 120_000

export interface RepoHealthReport {
  readonly commonDir: string
  readonly packCount: number
  readonly hasMidx: boolean
  readonly midxStale: boolean
  readonly hasCommitGraph: boolean
  readonly commitGraphStale: boolean
  readonly needsMidx: boolean
  readonly needsCommitGraph: boolean
  readonly needsIncrementalRepack: boolean
}

export type MaintenanceOutcome =
  | {
      readonly ran: false
      readonly reason: 'disabled' | 'cooldown' | 'throttled' | 'in-flight' | 'busy' | 'healthy'
      readonly report?: RepoHealthReport
      readonly skippedTasks?: readonly string[]
    }
  | {
      readonly ran: true
      readonly tasks: readonly string[]
      readonly report: RepoHealthReport
      readonly skippedTasks?: readonly string[]
    }
  | { readonly ran: false; readonly reason: 'failed'; readonly error: string; readonly report: RepoHealthReport }

/**
 * Inspects `<commonDir>/objects` health using pure Node `fs` calls with zero Git subprocesses.
 */
export async function probeRepoHealth(
  commonDir: string,
  thresholds: Partial<RepoHealthThresholds> = {},
  now: number = Date.now()
): Promise<RepoHealthReport> {
  const cfg: RepoHealthThresholds = { ...DEFAULT_REPO_HEALTH_THRESHOLDS, ...thresholds }
  const packDir = path.join(commonDir, 'objects', 'pack')
  const infoDir = path.join(commonDir, 'objects', 'info')

  let packCount = 0
  let latestPackMtimeMs = 0
  let hasMidx = false
  let midxMtimeMs = 0

  try {
    const entries = await readdir(packDir)
    const packFiles = entries.filter((name) => name.endsWith('.pack'))
    packCount = packFiles.length
    hasMidx = entries.includes('multi-pack-index')

    if (hasMidx) {
      const midxStat = await stat(path.join(packDir, 'multi-pack-index')).catch(() => null)
      midxMtimeMs = midxStat?.mtimeMs ?? 0
      if (packCount > 0) {
        const packDirStat = await stat(packDir).catch(() => null)
        latestPackMtimeMs = packDirStat?.mtimeMs ?? 0
      }
    }
  } catch {
    // Missing or unreadable pack dir means no packs to index yet.
  }

  let hasCommitGraph = false
  let commitGraphMtimeMs = 0
  for (const candidate of [
    path.join(infoDir, 'commit-graphs', 'commit-graph-chain'),
    path.join(infoDir, 'commit-graph')
  ]) {
    const info = await stat(candidate).catch(() => null)
    if (info?.isFile()) {
      hasCommitGraph = true
      commitGraphMtimeMs = Math.max(commitGraphMtimeMs, info.mtimeMs)
    }
  }

  const midxStale = hasMidx && latestPackMtimeMs > midxMtimeMs + 1_000
  const commitGraphStale = hasCommitGraph && now - commitGraphMtimeMs >= cfg.commitGraphStaleMs
  const needsMidx = packCount >= cfg.midxPackThreshold && (!hasMidx || midxStale)
  const needsCommitGraph = !hasCommitGraph || commitGraphStale
  const needsIncrementalRepack = packCount >= cfg.repackPackThreshold

  return {
    commonDir,
    packCount,
    hasMidx,
    midxStale,
    hasCommitGraph,
    commitGraphStale,
    needsMidx,
    needsCommitGraph,
    needsIncrementalRepack
  }
}

interface RepoMaintenanceState {
  lastProbeAt: number
  cooldownUntil: number
  inFlight: boolean
  /** Pending degraded report deferred while the repository was busy; retried at next idle window without re-probing. */
  pendingReport: RepoHealthReport | null
}

export interface RepoHealthAndMaintenanceOptions {
  readonly getMode?: () => Promise<GitAutoIndexMaintenanceMode>
  readonly logger?: Pick<ServerPluginLogger, 'debug' | 'warn'>
  readonly thresholds?: Partial<RepoHealthThresholds>
  readonly minProbeIntervalMs?: number
  readonly cooldownMs?: number
  readonly idleDelayMs?: number
  readonly now?: () => number
}

/**
 * Performs non-destructive derived-index maintenance (`multi-pack-index`, `commit-graph`)
 * and policy-gated `incremental-repack` per canonical `commonDir` while idle.
 * Never executes destructive object pruning (`git gc --prune=now`) or modifies `~/.gitconfig`.
 */
export class RepoHealthAndMaintenance {
  private readonly states = new Map<string, RepoMaintenanceState>()
  private readonly pendingTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly controller = new AbortController()
  private readonly minProbeIntervalMs: number
  private readonly cooldownMs: number
  private readonly idleDelayMs: number
  private readonly now: () => number
  private disposed = false

  constructor(
    private readonly git: Git,
    private readonly engines: RepoEngineRegistry,
    private readonly opts: RepoHealthAndMaintenanceOptions = {}
  ) {
    this.minProbeIntervalMs = opts.minProbeIntervalMs ?? DEFAULT_MIN_PROBE_INTERVAL_MS
    this.cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS
    this.idleDelayMs = opts.idleDelayMs ?? 1_500
    this.now = opts.now ?? (() => Date.now())
  }

  /** Schedules an idle background health check for `repo` (coalesced per `commonDir`). */
  schedule(repo: GitRepo, engine: RepoEngine): void {
    if (this.disposed) return
    const key = engine.commonDir
    if (this.pendingTimers.has(key)) return
    const timer = setTimeout(() => {
      this.pendingTimers.delete(key)
      if (this.disposed || engine.isDisposed) return
      void this.runIfNeeded(repo, engine, { signal: this.controller.signal }).catch(() => {})
    }, this.idleDelayMs)
    timer.unref?.()
    this.pendingTimers.set(key, timer)
  }

  async runIfNeeded(
    repo: GitRepo,
    engine: RepoEngine,
    opts?: {
      readonly force?: boolean
      readonly modeOverride?: GitAutoIndexMaintenanceMode
      readonly signal?: AbortSignal
    }
  ): Promise<MaintenanceOutcome> {
    if (this.disposed || engine.isDisposed) {
      return { ran: false, reason: 'disabled' }
    }
    const mode =
      opts?.modeOverride ?? (await this.opts.getMode?.().catch(() => 'derived-indexes' as const)) ?? 'derived-indexes'
    if (mode === 'off') {
      return { ran: false, reason: 'disabled' }
    }

    const key = engine.commonDir
    let state = this.states.get(key)
    if (!state) {
      state = { lastProbeAt: 0, cooldownUntil: 0, inFlight: false, pendingReport: null }
      this.states.set(key, state)
    }

    const currentTime = this.now()
    if (state.inFlight) return { ran: false, reason: 'in-flight' }
    if (!opts?.force && currentTime < state.cooldownUntil) return { ran: false, reason: 'cooldown' }

    const withinProbeWindow =
      !opts?.force && state.lastProbeAt > 0 && currentTime - state.lastProbeAt < this.minProbeIntervalMs
    if (withinProbeWindow && !state.pendingReport) {
      return { ran: false, reason: 'throttled' }
    }

    const report =
      withinProbeWindow && state.pendingReport
        ? state.pendingReport
        : await probeRepoHealth(engine.commonDir, this.opts.thresholds, currentTime)
    if (!withinProbeWindow) {
      state.lastProbeAt = currentTime
    }

    const wantsRepack = mode === 'incremental-repack' && report.needsIncrementalRepack
    const wantsMidx = report.needsMidx
    const wantsCommitGraph = report.needsCommitGraph

    // Fast path: healthy repositories return immediately with zero Git subprocesses (no `git --version`).
    if (!wantsRepack && !wantsMidx && !wantsCommitGraph) {
      state.pendingReport = null
      return { ran: false, reason: 'healthy', report }
    }

    if (!engine.scheduler.isIdle) {
      state.pendingReport = report
      return { ran: false, reason: 'busy', report }
    }

    const signal = opts?.signal ? AbortSignal.any([this.controller.signal, opts.signal]) : this.controller.signal
    const capabilities = await this.engines.getGitCapabilities(signal)
    const gte = (maj: number, min: number) =>
      capabilities.major > maj || (capabilities.major === maj && capabilities.minor >= min)
    // `maintenance --task=incremental-repack` arrived in Git 2.30; `--task=pack-refs` arrived in Git 2.31.
    const supportsIncrementalRepackTask = gte(2, 30)
    const supportsPackRefsTask = gte(2, 31)
    const canRunLevel2Repack = supportsIncrementalRepackTask || capabilities.supportsRepackGeometricMidx
    const shouldRunRepack = wantsRepack && canRunLevel2Repack
    const skippedTasks: string[] = []
    if (wantsRepack && !canRunLevel2Repack) {
      skippedTasks.push('incremental-repack:unsupported')
    }
    const shouldRunMidx = !shouldRunRepack && wantsMidx && capabilities.supportsMidx
    const shouldRunCommitGraph = wantsCommitGraph

    if (!shouldRunRepack && !shouldRunMidx && !shouldRunCommitGraph) {
      state.pendingReport = null
      return {
        ran: false,
        reason: 'healthy',
        report,
        ...(skippedTasks.length > 0 ? { skippedTasks } : {})
      }
    }

    state.inFlight = true
    const executedTasks: string[] = []

    try {
      const outcome = await engine.scheduler.runWrite(async (runSignal) => {
        // Re-check active turn count inside the serialized write boundary before touching object indexes.
        if (engine.scheduler.activeTurnCount > 0) {
          return 'busy' as const
        }

        const runOpts = { cwd: repo.root, signal: runSignal, timeoutMs: MAINTENANCE_TIMEOUT_MS, skipHooks: true }

        if (shouldRunCommitGraph) {
          await this.git.run(['-c', 'gc.auto=0', 'commit-graph', 'write', '--reachable', '--changed-paths'], runOpts)
          executedTasks.push('commit-graph')
        }

        if (shouldRunRepack) {
          if (supportsIncrementalRepackTask) {
            await this.git.run(['-c', 'gc.auto=0', 'maintenance', 'run', '--task=incremental-repack'], runOpts)
            if (supportsPackRefsTask) {
              await this.git.run(['-c', 'gc.auto=0', 'maintenance', 'run', '--task=pack-refs'], runOpts)
            } else {
              await this.git.run(['-c', 'gc.auto=0', 'pack-refs', '--all'], runOpts)
            }
            executedTasks.push('incremental-repack', 'pack-refs')
          } else if (capabilities.supportsRepackGeometricMidx) {
            // Non-destructive geometric repack without pruning unreferenced objects (Git >= 2.34).
            await this.git.run(['-c', 'gc.auto=0', 'repack', '--geometric=2', '--write-midx'], runOpts)
            await this.git.run(['-c', 'gc.auto=0', 'pack-refs', '--all'], runOpts)
            executedTasks.push('repack-geometric', 'pack-refs')
          }
        } else if (shouldRunMidx) {
          await this.git.run(['-c', 'gc.auto=0', 'multi-pack-index', 'write'], runOpts)
          executedTasks.push('multi-pack-index')
        }

        return 'done' as const
      }, signal)

      if (outcome === 'busy') {
        state.pendingReport = report
        return { ran: false, reason: 'busy', report }
      }
      state.pendingReport = null
      return executedTasks.length > 0
        ? {
            ran: true,
            tasks: executedTasks,
            report,
            ...(skippedTasks.length > 0 ? { skippedTasks } : {})
          }
        : {
            ran: false,
            reason: 'healthy',
            report,
            ...(skippedTasks.length > 0 ? { skippedTasks } : {})
          }
    } catch (error) {
      state.pendingReport = null
      state.cooldownUntil = this.now() + this.cooldownMs
      const message = error instanceof GitCommandError ? error.stderr || error.message : String(error)
      this.opts.logger?.debug('Deferred repository index maintenance after failure', {
        commonDir: engine.commonDir,
        tasks: executedTasks,
        error: message
      })
      return { ran: false, reason: 'failed', error: message, report }
    } finally {
      state.inFlight = false
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.controller.abort()
    for (const timer of this.pendingTimers.values()) clearTimeout(timer)
    this.pendingTimers.clear()
    this.states.clear()
  }
}

/**
 * Enables index-level acceleration (`index.version=4`, `untrackedCache`) strictly inside
 * a newly created Cherry-managed worktree without enabling `core.fsmonitor` daemons or
 * mutating shared repository or global Git configs.
 */
export async function configureManagedWorktreeIndex(
  git: Git,
  worktreePath: string,
  signal?: AbortSignal
): Promise<void> {
  await git
    .run(['update-index', '--index-version', '4', '--untracked-cache'], {
      cwd: worktreePath,
      signal,
      timeoutMs: 15_000
    })
    .catch(() => {})

  // Only write `--worktree` config when the repository already opted into `extensions.worktreeConfig`.
  const hasWorktreeConfig = await git
    .run(['config', '--local', '--bool', '--get', 'extensions.worktreeConfig'], { cwd: worktreePath, signal })
    .then((out) => out.trim() === 'true')
    .catch(() => false)

  if (hasWorktreeConfig) {
    await git
      .run(['config', '--worktree', 'core.untrackedCache', 'true'], { cwd: worktreePath, signal })
      .catch(() => {})
    await git.run(['config', '--worktree', 'index.version', '4'], { cwd: worktreePath, signal }).catch(() => {})
  }
}
