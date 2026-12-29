import { ArrowLeft } from 'lucide-react'
import { createContext, lazy, Suspense, use, useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ChatLayoutModeProvider, ChatSidePaddingProvider } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import type { MessageInputFilePreview, MessageListActions } from '@renderer/components/chat/messages/types'
import ConversationCenterState from '@renderer/components/chat/shell/ConversationCenterState'
import ConversationComposerStage from '@renderer/components/composer/ConversationComposerStage'
import {
  AgentComposerStateProvider,
  EMPTY_AGENT_COMPOSER_DELIVERIES
} from '@renderer/components/composer/variants/agent/AgentComposerStateContext'
import PermissionRequestComposer, {
  type PermissionRequestComposerProps
} from '@renderer/components/composer/variants/PermissionRequestComposer'
import { DoctorPopup } from '@renderer/components/doctor'
import { useAgent } from '@renderer/hooks/agent/useAgent'
import { useAgentWorkspaceWarning } from '@renderer/hooks/agent/useAgentWorkspaceWarning'
import { useLocalAgentSessionInfo } from '@renderer/hooks/agent/useLocalAgentSessionInfo'
import { useSession } from '@renderer/hooks/agent/useSession'
import { ToolChangesContext } from '@renderer/hooks/agent/useToolChanges'
import { useCurrentTabId, useIsActiveTab } from '@renderer/hooks/tab'
import { useModelById } from '@renderer/hooks/useModel'
import { ipcApi } from '@renderer/ipc'
import type { FileLocation } from '@renderer/types/fileLocation'
import type { Citation } from '@renderer/types/message'
import { resolveWorkspaceFilePath } from '@renderer/utils/filePath'
import { isAcpLocalAgentProtocol } from '@shared/ai/localAgent'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import type { CherryUIMessage } from '@shared/data/types/message'

import AgentComposerSlot from './AgentComposerSlot'
import {
  type AgentToolFlowOpenInput,
  type DelegatedSessionRenderProps,
  useAgentRightPaneActions
} from './components/AgentRightPane'
import AgentSessionMessages from './components/AgentSessionMessages'
import { SessionChangesContext } from './diff/useSessionChanges'
import { normalizeDelegationFlowMessages } from './messages/normalizeDelegationFlowMessages'
import { useAgentChatRuntimeState } from './useAgentChatRuntimeState'

const AgentCitationsPanel = lazy(() => import('./components/AgentCitationsPanel'))
const EMPTY_MESSAGES: CherryUIMessage[] = []
const logger = loggerService.withContext('DelegatedSubagentChatPane')
const DelegatedSourceSessionContext = createContext<string | undefined>(undefined)

function DelegatedPermissionRequestComposer(props: PermissionRequestComposerProps) {
  const { openAgentToolFlow, canOpenAgentToolFlow } = useAgentRightPaneActions()
  const sourceSessionId = use(DelegatedSourceSessionContext)
  return (
    <PermissionRequestComposer
      {...props}
      keyboardShortcuts={false}
      requiresAgentConfigPreview
      onOpenSource={
        canOpenAgentToolFlow
          ? (source) =>
              openAgentToolFlow(
                {
                  toolCallId: source.toolCallId,
                  title: source.title,
                  ...(sourceSessionId ? { sourceSessionId } : {})
                },
                true
              )
          : undefined
      }
    />
  )
}

