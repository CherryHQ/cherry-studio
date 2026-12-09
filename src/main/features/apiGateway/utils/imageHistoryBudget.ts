/**
 * Internal Agent requests replay every earlier tool-result image (pi `read`, Codex
 * `view_image`, MCP screenshots) as inline base64 on each turn. Without a bound the
 * accumulated images push the request body past the upstream gateway limit
 * (32 MiB on Cherry Cloud) and every later request in the session fails. This keeps the
 * replayed inline images inside a byte budget for one request only; stored history is
 * never touched.
 */
import type { CherryUIMessage } from '@shared/data/types/message'

const MiB = 1024 * 1024

export interface ImageHistoryBudget {
  /** Inline image bytes above which older images are omitted. */
  high: number
  /** Inline image bytes the request is brought down to (at most). */
  target: number
  /** Omitted bytes are rounded up to this step so the cut point, and the cached prefix, rarely moves. */
  step: number
}

/** Leaves room under a 32 MiB request body for text history, tool schemas, and JSON framing. */
export const AGENT_IMAGE_HISTORY_BUDGET: ImageHistoryBudget = { high: 20 * MiB, target: 12 * MiB, step: 4 * MiB }

export const OMITTED_HISTORY_IMAGE_TEXT =
  '[image omitted from this request to stay under the request size limit; read the file again if you still need it]'

export interface ImageHistoryBudgetResult {
  messages: CherryUIMessage[]
  omittedCount: number
  /** Wire bytes (data URL length) removed from the request. */
  omittedBytes: number
}

/** Wire size of an inline `data:` image part, 0 for anything else (remote URLs cost no body bytes). */
function inlineImageBytes(part: CherryUIMessage['parts'][number]): number {
  if (part.type !== 'file') return 0
  return part.mediaType.startsWith('image/') && part.url.startsWith('data:') ? part.url.length : 0
}

/**
 * Replace the oldest inline images with a text placeholder when the request's inline image
 * bytes exceed `budget.high`, bringing them to at most `budget.target`. Images in the last user
 * message (the newest tool result or the current attachments) are always kept. Returns the input
 * array unchanged when nothing is omitted.
 */
export function pruneHistoryImages(
  messages: CherryUIMessage[],
  budget: ImageHistoryBudget = AGENT_IMAGE_HISTORY_BUDGET
): ImageHistoryBudgetResult {
  let total = 0
  for (const message of messages) for (const part of message.parts) total += inlineImageBytes(part)
  if (total <= budget.high) return { messages, omittedCount: 0, omittedBytes: 0 }

  const lastUser = messages.findLastIndex((message) => message.role === 'user')
  const protectedIndex = lastUser >= 0 ? lastUser : messages.length - 1
  const toOmit = Math.ceil((total - budget.target) / budget.step) * budget.step
  let omittedBytes = 0
  let omittedCount = 0
  const next = messages.map((message, index) => {
    if (index >= protectedIndex || omittedBytes >= toOmit) return message
    let changed = false
    const parts = message.parts.map((part) => {
      const bytes = omittedBytes < toOmit ? inlineImageBytes(part) : 0
      if (bytes === 0) return part
      omittedBytes += bytes
      omittedCount++
      changed = true
      return { type: 'text' as const, text: OMITTED_HISTORY_IMAGE_TEXT }
    })
    return changed ? { ...message, parts } : message
  })
  return omittedCount > 0 ? { messages: next, omittedCount, omittedBytes } : { messages, omittedCount, omittedBytes }
}
