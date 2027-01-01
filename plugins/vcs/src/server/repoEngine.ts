import { createHash } from 'node:crypto'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

import type { VcsChangedFile, VcsStatus } from '../contract'
import { type Git, GitCommandError } from './git'
import { normalizeWorkspaceKeyPath, type GitRepo, resolveRepoFast } from './repo'
import type { PorcelainEntry } from './status'

export const REPO_PRIORITY = {
  /** Active user interaction or turn-before capture. */
  P0: 0,
  /** Visible UI read (status, overview, scopes, diff). */
  P1: 1,
  /** Asynchronous turn-after capture. */
  P2: 2,
  /** Background preload or repository index maintenance. */
  P3: 3
} as const

export type RepoPriority = (typeof REPO_PRIORITY)[keyof typeof REPO_PRIORITY]

export const DEFAULT_MAX_REPO_READS = 2
export const DEFAULT_MAX_GLOBAL_READS = 4
const DEFAULT_IDLE_EVICT_MS = 10 * 60 * 1000

/** Lowercases Git config section and variable while preserving subsection case. */
export function normalizeGitConfigKey(key: string): string {
  const firstDot = key.indexOf('.')
  if (firstDot <= 0) return key.toLowerCase()
  const lastDot = key.lastIndexOf('.')
  if (lastDot === firstDot) return key.toLowerCase()
  const section = key.slice(0, firstDot).toLowerCase()
  const subsection = key.slice(firstDot + 1, lastDot)
  const variable = key.slice(lastDot + 1).toLowerCase()
  return `${section}.${subsection}.${variable}`
}

export interface GitConfigEntry {
  readonly scope: string
  readonly key: string
  readonly value: string
}

export interface RepoConfigSnapshot {
  readonly fingerprint: string
  readonly entries: readonly GitConfigEntry[]
  get(key: string): string | null
  getFirst(key: string): string | null
  getLocal(key: string): string | null
  getFirstLocal(key: string): string | null
  getAll(key: string): readonly string[]
  getByPrefixAndSuffix(prefix: string, suffix: string, localOnly?: boolean): readonly GitConfigEntry[]
}

const LOCAL_CONFIG_SCOPES = new Set(['local', 'worktree'])

export function parseGitConfigShowScopeZ(stdout: string): readonly GitConfigEntry[] {
  const tokens = stdout.split('\0')
  const entries: GitConfigEntry[] = []
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const scope = tokens[i]
    const raw = tokens[i + 1]
    if (!scope || !raw) continue
    const nl = raw.indexOf('\n')
    const rawKey = nl >= 0 ? raw.slice(0, nl) : raw
    const value = nl >= 0 ? raw.slice(nl + 1) : ''
    if (!rawKey) continue
    entries.push({ scope, key: normalizeGitConfigKey(rawKey), value })
  }
  return entries
}

export function parseGitConfigListZ(stdout: string, scope = 'unknown'): readonly GitConfigEntry[] {
  const entries: GitConfigEntry[] = []
  for (const raw of stdout.split('\0')) {
    if (!raw) continue
    const nl = raw.indexOf('\n')
    const rawKey = nl >= 0 ? raw.slice(0, nl) : raw
    const value = nl >= 0 ? raw.slice(nl + 1) : ''
    if (!rawKey) continue
    entries.push({ scope, key: normalizeGitConfigKey(rawKey), value })
  }
  return entries
}

export function buildRepoConfigSnapshot(fingerprint: string, entries: readonly GitConfigEntry[]): RepoConfigSnapshot {
  const firstAll = new Map<string, string>()
  const lastAll = new Map<string, string>()
  const firstLocal = new Map<string, string>()
  const lastLocal = new Map<string, string>()
  const allByKey = new Map<string, string[]>()
  for (const entry of entries) {
    if (!firstAll.has(entry.key) && entry.value.length > 0) firstAll.set(entry.key, entry.value)
    lastAll.set(entry.key, entry.value)
    if (LOCAL_CONFIG_SCOPES.has(entry.scope) || entry.scope === 'unknown') {
      if (!firstLocal.has(entry.key) && entry.value.length > 0) firstLocal.set(entry.key, entry.value)
      lastLocal.set(entry.key, entry.value)
    }
    const list = allByKey.get(entry.key)
    if (list) list.push(entry.value)
    else allByKey.set(entry.key, [entry.value])
  }

  return {
    fingerprint,
    entries,
    get(key: string): string | null {
      const value = lastAll.get(normalizeGitConfigKey(key))
      return value !== undefined && value.length > 0 ? value : null
    },
    getFirst(key: string): string | null {
      const value = firstAll.get(normalizeGitConfigKey(key))
      return value !== undefined && value.length > 0 ? value : null
    },
    getLocal(key: string): string | null {
      const value = lastLocal.get(normalizeGitConfigKey(key))
      return value !== undefined && value.length > 0 ? value : null
    },
    getFirstLocal(key: string): string | null {
      const value = firstLocal.get(normalizeGitConfigKey(key))
      return value !== undefined && value.length > 0 ? value : null
    },
    getAll(key: string): readonly string[] {
      return allByKey.get(normalizeGitConfigKey(key)) ?? []
    },
    getByPrefixAndSuffix(prefix: string, suffix: string, localOnly = false): readonly GitConfigEntry[] {
      const lowerPrefix = prefix.toLowerCase()
      const lowerSuffix = suffix.toLowerCase()
      return entries.filter((entry) => {
        if (localOnly && !LOCAL_CONFIG_SCOPES.has(entry.scope) && entry.scope !== 'unknown') return false
        return entry.key.startsWith(lowerPrefix) && entry.key.endsWith(lowerSuffix)
      })
    }
  }
}

