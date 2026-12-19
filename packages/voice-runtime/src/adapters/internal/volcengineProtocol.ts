import { VoiceRuntimeError } from '../../contracts/errors'

export const VolcMessageType = {
  FULL_CLIENT_REQUEST: 0x1,
  AUDIO_ONLY_REQUEST: 0x2,
  FULL_SERVER_RESPONSE: 0x9,
  AUDIO_ONLY_RESPONSE: 0xb,
  ERROR_RESPONSE: 0xf
} as const

export type VolcMessageType = (typeof VolcMessageType)[keyof typeof VolcMessageType]

export const VolcMessageFlags = {
  NONE: 0x0,
  POS_SEQUENCE: 0x1,
  LAST_NO_SEQUENCE: 0x2,
  LAST_NEG_SEQUENCE: 0x3,
  WITH_EVENT: 0x4
} as const

export const VolcSerialization = {
  RAW: 0x0,
  JSON: 0x1
} as const

export const VolcCompression = {
  NONE: 0x0,
  GZIP: 0x1
} as const

export interface VolcFrameEncodeOptions {
  readonly messageType: VolcMessageType
  readonly flags?: number
  readonly serialization?: number
  readonly compression?: number
  readonly sequence?: number
  readonly event?: number
  readonly sessionId?: string
  readonly payload?: Uint8Array
}

export interface VolcDecodedFrame {
  readonly messageType: VolcMessageType
  readonly flags: number
  readonly serialization: number
  readonly compression: number
  readonly sequence?: number
  readonly event?: number
  readonly sessionId?: string
  readonly errorCode?: number
  readonly payload: Uint8Array
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

/** Connection-level events in Volcengine Realtime carry no sessionId field. */
const CONNECTION_EVENTS = new Set([1, 2, 50, 51, 52])

export function encodeVolcFrame(options: VolcFrameEncodeOptions): Uint8Array {
  const flags = options.flags ?? VolcMessageFlags.NONE
  const serialization = options.serialization ?? VolcSerialization.JSON
  const compression = options.compression ?? VolcCompression.NONE
  const payload = options.payload ?? new Uint8Array(0)
  const hasSequence =
    (flags & 0x3) === VolcMessageFlags.POS_SEQUENCE || (flags & 0x3) === VolcMessageFlags.LAST_NEG_SEQUENCE
  const hasEvent = (flags & VolcMessageFlags.WITH_EVENT) !== 0
  const sessionBytes = hasEvent && options.sessionId !== undefined ? textEncoder.encode(options.sessionId) : null

  let extraBytes = 0
  if (hasSequence) extraBytes += 4
  if (hasEvent) {
    extraBytes += 4
    if (sessionBytes) extraBytes += 4 + sessionBytes.byteLength
  }

  const totalLength = 4 + extraBytes + 4 + payload.byteLength
  const buffer = new ArrayBuffer(totalLength)
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)

  bytes[0] = 0x11 // v1, 4-byte header
  bytes[1] = ((options.messageType & 0x0f) << 4) | (flags & 0x0f)
  bytes[2] = ((serialization & 0x0f) << 4) | (compression & 0x0f)
  bytes[3] = 0x00

  let offset = 4
  if (hasSequence) {
    view.setInt32(offset, options.sequence ?? 0, false)
    offset += 4
  }
  if (hasEvent) {
    view.setInt32(offset, options.event ?? 0, false)
    offset += 4
    if (sessionBytes) {
      view.setUint32(offset, sessionBytes.byteLength, false)
      offset += 4
      bytes.set(sessionBytes, offset)
      offset += sessionBytes.byteLength
    }
  }

  view.setUint32(offset, payload.byteLength, false)
  offset += 4
  if (payload.byteLength > 0) {
    bytes.set(payload, offset)
  }
  return bytes
}

export function encodeVolcJsonFrame(
  options: Omit<VolcFrameEncodeOptions, 'payload' | 'serialization'> & { readonly json: unknown }
): Uint8Array {
  return encodeVolcFrame({
    ...options,
    serialization: VolcSerialization.JSON,
    payload: textEncoder.encode(JSON.stringify(options.json))
  })
}

