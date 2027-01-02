import { type FSWatcher, readFileSync, watch } from 'node:fs'
import path from 'node:path'

import { normalizeWorkspaceKeyPath } from './repo'

const DEFAULT_DEBOUNCE_MS = 250
const DEFAULT_RETRY_BACKOFF_MS = 30_000

export interface CheckoutMetadataWatcherOptions {
  readonly debounceMs?: number
  readonly retryBackoffMs?: number
  readonly now?: () => number
  readonly watchFn?: typeof watch
  readonly onGitMetaChanged: (event: { readonly commonDir: string; readonly worktreeRoot?: string }) => void
}

function isTransientGitLock(filename: string | null): boolean {
  if (!filename) return false
  return filename.endsWith('.lock') || filename.startsWith('.#')
}

function isWatcherLimitError(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null)?.code
  return code === 'EMFILE' || code === 'ENOSPC' || code === 'ENFILE'
}

/**
 * Resolves the parent directory of the checked-out branch's loose ref when the branch name
 * contains slashes (e.g. `feature/x` -> `<commonDir>/refs/heads/feature`), so single-layer
 * inotify watches on Linux still observe ref-only mutations like `git reset --soft HEAD~1`.
 */
function resolveNestedBranchRefParentDir(canonicalCommon: string, canonicalGitDir: string): string | null {
  try {
    const raw = readFileSync(path.join(canonicalGitDir, 'HEAD'), 'utf8').trim()
    if (!raw.startsWith('ref: refs/heads/')) return null
    const branchName = raw.slice('ref: refs/heads/'.length).trim()
    if (!branchName.includes('/')) return null
    const headsRoot = path.join(canonicalCommon, 'refs', 'heads')
    const parentDir = path.dirname(path.join(headsRoot, ...branchName.split('/')))
    const rel = path.relative(headsRoot, parentDir)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
    return parentDir
  } catch {
    return null
  }
}

interface WatchedTarget {
  readonly watcher: FSWatcher
  readonly key: string
  readonly commonDir: string
}

interface FailedTarget {
  readonly retryAt: number
  readonly commonDir: string
}

/**
 * Single-layer, non-recursive `.git` metadata watcher per checkout (`<worktreeGitDir>`)
 * and shared repository (`<commonDir>`, `<commonDir>/refs/heads`, plus the current nested
 * slash-branch ref parent directory when checked out on a hierarchical branch).
 *
 * Never opens recursive worktree watchers. Degrades gracefully on `EMFILE`/`ENOSPC` with
 * bounded retry backoff without crashing plugin activation, releases handles and failure
 * records when owning engines are evicted, and tears down cleanly on `dispose()`.
 */
export class CheckoutMetadataWatcher {
  private readonly watchers = new Map<string, WatchedTarget>()
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly activeMutations = new Map<string, number>()
  private readonly suppressedUntil = new Map<string, number>()
  private readonly failedRetryAfter = new Map<string, FailedTarget>()
  private readonly watchFn: typeof watch
  private readonly debounceMs: number
  private readonly retryBackoffMs: number
  private readonly now: () => number
  private globalRetryAfter = 0
  private degraded = false
  private disposed = false

  constructor(private readonly opts: CheckoutMetadataWatcherOptions) {
    this.watchFn = opts.watchFn ?? watch
    this.debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS
    this.retryBackoffMs = opts.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS
    this.now = opts.now ?? (() => Date.now())
  }

  get activeWatcherCount(): number {
    return this.watchers.size
  }

  get pendingTimerCount(): number {
    return this.debounceTimers.size
  }

  get isDegraded(): boolean {
    return this.degraded
  }

