import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

import { type Git, GitCommandError } from './git'
import { type GitRepo, normalizeWorkspaceKeyPath } from './repo'
import type { RepoEngineRegistry } from './repoEngine'
import { type PorcelainEntry, readPorcelainV2Status } from './status'

export const EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
export const EMPTY_TREE_OID_SHA256 = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321'
export const DEFAULT_MAX_UNTRACKED_FILE_BYTES = 5 * 1024 * 1024

type GitObjectFormat = 'sha1' | 'sha256'

const SHADOW_COMMIT_ENV = {
  GIT_AUTHOR_NAME: 'Cherry Studio Checkpoint',
  GIT_AUTHOR_EMAIL: 'checkpoint@cherry-studio.local',
  GIT_COMMITTER_NAME: 'Cherry Studio Checkpoint',
  GIT_COMMITTER_EMAIL: 'checkpoint@cherry-studio.local'
} as const

export interface ShadowCheckpointStorePaths {
  /** Durable directory for private shadow bare repositories (`ctx.paths.data/checkpoints`). */
  readonly checkpointsRoot: string
  /** Disposable directory for persistent warm shadow indexes (`ctx.paths.cache/vcs/shadow-indexes`). */
  readonly shadowIndexRoot: string
}

export interface CaptureWorktreeTreeInput {
  readonly maxFiles: number
  readonly timeoutMs: number
  readonly maxUntrackedFileBytes?: number
  /** Pre-collected status entries & HEAD OID when caller already inspected the checkout. */
  readonly knownHeadOid?: string | null
  readonly knownEntries?: readonly PorcelainEntry[]
  /**
   * Worktree-relative paths that must be captured unconditionally (bypassing `.gitignore` and byte caps),
   * used by pre-restore safety snapshots to preserve colliding ignored or oversized files.
   */
  readonly forceIncludePaths?: readonly string[]
}

export interface CaptureWorktreeTreeResult {
  readonly treeOid: string
  readonly headOid: string | null
  readonly shadowRepoDir: string
  readonly skippedOversizedPaths: readonly string[]
  readonly dirtyFingerprint: string
}

export interface ShadowCheckpointRecord {
  readonly ref: string
  readonly sessionId: string
  readonly checkpointId: string
  readonly commitOid: string
  readonly treeOid: string
  readonly createdAt: number
}

export interface RestoreCheckpointResult {
  readonly restoredTreeOid: string
  readonly safetyCheckpoint: ShadowCheckpointRecord
}

function repoKeyForCommonDir(canonicalCommonDir: string): string {
  const normalized = process.platform === 'win32' ? canonicalCommonDir.toLowerCase() : canonicalCommonDir
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16)
}

function worktreeHashForRoot(worktreeRoot: string): string {
  const normalized = normalizeWorkspaceKeyPath(worktreeRoot)
  const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

function sanitizeRefSegment(value: string): string {
  const cleaned = value.trim().replace(/[^a-zA-Z0-9._-]/g, '_')
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.startsWith('-') || cleaned.endsWith('.lock')) {
    return `id_${createHash('sha256').update(value).digest('hex').slice(0, 12)}`
  }
  return cleaned
}

function emptyTreeOidForFormat(format: GitObjectFormat): string {
  return format === 'sha256' ? EMPTY_TREE_OID_SHA256 : EMPTY_TREE_OID
}

async function detectRepoObjectFormat(commonDir: string): Promise<GitObjectFormat> {
  const configText = await readFile(path.join(commonDir, 'config'), 'utf8').catch(() => '')
  if (/^\s*objectformat\s*=\s*sha256\b/im.test(configText)) {
    return 'sha256'
  }
  return 'sha1'
}

async function computeDirtyFingerprint(
  root: string,
  entries: readonly PorcelainEntry[],
  maxUntrackedFileBytes: number,
  forceIncludePaths: readonly string[] = []
): Promise<string> {
  if (entries.length === 0 && forceIncludePaths.length === 0) return `clean:${maxUntrackedFileBytes}`
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path))
  const parts = await Promise.all(
    sorted.map(async (entry) => {
      const info = await lstat(path.join(root, entry.path), { bigint: true }).catch(() => null)
      // Include file mode bits so executable-permission or symlink changes never hit a stale tree.
      const statPart = info ? `${info.mode}:${info.size}:${info.mtimeNs}` : 'missing'
      return `${entry.index}${entry.worktree}:${entry.path}:${statPart}`
    })
  )
  const extraParts = await Promise.all(
    [...forceIncludePaths].sort().map(async (p) => {
      const info = await lstat(path.join(root, p), { bigint: true }).catch(() => null)
      const statPart = info ? `${info.mode}:${info.size}:${info.mtimeNs}` : 'missing'
      return `F:${p}:${statPart}`
    })
  )
  return createHash('sha1')
    .update(`cap=${maxUntrackedFileBytes}\0${parts.join('\0')}\0${extraParts.join('\0')}`)
    .digest('hex')
    .slice(0, 20)
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await lstat(target)
    return true
  } catch {
    return false
  }
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

const DEFAULT_SHADOW_GC_INTERVAL_MS = 60 * 60 * 1000

