import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

import { type CloneProgressUpdate, createCloneProgressStream, sanitizeCloneLogLine } from '../contract/cloneProgress'
import { isValidGitBranchName, type ParsedGitRemoteUrl, parseGitRemoteUrl } from '../contract/remoteUrl'
import { type Git, GitCommandError, GitUnavailableError } from './git'
import { currentHeadRef, readRepo } from './repo'
import { isSafeManagedRoot } from './worktreeProvisioner'

export const CLONE_STALL_TIMEOUT_MS = 90_000
export const CLONE_TOTAL_TIMEOUT_MS = 15 * 60_000
const REMOTE_BRANCH_CHECK_TIMEOUT_MS = 30_000
const EXISTING_CHECKOUT_BRANCH_CHECK_TIMEOUT_MS = 10_000
const CLONE_LOCK_STALE_GRACE_MS = 5_000
const RENAME_CONFLICT_CODES = new Set(['EEXIST', 'ENOTEMPTY', 'EPERM', 'ENOTDIR', 'EISDIR'])

export interface CloneGitRepositoryInput {
  readonly url: string
  readonly branch?: string
  readonly reposRoot: string
  readonly signal?: AbortSignal
  readonly activeCloneDirs?: Set<string>
  readonly onProgress?: (update: CloneProgressUpdate) => void
}

export interface CloneGitRepositoryResult {
  readonly path: string
  readonly reused: boolean
  readonly defaultName: string
}

export type PreflightGitCloneResult =
  | {
      readonly status: 'ready'
      readonly path: string
      readonly reused: true
      readonly defaultName: string
    }
  | {
      readonly status: 'clone'
      readonly targetDir: string
      readonly parsed: ParsedGitRemoteUrl
      readonly branch?: string
      readonly defaultName: string
    }

function isWithinRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function isSegmentContained(parent: string, child: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

async function canonicalizePath(target: string): Promise<string> {
  const trailing: string[] = []
  let current = path.resolve(target)
  while (true) {
    try {
      const resolved = await realpath(current)
      return trailing.length === 0 ? resolved : path.join(resolved, ...trailing.reverse())
    } catch {
      const parent = path.dirname(current)
      if (parent === current) {
        return trailing.length === 0 ? current : path.join(current, ...trailing.reverse())
      }
      trailing.push(path.basename(current))
      current = parent
    }
  }
}

async function isInsideCanonical(root: string, target: string): Promise<boolean> {
  const [canonicalRoot, canonicalTarget] = await Promise.all([canonicalizePath(root), canonicalizePath(target)])
  return isWithinRoot(canonicalRoot, canonicalTarget)
}

async function assertSafeCloneDestination(reposRoot: string, targetDir: string): Promise<void> {
  if (!(await isSafeManagedRoot(reposRoot))) {
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      'Repository storage directory must not be a filesystem root',
      {
        outcome: 'not-dispatched'
      }
    )
  }
  const resolvedRoot = path.resolve(reposRoot)
  const resolvedTarget = path.resolve(targetDir)
  if (!isWithinRoot(resolvedRoot, resolvedTarget)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Repository clone target escapes storage root', {
      outcome: 'not-dispatched'
    })
  }

  // Reject any pre-existing symlinked host, owner, or repo segments beneath reposRoot before writing or inspecting.
  const segments = path.relative(resolvedRoot, resolvedTarget).split(path.sep).filter(Boolean)
  let cursor = resolvedRoot
  for (const segment of segments) {
    cursor = path.join(cursor, segment)
    try {
      const stats = await lstat(cursor)
      if (stats.isSymbolicLink()) {
        throw new PluginError(
          PluginErrorCode.INVALID_ARGUMENT,
          'Refusing to use symlinked path inside repository storage directory',
          { outcome: 'not-dispatched' }
        )
      }
    } catch (error) {
      if (error instanceof PluginError) throw error
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') break
      throw error
    }
  }

  if (!(await isInsideCanonical(resolvedRoot, resolvedTarget))) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Repository clone target escapes storage root', {
      outcome: 'not-dispatched'
    })
  }
}

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'CanceledError')
}

export function normalizeCloneDirKey(targetDir: string): string {
  return path.resolve(targetDir).toLowerCase()
}

