import { Icon } from '@iconify/react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { AlertCircle, ChevronDown, ChevronRight, FolderTree, List, RotateCcw, Search, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Checkbox, Input, NormalTooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { FileIcon } from '@renderer/components/icons/FileIcon'
import { cn } from '@renderer/utils/style'
import type { GitChangedFile, GitChangedFileKind } from '@shared/ipc/schemas/gitChanges'

const FILTER_THRESHOLD = 5
const VIRTUALIZE_THRESHOLD = 60
const VIRTUAL_ROW_HEIGHT = 32

export function getChangedFileKey(file: Pick<GitChangedFile, 'path' | 'oldPath'>): string {
  return `${file.oldPath ?? ''}->${file.path}`
}

export function splitFilePath(filePath: string): { fileName: string; dirPath: string } {
  const slashIndex = filePath.lastIndexOf('/')
  if (slashIndex === -1) {
    return { fileName: filePath, dirPath: '' }
  }
  return {
    fileName: filePath.slice(slashIndex + 1),
    dirPath: filePath.slice(0, slashIndex)
  }
}

const BADGE_LABEL: Record<GitChangedFileKind, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  untracked: 'U',
  unmerged: '!'
}

const BADGE_CLASS: Record<GitChangedFileKind, string> = {
  modified: 'text-amber-600 dark:text-amber-400',
  added: 'text-emerald-600 dark:text-emerald-400',
  deleted: 'text-destructive',
  renamed: 'text-sky-600 dark:text-sky-400',
  copied: 'text-sky-600 dark:text-sky-400',
  untracked: 'text-emerald-600 dark:text-emerald-400',
  unmerged: 'text-destructive'
}

interface MutableTreeNode {
  segment: string
  path: string
  subdirs: Map<string, MutableTreeNode>
  files: GitChangedFile[]
}

export interface GitFileTreeFolder {
  path: string
  label: string
  subdirs: GitFileTreeFolder[]
  files: GitChangedFile[]
  descendantFiles: GitChangedFile[]
}

export interface GitFileTreeRoot {
  subdirs: GitFileTreeFolder[]
  files: GitChangedFile[]
}

function finalizeFolderNode(node: MutableTreeNode): GitFileTreeFolder {
  const finalizedSubdirs = Array.from(node.subdirs.values())
    .map(finalizeFolderNode)
    .sort((a, b) => a.label.localeCompare(b.label))
  const sortedFiles = [...node.files].sort((a, b) =>
    splitFilePath(a.path).fileName.localeCompare(splitFilePath(b.path).fileName)
  )

  let label = node.segment
  let fullPath = node.path
  let subdirs = finalizedSubdirs
  let files = sortedFiles

  // Compact single-child directory chains (e.g. a -> b -> c becomes a/b/c).
  while (files.length === 0 && subdirs.length === 1) {
    const [onlyChild] = subdirs
    label = `${label}/${onlyChild.label}`
    fullPath = onlyChild.path
    subdirs = onlyChild.subdirs
    files = onlyChild.files
  }

  const descendantFiles = [...subdirs.flatMap((dir) => dir.descendantFiles), ...files]
  return { path: fullPath, label, subdirs, files, descendantFiles }
}

export function buildGitFileTree(files: GitChangedFile[]): GitFileTreeRoot {
  const root: MutableTreeNode = { segment: '', path: '', subdirs: new Map(), files: [] }

  for (const file of files) {
    const segments = file.path.split('/').filter(Boolean)
    if (segments.length <= 1) {
      root.files.push(file)
      continue
    }
    let cursor = root
    for (const segment of segments.slice(0, -1)) {
      let child = cursor.subdirs.get(segment)
      if (!child) {
        child = {
          segment,
          path: cursor.path ? `${cursor.path}/${segment}` : segment,
          subdirs: new Map(),
          files: []
        }
        cursor.subdirs.set(segment, child)
      }
      cursor = child
    }
    cursor.files.push(file)
  }

  return {
    subdirs: Array.from(root.subdirs.values())
      .map(finalizeFolderNode)
      .sort((a, b) => a.label.localeCompare(b.label)),
    files: [...root.files].sort((a, b) => splitFilePath(a.path).fileName.localeCompare(splitFilePath(b.path).fileName))
  }
}

