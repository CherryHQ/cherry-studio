import path from 'node:path'

import { application } from '@application'
import { t } from '@main/i18n'
import type { KnowledgeItem } from '@shared/data/types/knowledge'

export class DirectoryRebuildBlockedError extends Error {}

/** Filesystem scans cannot recreate independently added documents. Never purge them as expansion. */
export function assertDirectoryRebuildSafe(root: KnowledgeItem, descendants: KnowledgeItem[]): void {
  if (root.type !== 'directory') return
  const sourceRoot = path.resolve(root.data.source)
  const independent = descendants.find((item) => {
    if (item.id === root.id) return false
    if (item.type !== 'file' && item.type !== 'directory') return true
    const relative = path.relative(sourceRoot, path.resolve(item.data.source))
    return (
      relative === '' ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      // The directory scanner skips dot-prefixed entries at every depth. Containment alone
      // does not mean an explicitly added source can be recreated after cleanup.
      relative.split(path.sep).some((segment) => segment.startsWith('.'))
    )
  })
  if (independent) {
    throw new DirectoryRebuildBlockedError(
      `Cannot rebuild folder "${root.id}" while it contains independently added documents. ` +
        'Move those documents to the knowledge base root before reindexing. No documents were removed.'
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
