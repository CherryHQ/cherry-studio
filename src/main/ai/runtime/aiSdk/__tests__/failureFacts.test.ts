import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { APICallError, generateText, InvalidResponseDataError, RetryError } from 'ai'
import { net } from 'electron'
import { describe, expect, it, vi } from 'vitest'

import { customFetch } from '@main/ai/utils/customFetch'
import { OAuthAuthenticationRequiredError, OAuthServiceError, OAuthTransientError } from '@main/services/oauth/errors'
import { shouldReportFailure } from '@shared/utils/errorReporting'

import { classifyAiSdkFailure, recoverableModelTransportFailure } from '../failureFacts'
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

  it('does not mistake application bugs for provider failures from their text or causes', () => {
    const error = new TypeError('Network auth quota error', { cause: new DOMException('Cancelled', 'AbortError') })
    expect(classifyAiSdkFailure(error).kind).toBe('defect')
    expect(shouldReportFailure(classifyAiSdkFailure(new Error('network failure')))).toBe(true)
    expect(shouldReportFailure(classifyAiSdkFailure(new DOMException('Cancelled', 'AbortError')))).toBe(false)
  })

  it('keeps direct and retry-wrapped OAuthAuthenticationRequiredError local as expected auth failures', () => {
    const expectedFacts = {
      runtime: 'ai-sdk',
      source: 'environment',
      kind: 'expected',
      reason: 'auth',
      outcome: 'failed'
    }
    const noSession = new OAuthAuthenticationRequiredError(
      'openai-codex',
      'Not signed in to OpenAI Codex. Open the provider settings and sign in again.'
    )
    expect(classifyAiSdkFailure(noSession)).toEqual(expectedFacts)
    expect(shouldReportFailure(classifyAiSdkFailure(noSession))).toBe(false)

    const terminalRefreshFailure = new OAuthAuthenticationRequiredError(
      'openai-codex',
      'Not signed in to OpenAI Codex. Open the provider settings and sign in again.'
    )
    const retryWrapped = new RetryError({
      message: 'Retries exhausted',
      reason: 'maxRetriesExceeded',
      errors: [terminalRefreshFailure]
    })
    expect(classifyAiSdkFailure(retryWrapped)).toEqual(expectedFacts)
    expect(shouldReportFailure(classifyAiSdkFailure(retryWrapped))).toBe(false)
  })

  it('keeps OAuthAuthenticationRequiredError local when propagated through the AI SDK fetch boundary', async () => {
    const provider = createOpenAICompatible({
      name: 'openai-codex',
      baseURL: 'http://127.0.0.1:12345/v1',
      fetch: async () => {
        throw new OAuthAuthenticationRequiredError(
          'openai-codex',
          'Not signed in to OpenAI Codex. Open the provider settings and sign in again.'
        )
      }
    })
    const error = await generateText({ model: provider('test'), prompt: 'hello', maxRetries: 0 }).catch(
      (err: unknown) => err
    )
    expect(error).toBeInstanceOf(OAuthAuthenticationRequiredError)
    const facts = classifyAiSdkFailure(error)
    expect(facts).toEqual({
      runtime: 'ai-sdk',
      source: 'environment',
      kind: 'expected',
      reason: 'auth',
      outcome: 'failed'
    })
    expect(shouldReportFailure(facts)).toBe(false)
  })

  it('keeps OAuthTransientError and generic OAuthServiceError reportable', () => {
    expect(
      shouldReportFailure(classifyAiSdkFailure(new OAuthTransientError('Token refresh failed with HTTP 503')))
    ).toBe(true)
    expect(shouldReportFailure(classifyAiSdkFailure(new OAuthServiceError('OAuth runtime is stopping')))).toBe(true)
  })
})
