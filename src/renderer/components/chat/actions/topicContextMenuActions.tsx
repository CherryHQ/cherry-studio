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

import { createActionRegistry } from '@renderer/components/chat/actions/actionRegistry'
import type { ResolvedAction } from '@renderer/components/chat/actions/actionTypes'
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
  | 'notion'
  | 'obsidian'
  | 'plain_text'
  | 'siyuan'
  | 'yuque',
  boolean
>

type TopicMenuHandler = (topic: Topic) => void | Promise<void>
type TopicMoveToAssistantHandler = (topic: Topic, assistantId: string) => void | Promise<void>

export interface TopicMoveAssistantTarget {
  id: string
  name: string
  icon?: ReactNode
}

export interface TopicCustomGroupTarget {
  id: string
  name: string
}

type TopicMoveToCustomGroupHandler = (topic: Topic, groupId: string | null) => void | Promise<void>

type TopicDeleteHandler = (topic: Topic) => void | Promise<void>

export interface TopicActionContext {
  exportMenuOptions: TopicExportMenuOptions
  isArchiveBlocked: boolean
  isActiveInCurrentTab: boolean
  isRenaming: boolean
  onAutoRename: TopicMenuHandler
  onClearMessages: TopicMenuHandler
  onCopyImage: TopicMenuHandler
  onCopyMarkdown: TopicMenuHandler
  onCopyPlainText: TopicMenuHandler
  onDelete: TopicDeleteHandler
  /** Irreversible delete. Absent means the menu has no permanent-delete entry. */
  onDeletePermanently?: TopicDeleteHandler
  /** Configured `resource.delete_permanently` label. Empty omits the hint. */
  permanentDeleteShortcut?: string
  onExportImage: TopicMenuHandler
  onExportJoplin: TopicMenuHandler
  onExportMarkdown: TopicMenuHandler
  onExportMarkdownReason: TopicMenuHandler
  onExportNotion: TopicMenuHandler
  onExportObsidian: TopicMenuHandler
  onExportSiyuan: TopicMenuHandler
  onExportWord: TopicMenuHandler
  onExportYuque: TopicMenuHandler
  assistantMoveTargets: readonly TopicMoveAssistantTarget[]
  customGroupTargets?: readonly TopicCustomGroupTarget[]
  onCreateCustomGroup?: TopicMenuHandler
  onMoveToAssistant?: TopicMoveToAssistantHandler
  onMoveToCustomGroup?: TopicMoveToCustomGroupHandler
  onOpenInNewTab?: TopicMenuHandler
  onOpenInNewWindow?: TopicMenuHandler
  onPinTopic: TopicMenuHandler
  onToggleSidebar?: TopicMenuHandler
  onSaveToKnowledge: TopicMenuHandler
  onSaveToNotes: TopicMenuHandler
  onSetPanePosition?: (position: TopicTabPosition) => void | Promise<void>
  onStartRename: TopicMenuHandler
  panePosition?: TopicTabPosition
  sidebarPinned?: boolean
  t: TFunction
  topic: Topic
  topicsLength: number
}

const topicActionRegistry = createActionRegistry<TopicActionContext>()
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

const hasExportOption = ({ exportMenuOptions }: TopicActionContext) =>
  exportMenuOptions.image ||
  exportMenuOptions.markdown ||
  exportMenuOptions.markdown_reason ||
  exportMenuOptions.docx ||
  exportMenuOptions.notion ||
  exportMenuOptions.yuque ||
  exportMenuOptions.obsidian ||
  exportMenuOptions.joplin ||
  exportMenuOptions.siyuan

