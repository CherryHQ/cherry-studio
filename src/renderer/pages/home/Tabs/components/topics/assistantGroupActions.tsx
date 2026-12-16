import type { TFunction } from 'i18next'
import { Archive, BrushCleaning, Edit3, PinIcon, PinOffIcon, Smile, Tags, Trash2 } from 'lucide-react'

import { createActionRegistry } from '@renderer/components/chat/actions/actionRegistry'
import type { ResolvedAction } from '@renderer/components/chat/actions/actionTypes'
import {
  buildIconTypeActionDescriptors,
  buildResourceEntityIconTypeActionDescriptor,
  buildResourceEntityMenuActionDescriptor,
  RESOURCE_ICON_TYPE_OPTIONS
} from '@renderer/components/chat/resourceList/base'
import SidebarShortcutIcon from '@renderer/components/icons/SidebarShortcutIcon'
import type { AssistantIconType } from '@shared/data/preference/preferenceTypes'

export interface AssistantGroupActionContext {
  assistantId: string
  assistantIconType: AssistantIconType
  deleteAssistantDisabled?: boolean
  deleteTopicsDisabled?: boolean
  disabled?: boolean
  isGroupGrouping: boolean
  onDeleteAssistant: (assistantId: string) => void | Promise<void>
  onDeleteAllTopics: (assistantId: string) => void | Promise<void>
  onPermanentDeleteAssistant?: (assistantId: string) => void | Promise<void>
  permanentDeleteShortcut?: string
  onEdit: (assistantId: string) => void
  onMove?: (assistantId: string) => void
  onSetAssistantIconType: (iconType: AssistantIconType) => void | Promise<void>
  onToggleGrouping: () => void | Promise<void>
  onTogglePin: (assistantId: string) => void | Promise<void>
  onToggleSidebar: (assistantId: string) => void
  pinned: boolean
  sidebarPinned: boolean
  t: TFunction
}

export type AssistantGroupAction = ResolvedAction<AssistantGroupActionContext>

const assistantGroupActionRegistry = createActionRegistry<AssistantGroupActionContext>()

assistantGroupActionRegistry.registerCommand({
  id: 'assistant-group.edit',
  run: ({ assistantId, onEdit }) => {
    onEdit(assistantId)
  }
})

assistantGroupActionRegistry.registerCommand({
  id: 'assistant-group.move-to-group',
  availability: ({ isGroupGrouping, onMove }) => ({ visible: isGroupGrouping && Boolean(onMove) }),
  run: ({ assistantId, onMove }) => onMove?.(assistantId)
})

assistantGroupActionRegistry.registerCommand({
  id: 'assistant-group.toggle-pin',
  availability: ({ disabled }) => ({ enabled: !disabled }),
  run: ({ assistantId, onTogglePin }) => onTogglePin(assistantId)
})

assistantGroupActionRegistry.registerCommand({
  id: 'assistant-group.toggle-sidebar',
  run: ({ assistantId, onToggleSidebar }) => onToggleSidebar(assistantId)
})

assistantGroupActionRegistry.registerCommand({
  id: 'assistant-group.delete-topics',
  availability: ({ deleteTopicsDisabled }) => ({ enabled: !deleteTopicsDisabled }),
  run: ({ assistantId, onDeleteAllTopics }) => onDeleteAllTopics(assistantId)
})

for (const type of RESOURCE_ICON_TYPE_OPTIONS) {
  assistantGroupActionRegistry.registerCommand({
    id: `assistant-group.set-icon-type.${type}`,
    run: ({ onSetAssistantIconType }) => onSetAssistantIconType(type)
  })
}

assistantGroupActionRegistry.registerCommand({
  id: 'assistant-group.toggle-grouping',
  run: ({ onToggleGrouping }) => onToggleGrouping()
})

assistantGroupActionRegistry.registerCommand({
  id: 'assistant-group.archive-assistant',
  availability: ({ deleteAssistantDisabled }) => ({ enabled: !deleteAssistantDisabled }),
  run: ({ assistantId, onDeleteAssistant }) => onDeleteAssistant(assistantId)
})

assistantGroupActionRegistry.registerCommand({
  id: 'assistant-group.delete-assistant-permanently',
  availability: ({ deleteAssistantDisabled, onPermanentDeleteAssistant }) => ({
    visible: Boolean(onPermanentDeleteAssistant),
    enabled: !deleteAssistantDisabled
  }),
  run: ({ assistantId, onPermanentDeleteAssistant }) => onPermanentDeleteAssistant?.(assistantId)
})

