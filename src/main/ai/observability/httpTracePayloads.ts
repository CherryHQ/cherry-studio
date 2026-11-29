import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

import type { SpanContext } from '@opentelemetry/api'

import { isSensitiveKey, REDACTED } from '@shared/utils/redaction'

const MAX_BODY_BYTES = 64 * 1024
const MAX_EXCHANGES = 8
const MAX_ATTEMPTS = 16
const RETENTION_MS = 24 * 60 * 60 * 1000

interface BodyCapture {
  bytes?: Buffer
  length: number
  status: 'unavailable' | 'partial' | 'complete' | 'truncated'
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
  omittedExchanges: number
  state: 'active' | 'parked' | 'failed' | 'released'
  expiry?: ReturnType<typeof setTimeout>
}

const attempts = new Map<string, ProviderExchangeAttempt>()
const executionContext = new AsyncLocalStorage<ProviderExchangeAttempt>()
const keyFor = (topicId: string, messageId: string) => JSON.stringify([topicId, messageId])

function release(attempt: ProviderExchangeAttempt) {
  const key = keyFor(attempt.topicId, attempt.messageId)
  if (attempts.get(key) === attempt) attempts.delete(key)
  clearTimeout(attempt.expiry)
  attempt.state = 'released'
  for (const exchange of attempt.exchanges) {
    exchange.request.bytes = undefined
    exchange.response.bytes = undefined
  }
  attempt.exchanges.length = 0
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
  if (attempts.size >= MAX_ATTEMPTS) release(attempts.values().next().value!)
  const attempt: ProviderExchangeAttempt = {
    topicId,
    messageId,
    executionId,
    reference: randomUUID(),
    exchanges,
    omittedExchanges: parked?.omittedExchanges ?? 0,
    state: 'active'
  }
  attempts.set(key, attempt)
  attempt.expiry = setTimeout(() => release(attempt), RETENTION_MS).unref()
  return attempt
}

export function parkProviderExchangeAttempt(attempt: ProviderExchangeAttempt | undefined) {
  if (attempt?.state === 'active') attempt.state = 'parked'
}

export function finishProviderExchangeAttempt(attempt: ProviderExchangeAttempt | undefined, failed: boolean) {
  if (attempt?.state !== 'active') return
  if (!failed || attempt.exchanges.length === 0) {
    release(attempt)
    return
  }
  attempt.state = 'failed'
  clearTimeout(attempt.expiry)
  attempt.expiry = setTimeout(() => release(attempt), RETENTION_MS).unref()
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
  return { length: 0, status: 'unavailable' }
}

export function beginHttpTracePayload(
  attempt: ProviderExchangeAttempt,
  span: SpanContext,
  body: BodyInit | null | undefined
): Exchange | undefined {
  if (attempt.state !== 'active') return undefined
  if (attempt.exchanges.length >= MAX_EXCHANGES) {
    const oldest = attempt.exchanges.shift()!
    oldest.request.bytes = undefined
    oldest.response.bytes = undefined
    attempt.omittedExchanges++
  }
  const exchange: Exchange = { span, request: beginBody(), response: beginBody() }
  if (typeof body === 'string') {
    const byteLength = Buffer.byteLength(body)
    const bytes = Buffer.alloc(Math.min(byteLength, MAX_BODY_BYTES))
    const length = bytes.write(body)
    exchange.request = { bytes, length, status: length < byteLength ? 'truncated' : 'complete' }
  }
  attempt.exchanges.push(exchange)
  return exchange
}

export function getHttpTraceResponsePreview(exchange: Exchange) {
  return exchange.response.bytes?.toString('utf8', 0, exchange.response.length)
}

export function captureHttpTraceResponse(
  attempt: ProviderExchangeAttempt,
  exchange: Exchange,
  response: Response,
  onEnd: (error?: unknown) => void
): Response {
  exchange.statusCode = response.status
  if (attempt.state !== 'active' || !attempt.exchanges.includes(exchange) || !response.body || response.status === 0) {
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
        if (attempt.state === 'active' && attempt.exchanges.includes(exchange) && capture.status !== 'truncated') {
          capture.bytes ??= Buffer.alloc(MAX_BODY_BYTES)
          const length = Math.min(chunk.byteLength, MAX_BODY_BYTES - capture.length)
          capture.bytes.set(chunk.subarray(0, length), capture.length)
          capture.length += length
          if (length < chunk.byteLength) capture.status = 'truncated'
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

function serializeBody({ bytes, length, status }: BodyCapture) {
  if (!bytes) return { status }
  const text = bytes.toString('utf8', 0, length)
  if (/^\s*[{[]/.test(text)) {
    try {
      return { status, body: redactJson(text) }
    } catch {
      return { status, omittedBody: 'invalid_or_incomplete_json' }
    }
  }
  if (/^(?:data:|event:|:)/m.test(text)) {
    const lines = text.split('\n').map((line) => {
      const data = line.startsWith('data:') ? line.slice(5).trim() : undefined
      if (!data || data === '[DONE]') return line
      try {
        return `data: ${redactJson(data)}`
      } catch {
        return 'data: <omitted incomplete or non-JSON event>'
      }
    })
    return { status, body: lines.join('\n') }
  }
  return { status, body: text }
}

export function readFailedHttpTrace(topicId: string, messageId: string, reference: string) {
  const attempt = findProviderExchangeAttempt(topicId, messageId)
  if (attempt?.state !== 'failed' || attempt.reference !== reference) return undefined
  return {
    omittedExchanges: attempt.omittedExchanges,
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
