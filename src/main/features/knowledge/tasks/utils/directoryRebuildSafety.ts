import path from 'node:path'

import { application } from '@application'
import { knowledgeItemService } from '@data/services/KnowledgeItemService'
import { t } from '@main/i18n'
import type { KnowledgeItem } from '@shared/data/types/knowledge'

import { resolveLiveKnowledgeItem } from './liveItem'

export class DirectoryRebuildBlockedError extends Error {}

function isDirectChildPath(parentDir: string, candidatePath: string): boolean {
  const relative = path.relative(parentDir, candidatePath)
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative) &&
    !relative.includes(path.sep)
  )
}

/** Filesystem scans cannot recreate independently added documents. Never purge them as expansion. */
export function assertDirectoryRebuildSafe(root: KnowledgeItem, descendants: KnowledgeItem[]): void {
  if (root.type !== 'directory') return
  const sourceRoot = path.resolve(root.data.source)
  const directorySources = new Map<string, string>([[root.id, sourceRoot]])
  for (const item of descendants) {
    if (item.id !== root.id && item.type === 'directory') {
      directorySources.set(item.id, path.resolve(item.data.source))
    }
  }
  const independent = descendants.find((item) => {
    if (item.id === root.id) return false
    if (item.type !== 'file' && item.type !== 'directory') return true
    const resolvedSource = path.resolve(item.data.source)
    const relative = path.relative(sourceRoot, resolvedSource)
    if (
      relative === '' ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      // The directory scanner skips dot-prefixed entries at every depth. Containment alone
      // does not mean an explicitly added source can be recreated after cleanup.
      relative.split(path.sep).some((segment) => segment.startsWith('.'))
    ) {
      return true
    }
    // A directory scan recreates each entry directly under the folder matching its on-disk parent.
    const parentSource = item.groupId ? directorySources.get(item.groupId) : undefined
    return !parentSource || !isDirectChildPath(parentSource, resolvedSource)
  })
  if (independent) {
    throw new DirectoryRebuildBlockedError(
      `Cannot rebuild folder "${root.id}" while it contains independently added documents. ` +
        'Move those documents to the knowledge base root before reindexing. No documents were removed.'
    )
  }
}

export function directoryRebuildBlockedCacheKey(itemId: string): `knowledge.item.reindex_blocked.${string}` {
  return `knowledge.item.reindex_blocked.${itemId}`
}

/** Reports a protected reindex rejection without changing the indexed item's persisted status. */
export function assertReindexDirectorySafe(root: KnowledgeItem, descendants: KnowledgeItem[]): void {
  try {
    assertDirectoryRebuildSafe(root, descendants)
  } catch (error) {
    if (error instanceof DirectoryRebuildBlockedError) {
      application
        .get('CacheService')
        .setShared(directoryRebuildBlockedCacheKey(root.id), t('knowledge.reindex.directory_blocked'), 10 * 60 * 1000)
    }
    throw error
  }
}

export function reconcileDirectoryRebuildBlockedCache(baseId: string, deletedItems: KnowledgeItem[]): void {
  if (!deletedItems.length) return
  const cacheService = application.get('CacheService')
  const deletedIds = new Set(deletedItems.map((item) => item.id))
  const queue: string[] = []
  for (const item of deletedItems) {
    if (item.type === 'directory') cacheService.deleteShared(directoryRebuildBlockedCacheKey(item.id))
    if (item.groupId && !deletedIds.has(item.groupId)) queue.push(item.groupId)
  }

  const visited = new Set<string>()
  for (const id of queue) {
    if (visited.has(id)) continue
    visited.add(id)
    const live = resolveLiveKnowledgeItem(id)
    if ('skip' in live || live.item.baseId !== baseId || live.item.type !== 'directory') continue
    const ancestor = live.item
    if (ancestor.groupId) queue.push(ancestor.groupId)

    const key = directoryRebuildBlockedCacheKey(ancestor.id)
    if (!cacheService.getShared(key)) continue
    const descendants = knowledgeItemService.getSubtreeItems(baseId, [ancestor.id])
    try {
      assertDirectoryRebuildSafe(ancestor, descendants)
    } catch (error) {
      if (error instanceof DirectoryRebuildBlockedError) continue
      throw error
    }
    cacheService.deleteShared(key)
  }
}
