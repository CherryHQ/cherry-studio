import { Archive, ExternalLink, MoreHorizontal, Trash2 } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { type MenuAction, CommandPopupMenu } from '@renderer/components/command'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import type { ResourceItem } from '@renderer/types/resourceCatalog'
import { isProtectedBuiltinAgentRole } from '@shared/ai/builtinAgent'
import { isPluginManagedSkill } from '@shared/utils/pluginClassification'

interface ResourceCardMenuProps {
  resource: ResourceItem
  onClose?: () => void
  onDelete: (r: ResourceItem) => void
  onManagePlugin?: (pluginId?: string) => void
  triggerClassName?: string
}

function useResourceCardMenuItems({
  resource,
  onClose,
  onDelete,
  onManagePlugin
}: Omit<ResourceCardMenuProps, 'triggerClassName'>): readonly MenuAction[] {
  const { t } = useTranslation()
  const extensionsCtx = useOptionalExtensionsContext()

  return useMemo(() => {
    const items: MenuAction[] = []
    const isAgent = resource.type === 'agent'
    const standaloneWrapperIds = extensionsCtx?.standaloneSkillWrapperIds
    const isPluginSkill =
      resource.type === 'skill' &&
      isPluginManagedSkill(resource.raw, standaloneWrapperIds ? { standaloneWrapperIds } : undefined)
    const protectedAgent = isAgent && isProtectedBuiltinAgentRole(resource.raw.configuration?.builtin_role)
    if (isAgent) {
      items.push({
        type: 'command',
        id: 'archive',
        label: t(protectedAgent ? 'agent.session.agent.delete.trigger' : 'common.archive'),
        icon: <Archive size={14} />,
        run: () => {
          onDelete(resource)
          onClose?.()
        }
      })
    } else if (isPluginSkill) {
      items.push({
        type: 'command',
        id: 'manage-plugin',
        label: t('settings.skills.manageInPlugins'),
        icon: <ExternalLink size={14} />,
        run: () => {
          onManagePlugin?.(resource.raw.sourcePluginId ?? undefined)
          onClose?.()
        }
      })
    } else {
      items.push({
        type: 'command',
        id: 'delete',
        label: resource.type === 'skill' ? t('library.action.uninstall') : t('common.delete'),
        icon: <Trash2 size={14} />,
        destructive: true,
        run: () => {
          onDelete(resource)
          onClose?.()
        }
      })
    }

    return items
  }, [extensionsCtx?.standaloneSkillWrapperIds, onClose, onDelete, onManagePlugin, resource, t])
}

export function ResourceCardMenu({ triggerClassName, ...props }: ResourceCardMenuProps) {
  const { t } = useTranslation()
  const menuItems = useResourceCardMenuItems(props)

  return (
    <CommandPopupMenu
      location="resource.context"
      target={{ resourceId: props.resource.id }}
      contributions={menuItems}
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