export async function collectCloneDirKeys(targetDir: string): Promise<string[]> {
  const resolved = normalizeCloneDirKey(targetDir)
  const canonical = normalizeCloneDirKey(await canonicalizePath(targetDir))
  return canonical === resolved ? [resolved] : [resolved, canonical]
}

export async function hasActiveCloneReservation(
  targetDir: string,
  activeCloneDirs?: ReadonlySet<string>,
  ignoreKeys?: ReadonlySet<string>
): Promise<boolean> {
  if (!activeCloneDirs || activeCloneDirs.size === 0) return false
  const candidateKeys = await collectCloneDirKeys(targetDir)
  for (const activeKey of activeCloneDirs) {
    if (ignoreKeys?.has(activeKey)) continue
    if (
      candidateKeys.some(
        (candidate) => isSegmentContained(candidate, activeKey) || isSegmentContained(activeKey, candidate)
      )
    ) {
      return true
    }
  }
  return false
}

export function getCloneLockPath(targetDir: string): string {
  return path.join(path.dirname(targetDir), `.${path.basename(targetDir)}.cherry-clone.lock`)
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function inspectCloneLockFile(lockPath: string): Promise<'missing' | 'active' | 'stale'> {
  let stats: Awaited<ReturnType<typeof lstat>>
  try {
    stats = await lstat(lockPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    return 'active'
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    return 'active'
  }
  try {
    const raw = await readFile(lockPath, 'utf8')
    const parsed = JSON.parse(raw) as { readonly pid?: unknown }
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return isPidAlive(parsed.pid) ? 'active' : 'stale'
    }
  } catch {
    // Fall through to age check below when lock content is still flushing or corrupt.
  }
  return Date.now() - stats.mtimeMs < CLONE_LOCK_STALE_GRACE_MS ? 'active' : 'stale'
}

export async function isCloneLockActive(lockPath: string): Promise<boolean> {
  return (await inspectCloneLockFile(lockPath)) === 'active'
}

async function hasActiveAncestorCloneLock(
  resolvedRoot: string,
  targetDir: string,
  ignoredLockPath?: string
): Promise<boolean> {
  let cursor = path.resolve(targetDir)
  while (isWithinRoot(resolvedRoot, cursor)) {
    const lockPath = getCloneLockPath(cursor)
    if (lockPath !== ignoredLockPath && (await isCloneLockActive(lockPath))) return true
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return false
}

async function assertNoActiveAncestorCloneLock(
  resolvedRoot: string,
  targetDir: string,
  ignoredLockPath?: string
): Promise<void> {
  if (await hasActiveAncestorCloneLock(resolvedRoot, targetDir, ignoredLockPath)) {
    throw new PluginError(
      PluginErrorCode.CONFLICT,
      `Repository clone for "${targetDir}" is blocked by an active ancestor clone`,
      { outcome: 'not-dispatched' }
    )
  }
}

async function assertCloneParentDirectory(parentDir: string): Promise<void> {
  let stats: Awaited<ReturnType<typeof lstat>>
  try {
    stats = await lstat(parentDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new PluginError(PluginErrorCode.CONFLICT, `Clone destination parent "${parentDir}" no longer exists`, {
        outcome: 'not-dispatched'
      })
    }
    throw error
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new PluginError(PluginErrorCode.CONFLICT, `Clone destination parent "${parentDir}" is not a safe directory`, {
      outcome: 'not-dispatched'
    })
  }
}

export async function acquireCloneLock(lockPath: string, targetDir: string): Promise<() => Promise<void>> {
  const token = randomUUID()

  const tryCreate = async (): Promise<() => Promise<void>> => {
    const handle = await open(lockPath, 'wx')
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, token }), 'utf8')
    } finally {
      await handle.close()
    }
    return async () => {
      try {
        const stats = await lstat(lockPath)
        if (!stats.isFile()) return
        const current = await readFile(lockPath, 'utf8')
        const parsed = JSON.parse(current) as { readonly token?: unknown }
        if (parsed.token === token) {
          await unlink(lockPath).catch(() => undefined)
        }
      } catch {
        // Ignore missing/unreadable lockfile on release.
      }
    }
  }

  try {
    return await tryCreate()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error
    }
    const status = await inspectCloneLockFile(lockPath)
    if (status === 'stale') {
      const stats = await lstat(lockPath).catch(() => null)
      if (stats?.isFile()) {
        await unlink(lockPath).catch(() => undefined)
      }
      try {
        return await tryCreate()
      } catch (retryError) {
        if ((retryError as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw retryError
        }
      }
    }
    throw new PluginError(PluginErrorCode.CONFLICT, `Repository clone for "${targetDir}" is already in progress`, {
      outcome: 'not-dispatched'
    })
  }
}

