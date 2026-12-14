import type { TFunction } from 'i18next'
import { MoreHorizontal, PencilLine, Trash2 } from 'lucide-react'
import { useCallback } from 'react'

import { ResourceList } from '@renderer/components/chat/resourceList/base'
import { type CommandContextMenuExtraItem, CommandPopupMenu } from '@renderer/components/command'

export type CustomGroupMenuTarget = {
  id: string
  name: string
}

export function buildCustomGroupMenuItems({
  group,
  onDelete,
  onRename,
  t
}: {
  group: CustomGroupMenuTarget
  onDelete: (group: CustomGroupMenuTarget) => void | Promise<void>
  onRename: (group: CustomGroupMenuTarget) => void
  t: TFunction
}): CommandContextMenuExtraItem[] {
  return [
    {
      type: 'item',
      id: 'custom-group.rename',
      label: t('chat.list.custom_groups.rename'),
      icon: <PencilLine size={14} />,
      onSelect: () => onRename(group)
    },
    { type: 'separator' },
    {
      type: 'item',
      id: 'custom-group.delete',
      label: t('chat.list.custom_groups.delete'),
      icon: <Trash2 size={14} />,
      destructive: true,
      onSelect: () => {
        void onDelete(group)
      }
    }
  ]
}

export function CustomGroupHeaderMoreMenu({
  group,
  onDelete,
  onRename,
  t
}: {
  group: CustomGroupMenuTarget
  onDelete: (group: CustomGroupMenuTarget) => void | Promise<void>
  onRename: (group: CustomGroupMenuTarget) => void
  t: TFunction
}) {
  const getExtraItems = useCallback(
    () => buildCustomGroupMenuItems({ group, onDelete, onRename, t }),
    [group, onDelete, onRename, t]
  )

  return (
    <CommandPopupMenu location="webcontents.context" getExtraItems={getExtraItems} align="end" side="bottom">
      <ResourceList.GroupHeaderActionButton
        type="button"
        aria-label={t('common.more')}
        onClick={(event) => event.stopPropagation()}>
        <MoreHorizontal className="block" />
      </ResourceList.GroupHeaderActionButton>
    </CommandPopupMenu>
  )
}
