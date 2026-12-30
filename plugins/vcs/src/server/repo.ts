import { realpathSync } from 'node:fs'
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
  /** Shared `.git` directory of the repository and all its worktrees. */
  readonly commonDir: string
  /** True when `root` is a linked worktree rather than the main checkout. */
  readonly isLinkedWorktree: boolean
}

/** The repository containing `cwd`, or `null` when `cwd` is not inside a Git checkout. */
export async function readRepo(git: Git, cwd: string, signal?: AbortSignal): Promise<GitRepo | null> {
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
  return { root, commonDir: resolvedCommonDir, isLinkedWorktree: resolvedGitDir !== resolvedCommonDir }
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
