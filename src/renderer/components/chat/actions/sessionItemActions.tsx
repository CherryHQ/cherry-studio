import type { TFunction } from 'i18next'
import {
  Archive,
  Check,
  CheckCircle2,
  Copy,
  Database,
  ExternalLink,
  FileText,
  Folder,
  Hash,
  Image,
  Layers,
  NotebookPen,
  PanelLeft,
  PinIcon,
  PinOffIcon,
  Plus,
  RotateCcw,
  Sparkles,
  Trash,
  Type,
  UploadIcon
} from 'lucide-react'

import {
  type ActionDescriptor,
  projectMenu,
  indexMenuItems,
  type ResolvedAction
} from '@renderer/components/chat/actions/menuPresentation'
import EditIcon from '@renderer/components/icons/EditIcon'
import SidebarShortcutIcon from '@renderer/components/icons/SidebarShortcutIcon'
import { OpenInNewWindowIcon } from '@renderer/components/icons/WindowIcons'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { TopicTabPosition } from '@shared/data/preference/preferenceTypes'

export type SessionExportMenuOptions = Record<
  | 'docx'
  | 'image'
  | 'joplin'
  | 'markdown'
  | 'markdown_reason'
  | 'markdown_full'
  | 'notion'
  | 'obsidian'
  | 'plain_text'
  | 'siyuan'
  | 'yuque',
  boolean
>

export interface SessionCustomGroupTarget {
  id: string
  name: string
}

export interface SessionItemMenuActions {
  exportMenuOptions: SessionExportMenuOptions
  supported: ReadonlySet<string>
  execute: (command: string, session: AgentSessionEntity) => void | Promise<void>
}

export interface SessionActionContext {
  hasWorkspacePath?: boolean
  supported?: ReadonlySet<string>
  currentGroupId?: string | null
  customGroupTargets?: readonly SessionCustomGroupTarget[]
  exportMenuOptions?: Partial<SessionExportMenuOptions>
  isDeleting?: boolean
  isBusy?: boolean
  completed?: boolean
  pinned?: boolean
  t: TFunction
  panePosition?: TopicTabPosition
  permanentDeleteShortcut?: string
  isRenaming?: boolean
  sidebarPinned?: boolean
  canCreateCustomGroup?: boolean
  canDeletePermanently?: boolean
  canMoveToCustomGroup?: boolean
  canOpenInNewTab?: boolean
  canOpenInNewWindow?: boolean
  canSetPanePosition?: boolean
  canToggleDone?: boolean
  canTogglePin?: boolean
  canToggleSidebar?: boolean
}

const SESSION_MOVE_TO_GROUP_ACTION_PREFIX = 'session.move-to-custom-group.'
const SESSION_MOVE_TO_GROUP_REMOVE_ID = 'session.move-to-group.remove'
const SESSION_MOVE_TO_GROUP_CREATE_ID = 'session.move-to-group.create'

function buildSessionMoveToGroupActionId(groupId: string) {
  return `${SESSION_MOVE_TO_GROUP_ACTION_PREFIX}${encodeURIComponent(groupId)}`
}

function getSessionMoveToGroupTargetId(actionId: string) {
  if (!actionId.startsWith(SESSION_MOVE_TO_GROUP_ACTION_PREFIX)) return undefined

  try {
    return decodeURIComponent(actionId.slice(SESSION_MOVE_TO_GROUP_ACTION_PREFIX.length))
  } catch {
    return undefined
  }
}

