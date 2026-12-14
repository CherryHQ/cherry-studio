import type { FC } from 'react'
import { useMemo, useRef } from 'react'

import { ScrollArea } from '@cherrystudio/ui'
import { useMessageListRenderConfig } from '@renderer/components/chat/messages/hooks/useMessageListRenderConfig'
import { useMessagePlatformActions } from '@renderer/components/chat/messages/hooks/useMessagePlatformActions'
import { MessageContentProvider } from '@renderer/components/chat/messages/MessageContentProvider'
import type { MessageListActions, MessageListItem } from '@renderer/components/chat/messages/types'
import { chat, writing } from '@renderer/components/StreamText/settings'
import { StreamFollow } from '@renderer/components/StreamText/StreamFollow'
import { StreamStyleContext } from '@renderer/components/StreamText/StreamText'
import { StreamWait } from '@renderer/components/StreamText/StreamWait'
import type { Assistant } from '@renderer/types/assistant'
import type { CherryMessagePart } from '@shared/data/types/message'

import MessageItem from './Message'

interface Props {
  assistant: Assistant | null
  route: string
  isOutputted: boolean
  messages: MessageListItem[]
  partsByMessageId: Record<string, CherryMessagePart[]>
  sendMessage?: MessageListActions['sendMessage']
}

const Messages: FC<Props> = ({ assistant, route, isOutputted, messages, partsByMessageId, sendMessage }) => {
  const { renderConfig } = useMessageListRenderConfig()
  const platformActions = useMessagePlatformActions()
  const actions = useMemo(() => ({ ...platformActions, sendMessage }), [platformActions, sendMessage])
  const viewportRef = useRef<HTMLDivElement>(null)
  const scrollKey = assistant?.id ?? 'runtime-default'

  return (
    <StreamStyleContext value={route === 'summary' ? writing : chat}>
      <MessageContentProvider
        messages={messages}
        partsByMessageId={partsByMessageId}
        renderConfig={renderConfig}
        actions={actions}>
        <ScrollArea
          key={scrollKey}
          type="hover"
          className="w-full flex-1 bg-transparent!"
          viewportProps={{
            id: 'messages',
            ref: viewportRef,
            className: 'overflow-x-hidden [overflow-anchor:none]'
          }}
          contentProps={{ className: 'flex min-h-full flex-col items-center justify-end pb-5' }}>
          {messages.map((message, index) => (
            <MessageItem
              key={message.id}
              message={message}
              index={messages.length - index - 1}
              total={messages.length}
              route={route}
            />
          ))}
          {!isOutputted && <StreamWait />}
        </ScrollArea>
        <StreamFollow key={`follow-${scrollKey}`} viewport={viewportRef} />
      </MessageContentProvider>
    </StreamStyleContext>
  )
}

export default Messages
