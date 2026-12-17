import type { GitRefItem } from '../server/rpcContract'

export interface GitRefEntry {
  readonly item: GitRefItem
  readonly displayName: string
}

export interface GitRefPrefixGroup {
  readonly key: string
  readonly label: string
  readonly isOther?: boolean
  readonly items: readonly GitRefEntry[]
}

export interface GitRefSection {
  readonly kind: 'local' | 'remote'
  readonly totalCount: number
  readonly direct: readonly GitRefEntry[]
  readonly groups: readonly GitRefPrefixGroup[]
}

export interface GroupedGitRefs {
  readonly pinned: readonly GitRefItem[]
  readonly sections: readonly GitRefSection[]
}

const DIRECT_FOLD_THRESHOLD = 8

export function formatRefDisplayName(ref: string): string {
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length)
  if (ref.startsWith('refs/remotes/')) return ref.slice('refs/remotes/'.length)
  return ref
}

export function toQualifiedLocalRef(branch: string): string {
  return `refs/heads/${branch}`
}

export function isActiveGitRef(item: GitRefItem, activeRef?: string): boolean {
  return Boolean(activeRef) && item.ref === activeRef
}

/** A refreshed HEAD can supersede the row markers before the new list arrives. */
export function isCurrentGitRef(item: GitRefItem, currentBranch?: string | null): boolean {
  return currentBranch === undefined ? item.isCurrent : item.kind === 'local' && item.name === currentBranch
}

function refIdentity(item: GitRefItem): string {
  return `${item.kind}:${item.ref}`
}

function collectPinned(items: readonly GitRefItem[], activeRef?: string, currentBranch?: string | null): GitRefItem[] {
  const pinned: GitRefItem[] = []
  const seen = new Set<string>()
  const pushIfNew = (item: GitRefItem | undefined) => {
    if (!item) return
    const key = refIdentity(item)
    if (seen.has(key)) return
    seen.add(key)
    pinned.push(item)
  }

  pushIfNew(items.find((item) => isCurrentGitRef(item, currentBranch)))
  pushIfNew(items.find((item) => item.isDefault))
  if (activeRef) {
    pushIfNew(items.find((item) => isActiveGitRef(item, activeRef)))
  }
  return pinned
}

function buildLocalSection(localItems: readonly GitRefItem[]): GitRefSection {
  const prefixBuckets = new Map<string, GitRefItem[]>()
  const unprefixed: GitRefItem[] = []

  for (const item of localItems) {
    const slash = item.name.indexOf('/')
    if (slash > 0 && slash < item.name.length - 1) {
      const prefix = item.name.slice(0, slash)
      const list = prefixBuckets.get(prefix)
      if (list) list.push(item)
      else prefixBuckets.set(prefix, [item])
    } else {
      unprefixed.push(item)
    }
  }

  const groups: GitRefPrefixGroup[] = []
  const ungrouped: GitRefEntry[] = unprefixed.map((item) => ({ item, displayName: item.name }))

  for (const [prefix, bucket] of prefixBuckets) {
    if (bucket.length >= 2) {
      groups.push({
        key: `local:${prefix}`,
        label: `${prefix}/`,
        items: bucket.map((item) => ({
          item,
          displayName: item.name.slice(prefix.length + 1)
        }))
      })
    } else {
      ungrouped.push({ item: bucket[0], displayName: bucket[0].name })
    }
  }

  if (ungrouped.length <= DIRECT_FOLD_THRESHOLD) {
    return {
      kind: 'local',
      totalCount: localItems.length,
      direct: ungrouped,
      groups
    }
  }

  groups.push({
    key: 'local:__other__',
    label: '',
    isOther: true,
    items: ungrouped
  })

  return {
    kind: 'local',
    totalCount: localItems.length,
    direct: [],
    groups
  }
}

