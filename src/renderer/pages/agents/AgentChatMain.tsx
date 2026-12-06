import { useNavigate } from '@tanstack/react-router'
import { type ComponentProps, useCallback } from 'react'

import type { MessageListState } from '@renderer/components/chat/messages/types'
import type {
  MessageListActions,
  MessageListSelectAllPagination,
  MessageStreamingLayers,
  MessageToolApprovalInput
} from '@renderer/components/chat/messages/types'
import { ResourceRefreshErrorBanner } from '@renderer/components/chat/resourceList/ResourceRefreshErrorBanner'
import type { ConversationComposerPlacement } from '@renderer/components/composer/ConversationComposerStage'
import type { GetAgentResponse } from '@renderer/types/agent'
import type { Citation } from '@renderer/types/message'
import type { MessagePartRows } from '@renderer/utils/message/messagePartRows'
import type { AgentSessionHistoryActions } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryUIMessage } from '@shared/data/types/message'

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
  historyRefreshFailed: boolean
  canRetryHistoryRows: boolean
  retryHistoryRows: () => void
  hasOlder?: boolean
  loadOlder?: () => void
  selectAllPagination?: MessageListSelectAllPagination
  onOpenCitationsPanel: (payload: { citations: Citation[] }) => void
  openDiagnosticReport?: MessageListActions['openDiagnosticReport']
  getMessageSiblings?: MessageListState['getMessageSiblings']
  setActiveBranch?: MessageListActions['setActiveBranch']
  deleteMessage: (messageId: string) => Promise<void>
  startEditing: (messageId: string) => Promise<void>
  editBusy: boolean
  respondToolApproval: (input: MessageToolApprovalInput) => Promise<void>
  readOnly?: boolean
  onLocalRestoreChecked?: (unavailable: boolean) => void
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
  historyRefreshFailed,
  canRetryHistoryRows,
  retryHistoryRows,
  hasOlder,
  loadOlder,
  selectAllPagination,
  onOpenCitationsPanel,
  openDiagnosticReport,
  deleteMessage,
  getMessageSiblings,
  setActiveBranch,
  startEditing,
  editBusy,
  respondToolApproval,
  readOnly,
  onLocalRestoreChecked
}: AgentChatMainProps) {
  const navigate = useNavigate()
  const navigateToForkSource = useCallback<NavigateToForkSource>(
    ({ sourceSessionId, returnSessionId }) =>
      navigate({ to: '/app/agents', search: { sessionId: sourceSessionId, forkReturnSessionId: returnSessionId } }),
    [navigate]
  )

  if (placement !== 'docked' || !sessionMessagesEnabled) {
    return <div className="h-full min-h-0 flex-1" />
  }

  return (
    <div className="relative flex min-h-0 w-full flex-1 translate-z-0 flex-col overflow-hidden">
      {historyRefreshFailed && (
        <div className="mx-3 shrink-0">
          <ResourceRefreshErrorBanner onRetry={retryHistoryRows} retrying={!canRetryHistoryRows} />
        </div>
      )}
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
          getMessageSiblings={getMessageSiblings}
          setActiveBranch={setActiveBranch}
          deleteMessage={agentId && !readOnly ? deleteMessage : undefined}
          startEditing={agentId && !readOnly ? startEditing : undefined}
          editBusy={editBusy}
          respondToolApproval={agentId ? respondToolApproval : undefined}
          navigateToForkSource={navigateToForkSource}
          onLocalRestoreChecked={onLocalRestoreChecked}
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
    canPreviewInputFileInRightPane,
    openAgentToolFlow,
    openArtifactFile,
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
      previewInputFile={canPreviewInputFileInRightPane ? previewInputFileInRightPane : undefined}
      openBrowserUrl={openBrowserUrl}
      openExternalUrl={openExternalUrl}
    />
  )
}
