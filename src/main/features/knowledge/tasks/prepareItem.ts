import { knowledgeItemService } from '@data/services/KnowledgeItemService'
import { loggerService } from '@logger'
import { type CreateKnowledgeItemDto, type KnowledgeItemOf, type KnowledgeItemType } from '@shared/data/types/knowledge'

import type { IndexableKnowledgeItem } from '../items'
import { collectKnowledgeReservedRelativePaths } from '../pathStorage'
import { chooseDirectoryPathPrefix, type ExpandedDirectoryNode } from '../pipeline/sources/directory'

const logger = loggerService.withContext('KnowledgePrepare')
const EMPTY_DIRECTORY_ERROR = 'Directory contains no indexable files'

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
  const pathPrefix = chooseDirectoryPathPrefix(item, reservedTopLevelNames, resolveParentNamespace(item))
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
 * The pinned namespace of this container's parent, when it IS a nested container — the
 * boundary `chooseDirectoryPathPrefix` validates an ancestor-relative pin against.
 * Undefined for top-level containers (no group), for children of non-directory groups
 * (independently added documents can carry a groupId), and for parents not yet pinned.
 */
function resolveParentNamespace(item: KnowledgeItemOf<'directory'>): string | undefined {
  if (!item.groupId) {
    return undefined
  }
  const parent = knowledgeItemService.getById(item.groupId)
  if (parent?.type !== 'directory') {
    return undefined
  }
  const parentPrefix = parent.data.relativePath
  return typeof parentPrefix === 'string' && parentPrefix.length > 0 ? parentPrefix : undefined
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
