/** Directory membership projection maintained from a bounded initial scan and gated filesystem observation. */

import { readdir as nodeReaddir, stat as nodeStat } from 'node:fs/promises'
import path from 'node:path'

import { loggerService } from '@logger'
import { type Disposable, Emitter } from '@main/core/lifecycle'
import type { AbsoluteFilePath } from '@shared/types/file'
import {
  DIRECTORY_TREE_DEFAULT_MAX_DEPTH,
  DIRECTORY_TREE_DEFAULT_MAX_ENTRIES,
  DIRECTORY_TREE_HARD_MAX_DEPTH,
  DIRECTORY_TREE_HARD_MAX_ENTRIES,
  DIRECTORY_TREE_WATCH_MAX_DIRS,
  type DirectoryTreeCoverage,
  type DirectoryTreeOptions,
  isFilesystemRootPath,
  type SerializedTreeNode,
  TreeDir,
  TreeDirRoot,
  TreeFile,
  type TreeMutationEvent,
  type TreeNode,
  type TreeNodeStats
} from '@shared/utils/file'

import type { FileObservationService } from '../observation/FileObservationService'
import type { ObservationEvent, ObservationLease } from '../observation/WatchScope'
import type { CreateDirectoryWatcherOptions } from '../watcher'
import { type GitignorePredicate, loadGitignorePredicate } from './gitignore'
import { listDirectory as searchListDirectory, mapWithConcurrency } from './search'

const logger = loggerService.withContext('file/tree/builder')

const STAT_CONCURRENCY = 8
const WATCHER_READY_TIMEOUT_MS = 5_000
// On macOS, chokidar's `ready` fires slightly before FSEvents finishes kernel arming.
const DARWIN_WATCHER_SETTLE_MS = 200

interface ResolvedTreeOptions {
  readonly extensions: ReadonlySet<string> | null // null = allow all
  readonly respectGitignore: boolean
  readonly includeHidden: boolean
  readonly withStats: boolean
  readonly maxDepth: number
  readonly maxEntries: number
  readonly watch: boolean
  readonly watchMissingRoot: boolean
}