async function fileFingerprint(filePath: string): Promise<string> {
  try {
    const info = await stat(filePath, { bigint: true })
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  } catch {
    return 'missing'
  }
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (error instanceof Error && error.name === 'AbortError') return true
  return false
}

async function hasNearerDotGit(cwd: string, ancestorRoot: string): Promise<boolean> {
  const stop = normalizeWorkspaceKeyPath(ancestorRoot)
  let current = path.resolve(cwd)
  while (normalizeWorkspaceKeyPath(current) !== stop) {
    try {
      await lstat(path.join(current, '.git'))
      return true
    } catch {
      // No `.git` entry at this level; continue walking toward ancestorRoot.
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return false
}

function makeAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  return err
}

interface QueuedRead {
  readonly priority: RepoPriority
  readonly seq: number
  readonly signal?: AbortSignal
  readonly onAbort?: () => void
  readonly run: () => void
  readonly reject: (error: unknown) => void
}

/** Coordinates bounded global heavy-I/O concurrency across all repositories in one activation. */
export class GlobalReadSemaphore {
  private active = 0
  private seq = 0
  private readonly queue: QueuedRead[] = []
  private disposed = false

  constructor(readonly maxConcurrent: number = DEFAULT_MAX_GLOBAL_READS) {}

  get activeCount(): number {
    return this.active
  }

  get queuedCount(): number {
    return this.queue.length
  }

  acquire(priority: RepoPriority, signal?: AbortSignal): Promise<() => void> {
    if (this.disposed) return Promise.reject(makeAbortError())
    if (signal?.aborted) return Promise.reject(makeAbortError(signal))

    if (this.active < this.maxConcurrent) {
      this.active += 1
      return Promise.resolve(this.createRelease())
    }

    return new Promise<() => void>((resolve, reject) => {
      const entry: QueuedRead = {
        priority,
        seq: this.seq++,
        signal,
        run: () => {
          if (entry.onAbort) signal?.removeEventListener('abort', entry.onAbort)
          if (this.disposed) {
            reject(makeAbortError())
            return
          }
          if (signal?.aborted) {
            reject(makeAbortError(signal))
            return
          }
          this.active += 1
          resolve(this.createRelease())
        },
        reject
      }
      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(entry)
          if (idx >= 0) this.queue.splice(idx, 1)
          reject(makeAbortError(signal))
        }
        ;(entry as { onAbort?: () => void }).onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      insertByPriority(this.queue, entry)
    })
  }

  dispose(): void {
    this.disposed = true
    while (this.queue.length > 0) {
      const entry = this.queue.shift()!
      if (entry.onAbort) entry.signal?.removeEventListener('abort', entry.onAbort)
      entry.reject(makeAbortError())
    }
  }

  private createRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active = Math.max(0, this.active - 1)
      this.drain()
    }
  }

  private drain(): void {
    while (!this.disposed && this.active < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift()!
      next.run()
    }
  }
}

function insertByPriority(queue: QueuedRead[], entry: QueuedRead): void {
  let idx = queue.length
  while (idx > 0) {
    const prev = queue[idx - 1]
    if (prev.priority < entry.priority || (prev.priority === entry.priority && prev.seq < entry.seq)) break
    idx -= 1
  }
  queue.splice(idx, 0, entry)
}

interface SingleFlightEntry<T> {
  readonly promise: Promise<T>
  readonly controller: AbortController
  waiters: number
}

/**
 * Schedules heavy-I/O reads and serialized writes for one canonical Git repository (`commonDir`).
 * Single-flight reads abort their underlying Git task only when the last waiting caller cancels.
 */