export default function DelegatedSubagentChatPane({
  sessionId,
  agentId,
  active,
  previousFlowTab,
  onGoBack
}: DelegatedSessionRenderProps) {
  const { t } = useTranslation()
  const rightPaneActions = useAgentRightPaneActions()
  const tabId = useCurrentTabId()
  const isActiveTab = useIsActiveTab()
  const isPaneActive = active && (!tabId || isActiveTab)
  const { session, isLoading: sessionLoading } = useSession(sessionId)
  const resolvedAgentId = session?.agentId ?? agentId ?? null
  const { agent: activeAgent, isLoading: agentLoading } = useAgent(resolvedAgentId)
  const { model: activeModel, isLoading: modelLoading } = useModelById(session?.model ?? activeAgent?.model ?? null)
  const localView = useLocalAgentSessionInfo(sessionId, isPaneActive && activeAgent?.type === 'local')
  const localPresetId = activeAgent?.type === 'local' ? activeAgent.localRuntime?.presetId : undefined
  const localModelName = localView?.info?.activeModel?.name ?? localView?.info?.activeModel?.id
  const workspacePath = session ? getSessionWorkingDirectory(session) : undefined
  const workspaceWarning = useAgentWorkspaceWarning(workspacePath)
  const [citationState, setCitationState] = useState<{ sessionId: string; citations: Citation[] } | null>(null)
  const citationPanelCitations = citationState?.sessionId === sessionId ? citationState.citations : null

  const runtime = useAgentChatRuntimeState({
    sessionId,
    modelId: activeModel?.id,
    agentType: activeAgent?.type,
    agentName: activeAgent?.name,
    localPresetId,
    permissionRequestComponent: DelegatedPermissionRequestComposer,
    sessionMessagesEnabled: isPaneActive,
    sessionHistoryFetchOnMount: true,
    reservedMessages: EMPTY_MESSAGES
  })

  const messages = useMemo(() => normalizeDelegationFlowMessages(runtime.uiMessages), [runtime.uiMessages])
  const { sendMessage } = runtime
  const sendText = useCallback<NonNullable<MessageListActions['sendMessage']>>(
    (text) => sendMessage({ text }),
    [sendMessage]
  )
  const {
    openAgentToolFlow,
    openArtifactFile: openRightPaneArtifactFile,
    previewInputFileInRightPane
  } = rightPaneActions
  const openNestedFlow = useCallback(
    (input: AgentToolFlowOpenInput) =>
      openAgentToolFlow(
        {
          ...input,
          sourceSessionId: input.sourceSessionId ?? sessionId
        },
        true
      ),
    [openAgentToolFlow, sessionId]
  )
  const openChildArtifactFile = useCallback(
    (path: string, location?: FileLocation) => {
      const resolved = resolveWorkspaceFilePath(workspacePath, path) ?? path
      openRightPaneArtifactFile(resolved, location)
    },
    [openRightPaneArtifactFile, workspacePath]
  )
  const previewChildInputFile = useCallback(
    (input: MessageInputFilePreview) => {
      const resolved = resolveWorkspaceFilePath(workspacePath, input.previewPath) ?? input.previewPath
      previewInputFileInRightPane({ ...input, previewPath: resolved })
    },
    [previewInputFileInRightPane, workspacePath]
  )
  const openDiagnosticReport = useCallback((description = '') => {
    void DoctorPopup.show({ initialPanel: 'report', initialDescription: description })
  }, [])
  const handleOpenCitationsPanel = useCallback(
    ({ citations }: { citations: Citation[] }) => {
      setCitationState({ sessionId, citations })
    },
    [sessionId]
  )

  const localRuntime = activeAgent?.type === 'local' ? activeAgent.localRuntime : undefined
  const usesSessionLease = localRuntime?.enabled === true && isAcpLocalAgentProtocol(localPresetId)
  const canActivateRuntime =
    isPaneActive &&
    !session?.deletedAt &&
    !!workspacePath &&
    Boolean(resolvedAgentId) &&
    activeAgent?.id === session?.agentId &&
    (activeAgent?.type !== 'local' || localRuntime?.enabled === true)

  useEffect(() => {
    if (!canActivateRuntime || !resolvedAgentId || !workspacePath) return
    let mounted = true
    const activate = usesSessionLease
      ? ipcApi.request('ai.local_agents.set_session_interactive', { sessionId, active: true })
      : ipcApi.request('ai.agent.session.commands', { sessionId, refresh: true })
    void activate.catch((error) => {
      if (mounted) logger.warn('Failed to prepare delegated agent session', { sessionId, error })
    })
    return () => {
      mounted = false
      if (usesSessionLease) {
        void ipcApi.request('ai.local_agents.set_session_interactive', { sessionId, active: false }).catch((error) => {
          logger.warn('Failed to leave delegated local agent session', { sessionId, error })
        })
      }
    }
  }, [canActivateRuntime, resolvedAgentId, sessionId, usesSessionLease, workspacePath])

  if (!session && sessionLoading) {
    return <ConversationCenterState state="loading" />
  }

  const mainContent = (
    <div className="relative flex min-h-0 w-full flex-1 translate-z-0 flex-col overflow-hidden">
      <div className="min-h-0 flex-1">
        <SessionChangesContext value={null}>
          <ToolChangesContext value={null}>
            <AgentSessionMessages
              agentId={resolvedAgentId ?? undefined}
              sessionId={runtime.sessionId}
              workspacePath={workspacePath}
              messages={messages}
              historyActions={runtime.historyActions}
              activeAgent={activeAgent}
              activeModelLabel={activeModel?.name ?? localModelName}
              partsByMessageId={runtime.partsByMessageId}
              streamingLayers={runtime.streamingLayers}
              optimisticAskUserQuestionInputsByToolCallId={runtime.optimisticAskUserQuestionInputsByToolCallId}
              isLoading={runtime.isLoading}
              hasOlder={runtime.hasOlder}
              loadOlder={runtime.loadOlder}
              selectAllPagination={runtime.selectAllPagination}
              onOpenCitationsPanel={handleOpenCitationsPanel}
              isAgentToolFlowActive={rightPaneActions.isAgentToolFlowActive}
              openAgentToolFlow={rightPaneActions.canOpenAgentToolFlow ? openNestedFlow : undefined}
              openArtifactFile={
                Boolean(workspacePath) && rightPaneActions.canOpenArtifactFile ? openChildArtifactFile : undefined
              }
              previewInputFile={rightPaneActions.canPreviewInputFileInRightPane ? previewChildInputFile : undefined}
              openBrowserUrl={rightPaneActions.openBrowserUrl}
              openExternalUrl={rightPaneActions.openExternalUrl}
              openDiagnosticReport={openDiagnosticReport}
              sendMessage={resolvedAgentId ? sendText : undefined}
              getMessageSiblings={runtime.getMessageSiblings}
              setActiveBranch={runtime.setActiveBranch}
              deleteMessage={resolvedAgentId ? runtime.deleteMessage : undefined}
              startEditing={resolvedAgentId ? runtime.startEditing : undefined}
              editBusy={runtime.editBusy}
              respondToolApproval={resolvedAgentId ? runtime.respondToolApproval : undefined}
            />
          </ToolChangesContext>
        </SessionChangesContext>
      </div>
    </div>
  )

  const composerContent = session ? (
    <div className="flex w-full flex-col">
      <AgentComposerStateProvider
        value={{
          session,
          activeAgent,
          activeModel,
          workspaceWarning: workspaceWarning ?? null,
          suggestSubscriptionModel: Boolean(runtime.suggestSubscriptionModel),
          providerQuotaExhausted: Boolean(runtime.providerQuotaExhausted),
          queuedSessionDeliveries: runtime.queuedSessionDeliveries ?? EMPTY_AGENT_COMPOSER_DELIVERIES,
          promptSuggestionMessages: runtime.promptSuggestionMessages
        }}>
        <AgentComposerSlot
          editBusy={runtime.editBusy}
          agentId={resolvedAgentId ?? undefined}
          agentType={activeAgent?.type}
          isMultiSelectMode={false}
          sessionId={runtime.sessionId}
          sendMessage={runtime.sendMessage}
          stop={runtime.stop}
          isStreaming={runtime.isPending}
          sendDisabled={agentLoading || modelLoading}
          composerContext={runtime.composerContext}
          editing={runtime.editing}
          cancelEditing={runtime.cancelEditing}
          resendEditedMessage={runtime.resendEditedMessage}
        />
      </AgentComposerStateProvider>
    </div>
  ) : null

  return (
    <DelegatedSourceSessionContext value={sessionId}>
      <ChatLayoutModeProvider>
        <ChatSidePaddingProvider sidePaddingPx={16}>
          <div
            data-testid="delegation-chat-pane"
            className="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
            {previousFlowTab && onGoBack ? (
              <div className="flex shrink-0 items-center border-b-[0.5px] border-border px-2 py-1 text-sm text-foreground">
                <Tooltip content={t('common.back')} delay={800}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="shrink-0 text-muted-foreground hover:bg-accent hover:text-foreground"
                    aria-label={t('common.back')}
                    onClick={onGoBack}>
                    <ArrowLeft size={16} />
                  </Button>
                </Tooltip>
                <span className="min-w-0 flex-1 truncate px-1">{previousFlowTab.title}</span>
              </div>
            ) : null}
            <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
              <ConversationComposerStage placement="docked" main={mainContent} composer={composerContent} />
            </div>
            {citationPanelCitations !== null ? (
              <Suspense fallback={null}>
                <AgentCitationsPanel open onClose={() => setCitationState(null)} citations={citationPanelCitations} />
              </Suspense>
            ) : null}
          </div>
        </ChatSidePaddingProvider>
      </ChatLayoutModeProvider>
    </DelegatedSourceSessionContext>
  )
}
