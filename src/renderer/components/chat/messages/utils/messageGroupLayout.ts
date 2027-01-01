import type { MultiModelMessageStyle } from '@shared/data/preference/preferenceTypes'

import type { MessageListItem, MessageUiState } from '../types'
import { isMessageListItemProcessing } from './messageListItem'

const WIDE_MULTI_MODEL_LAYOUTS = new Set<MultiModelMessageStyle>(['horizontal', 'grid'])

export function isAssistantMultiModelGroup(messages: MessageListItem[]): boolean {
  return (
    messages.length > 1 &&
    messages.every((message) => message.role === 'assistant' && !message.historicalProcessGroupId)
  )
}

// Regeneration can replace every reply while the question still owns the same group.
export function getGroupLayoutMessageId(first: MessageListItem): string {
  return first.parentId ?? first.id
}

export function getEffectiveMultiModelMessageStyle(
  messages: MessageListItem[],
  getMessageUiState: (messageId: string) => MessageUiState,
  defaultStyle: MultiModelMessageStyle
): MultiModelMessageStyle {
  if (messages[0]?.historicalProcessGroupId) return 'vertical'
  if (messages.length < 2) return 'fold'

  const ui = getMessageUiState(getGroupLayoutMessageId(messages[0]))
  return (ui.multiModelMessageStyle as MultiModelMessageStyle) || defaultStyle
}

export function getPreferredGroupMessage(
  messages: MessageListItem[],
  getMessageUiState: (messageId: string) => MessageUiState,
  activeBranchMessageId: string | null = messages.find((message) => message.isActiveBranch)?.id ?? null
) {
  return (
    messages.find((message) => {
      const ui = getMessageUiState(message.id)
      return ui.foldSelected && (ui.foldSelectedBranchId ?? null) === activeBranchMessageId
    }) ??
    messages.find((message) => message.isActiveBranch) ??
    messages.find(isMessageListItemProcessing) ??
    messages.at(-1)
  )
}

export function shouldUseWideLayoutForMessageGroup(
  messages: MessageListItem[],
  getMessageUiState: (messageId: string) => MessageUiState,
  defaultStyle: MultiModelMessageStyle,
  isMultiSelectMode: boolean
): boolean {
  if (isMultiSelectMode || !isAssistantMultiModelGroup(messages)) return false

  return WIDE_MULTI_MODEL_LAYOUTS.has(getEffectiveMultiModelMessageStyle(messages, getMessageUiState, defaultStyle))
}
