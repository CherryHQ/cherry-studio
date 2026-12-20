import type { StreamChunkPayload } from '@shared/ai/transport'

function utf8CodePointBytes(codePoint: number): number {
  if (codePoint <= 0x7f) return 1
  if (codePoint <= 0x7ff) return 2
  if (codePoint <= 0xffff) return 3
  return 4
}

function utf8ByteLength(value: string): number {
  let bytes = 0
  for (let index = 0; index < value.length;) {
    const codePoint = value.codePointAt(index)!
    bytes += utf8CodePointBytes(codePoint)
    index += codePoint > 0xffff ? 2 : 1
  }
  return bytes
}

/** Byte counts for immutable delta payloads; WeakMap metadata never crosses the renderer transport boundary. */
const deltaUtf8ByteLengths = new WeakMap<StreamChunkPayload, number>()

function cachedDeltaUtf8ByteLength(payload: StreamChunkPayload, value: string): number {
  const cached = deltaUtf8ByteLengths.get(payload)
  if (cached !== undefined) return cached
  const bytes = utf8ByteLength(value)
  deltaUtf8ByteLengths.set(payload, bytes)
  return bytes
}

interface Utf8Segment {
  value: string
  byteLength: number
}

/** Split without breaking Unicode code points. A configured limit below four bytes cannot split a single emoji further. */
function splitUtf8(value: string, maxBytes: number): Utf8Segment[] {
  if (!value) return [{ value, byteLength: 0 }]
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return [{ value, byteLength: utf8ByteLength(value) }]

  const segments: Utf8Segment[] = []
  let segmentStart = 0
  let segmentBytes = 0

  for (let index = 0; index < value.length;) {
    const codePoint = value.codePointAt(index)!
    const codeUnits = codePoint > 0xffff ? 2 : 1
    const codePointBytes = utf8CodePointBytes(codePoint)

    if (segmentBytes > 0 && segmentBytes + codePointBytes > maxBytes) {
      segments.push({ value: value.slice(segmentStart, index), byteLength: segmentBytes })
      segmentStart = index
      segmentBytes = 0
    }

    segmentBytes += codePointBytes
    index += codeUnits
  }

  segments.push({ value: value.slice(segmentStart), byteLength: segmentBytes })
  return segments
}

/** Split a single oversized incoming delta before it enters the replay ring. */
export function splitDeltaPayload(payload: StreamChunkPayload, maxDeltaBytes: number): StreamChunkPayload[] {
  const chunk = payload.chunk
  if (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta' && chunk.type !== 'tool-input-delta') {
    return [payload]
  }
  const value = chunk.type === 'tool-input-delta' ? chunk.inputTextDelta : chunk.delta

  const segments = splitUtf8(value, maxDeltaBytes)
  if (segments.length === 1) {
    deltaUtf8ByteLengths.set(payload, segments[0].byteLength)
    return [payload]
  }

  return segments.map((segment) => {
    const segmentPayload: StreamChunkPayload =
      chunk.type === 'tool-input-delta'
        ? { ...payload, chunk: { ...chunk, inputTextDelta: segment.value } }
        : { ...payload, chunk: { ...chunk, delta: segment.value } }
    deltaUtf8ByteLengths.set(segmentPayload, segment.byteLength)
    return segmentPayload
  })
}

/**
 * Merge `incoming` into `tail` when both are delta chunks continuing the same
 * part run (same part id / toolCallId, same executionId and anchorMessageId).
 * Returns the merged payload, or `undefined` when the two don't form a
 * contiguous run — or when merging would grow the entry past
 * `maxDeltaBytes`, so ingestion starts a new segment entry and ordinary ring
 * eviction remains bounded by UTF-8 bytes (not just protocol units).
 *
 * The merge is lossy w.r.t. the original chunks: `providerMetadata` keeps the
 * run's last non-undefined value. That is exactly the part state AI SDK's
 * `processUIMessageStream` leaves after consuming the raw sequence
 * (`chunk.providerMetadata ?? part.providerMetadata` per delta), so a replay
 * reader can't tell the difference — but the buffer no longer holds the
 * original chunks; the authoritative copy comes from persistence via the
 * independent accumulator tee.
 *
 * Shared by `AiStreamManager.onChunk` (ingestion-time merge, so the ring
 * buffer's cap counts protocol units instead of raw deltas) and the
 * attach-time compaction below.
 */
