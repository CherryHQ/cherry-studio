import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import useAvatar from '@renderer/hooks/useAvatar'
import { DEFAULT_ASSISTANT_EMOJI } from '@shared/data/presets/defaultAssistant'
import type { CherryMessagePart } from '@shared/data/types/message'

import MessageItem from '../messages/frame/MessageFrame'
import { useMessageListRenderConfig } from '../messages/hooks/useMessageListRenderConfig'
import { useMessagePlatformActions } from '../messages/hooks/useMessagePlatformActions'
import { MessageContentProvider } from '../messages/MessageContentProvider'
import type { MessageListItem } from '../messages/types'

const SAMPLE_TOPIC_ID = 'message-style-preview'
const SAMPLE_USER_ID = `${SAMPLE_TOPIC_ID}-user`
const SAMPLE_ASSISTANT_ID = `${SAMPLE_TOPIC_ID}-assistant`
const SAMPLE_TIME = '2026-01-01T00:00:00.000Z'
const SAMPLE_MODEL = { id: 'qwen', name: 'Qwen', provider: 'cherryai' }

/** Display-only sample conversation, rendered by the chat's own message component so it follows every message setting. */
const MessageStylePreview = () => {
  const { t } = useTranslation()
  const { renderConfig } = useMessageListRenderConfig()
  const actions = useMessagePlatformActions()
  const avatar = useAvatar()
  const userProfile = useMemo(() => ({ avatar }), [avatar])

  const assistantName = t('chat.default.name')
  const messages = useMemo(() => {
    const base = { topicId: SAMPLE_TOPIC_ID, parentId: null, status: 'success', createdAt: SAMPLE_TIME } as const
    return [
      { ...base, id: SAMPLE_USER_ID, role: 'user' },
      {
        ...base,
        id: SAMPLE_ASSISTANT_ID,
        role: 'assistant',
        model: SAMPLE_MODEL,
        messageSnapshot: {
          id: SAMPLE_TOPIC_ID,
          name: assistantName,
          emoji: DEFAULT_ASSISTANT_EMOJI,
          model: SAMPLE_MODEL
        }
      }
    ] satisfies MessageListItem[]
  }, [assistantName])
  const userText = t('settings.messages.preview.user')
  const assistantText = t('settings.messages.preview.assistant')
  const partsByMessageId = useMemo<Record<string, CherryMessagePart[]>>(
    () => ({
      [SAMPLE_USER_ID]: [{ type: 'text', text: userText }],
      [SAMPLE_ASSISTANT_ID]: [{ type: 'text', text: assistantText }]
    }),
    [assistantText, userText]
  )

  return (
    // The minimum height keeps the switch below in place when the header is toggled.
    <div aria-hidden inert className="min-h-46 px-4 pb-2 select-none">
      <MessageContentProvider
        messages={messages}
        partsByMessageId={partsByMessageId}
        renderConfig={renderConfig}
        actions={actions}
        userProfile={userProfile}>
        {messages.map((message) => (
          <MessageItem key={message.id} message={message} isLatestAssistantMessage showModelIdentity />
        ))}
      </MessageContentProvider>
    </div>
  )
}

export default MessageStylePreview
