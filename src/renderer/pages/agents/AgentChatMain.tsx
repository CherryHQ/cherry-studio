import { type ComponentProps, useCallback } from 'react'

import type { MessageListState } from '@renderer/components/chat/messages/types'
import type {
  MessageListActions,
  MessageListSelectAllPagination,
  MessageStreamingLayers,
  MessageToolApprovalInput
} from '@renderer/components/chat/messages/types'
import type { ConversationComposerPlacement } from '@renderer/components/composer/ConversationComposerStage'
import type { ModelSelectorFilter } from '@renderer/components/ModelSelector'
import { useNavigateToWork } from '@renderer/hooks/agent/useNavigateToWork'
import type { GetAgentResponse } from '@renderer/types/agent'
import type { Citation } from '@renderer/types/message'
import type { MessagePartRows } from '@renderer/utils/message/messagePartRows'
import type { AgentSessionHistoryActions } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryUIMessage } from '@shared/data/types/message'
import type { Model } from '@shared/data/types/model'

import { useAgentRightPaneActions } from './components/AgentRightPane'
import AgentSessionMessages from './components/AgentSessionMessages'
import type { NavigateToForkSource } from './messages/agentMessageListAdapter'

interface AgentChatMainProps {
  placement: ConversationComposerPlacement
  sessionMessagesEnabled: boolean
  agentId?: string
  sessionId: string
  workspacePath?: string
  messages: CherryUIMessage[]
  historyActions?: Readonly<Record<string, AgentSessionHistoryActions | undefined>>
  activeAgent: GetAgentResponse | undefined
  partsByMessageId: MessagePartRows
  streamingLayers: MessageStreamingLayers
  optimisticAskUserQuestionInputsByToolCallId: Record<string, unknown>
  isLoading: boolean
  hasOlder?: boolean
  loadOlder?: () => void
  selectAllPagination?: MessageListSelectAllPagination
  onOpenCitationsPanel: (payload: { citations: Citation[] }) => void
  openDiagnosticReport?: MessageListActions['openDiagnosticReport']
  sendMessage?: MessageListActions['sendMessage']
  getMessageSiblings?: MessageListState['getMessageSiblings']
  setActiveBranch?: MessageListActions['setActiveBranch']
  deleteMessage: (messageId: string) => Promise<void>
  startEditing: (messageId: string) => Promise<void>
  retryMessage?: (messageId: string, failedAssistantMessageId?: string) => Promise<boolean>
  activeModel?: Model
  onModelSelect?: (model: Model | undefined) => void | Promise<void>
  modelFilter?: ModelSelectorFilter
  editBusy: boolean
  isEditing?: boolean
  respondToolApproval: (input: MessageToolApprovalInput) => Promise<void>
  readOnly?: boolean
  onLocalRestoreChecked?: (unavailable: boolean) => void
  pendingHandoffAgentId?: string | null
  onCancelPendingHandoff?: (fromAgentId?: string) => void
}

export default function AgentChatMain({
  placement,
  sessionMessagesEnabled,
  agentId,
  sessionId,
  workspacePath,
  messages,
  historyActions,
  activeAgent,
  partsByMessageId,
  streamingLayers,
  optimisticAskUserQuestionInputsByToolCallId,
  isLoading,
  hasOlder,
  loadOlder,
  selectAllPagination,
  onOpenCitationsPanel,
  openDiagnosticReport,
  sendMessage,
  deleteMessage,
  getMessageSiblings,
  setActiveBranch,
  startEditing,
  retryMessage,
  activeModel,
  onModelSelect,
  modelFilter,
  editBusy,
  isEditing,
  respondToolApproval,
  readOnly,
  onLocalRestoreChecked,
  pendingHandoffAgentId,
  onCancelPendingHandoff
}: AgentChatMainProps) {
  const navigateToWork = useNavigateToWork()
  const navigateToForkSource = useCallback<NavigateToForkSource>(
    ({ sourceSessionId, returnSessionId }) =>
      navigateToWork({ sessionId: sourceSessionId, ...(returnSessionId && { forkReturnSessionId: returnSessionId }) }),
    [navigateToWork]
  )

  if (placement !== 'docked' || !sessionMessagesEnabled) {
    return <div className="h-full min-h-0 flex-1" />
  }

  return (
    <div className="relative flex min-h-0 w-full flex-1 flex-col overflow-hidden">
      <div className="min-h-0 flex-1">
        <AgentSessionMessagesWithAgentRightPaneAction
          agentId={agentId}
          sessionId={sessionId}
          workspacePath={workspacePath}
          messages={messages}
          historyActions={historyActions}
          activeAgent={activeAgent}
          partsByMessageId={partsByMessageId}
          streamingLayers={streamingLayers}
          optimisticAskUserQuestionInputsByToolCallId={optimisticAskUserQuestionInputsByToolCallId}
          isLoading={isLoading}
          hasOlder={hasOlder}
          loadOlder={loadOlder}
          selectAllPagination={selectAllPagination}
          onOpenCitationsPanel={onOpenCitationsPanel}
          openDiagnosticReport={openDiagnosticReport}
          sendMessage={agentId && !readOnly ? sendMessage : undefined}
          getMessageSiblings={getMessageSiblings}
          setActiveBranch={setActiveBranch}
          deleteMessage={agentId && !readOnly ? deleteMessage : undefined}
          startEditing={agentId && !readOnly ? startEditing : undefined}
          retryMessage={agentId && !readOnly ? retryMessage : undefined}
          activeModel={activeModel}
          onModelSelect={agentId && !readOnly ? onModelSelect : undefined}
          modelFilter={modelFilter}
          editBusy={editBusy}
          isEditing={isEditing}
          respondToolApproval={agentId ? respondToolApproval : undefined}
          navigateToForkSource={navigateToForkSource}
          onLocalRestoreChecked={onLocalRestoreChecked}
          pendingHandoffAgentId={pendingHandoffAgentId}
          onCancelPendingHandoff={onCancelPendingHandoff}
        />
      </div>
    </div>
  )
}

const AgentSessionMessagesWithAgentRightPaneAction = (props: ComponentProps<typeof AgentSessionMessages>) => {
  const {
    isAgentToolFlowActive,
    canOpenAgentToolFlow,
    canOpenArtifactFile,
    canOpenDiffReview,
    canPreviewInputFileInRightPane,
    openAgentToolFlow,
    openArtifactFile,
    openDiffReview,
    previewInputFileInRightPane,
    openBrowserUrl,
    openExternalUrl
  } = useAgentRightPaneActions()
  return (
    <AgentSessionMessages
      {...props}
      isAgentToolFlowActive={isAgentToolFlowActive}
      openAgentToolFlow={canOpenAgentToolFlow ? openAgentToolFlow : undefined}
      openArtifactFile={canOpenArtifactFile ? openArtifactFile : undefined}
      openDiffReview={canOpenDiffReview ? openDiffReview : undefined}
      previewInputFile={canPreviewInputFileInRightPane ? previewInputFileInRightPane : undefined}
      openBrowserUrl={openBrowserUrl}
      openExternalUrl={openExternalUrl}
    />
  )
}
