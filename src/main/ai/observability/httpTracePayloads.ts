import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

import type { SpanContext } from '@opentelemetry/api'

import { MB } from '@shared/utils/constants'
import { isSensitiveKey, REDACTED } from '@shared/utils/redaction'

interface BodyCapture {
  chunks: Buffer[]
  length: number
  status: 'unavailable' | 'partial' | 'complete'
}

interface Exchange {
  span: SpanContext
  request: BodyCapture
  response: BodyCapture
  statusCode?: number
}

export interface ProviderExchangeAttempt {
  topicId: string
  messageId: string
  executionId: string | number
  reference: string
  exchanges: Exchange[]
  state: 'active' | 'parked' | 'failed' | 'released'
}

export const MAX_RETAINED_ATTEMPTS = 32
export const MAX_RETAINED_BYTES = 64 * MB

const attempts = new Map<string, ProviderExchangeAttempt>()
const executionContext = new AsyncLocalStorage<ProviderExchangeAttempt>()
const keyFor = (topicId: string, messageId: string) => JSON.stringify([topicId, messageId])

function release(attempt: ProviderExchangeAttempt) {
  const key = keyFor(attempt.topicId, attempt.messageId)
  if (attempts.get(key) === attempt) attempts.delete(key)
  attempt.state = 'released'
  for (const exchange of attempt.exchanges) {
    exchange.request.chunks.length = 0
    exchange.response.chunks.length = 0
  }
  attempt.exchanges.length = 0
}

const exchangeBytes = ({ request, response }: Exchange) => request.length + response.length

function capturedBytes(attempt: ProviderExchangeAttempt) {
  return attempt.exchanges.reduce((sum, exchange) => sum + exchangeBytes(exchange), 0)
}

function retain(attempt: ProviderExchangeAttempt) {
  // Keep the exchanges closest to the failure; diagnostic reports pack newest-first too.
  let attemptBytes = capturedBytes(attempt)
  let dropped = 0
  while (attemptBytes > MAX_RETAINED_BYTES && dropped < attempt.exchanges.length) {
    attemptBytes -= exchangeBytes(attempt.exchanges[dropped++])
  }
  attempt.exchanges.splice(0, dropped)
  if (attempt.exchanges.length === 0) {
    release(attempt)
    return
  }
  const key = keyFor(attempt.topicId, attempt.messageId)
  attempts.delete(key)
  attempts.set(key, attempt)
  const retained = [...attempts.values()].filter(({ state }) => state === 'failed' || state === 'parked')
  let count = retained.length
  let bytes = retained.reduce((sum, item) => sum + capturedBytes(item), 0)
  for (const oldest of retained) {
    if (count <= MAX_RETAINED_ATTEMPTS && bytes <= MAX_RETAINED_BYTES) break
    count -= 1
    bytes -= capturedBytes(oldest)
    release(oldest)
  }
}

export function beginProviderExchangeAttempt(
  topicId: string,
  messageId: string,
  executionId: string | number,
  resumeApproval = false
) {
  const key = keyFor(topicId, messageId)
  const existing = attempts.get(key)
  if (existing?.executionId === executionId) return existing
  const parked = resumeApproval && existing?.state === 'parked' ? existing : undefined
  const exchanges = parked?.exchanges.splice(0) ?? []
  if (existing) release(existing)
  const attempt: ProviderExchangeAttempt = {
    topicId,
    messageId,
    executionId,
    reference: randomUUID(),
    exchanges,
    state: 'active'
  }
  attempts.set(key, attempt)
  return attempt
}

export function parkProviderExchangeAttempt(attempt: ProviderExchangeAttempt | undefined) {
  if (attempt?.state !== 'active') return
  attempt.state = 'parked'
  retain(attempt)
}

export function finishProviderExchangeAttempt(attempt: ProviderExchangeAttempt | undefined, failed: boolean) {
  if (attempt?.state !== 'active') return
  if (!failed || attempt.exchanges.length === 0) {
    release(attempt)
    return
  }
  attempt.state = 'failed'
  retain(attempt)
}

export function findProviderExchangeAttempt(topicId: string, messageId: string) {
  return attempts.get(keyFor(topicId, messageId))
}

export function clearHttpTracePayloads() {
  for (const attempt of attempts.values()) release(attempt)
}

export function withProviderExchangeAttempt<T>(attempt: ProviderExchangeAttempt | undefined, run: () => T): T {
  return attempt ? executionContext.run(attempt, run) : run()
}

export function resolveHttpTraceAttempt(
  topicId: string | undefined,
  messageId: string | undefined,
  attempt = executionContext.getStore()
) {
  return attempt?.topicId === topicId && attempt?.messageId === messageId ? attempt : undefined
}

function beginBody(): BodyCapture {
  return { chunks: [], length: 0, status: 'unavailable' }
}

