import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import useAvatar from '@renderer/hooks/useAvatar'
import { DEFAULT_AGENT_AVATAR } from '@renderer/utils/agent'
import { cn } from '@renderer/utils/style'
import type { CherryMessagePart } from '@shared/data/types/message'

import { AgentLabel } from '../../composer/variants/agent/AgentLabel'
import {
  COMPOSER_BELOW_SELECTOR_BUTTON_CLASS,
  COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS,
  COMPOSER_TOP_BAR_SHRINK_CLASS
} from '../../composer/variants/shared/ComposerControlScaffolding'
import MessageItem from '../messages/frame/MessageFrame'
import { useMessageListRenderConfig } from '../messages/hooks/useMessageListRenderConfig'
import { useMessagePlatformActions } from '../messages/hooks/useMessagePlatformActions'
import { MessageContentProvider } from '../messages/MessageContentProvider'
import type { MessageListItem } from '../messages/types'
import { ConversationIdentityCapsule } from '../shell/ConversationIdentityCapsule'
import { ConversationTopBarLayout } from '../shell/ConversationTopBarLayout'
import { useMessageHeadersHidden } from '../shell/useMessageHeadersHidden'

const SAMPLE_TOPIC_ID = 'message-style-preview'
const SAMPLE_USER_ID = `${SAMPLE_TOPIC_ID}-user`
const SAMPLE_ASSISTANT_ID = `${SAMPLE_TOPIC_ID}-assistant`
const SAMPLE_TIME = '2026-01-01T00:00:00.000Z'
const SAMPLE_MODEL = { id: 'qwen', name: 'Qwen', provider: 'cherryai' }

/** Display-only sample conversation, rendered by the chat's own components so it follows every message setting. */
const MessageStylePreview = () => {
  const { t } = useTranslation()
  const { renderConfig } = useMessageListRenderConfig()
  const actions = useMessagePlatformActions()
  const avatar = useAvatar()
  const userProfile = useMemo(() => ({ avatar }), [avatar])

  const headersHidden = useMessageHeadersHidden()
  const assistantName = t('chat.default.name')
  const topicTitle = t('settings.messages.preview.title')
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
          emoji: DEFAULT_AGENT_AVATAR,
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
    <div aria-hidden inert className="select-none">
      <ConversationTopBarLayout
        className="h-10 px-4"
        center={
          headersHidden && (
            <ConversationIdentityCapsule name={assistantName} title={topicTitle}>
              {({ iconOnly, nameRef }) => (
                <Button
                  variant="ghost"
                  size="sm"
                  className={cn(
                    COMPOSER_BELOW_SELECTOR_BUTTON_CLASS,
                    iconOnly ? COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS : COMPOSER_TOP_BAR_SHRINK_CLASS
                  )}>
                  <AgentLabel
                    agent={{ name: assistantName, configuration: { avatar: DEFAULT_AGENT_AVATAR } }}
                    avatarSize={20}
                    iconOnly={iconOnly}
                    nameRef={nameRef}
                    classNames={{ name: 'max-w-40 text-xs', container: 'gap-1.5' }}
                  />
                </Button>
              )}
            </ConversationIdentityCapsule>
          )
        }>
        {!headersHidden && <div className="truncate text-xs font-medium">{topicTitle}</div>}
      </ConversationTopBarLayout>
      {/* The minimum height keeps the switch below in place when the header is toggled. */}
      <div className="min-h-46 px-4 pb-2">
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
    </div>
  )
}

export default MessageStylePreview