async function verifyRemoteBranch(
  git: Git,
  url: string,
  branch: string,
  signal?: AbortSignal,
  timeoutMs = REMOTE_BRANCH_CHECK_TIMEOUT_MS
): Promise<void> {
  const head = `refs/heads/${branch}`
  const tag = `refs/tags/${branch}`
  let output: string
  try {
    output = await git.run(['ls-remote', '--heads', '--tags', '--', url, head, tag], {
      cwd: tmpdir(),
      signal,
      timeoutMs
    })
  } catch (error) {
    if (isAbortLikeError(error, signal)) {
      throw new PluginError(PluginErrorCode.CANCELLED, 'Repository clone was cancelled', { outcome: 'not-dispatched' })
    }
    if (error instanceof GitUnavailableError) {
      throw new PluginError(PluginErrorCode.UNAVAILABLE, error.message, { outcome: 'not-dispatched' })
    }
    if (error instanceof GitCommandError) {
      const cause = error.cause as { killed?: boolean; signal?: string } | undefined
      const timedOut = error.timedOut || (cause?.killed && cause.signal)
      throw new PluginError(
        timedOut ? PluginErrorCode.TIMEOUT : PluginErrorCode.INTERNAL,
        sanitizeCloneLogLine(error.stderr || error.message) || 'Failed to check remote Git branch',
        { outcome: 'not-dispatched' }
      )
    }
    throw error
  }

  const refs = output.split(/\r?\n/).map((line) => line.split('\t')[1])
  if (refs.includes(head)) return
  const isTag = refs.includes(tag) || refs.includes(`${tag}^{}`)
  throw new PluginError(
    PluginErrorCode.INVALID_ARGUMENT,
    isTag
      ? `"${branch}" is a Git tag, not a branch. Enter a remote branch name.`
      : `Remote branch "${branch}" was not found.`,
    { outcome: 'not-dispatched', data: { reason: isTag ? 'tag_not_branch' : 'branch_not_found', branch } }
  )
}

