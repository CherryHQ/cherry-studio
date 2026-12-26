import { memo, type ReactNode, useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useRightPanelPresentationMaximized } from '@renderer/components/chat/panes/Shell'
import type { ComposerContextValue } from '@renderer/components/composer/ComposerContext'
import ConversationComposerSlot from '@renderer/components/composer/ConversationComposerSlot'
import AgentComposer, {
  type AgentComposerLaunchOptions,
  MissingAgentHomeComposer
} from '@renderer/components/composer/variants/AgentComposer'
import { useAgentSessionStreamTopic } from '@renderer/hooks/agent/useAgentSessionStreamTopic'
import { useIsMinimalHome } from '@renderer/hooks/useMinimalMode'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { GetAgentResponse } from '@renderer/types/agent'
import type { AgentSessionFollowup } from '@shared/ai/agentSessionFollowups'
import type { Model } from '@shared/data/types/model'

import { ClaudeCodeDownloadStatus } from './ClaudeCodeDownloadStatus'
import { useOptionalAgentRightPaneActions } from './components/AgentRightPane'
import type { AgentChatRuntimeState } from './useAgentChatRuntimeState'
import { useClaudeCodeBinary } from './useClaudeCodeBinary'

interface AgentComposerSlotProps {
  agentId?: string
  agentType?: GetAgentResponse['type']
  isMultiSelectMode: boolean
  sessionId: string
  sendMessage: AgentChatRuntimeState['sendMessage']
  stop: AgentChatRuntimeState['stop']
  isStreaming: boolean
  sendDisabled: boolean
  onAgentChange?: (agentId: string | null) => void | Promise<void>
  agentChanging?: boolean
  onModelSelect?: (model: Model | undefined) => void | Promise<void>
  onCreateEmptySession?: () => void | Promise<unknown>
  composerContext: ComposerContextValue
  composerLaunchOptions?: AgentComposerLaunchOptions
  editing?: AgentChatRuntimeState['editing']
  editBusy?: boolean
  cancelEditing: () => void
  resendEditedMessage: AgentChatRuntimeState['sendMessage']
  steerWhileBusy?: boolean
  aboveControls?: ReactNode
  belowControls?: ReactNode
}