const items: ActionDescriptor<SessionActionContext>[] = [
  {
    id: 'session.rename-menu',
    availability: ({ isRenaming }) => ({ enabled: !isRenaming }),
    label: ({ t }) => t('common.rename'),
    icon: () => <EditIcon size={14} />,
    group: 'edit',
    order: 10,
    surface: 'menu',
    collapseSingle: true,
    children: [
      {
        id: 'session.rename',
        commandId: 'session.rename',
        availability: ({ isRenaming }) => ({ enabled: !isRenaming }),
        label: ({ t }) => t('agent.session.edit.title'),
        icon: () => <EditIcon size={14} />,
        order: 10,
        surface: 'menu'
      },
      {
        id: 'session.auto-rename',
        commandId: 'session.auto-rename',
        availability: ({ isRenaming, supported }) => ({
          visible: supported?.has('session.auto-rename') === true,
          enabled: supported?.has('session.auto-rename') === true && !isRenaming
        }),
        label: ({ t }) => t('agent.session.auto_rename'),
        icon: () => <Sparkles size={14} />,
        order: 20,
        surface: 'menu'
      }
    ]
  },
  {
    id: 'session.pin-menu',
    label: ({ t }) => t('common.pin'),
    icon: () => <PinIcon size={14} />,
    group: 'organize',
    order: 30,
    surface: 'menu',
    collapseSingle: true,
    children: [
      {
        id: 'session.toggle-pin',
        commandId: 'session.toggle-pin',
        availability: ({ canTogglePin }) => ({ visible: !!canTogglePin, enabled: !!canTogglePin }),
        label: ({ pinned, t }) => (pinned ? t('agent.session.unpin.title') : t('agent.session.pin.title')),
        icon: ({ pinned }) => (pinned ? <PinOffIcon size={14} /> : <PinIcon size={14} />),
        order: 10,
        surface: 'menu'
      },
      {
        id: 'session.toggle-sidebar',
        commandId: 'session.toggle-sidebar',
        availability: ({ canToggleSidebar }) => ({ visible: !!canToggleSidebar, enabled: !!canToggleSidebar }),
        label: ({ sidebarPinned, t }) =>
          sidebarPinned ? t('launchpad.unpin_from_sidebar') : t('launchpad.pin_to_sidebar'),
        icon: ({ sidebarPinned }) => <SidebarShortcutIcon pinned={sidebarPinned} size={14} />,
        order: 20,
        surface: 'menu'
      }
    ]
  },
  {
    id: 'session.toggle-done',
    commandId: 'session.toggle-done',
    availability: ({ canToggleDone, isBusy, isDeleting }) => ({
      visible: !!canToggleDone,
      enabled: !!canToggleDone && !isBusy && !isDeleting
    }),
    label: ({ completed, t }) => (completed ? t('agent.session.mark_active') : t('agent.session.mark_done')),
    icon: ({ completed }) => (completed ? <RotateCcw size={14} /> : <CheckCircle2 size={14} />),
    group: 'organize',
    order: 31,
    surface: 'menu'
  },
  {
    id: 'session.move-to-group',
    label: ({ t }) => t('chat.list.custom_groups.move_to'),
    icon: () => <Layers size={14} />,
    group: 'organize',
    order: 33,
    surface: 'menu',
    availability: ({ customGroupTargets, canCreateCustomGroup, canMoveToCustomGroup }) => ({
      visible: !!canMoveToCustomGroup && ((customGroupTargets?.length ?? 0) > 0 || !!canCreateCustomGroup)
    }),
    children: ({ currentGroupId, customGroupTargets = [], canCreateCustomGroup }) => [
      ...customGroupTargets.map((target, index) => ({
        id: buildSessionMoveToGroupActionId(target.id),
        commandId: 'session.move-to-group',
        label: target.name,
        icon: currentGroupId === target.id ? <Check size={14} /> : undefined,
        order: index,
        surface: 'menu' as const,
        availability: () => ({
          visible: true,
          enabled: currentGroupId !== target.id
        })
      })),
      ...(currentGroupId
        ? [
            {
              id: SESSION_MOVE_TO_GROUP_REMOVE_ID,
              label: ({ t }: SessionActionContext) => t('chat.list.custom_groups.remove_from_group'),
              group: 'manage',
              order: 1000,
              surface: 'menu' as const
            }
          ]
        : []),
      ...(canCreateCustomGroup
        ? [
            {
              id: SESSION_MOVE_TO_GROUP_CREATE_ID,
              label: ({ t }: SessionActionContext) => t('common.group.create'),
              icon: () => <Plus size={14} />,
              group: 'create',
              order: 1001,
              surface: 'menu' as const
            }
          ]
        : [])
    ]
  },
  {
    id: 'session.position',
    label: ({ t }) => t('settings.agent.position.label'),
    icon: () => <PanelLeft size={14} />,
    group: 'organize',
    order: 34,
    surface: 'menu',
    availability: ({ canSetPanePosition, panePosition }) => ({ visible: !!canSetPanePosition && !!panePosition }),
    children: [
      {
        id: 'session.position-left',
        commandId: 'session.position-left',
        availability: ({ canSetPanePosition, panePosition }) => ({
          visible: !!canSetPanePosition && !!panePosition,
          enabled: !!canSetPanePosition && panePosition !== 'left'
        }),
        label: ({ t }) => t('settings.agent.position.left'),
        order: 10,
        surface: 'menu'
      },
      {
        id: 'session.position-right',
        commandId: 'session.position-right',
        availability: ({ canSetPanePosition, panePosition }) => ({
          visible: !!canSetPanePosition && !!panePosition,
          enabled: !!canSetPanePosition && panePosition !== 'right'
        }),
        label: ({ t }) => t('settings.agent.position.right'),
        order: 20,
        surface: 'menu'
      }
    ]
  },
  {
    id: 'session.open',
    label: ({ t }) => t('common.open_in_menu'),
    icon: () => <ExternalLink size={14} />,
    group: 'share',
    order: 50,
    surface: 'menu',
    collapseSingle: true,
    children: [
      {
        id: 'session.open-in-new-tab',
        commandId: 'session.open-in-new-tab',
        availability: ({ canOpenInNewTab }) => ({
          visible: !!canOpenInNewTab
        }),
        label: ({ t }) => t('common.open_in_new_tab'),
        icon: () => <ExternalLink size={14} />,
        order: 10,
        surface: 'menu'
      },
      {
        id: 'session.open-in-new-window',
        commandId: 'session.open-in-new-window',
        availability: ({ canOpenInNewWindow }) => ({
          visible: !!canOpenInNewWindow
        }),
        label: ({ t }) => t('tab.open_in_new_window'),
        icon: () => <OpenInNewWindowIcon size={14} />,
        order: 20,
        surface: 'menu'
      }
    ]
  },
  {
    id: 'session.export',
    label: ({ t }) => t('chat.topics.export.title'),
    icon: () => <UploadIcon size={14} />,
    group: 'share',
    order: 60,
    surface: 'menu',
    children: [
      {
        id: 'session.save-notes',
        commandId: 'session.save-notes',
        availability: ({ supported }) => ({
          visible: supported?.has('session.save-notes') === true
        }),
        label: ({ t }) => t('notes.save'),
        icon: () => <NotebookPen size={14} />,
        group: 'internal',
        order: 10,
        surface: 'menu'
      },
      {
        id: 'session.save-knowledge',
        commandId: 'session.save-knowledge',
        availability: ({ supported }) => ({
          visible: supported?.has('session.save-knowledge') === true
        }),
        label: ({ t }) => t('chat.save.topic.knowledge.menu_title'),
        icon: () => <Database size={14} />,
        group: 'internal',
        order: 20,
        surface: 'menu'
      },
      {
        id: 'session.export.image',
        commandId: 'session.export.image',
        availability: ({ exportMenuOptions, supported }) => ({
          visible: !!exportMenuOptions?.image && supported?.has('session.export.image') === true
        }),
        label: ({ t }) => t('chat.topics.export.image'),
        group: 'file',
        order: 30,
        surface: 'menu'
      },
      {
        id: 'session.export.markdown',
        commandId: 'session.export.markdown',
        availability: ({ exportMenuOptions, supported }) => ({
          visible: !!exportMenuOptions?.markdown && supported?.has('session.export.markdown') === true
        }),
        label: ({ t }) => t('chat.topics.export.md.label'),
        group: 'file',
        order: 40,
        surface: 'menu'
      },
      {
        id: 'session.export.markdown-reason',
        commandId: 'session.export.markdown-reason',
        availability: ({ exportMenuOptions, supported }) => ({
          visible: !!exportMenuOptions?.markdown_reason && supported?.has('session.export.markdown-reason') === true
        }),
        label: ({ t }) => t('chat.topics.export.md.reason'),
        group: 'file',
        order: 50,
        surface: 'menu'
      },
      {
        id: 'session.export.markdown-full',
        commandId: 'session.export.markdown-full',
        availability: ({ exportMenuOptions, supported }) => ({
          visible: !!exportMenuOptions?.markdown_full && supported?.has('session.export.markdown-full') === true
        }),
        label: ({ t }) => t('chat.topics.export.md.full'),
        group: 'file',
        order: 55,
        surface: 'menu'
      },
      {
        id: 'session.export.word',
        commandId: 'session.export.word',
        availability: ({ exportMenuOptions, supported }) => ({
          visible: !!exportMenuOptions?.docx && supported?.has('session.export.word') === true
        }),
        label: ({ t }) => t('chat.topics.export.word'),
        group: 'file',
        order: 60,
        surface: 'menu'
      },
      {
        id: 'session.export.notion',
        commandId: 'session.export.notion',
        availability: ({ exportMenuOptions, supported }) => ({
          visible: !!exportMenuOptions?.notion && supported?.has('session.export.notion') === true
        }),
        label: ({ t }) => t('chat.topics.export.notion'),
        group: 'external',
        order: 70,
        surface: 'menu'
      },
      {
        id: 'session.export.yuque',
        commandId: 'session.export.yuque',
        availability: ({ exportMenuOptions, supported }) => ({
          visible: !!exportMenuOptions?.yuque && supported?.has('session.export.yuque') === true
        }),
        label: ({ t }) => t('chat.topics.export.yuque'),
        group: 'external',
        order: 80,
        surface: 'menu'
      },
      {
        id: 'session.export.obsidian',
        commandId: 'session.export.obsidian',
        availability: ({ exportMenuOptions, supported }) => ({
          visible: !!exportMenuOptions?.obsidian && supported?.has('session.export.obsidian') === true
        }),
        label: ({ t }) => t('chat.topics.export.obsidian'),
        group: 'external',
        order: 90,
        surface: 'menu'
      },
      {
        id: 'session.export.joplin',
        commandId: 'session.export.joplin',
        availability: ({ exportMenuOptions, supported }) => ({
          visible: !!exportMenuOptions?.joplin && supported?.has('session.export.joplin') === true
        }),
        label: ({ t }) => t('chat.topics.export.joplin'),
        group: 'external',
        order: 100,
        surface: 'menu'
      },
      {
        id: 'session.export.siyuan',
        commandId: 'session.export.siyuan',
        availability: ({ exportMenuOptions, supported }) => ({
          visible: !!exportMenuOptions?.siyuan && supported?.has('session.export.siyuan') === true
        }),
        label: ({ t }) => t('chat.topics.export.siyuan'),
        group: 'external',
        order: 110,
        surface: 'menu'
      }
    ]
  },
  {
    id: 'session.copy',
    label: ({ t }) => t('chat.topics.copy.title'),
    icon: () => <Copy size={14} />,
    group: 'share',
    order: 70,
    surface: 'menu',
    children: [
      {
        id: 'session.copy.image',
        commandId: 'session.copy.image',
        availability: ({ exportMenuOptions, supported }) => ({
          visible: !!exportMenuOptions?.image && supported?.has('session.copy.image') === true
        }),
        label: ({ t }) => t('chat.topics.copy.image'),
        icon: () => <Image size={14} />,
        group: 'content',
        order: 10,
        surface: 'menu'
      },
      {
        id: 'session.copy.markdown',
        commandId: 'session.copy.markdown',
        availability: ({ supported }) => ({
          visible: supported?.has('session.copy.markdown') === true
        }),
        label: ({ t }) => t('chat.topics.copy.md'),
        icon: () => <FileText size={14} />,
        group: 'content',
        order: 20,
        surface: 'menu'
      },
      {
        id: 'session.copy.plain-text',
        commandId: 'session.copy.plain-text',
        availability: ({ exportMenuOptions, supported }) => ({
          visible: !!exportMenuOptions?.plain_text && supported?.has('session.copy.plain-text') === true
        }),
        label: ({ t }) => t('chat.topics.copy.plain_text'),
        icon: () => <FileText size={14} />,
        group: 'content',
        order: 30,
        surface: 'menu'
      },
      {
        id: 'session.copy.title',
        commandId: 'session.copy.title',
        availability: ({ supported }) => ({
          visible: supported?.has('session.copy.title') === true
        }),
        label: ({ t }) => t('agent.session.copy.title'),
        icon: () => <Type size={14} />,
        group: 'metadata',
        order: 40,
        surface: 'menu'
      },
      {
        id: 'session.copy.id',
        commandId: 'session.copy.id',
        availability: ({ supported }) => ({
          visible: supported?.has('session.copy.id') === true
        }),
        label: ({ t }) => t('agent.session.copy.id'),
        icon: () => <Hash size={14} />,
        group: 'metadata',
        order: 50,
        surface: 'menu'
      },
      {
        id: 'session.copy.workspace-path',
        commandId: 'session.copy.workspace-path',
        availability: ({ supported, hasWorkspacePath }) => ({
          visible: !!hasWorkspacePath && supported?.has('session.copy.workspace-path') === true
        }),
        label: ({ t }) => t('agent.session.copy.workspace_path'),
        icon: () => <Folder size={14} />,
        group: 'metadata',
        order: 60,
        surface: 'menu'
      }
    ]
  },
  {
    id: 'session.delete',
    commandId: 'session.delete',
    label: ({ t }) => t('common.archive'),
    icon: () => <Archive size={14} />,
    group: 'danger',
    order: 90,
    surface: 'menu',
    availability: ({ isBusy }) => ({ enabled: !isBusy })
  },
  {
    id: 'session.delete-permanently',
    commandId: 'session.delete-permanently',
    label: ({ t }) => t('common.delete_permanently'),
    icon: () => <Trash size={14} />,
    group: 'danger',
    order: 100,
    surface: 'menu',
    danger: true,
    shortcut: ({ permanentDeleteShortcut }) => permanentDeleteShortcut ?? '',
    availability: ({ isBusy, isDeleting, canDeletePermanently, pinned }) => ({
      visible: Boolean(canDeletePermanently) && !pinned,
      enabled: !isBusy && !isDeleting
    })
  }
]

const allowedCommand = indexMenuItems(items)
export const sessionCommandIds = [
  ...allowedCommand.commandIds,
  'session.move-to-group',
  SESSION_MOVE_TO_GROUP_REMOVE_ID,
  SESSION_MOVE_TO_GROUP_CREATE_ID,
  'agent.session.fork'
]

export function resolveSessionMenuActions(context: SessionActionContext): ResolvedAction<SessionActionContext>[] {
  return projectMenu(items, context, 'menu')
}

export function resolveSessionCommand(context: SessionActionContext, id: string) {
  const command = allowedCommand(id, context)
  if (command) return { command }
  if (id === SESSION_MOVE_TO_GROUP_REMOVE_ID && context.canMoveToCustomGroup && context.currentGroupId)
    return { command: id }
  if (id === SESSION_MOVE_TO_GROUP_CREATE_ID && context.canCreateCustomGroup && context.canMoveToCustomGroup)
    return { command: id }
  const groupId = getSessionMoveToGroupTargetId(id)
  if (
    groupId &&
    context.canMoveToCustomGroup &&
    groupId !== context.currentGroupId &&
    context.customGroupTargets?.some((target) => target.id === groupId)
  )
    return { command: 'session.move-to-group', destination: groupId }
  return undefined
}
