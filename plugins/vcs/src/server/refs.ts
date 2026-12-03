import type { Git } from './git'
import { currentBranch, readRepo } from './repo'
import type { GitRefItem } from './rpcContract'

const DEFAULT_REF_LIMIT = 100

export interface ListGitRefsResult {
  readonly items: GitRefItem[]
  readonly totalCount: number
  readonly currentBranch: string | null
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
          '--format=%(refname)%09%(refname:short)%09%(HEAD)',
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
      isCurrent: headMarker === '*',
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

function parseWorktreeBranches(porcelain: string): Set<string> {
  const branches = new Set<string>()
  for (const line of porcelain.split('\n')) {
    if (line.startsWith('branch refs/heads/')) {
      branches.add(line.slice('branch refs/heads/'.length).trim())
    }
  }
  return branches
}
