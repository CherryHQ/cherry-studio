import { Archive, MoreHorizontal, Trash2 } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { type CommandContextMenuExtraItem, CommandPopupMenu } from '@renderer/components/command'
import type { ResourceItem } from '@renderer/types/resourceCatalog'
import { isProtectedBuiltinAgentRole } from '@shared/ai/builtinAgent'

interface ResourceCardMenuProps {
  resource: ResourceItem
  onClose?: () => void
  onDelete: (r: ResourceItem) => void
  triggerClassName?: string
}

function useResourceCardMenuItems({
  resource,
  onClose,
  onDelete
}: Omit<ResourceCardMenuProps, 'triggerClassName'>): readonly CommandContextMenuExtraItem[] {
  const { t } = useTranslation()

  return useMemo(() => {
    const items: CommandContextMenuExtraItem[] = []
    const isAgent = resource.type === 'agent'
    const protectedAgent = isAgent && isProtectedBuiltinAgentRole(resource.raw.configuration?.builtin_role)
    if (isAgent) {
      items.push({
        type: 'item',
        id: 'archive',
        label: t(protectedAgent ? 'agent.session.agent.delete.trigger' : 'common.archive'),
        icon: <Archive size={14} />,
        onSelect: () => {
          onDelete(resource)
          onClose?.()
        }
      })
    } else {
      items.push({
        type: 'item',
        id: 'delete',
        label: resource.type === 'skill' ? t('library.action.uninstall') : t('common.delete'),
        icon: <Trash2 size={14} />,
        destructive: true,
        onSelect: () => {
          onDelete(resource)
          onClose?.()
        }
      })
    }

    return items
  }, [onClose, onDelete, resource, t])
}

export function ResourceCardMenu({ triggerClassName, ...props }: ResourceCardMenuProps) {
  const { t } = useTranslation()
  const menuItems = useResourceCardMenuItems(props)

  return (
    <CommandPopupMenu
      location="webcontents.context"
      extraItems={menuItems}
      align="end"
      side="bottom"
      sideOffset={6}
      presentationMode="cherry"
      contentClassName="min-w-32">
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t('common.more')}
        onClick={(e) => e.stopPropagation()}
        className={triggerClassName}>
        <MoreHorizontal size={12} />
      </Button>
    </CommandPopupMenu>
  )
}