export function mergeDeltaPayload(
  tail: StreamChunkPayload,
  incoming: StreamChunkPayload,
  maxDeltaBytes?: number
): StreamChunkPayload | undefined {
  if (tail.executionId !== incoming.executionId || tail.anchorMessageId !== incoming.anchorMessageId) {
    return undefined
  }
  const prev = tail.chunk
  const next = incoming.chunk
  if (
    (prev.type === 'text-delta' && next.type === 'text-delta' && prev.id === next.id) ||
    (prev.type === 'reasoning-delta' && next.type === 'reasoning-delta' && prev.id === next.id)
  ) {
    let mergedByteLength: number | undefined
    if (maxDeltaBytes !== undefined) {
      mergedByteLength = cachedDeltaUtf8ByteLength(tail, prev.delta) + cachedDeltaUtf8ByteLength(incoming, next.delta)
      if (mergedByteLength > maxDeltaBytes) return undefined
    }
    const merged: StreamChunkPayload = {
      ...tail,
      firstSequence: tail.firstSequence ?? tail.sequence,
      sequence: incoming.sequence,
      chunk: {
        ...prev,
        delta: prev.delta + next.delta,
        providerMetadata: next.providerMetadata ?? prev.providerMetadata
      }
    }
    if (mergedByteLength !== undefined) deltaUtf8ByteLengths.set(merged, mergedByteLength)
    return merged
  }
  if (prev.type === 'tool-input-delta' && next.type === 'tool-input-delta' && prev.toolCallId === next.toolCallId) {
    let mergedByteLength: number | undefined
    if (maxDeltaBytes !== undefined) {
      mergedByteLength =
        cachedDeltaUtf8ByteLength(tail, prev.inputTextDelta) + cachedDeltaUtf8ByteLength(incoming, next.inputTextDelta)
      if (mergedByteLength > maxDeltaBytes) return undefined
    }
    const merged: StreamChunkPayload = {
      ...tail,
      firstSequence: tail.firstSequence ?? tail.sequence,
      sequence: incoming.sequence,
      chunk: { ...prev, inputTextDelta: prev.inputTextDelta + next.inputTextDelta }
    }
    if (mergedByteLength !== undefined) deltaUtf8ByteLengths.set(merged, mergedByteLength)
    return merged
  }
  return undefined
}

/**
 * Compact an execution's buffered chunks for replay. Contiguous delta runs
 * are merged, and a missing `text-start` / `reasoning-start` is synthesized
 * when ring eviction leaves a surviving delta run. A bare end with no
 * surviving content is dropped instead of creating an empty part.
 */
