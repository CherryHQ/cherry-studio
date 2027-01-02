import type { FC } from 'react'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import { ChatSidePaddingProvider } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import { createComposerUserMessageParts } from '@renderer/components/composer/composerDraft'
import type { ComposerSerializedDraft } from '@renderer/components/composer/tokens'
import {
  AgentComposerStateProvider,
  EMPTY_AGENT_COMPOSER_DELIVERIES
} from '@renderer/components/composer/variants/agent/AgentComposerStateContext'
import {
  type AgentComposerDraftCache,
  getAgentDraftCacheKey,
  toConversationDraft
} from '@renderer/components/composer/variants/agent/agentDraftCache'
import { DiscardChangesDialog } from '@renderer/components/DiscardChangesDialog'
import { useAgent } from '@renderer/hooks/agent/useAgent'
import { useAgentSessionStreamTopic } from '@renderer/hooks/agent/useAgentSessionStreamTopic'
import { useAgentWorkspaceStatus } from '@renderer/hooks/agent/useAgentWorkspaceWarning'
import { useSession } from '@renderer/hooks/agent/useSession'
import { useModelById } from '@renderer/hooks/useModel'
import { useTopicStreamStatus } from '@renderer/hooks/useTopicStreamStatus'
import { ipcApi } from '@renderer/ipc'
import AgentComposerSlot from '@renderer/pages/agents/AgentComposerSlot'
import AgentSessionMessages from '@renderer/pages/agents/components/AgentSessionMessages'
import { useAgentChatRuntimeState } from '@renderer/pages/agents/useAgentChatRuntimeState'
import { handOffAgentDraft } from '@renderer/services/agentDraftHandoff'
import { composerDraftService } from '@renderer/services/ComposerDraftService'
import { toast } from '@renderer/services/toast'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { classifyTurn } from '@shared/ai/transport'
import type { CherryUIMessage } from '@shared/data/types/message'

import {
  countTurnSteps,
  getSelectionAgentTurnStatus,
  usePendingMcpInteraction,
  useSelectionAgentSummary
} from '../useSelectionAgentSummary'
import { useSelectionAgentWindowRules } from '../useSelectionAgentWindowRules'
import { SelectionAgentHeader } from './SelectionAgentHeader'

const logger = loggerService.withContext('SelectionAgentConversation')

const NO_RESERVED_MESSAGES: CherryUIMessage[] = []

function hasDraftContent(draft: AgentComposerDraftCache | undefined) {
  return Boolean(draft && (draft.text.trim() || draft.tokens.length || draft.files.length))
}

// Even with the composer's bottom margin, so the small window has one inset on every edge.
const SIDE_PADDING_PX = 12
// Ends message text at the composer's send button, balancing the avatar column on the left.
const MESSAGE_END_INSET_PX = 12

interface SelectionAgentConversationProps {
  sessionId: string
  firstMessage: ComposerSerializedDraft
  isPinned: boolean
  onTogglePin: () => void
  opacity: number
  onOpacityChange: (opacity: number) => void
}

