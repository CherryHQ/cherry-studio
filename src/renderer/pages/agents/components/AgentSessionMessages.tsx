import { memo, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import MessageList from '@renderer/components/chat/messages/MessageList'
import { MessageListProvider } from '@renderer/components/chat/messages/MessageListProvider'
import { AskUserQuestionOptimisticInputProvider } from '@renderer/components/chat/messages/tools/agent'
import type { MessageListState } from '@renderer/components/chat/messages/types'
import type {
  MessageListActions,
  MessageListSelectAllPagination,
  MessageStreamingLayers
} from '@renderer/components/chat/messages/types'
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { ProjectionReaderProvider } from '@renderer/hooks/agent/ProjectionReaderProvider'
import { useAgentSessionStreamTopic } from '@renderer/hooks/agent/useAgentSessionStreamTopic'
import { useSession } from '@renderer/hooks/agent/useSession'
import { useStableStringArray } from '@renderer/hooks/useStableStringArray'
import { ipcApi } from '@renderer/ipc'
import { messageProjectionService } from '@renderer/services/aiTransport'
import { reauthorizeCherryIn } from '@renderer/services/oauth'
import { toast } from '@renderer/services/toast'
import type { GetAgentResponse } from '@renderer/types/agent'
import { type Topic, TopicType } from '@renderer/types/topic'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { getProviderAuthenticationFailure } from '@renderer/utils/errorClassifier'
import { type MessagePartRows, messagePartsAt } from '@renderer/utils/message/messagePartRows'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { AgentSessionHistoryActions } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryUIMessage } from '@shared/data/types/message'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import { type NavigateToForkSource, useAgentMessageListProviderValue } from '../messages/agentMessageListAdapter'
import { AgentPendingAttachments } from '../messages/AgentPendingAttachments'
import AgentSessionBackgroundTasks from '../messages/AgentSessionBackgroundTasks'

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
  openBrowserUrl?: MessageListActions['openBrowserUrl']
  openExternalUrl?: MessageListActions['openExternalUrl']
  openDiagnosticReport?: MessageListActions['openDiagnosticReport']
  sendMessage?: MessageListActions['sendMessage']
  previewInputFile?: MessageListActions['previewInputFile']
  getMessageSiblings?: MessageListState['getMessageSiblings']
  setActiveBranch?: MessageListActions['setActiveBranch']
  deleteMessage?: MessageListActions['deleteMessage']
  startEditing?: (messageId: string) => Promise<void>
  editBusy?: boolean
  respondToolApproval?: MessageListActions['respondToolApproval']
  navigateToForkSource?: NavigateToForkSource
  onLocalRestoreChecked?: (unavailable: boolean) => void
}

const AgentSessionMessages = ({
  agentId,
  sessionId,
  workspacePath,
  messages,
  historyActions,
  activeAgent,
  partsByMessageId,
  streamingLayers,
  optimisticAskUserQuestionInputsByToolCallId = {},
  isLoading,
  hasOlder = false,
  loadOlder,
  selectAllPagination,
  onOpenCitationsPanel,
  isAgentToolFlowActive,
  openAgentToolFlow,
  openArtifactFile,
  openBrowserUrl,
  openExternalUrl,
  openDiagnosticReport,
  sendMessage,
  previewInputFile,
  deleteMessage,
  getMessageSiblings,
  setActiveBranch,
  startEditing,
  editBusy,
  respondToolApproval,
  navigateToForkSource,
  onLocalRestoreChecked
}: Props) => {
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
            avatarIcon: activeAgent.localRuntime ? (
              <LocalAgentIcon presetId={activeAgent.localRuntime.presetId} size={30} />
            ) : undefined,
            avatar: getAgentAvatarFromConfiguration(activeAgent.configuration, activeAgent.avatarSrc)
          }
        : undefined,
    [activeAgent]
  )
  const [authorizedMessageId, setAuthorizedMessageId] = useState<string | null>(null)
  const tailAnchor = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message?.role !== 'assistant') continue
      const parts = messagePartsAt(partsByMessageId, message.id) ?? message.parts ?? []
      if (!parts.length && message.metadata?.status !== 'pending') continue

      const needsCherryInAuthorization = parts.some((part) => {
        if (part.type !== 'data-error') return false
        const { name = null, message = null, stack = null, ...data } = part.data
        return (
          getProviderAuthenticationFailure({ ...data, name, message, stack })?.providerId === SystemProviderIds.cherryin
        )
      })
      return { messageId: message.id, needsCherryInAuthorization }
    }
    return undefined
  }, [messages, partsByMessageId])
  const { messageId, needsCherryInAuthorization } = tailAnchor ?? {}
  const showReauthorizeCherryIn = Boolean(needsCherryInAuthorization && messageId && authorizedMessageId !== messageId)
  const messageTail = useMemo(
    () =>
      messageId
        ? {
            messageId,
            content: (
              <>
                {showReauthorizeCherryIn ? (
                  <ReauthorizeCherryInButton key={messageId} onAuthorized={() => setAuthorizedMessageId(messageId)} />
                ) : null}
                <AgentSessionBackgroundTasks sessionId={sessionId} />
              </>
            )
          }
        : undefined,
    [messageId, sessionId, showReauthorizeCherryIn]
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

  const messageIds = useStableStringArray(messages.map((message) => message.id))
  const afterMessages = useMemo(
    () => <AgentPendingAttachments key={sessionId} sessionId={sessionId} messageIds={messageIds} />,
    [messageIds, sessionId]
  )
  const messageList = useAgentMessageListProviderValue({
    topic: derivedTopic,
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
    editBusy,
    respondToolApproval,
    navigateToForkSource,
    scrollToBottomOnSend: true,
    messageNavigation,
    workspacePath: workspacePath ?? session?.workspace?.path,
    messageTail,
    afterMessages
  })

  return (
    <AskUserQuestionOptimisticInputProvider value={optimisticAskUserQuestionInputsByToolCallId}>
      <ProjectionReaderProvider reader={partReader}>
        <MessageListProvider value={messageList} taskRows={partsByMessageId} taskTarget={target}>
          <MessageList enableSearch />
        </MessageListProvider>
      </ProjectionReaderProvider>
    </AskUserQuestionOptimisticInputProvider>
  )
}

const FALLBACK_TIMESTAMP = '1970-01-01T00:00:00.000Z'

function ReauthorizeCherryInButton({ onAuthorized }: { onAuthorized: () => void }) {
  const { t } = useTranslation()
  const [isAuthorizing, setIsAuthorizing] = useState(false)

  async function handleClick() {
    setIsAuthorizing(true)
    try {
      if (await reauthorizeCherryIn()) {
        onAuthorized()
        toast.success(t('auth.get_key_success'))
      }
    } catch {
      toast.error(t('settings.provider.oauth.error'))
    } finally {
      setIsAuthorizing(false)
    }
  }

  return (
    <Button type="button" size="sm" variant="outline" loading={isAuthorizing} onClick={handleClick}>
      {t('error.chat.cherryin_reauthorize')}
    </Button>
  )
}

export default memo(AgentSessionMessages)
