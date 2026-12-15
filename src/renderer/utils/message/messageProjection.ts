import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import { isBlankUserTurn } from '@shared/data/types/uiParts'

export function isRenderableConversationMessage(message: CherryUIMessage): boolean {
  return !isBlankUserTurn({ role: message.role, status: message.metadata?.status, parts: message.parts })
}

export function uiMessagesToPartsMap(messages: CherryUIMessage[]): Record<string, CherryMessagePart[]> {
  const map: Record<string, CherryMessagePart[]> = {}
  for (const message of messages) {
    if (message.parts.length > 0) {
      map[message.id] = message.parts
    }
  }
  return map
}
