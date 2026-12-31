import { type FSWatcher, watch } from 'node:fs'
import path from 'node:path'

import { normalizeWorkspaceKeyPath } from './repo'

const DEFAULT_DEBOUNCE_MS = 250

export interface CheckoutMetadataWatcherOptions {
  readonly debounceMs?: number
  readonly watchFn?: typeof watch
  readonly onGitMetaChanged: (event: { readonly commonDir: string; readonly worktreeRoot?: string }) => void
}

function isTransientGitLock(filename: string | null): boolean {
  if (!filename) return false
  return filename.endsWith('.lock') || filename.startsWith('.#')
}

interface WatchedTarget {
  readonly watcher: FSWatcher
  readonly key: string
}

/**
 * Single-layer, non-recursive `.git` metadata watcher per checkout (`<worktreeGitDir>`)
 * and shared repository (`<commonDir>` + `<commonDir>/refs/heads`).
 *
 * Never opens recursive worktree watchers. Degrades gracefully on `EMFILE` or unsupported
 * filesystems without crashing plugin activation, and tears down cleanly on `dispose()`.
 */
export class CheckoutMetadataWatcher {
  private readonly watchers = new Map<string, WatchedTarget>()
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly activeMutations = new Map<string, number>()
  private readonly suppressedUntil = new Map<string, number>()
  private readonly watchFn: typeof watch
  private readonly debounceMs: number
  private degraded = false
  private disposed = false

  constructor(private readonly opts: CheckoutMetadataWatcherOptions) {
    this.watchFn = opts.watchFn ?? watch
    this.debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS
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
    const canonicalCommon = normalizeWorkspaceKeyPath(commonDir)
    const canonicalGitDir = normalizeWorkspaceKeyPath(worktreeGitDir)
    const canonicalRoot = normalizeWorkspaceKeyPath(worktreeRoot)

    const okCommon = this.attachDir(`common:${canonicalCommon}`, canonicalCommon, () =>
      this.schedule(canonicalCommon, undefined)
    )
    const refsHeads = path.join(canonicalCommon, 'refs', 'heads')
    this.attachDir(`refs:${canonicalCommon}`, refsHeads, () => this.schedule(canonicalCommon, undefined))

    let okCheckout = okCommon
    if (canonicalGitDir !== canonicalCommon) {
      okCheckout =
        this.attachDir(`wt:${canonicalGitDir}`, canonicalGitDir, () => this.schedule(canonicalCommon, canonicalRoot)) &&
        okCommon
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
    const until = Date.now() + durationMs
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
    return until !== undefined && Date.now() < until
  }

  unwatchCheckout(worktreeGitDir: string): void {
    const canonicalGitDir = normalizeWorkspaceKeyPath(worktreeGitDir)
    this.closeWatcher(`wt:${canonicalGitDir}`)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const timer of this.debounceTimers.values()) clearTimeout(timer)
    this.debounceTimers.clear()
    this.activeMutations.clear()
    this.suppressedUntil.clear()
    for (const target of this.watchers.values()) {
      try {
        target.watcher.close()
      } catch {
        // Ignore close errors during teardown.
      }
    }
    this.watchers.clear()
  }

  private attachDir(key: string, dirPath: string, onEvent: () => void): boolean {
    if (this.disposed) return false
    if (this.watchers.has(key)) return true
    try {
      const watcher = this.watchFn(dirPath, { persistent: false }, (_eventType, filename) => {
        if (this.disposed) return
        if (isTransientGitLock(filename)) return
        onEvent()
      })
      watcher.on('error', () => {
        this.degraded = true
        this.closeWatcher(key)
      })
      this.watchers.set(key, { watcher, key })
      return true
    } catch {
      this.degraded = true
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