async function inspectExistingCheckout(
  git: Git,
  targetDir: string,
  parsed: ParsedGitRemoteUrl,
  branch: string | undefined,
  signal?: AbortSignal
): Promise<'missing' | 'ready'> {
  let existingLstat: Awaited<ReturnType<typeof lstat>>
  try {
    existingLstat = await lstat(targetDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw error
  }
  if (existingLstat.isSymbolicLink()) {
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      'Refusing to use symlinked path inside repository storage directory',
      { outcome: 'not-dispatched' }
    )
  }
  const existingStat = await stat(targetDir)
  if (!existingStat.isDirectory()) {
    throw new PluginError(PluginErrorCode.CONFLICT, `Target path "${targetDir}" exists and is not a directory`, {
      outcome: 'not-dispatched'
    })
  }

  let repo: Awaited<ReturnType<typeof readRepo>>
  try {
    repo = await readRepo(git, targetDir, signal)
  } catch (error) {
    if (isAbortLikeError(error, signal)) {
      throw new PluginError(PluginErrorCode.CANCELLED, 'Repository clone was cancelled', {
        outcome: 'not-dispatched',
        cause: error
      })
    }
    throw error
  }
  if (!repo) {
    throw new PluginError(
      PluginErrorCode.CONFLICT,
      `Target directory "${targetDir}" already exists and is not a Git checkout`,
      { outcome: 'not-dispatched' }
    )
  }

  const [canonicalTarget, canonicalRepoRoot] = await Promise.all([
    canonicalizePath(targetDir),
    canonicalizePath(repo.root)
  ])
  const rootsEqual =
    process.platform === 'win32'
      ? canonicalTarget.toLowerCase() === canonicalRepoRoot.toLowerCase()
      : canonicalTarget === canonicalRepoRoot
  if (!rootsEqual) {
    throw new PluginError(
      PluginErrorCode.CONFLICT,
      `Target directory "${targetDir}" already exists inside another Git repository`,
      { outcome: 'not-dispatched' }
    )
  }

  const readOriginRaw = async (args: readonly string[]) =>
    git
      .run(args, { cwd: targetDir, signal })
      .then((out) => out.trim() || null)
      .catch((error) => {
        if (isAbortLikeError(error, signal)) {
          throw new PluginError(PluginErrorCode.CANCELLED, 'Repository clone was cancelled', {
            outcome: 'not-dispatched',
            cause: error
          })
        }
        return null
      })

  const rawLocalOrigin = await readOriginRaw(['config', '--local', '--get', 'remote.origin.url'])
  if (!rawLocalOrigin) {
    throw new PluginError(
      PluginErrorCode.CONFLICT,
      `Target directory "${targetDir}" already exists without a local origin remote`,
      { outcome: 'not-dispatched' }
    )
  }

  const parsedLocalOrigin = parseGitRemoteUrl(rawLocalOrigin)
  const resolvedOrigin =
    parsedLocalOrigin?.canonicalKey === parsed.canonicalKey
      ? parsedLocalOrigin
      : parseGitRemoteUrl((await readOriginRaw(['remote', 'get-url', 'origin'])) ?? '')
  if (!resolvedOrigin || resolvedOrigin.canonicalKey !== parsed.canonicalKey) {
    throw new PluginError(
      PluginErrorCode.CONFLICT,
      `Target directory "${targetDir}" already exists for another repository`,
      { outcome: 'not-dispatched' }
    )
  }

  if (branch) {
    let activeRef: string | null
    try {
      activeRef = await currentHeadRef(git, targetDir, signal)
    } catch (error) {
      if (isAbortLikeError(error, signal)) {
        throw new PluginError(PluginErrorCode.CANCELLED, 'Repository clone was cancelled', {
          outcome: 'not-dispatched',
          cause: error
        })
      }
      throw error
    }
    // Short names can include "heads/" when a tag shares the branch name.
    if (activeRef !== `refs/heads/${branch}`) {
      try {
        await verifyRemoteBranch(git, parsed.url, branch, signal, EXISTING_CHECKOUT_BRANCH_CHECK_TIMEOUT_MS)
      } catch (error) {
        // An unreachable remote still leaves a definite local checkout conflict.
        if (
          error instanceof PluginError &&
          (error.code === PluginErrorCode.INVALID_ARGUMENT || error.code === PluginErrorCode.CANCELLED)
        ) {
          throw error
        }
      }
      const activeBranch = activeRef?.replace(/^refs\/heads\//, '')
      throw new PluginError(
        PluginErrorCode.CONFLICT,
        activeBranch
          ? `Target directory "${targetDir}" is checked out on branch "${activeBranch}" instead of "${branch}"`
          : `Target directory "${targetDir}" is in detached HEAD state instead of branch "${branch}"`,
        { outcome: 'not-dispatched' }
      )
    }
  }

  return 'ready'
}

async function renameCheckoutAtomically(sourceDir: string, targetDir: string): Promise<void> {
  const maxAttempts = process.platform === 'win32' ? 3 : 1
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const existing = await lstat(targetDir).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    })
    if (existing) {
      const err = new Error(`Target already exists: ${targetDir}`) as NodeJS.ErrnoException
      err.code = 'EEXIST'
      throw err
    }
    try {
      await rename(sourceDir, targetDir)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform === 'win32' && (code === 'EBUSY' || code === 'EACCES') && attempt < maxAttempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        continue
      }
      throw error
    }
  }
}

