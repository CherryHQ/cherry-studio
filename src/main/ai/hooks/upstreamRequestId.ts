import { application } from '@application'
import { upstreamRequestIdCacheKey } from '@shared/ai/upstreamRequestId'
import type { AiUsageRecordMessageKind } from '@shared/data/types/aiUsageRecord'

const MAX_ENVELOPE_BYTES = 65_536
const REQUEST_ID_HEADERS = [
  'x-request-id',
  'request-id',
  'anthropic-request-id',
  'x-amzn-requestid',
  'apim-request-id',
  'x-ms-request-id'
]
const SSE_DATA_PREFIX = 'data:'
const chatGenerations = new Map<string, number>()

export interface UpstreamRequestIdSink {
  set(id: string, responseSeq: number): void
  clear(responseSeq: number): void
}

export interface UpstreamRequestIdSession {
  beginResponse(): number
  recordHeaderId(responseSeq: number, id: string): void
  clearOnHeaderlessResponse(responseSeq: number): void
  recordBodyId(responseSeq: number, id: string): void
  observeDiscardedResponseHeaders(response: Response): void
}

type DiscardedResponseObserver = ((response: Response) => void) & {
  skipNonModelResponse(response: Response): void
}

export const UPSTREAM_DISCARDED_RESPONSE_OBSERVER: unique symbol = Symbol('upstreamDiscardedResponseObserver')

type ObservedRequestInit = RequestInit & {
  [UPSTREAM_DISCARDED_RESPONSE_OBSERVER]?: DiscardedResponseObserver
}

export function getDiscardedResponseObserver(init?: ObservedRequestInit): DiscardedResponseObserver | undefined {
  return init?.[UPSTREAM_DISCARDED_RESPONSE_OBSERVER]
}

