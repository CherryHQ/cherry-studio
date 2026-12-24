import { Emitter } from '@main/core/lifecycle'
import type { CherryMessagePart } from '@shared/data/types/message'

// Only expose completion metadata. Message contents and identifiers stay with the stream.
const completed = new Emitter<{ userInitiated: boolean; hasText: boolean }>()
export const onReplyCompleted = completed.event

export function notifyReplyCompleted(userInitiated: boolean, parts: readonly CherryMessagePart[]) {
  if (!completed.listenerCount) return
  completed.fire({ userInitiated, hasText: parts.some((part) => part.type === 'text' && part.text.trim().length > 0) })
}
