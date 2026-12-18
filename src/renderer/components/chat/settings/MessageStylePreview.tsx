import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { usePreference } from '@data/hooks/usePreference'
import useAvatar from '@renderer/hooks/useAvatar'
import { DEFAULT_ASSISTANT_EMOJI } from '@shared/data/presets/defaultAssistant'

import MessageHeader from '../messages/frame/MessageHeader'
import { MessageUserLayout } from '../messages/frame/MessageUserLayout'
import { MessageContentProvider } from '../messages/MessageContentProvider'
import type { MessageListItem } from '../messages/types'

const SAMPLE_TOPIC_ID = 'message-style-preview'
const SAMPLE_TIME = '2026-01-01T00:00:00.000Z'
const SAMPLE_MODEL = { id: 'qwen', name: 'Qwen', provider: 'cherryai' }
const NO_PARTS = {}

/** Display-only sample of the current message style and header setting, drawn with the real message components. */
const MessageStylePreview = () => {
  const { t } = useTranslation()
  const [messageStyle] = usePreference('chat.message.style')
  const [showMessageHeader] = usePreference('chat.message.show_header')
  const [userName] = usePreference('app.user.name')
  const isHeaderVisible = showMessageHeader || messageStyle !== 'bubble'
  const avatar = useAvatar()
  const userProfile = useMemo(() => ({ avatar }), [avatar])

  const assistantName = t('chat.default.name')
  const messages = useMemo(() => {
    const base = { topicId: SAMPLE_TOPIC_ID, parentId: null, status: 'success', createdAt: SAMPLE_TIME } as const
    return [
      { ...base, id: 'message-style-preview-user', role: 'user' },
      {
        ...base,
        id: 'message-style-preview-assistant',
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
  const [userMessage, assistantMessage] = messages
  const renderConfig = useMemo(() => ({ messageStyle, userName }), [messageStyle, userName])
  const userText = t('settings.messages.preview.user')

  return (
    // The minimum height keeps the controls below in place when the header is toggled.
    <div aria-hidden inert className="flex min-h-34 flex-col gap-4 p-4 text-sm select-none">
      <MessageContentProvider
        messages={messages}
        partsByMessageId={NO_PARTS}
        renderConfig={renderConfig}
        userProfile={userProfile}>
        {messageStyle === 'bubble' ? (
          <MessageUserLayout>
            <div className="rounded-[10px] bg-[var(--chat-user)] px-4 py-2.5">{userText}</div>
          </MessageUserLayout>
        ) : (
          <MessageHeader message={userMessage} contentSlot={userText} />
        )}
        <MessageHeader
          message={assistantMessage}
          showModelIdentity
          showHeader={isHeaderVisible}
          showAuthor={isHeaderVisible}
          contentSlot={t('settings.messages.preview.assistant')}
        />
      </MessageContentProvider>
    </div>
  )
}

export default MessageStylePreview
