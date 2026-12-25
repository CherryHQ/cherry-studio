import fs from 'node:fs/promises'
import path from 'node:path'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { ServerPluginContext } from '@cherrystudio/plugin-sdk/server'
import type { AgentWorkspaceManagedRepo, AgentWorkspaceStorageProvider } from '@cherrystudio/plugin-sdk/server/agent'

import {
  acquireCloneLock,
  collectCloneDirKeys,
  getCloneLockPath,
  hasActiveCloneReservation,
  isCloneLockActive
} from './clone'
import type { Git } from './git'
import { resolveWorktreesRoot, type VcsPluginSettings } from './settings'

const INSPECT_CONCURRENCY = 4

interface SafePathVariants {
  readonly resolved: string
  readonly variants: readonly string[]
  readonly canonical: boolean
}

export interface CreateVcsStorageProviderOptions {
  readonly git: Git
  readonly defaultWorktreesRoot: string
  readonly reposRoot: string
  readonly activeCloneDirs: Set<string>
  readonly getSettings: () => Promise<VcsPluginSettings>
  readonly logger: ServerPluginContext['logger']
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === code
}

function isStrictlyInside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function isSegmentContained(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

async function resolveCanonicalSafe(targetPath: string): Promise<string | null> {
  try {
    return await fs.realpath(targetPath)
  } catch {
    return null
  }
}

async function resolvePathVariantsSafe(rawPath: string): Promise<SafePathVariants> {
  const resolved = path.resolve(rawPath)
  let current = resolved
  const trailing: string[] = []
  while (true) {
    try {
      const real = await fs.realpath(current)
      const fullReal = trailing.length === 0 ? real : path.join(real, ...trailing.reverse())
      return {
        resolved,
        variants: fullReal === resolved ? [resolved] : [resolved, fullReal],
        canonical: true
      }
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) {
        const parent = path.dirname(current)
        if (parent === current) {
          return { resolved, variants: [resolved], canonical: true }
        }
        trailing.push(path.basename(current))
        current = parent
        continue
      }
      return { resolved, variants: [resolved], canonical: false }
    }
  }
}

function containsResolvedPath(container: SafePathVariants, candidate: SafePathVariants): boolean {
  return container.variants.some((p) => candidate.variants.some((c) => isSegmentContained(p, c)))
}

function overlapsAny(candidate: SafePathVariants, targets: readonly SafePathVariants[]): boolean {
  return targets.some((target) => containsResolvedPath(candidate, target) || containsResolvedPath(target, candidate))
}

function isContainedInAny(candidate: SafePathVariants, containers: readonly SafePathVariants[]): boolean {
  return containers.some((container) => containsResolvedPath(container, candidate))
}

function containsAny(container: SafePathVariants, candidates: readonly SafePathVariants[]): boolean {
  return candidates.some((candidate) => containsResolvedPath(container, candidate))
}

async function hasGitMarker(dirPath: string): Promise<boolean> {
  try {
    await fs.lstat(path.join(dirPath, '.git'))
    return true
  } catch {
    return false
  }
}

async function hasSymlinkSegmentBetween(root: string, target: string): Promise<boolean> {
  const resolvedRoot = path.resolve(root)
  const resolvedTarget = path.resolve(target)
  const relative = path.relative(resolvedRoot, resolvedTarget)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return true
  }
  let current = resolvedRoot
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment)
    try {
      const stats = await fs.lstat(current)
      if (stats.isSymbolicLink()) return true
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) return false
      return true
    }
  }
  return false
}

async function pruneEmptyParents(startDir: string, stopAtRoot: string): Promise<void> {
  const resolvedRoot = path.resolve(stopAtRoot)
  let current = path.resolve(startDir)
  while (isStrictlyInside(resolvedRoot, current)) {
    try {
      await fs.rmdir(current)
    } catch {
      return
    }
    current = path.dirname(current)
  }
}

async function measureDirectory(rootPath: string): Promise<{ bytes: number; issueCount: number }> {
  let bytes = 0
  let issueCount = 0
  const stack: string[] = [rootPath]
  while (stack.length > 0) {
    const current = stack.pop()!
    let stats
    try {
      stats = await fs.lstat(current)
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) continue
      issueCount += 1
      continue
    }
    if (stats.isSymbolicLink()) {
      bytes += stats.size
      continue
    }
    if (!stats.isDirectory()) {
      bytes += stats.size
      continue
    }
    let entries
    try {
      entries = await fs.readdir(current)
    } catch {
      issueCount += 1
      continue
    }
    for (const entry of entries) {
      stack.push(path.join(current, entry))
    }
  }
  return { bytes, issueCount }
}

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