export async function preflightGitClone(
  git: Git,
  input: Pick<CloneGitRepositoryInput, 'url' | 'branch' | 'reposRoot' | 'signal' | 'activeCloneDirs'>
): Promise<PreflightGitCloneResult> {
  if (input.signal?.aborted) {
    throw new PluginError(PluginErrorCode.CANCELLED, 'Repository clone was cancelled', {
      outcome: 'not-dispatched'
    })
  }

  const parsed = parseGitRemoteUrl(input.url)
  if (!parsed) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid Git remote URL: "${input.url}"`, {
      outcome: 'not-dispatched'
    })
  }

  const branch = input.branch?.trim() || undefined
  if (branch && !isValidGitBranchName(branch)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid Git branch name: "${input.branch}"`, {
      outcome: 'not-dispatched'
    })
  }

  const resolvedRoot = path.resolve(input.reposRoot)
  if (!input.reposRoot.trim() || !path.isAbsolute(resolvedRoot)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Repository storage directory must be an absolute path', {
      outcome: 'not-dispatched'
    })
  }

  const targetDir = path.resolve(resolvedRoot, ...parsed.relativeTargetSegments)
  await assertSafeCloneDestination(resolvedRoot, targetDir)

  if (
    (await hasActiveCloneReservation(targetDir, input.activeCloneDirs)) ||
    (await hasActiveAncestorCloneLock(resolvedRoot, targetDir))
  ) {
    throw new PluginError(PluginErrorCode.CONFLICT, `Repository clone for "${targetDir}" is already in progress`, {
      outcome: 'not-dispatched'
    })
  }

  const existingStatus = await inspectExistingCheckout(git, targetDir, parsed, branch, input.signal)
  if (existingStatus === 'ready') {
    return {
      status: 'ready',
      path: targetDir,
      reused: true,
      defaultName: parsed.repoName
    }
  }

  let envStatus: Awaited<ReturnType<Git['getEnvironmentStatus']>>
  try {
    envStatus = await git.getEnvironmentStatus(input.signal)
  } catch (error) {
    if (isAbortLikeError(error, input.signal)) {
      throw new PluginError(PluginErrorCode.CANCELLED, 'Repository clone was cancelled', {
        outcome: 'not-dispatched',
        cause: error
      })
    }
    throw error
  }
  if (!envStatus.installed) {
    throw new PluginError(
      PluginErrorCode.UNAVAILABLE,
      envStatus.reason === 'macos_clt_missing'
        ? 'Git is unavailable because macOS Command Line Tools are not installed'
        : 'Git executable was not found',
      { outcome: 'not-dispatched' }
    )
  }

  if (branch) await verifyRemoteBranch(git, parsed.url, branch, input.signal)

  return {
    status: 'clone',
    targetDir,
    parsed,
    ...(branch ? { branch } : {}),
    defaultName: parsed.repoName
  }
}

