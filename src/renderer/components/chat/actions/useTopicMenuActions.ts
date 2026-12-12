import type { TFunction } from 'i18next'
import { useCallback, useMemo } from 'react'

import type { ResolvedAction } from '@renderer/components/chat/actions/actionTypes'
import {
  executeTopicMenuAction,
  resolveTopicMenuActions,
  type TopicActionContext,
  type TopicCustomGroupTarget,
  type TopicExportMenuOptions,
  type TopicMoveAssistantTarget
} from '@renderer/components/chat/actions/topicContextMenuActions'
import { useSidebarAvailable } from '@renderer/hooks/useSidebarAvailable'
import { getTopicMessages } from '@renderer/hooks/useTopic'
import { ipcApi } from '@renderer/ipc'
import { copyTopicAsMarkdown, copyTopicAsPlainText } from '@renderer/services/copy'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { chooseImageExportMode } from '@renderer/services/imageExportModeChooser'
import { toast } from '@renderer/services/toast'
import type { Topic } from '@renderer/types/topic'
import { removeSpecialCharactersForFileName } from '@renderer/utils/file'
import type { TopicTabPosition } from '@shared/data/preference/preferenceTypes'

type TopicMenuHandler = (topic: Topic) => void | Promise<void>
type TopicDeleteHandler = (topic: Topic) => void | Promise<void>
type TopicMoveToAssistantHandler = (topic: Topic, assistantId: string) => void | Promise<void>
type TopicMoveToCustomGroupHandler = (topic: Topic, groupId: string | null) => void | Promise<void>

export interface TopicMenuActionOptions {
  exportMenuOptions: TopicExportMenuOptions
  isArchiveBlocked: boolean
  isActiveInCurrentTab: boolean
  isRenaming: boolean
  notesPath: string
  onAutoRename: TopicMenuHandler
  onClearMessages: TopicMenuHandler
  onCopyImage?: TopicMenuHandler
  onDelete: TopicDeleteHandler
  onDeletePermanently?: TopicDeleteHandler
  permanentDeleteShortcut?: string
  onExportImage?: TopicMenuHandler
  assistantMoveTargets?: readonly TopicMoveAssistantTarget[]
  customGroupTargets?: readonly TopicCustomGroupTarget[]
  onCreateCustomGroup?: TopicMenuHandler
  onMoveToAssistant?: TopicMoveToAssistantHandler
  onMoveToCustomGroup?: TopicMoveToCustomGroupHandler
  onOpenInNewTab?: TopicMenuHandler
  onOpenInNewWindow?: TopicMenuHandler
  onPinTopic: TopicMenuHandler
  onToggleSidebar?: TopicMenuHandler
  onSetPanePosition?: (position: TopicTabPosition) => void | Promise<void>
  onStartRename: TopicMenuHandler
  panePosition?: TopicTabPosition
  sidebarPinned?: boolean
  t: TFunction
  topic: Topic
  topicsLength: number
}