async function scanClonedRepoDirs(reposRoot: string, logger: ServerPluginContext['logger']): Promise<string[]> {
  let rootStats
  try {
    rootStats = await fs.lstat(reposRoot)
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return []
    logger.warn('Failed to inspect repos root', { reposRoot, error })
    return []
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return []

  const repos: string[] = []
  const visited = new Set<string>()
  const stack: string[] = [reposRoot]

  // Walk without an artificial depth limit; stop immediately upon finding a `.git` repository root.
  while (stack.length > 0) {
    const dir = stack.pop()!
    const canonical = await resolveCanonicalSafe(dir)
    if (!canonical || visited.has(canonical)) continue
    visited.add(canonical)

    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      logger.warn('Failed to read repos directory', { dir, error })
      continue
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue
      const fullPath = path.join(dir, entry.name)
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (entry.name.startsWith('.cherry-clone-')) {
        if (!(await hasGitMarker(fullPath))) continue
        repos.push(fullPath)
        continue
      }
      if (await hasGitMarker(fullPath)) {
        repos.push(fullPath)
      } else {
        stack.push(fullPath)
      }
    }
  }
  return repos.sort((a, b) => a.localeCompare(b))
}

async function scanOrphanWorktreeDirs(
  worktreesRoot: string,
  exclusions: readonly SafePathVariants[],
  logger: ServerPluginContext['logger']
): Promise<string[]> {
  let rootStats
  try {
    rootStats = await fs.lstat(worktreesRoot)
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return []
    logger.warn('Failed to inspect worktrees root', { worktreesRoot, error })
    return []
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return []

  let topEntries
  try {
    topEntries = await fs.readdir(worktreesRoot, { withFileTypes: true })
  } catch (error) {
    logger.warn('Failed to read worktrees root', { worktreesRoot, error })
    return []
  }

  const orphans: string[] = []
  for (const entry of topEntries) {
    if (entry.name.startsWith('.') || !entry.isDirectory() || entry.isSymbolicLink()) continue
    const level1Path = path.join(worktreesRoot, entry.name)
    const level1Variants = await resolvePathVariantsSafe(level1Path)
    if (!level1Variants.canonical) continue
    if (isContainedInAny(level1Variants, exclusions)) continue

    if (containsAny(level1Variants, exclusions)) {
      let childEntries
      try {
        childEntries = await fs.readdir(level1Path, { withFileTypes: true })
      } catch (error) {
        logger.warn('Failed to read worktree bucket directory', { level1Path, error })
        continue
      }
      for (const child of childEntries) {
        if (child.name.startsWith('.') || !child.isDirectory() || child.isSymbolicLink()) continue
        const level2Path = path.join(level1Path, child.name)
        const level2Variants = await resolvePathVariantsSafe(level2Path)
        if (!level2Variants.canonical) continue
        if (!overlapsAny(level2Variants, exclusions)) {
          orphans.push(level2Path)
        }
      }
      continue
    }

    if (await hasGitMarker(level1Path)) {
      orphans.push(level1Path)
      continue
    }

    let childEntries
    try {
      childEntries = await fs.readdir(level1Path, { withFileTypes: true })
    } catch (error) {
      logger.warn('Failed to inspect untracked worktree directory', { level1Path, error })
      continue
    }
    const subdirs = childEntries.filter(
      (child) => !child.name.startsWith('.') && child.isDirectory() && !child.isSymbolicLink()
    )
    if (subdirs.length === 0) {
      orphans.push(level1Path)
    } else {
      for (const child of subdirs) {
        const level2Path = path.join(level1Path, child.name)
        const level2Variants = await resolvePathVariantsSafe(level2Path)
        if (level2Variants.canonical && !overlapsAny(level2Variants, exclusions)) {
          orphans.push(level2Path)
        }
      }
    }
  }
  return orphans.sort((a, b) => a.localeCompare(b))
}

async function assertRemovableManagedChild(root: string, targetPath: string, label: string): Promise<string> {
  let rootStats
  try {
    rootStats = await fs.lstat(root)
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) {
      throw new PluginError(PluginErrorCode.NOT_FOUND, `${label} root does not exist`)
    }
    throw error
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `${label} root is not a valid directory`)
  }

  const resolvedRoot = path.resolve(root)
  const resolvedTarget = path.resolve(targetPath)
  if (!isStrictlyInside(resolvedRoot, resolvedTarget)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Refusing to remove path outside ${label} root`)
  }
  if (await hasSymlinkSegmentBetween(resolvedRoot, resolvedTarget)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Refusing to remove symlinked path inside ${label} root`)
  }

  let targetStats
  try {
    targetStats = await fs.lstat(resolvedTarget)
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) {
      throw new PluginError(PluginErrorCode.NOT_FOUND, `Target ${label} directory no longer exists`)
    }
    throw error
  }
  if (targetStats.isSymbolicLink() || !targetStats.isDirectory()) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Target ${label} path is not a directory`)
  }

  const [canonicalRoot, canonicalTarget] = await Promise.all([
    resolveCanonicalSafe(resolvedRoot),
    resolveCanonicalSafe(resolvedTarget)
  ])
  if (!canonicalRoot || !canonicalTarget || !isStrictlyInside(canonicalRoot, canonicalTarget)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Target ${label} path escapes managed root`)
  }
  return resolvedTarget
}

