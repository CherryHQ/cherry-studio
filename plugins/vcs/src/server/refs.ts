import { realpath } from 'node:fs/promises'

import type { Git } from './git'
import { currentBranch, currentHeadRef, readRepo } from './repo'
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
          '--format=%(refname)%09%(refname:lstrip=2)%09%(HEAD)%09%(symref)',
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
    const [refname, shortName, headMarker, symref] = line.split('\t')
    if (!refname || !shortName) continue
    if (symref?.trim()) continue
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
    ref: item.refname,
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

function hasControlOrWhitespace(value: string): boolean {
  return /\s/.test(value) || [...value].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)
}

function assertSafeRefName(ref: string): void {
  if (
    !ref ||
    ref.startsWith('-') ||
    ref === '@' ||
    ref.includes('@{') ||
    hasControlOrWhitespace(ref) ||
    ref.includes('..')
  ) {
    throw new Error(`Invalid Git ref: ${ref}`)
  }
}

function assertSafeBranchOperand(branch: string): void {
  if (
    !branch ||
    branch.startsWith('-') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch === 'HEAD' ||
    branch === '@' ||
    branch.includes('@{') ||
    hasControlOrWhitespace(branch) ||
    branch.includes('..')
  ) {
    throw new Error(`Invalid Git ref: ${branch}`)
  }
}

function stripLocalRefPrefix(ref: string): string {
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
}

function stripRemoteRefPrefix(ref: string): string {
  return ref.startsWith('refs/remotes/') ? ref.slice('refs/remotes/'.length) : ref
}

export function resolveTargetBranchName(targetRef: string, targetKind: 'local' | 'remote'): string {
  if (targetKind === 'local') return stripLocalRefPrefix(targetRef)
  const short = stripRemoteRefPrefix(targetRef)
  const slash = short.indexOf('/')
  return slash >= 0 ? short.slice(slash + 1) : short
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
  if (targetKind === 'remote') {
    assertSafeRefName(stripRemoteRefPrefix(targetRef))
  }
  const targetBranchName = resolveTargetBranchName(targetRef, targetKind)
  assertSafeBranchOperand(targetBranchName)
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
  const targetBranchName = resolveTargetBranchName(targetRef, targetKind)
  assertSafeBranchOperand(targetBranchName)
  if (targetKind === 'remote') {
    assertSafeRefName(stripRemoteRefPrefix(targetRef))
  }

  const repo = await readRepo(git, workspacePath, signal)
  if (!repo) throw new Error(`Not a Git repository: ${workspacePath}`)

  if (await isBranchCheckedOutElsewhere(git, repo.root, targetBranchName, signal)) {
    throw new Error(`Branch ${targetBranchName} is already checked out in another worktree`)
  }

  let checkoutArgs: string[]
  if (targetKind === 'local') {
    const localBranch = stripLocalRefPrefix(targetRef)
    assertSafeBranchOperand(localBranch)
    const localExists = await git.succeeds(['show-ref', '--verify', '--quiet', `refs/heads/${localBranch}`], {
      cwd: repo.root,
      signal
    })
    if (!localExists) throw new Error(`Local branch not found: ${localBranch}`)
    checkoutArgs = ['checkout', '--no-overwrite-ignore', localBranch]
  } else {
    const remoteShort = stripRemoteRefPrefix(targetRef)
    assertSafeRefName(remoteShort)
    assertSafeBranchOperand(targetBranchName)
    const remoteExists = await git.succeeds(['show-ref', '--verify', '--quiet', `refs/remotes/${remoteShort}`], {
      cwd: repo.root,
      signal
    })
    if (!remoteExists) throw new Error(`Remote branch not found: ${remoteShort}`)
    if (!(await git.succeeds(['check-ref-format', `refs/heads/${targetBranchName}`], { cwd: repo.root, signal }))) {
      throw new Error(`Invalid target branch name: ${targetBranchName}`)
    }
    const localExists = await git.succeeds(['show-ref', '--verify', '--quiet', `refs/heads/${targetBranchName}`], {
      cwd: repo.root,
      signal
    })
    if (localExists) {
      const expectedUpstream = `refs/remotes/${remoteShort}`
      const trackedUpstream = await git
        .run(['for-each-ref', '--format=%(upstream)', `refs/heads/${targetBranchName}`], { cwd: repo.root, signal })
        .then((out) => out.trim())
        .catch(() => '')
      if (trackedUpstream !== expectedUpstream) {
        const detail = trackedUpstream
          ? `tracks ${stripRemoteRefPrefix(trackedUpstream)}`
          : 'does not track a remote branch'
        throw new Error(`Local branch "${targetBranchName}" already exists and ${detail}, not ${remoteShort}`)
      }
      checkoutArgs = ['checkout', '--no-overwrite-ignore', targetBranchName]
    } else {
      checkoutArgs = [
        'checkout',
        '--no-overwrite-ignore',
        '--track',
        '-b',
        targetBranchName,
        `refs/remotes/${remoteShort}`
      ]
    }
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

  const beforeHeadRef = createdStashOid ? await currentHeadRef(git, repo.root, signal) : null
  const beforeHeadOid = createdStashOid
    ? (await git.run(['rev-parse', '--verify', 'HEAD'], { cwd: repo.root, signal }).catch(() => '')).trim()
    : ''

  try {
    await git.run(checkoutArgs, { cwd: repo.root, signal })
  } catch (err) {
    if (createdStashOid) {
      const [afterHeadRef, afterHeadOid, currentStashOid] = await Promise.all([
        currentHeadRef(git, repo.root),
        git.run(['rev-parse', '--verify', 'HEAD'], { cwd: repo.root }).then(
          (out) => out.trim(),
          () => ''
        ),
        git.run(['rev-parse', '--verify', '--quiet', 'refs/stash'], { cwd: repo.root }).then(
          (out) => out.trim(),
          () => ''
        )
      ])
      // A failing post-checkout hook can leave HEAD on the target branch; never apply original work there.
      const stayedOnOriginalCheckout =
        Boolean(beforeHeadOid) && afterHeadOid === beforeHeadOid && afterHeadRef === beforeHeadRef
      if (!stayedOnOriginalCheckout) {
        throw new Error(
          `Branch switch failed after changing HEAD; your stashed changes were preserved in Git stash (${createdStashOid}): ${errorMessage(err)}`,
          { cause: err }
        )
      }
      if (currentStashOid !== createdStashOid) {
        throw new Error(
          `Branch switch failed and stash ${createdStashOid} is no longer at refs/stash so it was not popped automatically: ${errorMessage(err)}`,
          { cause: err }
        )
      }
      try {
        await git.run(['stash', 'pop', '--index'], { cwd: repo.root })
      } catch (popErr) {
        throw new Error(
          `Branch switch failed and automatic stash restore could not complete; your stashed changes remain preserved in Git stash (${createdStashOid}): ${errorMessage(err)} (restore error: ${errorMessage(popErr)})`,
          { cause: err }
        )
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseWorktreeEntries(porcelain: string): Array<{ worktreePath: string; branch: string }> {
  const entries: Array<{ worktreePath: string; branch: string }> = []
  let currentPath: string | null = null
  for (const line of porcelain.split('\n')) {
    if (line.startsWith('worktree ')) {
      currentPath = line.slice('worktree '.length).replace(/\r$/, '')
    } else if (line.startsWith('branch refs/heads/') && currentPath) {
      entries.push({
        worktreePath: currentPath,
        branch: line.slice('branch refs/heads/'.length).replace(/\r$/, '')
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
