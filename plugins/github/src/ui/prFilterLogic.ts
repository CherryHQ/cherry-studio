import type { AccountPrFilter, AccountPrStateFilter, AccountPullRequestItem } from '../server/rpcContract'

export type PrDraftFilter = 'all' | 'only' | 'hide'
export type PrReviewFilter = 'all' | 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | 'NONE'
export type PrChecksFilter = 'all' | 'SUCCESS' | 'FAILURE' | 'PENDING'

export interface PrClientFilters {
  readonly author?: string
  readonly labels: readonly string[]
  readonly draft: PrDraftFilter
  readonly review: PrReviewFilter
  readonly checks: PrChecksFilter
  readonly repo?: string
}

export const DEFAULT_PR_CLIENT_FILTERS: PrClientFilters = {
  labels: [],
  draft: 'all',
  review: 'all',
  checks: 'all'
}

export interface PrAuthorFacet {
  readonly login: string
  readonly avatarUrl: string | null
  readonly count: number
}

export interface PrLabelFacet {
  readonly name: string
  readonly color: string
  readonly count: number
}

export interface PrRepoFacet {
  readonly nameWithOwner: string
  readonly count: number
}

export interface PrFilterFacets {
  readonly authors: readonly PrAuthorFacet[]
  readonly labels: readonly PrLabelFacet[]
  readonly repos: readonly PrRepoFacet[]
}

export function extractPrFilterFacets(
  items: readonly AccountPullRequestItem[],
  extraRepos: readonly string[] = []
): PrFilterFacets {
  const authorMap = new Map<string, { login: string; avatarUrl: string | null; count: number }>()
  const labelMap = new Map<string, { name: string; color: string; count: number }>()
  const repoMap = new Map<string, { nameWithOwner: string; count: number }>()

  for (const item of items) {
    const authorKey = item.author.toLowerCase()
    const existingAuthor = authorMap.get(authorKey)
    if (existingAuthor) {
      existingAuthor.count += 1
      if (!existingAuthor.avatarUrl && item.authorAvatarUrl) existingAuthor.avatarUrl = item.authorAvatarUrl
    } else {
      authorMap.set(authorKey, { login: item.author, avatarUrl: item.authorAvatarUrl, count: 1 })
    }

    for (const label of item.labels) {
      const labelKey = label.name.toLowerCase()
      const existingLabel = labelMap.get(labelKey)
      if (existingLabel) {
        existingLabel.count += 1
      } else {
        labelMap.set(labelKey, { name: label.name, color: label.color, count: 1 })
      }
    }

    const repoKey = item.nameWithOwner.toLowerCase()
    const existingRepo = repoMap.get(repoKey)
    if (existingRepo) {
      existingRepo.count += 1
    } else {
      repoMap.set(repoKey, { nameWithOwner: item.nameWithOwner, count: 1 })
    }
  }

  for (const extraRepo of extraRepos) {
    const trimmed = extraRepo.trim()
    if (!trimmed) continue
    const repoKey = trimmed.toLowerCase()
    if (!repoMap.has(repoKey)) {
      repoMap.set(repoKey, { nameWithOwner: trimmed, count: 0 })
    }
  }

  return {
    authors: [...authorMap.values()].sort((a, b) => b.count - a.count || a.login.localeCompare(b.login)),
    labels: [...labelMap.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    repos: [...repoMap.values()].sort((a, b) => b.count - a.count || a.nameWithOwner.localeCompare(b.nameWithOwner))
  }
}

export function filterPrItems(
  items: readonly AccountPullRequestItem[],
  filters: PrClientFilters,
  options?: { readonly serverFilteredLabels?: readonly string[] }
): AccountPullRequestItem[] {
  const authorLower = filters.author?.toLowerCase()
  const repoLower = filters.repo?.toLowerCase()
  const serverFilteredSet = new Set((options?.serverFilteredLabels ?? []).map((name) => name.toLowerCase()))
  const requiredLabels = filters.labels.map((name) => name.toLowerCase()).filter((name) => !serverFilteredSet.has(name))

  return items.filter((item) => {
    if (authorLower && item.author.toLowerCase() !== authorLower) return false
    if (repoLower && item.nameWithOwner.toLowerCase() !== repoLower) return false
    if (filters.draft === 'only' && !item.isDraft) return false
    if (filters.draft === 'hide' && item.isDraft) return false
    if (filters.review !== 'all') {
      if (filters.review === 'NONE') {
        if (item.reviewDecision !== null) return false
      } else if (item.reviewDecision !== filters.review) {
        return false
      }
    }
    if (filters.checks !== 'all' && item.checksState !== filters.checks) return false
    if (requiredLabels.length > 0) {
      const itemLabels = new Set(item.labels.map((label) => label.name.toLowerCase()))
      for (const req of requiredLabels) {
        if (!itemLabels.has(req)) return false
      }
    }
    return true
  })
}

export function countActivePrFilters(
  stateFilter: AccountPrStateFilter,
  involvementFilter: AccountPrFilter,
  filters: PrClientFilters
): number {
  let count = 0
  if (stateFilter !== 'OPEN') count += 1
  if (involvementFilter !== 'all') count += 1
  if (filters.author) count += 1
  if (filters.labels.length > 0) count += filters.labels.length
  if (filters.draft !== 'all') count += 1
  if (filters.review !== 'all') count += 1
  if (filters.checks !== 'all') count += 1
  if (filters.repo) count += 1
  return count
}
