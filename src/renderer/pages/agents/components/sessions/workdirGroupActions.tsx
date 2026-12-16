import type { TFunction } from 'i18next'
import { FolderOpen, Pin, PinOff, SquarePen, Trash2 } from 'lucide-react'

import type { ActionMenu } from '@renderer/components/chat/actions/bindMenu'
import {
  type ActionDescriptor,
  projectMenu,
  indexMenuItems,
  type ResolvedAction
} from '@renderer/components/chat/actions/menuPresentation'
import type { ResourceListGroup } from '@renderer/components/chat/resourceList/base'
import { FinderIcon } from '@renderer/components/icons/SvgIcon'
import { isMac, isWin } from '@renderer/utils/platform'

export interface WorkdirGroupActionContext {
  canDelete: boolean
  canRename: boolean
  canPin: boolean
  pinned: boolean
  pinDisabled?: boolean
  onTogglePin: (group: ResourceListGroup) => void | Promise<void>
  deleteDisabled?: boolean
  group: ResourceListGroup
  onDelete: (group: ResourceListGroup) => void | Promise<void>
  onOpen: (workdirPath: string) => void | Promise<void>
  onRename: (group: ResourceListGroup) => void | Promise<void>
  renameDisabled?: boolean
  t: TFunction
  workdirPath: string
}

export type WorkdirGroupAction = ResolvedAction<WorkdirGroupActionContext>

function getFileManagerName(t: TFunction) {
  return isMac
    ? t('agent.session.file_manager.finder')
    : isWin
      ? t('agent.session.file_manager.file_explorer')
      : t('agent.session.file_manager.files')
}

const handlers: Record<string, (context: WorkdirGroupActionContext) => void | Promise<void>> = {
  'workdir-group.open': ({ onOpen, workdirPath }) => onOpen(workdirPath),
  'workdir-group.toggle-pin': ({ group, onTogglePin }) => onTogglePin(group),
  'workdir-group.rename': ({ group, onRename }) => onRename(group),
  'workdir-group.delete': ({ group, onDelete }) => onDelete(group)
}

const items: ActionDescriptor<WorkdirGroupActionContext>[] = [
  {
    id: 'workdir-group.toggle-pin',
    commandId: 'workdir-group.toggle-pin',
    availability: ({ canPin, pinDisabled }) => ({ visible: canPin, enabled: !pinDisabled }),
    label: ({ pinned, t }) => t(pinned ? 'selector.common.unpin' : 'selector.common.pin'),
    icon: ({ pinned }) => (pinned ? <PinOff size={14} /> : <Pin size={14} />),
    group: 'pin',
    order: 15,
    surface: 'menu'
  },
  {
    id: 'workdir-group.open',
    commandId: 'workdir-group.open',
    label: ({ t }) => t('common.open_in', { name: getFileManagerName(t) }),
    icon: () => (isMac ? <FinderIcon className="size-3.5" /> : <FolderOpen size={14} />),
    order: 10,
    surface: 'menu'
  },
  {
    id: 'workdir-group.rename',
    commandId: 'workdir-group.rename',
    availability: ({ canRename, renameDisabled }) => ({ visible: canRename, enabled: !renameDisabled }),
    label: ({ t }) => t('agent.session.workdir.rename.trigger'),
    icon: () => <SquarePen size={14} />,
    order: 20,
    surface: 'menu'
  },
  {
    id: 'workdir-group.delete',
    commandId: 'workdir-group.delete',
    availability: ({ canDelete, deleteDisabled }) => ({ visible: canDelete, enabled: !deleteDisabled }),
    label: ({ t }) => t('agent.session.workdir.delete.trigger'),
    icon: () => <Trash2 size={14} className="lucide-custom text-destructive" />,
    group: 'danger',
    order: 30,
    surface: 'menu',
    danger: true
  }
]

const allowedCommand = indexMenuItems(items)

export function resolveWorkdirGroupActions(context: WorkdirGroupActionContext): WorkdirGroupAction[] {
  return projectMenu(items, context, 'menu')
}

export async function executeWorkdirGroupAction(
  action: WorkdirGroupAction,
  context: WorkdirGroupActionContext
): Promise<boolean> {
  const command = allowedCommand(action.id, context)
  if (!command || !Object.hasOwn(handlers, command)) return false
  await handlers[command](context)
  return true
}

export function workdirGroupMenu(context: WorkdirGroupActionContext): ActionMenu {
  return {
    location: 'workspace.group.context',
    target: { resourceId: context.group.id },
    ids: allowedCommand.commandIds,
    read: () => resolveWorkdirGroupActions(context),
    run: (action) => executeWorkdirGroupAction(action, context)
  }
}