export class RepoScheduler {
  private activeReads = 0
  private activeWrites = 0
  private activeTurns = 0
  private seq = 0
  private disposed = false
  private readonly readQueue: QueuedRead[] = []
  private writeTail: Promise<void> = Promise.resolve()
  private readonly inFlight = new Map<string, SingleFlightEntry<unknown>>()

  constructor(
    private readonly globalReads: GlobalReadSemaphore,
    readonly maxRepoReads: number = DEFAULT_MAX_REPO_READS
  ) {}

  get activeReadCount(): number {
    return this.activeReads
  }

  get activeWriteCount(): number {
    return this.activeWrites
  }

  get activeTurnCount(): number {
    return this.activeTurns
  }

  get isIdle(): boolean {
    return this.activeReads === 0 && this.activeWrites === 0 && this.activeTurns === 0 && this.readQueue.length === 0
  }

  markTurnActive(): () => void {
    this.activeTurns += 1
    let ended = false
    return () => {
      if (ended) return
      ended = true
      this.activeTurns = Math.max(0, this.activeTurns - 1)
    }
  }

  async runRead<T>(
    priority: RepoPriority,
    task: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    if (this.disposed) throw makeAbortError()
    if (signal?.aborted) throw makeAbortError(signal)

    const releaseRepo = await this.acquireRepoSlot(priority, signal)
    let releaseGlobal: (() => void) | undefined
    try {
      releaseGlobal = await this.globalReads.acquire(priority, signal)
    } catch (error) {
      releaseRepo()
      throw error
    }

    const runController = new AbortController()
    const onCallerAbort = () => runController.abort(signal?.reason)
    signal?.addEventListener('abort', onCallerAbort, { once: true })
    try {
      if (this.disposed || signal?.aborted) throw makeAbortError(signal)
      return await task(runController.signal)
    } finally {
      signal?.removeEventListener('abort', onCallerAbort)
      releaseGlobal()
      releaseRepo()
    }
  }

  runSingleFlight<T>(
    key: string,
    priority: RepoPriority,
    task: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    if (this.disposed) return Promise.reject(makeAbortError())
    if (signal?.aborted) return Promise.reject(makeAbortError(signal))

    let existing = this.inFlight.get(key) as SingleFlightEntry<T> | undefined
    if (!existing) {
      const controller = new AbortController()
      const created: SingleFlightEntry<T> = {
        controller,
        waiters: 0,
        promise: Promise.resolve() as Promise<T>
      }
      const promise = this.runRead(priority, (runSignal) => task(runSignal), controller.signal).finally(() => {
        if (this.inFlight.get(key) === created) this.inFlight.delete(key)
      })
      ;(created as { promise: Promise<T> }).promise = promise
      this.inFlight.set(key, created)
      existing = created
    }
    const active = existing

    active.waiters += 1
    let settled = false
    const releaseWaiter = () => {
      if (settled) return
      settled = true
      active.waiters -= 1
      if (active.waiters <= 0) {
        active.controller.abort()
        if (this.inFlight.get(key) === active) this.inFlight.delete(key)
      }
    }

    if (!signal) {
      return active.promise.finally(releaseWaiter)
    }

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        releaseWaiter()
        reject(makeAbortError(signal))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      active.promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          if (!settled) {
            settled = true
            active.waiters -= 1
            resolve(value)
          }
        },
        (error) => {
          signal.removeEventListener('abort', onAbort)
          if (!settled) {
            settled = true
            active.waiters -= 1
            reject(error)
          }
        }
      )
    })
  }

  runWrite<T>(task: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.disposed) return Promise.reject(makeAbortError())
    if (signal?.aborted) return Promise.reject(makeAbortError(signal))

    const run = async (): Promise<T> => {
      if (this.disposed || signal?.aborted) throw makeAbortError(signal)
      this.activeWrites += 1
      const controller = new AbortController()
      const onAbort = () => controller.abort(signal?.reason)
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        return await task(controller.signal)
      } finally {
        signal?.removeEventListener('abort', onAbort)
        this.activeWrites = Math.max(0, this.activeWrites - 1)
      }
    }

    const result = this.writeTail.then(run, run)
    this.writeTail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  dispose(): void {
    this.disposed = true
    for (const entry of this.inFlight.values()) {
      entry.controller.abort()
    }
    this.inFlight.clear()
    while (this.readQueue.length > 0) {
      const entry = this.readQueue.shift()!
      if (entry.onAbort) entry.signal?.removeEventListener('abort', entry.onAbort)
      entry.reject(makeAbortError())
    }
  }

  private acquireRepoSlot(priority: RepoPriority, signal?: AbortSignal): Promise<() => void> {
    if (this.disposed) return Promise.reject(makeAbortError())
    if (signal?.aborted) return Promise.reject(makeAbortError(signal))

    if (this.activeReads < this.maxRepoReads) {
      this.activeReads += 1
      return Promise.resolve(this.createRepoRelease())
    }

    return new Promise<() => void>((resolve, reject) => {
      const entry: QueuedRead = {
        priority,
        seq: this.seq++,
        signal,
        run: () => {
          if (entry.onAbort) signal?.removeEventListener('abort', entry.onAbort)
          if (this.disposed) {
            reject(makeAbortError())
            return
          }
          if (signal?.aborted) {
            reject(makeAbortError(signal))
            return
          }
          this.activeReads += 1
          resolve(this.createRepoRelease())
        },
        reject
      }
      if (signal) {
        const onAbort = () => {
          const idx = this.readQueue.indexOf(entry)
          if (idx >= 0) this.readQueue.splice(idx, 1)
          reject(makeAbortError(signal))
        }
        ;(entry as { onAbort?: () => void }).onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      insertByPriority(this.readQueue, entry)
    })
  }

  private createRepoRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.activeReads = Math.max(0, this.activeReads - 1)
      this.drainReads()
    }
  }

  private drainReads(): void {
    while (!this.disposed && this.activeReads < this.maxRepoReads && this.readQueue.length > 0) {
      const next = this.readQueue.shift()!
      next.run()
    }
  }
}