export function beginHttpTracePayload(
  attempt: ProviderExchangeAttempt,
  span: SpanContext,
  body: BodyInit | null | undefined
): Exchange | undefined {
  if (attempt.state !== 'active') return undefined
  const exchange: Exchange = { span, request: beginBody(), response: beginBody() }
  if (typeof body === 'string') {
    const bytes = Buffer.from(body)
    exchange.request = { chunks: [bytes], length: bytes.length, status: 'complete' }
  }
  attempt.exchanges.push(exchange)
  return exchange
}

export function getHttpTraceResponsePreview(exchange: Exchange, maxBytes: number) {
  const { chunks, length } = exchange.response
  return Buffer.concat(chunks, Math.min(length, maxBytes)).toString('utf8')
}

export function captureHttpTraceResponse(
  attempt: ProviderExchangeAttempt,
  exchange: Exchange,
  response: Response,
  onEnd: (error?: unknown) => void
): Response {
  exchange.statusCode = response.status
  if (attempt.state !== 'active' || !response.body || response.status === 0) {
    onEnd()
    return response
  }
  const capture = exchange.response
  capture.status = 'partial'
  const reader = response.body.getReader()
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let next: ReadableStreamReadResult<Uint8Array>
        try {
          next = await reader.read()
        } catch (error) {
          onEnd(error)
          throw error
        }
        const { done, value: chunk } = next
        if (done) {
          if (attempt.state === 'active' && capture.status === 'partial') capture.status = 'complete'
          onEnd()
          controller.close()
          return
        }
        if (attempt.state === 'active') {
          capture.chunks.push(Buffer.from(chunk))
          capture.length += chunk.byteLength
        }
        controller.enqueue(chunk)
      },
      cancel(reason) {
        onEnd()
        return reader.cancel(reason)
      }
    },
    { highWaterMark: 0 }
  )
  const wrapped = new Response(body, response)
  Object.defineProperties(wrapped, {
    url: { value: response.url },
    redirected: { value: response.redirected },
    type: { value: response.type }
  })
  return wrapped
}

function redactJson(text: string): string {
  return JSON.stringify(JSON.parse(text), (key, value) => {
    const tokenCount =
      /^(?:max_(?:completion_|output_)?|input_|output_|prompt_|completion_|total_|reasoning_|cached_|budget_)tokens(?:_details)?$/.test(
        key
      )
    return !tokenCount && isSensitiveKey(key) ? REDACTED : value
  })
}

function serializeBody({ chunks, length, status }: BodyCapture) {
  if (chunks.length === 0) return { status }
  const text = Buffer.concat(chunks, length).toString('utf8')
  if (/^\s*[{[]/.test(text)) {
    try {
      return { status, body: redactJson(text) }
    } catch {
      return { status, omittedBody: 'invalid_or_incomplete_json' }
    }
  }
  const sseText = text.replace(/^\uFEFF/, '')
  if (/^(?:data:|event:|:)/m.test(sseText)) {
    const omitted = 'data: <omitted incomplete or non-JSON event>'
    const lines: string[] = []
    const data: string[] = []
    let unknownField = false

    const flushEvent = () => {
      if (unknownField) {
        lines.push(omitted)
      } else if (data.length > 0) {
        const payload = data.join('\n')
        if (payload === '') lines.push('data:')
        else if (payload === '[DONE]') lines.push('data: [DONE]')
        else {
          try {
            lines.push(`data: ${redactJson(payload)}`)
          } catch {
            lines.push(omitted)
          }
        }
      }
      data.length = 0
      unknownField = false
    }

    for (const line of sseText.split(/\r\n|\r|\n/)) {
      if (line === '') {
        flushEvent()
        lines.push('')
      } else if (line === 'data') {
        data.push('')
      } else if (line.startsWith('data:')) {
        data.push(line.slice(line.startsWith('data: ') ? 6 : 5))
      } else if (
        line === ': keepalive' ||
        line === ': <omitted keepalive>' ||
        line === ': <omitted sub2api.timing>' ||
        line === 'event: error'
      ) {
        lines.push(line)
      } else if (!/^(?::|(?:event|id|retry)(?::|$))/.test(line)) {
        // An ignored continuation can carry a key whose value looks like standalone JSON.
        unknownField = true
      }
    }
    flushEvent()
    return { status, body: lines.join('\n') }
  }
  return { status, body: text }
}

export function readFailedHttpTrace(topicId: string, messageId: string, reference: string) {
  const attempt = findProviderExchangeAttempt(topicId, messageId)
  if (attempt?.state !== 'failed' || attempt.reference !== reference) return undefined
  return {
    spans: attempt.exchanges.map(({ span, request, response, statusCode }) => ({
      traceId: span.traceId,
      id: span.spanId,
      name: 'http.request',
      statusCode,
      request: serializeBody(request),
      response: serializeBody(response)
    }))
  }
}