async function collectCollidingPathsOnDisk(
  root: string,
  targetPaths: readonly string[]
): Promise<{ readonly paths: readonly string[]; readonly blockedReason?: string }> {
  const colliding = new Set<string>()
  const visitedDirs = new Set<string>()

  const walkDirectory = async (relDir: string): Promise<string | null> => {
    if (visitedDirs.has(relDir)) return null
    visitedDirs.add(relDir)
    const entries = await readdir(path.join(root, relDir), { withFileTypes: true }).catch(() => null)
    if (!entries) return `Directory "${relDir}" is unreadable`
    for (const entry of entries) {
      const childRel = `${relDir}/${entry.name}`
      if (entry.name === '.git') {
        return `Directory "${relDir}" contains a nested Git repository (${childRel})`
      }
      if (entry.isSymbolicLink() || entry.isFile()) {
        colliding.add(childRel)
      } else if (entry.isDirectory()) {
        const blocked = await walkDirectory(childRel)
        if (blocked) return blocked
      } else {
        return `Unsupported file type at colliding path "${childRel}"`
      }
    }
    return null
  }

  const checkedAncestors = new Set<string>()
  for (const relPath of targetPaths) {
    // Check every parent directory component in case a regular file or symlink replaced a directory.
    const segments = relPath.split('/')
    for (let i = 1; i < segments.length; i++) {
      const ancestor = segments.slice(0, i).join('/')
      if (checkedAncestors.has(ancestor)) continue
      checkedAncestors.add(ancestor)
      const ancestorInfo = await lstat(path.join(root, ancestor)).catch(() => null)
      if (ancestorInfo && !ancestorInfo.isDirectory()) {
        colliding.add(ancestor)
      }
    }

    const info = await lstat(path.join(root, relPath)).catch(() => null)
    if (!info) continue
    if (info.isDirectory()) {
      // Target file/symlink collides with an existing directory: back up every file/symlink inside it.
      const blocked = await walkDirectory(relPath)
      if (blocked) return { paths: [...colliding], blockedReason: blocked }
    } else {
      colliding.add(relPath)
    }
  }

  return { paths: [...colliding] }
}

interface CachedCapture {
  readonly commonDir: string
  readonly headOid: string | null
  readonly dirtyFingerprint: string
  readonly treeOid: string
  readonly skippedOversizedPaths: readonly string[]
}

/**
 * Manages plugin-private shadow bare repositories (`ctx.paths.data/checkpoints/<repoKey>.git`)
 * linked read-only to user `<commonDir>/objects` via `objects/info/alternates`, paired with
 * persistent warm shadow indexes under `ctx.paths.cache/vcs/shadow-indexes/`.
 *
 * Never writes blobs, trees, commits, or refs into user `<commonDir>`.
 */
export class ShadowCheckpointStore {
  private readonly initLocks = new Map<string, Promise<string>>()
  private readonly objectFormatByRepoKey = new Map<string, GitObjectFormat>()
  private readonly headTreeCache = new Map<string, string>()
  private readonly seededHeadByIndex = new Map<string, string | null>()
  private readonly lastDirtyPathsByIndex = new Map<string, Set<string>>()
  private readonly lastCaptureByWorktree = new Map<string, CachedCapture>()
  private readonly lastShadowGcAt = new Map<string, number>()

  constructor(
    private readonly git: Git,
    private readonly paths: ShadowCheckpointStorePaths,
    private readonly engines?: RepoEngineRegistry
  ) {}

  async shadowRepoDirForCommonDir(commonDir: string): Promise<string> {
    const canonical = await realpath(commonDir).catch(() => path.resolve(commonDir))
    return path.join(this.paths.checkpointsRoot, `${repoKeyForCommonDir(canonical)}.git`)
  }

  async shadowIndexPathForCheckout(commonDir: string, worktreeRoot: string): Promise<string> {
    const canonical = await realpath(commonDir).catch(() => path.resolve(commonDir))
    return path.join(
      this.paths.shadowIndexRoot,
      repoKeyForCommonDir(canonical),
      `${worktreeHashForRoot(worktreeRoot)}.index`
    )
  }

  /**
   * Ensures the shadow bare repo exists (matching the user repository's object format) and its
   * `objects/info/alternates` points to the repository's current canonical `<commonDir>/objects`.
   */
  async ensureShadowRepo(commonDir: string, signal?: AbortSignal): Promise<string> {
    const canonicalCommonDir = await realpath(commonDir).catch(() => path.resolve(commonDir))
    const key = repoKeyForCommonDir(canonicalCommonDir)
    const pending = this.initLocks.get(key)
    if (pending) return pending

    const work = (async () => {
      const shadowDir = path.join(this.paths.checkpointsRoot, `${key}.git`)
      const headPath = path.join(shadowDir, 'HEAD')
      const objectsDir = path.join(shadowDir, 'objects')
      const userObjectsDir = await realpath(path.join(canonicalCommonDir, 'objects')).catch(() =>
        path.join(canonicalCommonDir, 'objects')
      )
      const objectFormat = await detectRepoObjectFormat(canonicalCommonDir)
      this.objectFormatByRepoKey.set(key, objectFormat)

      if (!(await fileExists(headPath)) || !(await fileExists(objectsDir))) {
        await mkdir(shadowDir, { recursive: true })
        const initArgs = ['-c', 'init.defaultBranch=main', 'init', '--bare', '--quiet']
        if (objectFormat === 'sha256') {
          initArgs.push('--object-format=sha256')
        }
        initArgs.push(shadowDir)
        await this.git.run(initArgs, {
          cwd: shadowDir,
          signal,
          timeoutMs: 15_000,
          skipHooks: true
        })
        await this.git
          .run(['--git-dir', shadowDir, 'config', '--local', 'gc.auto', '0'], {
            cwd: shadowDir,
            signal,
            timeoutMs: 10_000
          })
          .catch(() => {})
      }

      const infoDir = path.join(objectsDir, 'info')
      const alternatesPath = path.join(infoDir, 'alternates')
      const expectedLine = `${userObjectsDir}\n`
      const current = await readFile(alternatesPath, 'utf8').catch(() => '')
      if (current !== expectedLine) {
        await mkdir(infoDir, { recursive: true })
        await writeFile(alternatesPath, expectedLine, 'utf8')
      }
      return shadowDir
    })().finally(() => {
      if (this.initLocks.get(key) === work) this.initLocks.delete(key)
    })

    this.initLocks.set(key, work)
    return work
  }