export function createTopicActionContext({
  exportMenuOptions,
  isArchiveBlocked,
  isActiveInCurrentTab,
  isRenaming,
  notesPath,
  assistantMoveTargets = [],
  customGroupTargets,
  onAutoRename,
  onClearMessages,
  onCopyImage,
  onCreateCustomGroup,
  onDelete,
  onDeletePermanently,
  onExportImage,
  onMoveToAssistant,
  onMoveToCustomGroup,
  onOpenInNewTab,
  onOpenInNewWindow,
  onPinTopic,
  onToggleSidebar,
  onSetPanePosition,
  onStartRename,
  panePosition,
  permanentDeleteShortcut,
  sidebarPinned,
  t,
  topic,
  topicsLength
}: TopicMenuActionOptions): TopicActionContext {
  return {
    exportMenuOptions,
    isArchiveBlocked,
    isActiveInCurrentTab,
    isRenaming,
    onAutoRename,
    onClearMessages,
    onCopyImage: onCopyImage ?? ((topic) => void EventEmitter.emit(EVENT_NAMES.COPY_TOPIC_IMAGE, topic)),
    onCopyMarkdown: copyTopicAsMarkdown,
    onCopyPlainText: copyTopicAsPlainText,
    onDelete,
    onDeletePermanently,
    permanentDeleteShortcut,
    onExportImage: onExportImage ?? ((topic) => void EventEmitter.emit(EVENT_NAMES.EXPORT_TOPIC_IMAGE, topic)),
    onExportJoplin: async (topic) => {
      const { exportMarkdownToJoplin } = await import('@renderer/services/ExportService')
      const topicMessages = await getTopicMessages(topic.id)
      void exportMarkdownToJoplin(topic.name, topicMessages)
    },
    onExportMarkdown: async (topic) => {
      const { exportTopicAsMarkdown } = await import('@renderer/services/ExportService')
      return exportTopicAsMarkdown(topic, false, undefined, chooseImageExportMode)
    },
    onExportMarkdownReason: async (topic) => {
      const { exportTopicAsMarkdown } = await import('@renderer/services/ExportService')
      return exportTopicAsMarkdown(topic, true, undefined, chooseImageExportMode)
    },
    onExportNotion: async (topic) => {
      const { exportTopicToNotion } = await import('@renderer/services/ExportService')
      await exportTopicToNotion(topic)
    },
    onExportObsidian: async (topic) => {
      const { default: ObsidianExportPopup } = await import('@renderer/components/ObsidianExportPopup')
      await ObsidianExportPopup.show({ title: topic.name, topic, processingMethod: '3' })
    },
    onExportSiyuan: async (topic) => {
      const { exportMarkdownToSiyuan, topicToMarkdown } = await import('@renderer/services/ExportService')
      const markdown = await topicToMarkdown(topic)
      void exportMarkdownToSiyuan(topic.name, markdown)
    },
    onExportWord: async (topic) => {
      const { topicToMarkdown } = await import('@renderer/services/ExportService')
      const markdown = await topicToMarkdown(topic)
      void ipcApi.request('export.word.from_markdown', {
        markdown,
        fileName: removeSpecialCharactersForFileName(topic.name)
      })
    },
    onExportYuque: async (topic) => {
      const { exportMarkdownToYuque, topicToMarkdown } = await import('@renderer/services/ExportService')
      const markdown = await topicToMarkdown(topic)
      void exportMarkdownToYuque(topic.name, markdown)
    },
    assistantMoveTargets: assistantMoveTargets.filter((target) => target.id !== topic.assistantId),
    customGroupTargets,
    onCreateCustomGroup,
    onMoveToAssistant,
    onMoveToCustomGroup,
    onOpenInNewTab,
    onOpenInNewWindow,
    onPinTopic,
    onToggleSidebar,
    onSetPanePosition,
    onSaveToKnowledge: async (topic) => {
      try {
        const { default: SaveToKnowledgePopup } = await import('@renderer/components/SaveToKnowledgePopup')
        const result = await SaveToKnowledgePopup.showForTopic(topic)
        if (result?.success) {
          toast.success(t('chat.save.topic.knowledge.success', { count: result.savedCount }))
        }
      } catch {
        toast.error(t('chat.save.topic.knowledge.error.save_failed'))
      }
    },
    onSaveToNotes: async (topic) => {
      const { exportTopicToNotes } = await import('@renderer/services/ExportService')
      return exportTopicToNotes(topic, notesPath)
    },
    onStartRename,
    panePosition,
    sidebarPinned,
    t,
    topic,
    topicsLength
  }
}

export function getTopicMenuActions(actionContext: TopicActionContext) {
  return resolveTopicMenuActions(actionContext)
}

export async function runTopicMenuAction(
  action: ResolvedAction<TopicActionContext>,
  actionContext: TopicActionContext
) {
  await executeTopicMenuAction(action, actionContext)
}

export type TopicMenuActionContextOverride = Partial<Pick<TopicActionContext, 'isRenaming' | 'onStartRename'>>

export interface TopicMenuPreset<TItem> {
  getActions: (item: TItem, contextOverride?: TopicMenuActionContextOverride) => readonly ResolvedAction[]
  onAction: (
    item: TItem,
    action: ResolvedAction,
    contextOverride?: TopicMenuActionContextOverride
  ) => void | Promise<void>
}

