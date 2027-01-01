import { MoreHorizontal, PencilLine, Plus, Trash2 } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ConfirmDialog } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { CommandContextMenu, type MenuAction, CommandPopupMenu } from '@renderer/components/command'

import BaseNavigatorSectionTrigger from './BaseNavigatorSectionTrigger'
import type { KnowledgeGroupRowProps } from './types'

const KnowledgeGroupRow = ({
  group,
  onRenameGroup,
  onCreateBase,
  onDeleteGroup,
  dragProps
}: KnowledgeGroupRowProps) => {
  const { t } = useTranslation()
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false)
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)

  const handleRenameGroup = useCallback(() => {
    onRenameGroup({ id: group.id, name: group.name })
  }, [group.id, group.name, onRenameGroup])

  const handleRequestDelete = useCallback(() => {
    setIsDeleteDialogOpen(true)
  }, [])

  const handleCreateBase = useCallback(() => {
    onCreateBase(group.id)
  }, [group.id, onCreateBase])

  const handleDeleteGroup = useCallback(async () => {
    await onDeleteGroup(group.id)
  }, [group.id, onDeleteGroup])

  const contextMenuItems = useMemo<MenuAction[]>(
    () => [
      {
        type: 'command',
        id: 'rename',
        label: t('knowledge.context.rename'),
        icon: <PencilLine className="size-3.5" />,
        run: handleRenameGroup
      },
      {
        type: 'command',
        id: 'create-base',
        label: t('knowledge.groups.create_base_here'),
        icon: <Plus className="size-3.5" />,
        run: handleCreateBase
      },
      { type: 'separator' },
      {
        type: 'command',
        id: 'delete',
        label: t('knowledge.groups.delete'),
        icon: <Trash2 className="size-3.5" />,
        destructive: true,
        run: handleRequestDelete
      }
    ],
    [handleCreateBase, handleRenameGroup, handleRequestDelete, t]
  )

  return (
    <>
      <CommandContextMenu
        location="resource.context"
        target={{ resourceId: group.id }}
        contributions={contextMenuItems}>
        <div className="w-full">
          <BaseNavigatorSectionTrigger
            label={group.name}
            dragProps={dragProps}
            actionSlot={
              <CommandPopupMenu
                location="resource.context"
                target={{ resourceId: group.id }}
                contributions={contextMenuItems}
                align="start"
                side="bottom"
                sideOffset={8}
                contentClassName="w-45"
                open={moreMenuOpen}
                onOpenChange={setMoreMenuOpen}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('common.more')}
                  className={cn(
                    'size-6 min-h-6 min-w-6 rounded-md p-0 text-muted-foreground group-focus-within/grp:opacity-100 group-hover/grp:opacity-100 hover:bg-accent hover:text-foreground [&_svg]:size-3.5',
                    moreMenuOpen ? 'opacity-100' : 'opacity-0'
                  )}>
                  <MoreHorizontal />
                </Button>
              </CommandPopupMenu>
            }
          />
        </div>
      </CommandContextMenu>

      <ConfirmDialog
        open={isDeleteDialogOpen}
        onOpenChange={setIsDeleteDialogOpen}
        title={t('knowledge.groups.delete_confirm_title')}
        description={t('knowledge.groups.delete_confirm_description')}
        confirmText={t('common.delete')}
        cancelText={t('common.cancel')}
        destructive
        onConfirm={handleDeleteGroup}
      />
    </>
  )
}

export default KnowledgeGroupRow
