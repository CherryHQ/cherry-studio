import { realpath } from 'node:fs/promises'

import type { Git } from './git'
import { currentBranch, readRepo } from './repo'
import type { GitRefItem } from './rpcContract'
import { parseStatus } from './worktreeProvisioner'

const DEFAULT_REF_LIMIT = 100

export interface ListGitRefsResult {
  readonly items: GitRefItem[]
  readonly totalCount: number
  readonly currentBranch: string | null
}

export interface InspectBranchSwitchResult {
  readonly dirtyCount: number
  readonly checkedOutInWorktree: boolean
  readonly targetBranchName: string
}

export interface SwitchBranchResult {
  readonly branch: string | null
  readonly stashed: boolean
}

/**
 * Lists local and remote branches for `parentPath` (excluding symbolic remote
 * HEAD pointers), sorted by priority (current, default, worktree, local,
 * remote) and `-committerdate` within each tier.
 */
export async function listGitRefs(
  git: Git,
  parentPath: string,
  opts: { readonly query?: string; readonly limit?: number } = {},
  signal?: AbortSignal
): Promise<ListGitRefsResult> {
  const repo = await readRepo(git, parentPath, signal)
  if (!repo) return { items: [], totalCount: 0, currentBranch: null }

  const [refsStdout, porcelainStdout, originHeadRaw, headBranch] = await Promise.all([
    git
      .run(
        [
          'for-each-ref',
          '--sort=-committerdate',
          '--format=%(refname)%09%(refname:lstrip=2)%09%(HEAD)',
          'refs/heads',
          'refs/remotes'
        ],
        { cwd: repo.root, signal }
      )
      .catch(() => ''),
    git.run(['worktree', 'list', '--porcelain'], { cwd: repo.root, signal }).catch(() => ''),
    git
      .run(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { cwd: repo.root, signal })
      .catch(() => ''),
    currentBranch(git, repo.root, signal)
  ])

  const worktreeBranches = parseWorktreeBranches(porcelainStdout)
  const rawItems: Array<{ refname: string; shortName: string; isCurrent: boolean; kind: 'local' | 'remote' }> = []
  for (const line of refsStdout.split('\n')) {
    if (!line.trim()) continue
    const [refname, shortName, headMarker] = line.split('\t')
    if (!refname || !shortName) continue
    if (refname.endsWith('/HEAD') || shortName.endsWith('/HEAD')) continue
    rawItems.push({
      refname,
      shortName,
      isCurrent: headMarker?.trim() === '*',
      kind: refname.startsWith('refs/remotes/') ? 'remote' : 'local'
    })
  }

  const localNames = new Set(rawItems.filter((item) => item.kind === 'local').map((item) => item.shortName))
  const defaultBranch = resolveDefaultBranch(originHeadRaw, localNames)

  const items: GitRefItem[] = rawItems.map((item) => ({
    ref: item.shortName,
    name: item.shortName,
    kind: item.kind,
    isCurrent: item.isCurrent,
    isDefault: item.kind === 'local' && defaultBranch !== null && item.shortName === defaultBranch,
    isWorktree: item.kind === 'local' && !item.isCurrent && worktreeBranches.has(item.shortName)
  }))

  items.sort((a, b) => refTier(a) - refTier(b))

  const normalizedQuery = opts.query?.trim().toLowerCase() ?? ''
  const filtered = normalizedQuery ? items.filter((item) => item.name.toLowerCase().includes(normalizedQuery)) : items
  const limit = opts.limit ?? DEFAULT_REF_LIMIT

  return {
    items: filtered.slice(0, limit),
    totalCount: filtered.length,
    currentBranch: headBranch
  }
}

export async function getWorkspaceCurrentBranch(
  git: Git,
  workspacePath: string,
  signal?: AbortSignal
): Promise<{ readonly branch: string | null }> {
  const repo = await readRepo(git, workspacePath, signal)
  if (!repo) return { branch: null }
  return { branch: await currentBranch(git, repo.root, signal) }
}

function assertSafeRefName(ref: string): void {
  const hasControlOrWhitespace =
    /\s/.test(ref) || [...ref].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)
  if (!ref || ref.startsWith('-') || hasControlOrWhitespace || ref.includes('..')) {
    throw new Error(`Invalid Git ref: ${ref}`)
  }
}

export function resolveTargetBranchName(targetRef: string, targetKind: 'local' | 'remote'): string {
  if (targetKind === 'local') return targetRef
  const slash = targetRef.indexOf('/')
  return slash >= 0 ? targetRef.slice(slash + 1) : targetRef
}

async function countDirtyPaths(git: Git, cwd: string, signal?: AbortSignal): Promise<number> {
  const stdout = await git.run(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd, signal })
  return parseStatus(stdout).changed
}

async function isBranchCheckedOutElsewhere(
  git: Git,
  repoRoot: string,
  targetBranch: string,
  signal?: AbortSignal
): Promise<boolean> {
  const [porcelain, normalizedSelf] = await Promise.all([
    git.run(['worktree', 'list', '--porcelain'], { cwd: repoRoot, signal }).catch(() => ''),
    realpath(repoRoot).catch(() => repoRoot)
  ])
  const entries = parseWorktreeEntries(porcelain)
  for (const entry of entries) {
    if (entry.branch !== targetBranch) continue
    const normalizedEntry = await realpath(entry.worktreePath).catch(() => entry.worktreePath)
    if (normalizedEntry !== normalizedSelf) return true
  }
  return false
}

/**
 * Inspects working tree cleanliness and linked-worktree conflicts before switching branches.
 */