export function useTopicMenuPreset<TItem>({
  getActionContext
}: {
  getActionContext: (item: TItem) => TopicActionContext
}): TopicMenuPreset<TItem> {
  const sidebarAvailable = useSidebarAvailable()
  const getActionContextWithOverride = useCallback(
    (item: TItem, contextOverride?: TopicMenuActionContextOverride) => {
      const context = { ...getActionContext(item), ...contextOverride }
      return { ...context, onToggleSidebar: sidebarAvailable ? context.onToggleSidebar : undefined }
    },
    [getActionContext, sidebarAvailable]
  )
  const getActions = useCallback(
    (item: TItem, contextOverride?: TopicMenuActionContextOverride) =>
      getTopicMenuActions(getActionContextWithOverride(item, contextOverride)) as ResolvedAction[],
    [getActionContextWithOverride]
  )
  const onAction = useCallback(
    async (item: TItem, action: ResolvedAction, contextOverride?: TopicMenuActionContextOverride) => {
      await runTopicMenuAction(action, getActionContextWithOverride(item, contextOverride))
    },
    [getActionContextWithOverride]
  )

  return useMemo(() => ({ getActions, onAction }), [getActions, onAction])
}

export function useTopicMenuActions(options: TopicMenuActionOptions) {
  const sidebarAvailable = useSidebarAvailable()
  const {
    exportMenuOptions,
    isArchiveBlocked,
    isActiveInCurrentTab,
    isRenaming,
    notesPath,
    assistantMoveTargets,
    customGroupTargets,
    onAutoRename,
    onClearMessages,
    onCopyImage,
    onCreateCustomGroup,
    onDelete,
    onDeletePermanently,
    onExportImage,
    onMoveToAssistant,
    onMoveToCustomGroup,
    onOpenInNewTab,
    onOpenInNewWindow,
    onPinTopic,
    onToggleSidebar,
    onSetPanePosition,
    onStartRename,
    panePosition,
    permanentDeleteShortcut,
    sidebarPinned,
    t,
    topic,
    topicsLength
  } = options
  const actionContext = useMemo(
    () =>
      createTopicActionContext({
        exportMenuOptions,
        isArchiveBlocked,
        isActiveInCurrentTab,
        isRenaming,
        notesPath,
        assistantMoveTargets,
        customGroupTargets,
        onAutoRename,
        onClearMessages,
        onCopyImage,
        onCreateCustomGroup,
        onDelete,
        onDeletePermanently,
        onExportImage,
        onMoveToAssistant,
        onMoveToCustomGroup,
        onOpenInNewTab,
        onOpenInNewWindow,
        onPinTopic,
        onToggleSidebar: sidebarAvailable ? onToggleSidebar : undefined,
        onSetPanePosition,
        onStartRename,
        panePosition,
        permanentDeleteShortcut,
        sidebarPinned,
        t,
        topic,
        topicsLength
      }),
    [
      exportMenuOptions,
      isArchiveBlocked,
      isActiveInCurrentTab,
      isRenaming,
      notesPath,
      assistantMoveTargets,
      customGroupTargets,
      onAutoRename,
      onClearMessages,
      onCopyImage,
      onCreateCustomGroup,
      onDelete,
      onDeletePermanently,
      onExportImage,
      onMoveToAssistant,
      onMoveToCustomGroup,
      onOpenInNewTab,
      onOpenInNewWindow,
      onPinTopic,
      onToggleSidebar,
      onSetPanePosition,
      onStartRename,
      panePosition,
      permanentDeleteShortcut,
      sidebarPinned,
      sidebarAvailable,
      t,
      topic,
      topicsLength
    ]
  )
  const getMenuActions = useCallback(() => getTopicMenuActions(actionContext), [actionContext])
  const handleMenuAction = useCallback(
    async (action: ResolvedAction<TopicActionContext>) => {
      await runTopicMenuAction(action, actionContext)
    },
    [actionContext]
  )

  return { actionContext, getMenuActions, handleMenuAction }
}
