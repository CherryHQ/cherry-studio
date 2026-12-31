import type { CherryMessagePart, MessageRole, MessageStatus } from '@shared/data/types/message'

import { dropEmptyContentParts, stripTransientStatusParts } from '../persistence/PersistenceBackend'

interface EmptyPausedTurnMessage {
  role: MessageRole
  status: MessageStatus
  data: { parts?: CherryMessagePart[] }
}

// Keep the transcript intact; an unanswered, stopped request must not become the next turn's instructions.
export function omitEmptyPausedTurns<T extends EmptyPausedTurnMessage>(messages: T[]): T[] {
  const history: T[] = []
  let turnStart = -1
  for (const message of messages) {
    if (message.role === 'user') {
      const replies = turnStart >= 0 ? history.slice(turnStart + 1) : []
      if (
        replies.length > 0 &&
        replies.every(
          (reply) =>
            reply.role === 'assistant' &&
            reply.status === 'paused' &&
            dropEmptyContentParts(stripTransientStatusParts(reply.data.parts ?? [])).every(
              (part) => part.type === 'step-start'
            )
        )
      ) {
        history.splice(turnStart)
      }
      turnStart = history.length
    }
    history.push(message)
  }
  return history
}
