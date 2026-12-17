import type { TFunction } from 'i18next'
import { Archive, Pin, PinOff, Plug, Smile, SquarePen, Trash2 } from 'lucide-react'

import type { ActionMenu } from '@renderer/components/chat/actions/bindMenu'
import {
  type ActionDescriptor,
  projectMenu,
  indexMenuItems,
  type ResolvedAction
} from '@renderer/components/chat/actions/menuPresentation'
import {
  buildIconTypeActionDescriptors,
  buildResourceEntityMenuActionDescriptor,
  RESOURCE_ICON_TYPE_OPTIONS
} from '@renderer/components/chat/resourceList/base'
import SidebarShortcutIcon from '@renderer/components/icons/SidebarShortcutIcon'
import type { AssistantIconType } from '@shared/data/preference/preferenceTypes'

export interface AgentGroupActionContext {
  agentId: string
  isLocalAgent: boolean
  assistantIconType: AssistantIconType
  deleteSessionsOnly?: boolean
  deleteAgentDisabled?: boolean
  onEdit: (agentId: string) => void
  onConnectIm: (agentId: string) => void
  onArchiveSessions: (agentId: string) => void | Promise<void>
  onDeleteAgent: (agentId: string) => void | Promise<void>
  onPermanentDeleteAgent?: (agentId: string) => void | Promise<void>
  permanentDeleteShortcut?: string
  onSetAgentIconType: (iconType: AssistantIconType) => void | Promise<void>
  onTogglePin: (agentId: string) => void | Promise<void>
  onToggleSidebar: (agentId: string) => void
  pinDisabled?: boolean
  pinned: boolean
  sidebarPinned: boolean
  t: TFunction
}

export type AgentGroupAction = ResolvedAction<AgentGroupActionContext>

const handlers: Record<string, (context: AgentGroupActionContext) => void | Promise<void>> = {
  ...Object.fromEntries(
    RESOURCE_ICON_TYPE_OPTIONS.map((type) => [
      `agent-group.set-icon-type.${type}`,
      ({ onSetAgentIconType }: AgentGroupActionContext) => onSetAgentIconType(type)
    ])
  ),
  'agent-group.edit': ({ agentId, onEdit }) => {
    onEdit(agentId)
  },
  'agent-group.connect-im': ({ agentId, onConnectIm }) => onConnectIm(agentId),
  'agent-group.toggle-pin': ({ agentId, onTogglePin }) => onTogglePin(agentId),
  'agent-group.toggle-sidebar': ({ agentId, onToggleSidebar }) => onToggleSidebar(agentId),
  'agent-group.archive-sessions': ({ agentId, onArchiveSessions }) => onArchiveSessions(agentId),
  'agent-group.archive-agent': ({ agentId, onDeleteAgent }) => onDeleteAgent(agentId),
  'agent-group.delete-agent-permanently': ({ agentId, onPermanentDeleteAgent }) => onPermanentDeleteAgent?.(agentId)
}

const items: ActionDescriptor<AgentGroupActionContext>[] = [
  buildResourceEntityMenuActionDescriptor({
    id: 'agent-group.edit',
    commandId: 'agent-group.edit',
    label: ({ t }) => t('agent.edit.title'),
    icon: () => <SquarePen size={14} />,
    order: 10
  }),

  buildResourceEntityMenuActionDescriptor({
    id: 'agent-group.connect-im',
    commandId: 'agent-group.connect-im',
    label: ({ t }) => t('agent.channels.connectIm'),
    icon: () => <Plug size={14} />,
    order: 15
  }),

  buildResourceEntityMenuActionDescriptor({
    id: 'agent-group.toggle-pin',
    commandId: 'agent-group.toggle-pin',
    availability: ({ pinDisabled }) => ({ enabled: !pinDisabled }),
    label: ({ pinned, t }) => (pinned ? t('agent.unpin.title') : t('agent.pin.title')),
    icon: ({ pinned }) => (pinned ? <PinOff size={14} /> : <Pin size={14} />),
    group: 'pin',
    order: 20
  }),

  buildResourceEntityMenuActionDescriptor({
    id: 'agent-group.toggle-sidebar',
    commandId: 'agent-group.toggle-sidebar',
    label: ({ sidebarPinned, t }) =>
      sidebarPinned ? t('launchpad.unpin_from_sidebar') : t('launchpad.pin_to_sidebar'),
    icon: ({ sidebarPinned }) => <SidebarShortcutIcon size={14} pinned={sidebarPinned} />,
    order: 22
  }),

  buildResourceEntityMenuActionDescriptor<AgentGroupActionContext>({
    id: 'agent-group.icon-type',
    label: ({ t }) => t('agent.icon.type'),
    icon: () => <Smile size={14} />,
    order: 30,
    availability: ({ isLocalAgent }) => ({ visible: !isLocalAgent }),
    children: buildIconTypeActionDescriptors<AgentGroupActionContext>('agent-group.set-icon-type')
  }),

  buildResourceEntityMenuActionDescriptor({
    id: 'agent-group.archive-sessions',
    commandId: 'agent-group.archive-sessions',
    availability: ({ deleteAgentDisabled }) => ({ enabled: !deleteAgentDisabled }),
    label: ({ t }) => t('agent.session.archive.trigger'),
    icon: () => <Archive size={14} />,
    group: 'danger',
    order: 35
  }),

  buildResourceEntityMenuActionDescriptor({
    id: 'agent-group.archive-agent',
    commandId: 'agent-group.archive-agent',
    availability: ({ deleteAgentDisabled, deleteSessionsOnly }) => ({
      visible: !deleteSessionsOnly,
      enabled: !deleteAgentDisabled
    }),
    label: ({ t }) => t('common.archive'),
    icon: () => <Archive size={14} />,
    group: 'danger',
    order: 40
  }),

  buildResourceEntityMenuActionDescriptor({
    id: 'agent-group.delete-agent-permanently',
    commandId: 'agent-group.delete-agent-permanently',
    availability: ({ deleteAgentDisabled, onPermanentDeleteAgent }) => ({
      visible: Boolean(onPermanentDeleteAgent),
      enabled: !deleteAgentDisabled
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

export function resolveAgentGroupActions(context: AgentGroupActionContext): AgentGroupAction[] {
  return projectMenu(items, context, 'menu')
}

export async function executeAgentGroupAction(
  action: AgentGroupAction,
  context: AgentGroupActionContext
): Promise<boolean> {
  const command = allowedCommand(action.id, context)
  if (!command || !Object.hasOwn(handlers, command)) return false
  await handlers[command](context)
  return true
}

export function agentGroupMenu(context: AgentGroupActionContext): ActionMenu {
  return {
    location: 'agent.group.context',
    target: { agentId: context.agentId },
    ids: allowedCommand.commandIds,
    read: () => resolveAgentGroupActions(context),
    run: (action) => executeAgentGroupAction(action, context)
  }
}