  /** Attaches single-layer metadata watches for a checkout. Returns true when watches are active. */
  watchCheckout(commonDir: string, worktreeGitDir: string, worktreeRoot: string): boolean {
    if (this.disposed) return false
    const currentTime = this.now()
    if (currentTime < this.globalRetryAfter) {
      return false
    }
    this.pruneExpiredFailures(currentTime)

    const canonicalCommon = normalizeWorkspaceKeyPath(commonDir)
    const canonicalGitDir = normalizeWorkspaceKeyPath(worktreeGitDir)
    const canonicalRoot = normalizeWorkspaceKeyPath(worktreeRoot)

    const okCommon = this.attachDir(`common:${canonicalCommon}`, canonicalCommon, canonicalCommon, () => {
      this.syncNestedBranchRefDir(canonicalCommon, canonicalCommon)
      this.schedule(canonicalCommon, undefined)
    })
    if (!okCommon && this.now() < this.globalRetryAfter) return false

    const refsHeads = path.join(canonicalCommon, 'refs', 'heads')
    this.attachDir(`refs:${canonicalCommon}`, refsHeads, canonicalCommon, () =>
      this.schedule(canonicalCommon, undefined)
    )

    this.syncNestedBranchRefDir(canonicalCommon, canonicalGitDir)

    let okCheckout = okCommon
    if (canonicalGitDir !== canonicalCommon) {
      okCheckout =
        this.attachDir(`wt:${canonicalGitDir}`, canonicalGitDir, canonicalCommon, () => {
          this.syncNestedBranchRefDir(canonicalCommon, canonicalGitDir)
          this.schedule(canonicalCommon, canonicalRoot)
        }) && okCommon
    }

    const nowAfter = this.now()
    this.pruneExpiredFailures(nowAfter)
    if (okCheckout && this.failedRetryAfter.size === 0 && nowAfter >= this.globalRetryAfter) {
      this.degraded = false
    }
    return okCheckout && !this.degraded
  }

