import type { FC } from 'react'
import { useMemo, useRef } from 'react'

import { ScrollArea } from '@cherrystudio/ui'
import { useMessageListRenderConfig } from '@renderer/components/chat/messages/hooks/useMessageListRenderConfig'
import { useMessagePlatformActions } from '@renderer/components/chat/messages/hooks/useMessagePlatformActions'
import { MessageContentProvider } from '@renderer/components/chat/messages/MessageContentProvider'
import type { MessageListActions, MessageListItem } from '@renderer/components/chat/messages/types'
import PermissionRequestComposer from '@renderer/components/composer/variants/PermissionRequestComposer'
import { findNextPendingPermissionRequest } from '@renderer/components/composer/variants/permissionRequestComposerRequest'
import { chat, writing, StreamFollow, StreamStyleContext, StreamWait } from '@renderer/components/StreamText'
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
  respondToolApproval?: MessageListActions['respondToolApproval']
}

const Messages: FC<Props> = ({
  assistant,
  route,
  isOutputted,
  messages,
  partsByMessageId,
  sendMessage,
  respondToolApproval
}) => {
  const { renderConfig } = useMessageListRenderConfig()
  const platformActions = useMessagePlatformActions()
  const actions = useMemo(
    () => ({ ...platformActions, sendMessage, respondToolApproval }),
    [platformActions, sendMessage, respondToolApproval]
  )
  const viewportRef = useRef<HTMLDivElement>(null)
  const scrollKey = assistant?.id ?? 'runtime-default'
  // Awaiting-approval tools render `null` inline (the composer override is
  // the only approve/deny UI in the main chat); Quick Assistant has no
  // composer surface, so render that same permission composer here or a
  // covered tool call would pause with no way to answer it. Keyboard
  // shortcuts stay off: this window's own Enter/Esc handling owns the keys.
  const pendingPermissionRequest = useMemo(
    () => (respondToolApproval ? findNextPendingPermissionRequest(partsByMessageId) : null),
    [partsByMessageId, respondToolApproval]
  )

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
        {pendingPermissionRequest && respondToolApproval && (
          <PermissionRequestComposer
            request={pendingPermissionRequest}
            onRespond={respondToolApproval}
            keyboardShortcuts={false}
            className="shrink-0"
          />
        )}
        <StreamFollow key={`follow-${scrollKey}`} viewport={viewportRef} />
      </MessageContentProvider>
    </StreamStyleContext>
  )
}

export default Messages