export interface DirtyGeneration {
  worktreeGen: number
  gitMetaGen: number
}

export interface CheckoutStatusSnapshot {
  readonly root: string
  readonly status: VcsStatus
  readonly entries: readonly PorcelainEntry[]
  readonly untrackedPaths: readonly string[]
  readonly headOid: string | undefined
  readonly capturedAt: number
  readonly generationKey: string
}

/** Tracks per-checkout generation, active visibility, and shared status/working-diff snapshots. */
export class CheckoutTracker {
  private worktreeGen = 0
  private gitMetaGen = 0
  private active = false
  private watchingWorktree = false
  private watchingGitMeta = false
  private lastGitMetaFingerprint: string | null = null
  private lastSnapshot: CheckoutStatusSnapshot | null = null
  private lastWorkingSummary: { readonly generationKey: string; readonly files: readonly VcsChangedFile[] } | null =
    null

  constructor(
    readonly root: string,
    readonly gitDir: string
  ) {}

  get generation(): Readonly<DirtyGeneration> {
    return { worktreeGen: this.worktreeGen, gitMetaGen: this.gitMetaGen }
  }

  get generationKey(): string {
    return `${this.worktreeGen}:${this.gitMetaGen}`
  }

  get isActive(): boolean {
    return this.active
  }

  get isWatchingWorktree(): boolean {
    return this.watchingWorktree
  }

  get isWatchingGitMeta(): boolean {
    return this.watchingGitMeta
  }

  get isGenerationFreshnessEnabled(): boolean {
    return this.watchingWorktree && this.watchingGitMeta
  }

  setActive(active: boolean): void {
    this.active = active
  }

  setWatchingWorktree(watching: boolean): void {
    this.watchingWorktree = watching
  }

  setWatchingGitMeta(watching: boolean): void {
    this.watchingGitMeta = watching
  }

  /**
   * Cheaply validates `<gitDir>/HEAD` and `<gitDir>/index` mtimes so missed watcher events
   * or `EMFILE` degradation never serve stale `.git` metadata.
   */
  async syncGitMetaFingerprint(): Promise<boolean> {
    const [headFp, indexFp] = await Promise.all([
      fileFingerprint(path.join(this.gitDir, 'HEAD')),
      fileFingerprint(path.join(this.gitDir, 'index'))
    ])
    const combined = `${headFp}|${indexFp}`
    if (this.lastGitMetaFingerprint !== null && this.lastGitMetaFingerprint !== combined) {
      this.lastGitMetaFingerprint = combined
      this.bumpGitMeta()
      return true
    }
    this.lastGitMetaFingerprint = combined
    return false
  }

  bumpWorktree(): void {
    this.worktreeGen += 1
    this.lastSnapshot = null
    this.lastWorkingSummary = null
  }

  bumpGitMeta(): void {
    this.gitMetaGen += 1
    this.lastSnapshot = null
    this.lastWorkingSummary = null
  }

  invalidate(): void {
    this.worktreeGen += 1
    this.gitMetaGen += 1
    this.lastGitMetaFingerprint = null
    this.lastSnapshot = null
    this.lastWorkingSummary = null
  }

  recordSnapshot(snapshot: CheckoutStatusSnapshot): void {
    this.lastSnapshot = snapshot
  }

  getSnapshot(maxAgeMs?: number): CheckoutStatusSnapshot | null {
    if (!this.lastSnapshot) return null
    if (this.lastSnapshot.generationKey !== this.generationKey) return null
    if (maxAgeMs !== undefined && Date.now() - this.lastSnapshot.capturedAt > maxAgeMs) return null
    return this.lastSnapshot
  }

