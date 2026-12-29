import type { FetchFunction } from '@ai-sdk/provider-utils'
import { context, type Span, SpanStatusCode, trace, type Tracer } from '@opentelemetry/api'

import { application } from '@application'
import { loggerService } from '@logger'
import { KB } from '@shared/utils/constants'
import { redactRecord, redactUrlParams } from '@shared/utils/redaction'
import { clampSurrogateBoundary } from '@shared/utils/text'

import {
  HTTP_TRACE_FINAL_BODY_SLOT,
  HTTP_TRACE_FINAL_URL_SLOT,
  type HttpTraceFinalBodySlot,
  type HttpTraceFinalUrlSlot
} from '../utils/customFetch'
import { getSseKeepaliveResponseMeta, type SseKeepaliveResponseMeta } from '../utils/sseKeepaliveFilter'
import { HTTP_TRACE_PRIVATE_DETAILS, TRACER_NAME } from './constants'
import {
  beginHttpTracePayload,
  captureHttpTraceResponse,
  getHttpTraceResponsePreview,
  type ProviderExchangeAttempt
} from './httpTracePayloads'

const logger = loggerService.withContext('httpTraceFetch')

/**
 * Soft cap on how much of a request/response body we capture into a span.
 * Compared against JS string `.length` (UTF-16 code units after decoding), not
 * raw byte length — an approximation that bounds span size without re-encoding
 * every chunk.
 */
export const MAX_BODY_BYTES = 512 * KB

export interface HttpTraceOptions {
  topicId?: string
  modelName?: string
  attempt?: ProviderExchangeAttempt
  recordSpanBodies?: boolean
  /** Injectable for tests; defaults to the shared CherryStudio tracer. */
  tracer?: Tracer
  /** Per-body capture cap; defaults to {@link MAX_BODY_BYTES}. */
  maxBodyBytes?: number
}

export function applyHttpTrace(settings: { fetch?: FetchFunction }, opts: HttpTraceOptions): void {
  const developerMode = application.get('PreferenceService').get('app.developer_mode.enabled')
  if (!opts.topicId && !developerMode) return
  settings.fetch = createHttpTraceFetch(settings.fetch ?? globalThis.fetch, {
    ...opts,
    recordSpanBodies: developerMode
  })
}

/**
 * Wrap a `fetch` so every provider HTTP call emits an `http.request` span
 * under the active context (the `ai.turn`/`doStream` span), capturing the
 * raw url, method, redacted headers, and truncated request/response bodies.
 *
 * Reportable bodies stay with the execution's in-memory HTTP trace payloads.
 */