/** The session's messages and composer, sending the first message once the agent can run it. */
export const SelectionAgentConversation: FC<SelectionAgentConversationProps> = ({
  sessionId,
  firstMessage,
  ...headerProps
}) => {
  const { t } = useTranslation()
  const { session } = useSession(sessionId)
  const { agent, isLoading: agentLoading } = useAgent(session?.agentId ?? null)
  const { model, isLoading: modelLoading } = useModelById(session?.model ?? agent?.model)
  const workspacePath =
    session?.workspace?.type === 'user' ? (session.environment?.path ?? session.workspace.path) : undefined
  const { warning: workspaceWarning } = useAgentWorkspaceStatus(workspacePath, true, 0, sessionId)
  const runtime = useAgentChatRuntimeState({
    sessionId,
    modelId: model?.id,
    agentType: agent?.type,
    sessionMessagesEnabled: Boolean(session),
    sessionHistoryFetchOnMount: true,
    reservedMessages: NO_RESERVED_MESSAGES
  })

  // A recreated Cherry Assistant may still have no usable model; the first message waits until one is set.
  const missingModel = Boolean(agent && !agentLoading && !modelLoading && !model)
  const firstMessageSentRef = useRef(false)
  const { sendMessage } = runtime
  const sendText = useCallback((text: string) => sendMessage({ text }), [sendMessage])
  useEffect(() => {
    if (firstMessageSentRef.current || !session || !agent || !model) return
    firstMessageSentRef.current = true
    const userMessageParts = createComposerUserMessageParts(firstMessage)
    void sendMessage({ text: firstMessage.text }, { body: { agentId: agent.id, sessionId, userMessageParts } }).then(
      // A rejected send saved nothing, so the composer gets the message back to retry.
      (sent) => sent || handOffAgentDraft(sessionId, { ...firstMessage, files: [], knowledgeBaseIds: [] })
    )
  }, [agent, firstMessage, model, sendMessage, session, sessionId])

  // Until the first turn shows up the window is still starting, even though nothing streams yet.
  const topicId = useAgentSessionStreamTopic(sessionId)
  const { status, awaitingApprovalAnchors } = useTopicStreamStatus(topicId)
  const [turnSeen, setTurnSeen] = useState(false)
  if (status && !turnSeen) setTurnSeen(true)
  const turn = classifyTurn(status)
  // An MCP approval can outlive its stream, which ends as done while the anchor still waits.
  const awaitingApproval = turn.isAwaitingApproval || awaitingApprovalAnchors.length > 0
  const needsInput = usePendingMcpInteraction(topicId)
  const waitsOnUser = awaitingApproval || needsInput
  const key = getAgentDraftCacheKey(sessionId)
  const hasDraft = useSyncExternalStore(
    useCallback((notify) => composerDraftService.subscribe(key, notify), [key]),
    () => hasDraftContent(composerDraftService.read(key))
  )
  const [handingOff, setHandingOff] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  useSelectionAgentWindowRules({
    // An edit of a sent message is unsaved work too, though it never reaches the draft cache.
    idle: turnSeen && !turn.isTurnActive && !waitsOnUser && !hasDraft && !runtime.editing && !confirmDiscard,
    collapsible: !turnSeen || turn.isTurnActive || waitsOnUser,
    // The main window takes focus during a hand-off; collapsing on that blur would strand a capsule.
    pinned: headerProps.isPinned || handingOff || confirmDiscard,
    onEscape: turn.isStreamLive && !confirmDiscard ? () => void runtime.stop() : undefined
  })
  useSelectionAgentSummary(
    agent
      ? {
          agentName: agent.name,
          agentAvatar: getAgentAvatarFromConfiguration(agent.configuration, undefined, agent.id),
          sessionTitle: session?.name || undefined,
          status: getSelectionAgentTurnStatus({ turnSeen, status, awaitingApproval, needsInput }),
          steps: countTurnSteps(runtime.uiMessages, runtime.partsByMessageId)
        }
      : null
  )

  // The main window composer receives the unsent draft; this window closes only once it has landed.
  const openInMainWindow = async () => {
    setConfirmDiscard(false)
    setHandingOff(true)
    try {
      const draft = composerDraftService.read(key)
      await ipcApi.request('navigation.focus_or_open_conversation', {
        target: { conversationType: 'agent', conversationId: sessionId },
        title: session?.name || agent?.name || '',
        ...(draft && hasDraftContent(draft) && { draft: await toConversationDraft(draft) })
      })
      void ipcApi.request('window.close')
    } catch (error) {
      setHandingOff(false)
      logger.error('Failed to open the session in the main window', error as Error)
      toast.error(t('selection.agent.open_in_main_window_failed'))
    }
  }

  return (
    <ChatSidePaddingProvider sidePaddingPx={SIDE_PADDING_PX} messageEndInsetPx={MESSAGE_END_INSET_PX}>
      <div className="flex h-full min-h-0 flex-col">
        <SelectionAgentHeader
          avatar={
            agent ? (
              <AssistantAvatarImage
                src={agent.avatarSrc}
                alt=""
                size={22}
                className="rounded-sm object-cover"
                fallback={getAgentAvatarFromConfiguration(agent.configuration, undefined, agent.id)}
              />
            ) : undefined
          }
          title={agent?.name ?? ''}
          subtitle={session?.name || undefined}
          onOpenInMainWindow={() => {
            if (runtime.editing || composerDraftService.hasEdit(key)) setConfirmDiscard(true)
            else void openInMainWindow()
          }}
          {...headerProps}
        />
        {confirmDiscard && (
          <DiscardChangesDialog onCancel={() => setConfirmDiscard(false)} onDiscard={() => void openInMainWindow()} />
        )}
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          {session && (
            <AgentSessionMessages
              agentId={agent?.id}
              sessionId={runtime.sessionId}
              messages={runtime.uiMessages}
              activeAgent={agent}
              partsByMessageId={runtime.partsByMessageId}
              streamingLayers={runtime.streamingLayers}
              optimisticAskUserQuestionInputsByToolCallId={runtime.optimisticAskUserQuestionInputsByToolCallId}
              isLoading={runtime.isLoading}
              hasOlder={runtime.hasOlder}
              loadOlder={runtime.loadOlder}
              selectAllPagination={runtime.selectAllPagination}
              deleteMessage={runtime.deleteMessage}
              startEditing={runtime.startEditing}
              editBusy={runtime.editBusy}
              respondToolApproval={runtime.respondToolApproval}
              sendMessage={sendText}
            />
          )}
        </div>
        {missingModel && agent && (
          <div className="px-3 pb-2 text-xs text-warning">
            {t('selection.agent.no_model_notice', { name: agent.name })}
          </div>
        )}
        {session && (
          <AgentComposerStateProvider
            value={{
              session,
              activeAgent: agent,
              activeModel: model,
              workspaceWarning: workspaceWarning ?? null,
              suggestSubscriptionModel: false,
              providerQuotaExhausted: Boolean(runtime.providerQuotaExhausted),
              queuedSessionDeliveries: EMPTY_AGENT_COMPOSER_DELIVERIES,
              promptSuggestionMessages: undefined
            }}>
            <AgentComposerSlot
              agentId={agent?.id}
              agentType={agent?.type}
              isMultiSelectMode={false}
              sessionId={runtime.sessionId}
              sendMessage={runtime.sendMessage}
              stop={runtime.stop}
              isStreaming={runtime.isPending}
              sendDisabled={!agent}
              composerContext={runtime.composerContext}
              editing={runtime.editing}
              editBusy={runtime.editBusy}
              cancelEditing={runtime.cancelEditing}
              resendEditedMessage={runtime.resendEditedMessage}
              steerWhileBusy
            />
          </AgentComposerStateProvider>
        )}
      </div>
    </ChatSidePaddingProvider>
  )
}
