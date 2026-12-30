import { realpath } from 'node:fs/promises'

import type { Git } from './git'
import { currentHeadRef, readRepo } from './repo'
import type { GitBranchRow, GitRefItem, InspectSwitchResult, ListRefsInput, RefListResult } from './rpcContract'
import { parseStatus } from './worktreeProvisioner'
import { listWorktrees } from './worktrees'

const DEFAULT_REF_LIMIT = 100

type RefListOptions = Readonly<Pick<ListRefsInput, 'query' | 'limit'> & { forPicker?: boolean }>

export interface SwitchBranchResult {
  readonly branch: string | null
  readonly stashed: boolean
}

function stripLocalRefPrefix(ref: string): string {
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
}

// The picker matches local names exactly. Git's disambiguated short ref for
// commands can include "heads/" when a tag and a branch share the same name.
export async function pickerBranchName(git: Git, cwd: string, signal?: AbortSignal) {
  const ref = await currentHeadRef(git, cwd, signal)
  return ref && stripLocalRefPrefix(ref)
}

/**
 * Lists local and remote branches for `parentPath` (excluding symbolic remote
 * HEAD pointers). Pickers sort current, default, local, then remote. Provider
 * lists also prioritize worktree branches. Each tier follows `-committerdate`.
 */
export async function listGitRefs(
  git: Git,
  parentPath: string,
  opts: RefListOptions = {},
  signal?: AbortSignal
): Promise<RefListResult> {
  const repo = await readRepo(git, parentPath, signal)
  if (!repo) return { items: [], totalCount: 0, currentBranch: null }

  const head = pickerBranchName(git, repo.root, signal)
  const rows = listCheckoutRefs(git, repo.root, opts, head, signal)
  // Let the picker retry failed pages instead of treating errors as the end of the list.
  if (opts.query || opts.forPicker) return rows
  return rows.catch(async () => ({ items: [], totalCount: 0, currentBranch: await head }))
}

export interface RemoteFetchRefspec {
  readonly remote: string
  readonly src: string
  readonly dst: string
}

function parseRemoteFetchRefspecs(stdout: string): RemoteFetchRefspec[] {
  const specs: RemoteFetchRefspec[] = []
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const spaceIdx = trimmed.indexOf(' ')
    if (spaceIdx <= 0) continue
    const key = trimmed.slice(0, spaceIdx)
    const rawValue = trimmed.slice(spaceIdx + 1).trim()
    if (!key.startsWith('remote.') || !key.endsWith('.fetch') || !rawValue || rawValue.startsWith('^')) continue
    const remote = key.slice('remote.'.length, -'.fetch'.length)
    const spec = rawValue.startsWith('+') ? rawValue.slice(1) : rawValue
    const colonIdx = spec.indexOf(':')
    if (!remote || colonIdx <= 0 || colonIdx === spec.length - 1) continue
    const src = spec.slice(0, colonIdx)
    const dst = spec.slice(colonIdx + 1)
    if (src && dst) specs.push({ remote, src, dst })
  }
  return specs
}

function matchRefspecPattern(pattern: string, ref: string): string | null {
  const starIdx = pattern.indexOf('*')
  if (starIdx === -1) return pattern === ref ? '' : null
  const prefix = pattern.slice(0, starIdx)
  const suffix = pattern.slice(starIdx + 1)
  if (!ref.startsWith(prefix) || !ref.endsWith(suffix) || ref.length < prefix.length + suffix.length) return null
  return ref.slice(prefix.length, suffix.length > 0 ? -suffix.length : undefined)
}

function substituteRefspecPattern(pattern: string, capture: string): string | null {
  const starIdx = pattern.indexOf('*')
  if (starIdx === -1) return capture === '' ? pattern : null
  return `${pattern.slice(0, starIdx)}${capture}${pattern.slice(starIdx + 1)}`
}

export async function readRemoteFetchRefspecs(
  git: Git,
  cwd: string,
  signal?: AbortSignal
): Promise<RemoteFetchRefspec[]> {
  const stdout = await git.run(['config', '--get-regexp', '^remote\\..+\\.fetch$'], { cwd, signal }).catch(() => '')
  return parseRemoteFetchRefspecs(stdout)
}

