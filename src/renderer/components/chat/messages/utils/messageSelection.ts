import { messageProjectionService } from '@renderer/services/aiTransport'
import type { MessageExportView } from '@renderer/types/messageExport'
import { buildCitationPartsRegistry, getPriorCitationParts } from '@renderer/utils/message/citations'
import type { ComposerRichClipboardContent } from '@renderer/utils/message/composerClipboard'
import { createComposerRichClipboardContentFromPartGroups } from '@renderer/utils/message/composerClipboard'
import { getComposerTextFromParts } from '@renderer/utils/message/composerTokens'
import { type MessagePartRows, messagePartsAt } from '@renderer/utils/message/messagePartRows'

import type { MessageListItem } from '../types'
import { createMessageExportView } from './messageListItem'
import { getScheduledRunReport } from './scheduledRunReport'

function getExportableSelectedMessageIds(
  messageIds: readonly string[],
  orderedMessages: readonly MessageListItem[]
): string[] {
  const messageById = new Map(orderedMessages.map((message) => [message.id, message]))
  return getOrderedSelectedMessageIds(messageIds, orderedMessages).filter((messageId) => {
    const message = messageById.get(messageId)
    return !message || !getScheduledRunReport(message)
  })
}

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

  return getExportableSelectedMessageIds(messageIds, orderedMessages)
    .map((messageId) => {
      const message = messageById.get(messageId)
      if (!message) return null
      return createMessageExportView(
        message,
        messageProjectionService.readParts(messagePartsAt(partsByMessageId, messageId) ?? []),
        getPriorCitationParts(citationRegistry, messageId)
      )
    })
    .filter((message): message is MessageExportView => message !== null)
}

export function getSelectedMessagesPlainText(
  messageIds: readonly string[],
  orderedMessages: readonly MessageListItem[],
  partsByMessageId: MessagePartRows
): string {
  return getExportableSelectedMessageIds(messageIds, orderedMessages)
    .map((messageId) =>
      getComposerTextFromParts(messageProjectionService.readParts(messagePartsAt(partsByMessageId, messageId) ?? []))
    )
    .filter(Boolean)
    .join('\n\n---\n\n')
}

export function getSelectedMessagesRichClipboardContent(
  messageIds: readonly string[],
  orderedMessages: readonly MessageListItem[],
  partsByMessageId: MessagePartRows
): ComposerRichClipboardContent | null {
  const partGroups = getExportableSelectedMessageIds(messageIds, orderedMessages).map((messageId) =>
    messageProjectionService.readParts(messagePartsAt(partsByMessageId, messageId) ?? [])
  )

  return createComposerRichClipboardContentFromPartGroups(partGroups, '\n\n---\n\n')
}
