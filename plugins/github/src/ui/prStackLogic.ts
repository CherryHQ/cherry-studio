import type { PullRequestStatus } from '../review'
import type {
  AccountPullRequestDetail,
  AccountPullRequestItem,
  PullRequestCheck,
  PullRequestState,
  ReviewDecision
} from '../server/rpcContract'

export interface PrStackItemLike extends PullRequestStatus {
  readonly owner: string
  readonly repo: string
  readonly nameWithOwner: string
  readonly number: number
  readonly title: string
  readonly baseRefName: string
  readonly headRefName: string
  readonly checksState: 'SUCCESS' | 'FAILURE' | 'PENDING' | 'NONE'
  readonly checksPassed: number
  readonly checksTotal: number
  readonly reviewDecision: ReviewDecision
}

export interface PrStackNode {
  readonly key: string
  readonly item: PrStackItemLike
  readonly depth: number
  readonly parentKey: string | null
  readonly rootKey: string
  readonly position: number
  readonly total: number
}

export interface PrStackChain {
  readonly rootKey: string
  readonly baseBranch: string
  readonly nameWithOwner: string
  readonly nodes: readonly PrStackNode[]
}

export interface PrStackIndex {
  readonly nodeByKey: ReadonlyMap<string, PrStackNode>
  readonly stackByRootKey: ReadonlyMap<string, PrStackChain>
  readonly parentByKey: ReadonlyMap<string, string>
  readonly childrenByKey: ReadonlyMap<string, readonly string[]>
}

export interface StackedListRow {
  readonly key: string
  readonly item: AccountPullRequestItem
  readonly depth: number
  readonly parentNumber: number | null
  readonly stackPosition: number | null
  readonly stackTotal: number | null
  readonly isStackChild: boolean
}

export interface VisibleStackGroup {
  readonly rootKey: string
  readonly baseBranch: string
  readonly nameWithOwner: string
  readonly rows: readonly StackedListRow[]
}

const STATE_PRIORITY: Record<PullRequestState, number> = {
  OPEN: 3,
  MERGED: 2,
  CLOSED: 1
}

export function prStackKey(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}#${number}`
}

/** Summarizes check items from `AccountPullRequestDetail` into `PrStackItemLike`. */
export function detailToStackItem(detail: AccountPullRequestDetail): PrStackItemLike {
  const checks: readonly PullRequestCheck[] = detail.checks
  let passed = 0
  let failed = 0
  let pending = 0
  for (const check of checks) {
    if (check.normalizedState === 'SUCCESS') passed += 1
    else if (check.normalizedState === 'FAILURE' || check.normalizedState === 'CANCELLED') failed += 1
    else if (check.normalizedState === 'PENDING') pending += 1
  }
  const checksState: PrStackItemLike['checksState'] =
    checks.length === 0 ? 'NONE' : failed > 0 ? 'FAILURE' : pending > 0 ? 'PENDING' : 'SUCCESS'
  return {
    owner: detail.owner,
    repo: detail.repo,
    nameWithOwner: detail.nameWithOwner,
    number: detail.number,
    title: detail.title,
    state: detail.state,
    isDraft: detail.isDraft,
    mergeable: detail.mergeable,
    mergeStateStatus: detail.mergeStateStatus,
    isInMergeQueue: detail.isInMergeQueue,
    baseRefName: detail.baseRefName,
    headRefName: detail.headRefName,
    checksState,
    checksPassed: passed,
    checksTotal: checks.length,
    reviewDecision: detail.reviewDecision
  }
}

function preferCandidate(next: PrStackItemLike, current: PrStackItemLike | undefined): PrStackItemLike {
  if (!current) return next
  const nextRank = STATE_PRIORITY[next.state] ?? 0
  const curRank = STATE_PRIORITY[current.state] ?? 0
  if (nextRank !== curRank) return nextRank > curRank ? next : current
  return next.number > current.number ? next : current
}

/**
 * Builds connected stacked PR trees within each repository by matching
 * `child.baseRefName === parent.headRefName`, breaking any cycles safely.
 */
