import { ChevronDown, ChevronRight, FileCode2, Folder, FolderOpen, Search, X } from 'lucide-react'
import { type ReactNode, useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { DiffFileChangeKind, DiffFileSummary } from '@cherrystudio/protocol/ui/diff'
import { Input, ScrollArea } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import { buildDiffFileTree, type DiffTreeNode, filterDiffFiles } from './diffFileTreeModel'

export interface DiffFileTreeProps {
  files: readonly DiffFileSummary[]
  selectedFilePath: string | null
  onSelectFile: (file: DiffFileSummary) => void
  searchQuery: string
  onSearchQueryChange: (query: string) => void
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

function DiffTreeBranch({
  nodes,
  depth,
  collapsedIds,
  onToggleDir,
  selectedFilePath,
  onSelectFile,
  renderFileActions
}: {
  nodes: readonly DiffTreeNode[]
  depth: number
  collapsedIds: ReadonlySet<string>
  onToggleDir: (dirId: string) => void
  selectedFilePath: string | null
  onSelectFile: (file: DiffFileSummary) => void
  renderFileActions?: (file: DiffFileSummary) => ReactNode
}) {
  const { t } = useTranslation()

  return (
    <>
      {nodes.map((node) => {
        const paddingLeft = depth * 12 + 8
        if (node.kind === 'dir') {
          const isCollapsed = collapsedIds.has(node.id)
          return (
            <div key={node.id} role="treeitem" aria-expanded={!isCollapsed} aria-selected={false}>
              <button
                type="button"
                onClick={() => onToggleDir(node.id)}
                style={{ paddingLeft }}
                className="flex w-full cursor-pointer items-center gap-1.5 rounded-md py-1 pr-2 text-left text-xs text-muted-foreground hover:bg-accent/60 hover:text-foreground">
                {isCollapsed ? (
                  <ChevronRight size={13} className="shrink-0" aria-hidden />
                ) : (
                  <ChevronDown size={13} className="shrink-0" aria-hidden />
                )}
                {isCollapsed ? (
                  <Folder size={13} className="shrink-0" aria-hidden />
                ) : (
                  <FolderOpen size={13} className="shrink-0" aria-hidden />
                )}
                <span className="min-w-0 flex-1 truncate">{node.name}</span>
                <span className="shrink-0 text-[11px] tabular-nums opacity-70">{node.fileCount}</span>
              </button>
              {!isCollapsed && (
                <div role="group">
                  <DiffTreeBranch
                    nodes={node.children}
                    depth={depth + 1}
                    collapsedIds={collapsedIds}
                    onToggleDir={onToggleDir}
                    selectedFilePath={selectedFilePath}
                    onSelectFile={onSelectFile}
                    renderFileActions={renderFileActions}
                  />
                </div>
              )}
            </div>
          )
        }

        const isSelected = node.file.path === selectedFilePath
        const kindMeta = CHANGE_KIND_META[node.file.kind]
        const fileActions = renderFileActions?.(node.file)

        return (
          <div
            key={node.id}
            role="treeitem"
            aria-selected={isSelected}
            className={cn(
              'group flex items-center gap-1 rounded-md pr-1',
              isSelected
                ? 'bg-accent text-foreground'
                : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
            )}>
            <button
              type="button"
              onClick={() => onSelectFile(node.file)}
              style={{ paddingLeft }}
              title={node.file.previousPath ? `${node.file.previousPath} -> ${node.file.path}` : node.file.path}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 py-1 pr-1 text-left text-xs">
              <FileCode2 size={13} className="shrink-0 opacity-75" aria-hidden />
              <span className="min-w-0 flex-1 truncate">{node.name}</span>
              {node.file.binary || node.file.partial ? (
                <span className="shrink-0 text-[11px] text-muted-foreground">
                  {node.file.partial ? t('agent.diff.partial') : t('agent.diff.binary_short')}
                </span>
              ) : (
                <span className="flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums">
                  {node.file.additions > 0 && <span className="text-success">+{node.file.additions}</span>}
                  {node.file.deletions > 0 && <span className="text-destructive">-{node.file.deletions}</span>}
                </span>
              )}
              <span
                className={cn('w-3 shrink-0 text-center font-mono text-[11px] font-medium', kindMeta.className)}
                aria-label={t(kindMeta.labelKey)}>
                {kindMeta.badge}
              </span>
            </button>
            {fileActions ? (
              <div
                className="flex shrink-0 items-center gap-0.5"
                onClick={(event) => event.stopPropagation()}
                onKeyDown={(event) => event.stopPropagation()}>
                {fileActions}
              </div>
            ) : null}
          </div>
        )
      })}
    </>
  )
}

export function DiffFileTree({
  files,
  selectedFilePath,
  onSelectFile,
  searchQuery,
  onSearchQueryChange,
  renderFileActions,
  emptyMessage
}: DiffFileTreeProps) {
  const { t } = useTranslation()
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set())

  const filteredFiles = useMemo(() => filterDiffFiles(files, searchQuery), [files, searchQuery])
  const treeNodes = useMemo(() => buildDiffFileTree(filteredFiles, { compactSingleChildDirs: true }), [filteredFiles])

  const handleToggleDir = useCallback((dirId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev)
      if (next.has(dirId)) next.delete(dirId)
      else next.add(dirId)
      return next
    })
  }, [])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-border-subtle p-2">
        <div className="relative">
          <Search
            size={13}
            className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="text"
            value={searchQuery}
            onChange={(event) => onSearchQueryChange(event.target.value)}
            placeholder={t('agent.diff.search_files')}
            aria-label={t('agent.diff.search_files')}
            className="h-7 pr-6 pl-7 text-xs"
            data-testid="diff-file-search-input"
          />
          {searchQuery ? (
            <button
              type="button"
              aria-label={t('agent.diff.clear_search')}
              onClick={() => onSearchQueryChange('')}
              className="absolute top-1/2 right-1 flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground">
              <X size={12} />
            </button>
          ) : null}
        </div>
      </div>
      {treeNodes.length === 0 ? (
        <div className="px-3 py-4 text-center text-xs text-muted-foreground">
          {searchQuery.trim() ? t('agent.diff.no_matching_files') : (emptyMessage ?? t('agent.diff.empty.description'))}
        </div>
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div role="tree" aria-label={t('agent.diff.changed_files')} className="p-1.5">
            <DiffTreeBranch
              nodes={treeNodes}
              depth={0}
              collapsedIds={collapsedIds}
              onToggleDir={handleToggleDir}
              selectedFilePath={selectedFilePath}
              onSelectFile={onSelectFile}
              renderFileActions={renderFileActions}
            />
          </div>
        </ScrollArea>
      )}
    </div>
  )
}
