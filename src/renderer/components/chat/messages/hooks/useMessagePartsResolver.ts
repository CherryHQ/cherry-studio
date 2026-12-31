import { useCallback } from 'react'

import { messagePartsAt, type MessagePartRows } from '@renderer/utils/message/messagePartRows'
import type { CherryMessagePart } from '@shared/data/types/message'

const EMPTY_MESSAGE_PARTS: CherryMessagePart[] = []

/**
 * Stable parts lookup for turn navigation: served parts win over the streaming
 * history copy, and a message with neither yields one shared empty array so
 * repeated lookups never allocate.
 */
export function useMessagePartsResolver(
  partsByMessageId: MessagePartRows | null | undefined,
  historyPartsByMessageId: MessagePartRows | null | undefined
) {
  return useCallback(
    (messageId: string) =>
      messagePartsAt(partsByMessageId, messageId) ??
      messagePartsAt(historyPartsByMessageId, messageId) ??
      EMPTY_MESSAGE_PARTS,
    [partsByMessageId, historyPartsByMessageId]
  )
}