topicActionRegistry.registerCommand({
  id: 'topic.auto-rename',
  run: ({ onAutoRename, topic }) => onAutoRename(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.rename',
  run: ({ onStartRename, topic }) => onStartRename(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.pin',
  run: ({ onPinTopic, topic }) => onPinTopic(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.toggle-sidebar',
  availability: ({ onToggleSidebar }) => ({
    visible: !!onToggleSidebar,
    enabled: !!onToggleSidebar
  }),
  run: ({ onToggleSidebar, topic }) => onToggleSidebar?.(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.open-in-new-tab',
  availability: ({ isActiveInCurrentTab, onOpenInNewTab }) => ({
    visible: !!onOpenInNewTab && !isActiveInCurrentTab,
    enabled: !!onOpenInNewTab && !isActiveInCurrentTab
  }),
  run: ({ onOpenInNewTab, topic }) => onOpenInNewTab?.(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.open-in-new-window',
  availability: ({ onOpenInNewWindow }) => ({
    visible: !!onOpenInNewWindow,
    enabled: !!onOpenInNewWindow
  }),
  run: ({ onOpenInNewWindow, topic }) => onOpenInNewWindow?.(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.position-left',
  availability: ({ onSetPanePosition, panePosition }) => ({
    visible: !!onSetPanePosition && !!panePosition,
    enabled: !!onSetPanePosition && panePosition !== 'left'
  }),
  run: ({ onSetPanePosition }) => onSetPanePosition?.('left')
})

topicActionRegistry.registerCommand({
  id: 'topic.position-right',
  availability: ({ onSetPanePosition, panePosition }) => ({
    visible: !!onSetPanePosition && !!panePosition,
    enabled: !!onSetPanePosition && panePosition !== 'right'
  }),
  run: ({ onSetPanePosition }) => onSetPanePosition?.('right')
})

topicActionRegistry.registerCommand({
  id: 'topic.clear-messages',
  run: ({ onClearMessages, topic }) => onClearMessages(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.save-notes',
  run: ({ onSaveToNotes, topic }) => onSaveToNotes(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.save-knowledge',
  run: ({ onSaveToKnowledge, topic }) => onSaveToKnowledge(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.export.image',
  run: ({ onExportImage, topic }) => onExportImage(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.export.markdown',
  run: ({ onExportMarkdown, topic }) => onExportMarkdown(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.export.markdown-reason',
  run: ({ onExportMarkdownReason, topic }) => onExportMarkdownReason(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.export.word',
  run: ({ onExportWord, topic }) => onExportWord(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.export.notion',
  run: ({ onExportNotion, topic }) => onExportNotion(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.export.yuque',
  run: ({ onExportYuque, topic }) => onExportYuque(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.export.obsidian',
  run: ({ onExportObsidian, topic }) => onExportObsidian(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.export.joplin',
  run: ({ onExportJoplin, topic }) => onExportJoplin(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.export.siyuan',
  run: ({ onExportSiyuan, topic }) => onExportSiyuan(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.copy.image',
  availability: ({ exportMenuOptions }) => ({
    visible: exportMenuOptions.image,
    enabled: exportMenuOptions.image
  }),
  run: ({ onCopyImage, topic }) => onCopyImage(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.copy.markdown',
  run: ({ onCopyMarkdown, topic }) => onCopyMarkdown(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.copy.plain-text',
  availability: ({ exportMenuOptions }) => ({
    visible: exportMenuOptions.plain_text,
    enabled: exportMenuOptions.plain_text
  }),
  run: ({ onCopyPlainText, topic }) => onCopyPlainText(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.delete',
  run: ({ onDelete, topic }) => onDelete(topic)
})

topicActionRegistry.registerCommand({
  id: 'topic.delete-permanently',
  run: ({ onDeletePermanently, topic }) => onDeletePermanently?.(topic)
})

topicActionRegistry.registerAction({
  id: 'topic.auto-rename',
  commandId: 'topic.auto-rename',
  label: ({ t }) => t('chat.topics.auto_rename'),
  icon: () => <Sparkles size={14} />,
  order: 10,
  surface: 'menu',
  availability: ({ isRenaming }) => ({ enabled: !isRenaming })
})

topicActionRegistry.registerAction({
  id: 'topic.rename',
  commandId: 'topic.rename',
  label: ({ t }) => t('chat.topics.edit.title'),
  icon: () => <Edit3 size={14} />,
  order: 20,
  surface: 'menu',
  availability: ({ isRenaming }) => ({ enabled: !isRenaming })
})

topicActionRegistry.registerAction({
  id: 'topic.pin',
  commandId: 'topic.pin',
  label: ({ t, topic }) => (topic.pinned ? t('chat.topics.unpin') : t('chat.topics.pin')),
  icon: ({ topic }) => (topic.pinned ? <PinOffIcon size={14} /> : <PinIcon size={14} />),
  order: 30,
  surface: 'menu'
})

topicActionRegistry.registerAction({
  id: 'topic.toggle-sidebar',
  commandId: 'topic.toggle-sidebar',
  label: ({ sidebarPinned, t }) => (sidebarPinned ? t('launchpad.unpin_from_sidebar') : t('launchpad.pin_to_sidebar')),
  icon: ({ sidebarPinned }) => <SidebarShortcutIcon pinned={sidebarPinned} size={14} />,
  order: 32,
  surface: 'menu'
})

topicActionRegistry.registerAction({
  id: 'topic.move-to-group',
  label: ({ t }) => t('chat.list.custom_groups.move_to'),
  icon: () => <Layers size={14} />,
  order: 33,
  surface: 'menu',
  availability: ({ customGroupTargets, onCreateCustomGroup, onMoveToCustomGroup }) => ({
    visible: !!onMoveToCustomGroup && ((customGroupTargets?.length ?? 0) > 0 || !!onCreateCustomGroup),
    enabled: !!onMoveToCustomGroup
  }),
  children: ({ customGroupTargets = [], onCreateCustomGroup, topic }) => [
    ...customGroupTargets.map((target, index) => ({
      id: buildMoveToCustomGroupActionId(target.id),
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
    ...(onCreateCustomGroup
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
})

topicActionRegistry.registerAction({
  id: 'topic.move-to-assistant',
  label: ({ t }) => t('chat.topics.move_to'),
  icon: () => <MoveRight size={14} />,
  order: 34,
  surface: 'menu',
  availability: ({ assistantMoveTargets, onMoveToAssistant }) => ({
    visible: !!onMoveToAssistant && assistantMoveTargets.length > 0,
    enabled: !!onMoveToAssistant && assistantMoveTargets.length > 0
  }),
  children: ({ assistantMoveTargets }) =>
    assistantMoveTargets.map((target, index) => ({
      id: buildMoveToAssistantActionId(target.id),
      label: target.name,
      icon: renderMoveAssistantTargetIcon(target.icon),
      order: index,
      surface: 'menu'
    }))
})

topicActionRegistry.registerAction({
  id: 'topic.open-in-new-tab',
  commandId: 'topic.open-in-new-tab',
  label: ({ t }) => t('common.open_in_new_tab'),
  icon: () => <ExternalLink size={14} />,
  order: 35,
  surface: 'menu'
})

topicActionRegistry.registerAction({
  id: 'topic.open-in-new-window',
  commandId: 'topic.open-in-new-window',
  label: ({ t }) => t('tab.open_in_new_window'),
  icon: () => <OpenInNewWindowIcon size={14} />,
  order: 37,
  surface: 'menu'
})

topicActionRegistry.registerAction({
  id: 'topic.position',
  label: ({ t }) => t('settings.topic.position.label'),
  icon: () => <PanelLeft size={14} />,
  order: 38,
  surface: 'menu',
  availability: ({ onSetPanePosition, panePosition }) => ({ visible: !!onSetPanePosition && !!panePosition }),
  children: [
    {
      id: 'topic.position-left',
      commandId: 'topic.position-left',
      label: ({ t }) => t('settings.topic.position.left'),
      order: 10,
      surface: 'menu'
    },
    {
      id: 'topic.position-right',
      commandId: 'topic.position-right',
      label: ({ t }) => t('settings.topic.position.right'),
      order: 20,
      surface: 'menu'
    }
  ]
})

topicActionRegistry.registerAction({
  id: 'topic.clear-messages',
  commandId: 'topic.clear-messages',
  label: ({ t }) => t('chat.topics.clear.title'),
  icon: () => <BrushCleaning size={14} />,
  order: 40,
  surface: 'menu',
  confirm: ({ t }) => ({
    title: t('chat.input.clear.title'),
    confirmText: t('common.confirm'),
    cancelText: t('common.cancel')
  })
})

topicActionRegistry.registerAction({
  id: 'topic.save-notes',
  commandId: 'topic.save-notes',
  label: ({ t }) => t('notes.save'),
  icon: () => <NotebookPen size={14} />,
  group: 'share',
  order: 50,
  surface: 'menu'
})

topicActionRegistry.registerAction({
  id: 'topic.save-knowledge',
  commandId: 'topic.save-knowledge',
  label: ({ t }) => t('chat.save.topic.knowledge.menu_title'),
  icon: () => <Database size={14} />,
  group: 'share',
  order: 60,
  surface: 'menu'
})

topicActionRegistry.registerAction({
  id: 'topic.export',
  label: ({ t }) => t('chat.topics.export.title'),
  icon: () => <UploadIcon size={14} />,
  group: 'share',
  order: 70,
  surface: 'menu',
  availability: (context) => ({ visible: hasExportOption(context) }),
  children: [
    {
      id: 'topic.export.image',
      commandId: 'topic.export.image',
      label: ({ t }) => t('chat.topics.export.image'),
      order: 10,
      surface: 'menu',
      availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.image })
    },
    {
      id: 'topic.export.markdown',
      commandId: 'topic.export.markdown',
      label: ({ t }) => t('chat.topics.export.md.label'),
      order: 20,
      surface: 'menu',
      availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.markdown })
    },
    {
      id: 'topic.export.markdown-reason',
      commandId: 'topic.export.markdown-reason',
      label: ({ t }) => t('chat.topics.export.md.reason'),
      order: 30,
      surface: 'menu',
      availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.markdown_reason })
    },
    {
      id: 'topic.export.word',
      commandId: 'topic.export.word',
      label: ({ t }) => t('chat.topics.export.word'),
      order: 40,
      surface: 'menu',
      availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.docx })
    },
    {
      id: 'topic.export.notion',
      commandId: 'topic.export.notion',
      label: ({ t }) => t('chat.topics.export.notion'),
      order: 50,
      surface: 'menu',
      availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.notion })
    },
    {
      id: 'topic.export.yuque',
      commandId: 'topic.export.yuque',
      label: ({ t }) => t('chat.topics.export.yuque'),
      order: 60,
      surface: 'menu',
      availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.yuque })
    },
    {
      id: 'topic.export.obsidian',
      commandId: 'topic.export.obsidian',
      label: ({ t }) => t('chat.topics.export.obsidian'),
      order: 70,
      surface: 'menu',
      availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.obsidian })
    },
    {
      id: 'topic.export.joplin',
      commandId: 'topic.export.joplin',
      label: ({ t }) => t('chat.topics.export.joplin'),
      order: 80,
      surface: 'menu',
      availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.joplin })
    },
    {
      id: 'topic.export.siyuan',
      commandId: 'topic.export.siyuan',
      label: ({ t }) => t('chat.topics.export.siyuan'),
      order: 90,
      surface: 'menu',
      availability: ({ exportMenuOptions }) => ({ visible: exportMenuOptions.siyuan })
    }
  ]
})

topicActionRegistry.registerAction({
  id: 'topic.copy',
  label: ({ t }) => t('chat.topics.copy.title'),
  icon: () => <Copy size={14} />,
  group: 'share',
  order: 80,
  surface: 'menu',
  children: [
    {
      id: 'topic.copy.image',
      commandId: 'topic.copy.image',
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
      label: ({ t }) => t('chat.topics.copy.plain_text'),
      icon: () => <FileText size={14} />,
      order: 30,
      surface: 'menu'
    }
  ]
})

topicActionRegistry.registerAction({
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
})

topicActionRegistry.registerAction({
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
  availability: ({ isArchiveBlocked, onDeletePermanently, t, topic }) => ({
    visible: Boolean(onDeletePermanently) && !topic.pinned,
    enabled: !isArchiveBlocked,
    reason: isArchiveBlocked ? t('recycle_bin.move.blocked_generation') : undefined
  })
})

export function resolveTopicMenuActions(context: TopicActionContext): ResolvedAction<TopicActionContext>[] {
  return topicActionRegistry.resolve(context, 'menu')
}

export async function executeTopicMenuAction(
  action: ResolvedAction<TopicActionContext>,
  context: TopicActionContext
): Promise<boolean> {
  if (action.id === MOVE_TO_CUSTOM_GROUP_REMOVE_ID) {
    if (!context.onMoveToCustomGroup || !context.topic.groupId) return false
    await context.onMoveToCustomGroup(context.topic, null)
    return true
  }

  if (action.id === MOVE_TO_CUSTOM_GROUP_CREATE_ID) {
    if (!context.onCreateCustomGroup) return false
    void context.onCreateCustomGroup(context.topic)
    return true
  }

  const targetCustomGroupId = getMoveToCustomGroupTargetId(action.id)
  if (targetCustomGroupId) {
    if (!context.onMoveToCustomGroup) return false
    if (context.topic.groupId === targetCustomGroupId) return false
    if (!context.customGroupTargets?.some((target) => target.id === targetCustomGroupId)) return false
    await context.onMoveToCustomGroup(context.topic, targetCustomGroupId)
    return true
  }

  const targetAssistantId = getMoveToAssistantTargetId(action.id)
  if (targetAssistantId) {
    if (!context.onMoveToAssistant) return false
    if (context.topic.assistantId === targetAssistantId) return false
    if (!context.assistantMoveTargets.some((target) => target.id === targetAssistantId)) return false
    await context.onMoveToAssistant(context.topic, targetAssistantId)
    return true
  }

  return topicActionRegistry.execute(action.id, context)
}
