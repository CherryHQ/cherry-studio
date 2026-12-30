import { useLayoutEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import type { useUpdateSession } from '@renderer/hooks/agent/useSession'
import { useConversationExportMenuOptions } from '@renderer/hooks/chat/useConversationExportMenuOptions'
import { useNotesSettings } from '@renderer/hooks/useNotesSettings'
import { finishTopicRenaming, startTopicRenaming } from '@renderer/hooks/useTopic'
import { ipcApi } from '@renderer/ipc'
import type { AgentSessionExportOptions } from '@renderer/services/agentSessionExport'
import { showImageActionFeedback } from '@renderer/services/imageActionFeedback'
import { toast } from '@renderer/services/toast'
import { fetchMessagesSummary } from '@renderer/utils/aiGeneration'
import { getPrimarySessionWorkdir } from '@renderer/utils/chat/sessionListHelpers'
import { removeSpecialCharactersForFileName } from '@renderer/utils/file'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

import {
  type AgentSessionImageActionRequest,
  type AgentSessionImageActionType,
  requestAgentSessionImageAction
} from '../../messages/agentSessionImageActionBus'
import type { SessionItemMenuActions } from './SessionItem'

const logger = loggerService.withContext('AgentSessions')

interface UseSessionItemMenuActionsOptions {
  getSessionExportOptions: (session: AgentSessionEntity) => AgentSessionExportOptions
  queueImageCaptureTarget: (request: AgentSessionImageActionRequest, session: AgentSessionEntity) => void
  updateSession: ReturnType<typeof useUpdateSession>['updateSession']
}

interface SessionItemMenuActionDeps extends UseSessionItemMenuActionsOptions {
  readonly notesPath: string
  readonly t: ReturnType<typeof useTranslation>['t']
}

function createSessionItemMenuActions(depsRef: { readonly current: SessionItemMenuActionDeps }) {
  const handleAutoRenameSession = async (session: AgentSessionEntity) => {
    const { getAgentSessionMessagesForExport } = await import('@renderer/services/agentSessionExport')
    const messages = await getAgentSessionMessagesForExport(session)
    if (messages.length < 2) return

    const topicId = buildAgentSessionTopicId(session.id)
    startTopicRenaming(topicId)
    try {
      const { text: summaryText, error: summaryError } = await fetchMessagesSummary({ messages })
      const { t, updateSession } = depsRef.current
      if (summaryText) {
        await updateSession(
          { id: session.id, name: summaryText, isNameManuallyEdited: false },
          { showSuccessToast: false }
        )
      } else if (summaryError) {
        const title = t('message.error.fetchTopicName')
        if (typeof summaryError === 'string') toast.error(`${title}: ${summaryError}`)
        else toast.errorFromException(summaryError, { title })
      }
    } finally {
      finishTopicRenaming(topicId)
    }
  }

  const handleSessionImageAction = (type: AgentSessionImageActionType, session: AgentSessionEntity) => {
    const { queueImageCaptureTarget, t } = depsRef.current
    const request = requestAgentSessionImageAction(type, session)
    showImageActionFeedback(type, request, 'agent-session-image-export', t)
    queueImageCaptureTarget(request, session)
  }

  const handleSaveSessionToNotes = async (session: AgentSessionEntity) => {
    const [{ agentSessionToMarkdown, getAgentSessionExportTitle }, { exportContentToNotes }] = await Promise.all([
      import('@renderer/services/agentSessionExport'),
      import('@renderer/services/ExportService')
    ])
    const { getSessionExportOptions, notesPath } = depsRef.current
    const title = getAgentSessionExportTitle(session)
    const markdown = await agentSessionToMarkdown(session, undefined, undefined, getSessionExportOptions(session))
    await exportContentToNotes(title, markdown, notesPath)
  }

  const handleSaveSessionToKnowledge = async (session: AgentSessionEntity) => {
    try {
      const [{ getAgentSessionExportTitle, getAgentSessionMessagesForExport }, { default: SaveToKnowledgePopup }] =
        await Promise.all([
          import('@renderer/services/agentSessionExport'),
          import('@renderer/components/SaveToKnowledgePopup')
        ])
      const { getSessionExportOptions, t } = depsRef.current
      const title = getAgentSessionExportTitle(session)
      const messages = await getAgentSessionMessagesForExport(session, getSessionExportOptions(session))
      const result = await SaveToKnowledgePopup.showForMessages(messages, title)
      if (result?.success) {
        toast.success(t('chat.save.topic.knowledge.success', { count: result.savedCount }))
      }
    } catch (err) {
      logger.error('Failed to save agent session to knowledge base', { err, sessionId: session.id })
      toast.error(depsRef.current.t('chat.save.topic.knowledge.error.save_failed'))
    }
  }

  const handleCopySessionMarkdown = async (session: AgentSessionEntity) => {
    const { copyAgentSessionAsMarkdown } = await import('@renderer/services/agentSessionExport')
    return copyAgentSessionAsMarkdown(session, depsRef.current.getSessionExportOptions(session))
  }

  const handleCopySessionPlainText = async (session: AgentSessionEntity) => {
    const { copyAgentSessionAsPlainText } = await import('@renderer/services/agentSessionExport')
    return copyAgentSessionAsPlainText(session, depsRef.current.getSessionExportOptions(session))
  }

  const copySessionText = async (text: string, field: 'title' | 'id' | 'workspacePath', sessionId: string) => {
    const { t } = depsRef.current
    try {
      await navigator.clipboard.writeText(text)
      toast.success(t('message.copy.success'))
    } catch (error) {
      logger.error('Failed to copy agent session metadata', error as Error, { field, sessionId })
      toast.error(t('common.copy_failed'))
    }
  }

  const handleCopySessionTitle = async (session: AgentSessionEntity) => {
    const title = session.name.trim() || depsRef.current.t('agent.session.new')
    await copySessionText(title, 'title', session.id)
  }

  const handleCopySessionId = async (session: AgentSessionEntity) => {
    await copySessionText(session.id, 'id', session.id)
  }

  const handleCopySessionWorkspacePath = async (session: AgentSessionEntity) => {
    const workspacePath = getPrimarySessionWorkdir(session)
    if (!workspacePath) return
    await copySessionText(workspacePath, 'workspacePath', session.id)
  }

  const handleExportSessionMarkdown = async (session: AgentSessionEntity) => {
    const { exportAgentSessionAsMarkdown } = await import('@renderer/services/agentSessionExport')
    return exportAgentSessionAsMarkdown(session, undefined, undefined, depsRef.current.getSessionExportOptions(session))
  }

  const handleExportSessionMarkdownReason = async (session: AgentSessionEntity) => {
    const { exportAgentSessionAsMarkdown } = await import('@renderer/services/agentSessionExport')
    return exportAgentSessionAsMarkdown(session, true, undefined, depsRef.current.getSessionExportOptions(session))
  }

  const handleExportSessionWord = async (session: AgentSessionEntity) => {
    const { agentSessionToMarkdown, getAgentSessionExportTitle } = await import('@renderer/services/agentSessionExport')
    const title = getAgentSessionExportTitle(session)
    const markdown = await agentSessionToMarkdown(
      session,
      undefined,
      undefined,
      depsRef.current.getSessionExportOptions(session)
    )
    await ipcApi.request('export.word.from_markdown', {
      markdown,
      fileName: removeSpecialCharactersForFileName(title)
    })
  }

  const handleExportSessionNotion = async (session: AgentSessionEntity) => {
    const [{ getAgentSessionExportTitle, getAgentSessionMessagesForExport }, { exportMessagesToNotion }] =
      await Promise.all([import('@renderer/services/agentSessionExport'), import('@renderer/services/ExportService')])
    const title = getAgentSessionExportTitle(session)
    const messages = await getAgentSessionMessagesForExport(session, depsRef.current.getSessionExportOptions(session))
    await exportMessagesToNotion(title, messages)
  }

  const handleExportSessionYuque = async (session: AgentSessionEntity) => {
    const [{ agentSessionToMarkdown, getAgentSessionExportTitle }, { exportMarkdownToYuque }] = await Promise.all([
      import('@renderer/services/agentSessionExport'),
      import('@renderer/services/ExportService')
    ])
    const title = getAgentSessionExportTitle(session)
    const markdown = await agentSessionToMarkdown(
      session,
      undefined,
      undefined,
      depsRef.current.getSessionExportOptions(session)
    )
    await exportMarkdownToYuque(title, markdown)
  }

  const handleExportSessionObsidian = async (session: AgentSessionEntity) => {
    const [{ getAgentSessionExportTitle, getAgentSessionMessagesForExport }, { default: ObsidianExportPopup }] =
      await Promise.all([
        import('@renderer/services/agentSessionExport'),
        import('@renderer/components/ObsidianExportPopup')
      ])
    const title = getAgentSessionExportTitle(session)
    const messages = await getAgentSessionMessagesForExport(session, depsRef.current.getSessionExportOptions(session))
    await ObsidianExportPopup.show({ title: title.replace(/\\/g, '_'), messages, processingMethod: '3' })
  }

  const handleExportSessionJoplin = async (session: AgentSessionEntity) => {
    const [{ getAgentSessionExportTitle, getAgentSessionMessagesForExport }, { exportMarkdownToJoplin }] =
      await Promise.all([import('@renderer/services/agentSessionExport'), import('@renderer/services/ExportService')])
    const title = getAgentSessionExportTitle(session)
    const messages = await getAgentSessionMessagesForExport(session, depsRef.current.getSessionExportOptions(session))
    await exportMarkdownToJoplin(title, messages)
  }

  const handleExportSessionSiyuan = async (session: AgentSessionEntity) => {
    const [{ agentSessionToMarkdown, getAgentSessionExportTitle }, { exportMarkdownToSiyuan }] = await Promise.all([
      import('@renderer/services/agentSessionExport'),
      import('@renderer/services/ExportService')
    ])
    const title = getAgentSessionExportTitle(session)
    const markdown = await agentSessionToMarkdown(
      session,
      undefined,
      undefined,
      depsRef.current.getSessionExportOptions(session)
    )
    await exportMarkdownToSiyuan(title, markdown)
  }

  const handlers: Record<string, (session: AgentSessionEntity) => void | Promise<void>> = {
    'session.auto-rename': handleAutoRenameSession,
    'session.save-notes': handleSaveSessionToNotes,
    'session.save-knowledge': handleSaveSessionToKnowledge,
    'session.export.image': (session) => handleSessionImageAction('export', session),
    'session.export.markdown': handleExportSessionMarkdown,
    'session.export.markdown-reason': handleExportSessionMarkdownReason,
    'session.export.word': handleExportSessionWord,
    'session.export.notion': handleExportSessionNotion,
    'session.export.yuque': handleExportSessionYuque,
    'session.export.obsidian': handleExportSessionObsidian,
    'session.export.joplin': handleExportSessionJoplin,
    'session.export.siyuan': handleExportSessionSiyuan,
    'session.copy.image': (session) => handleSessionImageAction('copy', session),
    'session.copy.markdown': handleCopySessionMarkdown,
    'session.copy.plain-text': handleCopySessionPlainText,
    'session.copy.title': handleCopySessionTitle,
    'session.copy.id': handleCopySessionId,
    'session.copy.workspace-path': handleCopySessionWorkspacePath
  }

  return {
    supported: new Set(Object.keys(handlers)),
    execute: (command: string, session: AgentSessionEntity) => handlers[command]?.(session)
  }
}

export function useSessionItemMenuActions({
  getSessionExportOptions,
  queueImageCaptureTarget,
  updateSession
}: UseSessionItemMenuActionsOptions) {
  const { t } = useTranslation()
  const { notesPath } = useNotesSettings()
  const exportMenuOptions = useConversationExportMenuOptions()

  const [depsRef] = useState<{ current: SessionItemMenuActionDeps }>(() => ({
    current: { getSessionExportOptions, notesPath, queueImageCaptureTarget, t, updateSession }
  }))
  useLayoutEffect(() => {
    depsRef.current = { getSessionExportOptions, notesPath, queueImageCaptureTarget, t, updateSession }
  }, [depsRef, getSessionExportOptions, notesPath, queueImageCaptureTarget, t, updateSession])
  const [actions] = useState(() => createSessionItemMenuActions(depsRef))

  return useMemo<SessionItemMenuActions>(
    () => ({
      exportMenuOptions,
      supported: actions.supported,
      execute: actions.execute
    }),
    [actions, exportMenuOptions]
  )
}
