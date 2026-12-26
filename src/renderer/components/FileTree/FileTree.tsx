import { Search, X } from 'lucide-react'
import { useCallback, useMemo } from 'react'

import {
  type FlatTreeItem,
  Input,
  type RenderRowFn,
  type TreeListSlotArgs,
  type TreeNodeAdapter,
  TreeView
} from '@cherrystudio/ui'
import { DynamicVirtualList } from '@renderer/components/VirtualList'
import { cn } from '@renderer/utils/style'

import { FileTreeRow } from './FileTreeRow'
import type { FileTreeNode, FileTreeProps } from './types'

const DEFAULT_ITEM_SIZE = 28
const VIRTUAL_OVERSCAN = 10

/**
 * File-tree component built on top of TreeView.
 *
 * Two interaction modes are achieved purely by which props you pass:
 * - Editable: pass `onMove`, `renameSlot`, and `renderRowExtras` (for menus/buttons).
 * - Read-only: omit those props. The same component renders with drag disabled,
 *   rename disabled, and no trailing slot.
 *
 * The sticky-folder behaviour requires the surrounding scroll container to set
 * `isolation: isolate` to keep sticky headers under sibling UI like a global navbar.
 */
export function FileTree(props: FileTreeProps) {
  const {
    nodes,
    ariaLabel,
    expandedIds,
    defaultExpandedIds,
    onExpandedChange,
    selectedId,
    defaultSelectedId,
    onSelectedChange,
    onMove,
    renameSlot,
    animationSlot,
    renderRowExtras,
    renderRowDetail,
    getMenuItems,
    fileIcon,
    folderIcon,
    showFolderIcons = true,
    renderList,
    contentProps,
    stickyFolders = true,
    stuckFolderBackground,
    showSearch = false,
    searchKeyword = '',
    onSearchKeywordChange,
    searchPlaceholder,
    searchClearLabel,
    searchClassName,
    emptyState
  } = props

  const adapter = useMemo<TreeNodeAdapter<FileTreeNode>>(
    () => ({
      getId: (n) => n.id,
      getChildren: (n) => n.children,
      canHaveChildren: (n) => n.kind === 'folder',
      isSticky: stickyFolders ? (n) => n.kind === 'folder' : undefined
    }),
    [stickyFolders]
  )

  const renderRow: RenderRowFn<FileTreeNode> = useCallback(
    (args) => (
      <FileTreeRow
        args={args}
        renameSlot={renameSlot}
        animationSlot={animationSlot}
        renderRowExtras={renderRowExtras}
        renderRowDetail={renderRowDetail}
        getMenuItems={getMenuItems}
        fileIcon={fileIcon}
        folderIcon={folderIcon}
        showFolderIcons={showFolderIcons}
      />
    ),
    [renameSlot, animationSlot, renderRowExtras, renderRowDetail, getMenuItems, fileIcon, folderIcon, showFolderIcons]
  )

  const defaultRenderList = useCallback(
    ({ flat, isSticky, getItemDepth, renderItem }: TreeListSlotArgs<FileTreeNode>) => (
      <DynamicVirtualList
        list={flat as FlatTreeItem<FileTreeNode>[]}
        estimateSize={() => DEFAULT_ITEM_SIZE}
        overscan={VIRTUAL_OVERSCAN}
        // Rows take focus, so the first and last rows need room for their halos inside the scroll clip.
        contentProps={{ ...contentProps, className: cn('pt-[3px] pb-[3px]', contentProps?.className) }}
        isSticky={isSticky}
        stickyItemBackground={stuckFolderBackground}
        stickyItemBackgroundOnlyWhenStuck={stuckFolderBackground !== undefined}
        getItemDepth={getItemDepth}>
        {(_item, index) => renderItem(index)}
      </DynamicVirtualList>
    ),
    [contentProps, stuckFolderBackground]
  )

  const tree = (
    <TreeView<FileTreeNode>
      data={nodes}
      adapter={adapter}
      expandedIds={expandedIds}
      defaultExpandedIds={defaultExpandedIds}
      onExpandedChange={onExpandedChange}
      selectedId={selectedId}
      defaultSelectedId={defaultSelectedId}
      onSelectedChange={onSelectedChange}
      onMove={onMove}
      renderRow={renderRow}
      renderList={renderList ?? defaultRenderList}
      emptyState={emptyState}
    />
  )

  const accessibleTree = (
    <div role="tree" aria-label={ariaLabel} className="h-full min-h-0">
      {tree}
    </div>
  )

  if (!showSearch) return accessibleTree

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={cn('flex shrink-0 items-center gap-2 px-2 py-2', searchClassName)}>
        <div className="relative min-w-0 flex-1">
          <Search
            size={14}
            className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="text"
            value={searchKeyword}
            onChange={(e) => onSearchKeywordChange?.(e.target.value)}
            placeholder={searchPlaceholder}
            className="h-8 min-w-0 flex-1 pr-7 pl-7 text-sm"
            data-testid="file-tree-search-input"
          />
          {searchKeyword && (
            <button
              type="button"
              aria-label={searchClearLabel ?? 'Clear search'}
              onClick={() => onSearchKeywordChange?.('')}
              className="absolute top-1/2 right-1 flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground">
              <X size={13} />
            </button>
          )}
        </div>
      </div>
      <div className="min-h-0 flex-1">{accessibleTree}</div>
    </div>
  )
}
