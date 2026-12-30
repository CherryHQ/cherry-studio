import { type RefObject, useRef, useState } from 'react'

import type { MessageListActions } from '@renderer/components/chat/messages/types'
import { useNotesSettings } from '@renderer/hooks/useNotesSettings'
import { ipcApi } from '@renderer/ipc'
import { chooseImageExportMode } from '@renderer/services/imageExportModeChooser'
import type {
  ExportMessages,
  ExportMessagesToObsidian,
  MessageExportTarget,
  MessageExportView
} from '@renderer/types/messageExport'

type MessageExportActions = Pick<
  MessageListActions,
  | 'saveTextFile'
  | 'saveImage'
  | 'saveToKnowledge'
  | 'exportMessageAsMarkdown'
  | 'exportToNotes'
  | 'exportToWord'
  | 'exportToNotion'
  | 'exportToYuque'
  | 'exportToObsidian'
  | 'exportToJoplin'
  | 'exportToSiyuan'
>

interface MessageExportActionParams {
  topicName?: string
  exportToObsidian: ExportMessagesToObsidian
}

interface MessageExportActionDeps {
  topicName?: string
  showObsidianExport: ExportMessagesToObsidian
  notesPath: string
}

function saveTextFile(fileName: string, content: string) {
  return window.api.file.save(fileName, content)
}

function saveImage(fileName: string, dataUrl: string) {
  return window.api.file.saveImage(fileName, dataUrl)
}

async function exportToWord(markdown: string, title: string) {
  await ipcApi.request('export.word.from_markdown', { markdown, fileName: title })
}

async function saveToKnowledge(message: MessageExportView) {
  const { default: SaveToKnowledgePopup } = await import('@renderer/components/SaveToKnowledgePopup')
  void SaveToKnowledgePopup.showForMessage(message)
}

async function exportToNotion(message: MessageExportView) {
  const { exportMessageToNotion, getMessageTitle, messageToMarkdown } = await import('@renderer/services/ExportService')
  const title = await getMessageTitle(message)
  const markdown = await messageToMarkdown(message)
  await exportMessageToNotion(title, markdown, message)
}

function createMessageExportActions(
  depsRef: RefObject<MessageExportActionDeps>
): MessageExportActions & { exportMessages: ExportMessages } {
  const exportContent = async (messages: MessageExportView[], target: MessageExportTarget, title?: string) => {
    const { exportMessagesToTarget } = await import('@renderer/services/ExportService')
    return exportMessagesToTarget(messages, target, {
      title,
      exportToObsidian: depsRef.current.showObsidianExport,
      chooseImageMode: chooseImageExportMode
    })
  }

  return {
    saveTextFile,
    saveImage,
    saveToKnowledge,
    exportMessageAsMarkdown: async (message, includeReasoning) => {
      await exportContent([message], includeReasoning ? 'markdown-reason' : 'markdown')
    },
    exportMessages: (messages, target) =>
      exportContent(messages, target, depsRef.current.topicName?.trim() || undefined),
    exportToNotes: async (message) => {
      const { exportMessageToNotes, getMessageTitle, messageToMarkdown } =
        await import('@renderer/services/ExportService')
      const title = await getMessageTitle(message)
      const markdown = await messageToMarkdown(message)
      return exportMessageToNotes(title, markdown, depsRef.current.notesPath)
    },
    exportToWord,
    exportToNotion,
    exportToYuque: async (message) => {
      await exportContent([message], 'yuque')
    },
    exportToObsidian: async (message) => {
      await exportContent([message], 'obsidian', depsRef.current.topicName || 'Untitled')
    },
    exportToJoplin: async (message) => {
      await exportContent([message], 'joplin')
    },
    exportToSiyuan: async (message) => {
      await exportContent([message], 'siyuan')
    }
  }
}

export function useMessageExportActions({
  topicName,
  exportToObsidian: showObsidianExport
}: MessageExportActionParams): MessageExportActions & { exportMessages: ExportMessages } {
  const { notesPath } = useNotesSettings()
  const depsRef = useRef<MessageExportActionDeps>({ topicName, showObsidianExport, notesPath })
  depsRef.current = { topicName, showObsidianExport, notesPath }
  const [actions] = useState(() => createMessageExportActions(depsRef))
  return actions
}
