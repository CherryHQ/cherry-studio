import type { FetchFunction } from '@ai-sdk/provider-utils'

const MAX_HELD_CHARS = 256
const OMITTED_KEEPALIVE_COMMENT = ': <omitted keepalive>\n'

const TIMING_PAYLOAD = '{"type":"sub2api.timing","delta":""}'
const OMITTED_TIMING_COMMENT = ': <omitted sub2api.timing>\n'
const OMITTED_LINES = new Map([
  ['data: : keepalive', OMITTED_KEEPALIVE_COMMENT],
  ['data:: keepalive', OMITTED_KEEPALIVE_COMMENT],
  ['data: ' + TIMING_PAYLOAD, OMITTED_TIMING_COMMENT],
  ['data:' + TIMING_PAYLOAD, OMITTED_TIMING_COMMENT]
])
const CANDIDATE_LINES = [...OMITTED_LINES.keys()]

const SSE_KEEPALIVE_RESPONSE_META = Symbol('sseKeepaliveResponseMeta')

export interface SseKeepaliveResponseMeta {
  readonly originalHeaders: Headers
  readonly wasBodyRewritten: () => boolean
  readonly isCompleted: () => boolean
}

export function getSseKeepaliveResponseMeta(response: Response): SseKeepaliveResponseMeta | undefined {
  return (response as Response & { [SSE_KEEPALIVE_RESPONSE_META]?: SseKeepaliveResponseMeta })[
    SSE_KEEPALIVE_RESPONSE_META
  ]
}

function trackResponse(originalHeaders: Headers) {
  const progress = { inputBytes: 0, outputBytes: 0, rewritten: false, completed: false }
  const meta: SseKeepaliveResponseMeta = {
    originalHeaders,
    wasBodyRewritten: () => progress.rewritten || progress.inputBytes !== progress.outputBytes,
    isCompleted: () => progress.completed
  }
  return { progress, meta }
}

function keepaliveTransform(progress?: ReturnType<typeof trackResponse>['progress']) {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const validator = progress && new TextDecoder('utf-8', { fatal: true })

  // Invalid UTF-8 can become U+FFFD without changing the byte count. Keep SDK decoding forgiving.
  function validate(chunk?: Uint8Array) {
    if (!progress || progress.rewritten) return
    try {
      validator?.decode(chunk, { stream: chunk !== undefined })
    } catch {
      progress.rewritten = true
    }
  }

  let state: 'event-start' | 'leading-comment' | 'matching-line' | 'after-candidate' | 'passthrough' = 'event-start'
  let omission = ''
  let held = ''
  let atLineStart = true
  let previousCr: 'forward' | 'hold' | 'omit' | undefined

  function filter(chunk: string) {
    if (!chunk) return ''
    if ((state === 'passthrough' || state === 'leading-comment') && !chunk.includes('\n') && !chunk.includes('\r')) {
      previousCr = undefined
      atLineStart = false
      return chunk
    }

    let out = ''
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]
      // A split CRLF belongs to the same line, including a replaced blank delimiter.
      const cr = previousCr
      previousCr = undefined
      if (cr && ch === '\n') {
        if (cr === 'hold') held += ch
        if (cr === 'forward') out += ch
        continue
      }

      const eol = ch === '\r' || ch === '\n'
      if (ch === '\r') previousCr = 'forward'
      if (state === 'event-start') {
        if (ch === 'd') state = 'matching-line'
        else if (ch === ':') state = 'leading-comment'
        else if (!eol) state = 'passthrough'
      }

      if (state === 'matching-line') {
        const comment = eol && OMITTED_LINES.get(held)
        if (comment) {
          omission = comment
          state = 'after-candidate'
          atLineStart = true
          held += ch
          if (ch === '\r') previousCr = 'hold'
          continue
        }
        const candidate = held + ch
        if (CANDIDATE_LINES.some((line) => line.startsWith(candidate))) {
          held = candidate
          continue
        }
        out += held
        held = ''
        state = 'passthrough'
        atLineStart = false
      } else if (state === 'after-candidate') {
        if (atLineStart && eol) {
          // The colon dispatches a preceding CR-only event and identifies the omission in HTTP traces.
          out += omission
          if (progress) progress.rewritten = true
          held = ''
          state = 'event-start'
          if (ch === '\r') previousCr = 'omit'
          continue
        }
        if ((!atLineStart || ch === ':') && (held.length < MAX_HELD_CHARS || eol)) {
          held += ch
          atLineStart = eol
          if (ch === '\r') previousCr = 'hold'
          continue
        }
        // Preserve ambiguous events intact if another field appears or trailing comments overflow.
        out += held
        held = ''
        state = 'passthrough'
      }

      if (eol) {
        out += ch
        if (state === 'leading-comment' || atLineStart) state = 'event-start'
        atLineStart = true
      } else {
        atLineStart = false
        const start = i
        while (i + 1 < chunk.length && chunk[i + 1] !== '\r' && chunk[i + 1] !== '\n') i++
        out += chunk.slice(start, i + 1)
      }
    }
    return out
  }

  function emit(text: string, controller: TransformStreamDefaultController<Uint8Array>) {
    if (!text) return
    const bytes = encoder.encode(text)
    if (progress) progress.outputBytes += bytes.byteLength
    controller.enqueue(bytes)
  }

  const transformer: Transformer<Uint8Array, Uint8Array> & { cancel(): void } = {
    transform(chunk, controller) {
      validate(chunk)
      if (progress) progress.inputBytes += chunk.byteLength
      emit(filter(decoder.decode(chunk, { stream: true })), controller)
    },
    flush(controller) {
      validate()
      emit(filter(decoder.decode()) + held, controller)
      held = ''
      if (progress) progress.completed = true
    },
    cancel() {
      held = ''
    }
  }
  return new TransformStream(transformer)
}

/**
 * @quirk openai-compatible-wrapped-sse-keepalive: Skip standalone wrapped keepalives and empty sub2api.timing frames before AI SDK parsing
 * @why Wrapped heartbeats fail JSON parsing and timing metadata lacks choices or error, aborting otherwise valid replies
 * @revisit When the SDK handles these relay events without interrupting chat completions
 */
export function withSseKeepaliveFilter(baseFetch: FetchFunction): FetchFunction {
  return async (input, init) => {
    const response = await baseFetch(input, init)
    const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (!response.ok || !response.body || mediaType !== 'text/event-stream') return response

    const headers = new Headers(response.headers)
    const tracking =
      headers.has('content-length') || headers.has('content-encoding') ? trackResponse(new Headers(headers)) : undefined
    headers.delete('content-length')
    headers.delete('content-encoding')
    const body = response.body.pipeThrough(keepaliveTransform(tracking?.progress))
    const filtered = new Response(body, { status: response.status, statusText: response.statusText, headers })
    if (tracking) Object.defineProperty(filtered, SSE_KEEPALIVE_RESPONSE_META, { value: tracking.meta })
    return filtered
  }
}