  recordWorkingSummary(files: readonly VcsChangedFile[], generationKey = this.generationKey): void {
    this.lastWorkingSummary = { generationKey, files }
  }

  getWorkingSummary(generationKey = this.generationKey): readonly VcsChangedFile[] | null {
    if (!this.lastWorkingSummary || this.lastWorkingSummary.generationKey !== generationKey) return null
    return this.lastWorkingSummary.files
  }
}

interface CachedMergeBase {
  readonly refsFingerprint: string
  readonly mergeBase: string
}

interface CachedTargetBranch<T> {
  readonly key: string
  readonly value: T
}

export interface GitCapabilities {
  readonly version: string | null
  readonly major: number
  readonly minor: number
  readonly supportsWorktreePathFormat: boolean
  readonly supportsConfigShowScope: boolean
  readonly supportsMidx: boolean
  readonly supportsMaintenance: boolean
  readonly supportsRepackGeometricMidx: boolean
}

export function parseGitVersion(version: string | null): GitCapabilities {
  const match = version ? /^(\d+)\.(\d+)/.exec(version.trim()) : null
  if (!match) {
    // Default optimistically to modern Git; callers handle non-zero exit fallback cleanly.
    return {
      version,
      major: 2,
      minor: 34,
      supportsWorktreePathFormat: true,
      supportsConfigShowScope: true,
      supportsMidx: true,
      supportsMaintenance: true,
      supportsRepackGeometricMidx: true
    }
  }
  const major = Number.parseInt(match[1], 10)
  const minor = Number.parseInt(match[2], 10)
  const gte = (maj: number, min: number) => major > maj || (major === maj && minor >= min)
  return {
    version,
    major,
    minor,
    supportsWorktreePathFormat: gte(2, 23),
    supportsConfigShowScope: gte(2, 26),
    supportsMidx: gte(2, 20),
    supportsMaintenance: gte(2, 29),
    supportsRepackGeometricMidx: gte(2, 34)
  }
}

/**
 * Caches filesystem-fingerprinted Git metadata (config, merge-base, target-branch)
 * for one repository (`commonDir`).
 */
export class RepoMetaIndex {
  private readonly configCache = new Map<string, RepoConfigSnapshot>()
  private readonly mergeBaseCache = new Map<string, CachedMergeBase>()
  private readonly targetBranchCache = new Map<string, CachedTargetBranch<unknown>>()
  private showScopeSupported = true

  constructor(
    private readonly git: Git,
    readonly commonDir: string
  ) {}

  async configFingerprint(worktreeGitDir: string): Promise<string> {
    const home = homedir()
    const xdgHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config')
    const [localFp, worktreeFp, globalFp, xdgFp] = await Promise.all([
      fileFingerprint(path.join(this.commonDir, 'config')),
      fileFingerprint(path.join(worktreeGitDir, 'config.worktree')),
      fileFingerprint(path.join(home, '.gitconfig')),
      fileFingerprint(path.join(xdgHome, 'git', 'config'))
    ])
    return `${localFp}|${worktreeFp}|${globalFp}|${xdgFp}`
  }

  async refsFingerprint(
    worktreeGitDir: string,
    branch?: string | null,
    extraRefs?: readonly string[]
  ): Promise<string> {
    const probes = [
      fileFingerprint(path.join(worktreeGitDir, 'HEAD')),
      fileFingerprint(path.join(this.commonDir, 'packed-refs')),
      fileFingerprint(path.join(this.commonDir, 'refs', 'heads')),
      fileFingerprint(path.join(this.commonDir, 'refs', 'remotes', 'origin')),
      fileFingerprint(path.join(this.commonDir, 'refs', 'remotes', 'origin', 'HEAD')),
      fileFingerprint(path.join(this.commonDir, 'refs', 'heads', 'main')),
      fileFingerprint(path.join(this.commonDir, 'refs', 'heads', 'master')),
      fileFingerprint(path.join(this.commonDir, 'refs', 'remotes', 'origin', 'main')),
      fileFingerprint(path.join(this.commonDir, 'refs', 'remotes', 'origin', 'master'))
    ]
    if (branch && branch !== 'main' && branch !== 'master') {
      probes.push(fileFingerprint(path.join(this.commonDir, 'refs', 'heads', branch)))
    }
    if (extraRefs) {
      for (const ref of extraRefs) {
        if (ref.startsWith('refs/')) {
          probes.push(fileFingerprint(path.join(this.commonDir, ref)))
        } else if (ref) {
          probes.push(
            fileFingerprint(path.join(this.commonDir, 'refs', 'heads', ref)),
            fileFingerprint(path.join(this.commonDir, 'refs', 'remotes', ref))
          )
        }
      }
    }
    return (await Promise.all(probes)).join('|')
  }