function buildRemoteSection(remoteItems: readonly GitRefItem[]): GitRefSection {
  const prefixBuckets = new Map<string, { items: GitRefItem[]; firstIndex: number }>()
  const rootEntries: Array<{ item: GitRefItem; remoteName: string; afterRemote: string; index: number }> = []

  remoteItems.forEach((item, index) => {
    const firstSlash = item.name.indexOf('/')
    const remoteName = firstSlash > 0 ? item.name.slice(0, firstSlash) : ''
    const afterRemote = firstSlash > 0 ? item.name.slice(firstSlash + 1) : item.name
    const secondSlash = afterRemote.indexOf('/')

    if (secondSlash > 0 && secondSlash < afterRemote.length - 1) {
      const subPrefix = afterRemote.slice(0, secondSlash)
      const fullPrefix = remoteName ? `${remoteName}/${subPrefix}` : subPrefix
      const bucket = prefixBuckets.get(fullPrefix)
      if (bucket) bucket.items.push(item)
      else prefixBuckets.set(fullPrefix, { items: [item], firstIndex: index })
    } else {
      rootEntries.push({ item, remoteName, afterRemote, index })
    }
  })

  const rootByRemote = new Map<string, Array<{ item: GitRefItem; afterRemote: string; index: number }>>()
  const pushRoot = (remoteName: string, entry: { item: GitRefItem; afterRemote: string; index: number }) => {
    const list = rootByRemote.get(remoteName)
    if (list) list.push(entry)
    else rootByRemote.set(remoteName, [entry])
  }

  for (const root of rootEntries) {
    pushRoot(root.remoteName, root)
  }

  const orderedGroups: Array<{ firstIndex: number; group: GitRefPrefixGroup }> = []
  for (const [prefix, bucket] of prefixBuckets) {
    if (bucket.items.length >= 2) {
      orderedGroups.push({
        firstIndex: bucket.firstIndex,
        group: {
          key: `remote:${prefix}`,
          label: `${prefix}/`,
          items: bucket.items.map((item) => ({
            item,
            displayName: item.name.slice(prefix.length + 1)
          }))
        }
      })
    } else {
      const sole = bucket.items[0]
      const firstSlash = sole.name.indexOf('/')
      const remoteName = firstSlash > 0 ? sole.name.slice(0, firstSlash) : ''
      const afterRemote = firstSlash > 0 ? sole.name.slice(firstSlash + 1) : sole.name
      pushRoot(remoteName, { item: sole, afterRemote, index: bucket.firstIndex })
    }
  }

  let totalRemaining = 0
  for (const list of rootByRemote.values()) {
    totalRemaining += list.length
  }

  if (totalRemaining <= DIRECT_FOLD_THRESHOLD) {
    const direct: Array<{ index: number; entry: GitRefEntry }> = []
    for (const list of rootByRemote.values()) {
      for (const root of list) {
        direct.push({ index: root.index, entry: { item: root.item, displayName: root.item.name } })
      }
    }
    direct.sort((a, b) => a.index - b.index)
    orderedGroups.sort((a, b) => a.firstIndex - b.firstIndex)
    return {
      kind: 'remote',
      totalCount: remoteItems.length,
      direct: direct.map((d) => d.entry),
      groups: orderedGroups.map((g) => g.group)
    }
  }

  const leftover: Array<{ index: number; entry: GitRefEntry }> = []
  for (const [remoteName, list] of rootByRemote) {
    list.sort((a, b) => a.index - b.index)
    if (remoteName && list.length >= 2) {
      orderedGroups.push({
        firstIndex: list[0].index,
        group: {
          key: `remote:__root__:${remoteName}`,
          label: `${remoteName}/`,
          items: list.map((root) => ({ item: root.item, displayName: root.afterRemote }))
        }
      })
    } else {
      for (const root of list) {
        leftover.push({ index: root.index, entry: { item: root.item, displayName: root.item.name } })
      }
    }
  }

  orderedGroups.sort((a, b) => a.firstIndex - b.firstIndex)
  leftover.sort((a, b) => a.index - b.index)

  const groups = orderedGroups.map((g) => g.group)
  let direct: GitRefEntry[] = []

  if (leftover.length <= DIRECT_FOLD_THRESHOLD) {
    direct = leftover.map((l) => l.entry)
  } else {
    groups.push({
      key: 'remote:__other__',
      label: '',
      isOther: true,
      items: leftover.map((l) => l.entry)
    })
  }

  return {
    kind: 'remote',
    totalCount: remoteItems.length,
    direct,
    groups
  }
}

/**
 * Splits fetched Git refs into pinned quick-pick items plus collapsible
 * `local` and `remote` sections grouped by multi-branch prefix.
 */
export function groupGitRefs(
  items: readonly GitRefItem[],
  activeRef?: string,
  currentBranch?: string | null
): GroupedGitRefs {
  const pinned = collectPinned(items, activeRef, currentBranch)
  const pinnedKeys = new Set(pinned.map(refIdentity))

  const localItems: GitRefItem[] = []
  const remoteItems: GitRefItem[] = []

  for (const item of items) {
    if (pinnedKeys.has(refIdentity(item))) continue
    if (item.kind === 'remote') remoteItems.push(item)
    else localItems.push(item)
  }

  const sections: GitRefSection[] = []
  if (localItems.length > 0) sections.push(buildLocalSection(localItems))
  if (remoteItems.length > 0) sections.push(buildRemoteSection(remoteItems))

  return { pinned, sections }
}
