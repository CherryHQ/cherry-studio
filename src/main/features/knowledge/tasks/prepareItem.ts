import path from 'node:path'

import { knowledgeItemService } from '@data/services/KnowledgeItemService'
import { loggerService } from '@logger'
import {
  type CreateKnowledgeItemDto,
  type KnowledgeItem,
  type KnowledgeItemOf,
  type KnowledgeItemType
} from '@shared/data/types/knowledge'

import type { IndexableKnowledgeItem } from '../items'
import { collectKnowledgeReservedRelativePaths } from '../pathStorage'
import { chooseDirectoryPathPrefix, type ExpandedDirectoryNode } from '../pipeline/sources/directory'

const logger = loggerService.withContext('KnowledgePrepare')
const EMPTY_DIRECTORY_ERROR = 'Directory contains no indexable files'

/**
 * Source-relative POSIX chain between an ancestor's scanned path and this row's own — the
 * suffix a recovered namespace appends to the ancestor's pin. Undefined when the row no
 * longer nests under the ancestor (moved folder / corrupt chain).
 */
function posixChainFromAncestorSource(ancestorSource: string, ownSource: string): string | undefined {
  const relative = path.relative(ancestorSource, ownSource)
  if (!relative) {
    return undefined
  }
  const posixRelative = path.sep === '\\' ? relative.replace(/\\/g, '/') : relative
  if (
    path.isAbsolute(relative) ||
    posixRelative.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    return undefined
  }
  return posixRelative
}

/**
 * Claim the container's deduped `raw/` prefix BEFORE any byte is copied, under the base mutation
 * lock. Expansion then copies under `raw/<pathPrefix>/...` off the lock; if a crash/kill/abort lands
 * mid-copy, the pinned `relativePath` lets the next attempt's `deletePreviousLeafExpansion` reclaim
 * the whole shell (orphan bytes are always a subset of `raw/<pathPrefix>`). The UI also shows the
 * on-disk name (e.g. `docs_2`) and delete removes the shell by it.
 *
 * A container that already owns a prefix keeps it (see `chooseDirectoryPathPrefix`): the prefix is
 * the material identity synthesis citations resolve by, and shifting it after a same-titled
 * sibling's deletion silently redirects those citations. A rename can therefore only happen when
 * another item already occupies the pinned name — a corrupt state — so it leaves a warning trail.
 */
export function pinDirectoryPathPrefix(baseId: string, item: KnowledgeItemOf<'directory'>): string {
  // Exclude this container itself: on reindex it already owns its `relativePath`
  // prefix, and counting it as reserved would self-collide it to `_1` every time.
  const reservedTopLevelNames = collectReservedTopLevelNames(baseId, item.id)
  const previousPrefix = item.data.relativePath
  const ancestorNamespaces = resolveAncestorNamespaces(item)
  const pathPrefix = chooseDirectoryPathPrefix(
    item,
    reservedTopLevelNames,
    ancestorNamespaces.parentPrefix,
    ancestorNamespaces.recoveredPrefix
  )
  if (ancestorNamespaces.recoveryRejected) {
    // Diagnostics (PR #31408 f9, I1): the row's source no longer nests under the pinned
    // ancestor (moved folder / corrupt chain) — the fresh top-level pick that follows IS a
    // real identity shift and must leave a trail.
    logger.warn('Directory namespace recovery rejected', {
      baseId,
      itemId: item.id,
      reason: 'source-not-nested-under-ancestor',
      source: item.data.source
    })
  }
  if (previousPrefix && previousPrefix !== pathPrefix) {
    logger.warn('Directory expansion re-picked an occupied prefix', {
      baseId,
      itemId: item.id,
      previousPrefix,
      pathPrefix
    })
  }
  knowledgeItemService.updateDirectoryRelativePath(item.id, pathPrefix)
  return pathPrefix
}

/** Create the rows for an expanded tree under the base mutation lock, or fail a container that expanded to nothing. */
export async function createExpandedDirectoryChildren(
  baseId: string,
  item: KnowledgeItemOf<'directory'>,
  children: ExpandedDirectoryNode[],
  signal: AbortSignal
): Promise<IndexableKnowledgeItem[]> {
  signal.throwIfAborted()

  if (children.length === 0) {
    logger.warn('Directory expansion produced no indexable files', {
      baseId,
      itemId: item.id,
      source: item.data.source
    })
    knowledgeItemService.updateStatus(item.id, 'failed', { error: EMPTY_DIRECTORY_ERROR })
    return []
  }

  return await createDirectoryChildren(baseId, item.id, children, signal)
}

