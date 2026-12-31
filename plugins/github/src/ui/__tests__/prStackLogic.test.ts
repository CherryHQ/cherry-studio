import { describe, expect, it } from 'vitest'

import type { AccountPullRequestItem } from '../../server/rpcContract'
import {
  buildPrStackIndex,
  buildStackedListRows,
  buildStackGroups,
  getStackForKey,
  parseGitHubPrUrl,
  prStackKey
} from '../prStackLogic'

function makePr(
  overrides: Partial<AccountPullRequestItem> & Pick<AccountPullRequestItem, 'number' | 'baseRefName' | 'headRefName'>
): AccountPullRequestItem {
  const owner = overrides.owner ?? 'CherryHQ'
  const repo = overrides.repo ?? 'cherry-studio'
  return {
    commentsCount: 0,
    id: `pr-${owner}-${repo}-${overrides.number}`,
    owner,
    repo,
    nameWithOwner: overrides.nameWithOwner ?? `${owner}/${repo}`,
    title: overrides.title ?? `PR #${overrides.number}`,
    url: `https://github.com/${owner}/${repo}/pull/${overrides.number}`,
    state: overrides.state ?? 'OPEN',
    isDraft: overrides.isDraft ?? false,
    createdAt: '2026-12-10T00:00:00Z',
    updatedAt: '2026-12-10T01:00:00Z',
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    author: '1lck',
    authorAvatarUrl: null,
    reviewDecision: overrides.reviewDecision ?? null,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    labels: [],
    requestedReviewers: [],
    checksState: overrides.checksState ?? 'SUCCESS',
    checksTotal: overrides.checksTotal ?? 2,
    checksPassed: overrides.checksPassed ?? 2,
    checksFailed: 0,
    checksPending: 0,
    categories: ['authored'],
    ...overrides
  }
}

