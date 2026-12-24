import { isToolUIPart } from 'ai'

import { isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'

/**
 * Write-side size caps for `agent_session_message` persistence (#24453).
 *
 * A single agent turn could persist hundreds of megabytes (whole reasoning
 * blocks, entire PDFs, base64 images inside tool results) into the local
 * SQLite database — one report reached 19.5 GB with a 493.7 MB row. Reads are
 * cursor-paginated, but paging cannot help a single multi-hundred-MB row, and
 * startup/migration stalls on the largest row.
 *
 * These caps are enforced at the service layer before any
 * `agent_session_message_part` / `agent_session_tool_output` write, so every
 * caller (`saveMessage`, `saveMessagesTx`, import/fork paths, crash recovery)
 * shares one budget. Truncation preserves conversation structure: part order,
 * types, `toolCallId`s and deferred refs stay intact; only oversized payload
 * bytes are replaced by a bounded head/tail excerpt plus the original size.
 */

/** Per text/reasoning part cap (bytes of UTF-8). */
export const MAX_PERSISTED_TEXT_PART_BYTES = 512 * 1024

/** Per tool-result sidecar value cap (bytes of serialized JSON). */
export const MAX_PERSISTED_TOOL_OUTPUT_BYTES = 1024 * 1024

/** Per tool-input cap (bytes of serialized JSON). */
export const MAX_PERSISTED_TOOL_INPUT_BYTES = 512 * 1024

/** Per file data-URL cap (bytes of UTF-8). References stay; inline data does not. */
export const MAX_PERSISTED_FILE_URL_BYTES = 256 * 1024

/** Per-message total budget (parts JSON + offloaded tool-output JSON). */
export const MAX_PERSISTED_MESSAGE_BYTES = 5 * 1024 * 1024

/** Smallest size any single item is squeezed to while enforcing the total budget. */
const MIN_BUDGET_ITEM_BYTES = 4 * 1024

/** Absolute minimal content size used by the fallback when the budget still overflows. */
const FALLBACK_MIN_ITEM_BYTES = 512

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

/** Slice a string so its UTF-8 encoding fits in `maxBytes`, from the start. */
function sliceUtf8Start(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const encoded = Buffer.from(text, 'utf8')
  if (encoded.length <= maxBytes) return text
  // Trim trailing continuation bytes so we never split a multi-byte sequence.
  let end = maxBytes
  while (end > 0 && (encoded[end] & 0xc0) === 0x80) end -= 1
  // If we landed on a lead byte, drop it too (it starts an incomplete sequence).
  if (end > 0 && (encoded[end - 1] & 0xc0) === 0xc0) {
    const lead = encoded[end - 1]
    const expected =
      lead & 0x80 ? ((lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1) : 1
    if (encoded.length - (end - 1) < expected || end === maxBytes) {
      // `end` points at most to maxBytes; if the sequence would overflow, drop the lead byte.
      if (end === maxBytes) end -= 1
    }
  }
  return encoded.subarray(0, end).toString('utf8')
}

/** Slice a string so its UTF-8 encoding fits in `maxBytes`, keeping the tail. */
function sliceUtf8End(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const encoded = Buffer.from(text, 'utf8')
  if (encoded.length <= maxBytes) return text
  let start = encoded.length - maxBytes
  // Move forward past continuation bytes so we start on a character boundary.
  while (start < encoded.length && (encoded[start] & 0xc0) === 0x80) start += 1
  return encoded.subarray(start).toString('utf8')
}

function truncationMarker(originalBytes: number, keptBytes: number): string {
  return `\n\n…[content truncated for storage: ${originalBytes} bytes → ${keptBytes} bytes limit]…\n\n`
}

/**
 * Truncate long text to `maxBytes` UTF-8, keeping a head/tail excerpt and the
 * original size so the conversation context around the cut stays readable.
 */
export function truncateTextForPersist(text: string, maxBytes: number): string {
  const originalBytes = utf8ByteLength(text)
  if (originalBytes <= maxBytes) return text
  const marker = truncationMarker(originalBytes, maxBytes)
  const markerBytes = utf8ByteLength(marker)
  if (maxBytes <= markerBytes + 16) return sliceUtf8Start(text, maxBytes)
  const budget = maxBytes - markerBytes
  const headBytes = Math.floor(budget * 0.7)
  const tailBytes = budget - headBytes
  return sliceUtf8Start(text, headBytes) + marker + sliceUtf8End(text, tailBytes)
}

/** Truncate a serialized JSON payload, keeping a bounded text preview. */
export function truncateSerializedForPersist(serialized: string, maxBytes: number): string {
  const originalBytes = utf8ByteLength(serialized)
  if (originalBytes <= maxBytes) return serialized
  const previewHead = sliceUtf8Start(serialized, Math.floor(maxBytes * 0.5))
  const previewTail = sliceUtf8End(serialized, Math.floor(maxBytes * 0.2))
  const envelope = JSON.stringify({
    _cherryTruncated: 'tool-output',
    originalBytes,
    previewHead,
    previewTail
  })
  if (utf8ByteLength(envelope) <= maxBytes) return envelope
  // Extremely small budget: fall back to a minimal marker that always fits.
  return JSON.stringify({ _cherryTruncated: 'tool-output', originalBytes })
}

function capInputForPersist(input: unknown, maxBytes: number): unknown {
  let serialized: string
  try {
    serialized = JSON.stringify(input) ?? 'null'
  } catch {
    return { _cherryTruncated: 'tool-input', originalBytes: -1 }
  }
  if (utf8ByteLength(serialized) <= maxBytes) return input
  const truncated = truncateSerializedForPersist(serialized, maxBytes)
  try {
    return truncated.startsWith('{') ? JSON.parse(truncated) : { _cherryTruncated: 'tool-input' }
  } catch {
    return { _cherryTruncated: 'tool-input', originalBytes: utf8ByteLength(serialized) }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function capDataPayloadForPersist(data: unknown, maxBytes: number): unknown {
  let serialized: string
  try {
    serialized = JSON.stringify(data) ?? 'null'
  } catch {
    return { _cherryTruncated: 'data', originalBytes: -1 }
  }
  if (utf8ByteLength(serialized) <= maxBytes) return data
  const previewHead = sliceUtf8Start(serialized, Math.floor(maxBytes * 0.5))
  const previewTail = sliceUtf8End(serialized, Math.floor(maxBytes * 0.2))
  return {
    _cherryTruncated: 'data',
    originalBytes: utf8ByteLength(serialized),
    previewHead,
    previewTail
  }
}

/**
 * Bound a `data-agent-plan` payload while keeping its `{ entries }` shape.
 * The layout reads `part.data.entries.length` and the block safe-parses the
 * plan schema, so the generic preview envelope (no `entries`) would throw on
 * reopen. Truncate each entry's content and keep the newest entries that fit;
 * an empty entry list still satisfies the schema and renders as nothing.
 */
function capAgentPlanDataForPersist(data: unknown, maxBytes: number): unknown {
  if (!isRecord(data) || !Array.isArray(data.entries)) return capDataPayloadForPersist(data, maxBytes)
  const entries = data.entries as unknown[]
  // Reserve wrapper space so a single entry still fits: the serialized
  // `{ entries: [...] }` envelope plus per-entry JSON overhead would otherwise
  // push an exactly-at-budget content over the cap and drop the plan on reopen.
  const WRAPPER_RESERVE_BYTES = 4096
  const perEntry = Math.max(64, Math.floor((maxBytes - WRAPPER_RESERVE_BYTES) / Math.max(1, entries.length)))
  const bounded = entries.map((entry) => {
    if (!isRecord(entry) || typeof entry.content !== 'string') return entry
    if (utf8ByteLength(entry.content) <= perEntry) return entry
    return { ...entry, content: truncateTextForPersist(entry.content, perEntry) }
  })
  // Keep the newest entries that fit (the plan part is rewritten as it evolves).
  const kept: unknown[] = []
  for (let index = bounded.length - 1; index >= 0; index -= 1) {
    const candidate = [bounded[index], ...kept]
    try {
      if (utf8ByteLength(JSON.stringify({ entries: candidate }) ?? '') > maxBytes) {
        // The newest entry alone must survive in bounded form: shrink its
        // content to the remaining budget instead of dropping the plan.
        if (kept.length === 0 && index === bounded.length - 1 && isRecord(bounded[index])) {
          const single = bounded[index] as Record<string, unknown>
          if (typeof single.content === 'string') {
            let allowance = Math.max(64, maxBytes - WRAPPER_RESERVE_BYTES)
            for (let attempt = 0; attempt < 12; attempt += 1) {
              const shrunk = { ...single, content: truncateTextForPersist(single.content, allowance) }
              try {
                if (utf8ByteLength(JSON.stringify({ entries: [shrunk] }) ?? '') <= maxBytes) {
                  kept.unshift(shrunk)
                  break
                }
              } catch {
                break
              }
              if (allowance <= 64) break
              allowance = Math.max(64, Math.floor(allowance / 2))
            }
            if (kept.length > 0) continue
          }
        }
        continue
      }
    } catch {
      continue
    }
    kept.unshift(bounded[index])
  }
  // An empty entry list still satisfies the plan schema and renders as
  // nothing; other fields are dropped to guarantee the bound.
  const rebuilt = { entries: kept }
  try {
    if (utf8ByteLength(JSON.stringify(rebuilt) ?? '') <= maxBytes) return rebuilt
  } catch {
    // Fall through to the envelope below.
  }
  return capDataPayloadForPersist(data, maxBytes)
}

/**
 * Cap a content-bearing data part payload, preserving the `data-agent-plan`
 * `{ entries }` shape that the layout and block depend on.
 */
function capDataPartDataForPersist(partType: string, data: unknown, maxBytes: number): unknown {
  if (partType === 'data-agent-plan') return capAgentPlanDataForPersist(data, maxBytes)
  return capDataPayloadForPersist(data, maxBytes)
}

/**
 * Cap one part in place for persistence. Returns the same object when nothing
 * exceeds its per-part budget, so callers can skip copies on the hot path.
 */
export function capAgentMessagePartForPersist(part: CherryMessagePart): CherryMessagePart {
  if (part.type === 'text' && typeof part.text === 'string') {
    if (utf8ByteLength(part.text) <= MAX_PERSISTED_TEXT_PART_BYTES) return part
    return { ...part, text: truncateTextForPersist(part.text, MAX_PERSISTED_TEXT_PART_BYTES) }
  }
  if (part.type === 'reasoning' && typeof (part as { text?: unknown }).text === 'string') {
    const text = (part as unknown as { text: string }).text
    if (utf8ByteLength(text) <= MAX_PERSISTED_TEXT_PART_BYTES) return part
    return {
      ...(part as object),
      text: truncateTextForPersist(text, MAX_PERSISTED_TEXT_PART_BYTES)
    } as CherryMessagePart
  }
  if (part.type === 'file') {
    const url = (part as { url?: unknown }).url
    if (typeof url === 'string' && url.startsWith('data:') && utf8ByteLength(url) > MAX_PERSISTED_FILE_URL_BYTES) {
      const mediaType = (part as { mediaType?: unknown }).mediaType
      const prefix = typeof mediaType === 'string' ? `data:${mediaType};base64` : 'data:application/octet-stream;base64'
      return {
        ...(part as object),
        url: `${prefix};truncated:${utf8ByteLength(url)}bytes`
      } as CherryMessagePart
    }
    return part
  }
  // Tool parts cover both `dynamic-tool` and typed `tool-*` shapes — the AI SDK
  // may emit either, and persistence accepts both. Use the same classification
  // as the write path (`isToolUIPart`) so oversized `tool-*` inputs cannot
  // bypass the cap.
  if (isToolUIPart(part)) {
    const tool = part as unknown as Record<string, unknown>
    // Cap oversized tool inputs (e.g. an entire file passed as an argument).
    if ('input' in tool && tool.input !== undefined) {
      let inputBytes = -1
      try {
        inputBytes = utf8ByteLength(JSON.stringify(tool.input) ?? '')
      } catch {
        inputBytes = Number.MAX_SAFE_INTEGER
      }
      if (inputBytes > MAX_PERSISTED_TOOL_INPUT_BYTES) {
        return {
          ...(part as object),
          input: capInputForPersist(tool.input, MAX_PERSISTED_TOOL_INPUT_BYTES)
        } as CherryMessagePart
      }
    }
    if (tool.state === 'output-error' && typeof tool.errorText === 'string') {
      if (utf8ByteLength(tool.errorText) > MAX_PERSISTED_TEXT_PART_BYTES) {
        return {
          ...(part as object),
          errorText: truncateTextForPersist(tool.errorText, MAX_PERSISTED_TEXT_PART_BYTES)
        } as CherryMessagePart
      }
    }
    // `output-available` payloads are capped via the sidecar serialized value;
    // inline small outputs (< defer threshold) already fit the per-part budget.
    // Guard the pathological inline case (e.g. deferral skipped, import path)
    // anyway, including structured objects.
    if (tool.state === 'output-available' && tool.output !== undefined) {
      if (typeof tool.output === 'string') {
        if (utf8ByteLength(tool.output) > MAX_PERSISTED_TOOL_OUTPUT_BYTES) {
          return {
            ...(part as object),
            output: truncateTextForPersist(tool.output, MAX_PERSISTED_TOOL_OUTPUT_BYTES)
          } as CherryMessagePart
        }
      } else if (isRecord(tool.output) || Array.isArray(tool.output)) {
        // Structure-aware cap: externalized media refs keep their longest
        // fitting prefix instead of collapsing to the generic envelope.
        const cappedOutput = capToolOutputValueForPersist(tool.output)
        if (cappedOutput !== tool.output) {
          return { ...(part as object), output: cappedOutput } as CherryMessagePart
        }
      }
    }
    return part
  }
  // Content-bearing data parts (e.g. `data-acp-content`) can exceed the
  // per-message budget by themselves. Replace oversized payloads with a
  // bounded preview envelope that preserves `type`/`id` structure
  // (`data-agent-plan` keeps its `{ entries }` shape for the layout/block).
  if (typeof part.type === 'string' && part.type.startsWith('data-')) {
    const data = (part as unknown as { data?: unknown }).data
    if (data !== undefined) {
      let dataBytes = -1
      try {
        dataBytes = utf8ByteLength(JSON.stringify(data) ?? '')
      } catch {
        dataBytes = Number.MAX_SAFE_INTEGER
      }
      if (dataBytes > MAX_PERSISTED_TEXT_PART_BYTES) {
        return {
          ...(part as object),
          data: capDataPartDataForPersist(part.type, data, MAX_PERSISTED_TEXT_PART_BYTES)
        } as CherryMessagePart
      }
    }
    return part
  }
  return part
}

/** Cap every part; returns the same array when nothing changed. */
export function capAgentMessagePartsForPersist(parts: CherryMessagePart[]): CherryMessagePart[] {
  let capped: CherryMessagePart[] | undefined
  for (let index = 0; index < parts.length; index += 1) {
    const next = capAgentMessagePartForPersist(parts[index])
    if (next === parts[index]) continue
    capped ??= [...parts]
    capped[index] = next
  }
  return capped ?? parts
}

/**
 * Cap a sidecar serialized tool-output value to the per-result budget.
 * Archived wrappers (`{ output, resultProviderMetadata }`) are preserved as
 * valid wrappers by truncating the inner output; only unrecognized shapes fall
 * back to the generic truncation envelope (handled by both readers).
 */
export function capToolOutputSerializedForPersist(
  serialized: string,
  maxBytes: number = MAX_PERSISTED_TOOL_OUTPUT_BYTES
): string {
  if (utf8ByteLength(serialized) <= maxBytes) return serialized
  // Preserve the archived success wrapper so hydration (`archivedSuccess.parse`)
  // and the dedicated tool-output query (`$.output`) keep working.
  try {
    const parsed = JSON.parse(serialized) as Record<string, unknown>
    if (
      isRecord(parsed) &&
      'output' in parsed &&
      'resultProviderMetadata' in parsed &&
      isRecord(parsed.resultProviderMetadata)
    ) {
      const outputSerialized = JSON.stringify(parsed.output ?? null) ?? 'null'
      const metadataSerialized = JSON.stringify(parsed.resultProviderMetadata) ?? '{}'
      const metadataBytes = utf8ByteLength(metadataSerialized)
      // If metadata alone exceeds half the budget, it cannot be preserved as a
      // valid wrapper — fall back to the generic envelope (readers handle it).
      if (metadataBytes > Math.floor(maxBytes / 2)) {
        return truncateSerializedForPersist(serialized, maxBytes)
      }
      const allowance = Math.max(MIN_BUDGET_ITEM_BYTES, maxBytes - metadataBytes - 512)
      const truncatedOutputSerialized = truncateSerializedForPersist(outputSerialized, allowance)
      let truncatedOutput: unknown
      try {
        truncatedOutput = JSON.parse(truncatedOutputSerialized)
      } catch {
        truncatedOutput = { _cherryTruncated: 'tool-output' }
      }
      const rebuilt = JSON.stringify({ output: truncatedOutput, resultProviderMetadata: parsed.resultProviderMetadata })
      if (utf8ByteLength(rebuilt) <= maxBytes) return rebuilt
      return truncateSerializedForPersist(serialized, maxBytes)
    }
    // Archived failure wrapper (`{ isError: true, content: [{ text }] }`).
    if (
      isRecord(parsed) &&
      parsed.isError === true &&
      Array.isArray(parsed.content) &&
      parsed.content.length > 0 &&
      isRecord(parsed.content[0]) &&
      typeof parsed.content[0].text === 'string'
    ) {
      const text = parsed.content[0].text
      const metadataSerialized = parsed.resultProviderMetadata
        ? (JSON.stringify(parsed.resultProviderMetadata) ?? '{}')
        : ''
      const metadataBytes = metadataSerialized ? utf8ByteLength(metadataSerialized) : 0
      const allowance = Math.max(MIN_BUDGET_ITEM_BYTES, maxBytes - metadataBytes - 1024)
      const truncatedText = truncateTextForPersist(text, allowance)
      const rebuilt = JSON.stringify({
        ...parsed,
        content: [{ ...(parsed.content[0] as object), text: truncatedText }]
      })
      if (utf8ByteLength(rebuilt) <= maxBytes) return rebuilt
      return truncateSerializedForPersist(serialized, maxBytes)
    }
  } catch {
    // Fall through to generic truncation.
  }
  return truncateSerializedForPersist(serialized, maxBytes)
}

function serializedValueBytes(value: unknown): number {
  try {
    return utf8ByteLength(JSON.stringify(value) ?? 'null')
  } catch {
    return Number.MAX_SAFE_INTEGER
  }
}

function isAcpContentWrapperValue(
  value: unknown
): value is Record<string, unknown> & { content: Record<string, unknown> } {
  return isRecord(value) && value.type === 'content' && isRecord(value.content)
}

/** Drop the optional `sourcePath` provenance from one recognized media block. */
function stripBlockSourcePath(block: unknown): unknown {
  if (isAcpContentWrapperValue(block)) {
    const inner = stripBlockSourcePath(block.content)
    return inner === block.content ? block : { ...block, content: inner }
  }
  if (!isRecord(block) || !('sourcePath' in block)) return block
  const next = { ...block }
  delete next.sourcePath
  return next
}

/**
 * Remove `sourcePath` from every recognized media block in the container
 * positions adapters use (top-level array, `{ content: [...] }`, ACP
 * `{ type: 'content', content }` wrappers, or a single block). Externalization
 * copies the same tool-input path into every ref, so thousands of refs can
 * expand a fitting inline result past the sidecar budget; the field is
 * optional provenance and is sacrificed before any ref is dropped.
 */
function stripRecognizedSourcePaths(output: unknown): unknown {
  if (Array.isArray(output)) return output.map((item) => stripBlockSourcePath(item))
  if (isRecord(output) && Array.isArray(output.content)) {
    return { ...output, content: output.content.map((item) => stripBlockSourcePath(item)) }
  }
  return stripBlockSourcePath(output)
}

function truncationMarkerBlock(originalBytes: number, maxBytes: number, wrapped: boolean): unknown {
  const textBlock = { type: 'text', text: truncationMarker(originalBytes, maxBytes) }
  return wrapped ? { type: 'content', content: textBlock } : textBlock
}

/**
 * Keep the longest fitting prefix of a block list, appending a text marker
 * when it also fits. Returns `undefined` when not even the first block fits —
 * the generic serialized-preview fallback preserves a head excerpt better
 * than a marker-only list in that case.
 */
function trimBlockListForPersist(
  items: unknown[],
  rebuild: (kept: unknown[]) => unknown,
  maxBytes: number,
  originalBytes: number
): unknown | undefined {
  if (items.length === 0) return undefined
  const wrapped = items.every((item) => isAcpContentWrapperValue(item))
  const marker = truncationMarkerBlock(originalBytes, maxBytes, wrapped)
  const longestFitting = (withMarker: boolean): number => {
    let lo = 0
    let hi = items.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2)
      const candidate = withMarker ? [...items.slice(0, mid), marker] : items.slice(0, mid)
      if (serializedValueBytes(rebuild(candidate)) <= maxBytes) lo = mid
      else hi = mid - 1
    }
    return lo
  }
  const withMarker = longestFitting(true)
  if (withMarker > 0) return rebuild([...items.slice(0, withMarker), marker])
  const withoutMarker = longestFitting(false)
  if (withoutMarker > 0) return rebuild(items.slice(0, withoutMarker))
  return undefined
}

/**
 * Cap a decoded tool-output value to `maxBytes` of serialized JSON, preserving
 * media-block structure where possible: repeated `sourcePath` provenance is
 * dropped first, then block lists keep their longest fitting prefix. Other
 * shapes fall back to the serialized cap (archived-wrapper aware).
 *
 * This is the write gate for post-save media externalization
 * (`replaceToolOutputMedia`): converting inline images to `image_ref` blocks
 * can expand a result that fit at save time past both budgets, so the
 * expanded representation must be capped again before it is rewritten. It is
 * also reused for inline structured outputs on the regular save path.
 */
export function capToolOutputValueForPersist(
  output: unknown,
  maxBytes: number = MAX_PERSISTED_TOOL_OUTPUT_BYTES
): unknown {
  let serialized: string
  try {
    serialized = JSON.stringify(output) ?? 'null'
  } catch {
    return { _cherryTruncated: 'tool-output', originalBytes: -1 }
  }
  const originalBytes = utf8ByteLength(serialized)
  if (originalBytes <= maxBytes) return output
  if (typeof output === 'string') return truncateTextForPersist(output, maxBytes)

  const stripped = stripRecognizedSourcePaths(output)
  if (stripped !== output && serializedValueBytes(stripped) <= maxBytes) return stripped

  if (Array.isArray(stripped)) {
    const trimmed = trimBlockListForPersist(stripped, (kept) => kept, maxBytes, originalBytes)
    if (trimmed !== undefined) return trimmed
  } else if (isRecord(stripped) && Array.isArray(stripped.content)) {
    const trimmed = trimBlockListForPersist(
      stripped.content,
      (kept) => ({ ...stripped, content: kept }),
      maxBytes,
      originalBytes
    )
    if (trimmed !== undefined) return trimmed
  }

  try {
    return JSON.parse(capToolOutputSerializedForPersist(serialized, maxBytes))
  } catch {
    return { _cherryTruncated: 'tool-output', originalBytes }
  }
}

function partPersistedBytes(part: CherryMessagePart): number {
  try {
    return utf8ByteLength(JSON.stringify(part) ?? '')
  } catch {
    return Number.MAX_SAFE_INTEGER
  }
}

type PersistBudgetItem = { toolCallId: string; partId?: string; serialized: string }

/**
 * Enforce the per-message total budget across already per-part-capped parts
 * plus their offloaded sidecar values. The largest items are squeezed first;
 * pure structure (order, types, toolCallIds) is never dropped unless the
 * retained structure alone exceeds the cap (fallback below).
 *
 * The returned `retainedOriginalIndices` maps each returned part to its index
 * in the input `parts` array, so callers can keep part IDs, positions and
 * sidecar ownership aligned when the fallback drops parts (`fromParallel`
 * throws on length mismatch). `options.minItemBytes` lowers the per-item
 * squeeze floor for tight remaining budgets (incremental completion saves);
 * the default floor keeps the full-message path from over-truncating.
 */
export function enforceAgentMessagePersistBudget(
  parts: CherryMessagePart[],
  offloaded: PersistBudgetItem[],
  maxBytes: number = MAX_PERSISTED_MESSAGE_BYTES,
  options: { minItemBytes?: number } = {}
): { parts: CherryMessagePart[]; offloaded: PersistBudgetItem[]; retainedOriginalIndices: number[] } {
  const minItemBytes = Math.max(1, options.minItemBytes ?? MIN_BUDGET_ITEM_BYTES)
  const minimalBytes = Math.min(FALLBACK_MIN_ITEM_BYTES, minItemBytes)
  const totalOf = (currentParts: CherryMessagePart[], currentOffloaded: PersistBudgetItem[]): number =>
    currentParts.reduce((sum, part) => sum + partPersistedBytes(part), 0) +
    currentOffloaded.reduce((sum, item) => sum + utf8ByteLength(item.serialized), 0)
  const identity = parts.map((_, index) => index)
  if (totalOf(parts, offloaded) <= maxBytes) return { parts, offloaded, retainedOriginalIndices: identity }

  const nextParts = [...parts]
  const nextOffloaded = offloaded.map((item) => ({ ...item }))
  // Enough rounds for dozens of parts: each round halves one item. 20×512 KiB
  // needs ~20 halvings to reach 5 MiB; allow proportional headroom.
  const maxRounds = Math.max(100, (nextParts.length + nextOffloaded.length) * 6)
  for (let round = 0; round < maxRounds; round += 1) {
    const total = totalOf(nextParts, nextOffloaded)
    if (total <= maxBytes) break
    let largestOffloaded = -1
    let largestOffloadedBytes = -1
    for (let index = 0; index < nextOffloaded.length; index += 1) {
      const bytes = utf8ByteLength(nextOffloaded[index].serialized)
      if (bytes > largestOffloadedBytes) {
        largestOffloadedBytes = bytes
        largestOffloaded = index
      }
    }
    if (nextParts.length === 0 && largestOffloadedBytes <= 0) break
    // All items already at/below minimum — hand over to the fallback.
    // (Part-side minimum is checked per-candidate below; offloaded minimum here.)
    if (nextParts.length === 0 && largestOffloadedBytes <= minItemBytes) break
    // Find the largest *reducible* part: a deferred tool-result ref wins the
    // size ranking but cannot shrink (it is the only link to its sidecar).
    // Squeezing it would strip the ref while keeping the tool part, so skip
    // irreducible candidates and try the next largest part before falling back
    // to the minimal envelope (which would over-truncate text that fits).
    const partBytesCache = nextParts.map((part) => partPersistedBytes(part))
    const tried = new Set<number>()
    let reduciblePart = -1
    let reduciblePartBytes = -1
    let reducibleTruncated: CherryMessagePart | null = null
    while (true) {
      let candidate = -1
      let candidateBytes = -1
      for (let index = 0; index < nextParts.length; index += 1) {
        if (tried.has(index)) continue
        const bytes = partBytesCache[index]
        if (bytes > candidateBytes) {
          candidateBytes = bytes
          candidate = index
        }
      }
      if (candidate < 0 || candidateBytes <= minItemBytes) break
      const allowance = Math.max(minItemBytes, Math.floor(candidateBytes / 2))
      const truncated = truncatePartToBudget(nextParts[candidate], allowance, minItemBytes)
      let truncatedBytes: number
      try {
        truncatedBytes = partPersistedBytes(truncated)
      } catch {
        truncatedBytes = candidateBytes
      }
      if (truncatedBytes < candidateBytes) {
        reduciblePart = candidate
        reduciblePartBytes = candidateBytes
        reducibleTruncated = truncated
        break
      }
      // Irreducible (e.g. a deferred ref that fits its allowance): skip it and
      // try the next largest part instead of entering the fallback.
      tried.add(candidate)
    }
    const hasReducibleOffloaded =
      largestOffloaded >= 0 && largestOffloadedBytes > minItemBytes && nextOffloaded.length > 0
    if (!hasReducibleOffloaded && reduciblePart < 0) break
    if (
      hasReducibleOffloaded &&
      (reduciblePart < 0 || largestOffloadedBytes >= reduciblePartBytes) &&
      largestOffloaded >= 0
    ) {
      const current = utf8ByteLength(nextOffloaded[largestOffloaded].serialized)
      const allowance = Math.max(minItemBytes, Math.floor(current / 2))
      nextOffloaded[largestOffloaded] = {
        ...nextOffloaded[largestOffloaded],
        serialized: capToolOutputSerializedForPersist(nextOffloaded[largestOffloaded].serialized, allowance)
      }
    } else if (reduciblePart >= 0 && reducibleTruncated) {
      nextParts[reduciblePart] = reducibleTruncated
    } else break
  }
  if (totalOf(nextParts, nextOffloaded) <= maxBytes) {
    return { parts: nextParts, offloaded: nextOffloaded, retainedOriginalIndices: identity }
  }

  // Fallback: retained structure alone still exceeds the cap (e.g. hundreds of
  // parts each at MIN). Squeeze every item to an absolute minimal envelope,
  // then drop oldest non-tool content until the budget fits. Tool call
  // structure is dropped only as a last resort to protect the database; a
  // single part is always kept so a full-message save never erases history.
  const minimalParts = nextParts.map((part) => truncatePartToMinimal(part, minimalBytes))
  const minimalOffloaded = nextOffloaded.map((item) => ({
    ...item,
    serialized: capToolOutputSerializedForPersist(item.serialized, minimalBytes)
  }))
  const retained = [...identity]
  const dropAt = (index: number): void => {
    const [removed] = minimalParts.splice(index, 1)
    retained.splice(index, 1)
    // Drop sidecars that belonged to the removed tool part (no-op for non-tools).
    const toolCallId = (removed as unknown as { toolCallId?: unknown }).toolCallId
    if (typeof toolCallId === 'string') {
      for (let offloadedIndex = minimalOffloaded.length - 1; offloadedIndex >= 0; offloadedIndex -= 1) {
        if (minimalOffloaded[offloadedIndex].toolCallId === toolCallId) minimalOffloaded.splice(offloadedIndex, 1)
      }
    }
  }
  if (totalOf(minimalParts, minimalOffloaded) <= maxBytes) {
    return { parts: minimalParts, offloaded: minimalOffloaded, retainedOriginalIndices: retained }
  }
  const isToolLike = (part: CherryMessagePart): boolean => {
    try {
      return isToolUIPart(part)
    } catch {
      return typeof part.type === 'string' && (part.type === 'dynamic-tool' || part.type.startsWith('tool-'))
    }
  }
  // Drop oldest non-tool parts first.
  for (let index = 0; index < minimalParts.length && totalOf(minimalParts, minimalOffloaded) > maxBytes;) {
    if (!isToolLike(minimalParts[index])) {
      dropAt(index)
    } else {
      index += 1
    }
  }
  // Last resort: drop oldest tool parts (and their sidecars) until the budget fits.
  while (minimalParts.length > 1 && totalOf(minimalParts, minimalOffloaded) > maxBytes) {
    dropAt(0)
  }
  return { parts: minimalParts, offloaded: minimalOffloaded, retainedOriginalIndices: retained }
}

function truncatePartToMinimal(part: CherryMessagePart, minBytes: number = FALLBACK_MIN_ITEM_BYTES): CherryMessagePart {
  if (part.type === 'text' && typeof part.text === 'string') {
    return { ...part, text: truncateTextForPersist(part.text, minBytes) }
  }
  if (part.type === 'reasoning') {
    const text = (part as unknown as { text?: unknown }).text
    if (typeof text === 'string') {
      return { ...(part as object), text: truncateTextForPersist(text, minBytes) } as CherryMessagePart
    }
  }
  if (part.type === 'file') {
    const url = (part as { url?: unknown }).url
    if (typeof url === 'string') {
      return {
        ...(part as object),
        url: `data:application/octet-stream;base64;truncated:${utf8ByteLength(url)}bytes`
      } as CherryMessagePart
    }
    return part
  }
  try {
    if (isToolUIPart(part)) {
      return truncatePartToBudget(part, minBytes, minBytes)
    }
  } catch {
    // Fall through to generic data handling.
  }
  if (typeof part.type === 'string' && part.type.startsWith('data-')) {
    const data = (part as unknown as { data?: unknown }).data
    return {
      ...(part as object),
      data: capDataPartDataForPersist(part.type, data, minBytes)
    } as CherryMessagePart
  }
  try {
    const serialized = JSON.stringify(part) ?? ''
    if (utf8ByteLength(serialized) > FALLBACK_MIN_ITEM_BYTES) {
      return {
        ...(part as object),
        _cherryTruncated: 'part',
        originalBytes: utf8ByteLength(serialized)
      } as unknown as CherryMessagePart
    }
  } catch {
    // Keep structure if serialization fails.
  }
  return part
}

function truncatePartToBudget(
  part: CherryMessagePart,
  allowanceBytes: number,
  floorBytes: number = MIN_BUDGET_ITEM_BYTES
): CherryMessagePart {
  const floor = Math.max(1, floorBytes)
  const allowance = Math.max(floor, allowanceBytes)
  if (part.type === 'text' && typeof part.text === 'string') {
    return { ...part, text: truncateTextForPersist(part.text, allowance) }
  }
  if (part.type === 'reasoning') {
    const text = (part as unknown as { text?: unknown }).text
    if (typeof text === 'string') {
      return { ...(part as object), text: truncateTextForPersist(text, allowance) } as CherryMessagePart
    }
  }
  if (part.type === 'file') {
    const url = (part as { url?: unknown }).url
    if (typeof url === 'string' && utf8ByteLength(url) > allowance) {
      return {
        ...(part as object),
        url: `data:application/octet-stream;base64;truncated:${utf8ByteLength(url)}bytes`
      } as CherryMessagePart
    }
  }
  // Handle both `dynamic-tool` and typed `tool-*` via the shared classifier.
  let isTool = false
  try {
    isTool = isToolUIPart(part)
  } catch {
    isTool = part.type === 'dynamic-tool'
  }
  if (isTool || part.type === 'dynamic-tool') {
    const tool = part as unknown as Record<string, unknown>
    if (tool.state === 'output-error' && typeof tool.errorText === 'string') {
      return {
        ...(part as object),
        errorText: truncateTextForPersist(tool.errorText, allowance)
      } as CherryMessagePart
    }
    // Never squeeze deferred/persisted refs: they are the only link between
    // part rows and offloaded sidecars (#24453). Replacing `$deferredToolResult`
    // with a truncation envelope while keeping the tool part leaves history
    // unable to hydrate the result, and incremental cleanup then deletes the
    // unreferenced sidecar. Output truncation is skipped for refs; input caps
    // below still apply.
    const outputIsRef = isDeferredToolOutput(tool.output) || isPersistedToolOutput(tool.output)
    if (!outputIsRef) {
      if (typeof tool.output === 'string') {
        return { ...(part as object), output: truncateTextForPersist(tool.output, allowance) } as CherryMessagePart
      }
      // Structured inline output over budget: structure-aware cap keeps the
      // longest fitting media-block prefix; other shapes get a bounded
      // preview envelope rather than dropping the tool call from history.
      const cappedOutput = capToolOutputValueForPersist(tool.output, allowance)
      if (cappedOutput !== tool.output) {
        return { ...(part as object), output: cappedOutput } as CherryMessagePart
      }
    }
    // Cap oversized tool inputs that survived the per-part pass (defensive).
    if ('input' in tool && tool.input !== undefined) {
      try {
        const serializedInput = JSON.stringify(tool.input) ?? ''
        if (utf8ByteLength(serializedInput) > allowance) {
          return {
            ...(part as object),
            input: capInputForPersist(tool.input, Math.min(allowance, MAX_PERSISTED_TOOL_INPUT_BYTES))
          } as CherryMessagePart
        }
      } catch {
        return { ...(part as object), input: { _cherryTruncated: 'tool-input' } } as CherryMessagePart
      }
    }
    return part
  }
  // Content-bearing data parts: bound large payloads instead of leaving them
  // unchanged (which let a single `data-acp-content` part exceed the 5 MiB
  // budget by itself). `data-agent-plan` keeps its `{ entries }` shape.
  if (typeof part.type === 'string' && part.type.startsWith('data-')) {
    const data = (part as unknown as { data?: unknown }).data
    if (data !== undefined) {
      try {
        const serialized = JSON.stringify(data) ?? 'null'
        if (utf8ByteLength(serialized) > allowance) {
          return {
            ...(part as object),
            data: capDataPartDataForPersist(part.type, data, allowance)
          } as CherryMessagePart
        }
      } catch {
        return {
          ...(part as object),
          data: { _cherryTruncated: 'data' }
        } as unknown as CherryMessagePart
      }
    }
    return part
  }
  return part
}
