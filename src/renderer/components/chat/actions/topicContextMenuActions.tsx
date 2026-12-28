import type { TFunction } from 'i18next'
import {
  Archive,
  BrushCleaning,
  Check,
  Copy,
  Database,
  Edit3,
  ExternalLink,
  FileText,
  Image,
  Layers,
  MoveRight,
  NotebookPen,
  PanelLeft,
  PinIcon,
  PinOffIcon,
  Plus,
  Sparkles,
  Trash2,
  UploadIcon
} from 'lucide-react'
import type { ReactNode } from 'react'

import {
  type ActionDescriptor,
  projectMenu,
  indexMenuItems,
  type ResolvedAction
} from '@renderer/components/chat/actions/menuPresentation'
import SidebarShortcutIcon from '@renderer/components/icons/SidebarShortcutIcon'
import { OpenInNewWindowIcon } from '@renderer/components/icons/WindowIcons'
import type { Topic } from '@renderer/types/topic'
import type { TopicTabPosition } from '@shared/data/preference/preferenceTypes'

export type TopicExportMenuOptions = Record<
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

export interface TopicMoveAssistantTarget {
  id: string
  name: string
  icon?: ReactNode
}

export interface TopicCustomGroupTarget {
  id: string
  name: string
}

export interface TopicActionContext {
  topic: Topic
  topicsLength: number
  exportMenuOptions: TopicExportMenuOptions
  assistantMoveTargets: readonly TopicMoveAssistantTarget[]
  customGroupTargets?: readonly TopicCustomGroupTarget[]
  isArchiveBlocked: boolean
  t: TFunction
  panePosition?: TopicTabPosition
  permanentDeleteShortcut?: string
  isRenaming?: boolean
  sidebarPinned?: boolean
  canCreateCustomGroup?: boolean
  canDeletePermanently?: boolean
  canMoveToAssistant?: boolean
  canMoveToCustomGroup?: boolean
  canOpenInNewTab?: boolean
  canOpenInNewWindow?: boolean
  canSetPanePosition?: boolean
  canToggleSidebar?: boolean
}

const MOVE_TO_ASSISTANT_ACTION_PREFIX = 'topic.move-to-assistant.'
const MOVE_TO_CUSTOM_GROUP_ACTION_PREFIX = 'topic.move-to-custom-group.'
const MOVE_TO_CUSTOM_GROUP_REMOVE_ID = 'topic.move-to-group.remove'
const MOVE_TO_CUSTOM_GROUP_CREATE_ID = 'topic.move-to-group.create'

function buildMoveToAssistantActionId(assistantId: string) {
  return `${MOVE_TO_ASSISTANT_ACTION_PREFIX}${encodeURIComponent(assistantId)}`
}

function getMoveToAssistantTargetId(actionId: string) {
  if (!actionId.startsWith(MOVE_TO_ASSISTANT_ACTION_PREFIX)) return undefined

  try {
    return decodeURIComponent(actionId.slice(MOVE_TO_ASSISTANT_ACTION_PREFIX.length))
  } catch {
    return undefined
  }
}

function buildMoveToCustomGroupActionId(groupId: string) {
  return `${MOVE_TO_CUSTOM_GROUP_ACTION_PREFIX}${encodeURIComponent(groupId)}`
}

function getMoveToCustomGroupTargetId(actionId: string) {
  if (!actionId.startsWith(MOVE_TO_CUSTOM_GROUP_ACTION_PREFIX)) return undefined

  try {
    return decodeURIComponent(actionId.slice(MOVE_TO_CUSTOM_GROUP_ACTION_PREFIX.length))
  } catch {
    return undefined
  }
}

function renderMoveAssistantTargetIcon(icon: ReactNode) {
  if (!icon) return undefined

  return (
    <span className="flex size-4 items-center justify-center [&>*]:m-0 [&>*]:max-h-full [&>*]:max-w-full">{icon}</span>
  )
}

export function clearTopicConfirmation({ t }: TopicActionContext) {
  return { title: t('chat.input.clear.title'), confirmText: t('common.confirm'), cancelText: t('common.cancel') }
}