assistantGroupActionRegistry.registerAction(
  buildResourceEntityMenuActionDescriptor({
    id: 'assistant-group.edit',
    commandId: 'assistant-group.edit',
    label: ({ t }) => t('assistants.edit.title'),
    icon: () => <Edit3 size={14} />,
    order: 10
  })
)

assistantGroupActionRegistry.registerAction(
  buildResourceEntityMenuActionDescriptor({
    id: 'assistant-group.move-to-group',
    commandId: 'assistant-group.move-to-group',
    label: ({ t }) => t('chat.list.custom_groups.move_to'),
    order: 15
  })
)

assistantGroupActionRegistry.registerAction(
  buildResourceEntityMenuActionDescriptor({
    id: 'assistant-group.toggle-pin',
    commandId: 'assistant-group.toggle-pin',
    label: ({ pinned, t }) => (pinned ? t('assistants.unpin.title') : t('assistants.pin.title')),
    icon: ({ pinned }) => (pinned ? <PinOffIcon size={14} /> : <PinIcon size={14} />),
    order: 20
  })
)

assistantGroupActionRegistry.registerAction(
  buildResourceEntityMenuActionDescriptor({
    id: 'assistant-group.toggle-sidebar',
    commandId: 'assistant-group.toggle-sidebar',
    label: ({ sidebarPinned, t }) =>
      sidebarPinned ? t('launchpad.unpin_from_sidebar') : t('launchpad.pin_to_sidebar'),
    icon: ({ sidebarPinned }) => <SidebarShortcutIcon size={14} pinned={sidebarPinned} />,
    order: 22
  })
)

assistantGroupActionRegistry.registerAction(
  buildResourceEntityMenuActionDescriptor({
    id: 'assistant-group.delete-topics',
    commandId: 'assistant-group.delete-topics',
    label: ({ t }) => t('assistants.clear.menu_title'),
    icon: () => <BrushCleaning size={14} />,
    order: 25
  })
)

assistantGroupActionRegistry.registerAction(
  buildResourceEntityIconTypeActionDescriptor({
    id: 'assistant-group.icon-type',
    label: ({ t }) => t('assistants.icon.type'),
    icon: () => <Smile size={14} />,
    order: 30,
    children: buildIconTypeActionDescriptors<AssistantGroupActionContext>('assistant-group.set-icon-type')
  })
)

assistantGroupActionRegistry.registerAction(
  buildResourceEntityMenuActionDescriptor({
    id: 'assistant-group.toggle-grouping',
    commandId: 'assistant-group.toggle-grouping',
    label: ({ isGroupGrouping, t }) =>
      isGroupGrouping ? t('assistants.groups.ungroup') : t('assistants.groups.group_by'),
    icon: () => <Tags size={14} />,
    order: 35
  })
)

assistantGroupActionRegistry.registerAction(
  buildResourceEntityMenuActionDescriptor({
    id: 'assistant-group.archive-assistant',
    commandId: 'assistant-group.archive-assistant',
    label: ({ t }) => t('common.archive'),
    icon: () => <Archive size={14} />,
    group: 'danger',
    order: 40
  })
)

assistantGroupActionRegistry.registerAction(
  buildResourceEntityMenuActionDescriptor({
    id: 'assistant-group.delete-assistant-permanently',
    commandId: 'assistant-group.delete-assistant-permanently',
    label: ({ t }) => t('common.delete_permanently'),
    icon: () => <Trash2 size={14} />,
    group: 'danger',
    order: 50,
    danger: true,
    shortcut: ({ permanentDeleteShortcut }) => permanentDeleteShortcut ?? '',
    availability: ({ onPermanentDeleteAssistant }) => ({ visible: Boolean(onPermanentDeleteAssistant) })
  })
)

export function resolveAssistantGroupActions(context: AssistantGroupActionContext): AssistantGroupAction[] {
  return assistantGroupActionRegistry.resolve(context, 'menu')
}

export async function executeAssistantGroupAction(
  action: AssistantGroupAction,
  context: AssistantGroupActionContext
): Promise<boolean> {
  return assistantGroupActionRegistry.execute(action.id, context)
}
