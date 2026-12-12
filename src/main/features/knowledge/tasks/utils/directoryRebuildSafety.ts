import path from 'node:path'

import type { KnowledgeItem } from '@shared/data/types/knowledge'

import { isDevelopmentDependencyDirectory, isIgnoredDirectoryScanEntry } from '../../pipeline/sources/directory'

/** Filesystem scans cannot recreate independently added documents. Never purge them as expansion. */
export function assertDirectoryRebuildSafe(root: KnowledgeItem, descendants: KnowledgeItem[]): void {
  if (root.type !== 'directory') return
  const sourceRoot = path.resolve(root.data.source)
  const skipsRoot = isDevelopmentDependencyDirectory(path.basename(sourceRoot))
  const independent = descendants.find((item) => {
    if (item.id === root.id) return false
    if (skipsRoot || (item.type !== 'file' && item.type !== 'directory')) return true
    const relative = path.relative(sourceRoot, path.resolve(item.data.source))
    return (
      relative === '' ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      relative
        .split(path.sep)
        .some((segment, index, segments) =>
          isIgnoredDirectoryScanEntry(segment, item.type === 'directory' || index < segments.length - 1)
        )
    )
  })
  if (independent) {
    throw new Error(
      `Cannot rebuild folder "${root.id}" while it contains independently added documents. ` +
        'Move those documents to the knowledge base root before reindexing. No documents were removed.'
    )
  }
}