interface ParsedWorktreeBlock {
  readonly worktreePath: string
  readonly locked: boolean
}

function parseWorktreeListPorcelain(output: string): ParsedWorktreeBlock[] {
  const blocks: ParsedWorktreeBlock[] = []
  let currentPath: string | null = null
  let locked = false
  const flush = () => {
    if (currentPath) blocks.push({ worktreePath: currentPath, locked })
    currentPath = null
    locked = false
  }
  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine.trim()) {
      flush()
      continue
    }
    if (rawLine.startsWith('worktree ')) {
      flush()
      currentPath = rawLine.slice('worktree '.length).trim()
    } else if (rawLine === 'locked' || rawLine.startsWith('locked ')) {
      locked = true
    }
  }
  flush()
  return blocks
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

async function collectLiveAdminWorktrees(
  commonDir: string,
  repoCanonical: string,
  liveWorktrees: Set<string>,
  logger: ServerPluginContext['logger']
): Promise<boolean> {
  const worktreesAdminDir = path.join(commonDir, 'worktrees')
  try {
    const entries = await fs.readdir(worktreesAdminDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const adminDir = path.join(worktreesAdminDir, entry.name)
      const locked = await pathExistsOrInaccessible(path.join(adminDir, 'locked'))
      if (locked) {
        liveWorktrees.add(`admin:${commonDir}:${entry.name}`)
        continue
      }
      try {
        const rawGitDir = (await fs.readFile(path.join(adminDir, 'gitdir'), 'utf8')).trim()
        if (!rawGitDir) continue
        const pointerFile = path.resolve(adminDir, rawGitDir)
        const checkoutDir = path.dirname(pointerFile)
        const canonicalCheckout = (await resolveCanonicalSafe(checkoutDir)) ?? checkoutDir
        if (canonicalCheckout !== repoCanonical && (await pathExistsOrInaccessible(checkoutDir))) {
          liveWorktrees.add(canonicalCheckout)
        }
      } catch (error) {
        if (!isNodeError(error, 'ENOENT')) return false
      }
    }
    return true
  } catch (error) {
    if (!isNodeError(error, 'ENOENT')) {
      logger.warn('Failed to read Git worktrees admin directory; treating repo as protected', {
        repoPath: commonDir,
        error
      })
      return false
    }
    return true
  }
}

async function collectSubmoduleGitDirs(modulesRoot: string): Promise<{ dirs: string[]; failed: boolean }> {
  const dirs: string[] = []
  const stack = [modulesRoot]
  let failed = false
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (!isNodeError(error, 'ENOENT')) failed = true
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const childPath = path.join(dir, entry.name)
      if (await pathExistsOrInaccessible(path.join(childPath, 'HEAD'))) {
        dirs.push(childPath)
      }
      stack.push(childPath)
    }
  }
  return { dirs, failed }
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
    if (!canonical || visited.has(canonical)) return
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
      if (entry.name.startsWith('.cherry-clone-') && !(await hasGitMarker(childPath))) continue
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

/**
 * Counts live Git linked worktrees depending on `repoPath`, including checkouts
 * retained after `keepFiles` release or created manually via `git worktree add`.
 * Fails closed (`1`) if Git metadata cannot be inspected safely.
 */
