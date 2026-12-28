import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { APICallError, generateText, InvalidResponseDataError, RetryError } from 'ai'
import { net } from 'electron'
import { describe, expect, it, vi } from 'vitest'

import { customFetch } from '@main/ai/utils/customFetch'
import { attachErrorAttribution } from '@main/ai/utils/errorAttribution'
import { serializeError } from '@main/ai/utils/serializeError'
import { shouldReportFailure } from '@shared/utils/errorReporting'

import {
  classifyAiSdkFailure,
  isPreOutputTransportRetryable,
  isUpstreamHttp2StreamFailure,
  MissingFinishReasonError,
  normalizeUpstreamTransportError,
  recoverableModelTransportFailure,
  UPSTREAM_STREAM_INTERRUPTED_MESSAGE
} from '../failureFacts'
import { createRetryableWrap } from '../retry/createRetryableWrap'

describe('AI SDK failure classification', () => {
  it.each([401, 402, 403, 404, 413, 429, 503])('keeps provider HTTP %i failures local after retries', (statusCode) => {
    const error = new RetryError({
      message: 'Retries exhausted',
      reason: 'maxRetriesExceeded',
      errors: [
        new APICallError({
          message: 'Request rejected',
          url: 'https://provider.invalid',
          requestBodyValues: {},
          statusCode
        })
      ]
    })
    expect(shouldReportFailure(classifyAiSdkFailure(error))).toBe(false)
  })

  it.each([
    ['net::ERR_HTTP2_PROTOCOL_ERROR', 'stream'],
    ['net::ERR_HTTP2_PING_FAILED', 'stream'],
    ['net::ERR_HTTP2_SERVER_REFUSED_STREAM', 'stream'],
    ['net::ERR_INCOMPLETE_CHUNKED_ENCODING', 'network'],
    ['net::ERR_EMPTY_RESPONSE', 'network']
  ] as const)(
    'classifies %s as an interrupted recoverable transport failure and wraps via customFetch (%s)',
    async (message, expectedReason) => {
      const original = new Error(message)
      expect(recoverableModelTransportFailure(original)).toBe('interrupted')

      vi.mocked(net.fetch).mockRejectedValueOnce(original)
      const wrapped = await customFetch('https://provider.invalid').catch((error: unknown) => error)
      expect(wrapped).toMatchObject({ name: 'ProviderTransportError', reason: expectedReason, cause: original })
      expect(recoverableModelTransportFailure(wrapped)).toBe('interrupted')
      expect(classifyAiSdkFailure(wrapped)).toMatchObject({
        source: 'environment',
        kind: 'expected',
        reason: expectedReason
      })
    }
  )

  it.each([
    'net::ERR_CONNECTION_REFUSED',
    'net::ERR_NAME_NOT_RESOLVED',
    'net::ERR_CONNECTION_RESET',
    'net::ERR_CERT_AUTHORITY_INVALID'
  ])('keeps actual provider transport failures local: %s', async (message) => {
    const original = new Error(message)
    vi.mocked(net.fetch).mockRejectedValueOnce(original)
    const error = await customFetch('https://provider.invalid').catch((error: unknown) => error)
    const failure = classifyAiSdkFailure(
      new RetryError({ message: 'Failed', reason: 'maxRetriesExceeded', errors: [error] })
    )
    expect(failure).toMatchObject({ source: 'environment', kind: 'expected', outcome: 'failed' })
    expect(shouldReportFailure(failure)).toBe(false)
    expect(error).toMatchObject({ cause: original })
    expect(shouldReportFailure(classifyAiSdkFailure(original))).toBe(true)
  })

  it('keeps connection refusal local through the real provider SDK', async () => {
    vi.mocked(net.fetch).mockRejectedValueOnce(new Error('net::ERR_CONNECTION_REFUSED'))
    const provider = createOpenAICompatible({ name: 'local', baseURL: 'http://127.0.0.1:12345/v1', fetch: customFetch })
    const error = await generateText({ model: provider('test'), prompt: 'hello', maxRetries: 0 }).catch(
      (error: unknown) => error
    )
    expect(classifyAiSdkFailure(error)).toMatchObject({ source: 'environment', kind: 'expected', reason: 'network' })
  })

  it('does not retry a non-retryable HTTP 401 or leave a retry countdown', async () => {
    vi.mocked(net.fetch)
      .mockClear()
      .mockImplementation(
        async () =>
          new Response(JSON.stringify({ error: { message: 'invalid_api_key', type: 'authentication_error' } }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' }
          })
      )
    const provider = createOpenAICompatible({ name: 'local', baseURL: 'http://127.0.0.1:12345/v1', fetch: customFetch })
    const events: string[] = []
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: { enabled: true, maxAttempts: 10, backoffEnabled: true, fallbackModelIds: [] },
      onRetryEvent: (event) => events.push(event.state)
    })!
    const error = await generateText({ model: wrap(provider('test')), prompt: 'hello', maxRetries: 0 }).catch(
      (error: unknown) => error
    )
    expect(classifyAiSdkFailure(error)).toMatchObject({ kind: 'expected', reason: 'auth' })
    expect(net.fetch).toHaveBeenCalledTimes(1)
    expect(events).not.toContain('retrying')
    vi.mocked(net.fetch).mockReset()
  })

  it('preserves cancellation and programming errors at the fetch boundary', async () => {
    for (const error of [
      new DOMException('Cancelled', 'AbortError'),
      new TypeError('Invalid headers'),
      new Error('Unexpected adapter failure')
    ]) {
      vi.mocked(net.fetch).mockRejectedValueOnce(error)
      await expect(customFetch('https://provider.invalid')).rejects.toBe(error)
    }
  })

  it.each([413, '413'])('keeps a streamed payload rejection with code %j out of telemetry', (code) => {
    const failure = classifyAiSdkFailure({ code, message: 'Request body exceeds the provider maximum size' })
    expect(failure).toMatchObject({ source: 'provider', kind: 'expected', reason: 'payload' })
    expect(shouldReportFailure(failure)).toBe(false)
  })

  it('keeps a streamed provider overload event out of telemetry', () => {
    const failure = classifyAiSdkFailure({
      code: 'server_busy',
      message:
        '服务器繁忙，请稍后重试。如果持续出现，请联系客服并提供请求 ID。The server is busy. Please try again later. If this keeps happening, contact support with the request ID.'
    })
    expect(failure).toMatchObject({ source: 'provider', kind: 'expected', reason: 'server' })
    expect(shouldReportFailure(failure)).toBe(false)
  })

  it('does not let a local plain-object failure inherit provider classification from its message', () => {
    const failure = classifyAiSdkFailure({
      errorSource: 'local',
      message: 'The server is busy. Please try again later.'
    })
    expect(shouldReportFailure(failure)).toBe(true)
  })

  it('does not suppress application errors or treat a conflicting provider code as the HTTP status', () => {
    const event = { code: 413, message: 'Unexpected failure' }
    for (const error of [{ ...event, errorSource: 'local' }, { ...event, statusCode: 400 }, { code: 413 }]) {
      expect(shouldReportFailure(classifyAiSdkFailure(error))).toBe(true)
    }
  })

  it('retains invalid requests and response parsing failures for investigation', () => {
    const badRequest = new APICallError({
      message: 'Malformed request',
      url: 'https://provider.invalid',
      requestBodyValues: {},
      statusCode: 400
    })
    const invalidResponse = new InvalidResponseDataError({ data: {}, message: 'Response missing a finish reason' })
    expect(shouldReportFailure(classifyAiSdkFailure(badRequest))).toBe(true)
    expect(classifyAiSdkFailure(invalidResponse)).toMatchObject({ kind: 'reliability', reason: 'invalid_response' })
  })

  it('excludes missing-finish-reason failures from the pre-output retry while keeping them recoverable', () => {
    const missingFinish = new InvalidResponseDataError({
      data: {},
      message: 'Response stream ended without a finish reason.'
    })
    const wrappedMissingFinish = new Error('stream ended', { cause: missingFinish })
    const classified = new MissingFinishReasonError(missingFinish, 'provider', 'model')

    // Transport-aware callers still see these as interrupted...
    expect(recoverableModelTransportFailure(missingFinish)).toBe('interrupted')
    expect(recoverableModelTransportFailure(wrappedMissingFinish)).toBe('interrupted')
    expect(recoverableModelTransportFailure(classified)).toBe('interrupted')
    // ...but the unconditional one-shot pre-output retry must not re-issue the request.
    expect(isPreOutputTransportRetryable(missingFinish)).toBe(false)
    expect(isPreOutputTransportRetryable(wrappedMissingFinish)).toBe(false)
    expect(isPreOutputTransportRetryable(classified)).toBe(false)

    expect(isPreOutputTransportRetryable(new Error('Upstream HTTP/2 stream failed'))).toBe(true)
    expect(isPreOutputTransportRetryable(new Error('net::ERR_CONNECTION_RESET'))).toBe(true)
    expect(isPreOutputTransportRetryable(new Error('network failure'))).toBe(false)
  })

  it('excludes RetryError-exhausted failures from the pre-output retry while keeping them recoverable', () => {
    // The pinned retry layers only wrap in `RetryError` after more than one
    // attempt, so the configured budget is already spent; re-running the
    // execution would double it (max_attempts=1 -> four requests, not two).
    const exhausted = new RetryError({
      message: 'Failed after 2 attempts. Last error: Upstream HTTP/2 stream failed',
      reason: 'maxRetriesExceeded',
      errors: [
        new APICallError({
          message: 'Upstream HTTP/2 stream failed',
          url: 'https://provider.invalid',
          requestBodyValues: {},
          statusCode: 503
        }),
        new APICallError({
          message: 'Upstream HTTP/2 stream failed',
          url: 'https://provider.invalid',
          requestBodyValues: {},
          statusCode: 503
        })
      ]
    })
    expect(recoverableModelTransportFailure(exhausted)).toBe('interrupted')
    expect(isPreOutputTransportRetryable(exhausted)).toBe(false)
  })

  it('recognizes plain-object provider SSE errors as upstream HTTP/2 failures', () => {
    // `@ai-sdk/openai-compatible` emits `chunk.value.error` as a plain object
    // for a `data: {"error":{...}}` frame; the predicates must not require an
    // `Error` instance to classify or retry it.
    const direct = { message: 'Upstream HTTP/2 stream failed' }
    const nested = { error: { message: 'Upstream HTTP/2 stream failed', type: 'server_error' } }
    for (const error of [direct, nested]) {
      expect(isUpstreamHttp2StreamFailure(error)).toBe(true)
      expect(recoverableModelTransportFailure(error)).toBe('interrupted')
      expect(isPreOutputTransportRetryable(error)).toBe(true)
      expect(classifyAiSdkFailure(error)).toMatchObject({ source: 'provider', kind: 'expected', reason: 'stream' })
    }
    // A plain object carrying a definitive HTTP status is not an interruption.
    expect(isPreOutputTransportRetryable({ message: 'nope', status: 503 })).toBe(false)
    expect(isPreOutputTransportRetryable({ message: 'nope', statusCode: 401 })).toBe(false)
  })

  it('normalizes a plain-object HTTP/2 error without losing its shape or fallback attribution', () => {
    const plain = { error: { message: 'Upstream HTTP/2 stream failed' } }
    attachErrorAttribution(plain, { providerId: 'fallback-provider', modelId: 'fallback-model' })
    const normalized = normalizeUpstreamTransportError(plain)
    expect(normalized).toBeInstanceOf(Error)
    expect(normalized).toMatchObject({ message: UPSTREAM_STREAM_INTERRUPTED_MESSAGE })
    expect((normalized as Error).cause).toBe(plain)
    expect(serializeError(normalized as Error)).toMatchObject({
      providerId: 'fallback-provider',
      modelId: 'fallback-model',
      providerErrorCategory: 'stream'
    })
  })

  it('carries fallback attribution attached to the original error onto the normalized replacement', () => {
    const original = new Error('Upstream HTTP/2 stream failed')
    attachErrorAttribution(original, { providerId: 'fallback-provider', modelId: 'fallback-model' })
    const normalized = normalizeUpstreamTransportError(original)
    expect(normalized).not.toBe(original)
    expect(serializeError(normalized as Error)).toMatchObject({
      providerId: 'fallback-provider',
      modelId: 'fallback-model'
    })
  })

  it('does not mistake application bugs for provider failures from their text or causes', () => {
    const error = new TypeError('Network auth quota error', { cause: new DOMException('Cancelled', 'AbortError') })
    expect(classifyAiSdkFailure(error).kind).toBe('defect')
    expect(shouldReportFailure(classifyAiSdkFailure(new Error('network failure')))).toBe(true)
    expect(shouldReportFailure(classifyAiSdkFailure(new DOMException('Cancelled', 'AbortError')))).toBe(false)
  })
})
