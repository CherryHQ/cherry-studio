import path from 'node:path'

import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { KnowledgeItem } from '@shared/data/types/knowledge'

import { isDevelopmentDependencyDirectory } from '../../pipeline/sources/directory'

/** Filesystem scans cannot recreate independently added documents. Never purge them as expansion. */
export function assertDirectoryRebuildSafe(root: KnowledgeItem, descendants: KnowledgeItem[]): void {
  if (root.type !== 'directory') return
  const sourceRoot = path.resolve(root.data.source)
  const isSkippedRoot = isDevelopmentDependencyDirectory(path.basename(sourceRoot))
  const independent = descendants.find((item) => {
    if (item.id === root.id) return false
    if (item.type !== 'file' && item.type !== 'directory') return true
    const relative = path.relative(sourceRoot, path.resolve(item.data.source))
    if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return true
    }
    if (isSkippedRoot) return true
    const segments = relative.split(path.sep)
    const directorySegments = item.type === 'directory' ? segments : segments.slice(0, -1)
    return (
      segments.some((segment) => segment.startsWith('.')) || directorySegments.some(isDevelopmentDependencyDirectory)
    )
  })
  if (independent) {
    const message =
      `Cannot rebuild folder "${root.id}" while it contains independently added documents. ` +
      'Move those documents to the knowledge base root before reindexing. No documents were removed.'
    throw DataApiErrorFactory.validation({ item: [message] }, message)
  }
}
