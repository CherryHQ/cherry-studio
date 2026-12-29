import { memo, useEffect, useMemo } from 'react'

import { BackgroundShellProvider } from '@renderer/components/chat/messages/blocks/BackgroundShellContext'
import { ContextHandoffDivider } from '@renderer/components/chat/messages/frame/ContextHandoffDivider'
import { MESSAGE_AVATAR_SIZE } from '@renderer/components/chat/messages/frame/MessageAvatar'
import MessageList from '@renderer/components/chat/messages/MessageList'
import { MessageListProvider } from '@renderer/components/chat/messages/MessageListProvider'
import { AskUserQuestionOptimisticInputProvider } from '@renderer/components/chat/messages/tools/agent/AskUserQuestionOptimisticContext'
import type { MessageListState } from '@renderer/components/chat/messages/types'
import type {
  MessageListActions,
  MessageListSelectAllPagination,
  MessageStreamingLayers
} from '@renderer/components/chat/messages/types'
import { renderAgentEntityIcon } from '@renderer/components/chat/resourceList/base'
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import type { ModelSelectorFilter } from '@renderer/components/ModelSelector'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { ProjectionReaderProvider } from '@renderer/hooks/agent/ProjectionReaderProvider'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { useAgentSessionStreamTopic } from '@renderer/hooks/agent/useAgentSessionStreamTopic'
import { useAgentWorkspaceProvisioning } from '@renderer/hooks/agent/useAgentWorkspaceProvisioning'
import { useSession } from '@renderer/hooks/agent/useSession'
import { useSessionTransitionPreview } from '@renderer/hooks/agent/useSessionTransitionPreview'
import { useIsMinimalHome } from '@renderer/hooks/useMinimalMode'
import { useStableStringArray } from '@renderer/hooks/useStableStringArray'
import { ipcApi } from '@renderer/ipc'
import { messageProjectionService } from '@renderer/services/aiTransport'
import type { GetAgentResponse } from '@renderer/types/agent'
import { type Topic, TopicType } from '@renderer/types/topic'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { type MessagePartRows, messagePartsAt } from '@renderer/utils/message/messagePartRows'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { AgentSessionHistoryActions } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryUIMessage } from '@shared/data/types/message'
import type { Model } from '@shared/data/types/model'
import { type ContextHandoffAgent, getContextHandoffPart } from '@shared/data/types/uiParts'

import { type NavigateToForkSource, useAgentMessageListProviderValue } from '../messages/agentMessageListAdapter'
import { AgentPendingAttachments } from '../messages/AgentPendingAttachments'
import { WorkspaceProvisioningCard } from './WorkspaceProvisioningCard'

type Props = {
  agentId?: string
  sessionId: string
  workspacePath?: string
  messages: CherryUIMessage[]
  historyActions?: Readonly<Record<string, AgentSessionHistoryActions | undefined>>
  activeAgent?: GetAgentResponse
  activeModelLabel?: string
  partsByMessageId: MessagePartRows
  streamingLayers?: MessageStreamingLayers
  optimisticAskUserQuestionInputsByToolCallId?: Record<string, unknown>
  isLoading: boolean
  /** Whether more older messages remain on the server (cursor pagination). */
  hasOlder?: boolean
  /** Trigger fetching the next older page. */
  loadOlder?: () => void
  /** Load-all handle for the multi-select "select all" action. */
  selectAllPagination?: MessageListSelectAllPagination
  onOpenCitationsPanel?: MessageListActions['openCitationsPanel']
  isAgentToolFlowActive?: MessageListActions['isAgentToolFlowActive']
  openAgentToolFlow?: MessageListActions['openAgentToolFlow']
  openArtifactFile?: MessageListActions['openArtifactFile']
  openDiffReview?: MessageListActions['openDiffReview']
  openBrowserUrl?: MessageListActions['openBrowserUrl']
  openExternalUrl?: MessageListActions['openExternalUrl']
  openDiagnosticReport?: MessageListActions['openDiagnosticReport']
  sendMessage?: MessageListActions['sendMessage']
  previewInputFile?: MessageListActions['previewInputFile']
  getMessageSiblings?: MessageListState['getMessageSiblings']
  setActiveBranch?: MessageListActions['setActiveBranch']
  deleteMessage?: MessageListActions['deleteMessage']
  startEditing?: (messageId: string) => Promise<void>
  retryMessage?: (messageId: string, failedAssistantMessageId?: string) => Promise<boolean>
  activeModel?: Model
  onModelSelect?: (model: Model | undefined) => void | Promise<void>
  modelFilter?: ModelSelectorFilter
  editBusy?: boolean
  isEditing?: boolean
  respondToolApproval?: MessageListActions['respondToolApproval']
  navigateToForkSource?: NavigateToForkSource
  onLocalRestoreChecked?: (unavailable: boolean) => void
}

const EMPTY_OPTIMISTIC_ASK_USER_INPUTS: Readonly<Record<string, unknown>> = Object.freeze({})