export function buildCompactReplay(
  buffer: readonly StreamChunkPayload[],
  maxDeltaBytes?: number
): StreamChunkPayload[] {
  const compact: StreamChunkPayload[] = []
  let pending: StreamChunkPayload | undefined
  const openParts = new Set<string>()
  const openTools = new Set<string>()

  const scopedKey = (payload: StreamChunkPayload, id: string): string =>
    JSON.stringify([payload.executionId ?? null, payload.anchorMessageId ?? null, id])
  const openPartKey = (payload: StreamChunkPayload, kind: 'text' | 'reasoning', id: string): string =>
    scopedKey(payload, `${kind}:${id}`)
  const openToolKey = (payload: StreamChunkPayload, toolCallId: string): string =>
    scopedKey(payload, `tool:${toolCallId}`)

  const flushPending = () => {
    if (!pending) return
    compact.push(pending)
    pending = undefined
  }

  type ToolIdentitySource = Partial<
    Pick<
      Extract<StreamChunkPayload['chunk'], { type: 'tool-input-start' }>,
      'toolName' | 'dynamic' | 'title' | 'providerExecuted' | 'providerMetadata' | 'toolMetadata'
    >
  >

  const synthesizeToolStart = (
    payload: StreamChunkPayload,
    toolCallId: string,
    from?: ToolIdentitySource
  ): StreamChunkPayload => ({
    ...payload,
    chunk: {
      type: 'tool-input-start',
      toolCallId,
      // Prefer the surviving name when the trigger carries it (typically
      // tool-input-available) — a static `tool-${toolName}` part is only
      // created on push, so `unknown-tool` would otherwise stick permanently.
      // Preserve dynamic identity and tool metadata so a surviving dynamic
      // chunk rebuilds one dynamic-tool part instead of splitting (#23519).
      toolName: from?.toolName ?? 'unknown-tool',
      ...(from?.dynamic !== undefined ? { dynamic: from.dynamic } : {}),
      ...(from?.title !== undefined ? { title: from.title } : {}),
      ...(from?.providerExecuted !== undefined ? { providerExecuted: from.providerExecuted } : {}),
      ...(from?.providerMetadata !== undefined ? { providerMetadata: from.providerMetadata } : {}),
      ...(from?.toolMetadata !== undefined ? { toolMetadata: from.toolMetadata } : {})
    }
  })

  // Index of synthesized starts in `compact`, so a later `tool-input-available`
  // carrying the real name can patch an earlier `unknown-tool` placeholder
  // (deltas arrive before available, so the first synthesis has no name).
  const synthesizedStartIndex = new Map<string, number>()

  const ensureToolOpen = (payload: StreamChunkPayload, toolCallId: string, from?: ToolIdentitySource): void => {
    const key = openToolKey(payload, toolCallId)
    if (!openTools.has(key)) {
      openTools.add(key)
      synthesizedStartIndex.set(key, compact.length)
      compact.push(synthesizeToolStart(payload, toolCallId, from))
    } else if (from) {
      const at = synthesizedStartIndex.get(key)
      if (at !== undefined) {
        const existing = compact[at]
        if (existing && existing.chunk.type === 'tool-input-start') {
          const hasName = !!from.toolName
          const needsPatch =
            (hasName && existing.chunk.toolName === 'unknown-tool') ||
            (from.dynamic !== undefined && existing.chunk.dynamic === undefined)
          if (needsPatch) {
            // Merge so an output-triggered dynamic patch keeps the slot for a
            // later name patch, while an available-triggered patch fills both.
            const mergedSource: ToolIdentitySource = {
              toolName: from.toolName ?? existing.chunk.toolName,
              dynamic: from.dynamic ?? existing.chunk.dynamic,
              title: from.title ?? existing.chunk.title,
              providerExecuted: from.providerExecuted ?? existing.chunk.providerExecuted,
              providerMetadata: from.providerMetadata ?? existing.chunk.providerMetadata,
              toolMetadata: from.toolMetadata ?? existing.chunk.toolMetadata
            }
            compact[at] = synthesizeToolStart(existing, toolCallId, mergedSource)
          }
          // Only consume the patch slot once the real name lands — a real
          // start was never indexed, so this also no-ops when the opener
          // survived eviction. Output-triggered dynamic patches keep the slot.
          if (hasName) synthesizedStartIndex.delete(key)
        } else {
          // Only patch once — a real start was never indexed, so this also
          // no-ops when the opener survived eviction.
          synthesizedStartIndex.delete(key)
        }
      }
    }
  }

  for (const payload of buffer) {
    if (pending) {
      const merged = mergeDeltaPayload(pending, payload, maxDeltaBytes)
      if (merged) {
        pending = merged
        continue
      }
    }

    const chunk = payload.chunk
    switch (chunk.type) {
      case 'text-start':
      case 'reasoning-start': {
        flushPending()
        openParts.add(openPartKey(payload, chunk.type === 'text-start' ? 'text' : 'reasoning', chunk.id))
        compact.push(payload)
        break
      }

      case 'text-delta':
      case 'reasoning-delta': {
        flushPending()
        const kind = chunk.type === 'text-delta' ? ('text' as const) : ('reasoning' as const)
        const key = openPartKey(payload, kind, chunk.id)
        if (!openParts.has(key)) {
          openParts.add(key)
          compact.push({ ...payload, chunk: { type: `${kind}-start`, id: chunk.id } })
        }
        pending = payload
        break
      }

      case 'text-end':
      case 'reasoning-end': {
        flushPending()
        if (!openParts.has(openPartKey(payload, chunk.type === 'text-end' ? 'text' : 'reasoning', chunk.id))) break
        compact.push(payload)
        break
      }

      case 'tool-input-start': {
        flushPending()
        openTools.add(openToolKey(payload, (chunk as { toolCallId: string }).toolCallId))
        compact.push(payload)
        break
      }

      case 'tool-input-delta': {
        flushPending()
        const toolCallId = (chunk as { toolCallId: string }).toolCallId
        ensureToolOpen(payload, toolCallId)
        pending = payload
        break
      }

      case 'tool-input-available':
      case 'tool-input-error': {
        flushPending()
        // `tool-input-error` carries the same real name/dynamic identity as
        // `tool-input-available`: when ring eviction dropped the opener,
        // synthesize (or patch the delta placeholder) from it instead of
        // leaving the rebuilt part misclassified as `tool-unknown-tool`.
        ensureToolOpen(payload, chunk.toolCallId, chunk)
        compact.push(payload)
        break
      }

      case 'tool-output-available':
      case 'tool-output-error':
      case 'tool-output-denied':
      case 'tool-approval-request': {
        flushPending()
        const toolCallId = (payload.chunk as { toolCallId?: string }).toolCallId
        if (toolCallId && !openTools.has(openToolKey(payload, toolCallId))) {
          // Forward dynamic identity when the trigger carries it
          // (output-available/error) so the synthesized opener stays in the
          // same static/dynamic family (#23519). Denied/approval carry no
          // identity, so they synthesize a bare unknown-tool start.
          if (chunk.type === 'tool-output-available' || chunk.type === 'tool-output-error') {
            ensureToolOpen(payload, toolCallId, chunk)
          } else {
            ensureToolOpen(payload, toolCallId)
          }
        } else if (toolCallId && (chunk.type === 'tool-output-available' || chunk.type === 'tool-output-error')) {
          // Deltas may have synthesized a static placeholder before a dynamic
          // output arrived — patch dynamic identity while keeping the slot for
          // a later name patch from tool-input-available.
          ensureToolOpen(payload, toolCallId, chunk)
        }
        compact.push(payload)
        break
      }

      default:
        flushPending()
        compact.push(payload)
        break
    }
  }

  flushPending()
  return compact
}
