import { memo, useCallback, useMemo, useRef } from 'react'

import { loggerService } from '@logger'
import { useMessageImageCaptureMessages } from '@renderer/components/chat/messages/hooks/useMessageImageCaptureMessages'
import MessageImageCaptureHost from '@renderer/components/chat/messages/MessageImageCaptureHost'
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import { getAgentSessionExportTitle, getAgentSessionMessagesForExport } from '@renderer/services/agentSessionExport'
import type { GetAgentResponse } from '@renderer/types/agent'
import type { Topic } from '@renderer/types/topic'
import { TopicType } from '@renderer/types/topic'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { exportViewToUIMessage } from '@renderer/utils/message/exportView'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { ModelSnapshot } from '@shared/data/types/message'

import { useAgentMessageListProviderValue } from './agentMessageListAdapter'
import { rejectPendingAgentSessionImageActions } from './agentSessionImageActionBus'

const logger = loggerService.withContext('AgentSessionImageCaptureHost')

interface AgentSessionImageCaptureHostProps {
  activeAgent?: GetAgentResponse
  modelFallback?: ModelSnapshot
  session: AgentSessionEntity
}

const AgentSessionImageCaptureHost = ({ activeAgent, modelFallback, session }: AgentSessionImageCaptureHostProps) => {
  const captureTarget = useRef({ activeAgent, modelFallback, session }).current
  const topicId = useMemo(() => buildAgentSessionTopicId(captureTarget.session.id), [captureTarget.session.id])

  const loadMessages = useCallback(
    () => getAgentSessionMessagesForExport(captureTarget.session, { modelFallback: captureTarget.modelFallback }),
    [captureTarget]
  )

  const handleLoadError = useCallback(
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Agent export loading can reject any value; preserve the original failure when settling pending capture actions.
    (error: unknown) => {
      logger.error(
        'Failed to load agent session messages for image capture',
        error instanceof Error ? error : { error },
        {
          sessionId: captureTarget.session.id
        }
      )
      rejectPendingAgentSessionImageActions(captureTarget.session.id, error)
    },
    [captureTarget.session.id]
  )

  const { messages, partsByMessageId } = useMessageImageCaptureMessages({
    loadMessages,
    mapMessage: exportViewToUIMessage,
    onError: handleLoadError
  })

  const sessionExportTitle = useMemo(() => getAgentSessionExportTitle(captureTarget.session), [captureTarget.session])

  const topic = useMemo<Topic>(
    () => ({
      id: topicId,
      type: TopicType.Session,
      assistantId: captureTarget.session.agentId ?? undefined,
      name: sessionExportTitle,
      lastActivityAt: captureTarget.session.lastActivityAt,
      createdAt: captureTarget.session.createdAt,
      updatedAt: captureTarget.session.updatedAt,
      messages: []
    }),
    [captureTarget.session, sessionExportTitle, topicId]
  )

  const messageList = useAgentMessageListProviderValue({
    topic,
    messages: messages ?? [],
    partsByMessageId,
    assistantProfile: captureTarget.activeAgent
      ? {
          id: captureTarget.activeAgent.id,
          name: captureTarget.activeAgent.name,
          avatarIcon: captureTarget.activeAgent.localRuntime ? (
            <LocalAgentIcon presetId={captureTarget.activeAgent.localRuntime.presetId} size={30} />
          ) : undefined,
          avatar: getAgentAvatarFromConfiguration(
            captureTarget.activeAgent.configuration,
            captureTarget.activeAgent.avatarSrc
          )
        }
      : undefined,
    assistantId: captureTarget.session.agentId ?? undefined,
    isLoading: false,
    imageActionConsumer: 'capture',
    messageNavigation: 'anchor',
    workspacePath: captureTarget.session.workspace?.path
  })

  return (
    <MessageImageCaptureHost
      captureHostAttribute="data-agent-session-image-capture-host"
      messageList={messageList}
      ready={messages !== null}
      testId="agent-session-image-capture-host"
    />
  )
}

export default memo(AgentSessionImageCaptureHost)