export function buildPrStackIndex(items: readonly PrStackItemLike[]): PrStackIndex {
  const byKey = new Map<string, PrStackItemLike>()
  const headLookup = new Map<string, PrStackItemLike>()

  for (const item of items) {
    const key = prStackKey(item.owner, item.repo, item.number)
    byKey.set(key, item)
    if (!item.headRefName) continue
    const headId = `${item.nameWithOwner.toLowerCase()}\0${item.headRefName}`
    headLookup.set(headId, preferCandidate(item, headLookup.get(headId)))
  }

  const rawParentByKey = new Map<string, string>()
  for (const [key, item] of byKey) {
    if (!item.baseRefName) continue
    const parent = headLookup.get(`${item.nameWithOwner.toLowerCase()}\0${item.baseRefName}`)
    if (!parent) continue
    const parentKey = prStackKey(parent.owner, parent.repo, parent.number)
    if (parentKey !== key) {
      rawParentByKey.set(key, parentKey)
    }
  }

  // Break cycles cleanly by severing back-edges encountered during upward walks.
  const parentByKey = new Map<string, string>()
  const rootOfKey = new Map<string, string>()

  for (const key of byKey.keys()) {
    const pathSet = new Set<string>()
    let cur = key
    while (true) {
      if (rootOfKey.has(cur)) {
        const root = rootOfKey.get(cur)!
        for (const p of pathSet) rootOfKey.set(p, root)
        break
      }
      pathSet.add(cur)
      const parentKey = rawParentByKey.get(cur)
      if (!parentKey || pathSet.has(parentKey)) {
        for (const p of pathSet) rootOfKey.set(p, cur)
        break
      }
      parentByKey.set(cur, parentKey)
      cur = parentKey
    }
  }

  const childrenListMap = new Map<string, string[]>()
  for (const [childKey, parentKey] of parentByKey) {
    const list = childrenListMap.get(parentKey)
    if (list) list.push(childKey)
    else childrenListMap.set(parentKey, [childKey])
  }
  for (const children of childrenListMap.values()) {
    children.sort((a, b) => (byKey.get(a)?.number ?? 0) - (byKey.get(b)?.number ?? 0))
  }

  const componentMembers = new Map<string, string[]>()
  for (const [key, rootKey] of rootOfKey) {
    const list = componentMembers.get(rootKey)
    if (list) list.push(key)
    else componentMembers.set(rootKey, [key])
  }

  const nodeByKey = new Map<string, PrStackNode>()
  const stackByRootKey = new Map<string, PrStackChain>()

  for (const [rootKey, members] of componentMembers) {
    if (members.length < 2) continue
    const rootItem = byKey.get(rootKey)
    if (!rootItem) continue

    const ordered: Array<{ key: string; item: PrStackItemLike; depth: number; parentKey: string | null }> = []
    const walk = (key: string, depth: number, parentKey: string | null) => {
      const item = byKey.get(key)
      if (!item) return
      ordered.push({ key, item, depth, parentKey })
      for (const childKey of childrenListMap.get(key) ?? []) {
        walk(childKey, depth + 1, key)
      }
    }
    walk(rootKey, 0, null)

    const total = ordered.length
    const nodes: PrStackNode[] = ordered.map((entry, idx) => ({
      key: entry.key,
      item: entry.item,
      depth: entry.depth,
      parentKey: entry.parentKey,
      rootKey,
      position: idx + 1,
      total
    }))
    for (const node of nodes) {
      nodeByKey.set(node.key, node)
    }
    stackByRootKey.set(rootKey, {
      rootKey,
      baseBranch: rootItem.baseRefName,
      nameWithOwner: rootItem.nameWithOwner,
      nodes
    })
  }

  return {
    nodeByKey,
    stackByRootKey,
    parentByKey,
    childrenByKey: childrenListMap
  }
}

export function getStackForKey(index: PrStackIndex, key: string | null): PrStackChain | null {
  if (!key) return null
  const node = index.nodeByKey.get(key)
  if (!node) return null
  return index.stackByRootKey.get(node.rootKey) ?? null
}

/**
 * Reorders visible items so stacked children sit immediately beneath their
 * highest visible ancestor in DFS order, while preserving the relative order
 * of standalone PRs and visible stack roots.
 */
