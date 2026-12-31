import { sha256Hex } from './sha256'

export const COMMAND_CODE_SESSION_HEADER = 'CommandCode-Session-Id'

function fallbackUuid(): string {
  const webCrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (typeof webCrypto?.randomUUID === 'function') return webCrypto.randomUUID()
  let ts = Date.now()
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = ((ts + Math.random() * 16) % 16) | 0
    ts = Math.floor(ts / 16)
    return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}

export function buildConversationHeaders(
  header: string,
  conversationId: string,
  randomUUID: () => string = fallbackUuid
): Record<string, string> {
  return {
    [header]:
      header === COMMAND_CODE_SESSION_HEADER
        ? formatConversationHeaderValue(conversationId, randomUUID)
        : conversationId
  }
}

function formatConversationHeaderValue(conversationId: string, randomUUID: () => string): string {
  const trimmed = conversationId.trim()
  if (!trimmed) return `session-${randomUUID()}`
  if (/^[!-~]{1,256}$/.test(trimmed)) return trimmed
  return `session-${sha256Hex(conversationId)}`
}
