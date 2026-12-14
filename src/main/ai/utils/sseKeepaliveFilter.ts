import type { FetchFunction } from '@ai-sdk/provider-utils'

const KEEPALIVE_SPACED = 'data: : keepalive'
const KEEPALIVE_COMPACT = 'data:: keepalive'
const MAX_HELD_CHARS = 256
const OMITTED_KEEPALIVE_COMMENT = ': <omitted keepalive>\n'

function keepaliveTransform() {
  let state: 'event-start' | 'leading-comment' | 'matching-line' | 'after-keepalive' | 'passthrough' = 'event-start'
  let held = ''
  let atLineStart = true
  let previousCr: 'forward' | 'hold' | 'omit' | undefined

  const transformer: Transformer<string, string> & { cancel(): void } = {
    transform(chunk, controller) {
      if (!chunk) return
      if ((state === 'passthrough' || state === 'leading-comment') && !chunk.includes('\n') && !chunk.includes('\r')) {
        previousCr = undefined
        atLineStart = false
        controller.enqueue(chunk)
        return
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
          if (eol && (held === KEEPALIVE_SPACED || held === KEEPALIVE_COMPACT)) {
            state = 'after-keepalive'
            atLineStart = true
            held += ch
            if (ch === '\r') previousCr = 'hold'
            continue
          }
          const candidate = held + ch
          if (KEEPALIVE_SPACED.startsWith(candidate) || KEEPALIVE_COMPACT.startsWith(candidate)) {
            held = candidate
            continue
          }
          out += held
          held = ''
          state = 'passthrough'
          atLineStart = false
        } else if (state === 'after-keepalive') {
          if (atLineStart && eol) {
            // The colon dispatches a preceding CR-only event and identifies the omission in HTTP traces.
            out += OMITTED_KEEPALIVE_COMMENT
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
      if (out) controller.enqueue(out)
    },
    flush(controller) {
      if (held) controller.enqueue(held)
      held = ''
    },
    cancel() {
      held = ''
    }
  }
  return new TransformStream(transformer)
}

export function withSseKeepaliveFilter(baseFetch: FetchFunction): FetchFunction {
  return async (input, init) => {
    const response = await baseFetch(input, init)
    const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (!response.ok || !response.body || mediaType !== 'text/event-stream') return response

    const headers = new Headers(response.headers)
    headers.delete('content-length')
    headers.delete('content-encoding')
    const body = response.body
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(keepaliveTransform())
      .pipeThrough(new TextEncoderStream())
    return new Response(body, { status: response.status, statusText: response.statusText, headers })
  }
}