/** Resolves the upstream `{ remote, ref }` fetch source for a remote-tracking ref using configured fetch refspecs. */
export function resolveFetchSourceForTrackingRef(
  trackingRef: string,
  refspecs: readonly RemoteFetchRefspec[]
): { remote: string; ref: string } | undefined {
  for (const spec of refspecs) {
    const capture = matchRefspecPattern(spec.dst, trackingRef)
    if (capture === null) continue
    const sourceRef = substituteRefspecPattern(spec.src, capture)
    if (sourceRef?.startsWith('refs/heads/')) {
      return { remote: spec.remote, ref: sourceRef }
    }
  }
  // Fallback for repos without an explicit fetch refspec for this remote (e.g. manually created tracking refs).
  if (!trackingRef.startsWith('refs/remotes/')) return undefined
  const short = trackingRef.slice('refs/remotes/'.length)
  const slash = short.indexOf('/')
  if (slash <= 0 || slash === short.length - 1) return undefined
  const remote = short.slice(0, slash)
  if (refspecs.some((spec) => spec.remote === remote)) return undefined
  return { remote, ref: `refs/heads/${short.slice(slash + 1)}` }
}

/** Resolves the local remote-tracking ref for `(remote, fetchRef)` using configured fetch refspecs. */
export function resolveTrackingRefForFetchSource(
  remote: string,
  fetchRef: string,
  refspecs: readonly RemoteFetchRefspec[]
): string | null {
  for (const spec of refspecs) {
    if (spec.remote !== remote) continue
    const capture = matchRefspecPattern(spec.src, fetchRef)
    if (capture === null) continue
    const dstRef = substituteRefspecPattern(spec.dst, capture)
    if (dstRef?.startsWith('refs/remotes/')) return dstRef
  }
  if (!fetchRef.startsWith('refs/heads/')) return null
  const branch = fetchRef.slice('refs/heads/'.length)
  return branch ? `refs/remotes/${remote}/${branch}` : null
}

/** Use the same HEAD observation for both the branch label and the row markers. */
export async function listCheckoutRefs(
  git: Git,
  cwd: string,
  opts: RefListOptions,
  head: Promise<string | null>,
  signal?: AbortSignal
): Promise<RefListResult> {
  const [refsStdout, worktrees, originHeadRaw, branch, fetchRefspecs] = await Promise.all([
    git.run(
      [
        'for-each-ref',
        '--sort=-committerdate',
        '--format=%(refname)%09%(refname:lstrip=2)%09%(symref)%09%(upstream:remotename)%09%(upstream:remoteref)',
        'refs/heads',
        'refs/remotes'
      ],
      { cwd, signal }
    ),
    listWorktrees(git, cwd, signal).catch(() => []),
    git.run(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], { cwd, signal }).catch(() => ''),
    head,
    readRemoteFetchRefspecs(git, cwd, signal)
  ])

  const worktreeBranches = new Set(worktrees.flatMap(({ head }) => (head.kind === 'branch' ? [head.name] : [])))
  const rawItems: Array<{
    refname: string
    shortName: string
    isCurrent: boolean
    kind: 'local' | 'remote'
    upstream?: GitRefItem['upstream']
  }> = []
  for (const line of refsStdout.split('\n')) {
    if (!line.trim()) continue
    const [refname, shortName, symref, remote, ref] = line.split('\t')
    if (!refname || !shortName) continue
    if (symref?.trim()) continue
    const kind = refname.startsWith('refs/remotes/') ? 'remote' : 'local'
    const upstream =
      kind === 'local'
        ? remote && remote !== '.' && ref?.startsWith('refs/heads/')
          ? { remote, ref }
          : undefined
        : resolveFetchSourceForTrackingRef(refname, fetchRefspecs)
    rawItems.push({
      refname,
      shortName,
      upstream,
      isCurrent: kind === 'local' && shortName === branch,
      kind
    })
  }

  const localNames = new Set(rawItems.filter((item) => item.kind === 'local').map((item) => item.shortName))
  const defaultBranch = resolveDefaultBranch(originHeadRaw, localNames)

  const items: GitRefItem[] = rawItems.map((item) => ({
    ref: item.refname,
    name: item.shortName,
    kind: item.kind,
    upstream: item.upstream,
    isCurrent: item.isCurrent,
    isDefault: item.kind === 'local' && defaultBranch !== null && item.shortName === defaultBranch,
    isWorktree: item.kind === 'local' && !item.isCurrent && worktreeBranches.has(item.shortName)
  }))

  // Preserve Git's commit-date order within each priority tier.
  items.sort((a, b) => refTier(a, opts.forPicker) - refTier(b, opts.forPicker))

  const normalizedQuery = opts.query?.trim().toLowerCase() ?? ''
  const filtered = normalizedQuery ? items.filter((item) => item.name.toLowerCase().includes(normalizedQuery)) : items
  const limit = opts.limit ?? DEFAULT_REF_LIMIT

  return {
    items: filtered.slice(0, limit),
    totalCount: filtered.length,
    currentBranch: branch
  }
}

