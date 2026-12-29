import type { CherryUIMessage } from '@shared/data/types/message'

/**
 * Side-pane delegation flows render incoming task prompts inline as normal user prompt bubbles
 * instead of collapsed cross-session delivery cards.
 */
export function normalizeDelegationFlowMessages(messages: readonly CherryUIMessage[]): CherryUIMessage[] {
  let changed = false
  const next = messages.map((message) => {
    const delivery = message.metadata?.delivery
    if (message.role !== 'user' || !delivery?.delegation || delivery.inReplyTo || delivery.approvalReview) {
      return message
    }
    changed = true
    return {
      ...message,
      metadata: {
        ...message.metadata,
        delivery: undefined
      }
    }
  })
  return changed ? next : [...messages]
}
