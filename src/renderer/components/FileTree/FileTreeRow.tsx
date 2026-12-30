import { Icon } from '@iconify/react'
import { ChevronRight } from 'lucide-react'
import type React from 'react'
import { useState } from 'react'

import { Button, type RenderRowArgs } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { CommandContextMenu, type MenuAction, type MaybePromise } from '@renderer/components/command'
import { FileIcon } from '@renderer/components/icons/FileIcon'

import type { FileTreeAnimationSlot, FileTreeNode, FileTreeRenameSlot } from './types'

interface FileTreeRowProps {
  args: RenderRowArgs<FileTreeNode>
  renameSlot?: FileTreeRenameSlot
  animationSlot?: FileTreeAnimationSlot
  renderRowExtras?: (node: FileTreeNode) => React.ReactNode
  renderRowDetail?: (node: FileTreeNode) => React.ReactNode
  getMenuItems?: (node: FileTreeNode) => MaybePromise<readonly MenuAction[]>
  fileIcon?: (node: FileTreeNode) => React.ReactNode
  folderIcon?: (node: FileTreeNode, expanded: boolean) => React.ReactNode
  showFolderIcons?: boolean
}

const INDENT_STEP_PX = 12
const INDENT_BASE_PX = 8
const ICON_SIZE_PX = 16
const CHEVRON_SIZE_PX = 11
const MATERIAL_ICON_PREFIX = 'material-icon-theme:'

export function FileTreeRow(props: FileTreeRowProps) {
  const {
    args,
    renameSlot,
    animationSlot,
    renderRowExtras,
    renderRowDetail,
    getMenuItems,
    fileIcon,
    folderIcon,
    showFolderIcons = true
  } = props
  const { node, depth, isExpanded, isSelected, isDragging, dragPosition, toggleExpanded, selectNode, dragHandleProps } =
    args

  const [menuOpen, setMenuOpen] = useState(false)
  const isFolder = node.kind === 'folder'
  const isRenaming = renameSlot ? renameSlot.isRenaming(node) : false
  const effectiveDragHandleProps = isRenaming ? { ...dragHandleProps, draggable: false } : dragHandleProps

  const nameAnimationClassName = animationSlot
    ? animationSlot.isAnimating(node)
      ? 'animation-shimmer'
      : animationSlot.isNewlyRenamed(node)
        ? 'animation-reveal'
        : ''
    : ''

  const renderIcon = () => {
    if (isFolder) {
      return folderIcon ? (
        folderIcon(node, isExpanded)
      ) : (
        <Icon
          icon={`${MATERIAL_ICON_PREFIX}${isExpanded ? 'folder-base-open' : 'folder-base'}`}
          className="shrink-0"
          width={ICON_SIZE_PX}
          height={ICON_SIZE_PX}
        />
      )
    }
    return fileIcon ? (
      fileIcon(node)
    ) : (
      <FileIcon path={node.name} className="shrink-0" width={ICON_SIZE_PX} height={ICON_SIZE_PX} />
    )
  }

  const handleRowClick = () => {
    selectNode()
    if (isFolder) toggleExpanded()
  }

  const handleRowKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return
    event.preventDefault()
    handleRowClick()
  }

  const indent = { paddingLeft: `${depth * INDENT_STEP_PX + INDENT_BASE_PX}px` }

  const row = (
    <div
      {...effectiveDragHandleProps}
      data-node-id={node.id}
      data-kind={node.kind}
      role="treeitem"
      tabIndex={0}
      aria-selected={isSelected}
      aria-expanded={isFolder ? isExpanded : undefined}
      onClick={handleRowClick}
      onKeyDown={handleRowKeyDown}
      title={node.tooltip ?? node.name}
      style={indent}
      className={cn(
        'group relative flex items-center gap-1.5 rounded-lg py-1 pr-2 text-left text-[13px] leading-5 select-none',
        'transition-colors focus-visible:bg-resource-list-row-hover focus-visible:text-foreground',
        isFolder
          ? 'text-foreground hover:bg-resource-list-row-hover'
          : 'text-muted-foreground hover:bg-resource-list-row-hover hover:text-foreground',
        menuOpen && 'bg-resource-list-row-hover text-foreground',
        isSelected &&
          'bg-resource-list-row-selected font-medium text-resource-list-row-selected-foreground hover:bg-resource-list-row-selected',
        isDragging && 'opacity-50',
        dragPosition === 'inside' && 'bg-primary/15 ring-1 ring-primary/40',
        dragPosition === 'before' &&
          "before:absolute before:inset-x-1 before:-top-px before:h-0.5 before:rounded before:bg-primary before:content-['']",
        dragPosition === 'after' &&
          "after:absolute after:inset-x-1 after:-bottom-px after:h-0.5 after:rounded after:bg-primary after:content-['']"
      )}>
      {isFolder ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={(e) => {
            e.stopPropagation()
            toggleExpanded()
          }}
          className={cn(
            'size-auto min-h-0 shrink-0 rounded-none p-0 text-muted-foreground shadow-none hover:bg-transparent hover:text-foreground',
            !showFolderIcons && 'size-4 justify-center'
          )}
          tabIndex={-1}
          aria-hidden>
          <ChevronRight
            size={CHEVRON_SIZE_PX}
            className="shrink-0 transition-transform"
            style={{ transform: isExpanded ? 'rotate(90deg)' : 'none' }}
          />
        </Button>
      ) : showFolderIcons ? (
        <span className="inline-block size-3 shrink-0" aria-hidden="true" />
      ) : null}

      {(showFolderIcons || !isFolder) && renderIcon()}

      {isRenaming && renameSlot ? (
        <input
          {...renameSlot.inputProps}
          onClick={(e) => e.stopPropagation()}
          className={cn(
            'min-w-0 flex-1 rounded border bg-background px-1 text-[13px] leading-4 outline-none',
            renameSlot.inputProps.className
          )}
          autoFocus
        />
      ) : (
        <span className={cn('min-w-0 flex-1 truncate', nameAnimationClassName)}>{node.name}</span>
      )}

      {renderRowExtras ? (
        <span onClick={(e) => e.stopPropagation()} className="shrink-0">
          {renderRowExtras(node)}
        </span>
      ) : null}
    </div>
  )

  const rowWithMenu = getMenuItems ? (
    <CommandContextMenu
      location="resource.context"
      key={node.id}
      resolveContributions={() => getMenuItems(node)}
      onOpenChange={setMenuOpen}>
      {row}
    </CommandContextMenu>
  ) : (
    row
  )

  if (!renderRowDetail) {
    return rowWithMenu
  }

  return (
    <>
      {rowWithMenu}
      {renderRowDetail(node)}
    </>
  )
}
