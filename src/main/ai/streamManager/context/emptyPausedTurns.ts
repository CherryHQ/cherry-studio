import type { Message } from '@shared/data/types/message'

import { dropEmptyContentParts, stripTransientStatusParts } from '../persistence/PersistenceBackend'

// A trailing stopped turn is only dropped when a later user row arrives, so a window slice needs a sentinel
// row to flush its own tail. The sentinel is always last and is removed again by `trimStoppedTail`.
const TAIL_SENTINEL = { role: 'user', status: 'success', data: { parts: [] } }

/** Drop unanswered stopped turns from a slice that does not reach the end of the transcript. */
export function trimStoppedTail<T extends Pick<Message, 'role' | 'status' | 'data'>>(messages: T[]): T[] {
  const flushed = omitEmptyPausedTurns([...messages, TAIL_SENTINEL as unknown as T])
  return flushed.slice(0, -1)
}

// Keep the transcript intact; an unanswered, stopped request must not become the next turn's instructions.
export function omitEmptyPausedTurns<T extends Pick<Message, 'role' | 'status' | 'data'>>(messages: T[]): T[] {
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
