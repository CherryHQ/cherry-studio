import { memo } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { useRightPanelPresentationMaximized } from '@renderer/components/chat/panes/Shell'
import type { ComposerContextValue } from '@renderer/components/composer/ComposerContext'
import ConversationComposerSlot from '@renderer/components/composer/ConversationComposerSlot'
import {
  type ChatConversationControlsChangeHandler,
  ChatPlacementComposer
} from '@renderer/components/composer/variants/ChatComposer'
import type { ComposerChatTarget } from '@shared/ai/transport'
import type { ModelPromptPair, CherryMessagePart } from '@shared/data/types/message'
import type { UniqueModelId } from '@shared/data/types/model'

import type { AddNewTopicPayload } from './types'

interface ChatComposerSlotBaseProps {
  topicId: string
  assistantId?: string
  onSend: (
    text: string,
    options?: {
      modelPrompts?: ModelPromptPair[]
      mentionedModels?: UniqueModelId[]
      userMessageParts?: CherryMessagePart[]
      chatTarget?: ComposerChatTarget
    }
  ) => Promise<boolean>
  onNewTopic?: (payload?: AddNewTopicPayload) => void | Promise<void>
  onCreateEmptyTopic?: (payload?: AddNewTopicPayload) => void | Promise<void>
  composerContext?: ComposerContextValue
  onConversationControlsChange?: ChatConversationControlsChangeHandler
}

type ChatComposerSlotProps =
  | (ChatComposerSlotBaseProps & { placement: 'home'; sendDisabled?: never })
  | (ChatComposerSlotBaseProps & { placement: 'docked'; sendDisabled?: boolean })

function ChatComposerSlot({
  placement,
  topicId,
  assistantId,
  onSend,
  onNewTopic,
  onCreateEmptyTopic,
  sendDisabled,
  composerContext,
  onConversationControlsChange
}: ChatComposerSlotProps) {
  const compactWhenSingleLine = useRightPanelPresentationMaximized()
  const [narrowMode] = usePreference('chat.narrow_mode')
  const fallback =
    placement === 'home' ? (
      <ChatPlacementComposer
        placement="home"
        scopeKey={topicId}
        topicId={topicId}
        assistantId={assistantId}
        onSend={onSend}
        onNewTopic={onNewTopic}
        onCreateEmptyTopic={onCreateEmptyTopic}
        externalContextControls
        compactWhenSingleLine={compactWhenSingleLine}
        onConversationControlsChange={onConversationControlsChange}
      />
    ) : (
      <ChatPlacementComposer
        placement="docked"
        scopeKey={topicId}
        topicId={topicId}
        assistantId={assistantId}
        onSend={onSend}
        onNewTopic={onNewTopic}
        onCreateEmptyTopic={onCreateEmptyTopic}
        sendDisabled={sendDisabled}
        externalContextControls
        compactWhenSingleLine={compactWhenSingleLine}
        onConversationControlsChange={onConversationControlsChange}
      />
    )

  return (
    <ConversationComposerSlot
      topicId={topicId}
      composerContext={composerContext}
      narrowMode={placement === 'home' || narrowMode}
      fallback={fallback}
    />
  )
}

export default memo(ChatComposerSlot)
