/** Directory membership projection maintained from a leased filesystem observation. */

import { lstat as nodeLstat, stat as nodeStat } from 'node:fs/promises'
import path from 'node:path'

import { loggerService } from '@logger'
import { type Disposable, Emitter } from '@main/core/lifecycle'
import type { AbsoluteFilePath } from '@shared/types/file'
import {
  type DirectoryTreeOptions,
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
import { listDirectory as searchListDirectory } from './search'

const logger = loggerService.withContext('file/tree/builder')

interface ResolvedTreeOptions {
  readonly extensions: ReadonlySet<string> | null // null = allow all
  readonly respectGitignore: boolean
  readonly includeHidden: boolean
  readonly withStats: boolean
  readonly maxDepth: number
  readonly watchMissingRoot: boolean
  readonly followSymlinks: boolean
}

function resolveOptions(options: DirectoryTreeOptions | undefined): ResolvedTreeOptions {
  const exts = options?.extensions?.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`)) ?? []
  return {
    extensions: exts.length > 0 ? new Set(exts) : null,
    respectGitignore: options?.respectGitignore ?? true,
    includeHidden: options?.includeHidden ?? false,
    withStats: options?.withStats ?? false,
    maxDepth: options?.maxDepth ?? Number.MAX_SAFE_INTEGER,
    watchMissingRoot: options?.watchMissingRoot ?? false,
    followSymlinks: options?.followSymlinks ?? true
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

export interface DirectoryTreeBuilder extends Disposable {
  readonly root: TreeDirRoot
  readonly isDisposed: boolean
  readonly onMutation: (listener: (e: TreeMutationEvent) => void) => Disposable
  /** O(1) lookup of any node by its absolute path. */
  getNode(absPath: string): TreeNode | null
  /** Snapshot the entire tree as a serializable DTO. */
  snapshot(): SerializedTreeNode
  /**
   * Apply a rename explicitly (caller already performed the FS rename).
   * Mutates the existing node in place via the `TreeNode.path` setter so
   * identity-based consumer caches (React keys, lookup maps) survive the
   * rename, then emits a `renamed` mutation. The chokidar `unlink` + `add`
   * events that arrive shortly after are suppressed by a short dedup window.
   *
   * Returns `false` when the node at `oldPath` is missing — typically a race
   * where chokidar's `unlink` fired before the explicit rename arrived. In
   * that case the renderer already saw `removed` + `added`; identity is lost
   * but state stays consistent.
   */
  rename(oldPath: string, newPath: string): boolean
  /**
   * Synchronous dispose — fires the watcher's `close()` as a dangling
   * promise. Suitable for grace-timer fires and other paths where the
   * caller doesn't need to wait for OS-level FD release. The watcher's
   * `close()` rejection is logged but otherwise swallowed.
   */
  dispose(): void
  /**
   * Async dispose — same teardown sequence as `dispose()` but awaits
   * `watcher.disposeAsync()` so the caller can be sure FDs are released before
   * proceeding. Use this from `onStop()` and other shutdown paths that
   * may race with process exit; sync `dispose()`'s dangling promise can
   * lose its error log if the process exits first.
   */
  disposeAsync(): Promise<void>
}

class DirectoryTreeBuilderImpl implements DirectoryTreeBuilder {
  public root: TreeDirRoot
  private readonly map = new Map<string, TreeNode>()
  private readonly emitter = new Emitter<TreeMutationEvent>()
  public readonly onMutation = this.emitter.event
  private watcher: ObservationLease | null = null
  private watcherClosePromise: Promise<void> | null = null
  private readonly options: ResolvedTreeOptions
  private readonly rootPath: string
  private watcherRootPath: string
  // Loaded once during `init()`; what the user's `.gitignore` (plus the
  // always-on `.git` exclusion) says to skip. `null` when the caller
  // opted out via `respectGitignore: false` or the file isn't readable.
  // Defaults to a permissive predicate (matches nothing) so any code path
  // that consults it before `init()` resolves is safe.
  private ignorePredicate: GitignorePredicate | null = null
  private disposed = false
  private initialEvents: ObservationEvent[] | null = []
  private rootMissingAtInit = false
  private readonly pendingAdds = new Map<string, symbol>()
  // Paths recently affected by an explicit `rename()` — used to suppress the
  // chokidar `unlink(oldPath)` + `add(newPath)` events that follow shortly
  // after, so the renderer doesn't apply `removed` + `added` on top of the
  // identity-preserving `renamed` it already received. Map value is the
  // expiry timestamp (ms epoch); entries are purged lazily on lookup.
  private readonly recentlyRenamed = new Map<string, number>()
  private static readonly RENAME_DEDUP_MS = 1000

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

  async init(): Promise<void> {
    // Load `.gitignore` off the event loop before the scan starts — slow
    // FS reads (network shares, fuse) must not block other main-process
    // work during construction.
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
    await this.attachWatcher()
    await this.runInitialScan()
    if (this.initialEvents) {
      for (const event of this.initialEvents) await this.handleWatcherEvent(event)
    }
    this.initialEvents = null
    if (this.disposed) throw new Error('Directory observation interrupted during initial scan')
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

    // Let scan failures propagate. Swallowing them resolves file.tree.create
    // with an empty tree — indistinguishable from "the directory is genuinely
    // empty" to the renderer, which produces a silent regression (the user
    // sees zero notes when ripgrep is missing or the root is unreadable).
    let paths: string[]
    try {
      paths = await searchListDirectory(this.rootPath, {
        recursive: true,
        maxDepth: this.options.maxDepth,
        includeHidden: this.options.includeHidden,
        respectGitignore: this.options.respectGitignore,
        includeFiles: true,
        includeDirectories: true,
        maxEntries: Number.MAX_SAFE_INTEGER,
        followSymlinks: this.options.followSymlinks
      })
    } catch (error) {
      if (this.options.watchMissingRoot && (error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }

    // Sort by depth ascending so parents always exist before children are
    // attached. Within a depth, sort alphabetically for stable display.
    // The gitignore predicate applies pre-stat — `search.listDirectory`
    // already prunes the obvious junk via ripgrep, but the predicate
    // catches anything the user listed in their own `.gitignore` plus
    // the always-on `.git` exclusion.
    const normalized = paths
      .map(normalizePath)
      .filter((p) => p !== this.rootPath)
      .filter((p) => !this.shouldIgnorePath(p))
    normalized.sort((a, b) => {
      const da = a.split('/').length
      const db = b.split('/').length
      if (da !== db) return da - db
      return a.localeCompare(b)
    })

    // Stat in parallel — gives us kind classification + optional stats.
    const classified = await Promise.all(
      normalized.map(async (p) => {
        try {
          const s = await nodeStat(p)
          return { path: p, isDir: s.isDirectory(), stats: statsToFields(s) }
        } catch {
          return null
        }
      })
    )

    for (const item of classified) {
      if (!item) continue
      if (this.disposed) return
      if (!item.isDir && !passesExtensionFilter(item.path, this.options)) continue
      this.insertNode(item.path, item.isDir ? 'directory' : 'file', item.stats, /* emit */ false)
    }

    // After scan, sort children for stable display order (folders-first).
    this.root.walk((node) => {
      if (node.isTreeDir()) node.sortChildren()
    })
  }

  private attachWatcher(): Promise<void> {
    const rootDepthOffset = path.posix.relative(this.watcherRootPath, this.rootPath).split('/').filter(Boolean).length
    const watcherMaxDepth =
      this.options.maxDepth === Number.MAX_SAFE_INTEGER
        ? undefined
        : Math.max(0, this.options.maxDepth + rootDepthOffset)

    const watchOptions = {
      recursive: true,
      followSymlinks: this.options.followSymlinks,
      maxDepth: watcherMaxDepth,
      stabilityThresholdMs: 200,
      // A missing root can appear with children before chokidar attaches to
      // the new directory. Emit that first scan so the builder cannot miss
      // files created in the same burst as the root.
      emitInitial: this.rootMissingAtInit,
      filter: {
        kind: 'tree',
        root: this.rootPath,
        includeHidden: this.options.includeHidden,
        gitignoreRules: this.ignorePredicate?.rules,
        missingRoot: this.rootMissingAtInit
      }
    } satisfies CreateDirectoryWatcherOptions
    const key = JSON.stringify([
      'tree',
      this.watcherRootPath,
      this.rootPath,
      {
        ...this.options,
        extensions: undefined,
        withStats: undefined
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
    return watcher.ready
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
    if (evPath !== this.rootPath && !evPath.startsWith(`${this.rootPath}/`)) return
    // Belt-and-suspenders: chokidar's ignore predicate runs before
    // recursion, but in case of races (a `node_modules` event arrives
    // before chokidar processes the ignore for it), drop it here too.
    if (this.shouldIgnorePath(evPath)) return

    // Suppress the chokidar `unlink(oldPath)` + `add(newPath)` pair that
    // follows an explicit `rename()`. Without this the renderer would see
    // `renamed` → `removed` → `added` and lose the identity preservation
    // the explicit call existed to provide.
    if (this.isRenameSuppressed(evPath)) return

    if (ev.kind === 'add' || ev.kind === 'addDir') {
      const isDir = ev.kind === 'addDir'
      if (!isDir && !passesExtensionFilter(evPath, this.options)) return
      // Register the pending add before any await so a concurrent `unlink`
      // invalidates it. Otherwise an `unlink` arriving while `lstat` is in
      // flight sees no pending add, and the stale `add` inserts afterwards.
      const pending = Symbol()
      this.pendingAdds.set(evPath, pending)
      // Chokidar's no-follow branch still emits `add` for the link itself
      // (verified against locked Chokidar 6.0.0). The initial scan skips
      // symlink entries entirely when `followSymlinks: false`, so filter
      // live additions the same way to honor the skip contract. `lstat`
      // (not `stat`) observes the link itself without following it.
      if (!this.options.followSymlinks) {
        let isLink = false
        try {
          isLink = (await nodeLstat(evPath)).isSymbolicLink()
        } catch {
          // Path vanished between event and stat — nothing to insert.
          if (this.pendingAdds.get(evPath) === pending) this.pendingAdds.delete(evPath)
          return
        }
        if (this.pendingAdds.get(evPath) !== pending) return
        if (isLink) {
          this.pendingAdds.delete(evPath)
          return
        }
      }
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

  /**
   * Attach a node at `absPath`. Walks up to ensure every intermediate parent
   * exists (creating it implicitly when the watcher delivers a deep file
   * before its enclosing directory event).
   */
  private insertNode(
    absPath: string,
    kind: 'file' | 'directory',
    stats: TreeNodeStats | undefined,
    emit: boolean
  ): TreeNode | null {
    if (absPath === this.rootPath) return this.root
    if (!absPath.startsWith(`${this.rootPath}/`)) return null

    const existing = this.map.get(absPath)
    if (existing) {
      if (stats && this.options.withStats) {
        existing.stats = stats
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

  /**
   * Resolve / create a `TreeDir` chain up to `absPath`. Used both during
   * initial scan and during deep-add watcher events.
   */
  private ensureDirectory(absPath: string): TreeDir | null {
    const existing = this.map.get(absPath)
    if (existing && existing.isTreeDir()) return existing
    if (existing && !existing.isTreeDir()) {
      // A node already exists at this path but is the wrong kind — this can
      // happen on Windows when an "add" arrives before the prior "unlink".
      // Replace it.
      this.removeNode(absPath, /* emit */ false)
    }
    if (absPath === this.rootPath) return this.root
    if (!absPath.startsWith(`${this.rootPath}/`)) return null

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

    // Recursively prune descendants from the map for directory removals.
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
    // If unlink won the race, let the pending add recreate the target node.
    if (!node) return false

    this.invalidatePendingAdds(oldNorm)
    this.pendingAdds.delete(newNorm)
    if (this.shouldIgnorePath(newNorm)) {
      this.markRenamed(oldNorm, newNorm)
      this.removeNode(oldNorm, /* emit */ true)
      return true
    }

    // Capture descendant paths before mutation so we can re-key the map.
    const oldPaths: string[] = [node.path]
    if (node.isTreeDir()) {
      node.walk((n) => {
        if (n !== node) oldPaths.push(n.path)
      })
    }

    // Mutate via the setter — adjustChildrenPaths cascades to descendants
    // and the parent's _children map gets repointed to the new basename.
    node.path = newNorm

    // Re-key the lookup map: drop every old descendant path, re-insert with
    // the cascaded new paths.
    for (const p of oldPaths) this.map.delete(p)
    this.map.set(node.path, node)
    if (node.isTreeDir()) {
      node.walk((n) => {
        if (n !== node) this.map.set(n.path, n)
      })
    }

    this.markRenamed(oldNorm, newNorm)
    this.emitter.fire({
      type: 'renamed',
      oldPath: oldNorm,
      newPath: newNorm,
      basename: node.basename
    })
    return true
  }

  /** Mark `(oldPath, newPath)` so the immediately-following chokidar
   *  `unlink(oldPath)` / `add(newPath)` events get dropped. */
  private markRenamed(oldPath: string, newPath: string): void {
    const expireAt = Date.now() + DirectoryTreeBuilderImpl.RENAME_DEDUP_MS
    this.recentlyRenamed.set(oldPath, expireAt)
    this.recentlyRenamed.set(newPath, expireAt)
  }

  /** True if `path` is inside the rename dedup window. Purges stale entries. */
  private isRenameSuppressed(path: string): boolean {
    const expireAt = this.recentlyRenamed.get(path)
    if (expireAt === undefined) return false
    if (Date.now() >= expireAt) {
      this.recentlyRenamed.delete(path)
      return false
    }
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
    this.pendingAdds.clear()
    // Capture the watcher before nulling so we can await its close. The
    // close() promise may take real time on slow / unmounted FS — that's
    // exactly the case sync `dispose()` punts on by leaving a dangling
    // promise. onStop / disposeAll callers prefer to wait.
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
 * Public factory. Awaits the initial scan so callers can synchronously read
 * `builder.root` / `builder.snapshot()` after the promise resolves.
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