export async function countLiveLinkedWorktrees(
  git: Git,
  repoPath: string,
  signal: AbortSignal,
  logger: ServerPluginContext['logger']
): Promise<number> {
  const repoCanonical = await resolveCanonicalSafe(repoPath)
  if (!repoCanonical) return 1

  const liveWorktrees = new Set<string>()

  let commonDir: string
  try {
    const rawCommonDir = (
      await git.run(['rev-parse', '--git-common-dir'], {
        cwd: repoPath,
        signal,
        timeoutMs: 15_000
      })
    ).trim()
    if (!rawCommonDir) return 1
    commonDir = path.resolve(repoPath, rawCommonDir)
  } catch (error) {
    logger.warn('Failed to resolve Git common directory for repo; treating as protected', { repoPath, error })
    return 1
  }
  const commonDirCanonical = (await resolveCanonicalSafe(commonDir)) ?? commonDir

  try {
    const porcelain = await git.run(['worktree', 'list', '--porcelain'], {
      cwd: repoPath,
      signal,
      timeoutMs: 15_000
    })
    for (const block of parseWorktreeListPorcelain(porcelain)) {
      const resolved = path.resolve(block.worktreePath)
      const canonical = (await resolveCanonicalSafe(resolved)) ?? resolved
      // Submodules report their backing `.git/modules/<name>` directory as the primary worktree entry.
      if (canonical === repoCanonical || canonical === commonDirCanonical) continue
      if (block.locked || (await pathExistsOrInaccessible(resolved))) {
        liveWorktrees.add(canonical)
      }
    }
  } catch (error) {
    logger.warn('Failed to inspect Git worktree dependencies for repo; treating as protected', { repoPath, error })
    return 1
  }

  if (!(await collectLiveAdminWorktrees(commonDir, repoCanonical, liveWorktrees, logger))) return 1

  // Deinitialized submodules keep their Git admin dir (including retained linked
  // worktrees) under `.git/modules`, so inspect those repositories too.
  const submodules = await collectSubmoduleGitDirs(path.join(commonDir, 'modules'))
  if (submodules.failed) {
    logger.warn('Failed to inspect Git submodule directories; treating repo as protected', { repoPath })
    return 1
  }
  for (const moduleDir of submodules.dirs) {
    if (!(await collectLiveAdminWorktrees(moduleDir, repoCanonical, liveWorktrees, logger))) return 1
  }

  return liveWorktrees.size
}