export function groupGitRefs(items: readonly GitRefItem[], activeRef?: string): GitBranchRow[] {
  const branches = new Map<string, GitBranchRow>()
  let active: GitBranchRow | undefined
  for (const item of items) {
    const name = item.kind === 'remote' ? item.name.slice(item.name.indexOf('/') + 1) : item.name
    let row = branches.get(name)
    if (!row) {
      row = { name, remotes: [] }
      branches.set(name, row)
    }
    if (item.kind === 'local') row.local = item
    else row.remotes.push(item)
    if (item.ref === activeRef) active = row
  }
  const rows = Array.from(branches.values())
  if (active) {
    const pinned = rows.filter((row) => row.local?.isCurrent || row.local?.isDefault)
    return Array.from(new Set([...pinned, active, ...rows]))
  }
  return rows
}

export async function listBranchPage(git: Git, input: ListRefsInput, signal?: AbortSignal) {
  const { parentPath, query, offset = 0, limit = DEFAULT_REF_LIMIT, activeRef } = input
  const { items, currentBranch } = await listGitRefs(
    git,
    parentPath,
    { query, limit: Number.MAX_SAFE_INTEGER, forPicker: true },
    signal
  )
  return branchPage({ items, currentBranch }, limit, offset, activeRef)
}

export function branchPage(
  { items, currentBranch }: Pick<RefListResult, 'items' | 'currentBranch'>,
  limit: number,
  offset = 0,
  activeRef?: string
) {
  const rows = groupGitRefs(items, activeRef)
  return { items: rows.slice(offset, offset + limit), totalCount: rows.length, currentBranch }
}

export function probeWorkspaceHead(git: Git, workspacePath: string, signal?: AbortSignal) {
  // A symbolic HEAD also exists in bare repositories and inside .git.
  const isInWorktree = git.succeeds(['rev-parse', '--show-toplevel'], { cwd: workspacePath, signal })
  const head = Promise.all([isInWorktree, pickerBranchName(git, workspacePath, signal)]).then(([isValid, branch]) =>
    isValid ? branch : null
  )
  return { isInWorktree, head }
}

