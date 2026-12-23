import type { LucideIcon } from 'lucide-react'
import { FileText, Folder, Link2, StickyNote } from 'lucide-react'

import { formatRelativeTime } from '@renderer/utils/time'
import {
  getKnowledgeItemDisplayTitle,
  getKnowledgePathBasename,
  type KnowledgeItemOf,
  type KnowledgeItemStatus,
  type KnowledgeItemType
} from '@shared/data/types/knowledge'
import { parsePosixPath, parseWindowsPath } from '@shared/utils/file'

export type DataSourceStatus = 'completed' | 'processing' | 'failed'
export type DataSourceStatusIcon = 'check' | 'loader' | 'alert'

export interface DataSourceDisplayContext {
  language: string
}

export interface DataSourceIconMeta {
  icon: LucideIcon
  iconClassName: string
}

export interface DataSourceStatusViewModel {
  kind: DataSourceStatus
  labelKey: string
  textClassName: string
  icon: DataSourceStatusIcon
}

export interface KnowledgeItemRowViewModel {
  title: string
  suffix: string
  metaParts: string[]
  icon: DataSourceIconMeta
  status: DataSourceStatusViewModel
}

export interface DataSourceTypeDisplayConfig<T extends KnowledgeItemType> {
  filterLabelKey: string
  icon: DataSourceIconMeta
  getTitle: (item: KnowledgeItemOf<T>, context: DataSourceDisplayContext) => string
  getSuffix: (item: KnowledgeItemOf<T>, context: DataSourceDisplayContext) => string
  getMetaParts: (item: KnowledgeItemOf<T>, context: DataSourceDisplayContext) => string[]
  getStatus: (status: KnowledgeItemStatus) => DataSourceStatusViewModel
}

type DataSourceTypeDisplayConfigMap = {
  [K in KnowledgeItemType]: DataSourceTypeDisplayConfig<K>
}

const getRelativeMetaParts = (updatedAt: string, language: string, extraParts: Array<string | undefined> = []) =>
  [...extraParts, formatRelativeTime(updatedAt, language)].filter((part): part is string => Boolean(part))

const getFileSuffix = (item: KnowledgeItemOf<'file'>) => {
  const fallbackName = getKnowledgePathBasename(item.data.source)
  const fallbackExt = fallbackName.includes('.') ? fallbackName.split('.').pop() : undefined

  return (fallbackExt || 'FILE').toLowerCase()
}

export const resolveDataSourceStatusViewModel = (status: KnowledgeItemStatus): DataSourceStatusViewModel => {
  if (status === 'completed') {
    return {
      kind: 'completed',
      labelKey: 'knowledge.data_source.status.ready',
      textClassName: 'text-success',
      icon: 'check'
    }
  }

  if (status === 'failed') {
    return {
      kind: 'failed',
      labelKey: 'knowledge.data_source.status.error',
      textClassName: 'text-error',
      icon: 'alert'
    }
  }

  // `deleting` is the cancellation path: a delete issued while work is still
  // queued/running flips the row here first, then the job settles. Surface it as
  // cancelling instead of falling through to the generic chunking label.
  if (status === 'deleting') {
    return {
      kind: 'processing',
      labelKey: 'knowledge.data_source.status.cancelling',
      textClassName: 'text-zinc-500',
      icon: 'loader'
    }
  }

  // `idle` means admitted but not yet picked up by the queue — the "queued"
  // half of the queued/processing pair the batch import reports per file.
  if (status === 'idle') {
    return {
      kind: 'processing',
      labelKey: 'knowledge.data_source.status.queued',
      textClassName: 'text-zinc-500',
      icon: 'loader'
    }
  }

  if (status === 'embedding') {
    return {
      kind: 'processing',
      labelKey: 'knowledge.data_source.status.embedding',
      textClassName: 'text-warning',
      icon: 'loader'
    }
  }

  if (status === 'reading') {
    return {
      kind: 'processing',
      labelKey: 'knowledge.data_source.status.reading',
      textClassName: 'text-info',
      icon: 'loader'
    }
  }

  if (status === 'processing') {
    return {
      kind: 'processing',
      labelKey: 'knowledge.status.processing',
      textClassName: 'text-yellow-500',
      icon: 'loader'
    }
  }

  if (status === 'preparing') {
    return {
      kind: 'processing',
      labelKey: 'knowledge.data_source.status.pending',
      textClassName: 'text-zinc-500',
      icon: 'loader'
    }
  }

  return {
    kind: 'processing',
    labelKey: 'knowledge.data_source.status.chunking',
    textClassName: 'text-violet-500',
    icon: 'loader'
  }
}

// Include both JS trim() whitespace (U+FEFF) and Unicode White_Space (U+0085).
const DIRECTORY_EDGE_WHITESPACE_PATTERN = /^[\s\p{White_Space}]+|[\s\p{White_Space}]+$/gu

const formatDirectoryEdgeWhitespaceChar = (char: string): string => {
  if (char === ' ') return '␣'
  if (char === '\t') return '␉'
  const codePoint = char.codePointAt(0)
  return codePoint === undefined ? char : `[U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}]`
}

const formatDirectoryEdgeWhitespace = (name: string): string =>
  name.replace(DIRECTORY_EDGE_WHITESPACE_PATTERN, (edge) =>
    Array.from(edge, formatDirectoryEdgeWhitespaceChar).join('')
  )

export const dataSourceTypeDisplayConfig: DataSourceTypeDisplayConfigMap = {
  file: {
    filterLabelKey: 'knowledge.data_source.filters.file',
    icon: {
      icon: FileText,
      iconClassName: 'text-blue-500'
    },
    getTitle: (item) => getKnowledgeItemDisplayTitle(item),
    getSuffix: (item) => getFileSuffix(item),
    getMetaParts: (item, { language }) => getRelativeMetaParts(item.updatedAt, language),
    getStatus: resolveDataSourceStatusViewModel
  },
  note: {
    filterLabelKey: 'knowledge.data_source.filters.note',
    icon: {
      icon: StickyNote,
      iconClassName: 'text-amber-500'
    },
    getTitle: (item) => getKnowledgeItemDisplayTitle(item),
    getSuffix: () => '',
    getMetaParts: (item, { language }) => getRelativeMetaParts(item.updatedAt, language),
    getStatus: resolveDataSourceStatusViewModel
  },
  directory: {
    filterLabelKey: 'knowledge.data_source.filters.directory',
    icon: {
      icon: Folder,
      iconClassName: 'text-violet-500'
    },
    getTitle: (item) => {
      // Stored relative paths are POSIX. Only a Windows source uses backslashes as separators.
      const { relativePath, source } = item.data
      const path = relativePath || source
      const parsePath = relativePath || source.startsWith('/') ? parsePosixPath : parseWindowsPath
      const name = parsePath(path).segments.at(-1)
      if (!name) return getKnowledgeItemDisplayTitle(item)

      // Keep All can retain distinct names that differ only by edge whitespace.
      return formatDirectoryEdgeWhitespace(name)
    },
    getSuffix: () => '',
    getMetaParts: (item, { language }) => getRelativeMetaParts(item.updatedAt, language),
    getStatus: resolveDataSourceStatusViewModel
  },
  url: {
    filterLabelKey: 'knowledge.data_source.filters.url',
    icon: {
      icon: Link2,
      iconClassName: 'text-cyan-500'
    },
    getTitle: (item) => getKnowledgeItemDisplayTitle(item),
    getSuffix: () => '',
    getMetaParts: (item, { language }) => getRelativeMetaParts(item.updatedAt, language),
    getStatus: resolveDataSourceStatusViewModel
  }
}