describe('prStackLogic', () => {
  it('links a 3-level linear stack in topological root-to-tip order', () => {
    const pr12 = makePr({ number: 12, baseRefName: 'feat/part-2', headRefName: 'feat/part-3' })
    const pr10 = makePr({ number: 10, baseRefName: 'main', headRefName: 'feat/part-1' })
    const pr11 = makePr({ number: 11, baseRefName: 'feat/part-1', headRefName: 'feat/part-2' })

    const index = buildPrStackIndex([pr12, pr10, pr11])
    const stack = getStackForKey(index, prStackKey('CherryHQ', 'cherry-studio', 11))

    expect(stack).not.toBeNull()
    expect(stack?.baseBranch).toBe('main')
    expect(stack?.nodes.map((n) => [n.item.number, n.depth, n.position, n.total])).toEqual([
      [10, 0, 1, 3],
      [11, 1, 2, 3],
      [12, 2, 3, 3]
    ])
    expect(index.parentByKey.get(prStackKey('CherryHQ', 'cherry-studio', 11))).toBe(
      prStackKey('CherryHQ', 'cherry-studio', 10)
    )
  })

  it('supports branching stacks and keeps siblings ordered by PR number', () => {
    const root = makePr({ number: 10, baseRefName: 'main', headRefName: 'feat/base' })
    const childB = makePr({ number: 25, baseRefName: 'feat/base', headRefName: 'feat/sub-b' })
    const childA = makePr({ number: 18, baseRefName: 'feat/base', headRefName: 'feat/sub-a' })

    const index = buildPrStackIndex([childB, root, childA])
    const stack = getStackForKey(index, prStackKey('CherryHQ', 'cherry-studio', 10))
    expect(stack?.nodes.map((n) => [n.item.number, n.depth])).toEqual([
      [10, 0],
      [18, 1],
      [25, 1]
    ])
  })

  it('never links PRs with matching branch names across different repositories', () => {
    const repoA = makePr({
      owner: 'CherryHQ',
      repo: 'cherry-studio',
      number: 1,
      baseRefName: 'main',
      headRefName: 'feat/x'
    })
    const repoB = makePr({ owner: '1lck', repo: 'other-repo', number: 2, baseRefName: 'feat/x', headRefName: 'feat/y' })

    const index = buildPrStackIndex([repoA, repoB])
    expect(index.stackByRootKey.size).toBe(0)
  })

  it('terminates safely on circular base/head references without infinite recursion', () => {
    const pr1 = makePr({ number: 1, baseRefName: 'branch-b', headRefName: 'branch-a' })
    const pr2 = makePr({ number: 2, baseRefName: 'branch-a', headRefName: 'branch-b' })

    const index = buildPrStackIndex([pr1, pr2])
    expect(index.nodeByKey.size).toBe(2)
    expect(index.stackByRootKey.size).toBe(1)
  })

  it('prefers OPEN over CLOSED duplicate headRefName when linking children', () => {
    const closedOld = makePr({ number: 5, state: 'CLOSED', baseRefName: 'main', headRefName: 'feat/shared' })
    const openNew = makePr({ number: 9, state: 'OPEN', baseRefName: 'main', headRefName: 'feat/shared' })
    const child = makePr({ number: 14, baseRefName: 'feat/shared', headRefName: 'feat/child' })

    const index = buildPrStackIndex([closedOld, openNew, child])
    expect(index.parentByKey.get(prStackKey('CherryHQ', 'cherry-studio', 14))).toBe(
      prStackKey('CherryHQ', 'cherry-studio', 9)
    )
  })

  it('nests visible children beneath their highest visible ancestor and preserves standalone PRs', () => {
    const pr10 = makePr({ number: 10, baseRefName: 'main', headRefName: 'feat/1' })
    const pr11 = makePr({ number: 11, baseRefName: 'feat/1', headRefName: 'feat/2' })
    const pr12 = makePr({ number: 12, baseRefName: 'feat/2', headRefName: 'feat/3' })
    const solo = makePr({ number: 99, baseRefName: 'main', headRefName: 'fix/solo' })

    const index = buildPrStackIndex([pr12, solo, pr11, pr10])
    const rows = buildStackedListRows([pr12, solo, pr10, pr11], index)
    expect(rows.map((r) => [r.item.number, r.depth, r.stackPosition, r.stackTotal])).toEqual([
      [99, 0, null, null],
      [10, 0, 1, 3],
      [11, 1, 2, 3],
      [12, 2, 3, 3]
    ])

    // When the root PR #10 is filtered out, #11 becomes top visible ancestor and #12 nests under #11.
    const filteredRows = buildStackedListRows([pr12, pr11], index)
    expect(filteredRows.map((r) => [r.item.number, r.depth, r.parentNumber])).toEqual([
      [11, 0, null],
      [12, 1, 11]
    ])
  })

  it('groups multi-PR stacks separately from standalone PRs in buildStackGroups', () => {
    const pr10 = makePr({ number: 10, baseRefName: 'main', headRefName: 'feat/a' })
    const pr11 = makePr({ number: 11, baseRefName: 'feat/a', headRefName: 'feat/b' })
    const solo = makePr({ number: 50, baseRefName: 'main', headRefName: 'fix/solo' })

    const index = buildPrStackIndex([solo, pr11, pr10])
    const grouped = buildStackGroups([solo, pr11, pr10], index)
    expect(grouped.stacks).toHaveLength(1)
    expect(grouped.stacks[0]?.rows.map((r) => r.item.number)).toEqual([10, 11])
    expect(grouped.standalone.map((i) => i.number)).toEqual([50])
  })

  it('parses bare GitHub PR URLs and skips deep sub-paths or issue URLs', () => {
    expect(parseGitHubPrUrl('https://github.com/CherryHQ/cherry-studio/pull/26479')).toEqual({
      host: 'github.com',
      owner: 'CherryHQ',
      repo: 'cherry-studio',
      number: 26479
    })
    expect(parseGitHubPrUrl('https://ghe.example.com/team/app/pull/42/')).toEqual({
      host: 'ghe.example.com',
      owner: 'team',
      repo: 'app',
      number: 42
    })
    expect(parseGitHubPrUrl('https://github.com/CherryHQ/cherry-studio/pull/26479/files')).toBeNull()
    expect(parseGitHubPrUrl('https://github.com/CherryHQ/cherry-studio/pull/26479#discussion_r1')).toBeNull()
    expect(parseGitHubPrUrl('https://github.com/CherryHQ/cherry-studio/issues/100')).toBeNull()
  })
})
