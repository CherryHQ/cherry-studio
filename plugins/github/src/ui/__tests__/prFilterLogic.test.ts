import { describe, expect, it } from 'vitest'

import type { AccountPullRequestItem } from '../../server/rpcContract'
import { countActivePrFilters, DEFAULT_PR_CLIENT_FILTERS, extractPrFilterFacets, filterPrItems } from '../prFilterLogic'

function makePr(overrides: Partial<AccountPullRequestItem> & { readonly number: number }): AccountPullRequestItem {
  return {
    id: `PR_${overrides.number}`,
    owner: 'CherryHQ',
    repo: 'cherry-studio',
    nameWithOwner: 'CherryHQ/cherry-studio',
    title: `PR ${overrides.number}`,
    url: `https://github.com/CherryHQ/cherry-studio/pull/${overrides.number}`,
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-03T00:00:00Z',
    baseRefName: 'main',
    headRefName: `feat/${overrides.number}`,
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    author: 'alice',
    authorAvatarUrl: null,
    reviewDecision: 'APPROVED',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    labels: [],
    requestedReviewers: [],
    checksState: 'SUCCESS',
    checksTotal: 1,
    checksPassed: 1,
    checksFailed: 0,
    checksPending: 0,
    commentsCount: 0,
    categories: ['authored'],
    ...overrides
  }
}

describe('prFilterLogic', () => {
  const sample = [
    makePr({
      number: 1,
      author: '1lck',
      nameWithOwner: 'CherryHQ/cherry-studio',
      isDraft: false,
      reviewDecision: 'APPROVED',
      checksState: 'SUCCESS',
      labels: [
        { name: 'feature', color: '0e8a16' },
        { name: 'ready-to-merge', color: '1d76db' }
      ]
    }),
    makePr({
      number: 2,
      author: 'WhiteZeek',
      nameWithOwner: '1lck/Lithe-IDEA',
      isDraft: true,
      reviewDecision: null,
      checksState: 'FAILURE',
      labels: [{ name: 'bug', color: 'd73a4a' }]
    }),
    makePr({
      number: 3,
      author: '1lck',
      nameWithOwner: '1lck/viff',
      isDraft: false,
      reviewDecision: 'CHANGES_REQUESTED',
      checksState: 'PENDING',
      labels: [{ name: 'bug', color: 'd73a4a' }]
    })
  ]

  it('extracts sorted author, label, and repository facets with counts and preserves extra repos', () => {
    const facets = extractPrFilterFacets(sample, ['1lck/empty-repo', 'CherryHQ/cherry-studio'])
    expect(facets.authors.map((a) => `${a.login}:${a.count}`)).toEqual(['1lck:2', 'WhiteZeek:1'])
    expect(facets.labels.map((l) => `${l.name}:${l.count}`)).toEqual(['bug:2', 'feature:1', 'ready-to-merge:1'])
    expect(facets.repos.map((r) => `${r.nameWithOwner}:${r.count}`)).toEqual([
      '1lck/Lithe-IDEA:1',
      '1lck/viff:1',
      'CherryHQ/cherry-studio:1',
      '1lck/empty-repo:0'
    ])
  })

  it('filters PR items across author, labels, draft, review, checks, and repo facets', () => {
    expect(filterPrItems(sample, { ...DEFAULT_PR_CLIENT_FILTERS, author: '1lck' }).map((p) => p.number)).toEqual([1, 3])
    expect(filterPrItems(sample, { ...DEFAULT_PR_CLIENT_FILTERS, labels: ['bug'] }).map((p) => p.number)).toEqual([
      2, 3
    ])
    expect(filterPrItems(sample, { ...DEFAULT_PR_CLIENT_FILTERS, draft: 'only' }).map((p) => p.number)).toEqual([2])
    expect(filterPrItems(sample, { ...DEFAULT_PR_CLIENT_FILTERS, draft: 'hide' }).map((p) => p.number)).toEqual([1, 3])
    expect(filterPrItems(sample, { ...DEFAULT_PR_CLIENT_FILTERS, review: 'NONE' }).map((p) => p.number)).toEqual([2])
    expect(filterPrItems(sample, { ...DEFAULT_PR_CLIENT_FILTERS, checks: 'FAILURE' }).map((p) => p.number)).toEqual([2])
    expect(filterPrItems(sample, { ...DEFAULT_PR_CLIENT_FILTERS, repo: '1lck/viff' }).map((p) => p.number)).toEqual([3])
  })

  it('counts active filters accurately across state, involvement, and client facets', () => {
    expect(countActivePrFilters('OPEN', 'all', DEFAULT_PR_CLIENT_FILTERS)).toBe(0)
    expect(
      countActivePrFilters('MERGED', 'authored', {
        author: '1lck',
        labels: ['bug', 'urgent'],
        draft: 'hide',
        review: 'APPROVED',
        checks: 'SUCCESS',
        repo: 'CherryHQ/cherry-studio'
      })
    ).toBe(9)
  })

  it('trusts server-filtered labels when item labels are truncated beyond the fetched subset', () => {
    const serverMatchedPr = makePr({
      number: 99,
      labels: [{ name: 'feature', color: '0e8a16' }]
    })
    expect(
      filterPrItems(
        [serverMatchedPr],
        { ...DEFAULT_PR_CLIENT_FILTERS, labels: ['label-31'] },
        { serverFilteredLabels: ['label-31'] }
      ).map((p) => p.number)
    ).toEqual([99])

    expect(
      filterPrItems(
        [serverMatchedPr],
        { ...DEFAULT_PR_CLIENT_FILTERS, labels: ['label-31', 'unmatched'] },
        { serverFilteredLabels: ['label-31'] }
      )
    ).toEqual([])
  })
})