function resolveOptions(options: DirectoryTreeOptions | undefined): ResolvedTreeOptions {
  const exts = options?.extensions?.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`)) ?? []
  const rawDepth = options?.maxDepth ?? DIRECTORY_TREE_DEFAULT_MAX_DEPTH
  const maxDepth = Math.min(Math.max(1, rawDepth), DIRECTORY_TREE_HARD_MAX_DEPTH)
  const rawEntries = options?.maxEntries ?? DIRECTORY_TREE_DEFAULT_MAX_ENTRIES
  const maxEntries = Math.min(Math.max(1, rawEntries), DIRECTORY_TREE_HARD_MAX_ENTRIES)
  return {
    extensions: exts.length > 0 ? new Set(exts) : null,
    respectGitignore: options?.respectGitignore ?? true,
    includeHidden: options?.includeHidden ?? false,
    withStats: options?.withStats ?? false,
    maxDepth,
    maxEntries,
    watch: options?.watch ?? true,
    watchMissingRoot: options?.watchMissingRoot ?? false
  }
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/')
}

function extOf(filename: string): string {
  const dot = filename.lastIndexOf('.')
  return dot < 0 ? '' : filename.slice(dot).toLowerCase()
}

/** True if the file basename's extension is permitted by `options.extensions`. */
function passesExtensionFilter(filePath: string, options: ResolvedTreeOptions): boolean {
  if (!options.extensions) return true
  const base = path.basename(filePath)
  return options.extensions.has(extOf(base))
}

function statsToFields(s: { mtimeMs: number; birthtimeMs: number }): TreeNodeStats {
  // Some filesystems (ext4 < kernel 4.11, FAT, certain NFS) don't track birthtime;
  // mtimeMs is a safe fallback so consumers can sort consistently.
  const birth = s.birthtimeMs > 0 ? s.birthtimeMs : s.mtimeMs
  return { mtime: s.mtimeMs, birthtime: birth }
}

async function statQuiet(absPath: string): Promise<TreeNodeStats | undefined> {
  try {
    const s = await nodeStat(absPath)
    return statsToFields(s)
  } catch {
    return undefined
  }
}

async function statEntryKind(absPath: string): Promise<{ isDir: boolean; stats: TreeNodeStats } | null> {
  try {
    const s = await nodeStat(absPath)
    if (!s.isDirectory() && !s.isFile()) return null
    return { isDir: s.isDirectory(), stats: statsToFields(s) }
  } catch {
    return null
  }
}

async function findNearestExistingDirectory(absPath: string): Promise<string> {
  let candidate = normalizePath(path.posix.dirname(absPath))
  while (true) {
    try {
      const stats = await nodeStat(candidate)
      if (stats.isDirectory()) return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }

    const parent = normalizePath(path.posix.dirname(candidate))
    if (parent === candidate) {
      throw new Error(`No existing directory found above ${absPath}`)
    }
    candidate = parent
  }
}

interface ScannedEntry {
  readonly path: string
  readonly isDir: boolean
  readonly stats: TreeNodeStats | undefined
}

export interface DirectoryTreeBuilder extends Disposable {
  readonly root: TreeDirRoot
  readonly isDisposed: boolean
  readonly truncated: boolean
  readonly coverage: DirectoryTreeCoverage
  readonly onMutation: (listener: (e: TreeMutationEvent) => void) => Disposable
  /** O(1) lookup of any node by its absolute path. */
  getNode(absPath: string): TreeNode | null
  /** Snapshot the entire tree as a serializable DTO. */
  snapshot(): SerializedTreeNode
  /**
   * Apply a rename explicitly (caller already performed the FS rename).
   * A successful visible rename moves the same node to `newPath` and
   * emits exactly one `renamed`.
   */
  rename(oldPath: string, newPath: string): boolean
  /**
   * Synchronous dispose — fires the watcher's `close()` as a dangling
   * promise. Suitable for grace-timer fires and other paths where the
   * caller doesn't need to wait for OS-level FD release.
   */
  dispose(): void
  /**
   * Async dispose — same teardown sequence as `dispose()` but awaits
   * `watcher.disposeAsync()` so the caller can be sure FDs are released before
   * proceeding.
   */
  disposeAsync(): Promise<void>
}

class DirectoryTreeBuilderImpl implements DirectoryTreeBuilder {
  public root: TreeDirRoot
  private readonly map = new Map<string, TreeNode>()
  private readonly emitter = new Emitter<TreeMutationEvent>()
  public readonly onMutation = this.emitter.event
  private readonly abortController = new AbortController()
  private watcher: ObservationLease | null = null
  private watcherClosePromise: Promise<void> | null = null
  private readonly options: ResolvedTreeOptions
  private readonly rootPath: string
  private watcherRootPath: string
  private ignorePredicate: GitignorePredicate | null = null
  private disposed = false
  private initialEvents: ObservationEvent[] | null = []
  private rootMissingAtInit = false
  private dirCount = 0
  private _truncated = false
  private _coverage: DirectoryTreeCoverage = 'static'
  private readonly pendingAdds = new Map<string, symbol>()

  constructor(
    rootPath: string,
    options: ResolvedTreeOptions,
    private readonly observations: Pick<FileObservationService, 'acquire'>
  ) {
    this.rootPath = normalizePath(rootPath)
    this.watcherRootPath = this.rootPath
    this.options = options
    this.root = new TreeDirRoot(this.rootPath)
    this.map.set(this.rootPath, this.root)
  }

  get truncated(): boolean {
    return this._truncated
  }

  get coverage(): DirectoryTreeCoverage {
    return this._coverage
  }

  private shouldIgnorePath(absPath: string): boolean {
    const normalized = normalizePath(absPath)
    const relativePath = path.posix.relative(this.rootPath, normalized)
    const isDescendant = relativePath !== '..' && !relativePath.startsWith('../')
    if (
      !this.options.includeHidden &&
      isDescendant &&
      relativePath.split('/').some((segment) => segment.startsWith('.'))
    ) {
      return true
    }
    return this.ignorePredicate?.(normalized) ?? false
  }

  private get rootChildPrefix(): string {
    return this.rootPath === '/' ? '/' : `${this.rootPath}/`
  }

  private isDescendantPath(absPath: string): boolean {
    return absPath !== this.rootPath && absPath.startsWith(this.rootChildPrefix)
  }

  private withinDepthBudget(absPath: string): boolean {
    const relative = path.posix.relative(this.rootPath, absPath)
    if (!relative || relative === '..' || relative.startsWith('../')) return false
    const depth = relative.split('/').filter(Boolean).length
    return depth <= this.options.maxDepth
  }

  async init(): Promise<void> {
    if (this.options.respectGitignore) {
      this.ignorePredicate = await loadGitignorePredicate(this.rootPath)
    }
    if (this.options.watchMissingRoot) {
      try {
        await nodeStat(this.rootPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        this.rootMissingAtInit = true
        this.watcherRootPath = await findNearestExistingDirectory(this.rootPath)
      }
    }

    if (this.rootMissingAtInit) {
      if (this.options.watch) {
        const watched = await this.attachWatcherWithTimeout()
        this._coverage = watched ? 'live' : 'degraded'
      } else {
        this._coverage = 'static'
      }
      await this.flushInitialEvents()
      if (this.disposed) throw new Error('Directory observation interrupted during initial scan')
      return
    }

    // Stage 1: Run a lightweight bounded scan first so oversized trees never acquire recursive watchers.
    await this.runInitialScan()
    if (this.disposed) throw new Error('Directory observation interrupted during initial scan')

    // Stage 2: Gate watcher attachment on explicit watch opt-in, filesystem root safety, and directory budget.
    if (!this.options.watch || isFilesystemRootPath(this.rootPath)) {
      this._coverage = 'static'
      this.initialEvents = null
      return
    }
    if (this._truncated || (this.options.maxDepth > 1 && this.dirCount > DIRECTORY_TREE_WATCH_MAX_DIRS)) {
      this._coverage = 'degraded'
      this.initialEvents = null
      logger.warn('Skipped directory watcher because initial scan exceeded watch budget', {
        rootPath: this.rootPath,
        truncated: this._truncated,
        dirCount: this.dirCount,
        watchMaxDirs: DIRECTORY_TREE_WATCH_MAX_DIRS
      })
      return
    }

    const watched = await this.attachWatcherWithTimeout()
    if (this.disposed) throw new Error('Directory observation interrupted during watcher setup')
    if (!watched) {
      this._coverage = 'degraded'
      this.initialEvents = null
      return
    }

    this._coverage = 'live'
    // Wait briefly on macOS so FSEvents finishes arming before returning the live tree.
    if (process.platform === 'darwin' && !this.disposed) {
      await new Promise((resolve) => {
        const settleTimer = setTimeout(resolve, DARWIN_WATCHER_SETTLE_MS)
        settleTimer.unref?.()
      })
    }
    if (this.disposed) throw new Error('Directory observation interrupted during watcher setup')
    // Reconcile shallow roots once after the watcher is ready to close the scan-to-watch window.
    if (this.options.maxDepth === 1) {
      await this.reconcileShallowAfterWatchReady()
    }
    await this.flushInitialEvents()
    if (this.disposed) throw new Error('Directory observation interrupted during initial scan')
  }

  private async flushInitialEvents(): Promise<void> {
    if (this.initialEvents) {
      for (const event of this.initialEvents) await this.handleWatcherEvent(event)
    }
    this.initialEvents = null
  }

  private async scanShallowEntries(): Promise<{ entries: ScannedEntry[]; truncated: boolean }> {
    const dirents = await nodeReaddir(this.rootPath, { withFileTypes: true })
    const candidates: Array<{ path: string; kind: 'file' | 'directory' | 'symlink' }> = []
    let truncated = false

    for (const dirent of dirents) {
      if (this.disposed) return { entries: [], truncated: false }
      if (!this.options.includeHidden && dirent.name.startsWith('.')) continue
      const fullPath = normalizePath(path.posix.join(this.rootPath, dirent.name))
      if (this.shouldIgnorePath(fullPath)) continue

      let kind: 'file' | 'directory' | 'symlink' | null = null
      if (dirent.isDirectory()) kind = 'directory'
      else if (dirent.isFile()) {
        if (!passesExtensionFilter(fullPath, this.options)) continue
        kind = 'file'
      } else if (dirent.isSymbolicLink()) {
        kind = 'symlink'
      }
      if (!kind) continue

      if (candidates.length >= this.options.maxEntries) {
        truncated = true
        break
      }
      candidates.push({ path: fullPath, kind })
    }

    const resolved = await mapWithConcurrency(candidates, STAT_CONCURRENCY, async (candidate) => {
      if (candidate.kind === 'symlink') {
        const info = await statEntryKind(candidate.path)
        if (!info) return null
        if (!info.isDir && !passesExtensionFilter(candidate.path, this.options)) return null
        return {
          path: candidate.path,
          isDir: info.isDir,
          stats: this.options.withStats ? info.stats : undefined
        } satisfies ScannedEntry
      }
      const stats = this.options.withStats ? await statQuiet(candidate.path) : undefined
      return {
        path: candidate.path,
        isDir: candidate.kind === 'directory',
        stats
      } satisfies ScannedEntry
    })

    return {
      entries: resolved.filter((item): item is ScannedEntry => item !== null),
      truncated
    }
  }

  private async reconcileShallowAfterWatchReady(): Promise<void> {
    let result: { entries: ScannedEntry[]; truncated: boolean }
    try {
      result = await this.scanShallowEntries()
    } catch {
      return
    }
    if (this.disposed) return
    const livePaths = new Set<string>()
    for (const item of result.entries) {
      livePaths.add(item.path)
      if (!this.map.has(item.path)) {
        this.insertNode(item.path, item.isDir ? 'directory' : 'file', item.stats, /* emit */ false)
      }
    }
    for (const child of Object.values(this.root.children)) {
      if (!livePaths.has(child.path)) {
        this.removeNode(child.path, /* emit */ false)
      }
    }
    this.root.sortChildren()
  }

  private async runInitialScan(): Promise<void> {
    if (this.options.watchMissingRoot) {
      try {
        await nodeStat(this.rootPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw error
      }
    }

    if (this.options.maxDepth === 1) {
      try {
        const { entries, truncated } = await this.scanShallowEntries()
        this._truncated = truncated
        for (const item of entries) {
          if (this.disposed) return
          if (item.isDir) this.dirCount += 1
          this.insertNode(item.path, item.isDir ? 'directory' : 'file', item.stats, /* emit */ false)
        }
        this.root.sortChildren()
        return
      } catch (error) {
        if (this.options.watchMissingRoot && (error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw error
      }
    }

    // Subtree scan (`maxDepth > 1`): bounded depth, bounded entries, cancellable on dispose.
    const requestCap = Math.min(this.options.maxEntries + 1, DIRECTORY_TREE_HARD_MAX_ENTRIES + 1)
    let paths: string[]
    try {
      paths = await searchListDirectory(this.rootPath, {
        recursive: true,
        maxDepth: this.options.maxDepth,
        includeHidden: this.options.includeHidden,
        respectGitignore: this.options.respectGitignore,
        includeFiles: true,
        includeDirectories: true,
        maxEntries: requestCap,
        signal: this.abortController.signal
      })
    } catch (error) {
      if (this.options.watchMissingRoot && (error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }

    const filtered = paths
      .map(normalizePath)
      .filter((p) => p !== this.rootPath)
      .filter((p) => !this.shouldIgnorePath(p))

    if (filtered.length > this.options.maxEntries) {
      this._truncated = true
    }
    const normalized = filtered.slice(0, this.options.maxEntries)
    normalized.sort((a, b) => {
      const da = a.split('/').length
      const db = b.split('/').length
      if (da !== db) return da - db
      return a.localeCompare(b)
    })

    const classified = await mapWithConcurrency(normalized, STAT_CONCURRENCY, async (p) => {
      if (this.disposed) return null
      try {
        const s = await nodeStat(p)
        return { path: p, isDir: s.isDirectory(), stats: statsToFields(s) }
      } catch {
        return null
      }
    })

    for (const item of classified) {
      if (!item) continue
      if (this.disposed) return
      if (!item.isDir && !passesExtensionFilter(item.path, this.options)) continue
      if (item.isDir) this.dirCount += 1
      this.insertNode(item.path, item.isDir ? 'directory' : 'file', item.stats, /* emit */ false)
    }

    this.root.walk((node) => {
      if (node.isTreeDir()) node.sortChildren()
    })
  }

  private async attachWatcherWithTimeout(): Promise<boolean> {
    const rootDepthOffset = path.posix.relative(this.watcherRootPath, this.rootPath).split('/').filter(Boolean).length
    // On macOS/Windows, chokidar 6 only enables its single-handle native recursive backend when
    // `depth` is undefined; keep `depth: 0` for shallow trees (1 handle) and let bounded subtree
    // watchers use the native recursive backend on macOS/Windows while enforcing `maxDepth` in JS.
    const useNativeRecursive =
      (process.platform === 'darwin' || process.platform === 'win32') &&
      (this.options.maxDepth > 1 || this.rootMissingAtInit)
    const watcherMaxDepth = useNativeRecursive ? undefined : Math.max(0, this.options.maxDepth - 1 + rootDepthOffset)

    const watchOptions = {
      recursive: true,
      maxDepth: watcherMaxDepth,
      followSymlinks: false,
      stabilityThresholdMs: 200,
      emitInitial: this.rootMissingAtInit,
      filter: {
        kind: 'tree',
        root: this.rootPath,
        includeHidden: this.options.includeHidden,
        gitignoreRules: this.ignorePredicate?.rules,
        missingRoot: this.rootMissingAtInit,
        maxDepth: this.options.maxDepth
      }
    } satisfies CreateDirectoryWatcherOptions
    const key = JSON.stringify([
      'tree',
      this.watcherRootPath,
      this.rootPath,
      {
        ...this.options,
        extensions: undefined,
        withStats: undefined,
        maxEntries: undefined,
        watch: undefined
      }
    ])
    const watcher = this.observations.acquire(key, this.watcherRootPath as AbsoluteFilePath, watchOptions, (ev) => {
      if (this.initialEvents) {
        this.initialEvents.push(ev)
      } else {
        void this.handleWatcherEvent(ev)
      }
    })
    this.watcher = watcher

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), WATCHER_READY_TIMEOUT_MS)
      timer.unref?.()
    })

    try {
      const outcome = await Promise.race([watcher.ready.then(() => 'ready' as const), timeout])
      if (outcome === 'timeout') {
        logger.warn('Directory watcher timed out waiting for ready; degrading to static snapshot', {
          rootPath: this.rootPath,
          timeoutMs: WATCHER_READY_TIMEOUT_MS
        })
        await this.releaseWatcher()
        return false
      }
      return true
    } catch (error) {
      logger.warn('Directory watcher failed during startup; degrading to static snapshot', {
        rootPath: this.rootPath,
        error
      })
      await this.releaseWatcher()
      return false
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private async releaseWatcher(): Promise<void> {
    const watcher = this.watcher
    this.watcher = null
    if (!watcher) return
    this.watcherClosePromise = watcher.disposeAsync().catch((err) => logger.error('Watcher close failed', err as Error))
    await this.watcherClosePromise
  }

  private async handleWatcherEvent(ev: ObservationEvent): Promise<void> {
    if (this.disposed) return
    if (ev.kind === 'ready') return
    if (ev.kind === 'error' || ev.kind === 'stale') {
      this.emitter.fire({ type: 'status', coverage: ev.kind === 'error' ? 'unavailable' : 'stale' })
      this.dispose()
      return
    }

    const evPath = normalizePath(ev.path)
    if (evPath !== this.rootPath && !this.isDescendantPath(evPath)) return
    if (evPath !== this.rootPath && !this.withinDepthBudget(evPath)) return
    if (this.shouldIgnorePath(evPath)) return

    if (ev.kind === 'add' || ev.kind === 'addDir') {
      const isDir = ev.kind === 'addDir'
      if (!isDir && !passesExtensionFilter(evPath, this.options)) return
      const pending = Symbol()
      this.pendingAdds.set(evPath, pending)
      const stats = this.options.withStats ? await statQuiet(evPath) : undefined
      if (this.pendingAdds.get(evPath) !== pending) return
      this.pendingAdds.delete(evPath)
      this.insertNode(evPath, isDir ? 'directory' : 'file', stats, /* emit */ true)
      return
    }

    if (ev.kind === 'unlink' || ev.kind === 'unlinkDir') {
      this.invalidatePendingAdds(evPath)
      if (evPath === this.rootPath) {
        for (const child of Object.values(this.root.children)) {
          this.removeNode(child.path, /* emit */ true)
        }
        return
      }
      this.removeNode(evPath, /* emit */ true)
      return
    }

    if (ev.kind === 'change') {
      const existing = this.map.get(evPath)
      if (!existing) return
      if (this.options.withStats) {
        const stats = await statQuiet(evPath)
        if (stats) {
          existing.stats = stats
          this.emitter.fire({ type: 'updated', path: evPath, stats })
        }
      }
    }
  }

  private invalidatePendingAdds(absPath: string): void {
    for (const pendingPath of this.pendingAdds.keys()) {
      if (pendingPath === absPath || pendingPath.startsWith(`${absPath}/`)) this.pendingAdds.delete(pendingPath)
    }
  }

  private insertNode(
    absPath: string,
    kind: 'file' | 'directory',
    stats: TreeNodeStats | undefined,
    emit: boolean
  ): TreeNode | null {
    if (absPath === this.rootPath) return this.root
    if (!this.isDescendantPath(absPath)) return null

    const existing = this.map.get(absPath)
    if (existing) {
      if (stats && this.options.withStats) {
        const statsChanged = existing.stats?.mtime !== stats.mtime || existing.stats?.birthtime !== stats.birthtime
        existing.stats = stats
        if (emit && statsChanged) {
          this.emitter.fire({ type: 'updated', path: absPath, stats })
        }
      }
      return existing
    }

    const parentPath = normalizePath(path.posix.dirname(absPath))
    const parent = this.ensureDirectory(parentPath)
    if (!parent) return null

    const basename = path.posix.basename(absPath)
    const node =
      kind === 'directory'
        ? new TreeDir({ path: absPath, stats: this.options.withStats ? stats : undefined })
        : new TreeFile({ path: absPath, stats: this.options.withStats ? stats : undefined })

    parent.attachChild(node)
    this.map.set(absPath, node)

    if (emit) {
      this.emitter.fire({
        type: 'added',
        path: absPath,
        kind,
        basename,
        parentPath,
        stats: this.options.withStats ? stats : undefined
      })
    }
    return node
  }

  private ensureDirectory(absPath: string): TreeDir | null {
    const existing = this.map.get(absPath)
    if (existing && existing.isTreeDir()) return existing
    if (existing && !existing.isTreeDir()) {
      this.removeNode(absPath, /* emit */ false)
    }
    if (absPath === this.rootPath) return this.root
    if (!this.isDescendantPath(absPath)) return null

    const parentPath = normalizePath(path.posix.dirname(absPath))
    const parent = this.ensureDirectory(parentPath)
    if (!parent) return null

    const dir = new TreeDir({ path: absPath })
    parent.attachChild(dir)
    this.map.set(absPath, dir)
    this.emitter.fire({
      type: 'added',
      path: absPath,
      kind: 'directory',
      basename: path.posix.basename(absPath),
      parentPath
    })
    return dir
  }

  private removeNode(absPath: string, emit: boolean): void {
    const node = this.map.get(absPath)
    if (!node) return

    if (node.isTreeDir()) {
      const toDrop: string[] = []
      node.walk((n) => {
        if (n !== node) toDrop.push(n.path)
      })
      for (const p of toDrop) this.map.delete(p)
    }

    this.map.delete(absPath)
    node.remove()

    if (emit) this.emitter.fire({ type: 'removed', path: absPath })
  }

  getNode(absPath: string): TreeNode | null {
    return this.map.get(normalizePath(absPath)) ?? null
  }

  rename(oldPath: string, newPath: string): boolean {
    if (this.disposed) return false
    const oldNorm = normalizePath(oldPath)
    const newNorm = normalizePath(newPath)
    if (oldNorm === newNorm) return false
    const node = this.map.get(oldNorm)
    if (!node) return false

    this.invalidatePendingAdds(oldNorm)
    this.pendingAdds.delete(newNorm)
    if (this.shouldIgnorePath(newNorm)) {
      this.removeNode(oldNorm, /* emit */ true)
      return true
    }

    const oldPaths: string[] = [node.path]
    if (node.isTreeDir()) {
      node.walk((n) => {
        if (n !== node) oldPaths.push(n.path)
      })
    }

    node.path = newNorm

    for (const p of oldPaths) this.map.delete(p)
    this.map.set(node.path, node)
    if (node.isTreeDir()) {
      node.walk((n) => {
        if (n !== node) this.map.set(n.path, n)
      })
    }

    this.emitter.fire({
      type: 'renamed',
      oldPath: oldNorm,
      newPath: newNorm,
      basename: node.basename
    })
    return true
  }

  snapshot(): SerializedTreeNode {
    return this.root.toJSON()
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.abortController.abort()
    this.pendingAdds.clear()
    const watcher = this.watcher
    this.watcher = null
    this.emitter.dispose()
    this.map.clear()
    if (watcher) {
      this.watcherClosePromise = watcher
        .disposeAsync()
        .catch((err) => logger.error('Watcher close failed', err as Error))
    }
  }

  async disposeAsync(): Promise<void> {
    if (this.disposed) {
      await this.watcherClosePromise
      return
    }
    this.disposed = true
    this.abortController.abort()
    this.pendingAdds.clear()
    const watcher = this.watcher
    this.watcher = null
    this.emitter.dispose()
    this.map.clear()
    if (watcher) {
      this.watcherClosePromise = watcher
        .disposeAsync()
        .catch((err) => logger.error('Watcher close failed', err as Error))
      await this.watcherClosePromise
    }
  }
}

/**
 * Public factory. Runs a bounded initial scan first, then conditionally
 * attaches a watcher only when the discovered tree fits within watch budgets.
 */
export async function createDirectoryTree(
  rootPath: string,
  options: DirectoryTreeOptions | undefined,
  observations: Pick<FileObservationService, 'acquire'>
): Promise<DirectoryTreeBuilder> {
  const resolved = resolveOptions(options)
  const builder = new DirectoryTreeBuilderImpl(rootPath, resolved, observations)
  try {
    await builder.init()
    return builder
  } catch (error) {
    await builder.disposeAsync()
    throw error
  }
}