export async function cloneGitRepository(git: Git, input: CloneGitRepositoryInput): Promise<CloneGitRepositoryResult> {
  const preflight = await preflightGitClone(git, input)
  if (preflight.status === 'ready') {
    return {
      path: preflight.path,
      reused: true,
      defaultName: preflight.defaultName
    }
  }

  const { targetDir, parsed, branch, defaultName } = preflight
  const resolvedRoot = path.resolve(input.reposRoot)
  await assertNoActiveAncestorCloneLock(resolvedRoot, targetDir)
  if (await hasActiveCloneReservation(targetDir, input.activeCloneDirs)) {
    throw new PluginError(PluginErrorCode.CONFLICT, `Repository clone for "${targetDir}" is already in progress`, {
      outcome: 'not-dispatched'
    })
  }
  const ownCloneKeys = await collectCloneDirKeys(targetDir)
  for (const key of ownCloneKeys) {
    input.activeCloneDirs?.add(key)
  }

  const parentDir = path.dirname(targetDir)
  const lockPath = getCloneLockPath(targetDir)
  let releaseLock: (() => Promise<void>) | null = null
  let stagingRoot: string | null = null
  let releaseStagingLock: (() => Promise<void>) | undefined

  try {
    await assertNoActiveAncestorCloneLock(resolvedRoot, targetDir)
    await assertSafeCloneDestination(resolvedRoot, targetDir)
    await mkdir(parentDir, { recursive: true })
    await assertSafeCloneDestination(resolvedRoot, targetDir)
    await assertCloneParentDirectory(parentDir)

    releaseLock = await acquireCloneLock(lockPath, targetDir)
    await assertNoActiveAncestorCloneLock(resolvedRoot, targetDir, lockPath)
    await assertCloneParentDirectory(parentDir)

    // Re-check after acquiring the cross-writer lock in case another writer completed right before us.
    const existingStatus = await inspectExistingCheckout(git, targetDir, parsed, branch, input.signal)
    if (existingStatus === 'ready') {
      return {
        path: targetDir,
        reused: true,
        defaultName
      }
    }
    await assertNoActiveAncestorCloneLock(resolvedRoot, targetDir, lockPath)
    await assertCloneParentDirectory(parentDir)

    stagingRoot = await mkdtemp(path.join(parentDir, '.cherry-clone-'))
    const stagingCheckout = path.join(stagingRoot, 'checkout')
    // The checkout becomes a visible Git root before promotion. Protect the actual path across processes.
    for (const key of await collectCloneDirKeys(stagingRoot)) {
      ownCloneKeys.push(key)
      input.activeCloneDirs?.add(key)
    }
    releaseStagingLock = await acquireCloneLock(getCloneLockPath(stagingCheckout), stagingCheckout)
    const args = ['clone', '--progress']
    if (branch) {
      args.push('--branch', branch)
    }
    args.push('--', parsed.url, stagingCheckout)

    const progressStream = input.onProgress ? createCloneProgressStream(input.onProgress) : null

    try {
      if (git.runStreaming) {
        await git.runStreaming(args, {
          cwd: parentDir,
          signal: input.signal,
          stallTimeoutMs: CLONE_STALL_TIMEOUT_MS,
          timeoutMs: CLONE_TOTAL_TIMEOUT_MS,
          onStderrChunk: progressStream ? (chunk) => progressStream.push(chunk) : undefined
        })
      } else {
        await git.run(args, {
          cwd: parentDir,
          signal: input.signal,
          timeoutMs: CLONE_TOTAL_TIMEOUT_MS
        })
      }
      progressStream?.flush()

      if (input.signal?.aborted) {
        throw new PluginError(PluginErrorCode.CANCELLED, 'Repository clone was cancelled', {
          outcome: 'unknown'
        })
      }

      // A branch can disappear after preflight and Git can fall back to a same-named tag.
      if (branch && (await currentHeadRef(git, stagingCheckout, input.signal)) !== `refs/heads/${branch}`) {
        throw new PluginError(
          PluginErrorCode.INVALID_ARGUMENT,
          `Git did not check out the requested branch "${branch}".`,
          {
            outcome: 'unknown'
          }
        )
      }

      await assertSafeCloneDestination(resolvedRoot, targetDir)
      await assertNoActiveAncestorCloneLock(resolvedRoot, targetDir, lockPath)
      await assertCloneParentDirectory(parentDir)
      try {
        await renameCheckoutAtomically(stagingCheckout, targetDir)
      } catch (renameError) {
        const code = (renameError as NodeJS.ErrnoException).code
        if (code && RENAME_CONFLICT_CODES.has(code)) {
          const racedStatus = await inspectExistingCheckout(git, targetDir, parsed, branch, input.signal)
          if (racedStatus === 'ready') {
            return {
              path: targetDir,
              reused: true,
              defaultName
            }
          }
          throw new PluginError(PluginErrorCode.CONFLICT, `Target directory "${targetDir}" already exists`, {
            outcome: 'unknown',
            cause: renameError
          })
        }
        throw renameError
      }

      return {
        path: targetDir,
        reused: false,
        defaultName
      }
    } catch (error) {
      if (error instanceof PluginError) throw error
      if (isAbortLikeError(error, input.signal)) {
        throw new PluginError(PluginErrorCode.CANCELLED, 'Repository clone was cancelled', {
          outcome: 'unknown',
          cause: error
        })
      }
      if (error instanceof GitUnavailableError) {
        throw new PluginError(PluginErrorCode.UNAVAILABLE, error.message, {
          outcome: 'not-dispatched',
          cause: error
        })
      }
      if (error instanceof GitCommandError) {
        const sanitized = sanitizeCloneLogLine(error.stderr || error.message)
        throw new PluginError(
          error.timedOut ? PluginErrorCode.TIMEOUT : PluginErrorCode.INTERNAL,
          sanitized || error.message,
          {
            outcome: 'unknown',
            cause: error
          }
        )
      }
      throw error
    } finally {
      progressStream?.dispose()
    }
  } finally {
    await releaseStagingLock?.().catch(() => undefined)
    if (stagingRoot) {
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined)
    }
    if (releaseLock) {
      await releaseLock().catch(() => undefined)
    }
    for (const key of ownCloneKeys) {
      input.activeCloneDirs?.delete(key)
    }
  }
}
