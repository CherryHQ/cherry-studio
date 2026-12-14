import path from 'node:path'

import { type Git, GitCommandError } from './git'

export interface GitRepo {
  /** Top level of the checkout `cwd` belongs to. */
  readonly root: string
  /** Shared `.git` directory of the repository and all its worktrees. */
  readonly commonDir: string
  /** True when `root` is a linked worktree rather than the main checkout. */
  readonly isLinkedWorktree: boolean
}

/** The repository containing `cwd`, or `null` when `cwd` is not inside a Git checkout. */
export async function readRepo(git: Git, cwd: string, signal?: AbortSignal): Promise<GitRepo | null> {
  let stdout: string
  try {
    stdout = await git.run(['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'], { cwd, signal })
  } catch (error) {
    if (error instanceof GitCommandError && error.exitCode !== null) return null
    throw error
  }
  // Strip only line delimiters so directory names with leading or trailing spaces remain intact.
  const [root, gitDir, commonDir] = stdout.replace(/\r?\n$/, '').split(/\r?\n/)
  if (!root || !gitDir || !commonDir) return null
  const resolvedGitDir = path.resolve(cwd, gitDir)
  const resolvedCommonDir = path.resolve(cwd, commonDir)
  return { root, commonDir: resolvedCommonDir, isLinkedWorktree: resolvedGitDir !== resolvedCommonDir }
}

export async function currentBranch(git: Git, cwd: string, signal?: AbortSignal): Promise<string | null> {
  try {
    return (
      (await git.run(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd, signal })).replace(/\r?\n$/, '') || null
    )
  } catch (error) {
    if (error instanceof GitCommandError && error.exitCode !== null) return null
    throw error
  }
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
