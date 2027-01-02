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
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import type { ModelSelectorFilter } from '@renderer/components/ModelSelector'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { ProjectionReaderProvider } from '@renderer/hooks/agent/ProjectionReaderProvider'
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
import { isBaseLocalAgent } from '@shared/ai/localAgent'
import type { AgentSessionHistoryActions } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryUIMessage } from '@shared/data/types/message'
import type { Model } from '@shared/data/types/model'
import { type ContextHandoffAgent, getContextHandoffPart } from '@shared/data/types/uiParts'

import {
  type InFlightContextHandoff,
  type NavigateToForkSource,
  useAgentMessageListProviderValue
} from '../messages/agentMessageListAdapter'
import { AgentPendingAttachments } from '../messages/AgentPendingAttachments'
import { WorkspaceProvisioningCard } from './WorkspaceProvisioningCard'

type Props = {
  agentId?: string
  sessionId: string
  workspacePath?: string
  messages: CherryUIMessage[]
  historyActions?: Readonly<Record<string, AgentSessionHistoryActions | undefined>>
  activeAgent?: GetAgentResponse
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
  pendingHandoffAgentId?: string | null
  onCancelPendingHandoff?: (fromAgentId?: string) => void
}

const EMPTY_OPTIMISTIC_ASK_USER_INPUTS: Readonly<Record<string, unknown>> = Object.freeze({})

const AgentSessionMessages = ({
  agentId,
  sessionId,
  workspacePath,
  messages,
  historyActions,
  activeAgent,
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
  onLocalRestoreChecked,
  pendingHandoffAgentId,
  onCancelPendingHandoff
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
  const assistantProfile = useMemo(
    () =>
      activeAgent
        ? {
            id: activeAgent.id,
            name: activeAgent.name,
            avatarIcon:
              isBaseLocalAgent(activeAgent) && activeAgent.localRuntime ? (
                <LocalAgentIcon presetId={activeAgent.localRuntime.presetId} size={MESSAGE_AVATAR_SIZE} />
              ) : undefined,
            avatar: getAgentAvatarFromConfiguration(activeAgent.configuration, activeAgent.avatarSrc, activeAgent.id)
          }
        : undefined,
    [activeAgent]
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
    targetAgentId: pendingHandoffAgentId,
    branchHeadId: lastMessageId,
    revisionKey: previewRevisionKey,
    enabled: Boolean(sessionId && sessionAssistantId && !session?.deletedAt && (messages.length > 0 || hasOlder))
  })
  const previewToAgent = useMemo<ContextHandoffAgent | undefined>(
    () =>
      preview && preview.kind !== 'none'
        ? (preview.toAgent ??
          (!pendingHandoffAgentId && activeAgent
            ? {
                id: activeAgent.id,
                name: activeAgent.name,
                type: activeAgent.type,
                emoji: activeAgent.configuration?.avatar?.trim() || undefined,
                avatarFileId: activeAgent.avatarFileId
              }
            : undefined))
        : undefined,
    [activeAgent, pendingHandoffAgentId, preview]
  )
  const pendingReply =
    lastMessage?.role === 'assistant' && lastMessageStatus === 'pending'
      ? lastMessage
      : lastMessage?.role === 'user' && lastMessage.timeline?.replyId
        ? messages.find(
            (message) =>
              message.id === lastMessage.timeline?.replyId &&
              message.role === 'assistant' &&
              message.metadata?.status === 'pending'
          )
        : undefined
  const triggerUserMessage = (() => {
    if (!pendingReply) return undefined
    const parentId = pendingReply.metadata?.parentId
    if (parentId) {
      const parent = messages.find((message) => message.id === parentId)
      return parent?.role === 'user' ? parent : undefined
    }
    const replyIndex = messages.lastIndexOf(pendingReply)
    const previous = replyIndex > 0 ? messages[replyIndex - 1] : undefined
    return previous?.role === 'user' ? previous : undefined
  })()
  // The preview follows settled history: while the triggered turn is pending,
  // anchor a matching handoff onto its user row instead of leaving it in afterMessages.
  const committedHandoff = triggerUserMessage
    ? getContextHandoffPart(messagePartsAt(partsByMessageId, triggerUserMessage.id) ?? triggerUserMessage.parts)?.data
    : undefined
  const matchesCommittedHandoff = Boolean(
    committedHandoff &&
    preview &&
    preview.kind !== 'none' &&
    committedHandoff.toAgent.id === previewToAgent?.id &&
    committedHandoff.fromAgent.id === preview.fromAgent?.id
  )
  const runningAgentId = pendingReply?.metadata?.messageSnapshot?.id
  const isPreviewForPendingReply = Boolean(
    triggerUserMessage &&
    !committedHandoff &&
    preview &&
    preview.kind !== 'none' &&
    runningAgentId &&
    runningAgentId === previewToAgent?.id
  )
  const inFlightHandoff = useMemo<InFlightContextHandoff | undefined>(() => {
    if (
      !isPreviewForPendingReply ||
      !triggerUserMessage ||
      !preview ||
      preview.kind === 'none' ||
      !preview.fromAgent ||
      !previewToAgent
    )
      return undefined
    return {
      messageId: triggerUserMessage.id,
      handoff: {
        mode: preview.kind,
        fromAgent: preview.fromAgent,
        toAgent: previewToAgent,
        ...(preview.deltaMessageCount !== undefined ? { deltaMessageCount: preview.deltaMessageCount } : {})
      }
    }
  }, [isPreviewForPendingReply, preview, previewToAgent, triggerUserMessage])
  const transitionPreview = matchesCommittedHandoff || isPreviewForPendingReply ? null : preview
  const pendingHandoffToAgent = transitionPreview && transitionPreview.kind !== 'none' ? previewToAgent : undefined
  const canCancelHandoff = Boolean(
    onCancelPendingHandoff && (pendingHandoffAgentId || transitionPreview?.fromAgent?.id)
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
            onCancel={canCancelHandoff ? () => onCancelPendingHandoff?.(transitionPreview.fromAgent?.id) : undefined}
          />
        ) : null}
      </>
    ),
    [
      canCancelHandoff,
      messageIds,
      onCancelPendingHandoff,
      pendingActivity,
      pendingHandoffToAgent,
      sessionId,
      transitionPreview
    ]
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
    inFlightHandoff,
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