const AgentSessionMessages = ({
  agentId,
  sessionId,
  workspacePath,
  messages,
  historyActions,
  activeAgent,
  activeModelLabel,
  partsByMessageId,
  streamingLayers,
  optimisticAskUserQuestionInputsByToolCallId = EMPTY_OPTIMISTIC_ASK_USER_INPUTS,
  isLoading,
  hasOlder = false,
  loadOlder,
  selectAllPagination,
  onOpenCitationsPanel,
  isAgentToolFlowActive,
  openAgentToolFlow,
  openArtifactFile,
  openDiffReview,
  openBrowserUrl,
  openExternalUrl,
  openDiagnosticReport,
  sendMessage,
  previewInputFile,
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
  navigateToForkSource,
  onLocalRestoreChecked
}: Props) => {
  const minimalHome = useIsMinimalHome()
  const { session } = useSession(sessionId)
  useEffect(() => {
    if (!onLocalRestoreChecked) return
    onLocalRestoreChecked(false)
    return ipcApi.on('ai.local_agents.session_updated', (event) => {
      if (event.sessionId !== sessionId || (!event.info && !event.restoreUnavailable)) return
      onLocalRestoreChecked(event.restoreUnavailable === true)
    })
  }, [sessionId, onLocalRestoreChecked])

  const sessionTopicId = useMemo(() => buildAgentSessionTopicId(sessionId), [sessionId])
  const streamTopicId = useAgentSessionStreamTopic(sessionId)
  const target = useMemo(() => ({ kind: 'topic' as const, topicId: streamTopicId }), [streamTopicId])
  const partReader = useMemo(() => messageProjectionService.partsFor(target), [target])
  const [messageNavigation] = usePreference('chat.message.navigation_mode')
  const [scrollToBottomOnSend] = usePreference('chat.message.scroll_to_bottom_on_send')

  const sessionAssistantId = session?.agentId ?? agentId
  const sessionName = session?.name ?? sessionId
  const sessionCreatedAt = session?.createdAt ?? session?.updatedAt ?? FALLBACK_TIMESTAMP
  const sessionLastActivityAt = session?.lastActivityAt ?? sessionCreatedAt
  const sessionUpdatedAt = session?.updatedAt ?? session?.createdAt ?? FALLBACK_TIMESTAMP
  const { agents } = useAgents()
  const assistantProfile = useMemo(
    () =>
      activeAgent
        ? {
            id: activeAgent.id,
            name: activeAgent.name,
            avatarIcon: activeAgent.localRuntime ? (
              <LocalAgentIcon presetId={activeAgent.localRuntime.presetId} size={MESSAGE_AVATAR_SIZE} />
            ) : undefined,
            avatar: getAgentAvatarFromConfiguration(activeAgent.configuration, activeAgent.avatarSrc, activeAgent.id)
          }
        : undefined,
    [activeAgent]
  )
  const authorProfiles = useMemo(
    () =>
      new Map(
        agents.map((agent) => [
          agent.id,
          {
            id: agent.id,
            name: agent.name,
            avatarIcon: agent.localRuntime ? (
              <LocalAgentIcon presetId={agent.localRuntime.presetId} size={30} />
            ) : undefined,
            avatar: getAgentAvatarFromConfiguration(agent.configuration, agent.avatarSrc, agent.id)
          }
        ])
      ),
    [agents]
  )
  const derivedTopic = useMemo<Topic>(
    () => ({
      id: sessionTopicId,
      type: TopicType.Session,
      assistantId: sessionAssistantId,
      name: sessionName,
      lastActivityAt: sessionLastActivityAt,
      createdAt: sessionCreatedAt,
      updatedAt: sessionUpdatedAt,
      messages: []
    }),
    [sessionTopicId, sessionAssistantId, sessionName, sessionLastActivityAt, sessionCreatedAt, sessionUpdatedAt]
  )
  const diagnosticReport = useMemo(() => ({ location: 'agent' }), [])

  const lastMessage = messages.at(-1)
  const lastMessageId = lastMessage?.id
  const lastMessageStatus = lastMessage?.metadata?.status
  const lastMessageHasHandoff = Boolean(
    lastMessage && getContextHandoffPart(messagePartsAt(partsByMessageId, lastMessage.id) ?? lastMessage.parts)
  )
  const previewRevisionKey = `${lastMessageId ?? ''}:${lastMessageStatus ?? ''}:${lastMessageHasHandoff ? 1 : 0}`
  const { preview } = useSessionTransitionPreview({
    sessionId,
    agentId: sessionAssistantId,
    branchHeadId: lastMessageId,
    revisionKey: previewRevisionKey,
    enabled: Boolean(sessionId && sessionAssistantId && !session?.deletedAt && (messages.length > 0 || hasOlder))
  })
  // The preview follows settled history. The triggering user row can already
  // carry the committed handoff while the assistant reply is still pending.
  const input =
    preview && preview.kind !== 'none' && lastMessageStatus === 'pending'
      ? messages.findLast((message) => message.role === 'user')
      : undefined
  const handoff = input && getContextHandoffPart(messagePartsAt(partsByMessageId, input.id) ?? input.parts)?.data
  const transitionPreview =
    handoff && handoff.toAgent.id === preview?.toAgent?.id && handoff.fromAgent.id === preview.fromAgent?.id
      ? null
      : preview
  const pendingHandoffToAgent = useMemo<ContextHandoffAgent | undefined>(
    () =>
      transitionPreview && transitionPreview.kind !== 'none'
        ? (transitionPreview.toAgent ??
          (activeAgent
            ? {
                id: activeAgent.id,
                name: activeAgent.name,
                type: activeAgent.type,
                emoji: activeAgent.configuration?.avatar?.trim() || undefined,
                avatarFileId: activeAgent.avatarFileId
              }
            : undefined))
        : undefined,
    [activeAgent, transitionPreview]
  )

  const messageIds = useStableStringArray(messages.map((message) => message.id))
  const { activity } = useAgentWorkspaceProvisioning(sessionId)
  const pendingActivity = messages.length === 0 ? activity : undefined
  const afterMessages = useMemo(
    () => (
      <>
        {pendingActivity && (
          <WorkspaceProvisioningCard key={pendingActivity.status} sessionId={sessionId} activity={pendingActivity} />
        )}
        <AgentPendingAttachments key={sessionId} sessionId={sessionId} messageIds={messageIds} />
        {transitionPreview && transitionPreview.kind !== 'none' && pendingHandoffToAgent ? (
          <ContextHandoffDivider
            state="pending"
            mode={transitionPreview.kind}
            fromAgent={transitionPreview.fromAgent}
            toAgent={pendingHandoffToAgent}
            deltaMessageCount={transitionPreview.deltaMessageCount}
          />
        ) : null}
      </>
    ),
    [messageIds, pendingActivity, pendingHandoffToAgent, sessionId, transitionPreview]
  )
  const firstMessageId = !hasOlder && messages[0]?.role === 'user' ? messages[0].id : undefined
  const firstTurnActivity = useMemo(
    () =>
      activity?.status === 'completed' && firstMessageId
        ? {
            messageId: firstMessageId,
            content: <WorkspaceProvisioningCard sessionId={sessionId} activity={activity} showPreview={false} />
          }
        : undefined,
    [activity, firstMessageId, sessionId]
  )
  const subagentBadgeIcon = useMemo(
    () => (activeAgent ? renderAgentEntityIcon('emoji', activeAgent, null, 15) : undefined),
    [activeAgent]
  )
  const resolvedActiveModelLabel = activeModelLabel ?? activeAgent?.localRuntime?.nativeModel
  const messageList = useAgentMessageListProviderValue({
    firstTurnActivity,
    topic: derivedTopic,
    forkSource: session,
    projectionTarget: target,
    messages,
    historyActions,
    partsByMessageId,
    streamingLayers,
    assistantProfile,
    authorProfiles,
    subagentBadgeIcon,
    activeModelLabel: resolvedActiveModelLabel,
    assistantId: agentId,
    supportsNativeFork: !!activeAgent && activeAgent.type !== 'local',
    providerErrorSettingsPath:
      activeAgent?.type === 'local'
        ? `/settings/local-agents?id=${encodeURIComponent(activeAgent.localRuntime?.presetId ?? activeAgent.id)}`
        : undefined,
    isLoading,
    hasOlder,
    loadOlder,
    selectAllPagination,
    openCitationsPanel: onOpenCitationsPanel,
    isAgentToolFlowActive,
    openAgentToolFlow,
    openArtifactFile,
    openDiffReview,
    openBrowserUrl,
    openExternalUrl,
    openDiagnosticReport,
    sendMessage,
    diagnosticReport,
    previewInputFile,
    getMessageSiblings,
    setActiveBranch,
    deleteMessage,
    startEditing,
    retryMessage,
    activeModel,
    onModelSelect,
    modelFilter,
    editBusy,
    isEditing,
    respondToolApproval,
    navigateToForkSource,
    scrollToBottomOnSend,
    presentation: minimalHome ? 'simplified' : 'standard',
    messageNavigation,
    workspacePath: workspacePath ?? (session ? (session.environment?.path ?? session.workspace?.path) : undefined),
    afterMessages
  })

  return (
    <AskUserQuestionOptimisticInputProvider value={optimisticAskUserQuestionInputsByToolCallId}>
      <ProjectionReaderProvider reader={partReader}>
        <MessageListProvider value={messageList} taskRows={partsByMessageId} taskTarget={target}>
          <BackgroundShellProvider
            sessionId={sessionId}
            messageIds={messageIds}
            rows={partsByMessageId}
            target={target}>
            <MessageList enableSearch showAiDisclaimer />
          </BackgroundShellProvider>
        </MessageListProvider>
      </ProjectionReaderProvider>
    </AskUserQuestionOptimisticInputProvider>
  )
}

const FALLBACK_TIMESTAMP = '1970-01-01T00:00:00.000Z'

export default memo(AgentSessionMessages)