export async function getWorkspaceCurrentBranch(git: Git, workspacePath: string, signal?: AbortSignal) {
  return { branch: await probeWorkspaceHead(git, workspacePath, signal).head }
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

async function branchCheckoutState(git: Git, repoRoot: string, targetBranch: string, signal?: AbortSignal) {
  const [worktrees, normalizedSelf] = await Promise.all([
    listWorktrees(git, repoRoot, signal),
    realpath(repoRoot).catch(() => repoRoot)
  ])
  let isCurrent = false
  let checkedOutInWorktree = false
  for (const entry of worktrees) {
    if (entry.head.kind !== 'branch' || entry.head.name !== targetBranch) continue
    const normalizedEntry = await realpath(entry.path).catch(() => entry.path)
    // Git allows the same branch in multiple worktrees with --ignore-other-worktrees.
    if (normalizedEntry === normalizedSelf) isCurrent = true
    else checkedOutInWorktree = true
  }
  return { isCurrent, checkedOutInWorktree }
}

function assertSafeSwitchTarget(targetRef: string, targetKind: 'local' | 'remote', targetBranchName: string) {
  assertSafeRefName(targetRef)
  assertSafeBranchOperand(targetBranchName)
  if (targetKind === 'remote') assertSafeRefName(stripRemoteRefPrefix(targetRef))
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
): Promise<InspectSwitchResult> {
  const targetBranchName = resolveTargetBranchName(targetRef, targetKind)
  const repo = await readRepo(git, workspacePath, signal)
  if (!repo) throw new Error(`Not a Git repository: ${workspacePath}`)

  const checkout = await branchCheckoutState(git, repo.root, targetBranchName, signal)
  // A local no-op neither passes the ref to Git as an operand nor needs a readable index.
  if (targetKind === 'local' && checkout.isCurrent) {
    return { dirtyCount: 0, isCurrent: true, checkedOutInWorktree: checkout.checkedOutInWorktree, targetBranchName }
  }

  assertSafeSwitchTarget(targetRef, targetKind, targetBranchName)
  const dirtyCount = await countDirtyPaths(git, repo.root, signal)
  return { dirtyCount, isCurrent: false, checkedOutInWorktree: checkout.checkedOutInWorktree, targetBranchName }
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
  const targetBranchName = resolveTargetBranchName(targetRef, targetKind)
  assertSafeSwitchTarget(targetRef, targetKind, targetBranchName)

  const repo = await readRepo(git, workspacePath, signal)
  if (!repo) throw new Error(`Not a Git repository: ${workspacePath}`)

  if ((await branchCheckoutState(git, repo.root, targetBranchName, signal)).checkedOutInWorktree) {
    throw new Error(`Branch ${targetBranchName} is already checked out in another worktree`)
  }

  const refExists = (ref: string) => git.succeeds(['show-ref', '--verify', '--quiet', ref], { cwd: repo.root, signal })
  const localRef = `refs/heads/${targetBranchName}`
  let checkoutArgs: string[]
  if (targetKind === 'local') {
    if (!(await refExists(localRef))) throw new Error(`Local branch not found: ${targetBranchName}`)
    checkoutArgs = ['checkout', '--no-overwrite-ignore', targetBranchName]
  } else {
    const remoteShort = stripRemoteRefPrefix(targetRef)
    const expectedUpstream = `refs/remotes/${remoteShort}`
    if (!(await refExists(expectedUpstream))) throw new Error(`Remote branch not found: ${remoteShort}`)
    if (!(await git.succeeds(['check-ref-format', localRef], { cwd: repo.root, signal }))) {
      throw new Error(`Invalid target branch name: ${targetBranchName}`)
    }
    if (await refExists(localRef)) {
      const trackedUpstream = await git
        .run(['for-each-ref', '--format=%(upstream)', localRef], { cwd: repo.root, signal })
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
      checkoutArgs = ['checkout', '--no-overwrite-ignore', '--track', '-b', targetBranchName, expectedUpstream]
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
    branch: await pickerBranchName(git, repo.root, signal),
    stashed: createdStashOid !== null
  }
}

function refTier(item: GitRefItem, forPicker?: boolean): number {
  if (item.isCurrent) return 0
  if (item.isDefault) return 1
  if (!forPicker && item.isWorktree) return 2
  if (item.kind === 'local') return 3
  return 4
}

function resolveDefaultBranch(originHeadRef: string, localNames: ReadonlySet<string>): string | null {
  const originPrefix = 'refs/remotes/origin/'
  const trimmed = originHeadRef.trim()
  if (trimmed.startsWith(originPrefix)) {
    const candidate = trimmed.slice(originPrefix.length)
    if (localNames.has(candidate)) return candidate
  }
  if (localNames.has('main')) return 'main'
  if (localNames.has('master')) return 'master'
  return null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function formatRefDisplayName(ref: string): string {
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length)
  if (ref.startsWith('refs/remotes/')) return ref.slice('refs/remotes/'.length)
  return ref
}