  /**
   * Anchors retained turn-snapshot tree OIDs under `refs/cherry/turns/...` inside the shadow bare
   * repository so `pruneCheckpoints` GC never reclaims objects still referenced by saved turns.
   */
  async anchorTurnTrees(
    repo: GitRepo,
    turnId: string,
    treeOids: readonly string[],
    signal?: AbortSignal
  ): Promise<void> {
    const distinct = [...new Set(treeOids.filter(Boolean))]
    if (distinct.length === 0) return
    const shadowRepoDir = await this.ensureShadowRepo(repo.commonDir, signal)
    const wtHash = worktreeHashForRoot(repo.root)
    const safeTurn = sanitizeRefSegment(turnId)
    const commands = distinct
      .map((oid, idx) => `update refs/cherry/turns/${wtHash}/${safeTurn}/${idx} ${oid}\n`)
      .join('')
    await this.git
      .run(['--git-dir', shadowRepoDir, 'update-ref', '--stdin'], {
        cwd: shadowRepoDir,
        signal,
        input: commands,
        timeoutMs: 10_000
      })
      .catch(() => {})
  }

  /** Releases shadow GC anchor refs for evicted turns so subsequent shadow GC can reclaim them. */
  async releaseTurnTrees(repo: GitRepo, turnIds: readonly string[], signal?: AbortSignal): Promise<void> {
    if (turnIds.length === 0) return
    const shadowRepoDir = await this.ensureShadowRepo(repo.commonDir, signal)
    const wtHash = worktreeHashForRoot(repo.root)
    const prefixes = turnIds.map((id) => `refs/cherry/turns/${wtHash}/${sanitizeRefSegment(id)}/`)
    const stdout = await this.git
      .run(['--git-dir', shadowRepoDir, 'for-each-ref', '--format=%(refname)', ...prefixes], {
        cwd: shadowRepoDir,
        signal,
        timeoutMs: 10_000
      })
      .catch(() => '')
    const refs = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    if (refs.length === 0) return
    const commands = refs.map((ref) => `delete ${ref}\n`).join('')
    await this.git
      .run(['--git-dir', shadowRepoDir, 'update-ref', '--stdin'], {
        cwd: shadowRepoDir,
        signal,
        input: commands,
        timeoutMs: 10_000
      })
      .catch(() => {})
  }

  /**
   * Captures the working tree of `repo` into the shadow bare repository without touching
   * user `<commonDir>/objects`, user `.git/index`, or `HEAD`.
   */
  async captureWorktreeTree(
    repo: GitRepo,
    input: CaptureWorktreeTreeInput,
    signal?: AbortSignal
  ): Promise<CaptureWorktreeTreeResult> {
    const deadline = Date.now() + input.timeoutMs
    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(), input.timeoutMs)
    const effectiveSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal

    const remainingMs = (): number => {
      if (timeoutController.signal.aborted) {
        throw new PluginError(PluginErrorCode.TIMEOUT, `Tree snapshot timed out after ${input.timeoutMs}ms`, {
          outcome: 'unknown'
        })
      }
      const left = deadline - Date.now()
      if (left <= 0) {
        timeoutController.abort()
        throw new PluginError(PluginErrorCode.TIMEOUT, `Tree snapshot timed out after ${input.timeoutMs}ms`, {
          outcome: 'unknown'
        })
      }
      return left
    }

