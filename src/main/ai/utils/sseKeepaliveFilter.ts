import type { FetchFunction } from '@ai-sdk/provider-utils'

function keepaliveTransform() {
  let pending = ''
  let event = ''
  const nonCommentLines: string[] = []

  function consume(chunk: string, controller: TransformStreamDefaultController<string>, eof = false) {
    pending += chunk
    let start = 0
    for (const match of pending.matchAll(/\r\n|[\r\n]/g)) {
      const end = match.index + match[0].length
      // A trailing CR might be the first half of a split CRLF.
      if (!eof && match[0] === '\r' && end === pending.length) break

      const line = pending.slice(start, match.index)
      event += pending.slice(start, end)
      start = end
      if (line !== '') {
        if (!line.startsWith(':')) nonCommentLines.push(line)
        continue
      }

      // Dropping just one field could turn a malformed multi-line event into valid JSON.
      const isKeepalive =
        nonCommentLines.length === 1 &&
        (nonCommentLines[0] === 'data: : keepalive' || nonCommentLines[0] === 'data:: keepalive')
      if (!isKeepalive) controller.enqueue(event)
      event = ''
      nonCommentLines.length = 0
    }
    pending = pending.slice(start)
  }

  return new TransformStream<string, string>({
    transform: consume,
    flush(controller) {
      consume('', controller, true)
      if (event || pending) controller.enqueue(event + pending)
    }
  })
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