type FileListRow =
  | {
      type: 'dir'
      path: string
      label: string
      depth: number
      descendantFiles: GitChangedFile[]
      collapsed: boolean
    }
  | { type: 'file'; file: GitChangedFile; depth: number }

function flattenTreeRows(
  subdirs: GitFileTreeFolder[],
  files: GitChangedFile[],
  depth: number,
  collapsedDirs: ReadonlySet<string>,
  expandAll: boolean,
  out: FileListRow[]
): void {
  for (const folder of subdirs) {
    const collapsed = !expandAll && collapsedDirs.has(folder.path)
    out.push({
      type: 'dir',
      path: folder.path,
      label: folder.label,
      depth,
      descendantFiles: folder.descendantFiles,
      collapsed
    })
    if (!collapsed) {
      flattenTreeRows(folder.subdirs, folder.files, depth + 1, collapsedDirs, expandAll, out)
    }
  }
  for (const file of files) {
    out.push({ type: 'file', file, depth })
  }
}

export interface GitChangesFileListProps {
  files: GitChangedFile[]
  selectedKey: string | null
  checkedKeys: ReadonlySet<string>
  onSelectFile: (file: GitChangedFile) => void
  onToggleFile: (file: GitChangedFile, checked: boolean) => void
  onToggleAll: (checked: boolean, targetFiles?: GitChangedFile[]) => void
  onRequestUndo: (file: GitChangedFile) => void
  showInspectChevron?: boolean
  className?: string
}