export function createHttpTraceFetch(innerFetch: FetchFunction, opts: HttpTraceOptions): FetchFunction {
  const tracer = opts.tracer ?? trace.getTracer(TRACER_NAME)
  const maxBodyBytes = opts.maxBodyBytes ?? MAX_BODY_BYTES
  const recordSpanBodies = opts.recordSpanBodies ?? !opts.attempt

  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const span = tracer.startSpan('http.request', {}, context.active())
    // Hand the innermost fetch (customFetch) a slot to record the final on-wire
    // body. Provider transforms between this span and the wire (DashScope
    // web_extractor, Ark include-stripping, Codex/Grok coercion) rewrite the body
    // after the initial capture below, so `inputs` is corrected once the request
    // has actually been built. The symbol survives `{ ...init, body }` spreads.
    const finalBodySlot: HttpTraceFinalBodySlot = {}
    const finalUrlSlot: HttpTraceFinalUrlSlot = {}
    if (init) {
      ;(init as { [HTTP_TRACE_FINAL_BODY_SLOT]?: HttpTraceFinalBodySlot })[HTTP_TRACE_FINAL_BODY_SLOT] = finalBodySlot
      ;(init as { [HTTP_TRACE_FINAL_URL_SLOT]?: HttpTraceFinalUrlSlot })[HTTP_TRACE_FINAL_URL_SLOT] = finalUrlSlot
    }
    // Capturing request metadata must never break the real request: if any of the
    // url/header/body helpers throw, drop tracing for this call and fall back to
    // the untraced fetch.
    try {
      if (opts.topicId) span.setAttribute('trace.topicId', opts.topicId)
      if (opts.modelName) span.setAttribute('trace.modelName', opts.modelName)
      span.setAttribute('tags', 'HTTP')

      span.setAttribute('http.method', normalizeMethod(input, init))
      if (recordSpanBodies) {
        if (opts.attempt) span.setAttribute(HTTP_TRACE_PRIVATE_DETAILS, true)
        span.setAttribute('http.url', redactUrlParams(normalizeUrl(input)))
        span.setAttribute('http.request.headers', JSON.stringify(redactRecord(headersToRecord(init?.headers))))
        const requestBody = readRequestBody(init?.body, maxBodyBytes)
        if (requestBody !== undefined) span.setAttribute('inputs', stringifyBody(requestBody))
      }
    } catch (error) {
      logger.warn('httpTraceFetch request-span setup failed; proceeding untraced', { error })
      span.end()
      return innerFetch(input, init)
    }

    let response: Response
    try {
      response = await innerFetch(input, init)
    } catch (error) {
      // The request may still have been sent (customFetch records the body before
      // net.fetch rejects) — reflect the real body on the errored span too.
      if (recordSpanBodies) {
        applyFinalBodyInputs(span, init, maxBodyBytes)
        applyFinalUrl(span, init)
        span.recordException(error as Error)
      }
      if (opts.attempt) {
        beginHttpTracePayload(
          opts.attempt,
          span.spanContext(),
          finalBodySlot.body === undefined ? init?.body : finalBodySlot.body
        )
      }
      span.setStatus({ code: SpanStatusCode.ERROR, message: recordSpanBodies ? (error as Error)?.message : undefined })
      span.end()
      throw error
    }

    const responseMeta = recordSpanBodies ? getSseKeepaliveResponseMeta(response) : undefined
    span.setAttribute('http.status', response.status)
    if (recordSpanBodies) {
      applyFinalBodyInputs(span, init, maxBodyBytes)
      applyFinalUrl(span, init)
      span.setAttribute('http.statusText', response.statusText)
      span.setAttribute('http.response.headers', JSON.stringify(redactRecord(headersToRecord(response.headers))))
      if (response.url) span.setAttribute('http.response.url', redactUrlParams(response.url))
    }

    const { attempt } = opts
    const exchange =
      attempt &&
      beginHttpTracePayload(
        attempt,
        span.spanContext(),
        finalBodySlot.body === undefined ? init?.body : finalBodySlot.body
      )
    if (attempt && exchange) {
      return captureHttpTraceResponse(attempt, exchange, response, (error) => {
        if (recordSpanBodies) {
          if (error === undefined) finalizeResponseHeaders(span, responseMeta)
          const output = getHttpTraceResponsePreview(exchange, maxBodyBytes)
          if (output) span.setAttribute('outputs', output)
        }
        if (error !== undefined) span.setStatus({ code: SpanStatusCode.ERROR })
        span.end()
      })
    }
    if (!recordSpanBodies) {
      span.end()
      return response
    }

    // No body (GET/HEAD/204) → nothing to tee; settle the span now.
    if (!response.body) {
      span.end()
      return response
    }

    // tee shares chunk references (no byte copy). Branch `a` goes to the SDK;
    // branch `b` is accumulated in the background for the span. The capture path
    // MUST NEVER break the real AI streaming path, so tee() and the replacement
    // Response constructor are guarded separately.
    let branches: [ReadableStream<Uint8Array>, ReadableStream<Uint8Array>]
    try {
      branches = response.body.tee()
    } catch (error) {
      // tee() unavailable (e.g. a custom-fetch body) — original body is untouched.
      logger.warn('httpTraceFetch tee failed, returning original response', { error })
      span.setAttribute('http.trace.captureError', String(error))
      span.end()
      return response
    }

    const [sdkBranch, captureBranch] = branches
    // Build the SDK-facing response BEFORE kicking off the background accumulate,
    // so a constructor failure here can't double-end the span the accumulate
    // chain owns, nor return the original body that tee() has already locked.
    let tracedResponse: Response
    try {
      tracedResponse = new Response(sdkBranch, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers
      })
    } catch (error) {
      logger.warn('httpTraceFetch Response construction failed after tee', { error })
      span.setAttribute('http.trace.captureError', String(error))
      span.end()
      void captureBranch.cancel().catch(() => {})
      // tee locked the original body; hand the SDK a minimal Response over `a`.
      return new Response(sdkBranch)
    }

    const signal = init?.signal
    void accumulateBody(captureBranch, maxBodyBytes, signal)
      .then(({ body, error }) => {
        if (!error && !signal?.aborted) finalizeResponseHeaders(span, responseMeta)
        if (body) span.setAttribute('outputs', body)
        if (error) {
          span.recordException(error as Error)
          span.setStatus({ code: SpanStatusCode.ERROR, message: (error as Error)?.message })
        } else if (signal?.aborted) {
          span.setStatus({ code: SpanStatusCode.ERROR, message: 'request aborted before body completed' })
        }
        span.end()
      })
      .catch((error) => {
        logger.warn('httpTraceFetch body accumulation failed', { error })
        span.recordException(error as Error)
        span.setStatus({ code: SpanStatusCode.ERROR, message: 'body accumulation failed' })
        span.end()
      })

    return tracedResponse
  }
}

