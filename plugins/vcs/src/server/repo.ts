import { realpathSync } from 'node:fs'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'

import { type Git, GitCommandError } from './git'

export function normalizeWorkspaceKeyPath(workspacePath: string): string {
  const resolved = path.resolve(workspacePath)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

export interface GitRepo {
  /** Top level of the checkout `cwd` belongs to. */
  readonly root: string
  /** Checkout-specific gitdir (equals `commonDir` for the main checkout). */
  readonly gitDir: string
  /** Shared `.git` directory of the repository and all its worktrees. */
  readonly commonDir: string
  /** True when `root` is a linked worktree rather than the main checkout. */
  readonly isLinkedWorktree: boolean
  /** True when the repository uses the reftable ref backend (disables direct loose HEAD/ref reads). */
  readonly usesReftable?: boolean
}

async function isFile(target: string): Promise<boolean> {
  try {
    return (await lstat(target)).isFile()
  } catch {
    return false
  }
}

async function isDir(target: string): Promise<boolean> {
  try {
    return (await lstat(target)).isDirectory()
  } catch {
    return false
  }
}

async function looksLikeBareRepo(dir: string): Promise<boolean> {
  const [hasHead, hasObjects, hasRefs] = await Promise.all([
    isFile(path.join(dir, 'HEAD')),
    isDir(path.join(dir, 'objects')),
    isDir(path.join(dir, 'refs'))
  ])
  return hasHead && hasObjects && hasRefs
}

export async function tryResolveRepoNode(cwd: string): Promise<GitRepo | null | 'fallback'> {
  let start: string
  try {
    const info = await lstat(cwd)
    if (!info.isDirectory()) return 'fallback'
    start = await realpath(cwd)
  } catch {
    // Non-existent paths (including unit-test mocks) fall back to `git rev-parse`.
    return 'fallback'
  }

  let dir = start
  while (true) {
    // Inside a `.git` metadata directory is not a worktree checkout.
    if (path.basename(dir) === '.git') return 'fallback'

    const dotGit = path.join(dir, '.git')
    let dotGitStat: Awaited<ReturnType<typeof lstat>> | null = null
    try {
      dotGitStat = await lstat(dotGit)
    } catch {
      dotGitStat = null
    }

    if (dotGitStat) {
      if (dotGitStat.isSymbolicLink()) return 'fallback'
      if (dotGitStat.isDirectory()) {
        if (!(await isFile(path.join(dotGit, 'HEAD')))) return 'fallback'
        const resolvedGitDir = await realpath(dotGit).catch(() => dotGit)
        const usesReftable = await isDir(path.join(resolvedGitDir, 'reftable'))
        return {
          root: dir,
          gitDir: resolvedGitDir,
          commonDir: resolvedGitDir,
          isLinkedWorktree: false,
          usesReftable
        }
      }
      if (dotGitStat.isFile()) {
        const content = await readFile(dotGit, 'utf8').catch(() => '')
        const match = /^gitdir:\s*(.+?)\r?\n?$/.exec(content)
        if (!match) return 'fallback'
        const rawGitDir = path.resolve(dir, match[1])
        if (!(await isFile(path.join(rawGitDir, 'HEAD')))) return 'fallback'
        const resolvedGitDir = await realpath(rawGitDir).catch(() => rawGitDir)
        let resolvedCommonDir = resolvedGitDir
        const commonDirFile = path.join(resolvedGitDir, 'commondir')
        if (await isFile(commonDirFile)) {
          const relCommon = (await readFile(commonDirFile, 'utf8').catch(() => '')).replace(/\r?\n$/, '')
          if (!relCommon) return 'fallback'
          const candidateCommon = path.resolve(resolvedGitDir, relCommon)
          resolvedCommonDir = await realpath(candidateCommon).catch(() => candidateCommon)
        }
        const usesReftable = await isDir(path.join(resolvedCommonDir, 'reftable'))
        return {
          root: dir,
          gitDir: resolvedGitDir,
          commonDir: resolvedCommonDir,
          isLinkedWorktree: resolvedGitDir !== resolvedCommonDir,
          usesReftable
        }
      }
      return 'fallback'
    }

    if (await looksLikeBareRepo(dir)) return 'fallback'

    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/** CLI fallback for non-standard layouts (bare repos, symlinks, mock runners). */
async function readRepoViaGit(git: Git, cwd: string, signal?: AbortSignal): Promise<GitRepo | null> {
  const revParsePath = async (flag: string): Promise<string | null> => {
    try {
      // Query one path per invocation so embedded newlines inside directory names cannot be misparsed.
      return (await git.run(['rev-parse', flag], { cwd, signal })).replace(/\r?\n$/, '') || null
    } catch (error) {
      if (error instanceof GitCommandError && error.exitCode !== null) return null
      throw error
    }
  }

  const root = await revParsePath('--show-toplevel')
  if (!root) return null
  const [gitDir, commonDir] = await Promise.all([revParsePath('--git-dir'), revParsePath('--git-common-dir')])
  if (!gitDir || !commonDir) return null
  const resolvedGitDir = path.resolve(cwd, gitDir)
  const resolvedCommonDir = path.resolve(cwd, commonDir)
  const usesReftable = await isDir(path.join(resolvedCommonDir, 'reftable'))
  return {
    root,
    gitDir: resolvedGitDir,
    commonDir: resolvedCommonDir,
    isLinkedWorktree: resolvedGitDir !== resolvedCommonDir,
    usesReftable
  }
}

/**
 * Resolves the Git checkout containing `cwd` via pure-Node `.git` traversal,
 * falling back to `git rev-parse` only on non-standard layouts or virtual/mock paths.
 */
export async function resolveRepoFast(git: Git, cwd: string, signal?: AbortSignal): Promise<GitRepo | null> {
  signal?.throwIfAborted()
  const fast = await tryResolveRepoNode(cwd)
  if (fast !== 'fallback') return fast
  return readRepoViaGit(git, cwd, signal)
}

/** The repository containing `cwd`, or `null` when `cwd` is not inside a Git checkout. */
export async function readRepo(git: Git, cwd: string, signal?: AbortSignal): Promise<GitRepo | null> {
  return resolveRepoFast(git, cwd, signal)
}

/** Reads `<gitDir>/HEAD` without spawning Git when the checkout uses files-backed refs. */
export async function readHeadFast(
  git: Git,
  repo: GitRepo,
  signal?: AbortSignal
): Promise<
  | { readonly kind: 'branch'; readonly name: string; readonly fullRef: string }
  | { readonly kind: 'detached'; readonly sha: string }
  | null
> {
  if (!repo.usesReftable) {
    try {
      const raw = (await readFile(path.join(repo.gitDir, 'HEAD'), 'utf8')).replace(/\r?\n$/, '')
      if (raw.startsWith('ref: ')) {
        const fullRef = raw.slice('ref: '.length).trim()
        if (fullRef.startsWith('refs/heads/')) {
          const name = fullRef.slice('refs/heads/'.length)
          if (name) return { kind: 'branch', name, fullRef }
        }
      } else if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(raw)) {
        return { kind: 'detached', sha: raw }
      }
    } catch {
      // Fall through to CLI on unreadable HEAD or virtual test repos.
    }
  }

  const ref = await currentHeadRef(git, repo.root, signal)
  if (ref) {
    const name = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
    return { kind: 'branch', name, fullRef: ref }
  }
  const sha = await git
    .run(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: repo.root, signal })
    .then((out) => out.trim())
    .catch(() => '')
  return sha ? { kind: 'detached', sha } : null
}

export async function currentBranch(git: Git, cwd: string, signal?: AbortSignal): Promise<string | null> {
  const ref = await currentHeadRef(git, cwd, signal)
  if (!ref) return null
  // `symbolic-ref --short` prepends `heads/` when a tag shares the branch name.
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
}

/** Fully qualified HEAD ref (e.g. `refs/heads/main`), or `null` when detached. */
export async function currentHeadRef(git: Git, cwd: string, signal?: AbortSignal): Promise<string | null> {
  try {
    return (await git.run(['symbolic-ref', '--quiet', 'HEAD'], { cwd, signal })).replace(/\r?\n$/, '') || null
  } catch (error) {
    if (error instanceof GitCommandError && error.exitCode !== null) return null
    throw error
  }
}