export function buildStackedListRows(
  items: readonly AccountPullRequestItem[],
  index: PrStackIndex
): readonly StackedListRow[] {
  const visibleByKey = new Map<string, AccountPullRequestItem>()
  const orderByKey = new Map<string, number>()
  items.forEach((item, idx) => {
    const key = prStackKey(item.owner, item.repo, item.number)
    visibleByKey.set(key, item)
    orderByKey.set(key, idx)
  })

  const findVisibleAncestor = (key: string): string | null => {
    let cur = index.parentByKey.get(key)
    while (cur) {
      if (visibleByKey.has(cur)) return cur
      cur = index.parentByKey.get(cur)
    }
    return null
  }

  const visibleChildren = new Map<string, string[]>()
  for (const key of visibleByKey.keys()) {
    const visParent = findVisibleAncestor(key)
    if (!visParent) continue
    const list = visibleChildren.get(visParent)
    if (list) list.push(key)
    else visibleChildren.set(visParent, [key])
  }
  for (const list of visibleChildren.values()) {
    list.sort((a, b) => (visibleByKey.get(a)?.number ?? 0) - (visibleByKey.get(b)?.number ?? 0))
  }

  const rows: StackedListRow[] = []
  const visited = new Set<string>()

  const appendTree = (key: string, depth: number, visParentKey: string | null) => {
    if (visited.has(key)) return
    const item = visibleByKey.get(key)
    if (!item) return
    visited.add(key)

    const node = index.nodeByKey.get(key)
    const parentItem = visParentKey ? visibleByKey.get(visParentKey) : undefined
    rows.push({
      key,
      item,
      depth,
      parentNumber: parentItem?.number ?? null,
      stackPosition: node?.position ?? null,
      stackTotal: node?.total ?? null,
      isStackChild: depth > 0
    })

    for (const childKey of visibleChildren.get(key) ?? []) {
      appendTree(childKey, depth + 1, key)
    }
  }

  for (const item of items) {
    const key = prStackKey(item.owner, item.repo, item.number)
    if (visited.has(key) || findVisibleAncestor(key) !== null) continue
    appendTree(key, 0, null)
  }

  // Defensive fallback in case any item remained unvisited due to visibility edge cases.
  for (const item of items) {
    const key = prStackKey(item.owner, item.repo, item.number)
    if (!visited.has(key)) appendTree(key, 0, null)
  }

  return rows
}

/**
 * Splits visible PRs into multi-PR Stack groups (`>= 2` visible members in a chain)
 * and remaining standalone PRs.
 */
export function buildStackGroups(
  items: readonly AccountPullRequestItem[],
  index: PrStackIndex
): { readonly stacks: readonly VisibleStackGroup[]; readonly standalone: readonly AccountPullRequestItem[] } {
  const groupedItemsByRoot = new Map<string, AccountPullRequestItem[]>()
  const firstSeenOrder = new Map<string, number>()

  items.forEach((item, idx) => {
    const key = prStackKey(item.owner, item.repo, item.number)
    const node = index.nodeByKey.get(key)
    if (!node) return
    const arr = groupedItemsByRoot.get(node.rootKey)
    if (arr) arr.push(item)
    else {
      groupedItemsByRoot.set(node.rootKey, [item])
      firstSeenOrder.set(node.rootKey, idx)
    }
  })

  const stacks: VisibleStackGroup[] = []
  const stackedKeySet = new Set<string>()

  const sortedRootKeys = [...groupedItemsByRoot.keys()].sort(
    (a, b) => (firstSeenOrder.get(a) ?? 0) - (firstSeenOrder.get(b) ?? 0)
  )

  for (const rootKey of sortedRootKeys) {
    const groupItems = groupedItemsByRoot.get(rootKey) ?? []
    if (groupItems.length < 2) continue
    const chain = index.stackByRootKey.get(rootKey)
    const rows = buildStackedListRows(groupItems, index)
    for (const row of rows) stackedKeySet.add(row.key)
    stacks.push({
      rootKey,
      baseBranch: chain?.baseBranch ?? rows[0]?.item.baseRefName ?? '',
      nameWithOwner: chain?.nameWithOwner ?? rows[0]?.item.nameWithOwner ?? '',
      rows
    })
  }

  const standalone = items.filter((item) => !stackedKeySet.has(prStackKey(item.owner, item.repo, item.number)))
  return { stacks, standalone }
}

const PR_BARE_PATH_RE = /^\/([^/\s?#]+)\/([^/\s?#]+)\/pull\/(\d+)\/?$/i

/** Parses bare GitHub Pull Request URLs (`https://host/owner/repo/pull/123`) including host identity for in-app navigation. */
export function parseGitHubPrUrl(
  href: string
): { readonly host: string; readonly owner: string; readonly repo: string; readonly number: number } | null {
  let parsed: URL
  try {
    parsed = new URL(href.trim())
  } catch {
    return null
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.search || parsed.hash) {
    return null
  }
  const host = parsed.host.trim().toLowerCase()
  if (!host) return null
  const match = PR_BARE_PATH_RE.exec(parsed.pathname)
  if (!match) return null
  const num = Number(match[3])
  if (!Number.isInteger(num) || num <= 0) return null
  return { host, owner: match[1], repo: match[2], number: num }
}
