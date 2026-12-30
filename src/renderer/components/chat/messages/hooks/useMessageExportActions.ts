import { type RefObject, useLayoutEffect, useState } from 'react'

import { preferenceService } from '@data/PreferenceService'
import type { MessageListActions } from '@renderer/components/chat/messages/types'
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

async function exportToNotes(message: MessageExportView) {
  const [{ exportMessageToNotes, getMessageTitle, messageToMarkdown }, notesPath] = await Promise.all([
    import('@renderer/services/ExportService'),
    preferenceService.get('feature.notes.path')
  ])
  const [title, markdown] = await Promise.all([getMessageTitle(message), messageToMarkdown(message)])
  return exportMessageToNotes(title, markdown, notesPath)
}

async function exportToNotion(message: MessageExportView) {
  const { exportMessageToNotion, getMessageTitle, messageToMarkdown } = await import('@renderer/services/ExportService')
  const [title, markdown] = await Promise.all([getMessageTitle(message), messageToMarkdown(message)])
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
    exportToNotes,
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
  const [depsRef] = useState<{ current: MessageExportActionDeps }>(() => ({
    current: { topicName, showObsidianExport }
  }))
  useLayoutEffect(() => {
    depsRef.current = { topicName, showObsidianExport }
  }, [depsRef, showObsidianExport, topicName])
  const [actions] = useState(() => createMessageExportActions(depsRef))
  return actions
}