export function GitChangesFileList({
  files,
  selectedKey,
  checkedKeys,
  onSelectFile,
  onToggleFile,
  onToggleAll,
  onRequestUndo,
  showInspectChevron = false,
  className
}: GitChangesFileListProps) {
  const { t } = useTranslation()
  const [defaultView] = usePreference('agent.git.changes.default_view')
  const [filterQuery, setFilterQuery] = useState('')
  const [treeView, setTreeView] = useState(() => defaultView !== 'flat')
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set())
  const scrollRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setTreeView(defaultView !== 'flat')
  }, [defaultView])

  const trimmedQuery = filterQuery.trim().toLowerCase()
  const hasFilter = trimmedQuery.length > 0
  const hasFolders = useMemo(() => files.some((file) => file.path.includes('/')), [files])

  const filteredFiles = useMemo(() => {
    if (!hasFilter) return files
    return files.filter(
      (file) =>
        file.path.toLowerCase().includes(trimmedQuery) ||
        Boolean(file.oldPath && file.oldPath.toLowerCase().includes(trimmedQuery))
    )
  }, [files, hasFilter, trimmedQuery])

  const totalCheckedCount = useMemo(
    () => files.filter((file) => checkedKeys.has(getChangedFileKey(file))).length,
    [checkedKeys, files]
  )

  const targetFilesForToggle = hasFilter ? filteredFiles : files
  const targetCheckedCount = useMemo(
    () => targetFilesForToggle.filter((file) => checkedKeys.has(getChangedFileKey(file))).length,
    [checkedKeys, targetFilesForToggle]
  )
  const allChecked = targetFilesForToggle.length > 0 && targetCheckedCount === targetFilesForToggle.length
  const partiallyChecked = targetCheckedCount > 0 && targetCheckedCount < targetFilesForToggle.length

  const fileTree = useMemo(
    () => (treeView && hasFolders ? buildGitFileTree(filteredFiles) : null),
    [filteredFiles, hasFolders, treeView]
  )

  const rows = useMemo<FileListRow[]>(() => {
    if (!fileTree) {
      return filteredFiles.map((file) => ({ type: 'file', file, depth: 0 }))
    }
    const nextRows: FileListRow[] = []
    flattenTreeRows(fileTree.subdirs, fileTree.files, 0, collapsedDirs, hasFilter, nextRows)
    return nextRows
  }, [collapsedDirs, fileTree, filteredFiles, hasFilter])

  const shouldVirtualize = rows.length >= VIRTUALIZE_THRESHOLD
  const rowVirtualizer = useVirtualizer({
    count: shouldVirtualize ? rows.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => VIRTUAL_ROW_HEIGHT,
    overscan: 12
  })

  const toggleDirCollapsed = (dirPath: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev)
      if (next.has(dirPath)) next.delete(dirPath)
      else next.add(dirPath)
      return next
    })
  }

  const renderRow = (row: FileListRow) => {
    const indentPx = 12 + row.depth * 14

    if (row.type === 'dir') {
      const dirCheckedCount = row.descendantFiles.filter((file) => checkedKeys.has(getChangedFileKey(file))).length
      const dirAllChecked = row.descendantFiles.length > 0 && dirCheckedCount === row.descendantFiles.length
      const dirPartiallyChecked = dirCheckedCount > 0 && dirCheckedCount < row.descendantFiles.length

      return (
        <div
          style={{ paddingLeft: `${indentPx}px` }}
          className="flex h-8 items-center gap-1.5 pr-3 text-xs text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground">
          <Checkbox
            size="sm"
            checked={dirPartiallyChecked ? 'indeterminate' : dirAllChecked}
            aria-label={t('agent.git.changes.select_folder', { path: row.path })}
            onCheckedChange={(checked) => onToggleAll(checked === true, row.descendantFiles)}
          />
          <button
            type="button"
            data-testid={`agent-git-folder-row-${row.path}`}
            onClick={() => toggleDirCollapsed(row.path)}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
            {row.collapsed ? (
              <ChevronRight size={13} aria-hidden className="shrink-0" />
            ) : (
              <ChevronDown size={13} aria-hidden className="shrink-0" />
            )}
            <Icon
              icon={row.collapsed ? 'material-icon-theme:folder-base' : 'material-icon-theme:folder-base-open'}
              width={15}
              height={15}
              aria-hidden
              className="shrink-0"
            />
            <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] font-medium" title={row.path}>
              {row.label}
            </span>
            <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
              {row.descendantFiles.length}
            </span>
          </button>
        </div>
      )
    }

    const { file } = row
    const key = getChangedFileKey(file)
    const isSelected = key === selectedKey
    const isChecked = checkedKeys.has(key)
    const displayPath = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path
    const { fileName, dirPath } = splitFilePath(file.path)
    const contextLabel = fileTree
      ? file.oldPath
        ? `← ${file.oldPath}`
        : ''
      : file.oldPath
        ? `${file.oldPath} → ${dirPath || '.'}`
        : dirPath

    return (
      <div
        data-testid="agent-git-file-row"
        style={{ paddingLeft: `${indentPx}px` }}
        className={cn(
          'group flex h-8 items-center gap-2 pr-3 text-xs transition-colors hover:bg-accent/50',
          isSelected && 'bg-accent text-accent-foreground'
        )}>
        <Checkbox
          size="sm"
          checked={isChecked}
          aria-label={t('agent.git.changes.select_file', { path: file.path })}
          onCheckedChange={(checked) => onToggleFile(file, checked === true)}
        />
        <button
          type="button"
          role="option"
          aria-selected={isSelected}
          aria-label={displayPath}
          title={displayPath}
          onClick={() => onSelectFile(file)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
          <FileIcon path={fileName} width={15} height={15} aria-hidden className="shrink-0" />
          <span
            className={cn(
              'truncate font-mono text-[12px] font-medium text-foreground',
              contextLabel ? 'max-w-[65%] shrink-0' : 'min-w-0 flex-1'
            )}>
            {fileName}
          </span>
          {contextLabel && (
            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground/80">
              {contextLabel}
            </span>
          )}
        </button>
        {file.hasMixedChanges && (
          <NormalTooltip content={t('agent.git.changes.mixed_hint')} delayDuration={200}>
            <AlertCircle size={12} aria-hidden className="shrink-0 text-amber-500" />
          </NormalTooltip>
        )}
        <span className={cn('w-3.5 shrink-0 text-center font-mono text-[11px] font-semibold', BADGE_CLASS[file.kind])}>
          {BADGE_LABEL[file.kind]}
        </span>
        <NormalTooltip content={t('agent.git.undo.trigger')} delayDuration={300}>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('agent.git.undo.file_action', { path: file.path })}
            className="size-6 shrink-0 text-muted-foreground opacity-70 transition-opacity hover:text-destructive group-hover:opacity-100"
            onClick={(event) => {
              event.stopPropagation()
              onRequestUndo(file)
            }}>
            <RotateCcw size={12} aria-hidden />
          </Button>
        </NormalTooltip>
        {showInspectChevron && (
          <ChevronRight
            size={12}
            aria-hidden
            className="shrink-0 text-muted-foreground/50 transition-colors group-hover:text-muted-foreground"
          />
        )}
      </div>
    )
  }

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col', className)}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-background-subtle/50 px-3 py-1.5 text-xs">
        <label className="flex min-w-0 cursor-pointer items-center gap-2 text-muted-foreground">
          <Checkbox
            size="sm"
            disabled={targetFilesForToggle.length === 0}
            checked={partiallyChecked ? 'indeterminate' : allChecked}
            onCheckedChange={(checked) => onToggleAll(checked === true, hasFilter ? filteredFiles : undefined)}
          />
          <span className="truncate">
            {t('agent.git.changes.selected_count', {
              selected: totalCheckedCount,
              total: files.length
            })}
          </span>
        </label>
        {hasFolders && (
          <NormalTooltip
            content={t(treeView ? 'agent.git.changes.flat_list' : 'agent.git.changes.group_by_folder')}
            delayDuration={300}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="agent-git-group-toggle"
              aria-pressed={treeView}
              aria-label={t(treeView ? 'agent.git.changes.flat_list' : 'agent.git.changes.group_by_folder')}
              className={cn('size-6 shrink-0 text-muted-foreground', treeView && 'bg-accent text-foreground')}
              onClick={() => setTreeView((prev) => !prev)}>
              {treeView ? <List size={13} aria-hidden /> : <FolderTree size={13} aria-hidden />}
            </Button>
          </NormalTooltip>
        )}
      </div>

      {(files.length > FILTER_THRESHOLD || filterQuery.length > 0) && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border-subtle px-2.5 py-1.5">
          <div className="relative flex min-w-0 flex-1 items-center">
            <Search size={12} aria-hidden className="pointer-events-none absolute left-2 text-muted-foreground" />
            <Input
              value={filterQuery}
              placeholder={t('agent.git.changes.filter_placeholder')}
              aria-label={t('agent.git.changes.filter_placeholder')}
              data-testid="agent-git-filter-input"
              onChange={(event) => setFilterQuery(event.target.value)}
              className="h-7 w-full pr-6 pl-6 text-xs"
            />
            {filterQuery.length > 0 && (
              <button
                type="button"
                aria-label={t('common.clear', { defaultValue: 'Clear' })}
                onClick={() => setFilterQuery('')}
                className="absolute right-1.5 rounded p-0.5 text-muted-foreground hover:text-foreground">
                <X size={12} aria-hidden />
              </button>
            )}
          </div>
        </div>
      )}

      {rows.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-xs text-muted-foreground">
          {t('agent.git.changes.filter_empty')}
        </div>
      ) : shouldVirtualize ? (
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto py-1">
          <div
            role="listbox"
            aria-label={t('agent.git.changes.file_list_label')}
            className="relative w-full"
            style={{ height: `${rowVirtualizer.getTotalSize()}px` }}>
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const row = rows[virtualRow.index]
              if (!row) return null
              const rowKey = row.type === 'dir' ? `dir:${row.path}` : getChangedFileKey(row.file)
              return (
                <div
                  key={rowKey}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    height: `${virtualRow.size}px`,
                    transform: `translateY(${virtualRow.start}px)`
                  }}>
                  {renderRow(row)}
                </div>
              )
            })}
          </div>
        </div>
      ) : (
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto py-1">
          <ul role="listbox" aria-label={t('agent.git.changes.file_list_label')}>
            {rows.map((row) => {
              const rowKey = row.type === 'dir' ? `dir:${row.path}` : getChangedFileKey(row.file)
              return <li key={rowKey}>{renderRow(row)}</li>
            })}
          </ul>
        </div>
      )}
    </div>
  )
}
