import path from 'node:path'

import { application } from '@application'
import { t } from '@main/i18n'
import type { KnowledgeItem } from '@shared/data/types/knowledge'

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

/** Folder scans create nested raw paths. Older migrations used the file's ID as a placeholder. */
export function isIndependentDirectoryDocument(item: KnowledgeItem): boolean {
  if (item.type !== 'file') return item.type !== 'directory'
  return item.data.relativePath !== item.id && !item.data.relativePath.includes('/')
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
    if (isIndependentDirectoryDocument(item)) return true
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
        'Open the folder and select individual documents before reindexing. No documents were removed.'
    )
  }
}

/** Reports a protected reindex rejection without changing the indexed item's persisted status. */
export function assertReindexDirectorySafe(root: KnowledgeItem, descendants: KnowledgeItem[]): void {
  try {
    assertDirectoryRebuildSafe(root, descendants)
  } catch (error) {
    if (error instanceof DirectoryRebuildBlockedError) {
      application
        .get('CacheService')
        .setShared(
          `knowledge.item.reindex_blocked.${root.id}`,
          t('knowledge.reindex.directory_blocked'),
          10 * 60 * 1000
        )
    }
    throw error
  }
}
