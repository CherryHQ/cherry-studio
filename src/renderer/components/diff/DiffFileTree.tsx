import { Check } from 'lucide-react'
import { type ReactNode, useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { DiffFileChangeKind, DiffFileSummary } from '@cherrystudio/protocol/ui/diff'
import { FileTree, type FileTreeNode } from '@renderer/components/FileTree'
import { cn } from '@renderer/utils/style'

import { buildDiffFileTree, collectDiffTreeDirIds, type DiffTreeNode, filterDiffFiles } from './diffFileTreeModel'

export interface DiffFileTreeProps {
  files: readonly DiffFileSummary[]
  selectedFilePath: string | null
  onSelectFile: (file: DiffFileSummary) => void
  searchQuery: string
  onSearchQueryChange: (query: string) => void
  /** Set true when the caller already applied the canonical filter pipeline to `files`. */
  preFiltered?: boolean
  /** Paths currently marked as reviewed for the active scope. */
  reviewedPaths?: ReadonlySet<string>
  renderFileActions?: (file: DiffFileSummary) => ReactNode
  emptyMessage?: string
}

const CHANGE_KIND_META: Record<
  DiffFileChangeKind,
  {
    badge: string
    labelKey:
      | 'agent.diff.change_kind.added'
      | 'agent.diff.change_kind.untracked'
      | 'agent.diff.change_kind.deleted'
      | 'agent.diff.change_kind.modified'
      | 'agent.diff.change_kind.renamed'
      | 'agent.diff.change_kind.copied'
      | 'agent.diff.change_kind.type-changed'
    className: string
  }
> = {
  added: { badge: 'A', labelKey: 'agent.diff.change_kind.added', className: 'text-success' },
  untracked: { badge: 'U', labelKey: 'agent.diff.change_kind.untracked', className: 'text-success' },
  deleted: { badge: 'D', labelKey: 'agent.diff.change_kind.deleted', className: 'text-destructive' },
  modified: { badge: 'M', labelKey: 'agent.diff.change_kind.modified', className: 'text-warning' },
  renamed: { badge: 'R', labelKey: 'agent.diff.change_kind.renamed', className: 'text-info' },
  copied: { badge: 'C', labelKey: 'agent.diff.change_kind.copied', className: 'text-info' },
  'type-changed': { badge: 'T', labelKey: 'agent.diff.change_kind.type-changed', className: 'text-warning' }
}

function toFileTreeNodes(nodes: readonly DiffTreeNode[], index: Map<string, DiffTreeNode>): FileTreeNode[] {
  return nodes.map((node) => {
    index.set(node.id, node)
    if (node.kind === 'dir') {
      return {
        id: node.id,
        name: node.name,
        kind: 'folder',
        path: node.path,
        tooltip: node.path,
        children: toFileTreeNodes(node.children, index)
      }
    }
    return {
      id: node.id,
      name: node.name,
      kind: 'file',
      path: node.path,
      tooltip: node.file.previousPath ? `${node.file.previousPath} -> ${node.path}` : node.path
    }
  })
}

export function DiffFileTree({
  files,
  selectedFilePath,
  onSelectFile,
  searchQuery,
  onSearchQueryChange,
  preFiltered = false,
  reviewedPaths,
  renderFileActions,
  emptyMessage
}: DiffFileTreeProps) {
  const { t } = useTranslation()
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set())

  const { treeNodes, nodes, nodeById } = useMemo(() => {
    const sourceFiles = preFiltered ? files : filterDiffFiles(files, searchQuery)
    const tree = buildDiffFileTree(sourceFiles, { compactSingleChildDirs: true })
    const index = new Map<string, DiffTreeNode>()
    return { treeNodes: tree, nodes: toFileTreeNodes(tree, index), nodeById: index }
  }, [files, preFiltered, searchQuery])

  const dirIds = useMemo(() => collectDiffTreeDirIds(treeNodes), [treeNodes])
  const expandedIds = useMemo(() => {
    const next = new Set<string>()
    for (const id of dirIds) {
      if (!collapsedIds.has(id)) next.add(id)
    }
    return next
  }, [dirIds, collapsedIds])

  const handleExpandedChange = useCallback(
    (next: ReadonlySet<string>) => {
      setCollapsedIds(new Set(dirIds.filter((id) => !next.has(id))))
    },
    [dirIds]
  )

  const handleSelectedChange = useCallback(
    (id: string | null) => {
      if (!id) return
      const node = nodeById.get(id)
      if (node?.kind === 'file') onSelectFile(node.file)
    },
    [nodeById, onSelectFile]
  )

  const renderRowExtras = useCallback(
    (node: FileTreeNode) => {
      const diffNode = nodeById.get(node.id)
      if (!diffNode) return null
      if (diffNode.kind === 'dir') {
        return <span className="text-[11px] text-muted-foreground tabular-nums">{diffNode.fileCount}</span>
      }
      const file = diffNode.file
      const kindMeta = CHANGE_KIND_META[file.kind]
      const fileActions = renderFileActions?.(file)
      const isReviewed = reviewedPaths?.has(file.path) ?? false
      return (
        <span className="flex items-center gap-1">
          {isReviewed ? (
            <Check
              size={12}
              className="shrink-0 text-success"
              aria-label={t('agent.diff.reviewed')}
              data-testid="diff-tree-reviewed-icon"
            />
          ) : null}
          {file.binary || file.partial ? (
            <span className="text-[11px] text-muted-foreground">
              {file.partial ? t('agent.diff.partial') : t('agent.diff.binary_short')}
            </span>
          ) : (
            <span className="font-code flex items-center gap-1 text-[11px] tabular-nums">
              {file.additions > 0 && <span className="text-success">+{file.additions}</span>}
              {file.deletions > 0 && <span className="text-destructive">-{file.deletions}</span>}
            </span>
          )}
          <span
            className={cn('font-code w-3 text-center text-[11px]', kindMeta.className)}
            aria-label={t(kindMeta.labelKey)}>
            {kindMeta.badge}
          </span>
          {fileActions}
        </span>
      )
    },
    [nodeById, renderFileActions, reviewedPaths, t]
  )

  const emptyState = (
    <div className="px-2 py-3 text-xs text-muted-foreground">
      {searchQuery.trim() ? t('agent.diff.no_matching_files') : (emptyMessage ?? t('agent.diff.empty.description'))}
    </div>
  )

  return (
    <FileTree
      nodes={nodes}
      ariaLabel={t('agent.diff.changed_files')}
      expandedIds={expandedIds}
      onExpandedChange={handleExpandedChange}
      selectedId={selectedFilePath ? `file:${selectedFilePath}` : null}
      onSelectedChange={handleSelectedChange}
      showSearch
      searchClassName="px-3.5"
      contentProps={{ className: 'px-1.5 pb-[max(3px,var(--chat-composer-inset,0px))]' }}
      searchKeyword={searchQuery}
      onSearchKeywordChange={onSearchQueryChange}
      searchPlaceholder={t('agent.diff.search_files')}
      searchClearLabel={t('common.clear')}
      showFolderIcons={false}
      stuckFolderBackground="oklch(from var(--background) l c h / 1)"
      renderRowExtras={renderRowExtras}
      emptyState={emptyState}
    />
  )
}
