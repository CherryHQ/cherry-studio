import type { TFunction } from 'i18next'
import { MoreHorizontal, PencilLine, Trash2 } from 'lucide-react'

import { type ActionMenu, useActionMenu } from '@renderer/components/chat/actions/bindMenu'
import { ResourceList } from '@renderer/components/chat/resourceList/base'
import { CommandPopupMenu } from '@renderer/components/command'

export type CustomGroupMenuTarget = {
  id: string
  name: string
}

const commandIds = ['custom-group.rename', 'custom-group.delete']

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
}): ActionMenu {
  return {
    location: 'resource.context',
    target: { resourceId: group.id },
    ids: commandIds,
    read: () => [
      {
        id: 'custom-group.rename',
        label: t('chat.list.custom_groups.rename'),
        icon: <PencilLine size={14} />,
        availability: { visible: true, enabled: true },
        danger: false,
        children: []
      },
      {
        id: 'custom-group.delete',
        label: t('chat.list.custom_groups.delete'),
        icon: <Trash2 size={14} />,
        group: 'danger',
        danger: true,
        availability: { visible: true, enabled: true },
        children: []
      }
    ],
    run: ({ id }) => (id === 'custom-group.rename' ? onRename(group) : onDelete(group))
  }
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
  const binding = useActionMenu(buildCustomGroupMenuItems({ group, onRename, onDelete, t }))

  return (
    <CommandPopupMenu {...binding} align="end" side="bottom">
      <ResourceList.GroupHeaderActionButton
        type="button"
        aria-label={t('common.more')}
        onClick={(event) => event.stopPropagation()}>
        <MoreHorizontal className="block" />
      </ResourceList.GroupHeaderActionButton>
    </CommandPopupMenu>
  )
}