/**
 * Namespaces the ancestor chain contributes to pin selection:
 * - `parentPrefix` — the DIRECT parent's pinned namespace, when this container IS a nested
 *   scan row: the boundary `chooseDirectoryPathPrefix` validates an ancestor-relative pin
 *   against. Undefined for top-level containers (no group), children of non-directory groups
 *   (independently added documents can carry a groupId), and parents not yet pinned.
 * - `recoveredPrefix` — legacy recovery (PR #31408 f9, I1): rows written by pre-pinning
 *   builds carry no pin on scan-created subfolders, so the reuse rules cannot speak for them.
 *   The nearest pinned ancestor (direct parent included) plus this row's source-relative
 *   chain under it rebuilds the namespace the old scan already materialized
 *   (`project/docs/deep`), preventing the fresh top-level re-pick that silently redirected
 *   approved synthesis citations. Only offered for never-pinned rows; the cycle-guarded walk
 *   reads each ancestor row at most once.
 * - `recoveryRejected` — a pinned ancestor was found but this row's source no longer nests
 *   under it (moved folder / corrupt chain): recovery cannot vouch for the namespace, and the
 *   caller leaves a warn trail because the fallback rename is a real identity shift.
 */
function resolveAncestorNamespaces(item: KnowledgeItemOf<'directory'>): {
  parentPrefix?: string
  recoveredPrefix?: string
  recoveryRejected?: boolean
} {
  if (!item.groupId) {
    return {}
  }
  const parent = knowledgeItemService.getById(item.groupId)
  if (parent?.type !== 'directory') {
    return {}
  }
  const pinOf = (row: KnowledgeItem): string | undefined => {
    const pinned = row.data.relativePath
    return typeof pinned === 'string' && pinned.length > 0 ? pinned : undefined
  }
  const parentPrefix = pinOf(parent)
  if (pinOf(item)) {
    return { parentPrefix }
  }
  let ancestor: KnowledgeItem | undefined = parent
  const visited = new Set<string>([item.id, parent.id])
  while (ancestor) {
    const ancestorPin = pinOf(ancestor)
    if (ancestorPin) {
      const chain =
        typeof ancestor.data.source === 'string' && typeof item.data.source === 'string'
          ? posixChainFromAncestorSource(ancestor.data.source, item.data.source)
          : undefined
      if (chain) {
        return { parentPrefix, recoveredPrefix: `${ancestorPin}/${chain}` }
      }
      return { parentPrefix, recoveryRejected: true }
    }
    const nextId = ancestor.groupId
    if (!nextId || visited.has(nextId)) {
      break
    }
    visited.add(nextId)
    const next = knowledgeItemService.getById(nextId)
    ancestor = next?.type === 'directory' ? next : undefined
  }
  return { parentPrefix }
}

/**
 * Top-level `raw/` segment of every name already occupied in the base — the set a
 * directory expansion must avoid when claiming its own basename. Each reserved
 * relativePath contributes its first segment: a bare file (`report.pdf`) or another
 * directory's namespace (`docs/sub/a.pdf` → `docs`). Runs inside the base mutation
 * lock, so the read-then-dedupe-then-write is free of concurrent expansions.
 */
function collectReservedTopLevelNames(baseId: string, excludeItemId?: string): Set<string> {
  // A deleting directory's pending cleanup still removes its whole prefix, so it stays reserved.
  const items = knowledgeItemService.getItemsByBaseId(baseId, { includeDeleting: true })
  const names = new Set<string>()
  for (const relativePath of collectKnowledgeReservedRelativePaths(items, { excludeItemId })) {
    const topSegment = relativePath.split('/')[0]
    if (topSegment) {
      names.add(topSegment)
    }
  }
  return names
}

async function createDirectoryChildren(
  baseId: string,
  parentId: string,
  children: ExpandedDirectoryNode[],
  signal: AbortSignal
): Promise<IndexableKnowledgeItem[]> {
  const leafItems: IndexableKnowledgeItem[] = []

  for (const child of children) {
    signal.throwIfAborted()

    if (child.type === 'file') {
      const createdFile = await createRuntimeItem(
        baseId,
        {
          groupId: parentId,
          type: 'file',
          data: child.data
        },
        signal
      )
      leafItems.push(createdFile)
      continue
    }

    const createdDirectory = await createRuntimeItem(
      baseId,
      {
        groupId: parentId,
        type: 'directory',
        data: child.data
      },
      signal
    )
    const childLeafItems = await createDirectoryChildren(baseId, createdDirectory.id, child.children, signal)
    knowledgeItemService.updateStatus(createdDirectory.id, 'processing')
    leafItems.push(...childLeafItems)
  }

  return leafItems
}

async function createRuntimeItem<T extends KnowledgeItemType>(
  baseId: string,
  item: Extract<CreateKnowledgeItemDto, { type: T }>,
  signal: AbortSignal
): Promise<KnowledgeItemOf<T>> {
  signal.throwIfAborted()
  const createdItem = knowledgeItemService.createActive(baseId, item)
  signal.throwIfAborted()

  return createdItem as KnowledgeItemOf<T>
}