  async getConfig(repo: GitRepo, signal?: AbortSignal): Promise<RepoConfigSnapshot> {
    const fp = await this.configFingerprint(repo.gitDir)
    const parts = fp.split('|')
    const hasWorktreeConfig = parts[1] !== 'none' && parts[1] !== 'missing'
    // Keep checkouts with `config.worktree` (including main checkout) isolated from shared entries.
    const cacheKey = hasWorktreeConfig ? `wt:${repo.gitDir}` : '__shared__'
    const normalizedFp = hasWorktreeConfig ? fp : `${parts[0]}|none|${parts[2]}|${parts[3]}`
    const canCache = parts[0] !== 'missing'
    if (canCache) {
      const cached = this.configCache.get(cacheKey)
      if (cached && cached.fingerprint === normalizedFp) return cached
    }

    let entries: readonly GitConfigEntry[]
    if (this.showScopeSupported) {
      try {
        const stdout = await this.git.run(['config', '--list', '--show-scope', '-z'], { cwd: repo.root, signal })
        entries = parseGitConfigShowScopeZ(stdout)
      } catch (error) {
        if (error instanceof GitCommandError && error.exitCode === 129) {
          this.showScopeSupported = false
          const stdout = await this.git.run(['config', '--list', '-z'], { cwd: repo.root, signal })
          entries = parseGitConfigListZ(stdout)
        } else {
          throw error
        }
      }
    } else {
      const stdout = await this.git.run(['config', '--list', '-z'], { cwd: repo.root, signal })
      entries = parseGitConfigListZ(stdout)
    }

    const snapshot = buildRepoConfigSnapshot(normalizedFp, entries)
    if (canCache) {
      if (this.configCache.size >= 32) this.configCache.clear()
      this.configCache.set(cacheKey, snapshot)
    }
    return snapshot
  }

  async getMergeBase(
    repo: GitRepo,
    targetRef: string,
    headOid: string | undefined,
    signal?: AbortSignal
  ): Promise<string> {
    const refsFp = await this.refsFingerprint(repo.gitDir, null, [targetRef])
    const canCache = Boolean(headOid) && !refsFp.startsWith('missing|')
    const cacheKey = `${headOid ?? 'HEAD'}\0${targetRef}`
    if (canCache) {
      const cached = this.mergeBaseCache.get(cacheKey)
      if (cached && cached.refsFingerprint === refsFp) return cached.mergeBase
    }

    let mergeBase: string
    let cacheable = false
    try {
      const out = await this.git.run(['merge-base', targetRef, 'HEAD'], { cwd: repo.root, signal })
      const trimmed = out.trim()
      if (trimmed) {
        mergeBase = trimmed
        cacheable = true
      } else {
        mergeBase = targetRef
      }
    } catch (error) {
      if (isAbortError(error, signal)) throw error
      mergeBase = targetRef
    }
    if (canCache && cacheable) {
      if (this.mergeBaseCache.size >= 64) this.mergeBaseCache.clear()
      this.mergeBaseCache.set(cacheKey, { refsFingerprint: refsFp, mergeBase })
    }
    return mergeBase
  }

  getCachedTargetBranch<T>(slotKey: string, fingerprintKey: string): T | undefined {
    const hit = this.targetBranchCache.get(slotKey)
    return hit && hit.key === fingerprintKey ? (hit.value as T) : undefined
  }

  setCachedTargetBranch<T>(slotKey: string, fingerprintKey: string, value: T): void {
    if (this.targetBranchCache.size >= 64) this.targetBranchCache.clear()
    this.targetBranchCache.set(slotKey, { key: fingerprintKey, value })
  }

  invalidate(): void {
    this.configCache.clear()
    this.mergeBaseCache.clear()
    this.targetBranchCache.clear()
  }
}

/** Singleton coordinator per canonical Git repository (`commonDir`). */
export class RepoEngine {
  readonly repoKey: string
  readonly scheduler: RepoScheduler
  readonly meta: RepoMetaIndex
  private readonly trackers = new Map<string, CheckoutTracker>()
  private readonly workspacePaths = new Set<string>()
  private lastAccessAt = Date.now()
  private disposed = false

  constructor(
    readonly commonDir: string,
    git: Git,
    globalReads: GlobalReadSemaphore,
    opts?: { readonly maxRepoReads?: number }
  ) {
    const normalized = process.platform === 'win32' ? commonDir.toLowerCase() : commonDir
    this.repoKey = createHash('sha256').update(normalized).digest('hex').slice(0, 16)
    this.scheduler = new RepoScheduler(globalReads, opts?.maxRepoReads)
    this.meta = new RepoMetaIndex(git, commonDir)
  }

