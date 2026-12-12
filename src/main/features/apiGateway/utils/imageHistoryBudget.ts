/**
 * Internal Agent requests replay every earlier tool-result image (pi `read`, Codex
 * `view_image`, MCP screenshots) as inline base64 on each turn. Without a bound the
 * accumulated images push the request body past the upstream body limit (32 MiB on
 * Cherry Cloud, 5 MiB on Radeon Cloud) and every later request in the session fails. This
 * keeps the inline images inside a byte budget for one request only; stored history is
 * never touched.
 */
import { createHash } from 'node:crypto'

import { reencodeAsJpeg } from '@main/utils/image'
import type { CherryUIMessage } from '@shared/data/types/message'
import type { Provider } from '@shared/data/types/provider'
import { parseDataUrl } from '@shared/utils/dataUrl'
import { matchesPreset } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

const MiB = 1024 * 1024

/** Request body limit assumed for upstreams without a known smaller one (Cherry Cloud's). */
export const DEFAULT_UPSTREAM_BODY_LIMIT = 32 * MiB

/**
 * Request body limit of the upstream behind `provider`. Radeon Cloud rejects bodies over
 * 5 MiB with HTTP 413 ("Request body is N bytes, over the 5242880 byte limit").
 */
export function upstreamBodyLimit(provider: Pick<Provider, 'id' | 'presetProviderId'>): number {
  return matchesPreset(provider, SystemProviderIds['radeon-cloud']) ? 5 * MiB : DEFAULT_UPSTREAM_BODY_LIMIT
}

export interface ImageHistoryBudget {
  high: number
  target: number
  step: number
}

/**
 * Inline image bytes above which older images are omitted (`high`), the most that remain afterwards
 * (`target`), and the step omitted bytes are rounded up to so the cut point, and the cached prefix,
 * rarely moves. Leaves room under the request body limit for text history, tool schemas, and JSON framing.
 */
export function imageHistoryBudgetFor(bodyLimit: number): ImageHistoryBudget {
  return { high: (bodyLimit * 5) / 8, target: (bodyLimit * 3) / 8, step: bodyLimit / 8 }
}

/** Budget for the default 32 MiB body: 20 MiB high, 12 MiB target, 4 MiB step. */
export const AGENT_IMAGE_HISTORY_BUDGET = imageHistoryBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT)

/** Largest inline image (data URL length) sent as-is; bigger ones are re-encoded as JPEG. */
export function maxInlineImageBytesFor(bodyLimit: number): number {
  return bodyLimit / 8
}

export const OMITTED_HISTORY_IMAGE_TEXT =
  '[image omitted from this request to stay under the request size limit; if you still need it, re-read its source or ask the user to share it again]'

interface ImageHistoryBudgetResult {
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
 * bytes exceed `AGENT_IMAGE_HISTORY_BUDGET.high`, bringing them to at most its `target`. Images of the
 * current turn are always kept: every message after the last assistant message (the newest tool results and any
 * trailing runtime reminders), or the last user message when an assistant message ends the history. Returns the
 * input array unchanged when nothing is omitted.
 */
export function pruneHistoryImages(
  messages: CherryUIMessage[],
  budget: ImageHistoryBudget = AGENT_IMAGE_HISTORY_BUDGET
): ImageHistoryBudgetResult {
  let total = 0
  for (const message of messages) for (const part of message.parts) total += inlineImageBytes(part)
  if (total <= budget.high) return { messages, omittedCount: 0, omittedBytes: 0 }

  const lastUser = messages.findLastIndex((message) => message.role === 'user')
  const lastAssistant = messages.findLastIndex((message) => message.role === 'assistant')
  const protectedIndex = Math.min(lastAssistant + 1, lastUser >= 0 ? lastUser : messages.length - 1)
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
  /** Wire bytes (data URL length) saved by re-encoding. */
  savedBytes: number
}

const REENCODE_CACHE_SIZE = 16
/** Re-encoded data URL by source hash, or `null` when re-encoding does not help. Every turn replays the same images. */
const reencodeCache = new Map<string, string | null>()

async function reencodedDataUrl(url: string): Promise<string | null> {
  const key = createHash('sha256').update(url).digest('hex')
  if (reencodeCache.has(key)) {
    const cached = reencodeCache.get(key)!
    reencodeCache.delete(key)
    reencodeCache.set(key, cached)
    return cached
  }
  let next: string | null = null
  const parsed = parseDataUrl(url)
  if (parsed?.isBase64) {
    try {
      const jpeg = await reencodeAsJpeg(Buffer.from(parsed.data, 'base64'))
      const candidate = `data:image/jpeg;base64,${jpeg.toString('base64')}`
      if (candidate.length < url.length) next = candidate
    } catch {
      // Undecodable bytes go out unchanged; the upstream reports them as before.
    }
  }
  reencodeCache.set(key, next)
  if (reencodeCache.size > REENCODE_CACHE_SIZE) reencodeCache.delete(reencodeCache.keys().next().value!)
  return next
}

/**
 * Re-encode inline images larger than `maxImageBytes` as JPEG at the same pixel dimensions, in every
 * message including the current turn, so one large PNG cannot exceed a small body limit by itself.
 * Geometry is kept because screenshot click coordinates refer to the captured pixels. An image is
 * replaced only when the JPEG is smaller. Returns the input array unchanged when nothing is re-encoded.
 */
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
      const url = await reencodedDataUrl(part.url)
      if (!url) continue
      parts ??= [...message.parts]
      parts[index] = { ...part, mediaType: 'image/jpeg', url }
      reencodedCount++
      savedBytes += bytes - url.length
    }
    next.push(parts ? { ...message, parts } : message)
  }
  return reencodedCount > 0 ? { messages: next, reencodedCount, savedBytes } : { messages, reencodedCount, savedBytes }
}