  /**
   * Marks an internal Cherry Git mutation in progress on `commonDir`, suppressing watcher
   * echoes for the entire mutation duration plus a trailing settle window after completion.
   */
  beginMutation(commonDir: string, trailingMs: number = Math.max(600, this.debounceMs * 3)): () => void {
    const canonicalCommon = normalizeWorkspaceKeyPath(commonDir)
    this.activeMutations.set(canonicalCommon, (this.activeMutations.get(canonicalCommon) ?? 0) + 1)
    this.clearTimersForRepo(canonicalCommon)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = Math.max(0, (this.activeMutations.get(canonicalCommon) ?? 1) - 1)
      if (next === 0) this.activeMutations.delete(canonicalCommon)
      else this.activeMutations.set(canonicalCommon, next)
      this.suppress(canonicalCommon, trailingMs)
    }
  }

  /**
   * Suppresses watcher echoes caused by Cherry's own Git mutations on `commonDir`
   * so internal invalidations do not fire a duplicate change event ~250ms later.
   */
  suppress(commonDir: string, durationMs: number = Math.max(600, this.debounceMs * 3)): void {
    if (this.disposed) return
    const canonicalCommon = normalizeWorkspaceKeyPath(commonDir)
    const until = this.now() + durationMs
    const prev = this.suppressedUntil.get(canonicalCommon) ?? 0
    this.suppressedUntil.set(canonicalCommon, Math.max(prev, until))
    this.clearTimersForRepo(canonicalCommon)
  }

  private clearTimersForRepo(canonicalCommon: string): void {
    for (const [timerKey, timer] of this.debounceTimers) {
      if (timerKey === canonicalCommon || timerKey.startsWith(`${canonicalCommon}\0`)) {
        clearTimeout(timer)
        this.debounceTimers.delete(timerKey)
      }
    }
  }

  private isSuppressed(canonicalCommon: string): boolean {
    if ((this.activeMutations.get(canonicalCommon) ?? 0) > 0) return true
    const until = this.suppressedUntil.get(canonicalCommon)
    return until !== undefined && this.now() < until
  }

  private pruneExpiredFailures(currentTime: number): void {
    for (const [key, failure] of this.failedRetryAfter) {
      if (currentTime >= failure.retryAt) {
        this.failedRetryAfter.delete(key)
      }
    }
  }

  private syncNestedBranchRefDir(canonicalCommon: string, canonicalGitDir: string): void {
    if (this.disposed || this.now() < this.globalRetryAfter) return
    const nestedDir = resolveNestedBranchRefParentDir(canonicalCommon, canonicalGitDir)
    if (!nestedDir) return
    const normalizedNested = normalizeWorkspaceKeyPath(nestedDir)
    this.attachDir(`refdir:${normalizedNested}`, nestedDir, canonicalCommon, () =>
      this.schedule(canonicalCommon, undefined)
    )
  }

  unwatchCheckout(worktreeGitDir: string): void {
    const canonicalGitDir = normalizeWorkspaceKeyPath(worktreeGitDir)
    this.closeWatcher(`wt:${canonicalGitDir}`)
    this.failedRetryAfter.delete(`wt:${canonicalGitDir}`)
  }

  /** Releases every watcher handle, timer, and failure state owned by `commonDir` (called on engine eviction). */
  unwatchRepo(commonDir: string): void {
    const canonicalCommon = normalizeWorkspaceKeyPath(commonDir)
    this.clearTimersForRepo(canonicalCommon)
    this.activeMutations.delete(canonicalCommon)
    this.suppressedUntil.delete(canonicalCommon)
    for (const [key, target] of this.watchers) {
      if (target.commonDir === canonicalCommon) {
        this.closeWatcher(key)
      }
    }
    for (const [key, failure] of this.failedRetryAfter) {
      if (failure.commonDir === canonicalCommon) {
        this.failedRetryAfter.delete(key)
      }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const timer of this.debounceTimers.values()) clearTimeout(timer)
    this.debounceTimers.clear()
    this.activeMutations.clear()
    this.suppressedUntil.clear()
    this.failedRetryAfter.clear()
    for (const target of this.watchers.values()) {
      try {
        target.watcher.close()
      } catch {
        // Ignore close errors during teardown.
      }
    }
    this.watchers.clear()
  }

  private recordFailure(key: string, commonDir: string, error: unknown): void {
    this.degraded = true
    const retryAt = this.now() + this.retryBackoffMs
    this.failedRetryAfter.set(key, { retryAt, commonDir })
    if (isWatcherLimitError(error)) {
      this.globalRetryAfter = Math.max(this.globalRetryAfter, retryAt)
    }
  }

  private attachDir(key: string, dirPath: string, commonDir: string, onEvent: () => void): boolean {
    if (this.disposed) return false
    if (this.watchers.has(key)) return true
    const currentTime = this.now()
    if (currentTime < this.globalRetryAfter) return false
    const targetFailure = this.failedRetryAfter.get(key)
    if (targetFailure !== undefined && currentTime < targetFailure.retryAt) return false

    try {
      const watcher = this.watchFn(dirPath, { persistent: false }, (_eventType, filename) => {
        if (this.disposed) return
        if (isTransientGitLock(filename)) return
        onEvent()
      })
      watcher.on('error', (error) => {
        this.recordFailure(key, commonDir, error)
        this.closeWatcher(key)
      })
      this.failedRetryAfter.delete(key)
      this.watchers.set(key, { watcher, key, commonDir })
      return true
    } catch (error) {
      this.recordFailure(key, commonDir, error)
      return false
    }
  }

  private closeWatcher(key: string): void {
    const existing = this.watchers.get(key)
    if (!existing) return
    this.watchers.delete(key)
    try {
      existing.watcher.close()
    } catch {
      // Ignore close errors on already-closed handles.
    }
  }

  private schedule(commonDir: string, worktreeRoot?: string): void {
    if (this.disposed || this.isSuppressed(commonDir)) return
    const timerKey = worktreeRoot ? `${commonDir}\0${worktreeRoot}` : commonDir
    const existing = this.debounceTimers.get(timerKey)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.debounceTimers.delete(timerKey)
      if (this.disposed || this.isSuppressed(commonDir)) return
      this.opts.onGitMetaChanged({ commonDir, worktreeRoot })
    }, this.debounceMs)
    timer.unref?.()
    this.debounceTimers.set(timerKey, timer)
  }
}