const items: ActionDescriptor<TopicActionContext>[] = [
  {
    id: 'topic.rename-menu',
    availability: ({ isRenaming }) => ({ enabled: !isRenaming }),
    label: ({ t }) => t('common.rename'),
    icon: () => <Edit3 size={14} />,
    group: 'edit',
    order: 10,
    surface: 'menu',
    collapseSingle: true,
    children: [
      {
        id: 'topic.rename',
        commandId: 'topic.rename',
        label: ({ t }) => t('chat.topics.edit.title'),
        icon: () => <Edit3 size={14} />,
        order: 10,
        surface: 'menu',
        availability: ({ isRenaming }) => ({ enabled: !isRenaming })
      },
      {
        id: 'topic.auto-rename',
        commandId: 'topic.auto-rename',
        label: ({ t }) => t('chat.topics.auto_rename'),
        icon: () => <Sparkles size={14} />,
        order: 20,
        surface: 'menu',
        availability: ({ isRenaming }) => ({ enabled: !isRenaming })
      }
    ]
  },
  {
    id: 'topic.pin-menu',
    label: ({ t }) => t('common.pin'),
    icon: () => <PinIcon size={14} />,
    group: 'organize',
    order: 30,
    surface: 'menu',
    collapseSingle: true,
    children: [
      {
        id: 'topic.pin',
        commandId: 'topic.pin',
        label: ({ t, topic }) => (topic.pinned ? t('chat.topics.unpin') : t('chat.topics.pin')),
        icon: ({ topic }) => (topic.pinned ? <PinOffIcon size={14} /> : <PinIcon size={14} />),
        order: 10,
        surface: 'menu'
      },
      {
        id: 'topic.toggle-sidebar',
        commandId: 'topic.toggle-sidebar',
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
    id: 'topic.move-to-group',
    label: ({ t }) => t('chat.list.custom_groups.move_to'),
    icon: () => <Layers size={14} />,
    group: 'organize',
    order: 33,
    surface: 'menu',
    availability: ({ customGroupTargets, canCreateCustomGroup, canMoveToCustomGroup }) => ({
      visible: !!canMoveToCustomGroup && ((customGroupTargets?.length ?? 0) > 0 || !!canCreateCustomGroup)
    }),
    children: ({ customGroupTargets = [], canCreateCustomGroup, topic }) => [
      ...customGroupTargets.map((target, index) => ({
        id: buildMoveToCustomGroupActionId(target.id),
        commandId: 'topic.move-to-group',
        label: target.name,
        icon: topic.groupId === target.id ? <Check size={14} /> : undefined,
        order: index,
        surface: 'menu' as const,
        availability: () => ({
          visible: true,
          enabled: topic.groupId !== target.id
        })
      })),
      ...(topic.groupId
        ? [
            {
              id: MOVE_TO_CUSTOM_GROUP_REMOVE_ID,
              label: ({ t }: TopicActionContext) => t('chat.list.custom_groups.remove_from_group'),
              group: 'manage',
              order: 1000,
              surface: 'menu' as const
            }
          ]
        : []),
      ...(canCreateCustomGroup
        ? [
            {
              id: MOVE_TO_CUSTOM_GROUP_CREATE_ID,
              label: ({ t }: TopicActionContext) => t('common.group.create'),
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
    id: 'topic.move-to-assistant',
    label: ({ t }) => t('chat.topics.move_to'),
    icon: () => <MoveRight size={14} />,
    group: 'organize',
    order: 34,
    surface: 'menu',
    availability: ({ assistantMoveTargets, canMoveToAssistant }) => ({
      visible: !!canMoveToAssistant && assistantMoveTargets.length > 0,
      enabled: !!canMoveToAssistant && assistantMoveTargets.length > 0
    }),
    children: ({ assistantMoveTargets }) =>
      assistantMoveTargets.map((target, index) => ({
        id: buildMoveToAssistantActionId(target.id),
        commandId: 'topic.move-to-assistant',
        label: target.name,
        icon: renderMoveAssistantTargetIcon(target.icon),
        order: index,
        surface: 'menu'
      }))
  },
  {
    id: 'topic.position',
    label: ({ t }) => t('settings.topic.position.label'),
    icon: () => <PanelLeft size={14} />,
    group: 'organize',
    order: 35,
    surface: 'menu',
    availability: ({ canSetPanePosition, panePosition }) => ({ visible: !!canSetPanePosition && !!panePosition }),
    children: [
      {
        id: 'topic.position-left',
        commandId: 'topic.position-left',
        availability: ({ canSetPanePosition, panePosition }) => ({
          visible: !!canSetPanePosition && !!panePosition,
          enabled: !!canSetPanePosition && panePosition !== 'left'
        }),
        label: ({ t }) => t('settings.topic.position.left'),
        order: 10,
        surface: 'menu'
      },
      {
        id: 'topic.position-right',
        commandId: 'topic.position-right',
        availability: ({ canSetPanePosition, panePosition }) => ({
          visible: !!canSetPanePosition && !!panePosition,
          enabled: !!canSetPanePosition && panePosition !== 'right'
        }),
        label: ({ t }) => t('settings.topic.position.right'),
        order: 20,
        surface: 'menu'
      }
    ]
  },
  {
    id: 'topic.open',
    label: ({ t }) => t('common.open_in_menu'),
    icon: () => <ExternalLink size={14} />,
    group: 'share',
    order: 50,
    surface: 'menu',
    collapseSingle: true,
    children: [
      {
        id: 'topic.open-in-new-tab',
        commandId: 'topic.open-in-new-tab',
        availability: ({ canOpenInNewTab }) => ({
          visible: !!canOpenInNewTab
        }),
        label: ({ t }) => t('common.open_in_new_tab'),
        icon: () => <ExternalLink size={14} />,
        order: 10,
        surface: 'menu'
      },
      {
        id: 'topic.open-in-new-window',
        commandId: 'topic.open-in-new-window',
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
    id: 'topic.export',
    label: ({ t }) => t('chat.topics.export.title'),
    icon: () => <UploadIcon size={14} />,
    group: 'share',
    order: 60,
    surface: 'menu',
    children: [
      {
        id: 'topic.save-notes',
        commandId: 'topic.save-notes',
        label: ({ t }) => t('notes.save'),
        icon: () => <NotebookPen size={14} />,
        group: 'internal',
        order: 10,
        surface: 'menu'
      },
      {
        id: 'topic.save-knowledge',
        commandId: 'topic.save-knowledge',
        label: ({ t }) => t('chat.save.topic.knowledge.menu_title'),
        icon: () => <Database size={14} />,
        group: 'internal',
        order: 20,
        surface: 'menu'
      },
      {
        id: 'topic.export.image',
        commandId: 'topic.export.image',
        label: ({ t }) => t('chat.topics.export.image'),
        group: 'file',
        order: 30,
        surface: 'menu',
        availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.image })
      },
      {
        id: 'topic.export.markdown',
        commandId: 'topic.export.markdown',
        label: ({ t }) => t('chat.topics.export.md.label'),
        group: 'file',
        order: 40,
        surface: 'menu',
        availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.markdown })
      },
      {
        id: 'topic.export.markdown-reason',
        commandId: 'topic.export.markdown-reason',
        label: ({ t }) => t('chat.topics.export.md.reason'),
        group: 'file',
        order: 50,
        surface: 'menu',
        availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.markdown_reason })
      },
      {
        id: 'topic.export.markdown-full',
        commandId: 'topic.export.markdown-full',
        label: ({ t }) => t('chat.topics.export.md.full'),
        group: 'file',
        order: 55,
        surface: 'menu',
        availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.markdown_full })
      },
      {
        id: 'topic.export.word',
        commandId: 'topic.export.word',
        label: ({ t }) => t('chat.topics.export.word'),
        group: 'file',
        order: 60,
        surface: 'menu',
        availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.docx })
      },
      {
        id: 'topic.export.notion',
        commandId: 'topic.export.notion',
        label: ({ t }) => t('chat.topics.export.notion'),
        group: 'external',
        order: 70,
        surface: 'menu',
        availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.notion })
      },
      {
        id: 'topic.export.yuque',
        commandId: 'topic.export.yuque',
        label: ({ t }) => t('chat.topics.export.yuque'),
        group: 'external',
        order: 80,
        surface: 'menu',
        availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.yuque })
      },
      {
        id: 'topic.export.obsidian',
        commandId: 'topic.export.obsidian',
        label: ({ t }) => t('chat.topics.export.obsidian'),
        group: 'external',
        order: 90,
        surface: 'menu',
        availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.obsidian })
      },
      {
        id: 'topic.export.joplin',
        commandId: 'topic.export.joplin',
        label: ({ t }) => t('chat.topics.export.joplin'),
        group: 'external',
        order: 100,
        surface: 'menu',
        availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.joplin })
      },
      {
        id: 'topic.export.siyuan',
        commandId: 'topic.export.siyuan',
        label: ({ t }) => t('chat.topics.export.siyuan'),
        group: 'external',
        order: 110,
        surface: 'menu',
        availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.siyuan })
      }
    ]
  },
  {
    id: 'topic.copy',
    label: ({ t }) => t('chat.topics.copy.title'),
    icon: () => <Copy size={14} />,
    group: 'share',
    order: 70,
    surface: 'menu',
    children: [
      {
        id: 'topic.copy.image',
        commandId: 'topic.copy.image',
        availability: ({ exportMenuOptions }) => ({
          visible: exportMenuOptions.image,
          enabled: exportMenuOptions.image
        }),
        label: ({ t }) => t('chat.topics.copy.image'),
        icon: () => <Image size={14} />,
        order: 10,
        surface: 'menu'
      },
      {
        id: 'topic.copy.markdown',
        commandId: 'topic.copy.markdown',
        label: ({ t }) => t('chat.topics.copy.md'),
        icon: () => <FileText size={14} />,
        order: 20,
        surface: 'menu'
      },
      {
        id: 'topic.copy.plain-text',
        commandId: 'topic.copy.plain-text',
        availability: ({ exportMenuOptions }) => ({
          visible: exportMenuOptions.plain_text,
          enabled: exportMenuOptions.plain_text
        }),
        label: ({ t }) => t('chat.topics.copy.plain_text'),
        icon: () => <FileText size={14} />,
        order: 30,
        surface: 'menu'
      }
    ]
  },
  {
    id: 'topic.clear-messages',
    commandId: 'topic.clear-messages',
    confirm: clearTopicConfirmation,
    label: ({ t }) => t('chat.topics.clear.title'),
    icon: () => <BrushCleaning size={14} />,
    group: 'danger',
    order: 80,
    surface: 'menu'
  },
  {
    id: 'topic.delete',
    commandId: 'topic.delete',
    label: ({ t }) => t('common.archive'),
    icon: () => <Archive size={14} />,
    group: 'danger',
    order: 90,
    surface: 'menu',
    // Deleting the last topic is allowed: the handler selects a neighbour when one exists and
    // otherwise clears the active topic. Pinned topics must be unpinned before they can be deleted.
    availability: ({ isArchiveBlocked, t, topic }) => ({
      visible: !topic.pinned,
      enabled: !isArchiveBlocked,
      reason: isArchiveBlocked ? t('recycle_bin.move.blocked_generation') : undefined
    })
  },
  {
    id: 'topic.delete-permanently',
    commandId: 'topic.delete-permanently',
    label: ({ t }) => t('common.delete_permanently'),
    icon: () => <Trash2 size={14} />,
    group: 'danger',
    order: 100,
    surface: 'menu',
    danger: true,
    shortcut: ({ permanentDeleteShortcut }) => permanentDeleteShortcut ?? '',
    // Same pin/busy gate as Archive. Callers mark an in-flight delete with isArchiveBlocked.
    availability: ({ isArchiveBlocked, canDeletePermanently, t, topic }) => ({
      visible: Boolean(canDeletePermanently) && !topic.pinned,
      enabled: !isArchiveBlocked,
      reason: isArchiveBlocked ? t('recycle_bin.move.blocked_generation') : undefined
    })
  }
]