export async function inspectBranchSwitch(
  git: Git,
  workspacePath: string,
  targetRef: string,
  targetKind: 'local' | 'remote',
  signal?: AbortSignal
): Promise<InspectBranchSwitchResult> {
  assertSafeRefName(targetRef)
  const targetBranchName = resolveTargetBranchName(targetRef, targetKind)
  const repo = await readRepo(git, workspacePath, signal)
  if (!repo) throw new Error(`Not a Git repository: ${workspacePath}`)

  const [dirtyCount, checkedOutInWorktree] = await Promise.all([
    countDirtyPaths(git, repo.root, signal),
    isBranchCheckedOutElsewhere(git, repo.root, targetBranchName, signal)
  ])

  return { dirtyCount, checkedOutInWorktree, targetBranchName }
}

/**
 * Switches the checked-out branch in `workspacePath` without forcing destructive resets.
 * When `strategy === 'stash'` and the working tree is dirty, stashes changes (including
 * untracked files) beforehand and restores the stash automatically if checkout fails.
 */
export async function switchBranch(
  git: Git,
  workspacePath: string,
  targetRef: string,
  targetKind: 'local' | 'remote',
  strategy: 'normal' | 'stash',
  signal?: AbortSignal
): Promise<SwitchBranchResult> {
  assertSafeRefName(targetRef)
  const repo = await readRepo(git, workspacePath, signal)
  if (!repo) throw new Error(`Not a Git repository: ${workspacePath}`)

  const targetBranchName = resolveTargetBranchName(targetRef, targetKind)
  if (await isBranchCheckedOutElsewhere(git, repo.root, targetBranchName, signal)) {
    throw new Error(`Branch ${targetBranchName} is already checked out in another worktree`)
  }

  let checkoutArgs: string[]
  if (targetKind === 'local') {
    const localExists = await git.succeeds(['show-ref', '--verify', '--quiet', `refs/heads/${targetRef}`], {
      cwd: repo.root,
      signal
    })
    if (!localExists) throw new Error(`Local branch not found: ${targetRef}`)
    checkoutArgs = ['checkout', '--no-overwrite-ignore', targetRef]
  } else {
    const remoteExists = await git.succeeds(['show-ref', '--verify', '--quiet', `refs/remotes/${targetRef}`], {
      cwd: repo.root,
      signal
    })
    if (!remoteExists) throw new Error(`Remote branch not found: ${targetRef}`)
    if (!(await git.succeeds(['check-ref-format', `refs/heads/${targetBranchName}`], { cwd: repo.root, signal }))) {
      throw new Error(`Invalid target branch name: ${targetBranchName}`)
    }
    const localExists = await git.succeeds(['show-ref', '--verify', '--quiet', `refs/heads/${targetBranchName}`], {
      cwd: repo.root,
      signal
    })
    checkoutArgs = localExists
      ? ['checkout', '--no-overwrite-ignore', targetBranchName]
      : ['checkout', '--no-overwrite-ignore', '--track', '-b', targetBranchName, targetRef]
  }

  let createdStashOid: string | null = null
  if (strategy === 'stash') {
    const dirtyCount = await countDirtyPaths(git, repo.root, signal)
    if (dirtyCount > 0) {
      const beforeStashOid = (
        await git.run(['rev-parse', '--verify', '--quiet', 'refs/stash'], { cwd: repo.root, signal }).catch(() => '')
      ).trim()
      await git.run(['stash', 'push', '--include-untracked', '-m', `Cherry Studio: switch to ${targetBranchName}`], {
        cwd: repo.root,
        signal
      })
      const afterStashOid = (
        await git.run(['rev-parse', '--verify', '--quiet', 'refs/stash'], { cwd: repo.root, signal }).catch(() => '')
      ).trim()
      if (afterStashOid && afterStashOid !== beforeStashOid) {
        createdStashOid = afterStashOid
      }
    }
  }

  try {
    await git.run(checkoutArgs, { cwd: repo.root, signal })
  } catch (err) {
    if (createdStashOid) {
      const currentStashOid = (
        await git.run(['rev-parse', '--verify', '--quiet', 'refs/stash'], { cwd: repo.root }).catch(() => '')
      ).trim()
      if (currentStashOid === createdStashOid) {
        await git.run(['stash', 'pop'], { cwd: repo.root }).catch(() => {})
      }
    }
    throw err
  }

  return {
    branch: await currentBranch(git, repo.root, signal),
    stashed: createdStashOid !== null
  }
}

function refTier(item: GitRefItem): number {
  if (item.isCurrent) return 0
  if (item.isDefault) return 1
  if (item.isWorktree) return 2
  if (item.kind === 'local') return 3
  return 4
}

function resolveDefaultBranch(originHeadRaw: string, localNames: ReadonlySet<string>): string | null {
  const trimmed = originHeadRaw.trim()
  if (trimmed) {
    const slash = trimmed.indexOf('/')
    const candidate = slash >= 0 ? trimmed.slice(slash + 1) : trimmed
    if (localNames.has(candidate)) return candidate
  }
  if (localNames.has('main')) return 'main'
  if (localNames.has('master')) return 'master'
  return null
}

function parseWorktreeEntries(porcelain: string): Array<{ worktreePath: string; branch: string }> {
  const entries: Array<{ worktreePath: string; branch: string }> = []
  let currentPath: string | null = null
  for (const line of porcelain.split('\n')) {
    if (line.startsWith('worktree ')) {
      currentPath = line.slice('worktree '.length).trim()
    } else if (line.startsWith('branch refs/heads/') && currentPath) {
      entries.push({
        worktreePath: currentPath,
        branch: line.slice('branch refs/heads/'.length).trim()
      })
    } else if (!line.trim()) {
      currentPath = null
    }
  }
  return entries
}

function parseWorktreeBranches(porcelain: string): Set<string> {
  return new Set(parseWorktreeEntries(porcelain).map((entry) => entry.branch))
}
