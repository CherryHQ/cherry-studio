import { createHash, randomUUID } from 'node:crypto'

export const COMMAND_CODE_SESSION_HEADER = 'CommandCode-Session-Id'

export function buildConversationHeaders(header: string, conversationId: string): Record<string, string> {
  return {
    [header]: header === COMMAND_CODE_SESSION_HEADER ? formatConversationHeaderValue(conversationId) : conversationId
  }
}

function formatConversationHeaderValue(conversationId: string): string {
  const trimmed = conversationId.trim()
  if (!trimmed) return `session-${randomUUID()}`
  if (/^[!-~]{1,256}$/.test(trimmed)) return trimmed
  return `session-${createHash('sha256').update(conversationId).digest('hex')}`
}
