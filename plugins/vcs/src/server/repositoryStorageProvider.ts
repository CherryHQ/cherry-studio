import fs from 'node:fs/promises'
import path from 'node:path'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { ServerPluginContext } from '@cherrystudio/plugin-sdk/server'
import type { AgentManagedRepository, AgentRepositoryStorageProvider } from '@cherrystudio/plugin-sdk/server/agent'

import {
  acquireCloneLock,
  collectCloneDirKeys,
  getCloneLockPath,
  hasActiveCloneReservation,
  isCloneLockActive
} from './clone'
import type { Git } from './git'
import {
  isNodeError,
  resolveCanonicalSafe,
  resolvePathVariantsSafe,
  overlapsAny,
  hasGitMarker,
  pruneEmptyParents,
  assertRemovableManagedChild
} from './storagePaths'
import { listWorktrees } from './worktrees'

const INSPECT_CONCURRENCY = 4

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const results: R[] = new Array(items.length)
  let nextIndex = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++
      results[index] = await worker(items[index])
    }
  })
  await Promise.all(runners)
  return results
}

async function scanClonedRepoDirs(reposRoot: string): Promise<string[]> {
  let rootStats
  try {
    rootStats = await fs.lstat(reposRoot)
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return []
    throw error
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return []

  const repos: string[] = []
  const visited = new Set<string>()
  const stack: string[] = [reposRoot]

  // Walk without an artificial depth limit; stop immediately upon finding a `.git` repository root.
  while (stack.length > 0) {
    const dir = stack.pop()!
    const canonical = await resolveCanonicalSafe(dir)
    if (!canonical) throw new Error('Could not resolve repository directory')
    if (visited.has(canonical)) continue
    visited.add(canonical)

    const entries = await fs.readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name === '.git') continue
      const fullPath = path.join(dir, entry.name)
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (
        entry.name === 'checkout' &&
        path.basename(dir).startsWith('.cherry-clone-') &&
        (await isCloneLockActive(getCloneLockPath(fullPath)))
      )
        continue
      if (await hasGitMarker(fullPath)) {
        repos.push(fullPath)
      } else {
        stack.push(fullPath)
      }
    }
  }
  return repos.sort((a, b) => a.localeCompare(b))
}

async function pathExistsOrInaccessible(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath)
    return true
  } catch (error) {
    // Only ENOENT proves absence; permission/IO errors fail closed so retained checkouts stay protected.
    return !isNodeError(error, 'ENOENT')
  }
}

async function readOptionalDirectory(dir: string) {
  try {
    return await fs.readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return []
    throw error
  }
}

async function hasLiveAdminWorktree(commonDir: string): Promise<boolean> {
  const admin = path.join(commonDir, 'worktrees')
  for (const entry of await readOptionalDirectory(admin)) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const dir = path.join(admin, entry.name)
    if (await pathExistsOrInaccessible(path.join(dir, 'locked'))) return true
    const pointer = (await fs.readFile(path.join(dir, 'gitdir'), 'utf8')).replace(/\r?\n$/, '')
    if (!pointer || (await pathExistsOrInaccessible(path.dirname(path.resolve(dir, pointer))))) return true
  }
  return false
}

// A deinitialized submodule can retain its own refs and linked checkouts without a working directory.
async function collectSubmoduleGitDirs(commonDir: string, modules: Set<string>): Promise<void> {
  const stack = [path.join(commonDir, 'modules')]
  while (stack.length) {
    const dir = stack.pop()!
    for (const entry of await readOptionalDirectory(dir)) {
      if (!entry.isDirectory()) continue
      const child = path.join(dir, entry.name)
      if (await pathExistsOrInaccessible(path.join(child, 'HEAD'))) {
        if (modules.has(child)) continue
        modules.add(child)
        stack.push(path.join(child, 'modules'))
      } else {
        stack.push(child)
      }
    }
  }
}

