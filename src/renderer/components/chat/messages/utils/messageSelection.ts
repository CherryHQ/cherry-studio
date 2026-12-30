import { messageProjectionService } from '@renderer/services/aiTransport'
import type { MessageExportView } from '@renderer/types/messageExport'
import { buildCitationPartsRegistry, getPriorCitationParts } from '@renderer/utils/message/citations'
import type { ComposerRichClipboardContent } from '@renderer/utils/message/composerClipboard'
import { createComposerRichClipboardContentFromPartGroups } from '@renderer/utils/message/composerClipboard'
import { getAnswerPartsForCopy, getComposerTextFromParts } from '@renderer/utils/message/composerTokens'
import { type MessagePartRows, messagePartsAt } from '@renderer/utils/message/messagePartRows'
import { isNonExportablePartsOnly } from '@shared/data/types/uiParts'

import type { MessageListItem } from '../types'
import { createMessageExportView } from './messageListItem'

export function getOrderedSelectedMessageIds(
  messageIds: readonly string[],
  orderedMessages: readonly Pick<MessageListItem, 'id'>[]
): string[] {
  if (orderedMessages.length === 0) return [...messageIds]

  const selected = new Set(messageIds)
  const orderedIds = orderedMessages.filter((message) => selected.has(message.id)).map((message) => message.id)
  const orderedIdSet = new Set(orderedIds)

  return [...orderedIds, ...messageIds.filter((messageId) => !orderedIdSet.has(messageId))]
}

export function createSelectedMessageExportViews(
  messageIds: readonly string[],
  orderedMessages: readonly MessageListItem[],
  partsByMessageId: MessagePartRows
): MessageExportView[] {
  const messageById = new Map(orderedMessages.map((message) => [message.id, message]))
  // Earlier messages count as citation sources whether or not they are selected.
  const citationRegistry = buildCitationPartsRegistry(
    orderedMessages.map((message) => message.id),
    partsByMessageId
  )

  return getOrderedSelectedMessageIds(messageIds, orderedMessages)
    .map((messageId) => {
      const message = messageById.get(messageId)
      if (
        !message ||
        message.isContextBoundary ||
        message.presentation === 'marker' ||
        message.presentation === 'interrupted'
      ) {
        return null
      }
      const parts = messageProjectionService.readParts(messagePartsAt(partsByMessageId, messageId) ?? [])
      if (isNonExportablePartsOnly(parts)) return null
      return createMessageExportView(message, parts, getPriorCitationParts(citationRegistry, messageId))
    })
    .filter((message): message is MessageExportView => message !== null)
}

export function getSelectedMessagesPlainText(
  messageIds: readonly string[],
  orderedMessages: readonly MessageListItem[],
  partsByMessageId: MessagePartRows
): string {
  return getOrderedSelectedMessageIds(messageIds, orderedMessages)
    .map((messageId) =>
      getComposerTextFromParts(
        getAnswerPartsForCopy(messageProjectionService.readParts(messagePartsAt(partsByMessageId, messageId) ?? []))
      )
    )
    .filter(Boolean)
    .join('\n\n---\n\n')
}

export function getSelectedMessagesRichClipboardContent(
  messageIds: readonly string[],
  orderedMessages: readonly MessageListItem[],
  partsByMessageId: MessagePartRows
): ComposerRichClipboardContent | null {
  const partGroups = getOrderedSelectedMessageIds(messageIds, orderedMessages).map((messageId) =>
    getAnswerPartsForCopy(messageProjectionService.readParts(messagePartsAt(partsByMessageId, messageId) ?? []))
  )

  return createComposerRichClipboardContentFromPartGroups(partGroups, '\n\n---\n\n')
}