export function createVcsStorageProvider(options: CreateVcsStorageProviderOptions): AgentWorkspaceStorageProvider {
  const { git, defaultWorktreesRoot, reposRoot, activeCloneDirs, getSettings, logger } = options

  const isRepoLockActive = async (
    repoPath: string,
    opts?: { ignoreActiveKeys?: ReadonlySet<string>; ignoreSelfFileLock?: boolean }
  ): Promise<boolean> => {
    if (await hasActiveCloneReservation(repoPath, activeCloneDirs, opts?.ignoreActiveKeys)) return true
    if (opts?.ignoreSelfFileLock) return false
    return isCloneLockActive(getCloneLockPath(repoPath))
  }

  const inspectRepoTreeProtection = async (
    repoPath: string,
    signal: AbortSignal,
    opts?: { ignoreActiveKeys?: ReadonlySet<string>; ignoreSelfFileLock?: boolean }
  ): Promise<{ hasActiveCloneLock: boolean; linkedWorktreeCount: number }> => {
    const [selfLock, selfLinked, nested] = await Promise.all([
      isRepoLockActive(repoPath, opts),
      countLiveLinkedWorktrees(git, repoPath, signal, logger),
      inspectNestedRepoTree(repoPath)
    ])
    let hasActiveCloneLock = selfLock
    let linkedWorktreeCount = selfLinked + (nested.failed ? 1 : 0)
    if (!hasActiveCloneLock && nested.lockFiles.length > 0) {
      const lockStates = await Promise.all(nested.lockFiles.map((lockPath) => isCloneLockActive(lockPath)))
      if (lockStates.some(Boolean)) hasActiveCloneLock = true
    }
    if (nested.repos.length > 0) {
      const nestedChecks = await Promise.all(
        nested.repos.map(async (nestedRepo) => ({
          lockActive: await isRepoLockActive(nestedRepo, { ignoreActiveKeys: opts?.ignoreActiveKeys }),
          linkedCount: await countLiveLinkedWorktrees(git, nestedRepo, signal, logger)
        }))
      )
      for (const check of nestedChecks) {
        if (check.lockActive) hasActiveCloneLock = true
        linkedWorktreeCount += check.linkedCount
      }
    }
    return { hasActiveCloneLock, linkedWorktreeCount }
  }

  return {
    id: 'git-storage',

    async getRoots() {
      const settings = await getSettings()
      return {
        activeEnvironmentsRoot: resolveWorktreesRoot(defaultWorktreesRoot, settings.worktreeRootDir),
        defaultEnvironmentsRoot: defaultWorktreesRoot,
        reposRoot
      }
    },

    async scanOrphanDirectories({ excludedPaths }) {
      const exclusions = await Promise.all(excludedPaths.map((p) => resolvePathVariantsSafe(p)))
      return scanOrphanWorktreeDirs(defaultWorktreesRoot, exclusions, logger)
    },

    async removeOrphanDirectory({ path: targetPath, protectedPaths }) {
      const safeTarget = await assertRemovableManagedChild(defaultWorktreesRoot, targetPath, 'worktrees')
      const targetVariants = await resolvePathVariantsSafe(safeTarget)
      if (!targetVariants.canonical) {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Cannot safely canonicalize target worktree path')
      }
      const protectedVariants = await Promise.all(protectedPaths.map((p) => resolvePathVariantsSafe(p)))
      if (overlapsAny(targetVariants, protectedVariants)) {
        throw new PluginError(PluginErrorCode.CONFLICT, 'Refusing to remove a tracked or workspace-claimed directory')
      }
      await fs.rm(safeTarget, { recursive: true, force: false })
      await pruneEmptyParents(path.dirname(safeTarget), defaultWorktreesRoot)
      logger.info('Removed orphan worktree directory', { path: safeTarget })
    },

    async listRepos({ workspacePaths, environmentPaths, environmentParentPaths }, { signal }) {
      const repoDirs = await scanClonedRepoDirs(reposRoot, logger)
      const [workspaceVariants, envVariants, envParentVariants] = await Promise.all([
        Promise.all(workspacePaths.map((p) => resolvePathVariantsSafe(p))),
        Promise.all(environmentPaths.map((p) => resolvePathVariantsSafe(p))),
        Promise.all(environmentParentPaths.map((p) => resolvePathVariantsSafe(p)))
      ])

      return mapWithConcurrency(repoDirs, INSPECT_CONCURRENCY, async (repoPath): Promise<AgentWorkspaceManagedRepo> => {
        const [measure, protection, repoVariants] = await Promise.all([
          measureDirectory(repoPath),
          inspectRepoTreeProtection(repoPath, signal),
          resolvePathVariantsSafe(repoPath)
        ])
        const { hasActiveCloneLock: lockActive, linkedWorktreeCount } = protection
        const boundWorkspaceCount = workspaceVariants.filter(
          (ws) => containsResolvedPath(repoVariants, ws) || containsResolvedPath(ws, repoVariants)
        ).length
        const boundEnvironmentCount =
          envVariants.filter(
            (env) => containsResolvedPath(repoVariants, env) || containsResolvedPath(env, repoVariants)
          ).length +
          envParentVariants.filter(
            (parent) => containsResolvedPath(repoVariants, parent) || containsResolvedPath(parent, repoVariants)
          ).length
        const sizeCompleteness = measure.issueCount > 0 ? 'partial' : 'complete'
        return {
          name: path.basename(repoPath),
          displayPath: path.relative(reposRoot, repoPath).replace(/\\/g, '/'),
          path: repoPath,
          sizeBytes: sizeCompleteness === 'partial' && measure.bytes === 0 ? null : measure.bytes,
          sizeCompleteness,
          hasActiveCloneLock: lockActive,
          inUse: boundWorkspaceCount > 0 || boundEnvironmentCount > 0 || linkedWorktreeCount > 0 || lockActive
        }
      })
    },

    async removeRepo({ path: targetPath, protectedPaths }, { signal }) {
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
        if (protection.hasActiveCloneLock) {
          throw new PluginError(PluginErrorCode.CONFLICT, 'Repository or nested clone is currently being cloned')
        }
        if (protection.linkedWorktreeCount > 0) {
          throw new PluginError(
            PluginErrorCode.CONFLICT,
            'Refusing to remove a repository with live linked Git worktrees'
          )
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