const allowedCommand = indexMenuItems(items)
export const topicCommandIds = [
  ...allowedCommand.commandIds,
  'topic.move-to-group',
  MOVE_TO_CUSTOM_GROUP_REMOVE_ID,
  MOVE_TO_CUSTOM_GROUP_CREATE_ID,
  'topic.move-to-assistant'
]

export function resolveTopicMenuActions(context: TopicActionContext): ResolvedAction<TopicActionContext>[] {
  return projectMenu(items, context, 'menu')
}

export function resolveTopicCommand(context: TopicActionContext, id: string) {
  const command = allowedCommand(id, context)
  if (command) return { command }
  if (id === MOVE_TO_CUSTOM_GROUP_REMOVE_ID && context.canMoveToCustomGroup && context.topic.groupId)
    return { command: id }
  if (id === MOVE_TO_CUSTOM_GROUP_CREATE_ID && context.canCreateCustomGroup && context.canMoveToCustomGroup)
    return { command: id }
  const groupId = getMoveToCustomGroupTargetId(id)
  if (
    groupId &&
    context.canMoveToCustomGroup &&
    groupId !== context.topic.groupId &&
    context.customGroupTargets?.some((target) => target.id === groupId)
  )
    return { command: 'topic.move-to-group', destination: groupId }
  const assistantId = getMoveToAssistantTargetId(id)
  if (
    assistantId &&
    context.canMoveToAssistant &&
    assistantId !== context.topic.assistantId &&
    context.assistantMoveTargets.some((target) => target.id === assistantId)
  )
    return { command: 'topic.move-to-assistant', destination: assistantId }
  return undefined
}
