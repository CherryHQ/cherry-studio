import { ArrowRightLeft, FolderPlus, PencilLine, Trash2 } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ConfirmDialog } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { CommandContextMenu, type MenuAction } from '@renderer/components/command'
import SidebarShortcutIcon from '@renderer/components/icons/SidebarShortcutIcon'
import { useSidebarAvailable } from '@renderer/hooks/useSidebarAvailable'
import KnowledgeRowActionsMenu from '@renderer/pages/knowledge/components/KnowledgeRowActionsMenu'
import { DEFAULT_KNOWLEDGE_GROUP_LABEL_KEY } from '@renderer/utils/knowledgeGroup'

import type { KnowledgeBaseRowProps } from './types'

const KnowledgeBaseRow = ({
  dragProps,
  base,
  groups,
  selected,
  onSelectBase,
  onMoveBase,
  onRenameBase,
  onCreateGroup,
  onDeleteBase,
  onToggleSidebar,
  sidebarPinned
}: KnowledgeBaseRowProps) => {
  const sidebarAvailable = useSidebarAvailable()
  const { t } = useTranslation()
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false)
  const availableGroups = useMemo(() => groups.filter((group) => group.id !== base.groupId), [base.groupId, groups])
  const canMoveToUngrouped = base.groupId !== null

  const handleMoveBase = useCallback(
    async (groupId: string | null) => {
      if (base.groupId === groupId) return
      await onMoveBase(base.id, groupId)
    },
    [base.groupId, base.id, onMoveBase]
  )

  const handleRenameBase = useCallback(() => {
    onRenameBase({ id: base.id, name: base.name })
  }, [base.id, base.name, onRenameBase])

  const handleCreateGroup = useCallback(() => {
    onCreateGroup(base.id)
  }, [base.id, onCreateGroup])

  const handleRequestDelete = useCallback(() => {
    setIsDeleteDialogOpen(true)
  }, [])

  const handleDeleteBase = useCallback(async () => {
    await onDeleteBase(base.id)
  }, [base.id, onDeleteBase])

  const contextMenuItems = useMemo<MenuAction[]>(() => {
    const items: MenuAction[] = [
      {
        type: 'command',
        id: 'rename',
        label: t('knowledge.context.rename'),
        icon: <PencilLine className="size-3.5" />,
        run: handleRenameBase
      }
    ]

    if (canMoveToUngrouped || availableGroups.length > 0) {
      items.push({
        type: 'submenu',
        id: 'move',
        label: t('knowledge.context.move_to'),
        icon: <ArrowRightLeft className="size-3.5" />,
        children: [
          ...(canMoveToUngrouped
            ? ([
                {
                  type: 'command' as const,
                  id: 'move-to-ungrouped',
                  label: t(DEFAULT_KNOWLEDGE_GROUP_LABEL_KEY),
                  run: () => void handleMoveBase(null)
                }
              ] as const)
            : []),
          ...availableGroups.map((group) => ({
            type: 'command' as const,
            id: `move-to-${group.id}`,
            label: group.name,
            run: () => void handleMoveBase(group.id)
          })),
          { type: 'separator' as const },
          // Creating a group from here also moves this base into it (see
          // KnowledgePageProvider.submitCreateGroup), same as the top-level entry below.
          {
            type: 'command' as const,
            id: 'create-group',
            label: t('knowledge.groups.add'),
            run: handleCreateGroup
          }
        ]
      })
    } else {
      // No group exists and the base is ungrouped — no move targets to offer, so
      // surface group creation directly (the sole entry point for the first group).
      items.push({
        type: 'command',
        id: 'create-group',
        label: t('knowledge.groups.add'),
        icon: <FolderPlus className="size-3.5" />,
        run: handleCreateGroup
      })
    }

    if (sidebarAvailable)
      items.push({
        type: 'command',
        id: 'toggle-sidebar',
        label: t(sidebarPinned ? 'launchpad.unpin_from_sidebar' : 'launchpad.pin_to_sidebar'),
        icon: <SidebarShortcutIcon pinned={sidebarPinned} className="size-3.5" />,
        run: () => onToggleSidebar(base)
      })
    items.push({ type: 'separator' })
    items.push({
      type: 'command',
      id: 'delete',
      label: t('knowledge.context.delete'),
      icon: <Trash2 className="size-3.5" />,
      destructive: true,
      run: handleRequestDelete
    })

    return items
  }, [
    availableGroups,
    base,
    canMoveToUngrouped,
    handleCreateGroup,
    handleMoveBase,
    handleRenameBase,
    handleRequestDelete,
    onToggleSidebar,
    sidebarAvailable,
    sidebarPinned,
    t
  ])

  return (
    <>
      <CommandContextMenu location="resource.context" target={{ resourceId: base.id }} contributions={contextMenuItems}>
        <div
          className={cn(
            'group/row flex h-8 w-full items-center gap-1 rounded-lg px-2.5 transition-colors',
            selected
              ? 'bg-resource-list-row-selected text-resource-list-row-selected-foreground'
              : 'hover:bg-resource-list-row-hover has-[:focus-visible]:bg-resource-list-row-hover'
          )}>
          <Button
            type="button"
            variant="ghost"
            {...dragProps}
            onClick={() => onSelectBase(base.id)}
            className="flex min-h-0 min-w-0 flex-1 items-center justify-start rounded-md p-0 text-left shadow-none hover:bg-transparent">
            <span className={cn('min-w-0 truncate text-[13px] leading-5', selected && 'font-medium')}>{base.name}</span>
          </Button>
          <KnowledgeRowActionsMenu resourceId={base.id} items={contextMenuItems} />
        </div>
      </CommandContextMenu>

      <ConfirmDialog
        open={isDeleteDialogOpen}
        onOpenChange={setIsDeleteDialogOpen}
        title={t('knowledge.context.delete_confirm_title')}
        description={t('knowledge.context.delete_confirm_description')}
        confirmText={t('common.delete')}
        cancelText={t('common.cancel')}
        destructive
        onConfirm={handleDeleteBase}
      />
    </>
  )
}

export default KnowledgeBaseRow
