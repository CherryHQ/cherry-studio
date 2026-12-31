import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

import { type Git, GitCommandError } from './git'
import { type GitRepo, normalizeWorkspaceKeyPath } from './repo'
import { type PorcelainEntry, readPorcelainV2Status } from './status'

export const EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
export const DEFAULT_MAX_UNTRACKED_FILE_BYTES = 5 * 1024 * 1024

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

async function computeDirtyFingerprint(root: string, entries: readonly PorcelainEntry[]): Promise<string> {
  if (entries.length === 0) return 'clean'
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path))
  const parts = await Promise.all(
    sorted.map(async (entry) => {
      const info = await lstat(path.join(root, entry.path), { bigint: true }).catch(() => null)
      const statPart = info ? `${info.size}:${info.mtimeNs}` : 'missing'
      return `${entry.index}${entry.worktree}:${entry.path}:${statPart}`
    })
  )
  return createHash('sha1').update(parts.join('\0')).digest('hex').slice(0, 20)
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await lstat(target)
    return true
  } catch {
    return false
  }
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
  private readonly headTreeCache = new Map<string, string>()
  private readonly seededHeadByIndex = new Map<string, string | null>()
  private readonly lastDirtyPathsByIndex = new Map<string, Set<string>>()
  private readonly lastCaptureByWorktree = new Map<
    string,
    { readonly headOid: string | null; readonly dirtyFingerprint: string; readonly treeOid: string }
  >()

  constructor(
    private readonly git: Git,
    private readonly paths: ShadowCheckpointStorePaths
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
   * Ensures the shadow bare repo exists and its `objects/info/alternates` points to
   * the repository's current canonical `<commonDir>/objects` directory.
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

      if (!(await fileExists(headPath)) || !(await fileExists(objectsDir))) {
        await mkdir(shadowDir, { recursive: true })
        await this.git.run(['-c', 'init.defaultBranch=main', 'init', '--bare', '--quiet', shadowDir], {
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
      const shadowRepoDir = await this.ensureShadowRepo(repo.commonDir, effectiveSignal)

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

      // Fast path: clean working tree resolves directly to HEAD^{tree} (or empty tree when unborn).
      if (entries.length === 0) {
        if (!headOid) {
          this.lastCaptureByWorktree.set(worktreeKey, {
            headOid: null,
            dirtyFingerprint: 'clean',
            treeOid: EMPTY_TREE_OID
          })
          return {
            treeOid: EMPTY_TREE_OID,
            headOid: null,
            shadowRepoDir,
            skippedOversizedPaths: [],
            dirtyFingerprint: 'clean'
          }
        }
        let headTree = this.headTreeCache.get(headOid)
        if (!headTree) {
          headTree = (
            await this.git.run(['--git-dir', shadowRepoDir, 'rev-parse', '--verify', `${headOid}^{tree}`], {
              cwd: repo.root,
              signal: effectiveSignal,
              timeoutMs: remainingMs()
            })
          ).trim()
          if (this.headTreeCache.size >= 256) this.headTreeCache.clear()
          this.headTreeCache.set(headOid, headTree)
        }
        this.lastCaptureByWorktree.set(worktreeKey, {
          headOid,
          dirtyFingerprint: 'clean',
          treeOid: headTree
        })
        return {
          treeOid: headTree,
          headOid,
          shadowRepoDir,
          skippedOversizedPaths: [],
          dirtyFingerprint: 'clean'
        }
      }

      // Fast path: unchanged dirty file fingerprint reuses the previous tree OID without re-indexing.
      const dirtyFingerprint = await computeDirtyFingerprint(repo.root, entries)
      const prev = this.lastCaptureByWorktree.get(worktreeKey)
      if (prev && prev.headOid === headOid && prev.dirtyFingerprint === dirtyFingerprint) {
        return {
          treeOid: prev.treeOid,
          headOid,
          shadowRepoDir,
          skippedOversizedPaths: [],
          dirtyFingerprint
        }
      }

      const maxUntrackedBytes = input.maxUntrackedFileBytes ?? DEFAULT_MAX_UNTRACKED_FILE_BYTES
      const skippedOversizedPaths: string[] = []
      const allowedUntracked: string[] = []
      const trackedChanged: string[] = []

      for (const entry of entries) {
        if (entry.untracked) {
          const info = await lstat(path.join(repo.root, entry.path)).catch(() => null)
          if (info?.isFile() && info.size > maxUntrackedBytes) {
            skippedOversizedPaths.push(entry.path)
            continue
          }
          allowedUntracked.push(entry.path)
        } else {
          trackedChanged.push(entry.path)
          if (entry.previousPath) trackedChanged.push(entry.previousPath)
        }
      }

      const shadowIndexPath = await this.shadowIndexPathForCheckout(repo.commonDir, repo.root)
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

        const currentDirtySet = new Set<string>([...trackedChanged, ...allowedUntracked])
        const prevDirtySet = this.lastDirtyPathsByIndex.get(shadowIndexPath)
        const deltaPaths = new Set<string>(currentDirtySet)
        if (prevDirtySet) {
          for (const p of prevDirtySet) deltaPaths.add(p)
        }

        if (skippedOversizedPaths.length === 0 && (needsSeed || prevDirtySet !== undefined) && deltaPaths.size > 0) {
          // Incremental update: only stat/hash paths changed or reverted since last capture.
          await runShadow(['--literal-pathspecs', 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
            input: `${[...deltaPaths].join('\0')}\0`
          })
        } else if (skippedOversizedPaths.length === 0) {
          await runShadow(['add', '-A'])
        } else {
          // Exclude oversized untracked artifacts while staging all tracked edits and allowed untracked files.
          if (trackedChanged.length > 0 || (prevDirtySet && prevDirtySet.size > 0)) {
            await runShadow(['add', '-u'])
          }
          if (allowedUntracked.length > 0) {
            await runShadow(['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'], {
              input: `${allowedUntracked.join('\0')}\0`
            })
          }
        }

        this.lastDirtyPathsByIndex.set(shadowIndexPath, currentDirtySet)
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

      this.lastCaptureByWorktree.set(worktreeKey, { headOid, dirtyFingerprint, treeOid })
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
   * Captures a pre-restore safety checkpoint first, verifies all base objects are reachable
   * (repairing `alternates` if the repository moved), refuses unresolved conflicts unless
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

    // Fail closed if any blob/tree referenced by the checkpoint is unreachable (e.g. after external force-GC).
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
        if (oid) oids.push(oid)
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

    // Capture a pre-restore safety checkpoint before touching any working-tree file.
    const safetySnap = await this.captureWorktreeTree(
      repo,
      {
        maxFiles: input.maxFiles ?? 10_000,
        timeoutMs: 15_000,
        maxUntrackedFileBytes: input.maxUntrackedFileBytes
      },
      signal
    )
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
   * strictly inside the plugin-private shadow bare repo (never touching user `<commonDir>`).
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
    const shadowRepoDir = await this.ensureShadowRepo(repo.commonDir, signal)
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
        { cwd: shadowRepoDir, signal, timeoutMs: 15_000 }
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
          signal,
          timeoutMs: 10_000
        })
        .catch(() => {})
    }

    if (opts?.runGc !== false && deletedRefs.length > 0) {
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
      }
    }

    return { deletedRefs }
  }
}