function finalizeResponseHeaders(span: Span, meta: SseKeepaliveResponseMeta | undefined) {
  // A capped trace can finish before the filter sees a trailing heartbeat.
  if (!meta?.isCompleted() || meta.wasBodyRewritten()) return
  span.setAttribute('http.response.headers', JSON.stringify(redactRecord(headersToRecord(meta.originalHeaders))))
}

/** Drain `stream` up to `maxBytes`, then cancel so tee stops buffering. */
async function accumulateBody(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal?: AbortSignal | null
): Promise<{ body: string; error?: unknown }> {
  const reader = stream.getReader()
  const onAbort = () => void reader.cancel().catch(() => {})
  signal?.addEventListener('abort', onAbort, { once: true })
  const decoder = new TextDecoder()
  let acc = ''
  let streamError: unknown
  try {
    while (acc.length < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) acc += decoder.decode(value, { stream: true })
    }
  } catch (error) {
    // Stream errored mid-read — keep whatever we accumulated, but surface the
    // error so the span is marked failed instead of looking like a clean exchange.
    streamError = error
  } finally {
    void reader.cancel().catch(() => {})
    signal?.removeEventListener('abort', onAbort)
  }
  return { body: truncate(acc, maxBytes), error: streamError }
}

/**
 * Overwrite the span's `http.url` with the outbound URL a provider full-URL
 * wrapper actually sent, when it rewrote the SDK's `baseURL + /images/...`
 * join via the trace slot (see #18572 full image request URLs). Redaction is
 * identical to the initial capture.
 */
function applyFinalUrl(span: Span, init: RequestInit | undefined): void {
  const slot = (init as { [HTTP_TRACE_FINAL_URL_SLOT]?: HttpTraceFinalUrlSlot } | undefined)?.[
    HTTP_TRACE_FINAL_URL_SLOT
  ]
  const finalUrl = slot?.url
  if (typeof finalUrl !== 'string' || !finalUrl) return
  try {
    span.setAttribute('http.url', redactUrlParams(finalUrl))
  } catch {
    // Capturing diagnostics must never break the real request path.
  }
}

/**
 * Overwrite the span's `inputs` with the body the innermost fetch actually sent,
 * when a provider transform rewrote it via the trace slot. A `null` body clears
 * stale inputs after redirect handling changed the request to GET.
 */
function applyFinalBodyInputs(span: Span, init: RequestInit | undefined, maxBodyBytes: number): void {
  const slot = (init as { [HTTP_TRACE_FINAL_BODY_SLOT]?: HttpTraceFinalBodySlot } | undefined)?.[
    HTTP_TRACE_FINAL_BODY_SLOT
  ]
  const finalBody = slot?.body
  if (finalBody === null) {
    span.setAttribute('inputs', '')
    return
  }
  if (typeof finalBody !== 'string') return
  const parsed = readRequestBody(finalBody, maxBodyBytes)
  if (parsed !== undefined) span.setAttribute('inputs', stringifyBody(parsed))
}

function readRequestBody(body: BodyInit | null | undefined, maxBytes: number): unknown {
  // LLM requests send a JSON string. Non-string bodies (streams, FormData,
  // Blob) aren't synchronously readable here — skip them.
  if (typeof body !== 'string') return undefined
  const preview = truncate(body, maxBytes)
  return body.length <= maxBytes ? parseJsonMaybe(preview) : preview
}

/** Coerce a captured body to the string an OTel attribute requires. */
function stringifyBody(body: unknown): string {
  return typeof body === 'string' ? body : JSON.stringify(body)
}

function parseJsonMaybe(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

function truncate(str: string, max: number): string {
  const end = clampSurrogateBoundary(str, max)
  const preview = str.length > max ? `${str.slice(0, end)}…[truncated ${str.length - end} chars]` : str
  // Copy UTF-16 code units so the bounded preview cannot retain the full request's backing string.
  return Buffer.from(preview, 'utf16le').toString('utf16le')
}

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers) return out
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value
    })
  } else if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[key] = value
  } else {
    for (const [key, value] of Object.entries(headers)) out[key] = String(value)
  }
  return out
}

function normalizeUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function normalizeMethod(input: RequestInfo | URL, init?: RequestInit): string {
  const method = init?.method ?? (input instanceof Request ? input.method : undefined) ?? 'GET'
  return method.toUpperCase()
}