function parseVolcFrameRaw(raw: Uint8Array): VolcDecodedFrame {
  if (raw.byteLength < 4) {
    throw new VoiceRuntimeError('protocol', 'Volcengine binary frame shorter than 4 bytes.', {
      vendorId: 'volcengine'
    })
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const headerSize = (raw[0]! & 0x0f) * 4
  if (headerSize < 4 || raw.byteLength < headerSize) {
    throw new VoiceRuntimeError('protocol', 'Invalid Volcengine frame header size.', {
      vendorId: 'volcengine'
    })
  }
  const messageType = ((raw[1]! >> 4) & 0x0f) as VolcMessageType
  const flags = raw[1]! & 0x0f
  const serialization = (raw[2]! >> 4) & 0x0f
  const compression = raw[2]! & 0x0f
  if (compression !== VolcCompression.NONE && compression !== VolcCompression.GZIP) {
    throw new VoiceRuntimeError('protocol', 'Unsupported Volcengine frame compression.', { vendorId: 'volcengine' })
  }

  let offset = headerSize
  const ensureBytes = (count: number) => {
    if (offset + count > raw.byteLength) {
      throw new VoiceRuntimeError('protocol', 'Truncated Volcengine binary frame.', {
        vendorId: 'volcengine'
      })
    }
  }

  let errorCode: number | undefined
  let sequence: number | undefined
  let event: number | undefined
  let sessionId: string | undefined

  if (messageType === VolcMessageType.ERROR_RESPONSE) {
    ensureBytes(8)
    errorCode = view.getUint32(offset, false)
    offset += 4
    const payloadSize = view.getUint32(offset, false)
    offset += 4
    ensureBytes(payloadSize)
    return {
      messageType,
      flags,
      serialization,
      compression,
      errorCode,
      payload: raw.subarray(offset, offset + payloadSize)
    }
  }

  const seqMode = flags & 0x3
  if (seqMode === VolcMessageFlags.POS_SEQUENCE || seqMode === VolcMessageFlags.LAST_NEG_SEQUENCE) {
    ensureBytes(4)
    sequence = view.getInt32(offset, false)
    offset += 4
  }

  if ((flags & VolcMessageFlags.WITH_EVENT) !== 0) {
    ensureBytes(4)
    event = view.getInt32(offset, false)
    offset += 4
    ensureBytes(4)
    // A lone length-prefixed field is the payload. Two fields carry an ID followed by the payload.
    const length = view.getUint32(offset, false)
    if (offset + 4 + length < raw.byteLength) {
      offset += 4
      ensureBytes(length + 4)
      if (!CONNECTION_EVENTS.has(event)) sessionId = textDecoder.decode(raw.subarray(offset, offset + length))
      offset += length
    }
  }

  ensureBytes(4)
  const payloadSize = view.getUint32(offset, false)
  offset += 4
  ensureBytes(payloadSize)
  if (offset + payloadSize !== raw.byteLength)
    throw new VoiceRuntimeError('protocol', 'Invalid Volcengine payload size.', { vendorId: 'volcengine' })

  return {
    messageType,
    flags,
    serialization,
    compression,
    ...(sequence !== undefined ? { sequence } : {}),
    ...(event !== undefined ? { event } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    payload: raw.subarray(offset, offset + payloadSize)
  }
}

const DEFAULT_MAX_DECOMPRESSED_BYTES = 4 * 1024 * 1024

async function decompressGzipBounded(payload: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (payload.byteLength === 0) return payload
  const Ctor = (globalThis as { DecompressionStream?: typeof DecompressionStream }).DecompressionStream
  if (typeof Ctor !== 'function') {
    throw new VoiceRuntimeError('protocol', 'Gzip decompression is unavailable in this runtime.', {
      vendorId: 'volcengine'
    })
  }
  const stream = new Blob([new Uint8Array(payload)]).stream().pipeThrough(new Ctor('gzip'))
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new VoiceRuntimeError('protocol', 'Volcengine gzip frame exceeds maximum allowed size.', {
          vendorId: 'volcengine'
        })
      }
      chunks.push(value)
    }
  } catch (cause) {
    if (cause instanceof VoiceRuntimeError) throw cause
    throw new VoiceRuntimeError('protocol', 'Invalid gzip payload in Volcengine frame.', {
      vendorId: 'volcengine',
      cause
    })
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export function decodeVolcFrame(raw: Uint8Array): VolcDecodedFrame {
  const frame = parseVolcFrameRaw(raw)
  if (frame.compression !== VolcCompression.NONE) {
    throw new VoiceRuntimeError('protocol', 'Unsupported Volcengine frame compression.', { vendorId: 'volcengine' })
  }
  return frame
}

export async function decodeVolcFrameAsync(
  raw: Uint8Array,
  maxDecompressedBytes = DEFAULT_MAX_DECOMPRESSED_BYTES
): Promise<VolcDecodedFrame> {
  const frame = parseVolcFrameRaw(raw)
  if (frame.compression === VolcCompression.NONE) return frame
  const payload = await decompressGzipBounded(frame.payload, maxDecompressedBytes)
  return { ...frame, compression: VolcCompression.NONE, payload }
}

export function decodeVolcJsonPayload<T>(payload: Uint8Array): T {
  const text = textDecoder.decode(payload)
  try {
    return JSON.parse(text) as T
  } catch (cause) {
    throw new VoiceRuntimeError('protocol', 'Invalid JSON in Volcengine frame payload.', {
      vendorId: 'volcengine',
      cause
    })
  }
}