async function inspectNestedRepoTree(
  repoPath: string
): Promise<{ repos: string[]; lockFiles: string[]; failed: boolean }> {
  const repos: string[] = []
  const lockFiles: string[] = []
  const visited = new Set<string>()
  const stack: string[] = []
  let failed = false

  const pushChildren = async (dir: string): Promise<void> => {
    const canonical = await resolveCanonicalSafe(dir)
    if (!canonical) {
      failed = true
      return
    }
    if (visited.has(canonical)) return
    visited.add(canonical)

    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (!isNodeError(error, 'ENOENT')) failed = true
      return
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue
      const childPath = path.join(dir, entry.name)
      if (entry.name.startsWith('.') && entry.name.endsWith('.cherry-clone.lock')) {
        lockFiles.push(childPath)
        continue
      }
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (await hasGitMarker(childPath)) {
        repos.push(childPath)
      }
      stack.push(childPath)
    }
  }

  await pushChildren(repoPath)
  while (stack.length > 0) {
    const nextDir = stack.pop()!
    await pushChildren(nextDir)
  }
  return { repos, lockFiles, failed }
}

async function hasLinkedWorktrees(
  git: Git,
  repoPath: string,
  signal: AbortSignal,
  modules: Set<string>
): Promise<boolean> {
  const cwd = await fs.realpath(repoPath)
  const common = (await git.run(['rev-parse', '--git-common-dir'], { cwd, signal, timeoutMs: 15000 })).replace(
    /\r?\n$/,
    ''
  )
  if (!common) return true
  const commonDir = await fs.realpath(path.resolve(cwd, common))
  for (const checkout of await listWorktrees(git, cwd, signal, 15000)) {
    const canonical = await resolveCanonicalSafe(checkout.path)
    if (canonical === cwd || canonical === commonDir) continue
    if (checkout.isLocked || (await pathExistsOrInaccessible(checkout.path))) return true
  }
  if (await hasLiveAdminWorktree(commonDir)) return true
  await collectSubmoduleGitDirs(commonDir, modules)
  return false
}