export function normalizeUpstreamRequestId(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

export function extractUpstreamRequestIdFromHeaders(headers: Headers): string | undefined {
  for (const name of REQUEST_ID_HEADERS) {
    const id = normalizeUpstreamRequestId(headers.get(name))
    if (id !== undefined) return id
  }
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function extractUpstreamRequestIdFromEnvelope(
  obj: unknown,
  { isSse, ok }: { isSse: boolean; ok: boolean }
): string | undefined {
  if (!isRecord(obj)) return undefined
  const error = isRecord(obj.error) ? obj.error : undefined
  if (!ok || obj.type === 'error' || error) {
    return (
      normalizeUpstreamRequestId(obj.request_id) ??
      normalizeUpstreamRequestId(obj.requestId) ??
      normalizeUpstreamRequestId(error?.request_id) ??
      normalizeUpstreamRequestId(error?.requestId)
    )
  }

  const { type, object, choices, response, message } = obj
  if (isSse) {
    if (Array.isArray(choices) || object === 'chat.completion.chunk') return normalizeUpstreamRequestId(obj.id)
    if (isRecord(response) && (type === 'response.created' || response.object === 'response')) {
      return normalizeUpstreamRequestId(response.id)
    }
    if (type === 'message_start' && isRecord(message)) return normalizeUpstreamRequestId(message.id)
    return (
      normalizeUpstreamRequestId(obj.responseId) ??
      (type === 'message-start' ? normalizeUpstreamRequestId(obj.id) : undefined)
    )
  }

  return (
    normalizeUpstreamRequestId(obj.responseId) ??
    (type === 'message' || object === 'chat.completion' || object === 'response' || Array.isArray(choices)
      ? normalizeUpstreamRequestId(obj.id)
      : undefined)
  )
}

export function invalidateUpstreamRequestId(kind: AiUsageRecordMessageKind, messageId: string): void {
  const key = upstreamRequestIdCacheKey(kind, messageId)
  if (kind === 'chat') chatGenerations.set(messageId, (chatGenerations.get(messageId) ?? 0) + 1)
  try {
    application.get('CacheService').deleteShared(key)
  } catch {
    // Cache failures must not affect retry.
  }
}

export function createChatUpstreamRequestIdSink(messageId: string): UpstreamRequestIdSink {
  const key = upstreamRequestIdCacheKey('chat', messageId)
  const generation = chatGenerations.get(messageId)

  const write = (value: string | null) => {
    if (chatGenerations.get(messageId) !== generation) return
    try {
      const cache = application.get('CacheService')
      if (value === null) cache.deleteShared(key)
      else cache.setShared(key, value)
    } catch {
      // Cache failures must not affect generation.
    }
  }
  return { set: (id) => write(id), clear: () => write(null) }
}

export function createUpstreamRequestIdSession(sink: UpstreamRequestIdSink): UpstreamRequestIdSession {
  let activeResponseSeq = 0
  let headerCapturedSeq = 0
  let bodyCapturedSeq = 0
  const beginResponse = () => ++activeResponseSeq
  const canPublish = (seq: number) => seq === activeResponseSeq && seq !== headerCapturedSeq && seq !== bodyCapturedSeq

  const session: UpstreamRequestIdSession = {
    beginResponse,
    recordHeaderId(seq, id) {
      if (!canPublish(seq)) return
      headerCapturedSeq = seq
      sink.set(id, seq)
    },
    clearOnHeaderlessResponse(seq) {
      if (canPublish(seq)) sink.clear(seq)
    },
    recordBodyId(seq, id) {
      if (!canPublish(seq)) return
      bodyCapturedSeq = seq
      sink.set(id, seq)
    },
    observeDiscardedResponseHeaders(response) {
      const seq = beginResponse()
      const id = extractUpstreamRequestIdFromHeaders(response.headers)
      if (id !== undefined) session.recordHeaderId(seq, id)
      else session.clearOnHeaderlessResponse(seq)
    }
  }
  return session
}

function createSseScanner(publish: (text: string) => boolean) {
  let prefixLength = 0
  let lineDiscarded = false
  let pendingCr = false
  let lineStarted = false
  let skipSpace = false
  let eventOverflowed = false
  let hasData = false
  let data = ''
  let bytes = 0

  function append(character: string) {
    const point = character.codePointAt(0)!
    bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4
    if (bytes > MAX_ENVELOPE_BYTES) {
      eventOverflowed = true
      data = ''
    } else {
      data += character
    }
  }

  return (text: string) => {
    for (const character of text) {
      if (pendingCr) {
        pendingCr = false
        if (character === '\n') continue
      }
      if (character === '\n' || character === '\r') {
        pendingCr = character === '\r'
        if (!lineStarted) {
          const payload = data
          const shouldPublish = hasData && !eventOverflowed
          data = ''
          bytes = 0
          hasData = false
          eventOverflowed = false
          if (shouldPublish && publish(payload)) return true
        }
        lineStarted = false
        lineDiscarded = false
        prefixLength = 0
        continue
      }

      lineStarted = true
      if (lineDiscarded || eventOverflowed) continue
      if (prefixLength < SSE_DATA_PREFIX.length) {
        if (character !== SSE_DATA_PREFIX[prefixLength]) {
          lineDiscarded = true
        } else if (++prefixLength === SSE_DATA_PREFIX.length) {
          if (hasData) append('\n')
          hasData = true
          skipSpace = true
        }
        continue
      }
      if (skipSpace) {
        skipSpace = false
        if (character === ' ') continue
      }
      append(character)
    }
    return false
  }
}

function observeBody(response: Response, session: UpstreamRequestIdSession, seq: number): Response {
  const contentType = response.headers.get('content-type')?.toLowerCase()
  const isSse = contentType?.includes('text/event-stream') ?? false
  if (!isSse && contentType && !contentType.includes('json') && response.ok) return response

  const { body, status, statusText, headers, ok } = response
  if (!body || status < 200 || status > 599 || [204, 205, 304].includes(status)) return response

  const decoder = new TextDecoder()
  const publish = (text: string) => {
    try {
      const id = extractUpstreamRequestIdFromEnvelope(JSON.parse(text), { isSse, ok })
      if (id === undefined) return false
      session.recordBodyId(seq, id)
      return true
    } catch {
      return false
    }
  }
  let scanSse = isSse ? createSseScanner(publish) : undefined
  let jsonBuffer: Uint8Array<ArrayBuffer> | undefined
  let jsonBytes = 0
  let done = false
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk)
      if (done) return
      try {
        if (scanSse) {
          // Decode in slices so even a large ignored field does not allocate a large string.
          for (let offset = 0; offset < chunk.length; offset += 4096) {
            if (!scanSse(decoder.decode(chunk.subarray(offset, offset + 4096), { stream: true }))) continue
            scanSse = undefined
            done = true
            break
          }
        } else if (jsonBytes + chunk.byteLength <= MAX_ENVELOPE_BYTES) {
          jsonBuffer ??= new Uint8Array(MAX_ENVELOPE_BYTES)
          jsonBuffer.set(chunk, jsonBytes)
          jsonBytes += chunk.byteLength
        } else {
          jsonBuffer = undefined
          done = true
        }
      } catch {
        scanSse = undefined
        jsonBuffer = undefined
        done = true
      }
    },
    flush() {
      if (done) return
      try {
        if (scanSse) scanSse(decoder.decode())
        else if (jsonBuffer) publish(decoder.decode(jsonBuffer.subarray(0, jsonBytes)))
      } catch {
        // The SDK still receives the original bytes.
      }
    }
  })
  return new Response(body.pipeThrough(stream), { status, statusText, headers })
}

export function createUpstreamRequestIdFetch(
  innerFetch: typeof globalThis.fetch,
  session: UpstreamRequestIdSession
): typeof globalThis.fetch {
  return async (input, init) => {
    let nonModelResponse: Response | undefined
    const observer: DiscardedResponseObserver = Object.assign(
      (response: Response) => session.observeDiscardedResponseHeaders(response),
      {
        skipNonModelResponse: (response: Response) => {
          nonModelResponse = response
        }
      }
    )
    const observedInit: ObservedRequestInit = { ...init, [UPSTREAM_DISCARDED_RESPONSE_OBSERVER]: observer }
    const response = await innerFetch(input, observedInit)
    if (response === nonModelResponse) return response

    try {
      const seq = session.beginResponse()
      const id = extractUpstreamRequestIdFromHeaders(response.headers)
      if (id !== undefined) {
        session.recordHeaderId(seq, id)
        return response
      }
      session.clearOnHeaderlessResponse(seq)
      return observeBody(response, session, seq)
    } catch {
      return response
    }
  }
}