  touch(): void {
    this.lastAccessAt = Date.now()
  }

  get idleDurationMs(): number {
    return Date.now() - this.lastAccessAt
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  tracker(worktreeRoot: string, worktreeGitDir: string): CheckoutTracker {
    this.touch()
    const key = normalizeWorkspaceKeyPath(worktreeRoot)
    this.workspacePaths.add(key)
    let existing = this.trackers.get(key)
    if (!existing) {
      existing = new CheckoutTracker(worktreeRoot, worktreeGitDir)
      this.trackers.set(key, existing)
    }
    return existing
  }

  recordWorkspacePath(workspacePath: string): void {
    this.workspacePaths.add(normalizeWorkspaceKeyPath(workspacePath))
  }

  /** Returns all normalized workspace and checkout roots associated with this repository engine. */
  getTrackedWorkspaces(): readonly string[] {
    return [...this.workspacePaths]
  }

  invalidateCheckout(worktreeRoot?: string): void {
    this.meta.invalidate()
    if (worktreeRoot) {
      const key = normalizeWorkspaceKeyPath(worktreeRoot)
      this.trackers.get(key)?.invalidate()
      return
    }
    for (const tracker of this.trackers.values()) {
      tracker.invalidate()
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.scheduler.dispose()
    this.meta.invalidate()
    this.trackers.clear()
    this.workspacePaths.clear()
  }
}

export interface RepoEngineRegistryOptions {
  readonly maxRepoReads?: number
  readonly maxGlobalReads?: number
  readonly idleEvictMs?: number
  readonly onRepoResolved?: (repo: GitRepo, engine: RepoEngine) => void
  readonly onEngineEvicted?: (commonDir: string) => void
}

interface CachedRepoEntry {
  readonly repo: GitRepo
  readonly dotGitPath: string
  readonly dotGitFingerprint: string
}

/**
 * Activation-scoped registry of `RepoEngine` singletons keyed by canonical `commonDir`,
 * paired with filesystem-validated `resolveRepo` caching and idle eviction.
 */
export class RepoEngineRegistry {
  readonly globalReads: GlobalReadSemaphore
  private readonly engines = new Map<string, RepoEngine>()
  private readonly repoPathCache = new Map<string, CachedRepoEntry>()
  private readonly maxRepoReads: number
  private readonly idleEvictMs: number
  private readonly onRepoResolved?: (repo: GitRepo, engine: RepoEngine) => void
  private readonly onEngineEvicted?: (commonDir: string) => void
  private readonly sweepTimer: ReturnType<typeof setInterval> | null
  private capabilitiesPromise: Promise<GitCapabilities> | null = null
  private disposed = false

  constructor(
    private readonly git: Git,
    opts?: RepoEngineRegistryOptions
  ) {
    this.maxRepoReads = opts?.maxRepoReads ?? DEFAULT_MAX_REPO_READS
    this.idleEvictMs = opts?.idleEvictMs ?? DEFAULT_IDLE_EVICT_MS
    this.onRepoResolved = opts?.onRepoResolved
    this.onEngineEvicted = opts?.onEngineEvicted
    this.globalReads = new GlobalReadSemaphore(opts?.maxGlobalReads ?? DEFAULT_MAX_GLOBAL_READS)
    if (this.idleEvictMs > 0) {
      this.sweepTimer = setInterval(() => this.evictIdleEngines(), Math.min(this.idleEvictMs, 60_000))
      this.sweepTimer.unref?.()
    } else {
      this.sweepTimer = null
    }
  }

  get size(): number {
    return this.engines.size
  }

  getGitCapabilities(signal?: AbortSignal): Promise<GitCapabilities> {
    if (!this.capabilitiesPromise) {
      this.capabilitiesPromise = this.git
        .getEnvironmentStatus(signal)
        .then((status) => parseGitVersion(status.version))
        .catch(() => parseGitVersion(null))
    }
    return this.capabilitiesPromise
  }

  async resolveRepo(cwd: string, signal?: AbortSignal): Promise<GitRepo | null> {
    const cacheKey = cwd
    const cached = this.repoPathCache.get(cacheKey)
    if (cached) {
      const [currentFp, nearerExists] = await Promise.all([
        fileFingerprint(cached.dotGitPath),
        hasNearerDotGit(cwd, cached.repo.root)
      ])
      if (!nearerExists && currentFp !== 'missing' && currentFp === cached.dotGitFingerprint) {
        return cached.repo
      }
      this.repoPathCache.delete(cacheKey)
    }

    const repo = await resolveRepoFast(this.git, cwd, signal)
    if (!repo) return null

    const dotGitPath = path.join(repo.root, '.git')
    const dotGitFingerprint = await fileFingerprint(dotGitPath)
    if (dotGitFingerprint !== 'missing') {
      if (this.repoPathCache.size >= 128) this.repoPathCache.clear()
      this.repoPathCache.set(cacheKey, { repo, dotGitPath, dotGitFingerprint })
    }
    return repo
  }

  async getEngineForRepo(repo: GitRepo): Promise<RepoEngine> {
    const canonical = await realpath(repo.commonDir).catch(() => path.resolve(repo.commonDir))
    const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical
    let engine = this.engines.get(key)
    if (!engine || engine.isDisposed) {
      engine = new RepoEngine(canonical, this.git, this.globalReads, { maxRepoReads: this.maxRepoReads })
      this.engines.set(key, engine)
    }
    engine.touch()
    return engine
  }

  async resolve(cwd: string, signal?: AbortSignal): Promise<{ repo: GitRepo; engine: RepoEngine } | null> {
    const repo = await this.resolveRepo(cwd, signal)
    if (!repo) return null
    const engine = await this.getEngineForRepo(repo)
    engine.recordWorkspacePath(cwd)
    engine.recordWorkspacePath(repo.root)
    this.onRepoResolved?.(repo, engine)
    return { repo, engine }
  }

  getEngineByCommonDir(commonDir: string): RepoEngine | undefined {
    const normalized = process.platform === 'win32' ? commonDir.toLowerCase() : commonDir
    const exact = this.engines.get(normalized)
    if (exact) return exact
    const key = normalizeWorkspaceKeyPath(commonDir)
    return this.engines.get(process.platform === 'win32' ? key.toLowerCase() : key)
  }

  invalidate(cwd?: string): void {
    if (!cwd) {
      this.repoPathCache.clear()
      for (const engine of this.engines.values()) engine.invalidateCheckout()
      return
    }
    const normalized = normalizeWorkspaceKeyPath(cwd)
    const cached = this.repoPathCache.get(cwd)
    for (const [entryKey, entry] of this.repoPathCache) {
      const entryKeyNorm = normalizeWorkspaceKeyPath(entryKey)
      const entryRootNorm = normalizeWorkspaceKeyPath(entry.repo.root)
      if (
        entryKeyNorm === normalized ||
        entryRootNorm === normalized ||
        entryKeyNorm.startsWith(`${normalized}${path.sep}`) ||
        normalized.startsWith(`${entryRootNorm}${path.sep}`)
      ) {
        this.repoPathCache.delete(entryKey)
      }
    }
    if (cached) {
      const key = process.platform === 'win32' ? cached.repo.commonDir.toLowerCase() : cached.repo.commonDir
      const engine = this.engines.get(key)
      engine?.invalidateCheckout(cached.repo.root)
      return
    }
    // If cwd was not cached directly, invalidate matching engines conservatively.
    for (const engine of this.engines.values()) {
      engine.invalidateCheckout(normalized)
    }
  }

  evictIdleEngines(): void {
    for (const [key, engine] of this.engines) {
      if (engine.scheduler.isIdle && engine.idleDurationMs >= this.idleEvictMs) {
        const commonDir = engine.commonDir
        engine.dispose()
        this.engines.delete(key)
        this.onEngineEvicted?.(commonDir)
      }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.sweepTimer) clearInterval(this.sweepTimer)
    for (const engine of this.engines.values()) engine.dispose()
    this.engines.clear()
    this.repoPathCache.clear()
    this.globalReads.dispose()
  }
}

/** Checks whether a `.git` directory or linked gitdir uses the experimental reftable backend. */
export async function detectReftableBackend(commonDir: string): Promise<boolean> {
  try {
    const info = await lstat(path.join(commonDir, 'reftable'))
    return info.isDirectory()
  } catch {
    return false
  }
}

/** Reads `<gitDir>/HEAD` directly when the repository uses standard files-backed refs. */
export async function readHeadFileFast(
  gitDir: string
): Promise<
  | { readonly kind: 'branch'; readonly name: string; readonly fullRef: string }
  | { readonly kind: 'detached'; readonly sha: string }
  | null
> {
  try {
    const raw = (await readFile(path.join(gitDir, 'HEAD'), 'utf8')).replace(/\r?\n$/, '')
    if (!raw) return null
    if (raw.startsWith('ref: ')) {
      const target = raw.slice('ref: '.length).trim()
      if (target.startsWith('refs/heads/')) {
        const name = target.slice('refs/heads/'.length)
        return name ? { kind: 'branch', name, fullRef: target } : null
      }
      return null
    }
    if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(raw)) {
      return { kind: 'detached', sha: raw }
    }
    return null
  } catch {
    return null
  }
}