export function createRepositoryStorageProvider({
  git,
  reposRoot,
  activeCloneDirs,
  logger
}: {
  readonly git: Git
  readonly reposRoot: string
  readonly activeCloneDirs: Set<string>
  readonly logger: ServerPluginContext['logger']
}): AgentRepositoryStorageProvider {
  const isRepoLockActive = async (
    repoPath: string,
    opts?: { ignoreActiveKeys?: ReadonlySet<string>; ignoreSelfFileLock?: boolean }
  ): Promise<boolean> => {
    if (await hasActiveCloneReservation(repoPath, activeCloneDirs, opts?.ignoreActiveKeys)) return true
    if (opts?.ignoreSelfFileLock) return false
    return isCloneLockActive(getCloneLockPath(repoPath))
  }

  async function hasLocalCommits(cwd: string, signal: AbortSignal, gitDir?: string) {
    const args = gitDir ? ['--git-dir=' + gitDir, '--work-tree=' + cwd] : []
    const local = await git.run([...args, 'rev-list', '--max-count=1', '--all', '--not', '--remotes'], {
      cwd,
      signal,
      timeoutMs: 15000
    })
    return Boolean(local.trim())
  }

  async function inspectRepoTreeProtection(
    repoPath: string,
    signal: AbortSignal,
    opts?: { ignoreActiveKeys?: ReadonlySet<string>; ignoreSelfFileLock?: boolean }
  ) {
    try {
      const [selfLock, nested] = await Promise.all([isRepoLockActive(repoPath, opts), inspectNestedRepoTree(repoPath)])
      const cloneLocks = await Promise.all([
        ...nested.lockFiles.map((file) => isCloneLockActive(file)),
        ...nested.repos.map((repo) => isRepoLockActive(repo, { ignoreActiveKeys: opts?.ignoreActiveKeys }))
      ])
      const hasActiveCloneLock = selfLock || cloneLocks.some(Boolean)
      if (hasActiveCloneLock || nested.failed || !(await fs.lstat(path.join(repoPath, '.git'))).isDirectory())
        return { inUse: true, hasActiveCloneLock, hasLocalWork: false }

      const modules = new Set<string>()
      let hasLocalWork = false
      for (const cwd of [repoPath, ...nested.repos]) {
        if (await hasLinkedWorktrees(git, cwd, signal, modules))
          return { inUse: true, hasActiveCloneLock, hasLocalWork: false }
        if (!hasLocalWork) {
          const changes = await git.run(
            ['status', '--porcelain=v1', '--untracked-files=normal', '--ignored=matching'],
            { cwd, signal, timeoutMs: 15000 }
          )
          hasLocalWork = Boolean(changes.trim()) || (await hasLocalCommits(cwd, signal))
        }
      }
      for (const dir of modules) {
        if (await hasLiveAdminWorktree(dir)) return { inUse: true, hasActiveCloneLock, hasLocalWork: false }
        hasLocalWork ||= await hasLocalCommits(repoPath, signal, dir)
      }
      return { inUse: false, hasActiveCloneLock, hasLocalWork }
    } catch (error) {
      logger.warn('Could not establish repository status', { repoPath, error })
      return { inUse: true, hasActiveCloneLock: false, hasLocalWork: false }
    }
  }

  return {
    id: 'git-repositories',
    async getRoot() {
      return reposRoot
    },
    async listRepos({ signal }) {
      const repoDirs = await scanClonedRepoDirs(reposRoot)
      return mapWithConcurrency(repoDirs, INSPECT_CONCURRENCY, async (repoPath): Promise<AgentManagedRepository> => {
        const protection = await inspectRepoTreeProtection(repoPath, signal)
        return {
          name: path.basename(repoPath),
          displayPath: path.relative(reposRoot, repoPath).replace(/\\/g, '/'),
          path: repoPath,
          ...protection
        }
      })
    },
    async removeRepo({ path: targetPath, protectedPaths, confirmLocalWork }, { signal }) {
      const safeTarget = await assertRemovableManagedChild(reposRoot, targetPath, 'repos')
      if (!(await hasGitMarker(safeTarget))) {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Target directory is not a Git repository')
      }
      const targetVariants = await resolvePathVariantsSafe(safeTarget)
      if (!targetVariants.canonical) {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Cannot safely canonicalize target repository path')
      }
      if (await hasActiveCloneReservation(safeTarget, activeCloneDirs)) {
        throw new PluginError(PluginErrorCode.CONFLICT, 'Repository is currently being cloned')
      }
      const ownKeys = new Set(await collectCloneDirKeys(safeTarget))
      for (const key of ownKeys) {
        activeCloneDirs.add(key)
      }
      let releaseLock: (() => Promise<void>) | null = null
      try {
        releaseLock = await acquireCloneLock(getCloneLockPath(safeTarget), safeTarget)
        const protectedVariants = await Promise.all(protectedPaths.map((p) => resolvePathVariantsSafe(p)))
        if (overlapsAny(targetVariants, protectedVariants)) {
          throw new PluginError(
            PluginErrorCode.CONFLICT,
            'Refusing to remove a repository referenced by a workspace or active environment'
          )
        }
        // Verify live Git dependencies while holding both reservation and clone lock against concurrent preflight/clone.
        const protection = await inspectRepoTreeProtection(safeTarget, signal, {
          ignoreActiveKeys: ownKeys,
          ignoreSelfFileLock: true
        })
        if (protection.inUse) {
          throw new PluginError(PluginErrorCode.CONFLICT, 'Repository is in use or could not be inspected')
        }
        if (protection.hasLocalWork && !confirmLocalWork) {
          throw new PluginError(PluginErrorCode.CONFLICT, 'Refresh and confirm local repository work before removal')
        }
        await fs.rm(safeTarget, { recursive: true, force: false })
        await releaseLock().catch(() => undefined)
        releaseLock = null
        await pruneEmptyParents(path.dirname(safeTarget), reposRoot)
        logger.info('Removed unused cloned repository', { path: safeTarget })
      } finally {
        if (releaseLock) {
          await releaseLock().catch(() => undefined)
        }
        for (const key of ownKeys) {
          activeCloneDirs.delete(key)
        }
      }
    }
  }
}
