import type { TFunction } from 'i18next'
import { Archive, BrushCleaning, Edit3, PinIcon, PinOffIcon, Smile, Tags, Trash2 } from 'lucide-react'

import type { ActionMenu } from '@renderer/components/chat/actions/bindMenu'
import {
  type ActionDescriptor,
  projectMenu,
  indexMenuItems,
  type ResolvedAction
} from '@renderer/components/chat/actions/menuPresentation'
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
  onSetAssistantIconType: (iconType: AssistantIconType) => void | Promise<void>
  onToggleGrouping: () => void | Promise<void>
  onTogglePin: (assistantId: string) => void | Promise<void>
  onToggleSidebar?: (assistantId: string) => void
  pinned: boolean
  sidebarPinned: boolean
  t: TFunction
}

export type AssistantGroupAction = ResolvedAction<AssistantGroupActionContext>

const handlers: Record<string, (context: AssistantGroupActionContext) => void | Promise<void>> = {
  ...Object.fromEntries(
    RESOURCE_ICON_TYPE_OPTIONS.map((type) => [
      `assistant-group.set-icon-type.${type}`,
      ({ onSetAssistantIconType }: AssistantGroupActionContext) => onSetAssistantIconType(type)
    ])
  ),
  'assistant-group.edit': ({ assistantId, onEdit }) => {
    onEdit(assistantId)
  },
  'assistant-group.toggle-pin': ({ assistantId, onTogglePin }) => onTogglePin(assistantId),
  'assistant-group.toggle-sidebar': ({ assistantId, onToggleSidebar }) => onToggleSidebar?.(assistantId),
  'assistant-group.delete-topics': ({ assistantId, onDeleteAllTopics }) => onDeleteAllTopics(assistantId),
  'assistant-group.toggle-grouping': ({ onToggleGrouping }) => onToggleGrouping(),
  'assistant-group.archive-assistant': ({ assistantId, onDeleteAssistant }) => onDeleteAssistant(assistantId),
  'assistant-group.delete-assistant-permanently': ({ assistantId, onPermanentDeleteAssistant }) =>
    onPermanentDeleteAssistant?.(assistantId)
}

const items: ActionDescriptor<AssistantGroupActionContext>[] = [
  buildResourceEntityMenuActionDescriptor({
    id: 'assistant-group.edit',
    commandId: 'assistant-group.edit',
    label: ({ t }) => t('assistants.edit.title'),
    icon: () => <Edit3 size={14} />,
    order: 10
  }),

  buildResourceEntityMenuActionDescriptor({
    id: 'assistant-group.toggle-pin',
    commandId: 'assistant-group.toggle-pin',
    availability: ({ disabled }) => ({ enabled: !disabled }),
    label: ({ pinned, t }) => (pinned ? t('assistants.unpin.title') : t('assistants.pin.title')),
    icon: ({ pinned }) => (pinned ? <PinOffIcon size={14} /> : <PinIcon size={14} />),
    order: 20
  }),

  buildResourceEntityMenuActionDescriptor({
    id: 'assistant-group.toggle-sidebar',
    commandId: 'assistant-group.toggle-sidebar',
    label: ({ sidebarPinned, t }) =>
      sidebarPinned ? t('launchpad.unpin_from_sidebar') : t('launchpad.pin_to_sidebar'),
    icon: ({ sidebarPinned }) => <SidebarShortcutIcon size={14} pinned={sidebarPinned} />,
    order: 22
  }),

  buildResourceEntityMenuActionDescriptor({
    id: 'assistant-group.delete-topics',
    commandId: 'assistant-group.delete-topics',
    availability: ({ deleteTopicsDisabled }) => ({ enabled: !deleteTopicsDisabled }),
    label: ({ t }) => t('assistants.clear.menu_title'),
    icon: () => <BrushCleaning size={14} />,
    order: 25
  }),

  buildResourceEntityIconTypeActionDescriptor({
    id: 'assistant-group.icon-type',
    label: ({ t }) => t('assistants.icon.type'),
    icon: () => <Smile size={14} />,
    order: 30,
    children: buildIconTypeActionDescriptors<AssistantGroupActionContext>('assistant-group.set-icon-type')
  }),

  buildResourceEntityMenuActionDescriptor({
    id: 'assistant-group.toggle-grouping',
    commandId: 'assistant-group.toggle-grouping',
    label: ({ isGroupGrouping, t }) =>
      isGroupGrouping ? t('assistants.groups.ungroup') : t('assistants.groups.group_by'),
    icon: () => <Tags size={14} />,
    order: 35
  }),

  buildResourceEntityMenuActionDescriptor({
    id: 'assistant-group.archive-assistant',
    commandId: 'assistant-group.archive-assistant',
    availability: ({ deleteAssistantDisabled }) => ({ enabled: !deleteAssistantDisabled }),
    label: ({ t }) => t('common.archive'),
    icon: () => <Archive size={14} />,
    group: 'danger',
    order: 40
  }),

  buildResourceEntityMenuActionDescriptor({
    id: 'assistant-group.delete-assistant-permanently',
    commandId: 'assistant-group.delete-assistant-permanently',
    availability: ({ deleteAssistantDisabled, onPermanentDeleteAssistant }) => ({
      visible: Boolean(onPermanentDeleteAssistant),
      enabled: !deleteAssistantDisabled
    }),
    label: ({ t }) => t('common.delete_permanently'),
    icon: () => <Trash2 size={14} />,
    group: 'danger',
    order: 50,
    danger: true,
    shortcut: ({ permanentDeleteShortcut }) => permanentDeleteShortcut ?? ''
  })
]

const allowedCommand = indexMenuItems(items)

export function resolveAssistantGroupActions(context: AssistantGroupActionContext): AssistantGroupAction[] {
  return projectMenu(items, context, 'menu')
}

export async function executeAssistantGroupAction(
  action: AssistantGroupAction,
  context: AssistantGroupActionContext
): Promise<boolean> {
  const command = allowedCommand(action.id, context)
  if (!command || !Object.hasOwn(handlers, command)) return false
  await handlers[command](context)
  return true
}

export function assistantGroupMenu(context: AssistantGroupActionContext): ActionMenu {
  return {
    location: 'assistant.group.context',
    target: { assistantId: context.assistantId },
    ids: allowedCommand.commandIds,
    read: () => resolveAssistantGroupActions(context),
    run: (action) => executeAssistantGroupAction(action, context)
  }
}
