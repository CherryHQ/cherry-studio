/**
 * Thin stateless body-limit safety net for internal gateway requests (principally external CLI
 * runtimes such as Claude Code, Codex, and ACP whose transcripts Cherry does not own).
 * All compaction algorithms, dual watermarks, and deterministic caches live in
 * `@main/ai/messages/outboundMediaBudget`.
 */

import {
  compactOutboundImageDataUrl,
  compactOutboundMedia,
  currentTurnMaxImageBytesFor,
  declaredUpstreamBodyLimit,
  DEFAULT_UPSTREAM_BODY_LIMIT,
  exceedsHardOutboundPayloadCap,
  isInlineImagePart,
  outboundMediaBudgetFor,
  pruneOutboundMedia,
  resolveProtectedMessageIndex,
  upstreamBodyLimit
} from '@main/ai/messages/outboundMediaBudget'
import type { CherryUIMessage } from '@shared/data/types/message'

export {
  compactOutboundMedia,
  currentTurnMaxImageBytesFor,
  declaredUpstreamBodyLimit,
  DEFAULT_UPSTREAM_BODY_LIMIT,
  exceedsHardOutboundPayloadCap,
  outboundMediaBudgetFor,
  pruneOutboundMedia,
  upstreamBodyLimit
}

export interface ImageHistoryBudget {
  high: number
  target: number
  step: number
}

export function imageHistoryBudgetFor(bodyLimit: number): ImageHistoryBudget {
  return { high: (bodyLimit * 5) / 8, target: (bodyLimit * 3) / 8, step: bodyLimit / 8 }
}

export const AGENT_IMAGE_HISTORY_BUDGET = imageHistoryBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT)

export function maxInlineImageBytesFor(bodyLimit: number): number {
  return bodyLimit / 8
}

export const OMITTED_HISTORY_IMAGE_TEXT =
  '[image omitted from this request to stay under the request size limit; if you still need it, re-read its source or ask the user to share it again]'

interface ImageHistoryBudgetResult {
  messages: CherryUIMessage[]
  omittedCount: number
  omittedBytes: number
}

function inlineImageBytes(part: CherryUIMessage['parts'][number]): number {
  return isInlineImagePart(part) && part.type === 'file' ? part.url.length : 0
}

/** Legacy byte-only image pruner retained for backwards compatibility. */
export function pruneHistoryImages(
  messages: CherryUIMessage[],
  budget: ImageHistoryBudget = AGENT_IMAGE_HISTORY_BUDGET
): ImageHistoryBudgetResult {
  let total = 0
  for (const message of messages) for (const part of message.parts) total += inlineImageBytes(part)
  if (total <= budget.high) return { messages, omittedCount: 0, omittedBytes: 0 }

  const protectedIndex = resolveProtectedMessageIndex(messages)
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

interface InlineImageCompactionResult {
  messages: CherryUIMessage[]
  reencodedCount: number
  savedBytes: number
}

/** Legacy same-dimension JPEG/WebP compactor delegating to the shared deterministic variant cache. */
export async function compactInlineImages(
  messages: CherryUIMessage[],
  maxImageBytes: number
): Promise<InlineImageCompactionResult> {
  let reencodedCount = 0
  let savedBytes = 0
  const next: CherryUIMessage[] = []
  for (const message of messages) {
    let parts: CherryUIMessage['parts'] | undefined
    for (const [index, part] of message.parts.entries()) {
      const bytes = inlineImageBytes(part)
      if (bytes <= maxImageBytes || part.type !== 'file' || part.mediaType === 'image/svg+xml') continue
      const compacted = await compactOutboundImageDataUrl(part.url, part.mediaType, 'current-turn', maxImageBytes)
      if (!compacted) continue
      parts ??= [...message.parts]
      parts[index] = { ...part, mediaType: compacted.mediaType, url: compacted.url }
      reencodedCount++
      savedBytes += compacted.savedBytes
    }
    next.push(parts ? { ...message, parts } : message)
  }
  return reencodedCount > 0 ? { messages: next, reencodedCount, savedBytes } : { messages, reencodedCount, savedBytes }
}
