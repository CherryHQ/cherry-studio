import { extractMessagePreview } from '@renderer/utils/message/messagePreview'
import { isHiddenSubagentDelivery } from '@shared/ai/agentSessionDelivery'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import { hasSubagentDeliveryPart } from '@shared/data/types/uiParts'

export interface QueuedSessionDeliveryItem {
  id: string
  senderAgentName: string
  senderSessionName: string
  senderSessionId: string
  previewText?: string
}

/** Accepted cross-Session deliveries wait in the composer queue until the target Session is idle. */
export function getQueuedSessionDeliveries(
  messages: readonly CherryUIMessage[] | undefined
): QueuedSessionDeliveryItem[] {
  if (!messages?.length) return []
  const queued: QueuedSessionDeliveryItem[] = []
  for (const message of messages) {
    const delivery = message.metadata?.delivery
    if (
      message.role !== 'user' ||
      delivery?.status !== 'accepted' ||
      isHiddenSubagentDelivery(delivery) ||
      hasSubagentDeliveryPart(message.parts)
    ) {
      continue
    }
    const textPart = message.parts.find(
      (part): part is Extract<CherryMessagePart, { type: 'text' }> => part.type === 'text'
    )
    queued.push({
      id: message.id,
      senderSessionId: delivery.sender.sessionId,
      senderAgentName: delivery.senderSnapshot?.agentName.trim() || delivery.sender.agentId,
      senderSessionName: delivery.senderSnapshot?.sessionName.trim() || delivery.sender.sessionId,
      previewText: extractMessagePreview(textPart?.text)
    })
  }
  return queued
}