    try {
      const canonicalCommonDir = await realpath(repo.commonDir).catch(() => path.resolve(repo.commonDir))
      const repoKey = repoKeyForCommonDir(canonicalCommonDir)
      const shadowRepoDir = await this.ensureShadowRepo(canonicalCommonDir, effectiveSignal)
      const objectFormat = this.objectFormatByRepoKey.get(repoKey) ?? 'sha1'
      const emptyTreeOid = emptyTreeOidForFormat(objectFormat)
      const maxUntrackedBytes = input.maxUntrackedFileBytes ?? DEFAULT_MAX_UNTRACKED_FILE_BYTES
      const forceIncludePaths = input.forceIncludePaths ? [...new Set(input.forceIncludePaths)] : []
      const forceIncludeSet = new Set(forceIncludePaths)

      let headOid: string | null
      let entries: readonly PorcelainEntry[]
      if (input.knownEntries !== undefined && input.knownHeadOid !== undefined) {
        entries = input.knownEntries
        headOid = input.knownHeadOid
      } else {
        const status = await readPorcelainV2Status(this.git, repo.root, effectiveSignal, {
          timeoutMs: remainingMs()
        })
        entries = status.entries
        headOid = status.headOid ?? null
      }

      if (entries.length > input.maxFiles) {
        throw new PluginError(
          PluginErrorCode.QUOTA_EXCEEDED,
          `Working tree has ${entries.length} changed paths, over the ${input.maxFiles} limit`,
          { outcome: 'response-received' }
        )
      }

      const worktreeKey = normalizeWorkspaceKeyPath(repo.root)

      // Fast path: clean working tree with no forced-include paths resolves directly to HEAD^{tree}.
      if (entries.length === 0 && forceIncludePaths.length === 0) {
        const cleanFp = `clean:${maxUntrackedBytes}`
        if (!headOid) {
          this.lastCaptureByWorktree.set(worktreeKey, {
            commonDir: canonicalCommonDir,
            headOid: null,
            dirtyFingerprint: cleanFp,
            treeOid: emptyTreeOid,
            skippedOversizedPaths: []
          })
          return {
            treeOid: emptyTreeOid,
            headOid: null,
            shadowRepoDir,
            skippedOversizedPaths: [],
            dirtyFingerprint: cleanFp
          }
        }
        const headTreeKey = `${repoKey}:${headOid}`
        let headTree = this.headTreeCache.get(headTreeKey)
        if (!headTree) {
          headTree = (
            await this.git.run(['--git-dir', shadowRepoDir, 'rev-parse', '--verify', `${headOid}^{tree}`], {
              cwd: repo.root,
              signal: effectiveSignal,
              timeoutMs: remainingMs()
            })
          ).trim()
          if (this.headTreeCache.size >= 256) this.headTreeCache.clear()
          this.headTreeCache.set(headTreeKey, headTree)
        }
        this.lastCaptureByWorktree.set(worktreeKey, {
          commonDir: canonicalCommonDir,
          headOid,
          dirtyFingerprint: cleanFp,
          treeOid: headTree,
          skippedOversizedPaths: []
        })
        return {
          treeOid: headTree,
          headOid,
          shadowRepoDir,
          skippedOversizedPaths: [],
          dirtyFingerprint: cleanFp
        }
      }

      // Fast path: unchanged dirty file fingerprint (including mode bits and byte cap) reuses prior tree OID.
      const dirtyFingerprint = await computeDirtyFingerprint(repo.root, entries, maxUntrackedBytes, forceIncludePaths)
      const prev = this.lastCaptureByWorktree.get(worktreeKey)
      if (
        forceIncludePaths.length === 0 &&
        prev &&
        prev.headOid === headOid &&
        prev.dirtyFingerprint === dirtyFingerprint
      ) {
        return {
          treeOid: prev.treeOid,
          headOid,
          shadowRepoDir,
          skippedOversizedPaths: prev.skippedOversizedPaths,
          dirtyFingerprint
        }
      }

      // Partition every path by actual disk presence and eligibility so tracked edits, renames,
      // staged-then-deleted paths, newly ignored files, and oversized files are handled cleanly.
      const shadowIndexPath = await this.shadowIndexPathForCheckout(canonicalCommonDir, repo.root)
      const prevStagedSet = this.lastDirtyPathsByIndex.get(shadowIndexPath)
      const skippedOversizedPaths: string[] = []
      const presentToStage = new Set<string>()
      const absentToRemove = new Set<string>()
      const currentSeenPaths = new Set<string>()

      for (const entry of entries) {
        currentSeenPaths.add(entry.path)
        const info = await lstat(path.join(repo.root, entry.path)).catch(() => null)
        if (entry.untracked) {
          if (!info) {
            if (prevStagedSet?.has(entry.path)) absentToRemove.add(entry.path)
          } else if (info.isFile() && info.size > maxUntrackedBytes && !forceIncludeSet.has(entry.path)) {
            skippedOversizedPaths.push(entry.path)
            // Only invoke `rm --cached` if this file was previously staged in the warm shadow index.
            if (prevStagedSet?.has(entry.path)) absentToRemove.add(entry.path)
          } else {
            presentToStage.add(entry.path)
          }
        } else {
          if (info && !info.isDirectory()) {
            presentToStage.add(entry.path)
          } else {
            // Handles deleted tracked files, staged additions removed from disk (`AD`),
            // and tracked files replaced by a directory on disk.
            absentToRemove.add(entry.path)
          }
          if (entry.previousPath) {
            currentSeenPaths.add(entry.previousPath)
            const prevInfo = await lstat(path.join(repo.root, entry.previousPath)).catch(() => null)
            if (prevInfo && !prevInfo.isDirectory()) presentToStage.add(entry.previousPath)
            else absentToRemove.add(entry.previousPath)
          }
        }
      }

      for (const forced of forceIncludePaths) {
        currentSeenPaths.add(forced)
        const info = await lstat(path.join(repo.root, forced)).catch(() => null)
        if (info && !info.isDirectory()) {
          absentToRemove.delete(forced)
          presentToStage.add(forced)
          // Clear any file-vs-directory ancestor conflict in the warm shadow index before staging.
          const segments = forced.split('/')
          for (let i = 1; i < segments.length; i++) {
            const ancestor = segments.slice(0, i).join('/')
            if (!presentToStage.has(ancestor)) absentToRemove.add(ancestor)
          }
        }
      }

      const captureWithIndex = async (forceRebuild: boolean): Promise<string> => {
        await mkdir(path.dirname(shadowIndexPath), { recursive: true })
        const indexExists = !forceRebuild && (await fileExists(shadowIndexPath))
        const seededHead = this.seededHeadByIndex.get(shadowIndexPath)
        const needsSeed = forceRebuild || !indexExists || seededHead !== headOid

        const shadowEnv = {
          GIT_DIR: shadowRepoDir,
          GIT_WORK_TREE: repo.root,
          GIT_INDEX_FILE: shadowIndexPath,
          // Cherry owns this private shadow index exclusively; keep its stat cache warm.
          GIT_OPTIONAL_LOCKS: '1'
        }
        const runShadow = (args: readonly string[], extra?: { readonly input?: string }) =>
          this.git.run(args, {
            cwd: repo.root,
            signal: effectiveSignal,
            env: shadowEnv,
            timeoutMs: remainingMs(),
            skipHooks: true,
            ...(extra?.input !== undefined ? { input: extra.input } : {})
          })

        if (needsSeed) {
          if (forceRebuild || !headOid) {
            await rm(shadowIndexPath, { force: true }).catch(() => {})
          }
          if (headOid) {
            await runShadow(['read-tree', headOid])
          }
          this.seededHeadByIndex.set(shadowIndexPath, headOid)
          this.lastDirtyPathsByIndex.delete(shadowIndexPath)
        }

        const prevDirtySet = this.lastDirtyPathsByIndex.get(shadowIndexPath)
        const revertedOrNewlyIgnored: string[] = []
        if (prevDirtySet) {
          for (const p of prevDirtySet) {
            if (!currentSeenPaths.has(p)) {
              revertedOrNewlyIgnored.push(p)
            }
          }
        }

        // Remove absent tracked paths, oversized untracked paths, and previously-dirty paths
        // that disappeared or became `.gitignore`d so stale shadow-only entries never leak.
        const toRemoveFromIndex = [...new Set([...absentToRemove, ...revertedOrNewlyIgnored])]
        if (toRemoveFromIndex.length > 0) {
          for (const batch of chunkArray(toRemoveFromIndex, 200)) {
            await runShadow(['--literal-pathspecs', 'rm', '-f', '--cached', '--ignore-unmatch', '--', ...batch])
          }
        }

        // Restore any reverted paths that exist in HEAD back to their HEAD index entry.
        if (headOid && revertedOrNewlyIgnored.length > 0) {
          const inHead: string[] = []
          for (const batch of chunkArray(revertedOrNewlyIgnored, 200)) {
            const lsOut = await runShadow([
              '--literal-pathspecs',
              'ls-tree',
              '-z',
              '--name-only',
              headOid,
              '--',
              ...batch
            ])
            for (const item of lsOut.split('\0')) {
              if (item) inHead.push(item)
            }
          }
          for (const batch of chunkArray(inHead, 200)) {
            await runShadow(['--literal-pathspecs', 'reset', headOid, '--', ...batch])
          }
        }

        if (presentToStage.size > 0) {
          await runShadow(['--literal-pathspecs', 'add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], {
            input: `${[...presentToStage].join('\0')}\0`
          })
        }

        // Remember staged and removed-tracked paths so subsequent captures reconcile newly ignored or reverted files.
        const nextDirtySet = new Set<string>(presentToStage)
        for (const p of absentToRemove) {
          if (!skippedOversizedPaths.includes(p)) nextDirtySet.add(p)
        }
        this.lastDirtyPathsByIndex.set(shadowIndexPath, nextDirtySet)
        return (await runShadow(['write-tree'])).trim()
      }

      let treeOid: string
      try {
        treeOid = await captureWithIndex(false)
      } catch (error) {
        if (timeoutController.signal.aborted || signal?.aborted) throw error
        // Rebuild a corrupt or truncated shadow index once before surfacing the error.
        this.seededHeadByIndex.delete(shadowIndexPath)
        this.lastDirtyPathsByIndex.delete(shadowIndexPath)
        treeOid = await captureWithIndex(true)
      }

      if (forceIncludePaths.length === 0) {
        this.lastCaptureByWorktree.set(worktreeKey, {
          commonDir: canonicalCommonDir,
          headOid,
          dirtyFingerprint,
          treeOid,
          skippedOversizedPaths
        })
      }
      return { treeOid, headOid, shadowRepoDir, skippedOversizedPaths, dirtyFingerprint }
    } catch (error) {
      if (timeoutController.signal.aborted && !(error instanceof PluginError)) {
        throw new PluginError(PluginErrorCode.TIMEOUT, `Tree snapshot timed out after ${input.timeoutMs}ms`, {
          outcome: 'unknown',
          cause: error
        })
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Anchors a captured tree OID as a commit + private ref inside the shadow bare repository
   * (`refs/cherry/checkpoints/<session>/<checkpoint>`). Never touches user refs or reflogs.
   */
  async createCheckpoint(
    repo: GitRepo,
    input: {
      readonly sessionId: string
      readonly checkpointId: string
      readonly treeOid: string
      readonly parentCommitOid?: string
      readonly message?: string
    },
    signal?: AbortSignal
  ): Promise<ShadowCheckpointRecord> {
    const shadowRepoDir = await this.ensureShadowRepo(repo.commonDir, signal)
    const objType = (
      await this.git.run(['--git-dir', shadowRepoDir, 'cat-file', '-t', input.treeOid], {
        cwd: shadowRepoDir,
        signal,
        timeoutMs: 10_000
      })
    ).trim()
    if (objType !== 'tree') {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Expected tree OID, got ${objType}`, {
        outcome: 'response-received'
      })
    }

    const args = ['--git-dir', shadowRepoDir, 'commit-tree', input.treeOid]
    if (input.parentCommitOid) args.push('-p', input.parentCommitOid)
    args.push('-m', input.message ?? `Cherry checkpoint ${input.checkpointId}`)

    const commitOid = (
      await this.git.run(args, {
        cwd: shadowRepoDir,
        signal,
        env: SHADOW_COMMIT_ENV,
        timeoutMs: 15_000
      })
    ).trim()

    const safeSession = sanitizeRefSegment(input.sessionId)
    const safeId = sanitizeRefSegment(input.checkpointId)
    const ref = `refs/cherry/checkpoints/${safeSession}/${safeId}`
    await this.git.run(['--git-dir', shadowRepoDir, 'update-ref', ref, commitOid], {
      cwd: shadowRepoDir,
      signal,
      timeoutMs: 10_000
    })

    return {
      ref,
      sessionId: input.sessionId,
      checkpointId: input.checkpointId,
      commitOid,
      treeOid: input.treeOid,
      createdAt: Date.now()
    }
  }

  /** Lists anchored checkpoints for a session inside the shadow bare repository, newest first. */
  async listCheckpoints(
    repo: GitRepo,
    sessionId: string,
    signal?: AbortSignal
  ): Promise<readonly ShadowCheckpointRecord[]> {
    const shadowRepoDir = await this.ensureShadowRepo(repo.commonDir, signal)
    const safeSession = sanitizeRefSegment(sessionId)
    const prefix = `refs/cherry/checkpoints/${safeSession}/`
    const stdout = await this.git
      .run(
        [
          '--git-dir',
          shadowRepoDir,
          'for-each-ref',
          '--sort=-committerdate',
          '--format=%(refname)%09%(objectname)%09%(tree)%09%(committerdate:unix)',
          prefix
        ],
        { cwd: shadowRepoDir, signal, timeoutMs: 15_000 }
      )
      .catch(() => '')

    const items: ShadowCheckpointRecord[] = []
    for (const line of stdout.split('\n')) {
      if (!line.trim()) continue
      const [ref, commitOid, treeOid, unixRaw] = line.split('\t')
      if (!ref || !commitOid || !treeOid) continue
      const checkpointId = ref.slice(prefix.length)
      items.push({
        ref,
        sessionId,
        checkpointId,
        commitOid,
        treeOid,
        createdAt: (Number.parseInt(unixRaw ?? '0', 10) || 0) * 1000
      })
    }
    return items
  }

  /**
   * Restores the working tree of `repo` to an anchored checkpoint inside the shadow bare repo.
   * Captures a pre-restore safety checkpoint first (unconditionally backing up every colliding
   * ignored or oversized path that `read-tree` could overwrite), verifies all target objects are
   * reachable (repairing `alternates` within the store), refuses unresolved conflicts unless
   * confirmed, and never touches user `HEAD`, branch refs, user `.git/index`, or reflogs.
   */
  async restoreCheckpoint(
    repo: GitRepo,
    input: {
      readonly sessionId: string
      readonly checkpointId: string
      readonly allowOverwriteConflicts?: boolean
      readonly maxFiles?: number
      readonly maxUntrackedFileBytes?: number
    },
    signal?: AbortSignal
  ): Promise<RestoreCheckpointResult> {
    const shadowRepoDir = await this.ensureShadowRepo(repo.commonDir, signal)

    if (!input.allowOverwriteConflicts) {
      const conflicts = await this.git
        .run(['ls-files', '-u', '-z'], { cwd: repo.root, signal, timeoutMs: 10_000 })
        .catch(() => '')
      if (conflicts.length > 0) {
        throw new PluginError(
          PluginErrorCode.CONFLICT,
          'Cannot restore checkpoint while unresolved merge conflicts exist',
          { outcome: 'response-received' }
        )
      }
    }

    const safeSession = sanitizeRefSegment(input.sessionId)
    const safeId = sanitizeRefSegment(input.checkpointId)
    const ref = `refs/cherry/checkpoints/${safeSession}/${safeId}`

    let targetTreeOid: string
    try {
      targetTreeOid = (
        await this.git.run(['--git-dir', shadowRepoDir, 'rev-parse', '--verify', `${ref}^{tree}`], {
          cwd: shadowRepoDir,
          signal,
          timeoutMs: 10_000
        })
      ).trim()
    } catch (error) {
      throw new PluginError(PluginErrorCode.NOT_FOUND, `Checkpoint "${input.checkpointId}" was not found`, {
        outcome: 'response-received',
        cause: error
      })
    }

    // Fail closed if any blob/tree referenced by the checkpoint is unreachable (e.g. after user-side `git gc`),
    // and collect target file paths so any colliding ignored/oversized file is backed up before overwriting.
    const targetPaths: string[] = []
    try {
      const lsOut = await this.git.run(['--git-dir', shadowRepoDir, 'ls-tree', '-r', '-z', targetTreeOid], {
        cwd: shadowRepoDir,
        signal,
        timeoutMs: 20_000
      })
      const oids: string[] = []
      for (const record of lsOut.split('\0')) {
        if (!record) continue
        const tab = record.indexOf('\t')
        if (tab < 0) continue
        const oid = record.slice(0, tab).split(' ')[2]
        const relPath = record.slice(tab + 1)
        if (oid) oids.push(oid)
        if (relPath) targetPaths.push(relPath)
      }
      if (oids.length > 0) {
        const batchOut = await this.git.run(['--git-dir', shadowRepoDir, 'cat-file', '--batch-check'], {
          cwd: shadowRepoDir,
          signal,
          input: `${oids.join('\n')}\n`,
          timeoutMs: 20_000
        })
        if (/ missing$/m.test(batchOut)) {
          throw new PluginError(
            PluginErrorCode.NOT_FOUND,
            'Checkpoint objects are missing from the repository object store',
            { outcome: 'response-received' }
          )
        }
      }
    } catch (error) {
      if (error instanceof PluginError) throw error
      throw new PluginError(PluginErrorCode.NOT_FOUND, 'Checkpoint tree is unreadable in the shadow object store', {
        outcome: 'response-received',
        cause: error
      })
    }

    // Detect every target path and ancestor component colliding on disk (including file-vs-directory
    // shape conflicts) so excluded or oversized content is backed up unconditionally before `read-tree`.
    const collisionScan = await collectCollidingPathsOnDisk(repo.root, targetPaths)
    if (collisionScan.blockedReason) {
      throw new PluginError(
        PluginErrorCode.CONFLICT,
        `Cannot safely back up colliding paths before restore: ${collisionScan.blockedReason}`,
        { outcome: 'response-received' }
      )
    }
    const collidingPathsOnDisk = collisionScan.paths

    // Capture an uncapped pre-restore safety checkpoint before touching any working-tree file.
    const safetySnap = await this.captureWorktreeTree(
      repo,
      {
        maxFiles: input.maxFiles ?? 10_000,
        timeoutMs: 30_000,
        maxUntrackedFileBytes: input.maxUntrackedFileBytes,
        forceIncludePaths: collidingPathsOnDisk
      },
      signal
    )

    // Verify every colliding path on disk is present in the safety tree before mutating the worktree.
    if (collidingPathsOnDisk.length > 0) {
      const safetyTreeLs = await this.git.run(
        ['--git-dir', shadowRepoDir, 'ls-tree', '-r', '-z', '--name-only', safetySnap.treeOid],
        { cwd: shadowRepoDir, signal, timeoutMs: 20_000 }
      )
      const safetyTreePaths = new Set(safetyTreeLs.split('\0').filter(Boolean))
      const missingBackup = collidingPathsOnDisk.find((p) => !safetyTreePaths.has(p))
      if (missingBackup) {
        throw new PluginError(
          PluginErrorCode.CONFLICT,
          `Pre-restore safety checkpoint could not capture colliding path "${missingBackup}"`,
          { outcome: 'response-received' }
        )
      }
    }
    const safetyCheckpoint = await this.createCheckpoint(
      repo,
      {
        sessionId: input.sessionId,
        checkpointId: `pre-restore-${Date.now()}-${randomUUID().slice(0, 8)}`,
        treeOid: safetySnap.treeOid,
        message: `Pre-restore safety checkpoint before ${input.checkpointId}`
      },
      signal
    )

    // Restore via a throwaway shadow index so user `.git/index` and `HEAD` remain completely untouched.
    const restoreIndexPath = path.join(this.paths.shadowIndexRoot, `restore-${randomUUID()}.index`)
    await mkdir(path.dirname(restoreIndexPath), { recursive: true })
    try {
      const restoreEnv = {
        GIT_DIR: shadowRepoDir,
        GIT_WORK_TREE: repo.root,
        GIT_INDEX_FILE: restoreIndexPath,
        GIT_OPTIONAL_LOCKS: '1'
      }
      await this.git.run(['read-tree', safetySnap.treeOid], {
        cwd: repo.root,
        signal,
        env: restoreEnv,
        timeoutMs: 20_000,
        skipHooks: true
      })
      await this.git.run(['read-tree', '--reset', '-u', targetTreeOid], {
        cwd: repo.root,
        signal,
        env: restoreEnv,
        timeoutMs: 30_000,
        skipHooks: true
      })
    } finally {
      await rm(restoreIndexPath, { force: true }).catch(() => {})
      this.lastCaptureByWorktree.delete(normalizeWorkspaceKeyPath(repo.root))
    }

    return { restoredTreeOid: targetTreeOid, safetyCheckpoint }
  }

  /**
   * Prunes old checkpoint refs and optionally runs `repack -ad` + `prune --expire=now`
   * strictly inside the plugin-private shadow bare repo (never touching user `<commonDir>`
   * and preserving all retained `refs/cherry/turns/*` turn-snapshot anchors).
   */
  async pruneCheckpoints(
    repo: GitRepo,
    opts?: {
      readonly maxPerSession?: number
      readonly maxAgeMs?: number
      readonly runGc?: boolean
      readonly now?: number
    },
    signal?: AbortSignal
  ): Promise<{ readonly deletedRefs: readonly string[] }> {
    const runPrune = async (runSignal?: AbortSignal): Promise<{ readonly deletedRefs: readonly string[] }> => {
      const canonicalCommonDir = await realpath(repo.commonDir).catch(() => path.resolve(repo.commonDir))
      const shadowRepoDir = await this.ensureShadowRepo(canonicalCommonDir, runSignal)
      const stdout = await this.git
        .run(
          [
            '--git-dir',
            shadowRepoDir,
            'for-each-ref',
            '--sort=-committerdate',
            '--format=%(refname)%09%(committerdate:unix)',
            'refs/cherry/checkpoints/'
          ],
          { cwd: shadowRepoDir, signal: runSignal, timeoutMs: 15_000 }
        )
        .catch(() => '')

      const bySession = new Map<string, Array<{ readonly ref: string; readonly createdAt: number }>>()
      for (const line of stdout.split('\n')) {
        if (!line.trim()) continue
        const [ref, unixRaw] = line.split('\t')
        if (!ref) continue
        const rest = ref.slice('refs/cherry/checkpoints/'.length)
        const slash = rest.indexOf('/')
        const sessionKey = slash > 0 ? rest.slice(0, slash) : rest
        const createdAt = (Number.parseInt(unixRaw ?? '0', 10) || 0) * 1000
        const list = bySession.get(sessionKey) ?? []
        list.push({ ref, createdAt })
        bySession.set(sessionKey, list)
      }

      const now = opts?.now ?? Date.now()
      const deletedRefs: string[] = []
      for (const entries of bySession.values()) {
        entries.forEach((entry, index) => {
          const overCount = opts?.maxPerSession !== undefined && index >= opts.maxPerSession
          const overAge = opts?.maxAgeMs !== undefined && now - entry.createdAt > opts.maxAgeMs
          if (overCount || overAge) deletedRefs.push(entry.ref)
        })
      }

      for (const ref of deletedRefs) {
        await this.git
          .run(['--git-dir', shadowRepoDir, 'update-ref', '-d', ref], {
            cwd: shadowRepoDir,
            signal: runSignal,
            timeoutMs: 10_000
          })
          .catch(() => {})
      }

      if (opts?.runGc !== false && deletedRefs.length > 0) {
        await this.runShadowGcUnlocked(canonicalCommonDir, shadowRepoDir, runSignal)
      }

      return { deletedRefs }
    }

    if (this.engines) {
      const engine = await this.engines.getEngineForRepo(repo)
      return engine.scheduler.runWrite((runSignal) => runPrune(runSignal), signal)
    }
    return runPrune(signal)
  }

  /**
   * Runs throttled, idle-only `repack -ad` + `prune --expire=now` strictly inside the shadow
   * bare repo to reclaim objects released by evicted turn snapshots while preserving all live
   * `refs/cherry/turns/*` and `refs/cherry/checkpoints/*` anchors.
   */
  async gcShadowRepo(
    repo: GitRepo,
    opts?: { readonly force?: boolean; readonly minIntervalMs?: number; readonly now?: number },
    signal?: AbortSignal
  ): Promise<boolean> {
    const canonicalCommonDir = await realpath(repo.commonDir).catch(() => path.resolve(repo.commonDir))
    const currentTime = opts?.now ?? Date.now()
    const minIntervalMs = opts?.minIntervalMs ?? DEFAULT_SHADOW_GC_INTERVAL_MS
    const lastRun = this.lastShadowGcAt.get(canonicalCommonDir) ?? 0
    if (!opts?.force && lastRun > 0 && currentTime - lastRun < minIntervalMs) {
      return false
    }

    const execute = async (runSignal?: AbortSignal): Promise<boolean> => {
      const shadowRepoDir = await this.ensureShadowRepo(canonicalCommonDir, runSignal)
      this.lastShadowGcAt.set(canonicalCommonDir, currentTime)
      await this.runShadowGcUnlocked(canonicalCommonDir, shadowRepoDir, runSignal)
      return true
    }

    if (this.engines) {
      const engine = await this.engines.getEngineForRepo(repo)
      if (!opts?.force && !engine.scheduler.isIdle) return false
      return engine.scheduler.runWrite((runSignal) => {
        if (!opts?.force && engine.scheduler.activeTurnCount > 0) return Promise.resolve(false)
        return execute(runSignal)
      }, signal)
    }
    return execute(signal)
  }

  private async runShadowGcUnlocked(
    canonicalCommonDir: string,
    shadowRepoDir: string,
    signal?: AbortSignal
  ): Promise<void> {
    try {
      await this.git.run(['--git-dir', shadowRepoDir, 'repack', '-ad', '--quiet'], {
        cwd: shadowRepoDir,
        signal,
        timeoutMs: 60_000
      })
      await this.git.run(['--git-dir', shadowRepoDir, 'prune', '--expire=now'], {
        cwd: shadowRepoDir,
        signal,
        timeoutMs: 60_000
      })
    } catch (error) {
      if (!(error instanceof GitCommandError)) throw error
    } finally {
      // Clear cached tree OIDs for this repository so subsequent captures never reuse a pruned object.
      for (const [wtKey, cached] of this.lastCaptureByWorktree) {
        if (cached.commonDir === canonicalCommonDir) {
          this.lastCaptureByWorktree.delete(wtKey)
        }
      }
      const repoPrefix = `${repoKeyForCommonDir(canonicalCommonDir)}:`
      for (const cacheKey of this.headTreeCache.keys()) {
        if (cacheKey.startsWith(repoPrefix)) {
          this.headTreeCache.delete(cacheKey)
        }
      }
    }
  }
}