function AgentComposerSlot({
  agentId,
  agentType,
  isMultiSelectMode,
  sessionId,
  sendMessage,
  stop,
  isStreaming,
  sendDisabled,
  onAgentChange,
  agentChanging,
  onModelSelect,
  onCreateEmptySession,
  composerContext,
  composerLaunchOptions,
  editing,
  editBusy,
  cancelEditing,
  resendEditedMessage,
  steerWhileBusy,
  aboveControls,
  belowControls
}: AgentComposerSlotProps) {
  const streamTopic = useAgentSessionStreamTopic(sessionId)
  const binary = useClaudeCodeBinary(agentType === 'claude-code')
  const maximized = useRightPanelPresentationMaximized()
  const minimalHome = useIsMinimalHome()
  const compactWhenSingleLine = maximized || minimalHome
  const rightPaneActions = useOptionalAgentRightPaneActions()
  const { t } = useTranslation()
  const [queuedEdit, setQueuedEdit] = useState<{
    sessionId: string
    topicId: string
    item: AgentSessionFollowup
    token: string
  }>()
  const acquiringQueuedEdit = useRef(false)
  const activeQueuedEdit = queuedEdit?.sessionId === sessionId ? queuedEdit : undefined
  const startQueuedEdit = useCallback(
    async (topicId: string, item: AgentSessionFollowup) => {
      if (acquiringQueuedEdit.current || activeQueuedEdit) return
      acquiringQueuedEdit.current = true
      const token = crypto.randomUUID()
      try {
        const started = await ipcApi.request('ai.agent.session.change_followups', {
          topicId,
          change: { type: 'begin-edit', inputId: item.id, revision: item.revision, token }
        })
        if (started) setQueuedEdit({ sessionId, topicId, item, token })
        else toast.warning(t('chat.input.followup_queue.stale'))
      } catch {
        toast.error(t('common.save_failed'))
      } finally {
        acquiringQueuedEdit.current = false
      }
    },
    [activeQueuedEdit, sessionId, t]
  )
  const cancelQueuedEdit = useCallback(async () => {
    if (!activeQueuedEdit) return
    const { topicId, item, token } = activeQueuedEdit
    try {
      await ipcApi.request('ai.agent.session.change_followups', {
        topicId,
        change: { type: 'cancel-edit', inputId: item.id, token }
      })
      setQueuedEdit((current) => (current === activeQueuedEdit ? undefined : current))
    } catch {
      toast.error(t('common.save_failed'))
    }
  }, [activeQueuedEdit, t])
  const saveQueuedEdit = useCallback<AgentChatRuntimeState['sendMessage']>(
    async (_, options) => {
      const parts = options?.body?.userMessageParts
      if (!activeQueuedEdit || !parts) return false
      const { topicId, item, token } = activeQueuedEdit
      const saved = await ipcApi.request('ai.agent.session.change_followups', {
        topicId,
        change: { type: 'edit', inputId: item.id, revision: item.revision, token, parts }
      })
      if (saved) setQueuedEdit((current) => (current === activeQueuedEdit ? undefined : current))
      else toast.warning(t('chat.input.followup_queue.stale'))
      return saved
    },
    [activeQueuedEdit, t]
  )
  const editTarget = useMemo(
    () =>
      editing ??
      (activeQueuedEdit && {
        messageId: activeQueuedEdit.item.id,
        parts: activeQueuedEdit.item.parts
      }),
    [activeQueuedEdit, editing]
  )
  const isQueuedEdit = !editing && !!activeQueuedEdit
  const onCancelEdit = isQueuedEdit ? cancelQueuedEdit : cancelEditing
  const editLaunchOptions = useMemo<AgentComposerLaunchOptions | undefined>(
    () =>
      editTarget
        ? {
            initialDraft: { text: '', tokens: [] },
            initialParts: editTarget.parts,
            editing: {
              messageId: editTarget.messageId,
              onCancel: onCancelEdit,
              sendLabel: t(isQueuedEdit ? 'common.save' : 'agent.edit_resend.save')
            }
          }
        : undefined,
    [editTarget, isQueuedEdit, onCancelEdit, t]
  )
  const renderComposer = (isEditing = false) =>
    agentId ? (
      <AgentComposer
        agentId={agentId}
        sessionId={sessionId}
        externalContextControls
        canChangeModel={!isEditing}
        onModelSelect={onModelSelect}
        sendMessage={isEditing ? (isQueuedEdit ? saveQueuedEdit : resendEditedMessage) : sendMessage}
        stop={stop}
        isStreaming={!isEditing && isStreaming}
        sendDisabled={binary.blocked || sendDisabled || (isEditing && !isQueuedEdit && (isStreaming || editBusy))}
        onCreateEmptySession={isEditing ? undefined : onCreateEmptySession}
        compactWhenSingleLine={compactWhenSingleLine}
        previewInputFile={
          rightPaneActions?.canPreviewInputFileInRightPane ? rightPaneActions.previewInputFileInRightPane : undefined
        }
        onLocateFileRange={rightPaneActions?.canOpenArtifactFile ? rightPaneActions.openArtifactFile : undefined}
        launchOptions={isEditing ? editLaunchOptions : composerLaunchOptions}
        onEditQueuedFollowup={editing ? undefined : startQueuedEdit}
        steerWhileBusy={steerWhileBusy}
        aboveControls={isEditing ? undefined : aboveControls}
        belowControls={isEditing ? undefined : belowControls}
      />
    ) : (
      <MissingAgentHomeComposer onAgentChange={onAgentChange} agentChanging={agentChanging} />
    )
  const context: ComposerContextValue = {
    ...composerContext,
    overrides: [
      ...(composerContext.overrides ?? []),
      ...(editTarget && agentId
        ? [{ id: `edit:${editTarget.messageId}`, priority: 10, render: () => renderComposer(true) }]
        : [])
    ]
  }

  return (
    <>
      {!isMultiSelectMode && binary.blocked && (
        <ClaudeCodeDownloadStatus status={binary.status} onRetry={binary.retry} onCancel={binary.cancel} />
      )}
      <ConversationComposerSlot
        topicId={streamTopic}
        composerContext={context}
        fallback={!isMultiSelectMode && renderComposer()}
      />
    </>
  )
}

export default memo(AgentComposerSlot)
