import { useCallback, useMemo } from 'react'

import type { ResolvedAction } from '@renderer/components/chat/actions/menuPresentation'
import {
  clearTopicConfirmation,
  resolveTopicCommand,
  topicCommandIds,
  resolveTopicMenuActions,
  type TopicActionContext
} from '@renderer/components/chat/actions/topicContextMenuActions'
import { useSidebarAvailable } from '@renderer/hooks/useSidebarAvailable'
import { getTopicMessages } from '@renderer/hooks/useTopic'
import { ipcApi } from '@renderer/ipc'
import { copyTopicAsMarkdown, copyTopicAsPlainText } from '@renderer/services/copy'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { chooseImageExportMode } from '@renderer/services/imageExportModeChooser'
import { toast } from '@renderer/services/toast'
import { removeSpecialCharactersForFileName } from '@renderer/utils/file'

import { useCommandView } from './useCommandView'

interface TopicMenuOptions extends TopicActionContext {
  notesPath: string
}
type Dispatch = (command: string, destination?: string) => void | Promise<void>

async function runTopicCommand(
  { topic, t, notesPath }: TopicMenuOptions,
  command: string,
  destination: string | undefined,
  dispatch: Dispatch
) {
  switch (command) {
    case 'topic.copy.markdown':
      return copyTopicAsMarkdown(topic)
    case 'topic.copy.plain-text':
      return copyTopicAsPlainText(topic)
    case 'topic.export.joplin': {
      const { exportMarkdownToJoplin } = await import('@renderer/services/ExportService')
      const topicMessages = await getTopicMessages(topic.id)
      void exportMarkdownToJoplin(topic.name, topicMessages)
      return
    }
    case 'topic.export.markdown': {
      const { exportTopicAsMarkdown } = await import('@renderer/services/ExportService')
      return exportTopicAsMarkdown(topic, false, undefined, chooseImageExportMode)
    }
    case 'topic.export.markdown-reason': {
      const { exportTopicAsMarkdown } = await import('@renderer/services/ExportService')
      return exportTopicAsMarkdown(topic, true, undefined, chooseImageExportMode)
    }
    case 'topic.export.markdown-full': {
      const { exportTopicAsMarkdown } = await import('@renderer/services/ExportService')
      return exportTopicAsMarkdown(topic, true, undefined, chooseImageExportMode, true)
    }
    case 'topic.export.notion': {
      const { exportTopicToNotion } = await import('@renderer/services/ExportService')
      await exportTopicToNotion(topic)
      return
    }
    case 'topic.export.obsidian': {
      const { default: ObsidianExportPopup } = await import('@renderer/components/ObsidianExportPopup')
      await ObsidianExportPopup.show({ title: topic.name, topic, processingMethod: '3' })
      return
    }
    case 'topic.export.siyuan': {
      const { exportMarkdownToSiyuan, topicToMarkdown } = await import('@renderer/services/ExportService')
      const markdown = await topicToMarkdown(topic)
      void exportMarkdownToSiyuan(topic.name, markdown)
      return
    }
    case 'topic.export.word': {
      const { topicToMarkdown } = await import('@renderer/services/ExportService')
      const markdown = await topicToMarkdown(topic)
      void ipcApi.request('export.word.from_markdown', {
        markdown,
        fileName: removeSpecialCharactersForFileName(topic.name)
      })
      return
    }
    case 'topic.export.yuque': {
      const { exportMarkdownToYuque, topicToMarkdown } = await import('@renderer/services/ExportService')
      const markdown = await topicToMarkdown(topic)
      void exportMarkdownToYuque(topic.name, markdown)
      return
    }
    case 'topic.save-knowledge': {
      try {
        const { default: SaveToKnowledgePopup } = await import('@renderer/components/SaveToKnowledgePopup')
        const result = await SaveToKnowledgePopup.showForTopic(topic)
        if (result?.success) {
          toast.success(t('chat.save.topic.knowledge.success', { count: result.savedCount }))
        }
      } catch {
        toast.error(t('chat.save.topic.knowledge.error.save_failed'))
      }
      return
    }
    case 'topic.save-notes': {
      const { exportTopicToNotes } = await import('@renderer/services/ExportService')
      return exportTopicToNotes(topic, notesPath)
    }

    default:
      return dispatch(command, destination)
  }
}

function invocation(state: TopicMenuOptions, dispatch: Dispatch, id: string, args: unknown) {
  const action = resolveTopicCommand(state, typeof args === 'string' ? args : id)
  if (!action || id !== action.command) return
  const confirm = id === 'topic.clear-messages' ? clearTopicConfirmation(state) : undefined
  return { confirm, run: () => runTopicCommand(state, id, action.destination, dispatch) }
}

export function useTopicMenuActions(state: TopicMenuOptions, dispatch: Dispatch) {
  const sidebarAvailable = useSidebarAvailable()
  state = sidebarAvailable ? state : { ...state, canToggleSidebar: false }
  const target = useCommandView(
    { topicId: state.topic.id, assistantId: state.topic.assistantId ?? undefined },
    topicCommandIds,
    (id, args) => invocation(state, dispatch, id, args)
  )
  return { target, getMenuActions: () => resolveTopicMenuActions(state) }
}

interface HistoryTopic {
  state: TopicMenuOptions
  dispatch: Dispatch
}
type Rename = { isRenaming: boolean; onStartRename: () => void }

export function useTopicMenuPreset<TItem>({ getActionContext }: { getActionContext: (item: TItem) => HistoryTopic }) {
  const sidebarAvailable = useSidebarAvailable()
  const getState = useCallback(
    (state: TopicMenuOptions, isRenaming: boolean) => ({
      ...state,
      isRenaming,
      canToggleSidebar: sidebarAvailable && state.canToggleSidebar
    }),
    [sidebarAvailable]
  )
  const getActions = useCallback(
    (item: TItem, { isRenaming }: Rename) =>
      resolveTopicMenuActions(getState(getActionContext(item).state, isRenaming)),
    [getActionContext, getState]
  )
  const onAction = useCallback(
    async (item: TItem, action: ResolvedAction, { isRenaming, onStartRename }: Rename) => {
      const { state, dispatch } = getActionContext(item)
      await invocation(
        getState(state, isRenaming),
        (id, destination) => {
          switch (id) {
            case 'topic.rename':
              return onStartRename()
            case 'topic.copy.image':
              void EventEmitter.emit(EVENT_NAMES.COPY_TOPIC_IMAGE, state.topic)
              return
            case 'topic.export.image':
              void EventEmitter.emit(EVENT_NAMES.EXPORT_TOPIC_IMAGE, state.topic)
              return
            default:
              return dispatch(id, destination)
          }
        },
        action.commandId ?? action.id,
        action.id
      )?.run()
    },
    [getActionContext, getState]
  )
  return useMemo(() => ({ getActions, onAction }), [getActions, onAction])
}
