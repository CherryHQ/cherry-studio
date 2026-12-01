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
  return JSON.parse(
    truncateSerializedForPersist(serialized, maxBytes).startsWith('{')
      ? truncateSerializedForPersist(serialized, maxBytes)
      : '{"_cherryTruncated":"tool-input"}'
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
  if (part.type === 'dynamic-tool') {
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
    // Guard the pathological inline case (e.g. deferral skipped) anyway.
    if (tool.state === 'output-available' && tool.output !== undefined && !isRecord(tool.output)) {
      // Non-object outputs (plain strings) can be truncated directly.
      if (typeof tool.output === 'string' && utf8ByteLength(tool.output) > MAX_PERSISTED_TOOL_OUTPUT_BYTES) {
        return {
          ...(part as object),
          output: truncateTextForPersist(tool.output, MAX_PERSISTED_TOOL_OUTPUT_BYTES)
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

/** Cap a sidecar serialized tool-output value to the per-result budget. */
export function capToolOutputSerializedForPersist(serialized: string): string {
  return truncateSerializedForPersist(serialized, MAX_PERSISTED_TOOL_OUTPUT_BYTES)
}

function partPersistedBytes(part: CherryMessagePart): number {
  try {
    return utf8ByteLength(JSON.stringify(part) ?? '')
  } catch {
    return Number.MAX_SAFE_INTEGER
  }
}

/**
 * Enforce the per-message total budget across already per-part-capped parts
 * plus their offloaded sidecar values. The largest items are squeezed first;
 * pure structure (order, types, toolCallIds) is never dropped.
 */
export function enforceAgentMessagePersistBudget(
  parts: CherryMessagePart[],
  offloaded: { toolCallId: string; serialized: string }[]
): { parts: CherryMessagePart[]; offloaded: { toolCallId: string; serialized: string }[] } {
  const totalBytes = (): number =>
    parts.reduce((sum, part) => sum + partPersistedBytes(part), 0) +
    offloaded.reduce((sum, item) => sum + utf8ByteLength(item.serialized), 0)
  if (totalBytes() <= MAX_PERSISTED_MESSAGE_BYTES) return { parts, offloaded }

  const nextParts = [...parts]
  const nextOffloaded = offloaded.map((item) => ({ ...item }))
  for (let round = 0; round < 12; round += 1) {
    if (totalBytes() <= MAX_PERSISTED_MESSAGE_BYTES) break
    // Find the single largest contributor and halve its allowance.
    let largestPart = -1
    let largestPartBytes = -1
    for (let index = 0; index < nextParts.length; index += 1) {
      const bytes = partPersistedBytes(nextParts[index])
      if (bytes > largestPartBytes) {
        largestPartBytes = bytes
        largestPart = index
      }
    }
    let largestOffloaded = -1
    let largestOffloadedBytes = -1
    for (let index = 0; index < nextOffloaded.length; index += 1) {
      const bytes = utf8ByteLength(nextOffloaded[index].serialized)
      if (bytes > largestOffloadedBytes) {
        largestOffloadedBytes = bytes
        largestOffloaded = index
      }
    }
    if (largestPartBytes <= 0 && largestOffloadedBytes <= 0) break
    if (largestOffloadedBytes >= largestPartBytes && largestOffloaded >= 0) {
      const current = utf8ByteLength(nextOffloaded[largestOffloaded].serialized)
      const allowance = Math.max(MIN_BUDGET_ITEM_BYTES, Math.floor(current / 2))
      nextOffloaded[largestOffloaded] = {
        ...nextOffloaded[largestOffloaded],
        serialized: truncateSerializedForPersist(nextOffloaded[largestOffloaded].serialized, allowance)
      }
    } else if (largestPart >= 0) {
      const allowance = Math.max(MIN_BUDGET_ITEM_BYTES, Math.floor(largestPartBytes / 2))
      nextParts[largestPart] = truncatePartToBudget(nextParts[largestPart], allowance)
    } else break
  }
  return { parts: nextParts, offloaded: nextOffloaded }
}

function truncatePartToBudget(part: CherryMessagePart, allowanceBytes: number): CherryMessagePart {
  const allowance = Math.max(MIN_BUDGET_ITEM_BYTES, allowanceBytes)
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
  if (part.type === 'dynamic-tool') {
    const tool = part as unknown as Record<string, unknown>
    if (tool.state === 'output-error' && typeof tool.errorText === 'string') {
      return {
        ...(part as object),
        errorText: truncateTextForPersist(tool.errorText, allowance)
      } as CherryMessagePart
    }
    if (typeof tool.output === 'string') {
      return { ...(part as object), output: truncateTextForPersist(tool.output, allowance) } as CherryMessagePart
    }
    // Structured inline output over budget: replace with a bounded preview
    // envelope rather than dropping the tool call from history.
    try {
      const serialized = JSON.stringify(tool.output) ?? 'null'
      if (utf8ByteLength(serialized) > allowance) {
        return {
          ...(part as object),
          output: JSON.parse(truncateSerializedForPersist(serialized, allowance))
        } as CherryMessagePart
      }
    } catch {
      return { ...(part as object), output: { _cherryTruncated: 'tool-output' } } as CherryMessagePart
    }
  }
  // Data parts and unrecognized shapes: leave structure intact; the message
  // budget loop will keep squeezing the other (larger) items instead.
  return part
}
