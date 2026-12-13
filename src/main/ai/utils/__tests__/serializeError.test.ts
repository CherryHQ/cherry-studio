import { createAnthropic } from '@ai-sdk/anthropic'
import { InvalidArgumentError } from '@ai-sdk/provider'
import { APICallError, JSONParseError, NoSuchToolError, RetryError, TypeValidationError } from 'ai'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'

import { normalizeProviderError } from '@main/ai/runtime/aiSdk/params/features/providerErrorBoundary'
import { withProviderOptionDetails } from '@shared/ai/providerError'
import { createLocalError } from '@shared/utils/localError'

import { mergeCustomProviderParameters } from '../options'
import { serializeError } from '../serializeError'

describe('serializeError', () => {
  it.each([false, true])('serializes a local SQLite query failure (wrapped=%s)', (wrapped) => {
    const cause = new Database.SqliteError('no such column: "created_at"', 'SQLITE_ERROR')
    const error = wrapped ? new Error('Failed query: private SQL and values', { cause }) : cause
    const result = JSON.parse(JSON.stringify(serializeError(error)))

    expect(result).toMatchObject({
      name: 'SqliteError',
      message: '[SQLITE_ERROR] no such column: "created_at"',
      errorSource: 'local',
      stack: null
    })
    expect(JSON.stringify(result)).not.toContain('private SQL')
  })

  it('retains only the allowlisted local source distinction', () => {
    const local = serializeError(createLocalError('[SQLITE_BUSY] database is locked'))
    expect(JSON.parse(JSON.stringify(local))).toMatchObject({
      errorSource: 'local',
      message: '[SQLITE_BUSY] database is locked'
    })
    expect(
      serializeError(Object.assign(new Error('ordinary failure'), { errorSource: 'arbitrary' }))
    ).not.toHaveProperty('errorSource')
  })

  it('redacts local credentials before bounding diagnostic length', () => {
    const error = createLocalError(
      `[SQLITE_BUSY] database is locked; sk-${'a'.repeat(25)}; https://user:pass@example.com\napiKey=short-secret\n${'x'.repeat(600)}`
    )
    const serialized = serializeError(error)
    expect(serialized.message).toContain('[SQLITE_BUSY] database is locked; <redacted>; https://<redacted>@example.com')
    expect(serialized.message).toContain('apiKey="<redacted>"')
    expect(serialized.message).toHaveLength(501)
    expect(serialized.message?.endsWith('…')).toBe(true)
    expect(JSON.stringify(serialized)).not.toMatch(/short-secret|user:pass|sk-aaaa/)
    expect(serializeError(createLocalError('x'.repeat(16_385))).message).toBe('')
  })

  it('preserves reporting ownership for API errors and structured stream events without leaking payloads', () => {
    for (const error of [
      new APICallError({
        message: 'Unauthorized',
        url: 'https://provider.invalid',
        requestBodyValues: { prompt: 'private prompt' },
        statusCode: 401
      }),
      new JSONParseError({ text: 'private prompt', cause: new SyntaxError('private prompt') }),
      new TypeValidationError({ value: { prompt: 'private prompt' }, cause: new Error('private prompt') }),
      { type: 'error', error: { message: 'Unauthorized' }, prompt: 'private prompt' }
    ]) {
      Object.defineProperty(error, 'reportingHandled', { value: true })
      const serialized = serializeError(error)
      expect(serialized.reportingHandled).toBe(true)
      expect(JSON.stringify(serialized)).not.toContain('private prompt')
    }
  })
  describe('unknown thrown values', () => {
    it('preserves the HTTP status from a string provider code without a type', () => {
      const message = 'At most 3 image(s) may be provided in one prompt.'
      expect(serializeError({ message, code: '400' })).toStrictEqual({
        name: null,
        message,
        stack: null,
        statusCode: 400,
        providerErrorCategory: 'bad_request'
      })
    })

    it.each([
      ['content_policy_violation', 'content'],
      ['invalid_request_error', 'bad_request']
    ] as const)('classifies provider type %s without exposing it or the raw code', (type, category) => {
      const message = 'Request rejected by provider.'
      const result = serializeError({ message, code: 400, type })

      expect(result).toStrictEqual({
        name: null,
        message,
        stack: null,
        statusCode: 400,
        providerErrorCategory: category
      })
      expect(result).not.toHaveProperty('code')
      expect(result).not.toHaveProperty('type')
    })

    it.each([{ status: 429 }, { statusCode: 'bad', status: 429 }])(
      'prefers valid explicit HTTP status fields %j over the code and message',
      (fields) => {
        const message = 'Error code: 400 - throttled'
        expect(serializeError({ ...fields, code: 400, message })).toStrictEqual({
          name: null,
          message,
          stack: null,
          statusCode: 429,
          providerErrorCategory: 'rate_limit'
        })
      }
    )

    it('preserves HTTP 200 over provider error code and text', () => {
      const message = 'Error code: 400 - bad'
      expect(serializeError({ status: 200, code: 400, message })).toStrictEqual({
        name: null,
        message,
        stack: null,
        statusCode: 200
      })
    })

    it.each([200, '200'])('ignores a vendor success code %j in an error record', (code) => {
      const message = 'Error code: 400 - bad'
      expect(serializeError({ code, message })).toStrictEqual({ name: null, message, stack: null })
    })

    it('keeps unrelated non-HTTP provider records statusless', () => {
      const message = 'Upstream idle timeout exceeded'
      expect(serializeError({ message, type: 'server_error', code: 'mock_error' })).toStrictEqual({
        name: null,
        message,
        stack: null
      })
    })

    it('omits metadata from opaque and local records even if they contain a provider code', () => {
      expect(serializeError({ code: 400, apiKey: 'object-secret', prompt: 'private prompt' })).toStrictEqual({
        name: null,
        message: null,
        stack: null
      })
      expect(
        serializeError({ errorSource: 'local', code: 400, message: 'local detail', apiKey: 'object-secret' })
      ).toStrictEqual({ name: null, message: 'local detail', stack: null })
    })

    it('preserves only the safe fields of a structured provider rejection', () => {
      const message = 'At most 3 image(s) may be provided in one prompt.'
      const result = serializeError({
        message,
        code: 400,
        type: 'invalid_request_error',
        apiKey: 'object-secret',
        prompt: 'private prompt'
      })
      expect(result).toStrictEqual({
        name: null,
        message,
        stack: null,
        statusCode: 400,
        providerErrorCategory: 'bad_request'
      })
    })

    it('serializes only the safe message from a structured provider event', () => {
      const result = serializeError({
        type: 'error',
        sequence_number: 2,
        error: {
          code: 'credit_balance_exhausted',
          message: 'You have no credits remaining.'
        },
        apiKey: 'object-secret',
        prompt: 'private prompt'
      })

      expect(result).toEqual({
        name: null,
        message: 'You have no credits remaining.',
        stack: null
      })
      expect(JSON.stringify(result)).not.toMatch(/object-secret|private prompt/)
    })

    it('drops an opaque object instead of stringifying it', () => {
      const result = serializeError({ apiKey: 'object-secret', nested: { token: 'nested-secret' } })

      expect(result).toEqual({ name: null, message: null, stack: null })
      expect(JSON.stringify(result)).not.toMatch(/object-secret|nested-secret|\[object Object\]/)
    })

    it('preserves validated status and category after the provider boundary classifies a code-only overflow', () => {
      const providerError = {
        type: 'error',
        status: 400,
        error: {
          code: 'context_length_exceeded',
          message: 'The request cannot be processed.'
        },
        apiKey: 'object-secret',
        prompt: 'private prompt'
      }
      const result = serializeError(normalizeProviderError(providerError))

      expect(result).toMatchObject({
        message: 'The request cannot be processed.',
        stack: null,
        statusCode: 400,
        providerErrorCategory: 'context_length'
      })
      expect(JSON.stringify(result)).not.toMatch(/object-secret|private prompt/)
    })
  })

  it('retains quota diagnosis in serialized retry errors without retaining the payload', () => {
    const error = new APICallError({
      message: 'Rate limit exceeded',
      url: 'https://example.com',
      requestBodyValues: {},
      statusCode: 429,
      responseBody: JSON.stringify({ error: { type: 'insufficient_quota' }, prompt: 'private prompt' })
    })
    const serialized = serializeError(
      new RetryError({ message: 'Failed after retries', reason: 'maxRetriesExceeded', errors: [error] })
    )
    expect(serialized.lastError).toMatchObject({ providerErrorCategory: 'quota', responseBody: null, data: null })
    expect(JSON.stringify(serialized)).not.toContain('private prompt')
  })

  // The renderer consumer (ErrorBlock description + ErrorDetailModal detail row)
  // reads these fields to tell empty OCR output apart from a failing processor;
  // dropping them at the IPC boundary would reintroduce the generic unknown
  // error the diagnostic detail exists to replace (#20343).
  it('retains the OCR diagnostic detail fields across the serialization boundary', () => {
    const error = new Error(
      "The selected model isn't configured for image input, and Cherry Studio couldn't extract readable text from the attachment. Enable Vision for this model in Provider Settings, choose another vision-capable model, or remove the image and try again."
    )
    Object.assign(error, {
      name: 'NonVisionImageOcrError',
      i18nKey: 'image_unreadable_for_non_vision_model',
      detailI18nKey: 'ocr_detail_failed',
      detailI18nValues: { reason: 'Unauthorized' },
      providerErrorCategory: 'ocr'
    })
    const serialized = serializeError(error)
    expect(serialized).toMatchObject({
      name: 'NonVisionImageOcrError',
      i18nKey: 'image_unreadable_for_non_vision_model',
      detailI18nKey: 'ocr_detail_failed',
      detailI18nValues: { reason: 'Unauthorized' },
      providerErrorCategory: 'ocr'
    })
  })

  describe('null preservation (FIX error-1)', () => {
    it('serializes an absent cause to real null, not the string "null"', () => {
      const result = serializeError(new Error('boom'))

      expect(result.cause).toBeNull()
      expect(result.cause).not.toBe('null')
    })

    it('serializes an absent responseBody to real null, not the string "null"', () => {
      // APICallError-shaped error with statusCode/url/requestBodyValues present but responseBody absent.
      const err = Object.assign(new Error('api boom'), {
        url: 'https://example.com',
        requestBodyValues: { foo: 'bar' },
        statusCode: 500,
        isRetryable: false,
        data: null
      })

      const result = serializeError(err)

      // responseBody key is absent on the source error → not extracted at all.
      expect(result.responseBody).toBeUndefined()
    })

    it('preserves a present responseBody as a string', () => {
      const err = Object.assign(new Error('api boom'), {
        url: 'https://example.com',
        requestBodyValues: { foo: 'bar' },
        statusCode: 500,
        responseBody: '{"error":"bad"}',
        responseHeaders: { 'content-type': 'application/json' },
        isRetryable: true,
        data: { detail: 'x' }
      })

      const result = serializeError(err)

      expect(result.responseBody).toBe('{"error":"bad"}')
      // APICallError discriminant fields are carried through.
      expect(result.url).toBe('https://example.com')
      expect(result.statusCode).toBe(500)
      expect(result.isRetryable).toBe(true)
    })

    it('serializes a present responseBody of null to real null', () => {
      const err = Object.assign(new Error('api boom'), {
        url: 'https://example.com',
        requestBodyValues: {},
        statusCode: 500,
        responseBody: null,
        responseHeaders: null,
        isRetryable: false,
        data: null
      })

      const result = serializeError(err)

      expect(result.responseBody).toBeNull()
      expect(result.responseBody).not.toBe('null')
    })
  })

  describe('discriminant field extraction (FIX error-2)', () => {
    it('preserves a renderer translation key from application errors', () => {
      const error = Object.assign(new Error('fallback message'), {
        i18nKey: 'tool_call_limit_reached'
      })

      expect(serializeError(error).i18nKey).toBe('tool_call_limit_reached')
    })

    it('does not forward an unknown Claude Code exit category', () => {
      const error = Object.assign(new Error('Claude Code process exited'), {
        claudeCodeExitCategory: 'future-category'
      })

      expect(serializeError(error).claudeCodeExitCategory).toBeUndefined()
    })

    it('preserves only safe details from a direct APICallError', () => {
      const providerError = new APICallError({
        message: 'Forbidden',
        url: 'https://api.example.com/chat/completions?token=url-secret',
        requestBodyValues: { messages: [{ content: 'private user prompt' }] },
        statusCode: 403,
        responseHeaders: { 'set-cookie': 'session=header-secret' },
        responseBody: JSON.stringify({
          error: { message: 'account is not authorized for this model' },
          trace: 'response-secret'
        }),
        data: { apiKey: 'data-secret' },
        cause: new Error('Authorization: Bearer cause-secret'),
        isRetryable: false
      })

      const result = serializeError(providerError)

      expect(result).toEqual({
        name: 'AI_APICallError',
        message: 'account is not authorized for this model',
        providerErrorCategory: 'permission',
        stack: null,
        cause: null,
        url: '',
        requestBodyValues: null,
        statusCode: 403,
        responseHeaders: null,
        responseBody: null,
        isRetryable: false,
        data: null
      })
      expect(JSON.stringify(result)).not.toMatch(
        /url-secret|private user prompt|header-secret|response-secret|data-secret|cause-secret/
      )
    })

    it('preserves only safe nested provider details in a RetryError', () => {
      const providerError = new APICallError({
        message: 'Forbidden',
        url: 'https://api.example.com/chat/completions?token=url-secret',
        requestBodyValues: { messages: [{ content: 'private user prompt' }] },
        statusCode: 429,
        responseHeaders: { 'set-cookie': 'session=header-secret' },
        responseBody: JSON.stringify({
          error: { message: 'provider concurrency limit reached' },
          trace: 'response-secret'
        }),
        data: { apiKey: 'data-secret' },
        cause: new Error('Authorization: Bearer cause-secret'),
        isRetryable: true
      })
      const retryError = new RetryError({
        message: 'retry failed',
        reason: 'maxRetriesExceeded',
        errors: [providerError]
      })

      const result = serializeError(retryError)

      expect(result.reason).toBe('maxRetriesExceeded')
      expect(result.lastError).toMatchObject({
        name: 'AI_APICallError',
        message: 'provider concurrency limit reached',
        url: '',
        requestBodyValues: null,
        statusCode: 429,
        responseHeaders: null,
        responseBody: null,
        isRetryable: true,
        data: null
      })
      expect(result.errors).toEqual([result.lastError])
      expect(JSON.stringify(result)).not.toMatch(
        /url-secret|private user prompt|header-secret|response-secret|data-secret|cause-secret/
      )
    })

    it('redacts a plain nested retry error without serializing its cause or stack', () => {
      const terminalError = new Error('upstream socket closed; Authorization: Bearer message-secret', {
        cause: new Error('Authorization: Bearer cause-secret')
      })
      const retryError = new RetryError({
        message: 'Failed after retries',
        reason: 'maxRetriesExceeded',
        errors: [terminalError]
      })

      const result = serializeError(retryError)

      expect(result.lastError).toEqual({
        name: 'Error',
        message: 'upstream socket closed; Authorization: "<redacted>"',
        stack: null,
        cause: null
      })
      expect(result.errors).toEqual([result.lastError])
      expect(JSON.stringify(result)).not.toMatch(/message-secret|cause-secret/)
    })

    it('does not expose structured provider text from a RetryError wrapper message', () => {
      const privatePayload = '{"prompt":"private user prompt","trace":"internal trace"'
      const terminalError = new Error(`Provider failed: ${privatePayload}`)
      const retryError = new RetryError({
        message: `Failed after 3 attempts. Last error: ${terminalError.message}`,
        reason: 'maxRetriesExceeded',
        errors: [terminalError]
      })

      const result = serializeError(retryError)

      expect(result.message).toBe('')
      expect(JSON.stringify(result)).not.toMatch(/private user prompt|internal trace/)
    })

    it('drops unknown nested retry values instead of serializing credentials', () => {
      const retryError = new RetryError({
        message: 'Failed after retries',
        reason: 'maxRetriesExceeded',
        errors: ['Authorization: Bearer string-secret', { apiKey: 'object-secret', nested: { token: 'nested-secret' } }]
      })

      const result = serializeError(retryError)

      expect(result.lastError).toBeNull()
      expect(result.errors).toEqual([null, null])
      expect(JSON.stringify(result)).not.toMatch(/string-secret|object-secret|nested-secret/)
    })

    it('preserves safe discriminants from a nested AI SDK error', () => {
      const terminalError = new NoSuchToolError({
        toolName: 'missing_tool',
        availableTools: ['search', 'calculator']
      })
      const retryError = new RetryError({
        message: 'Failed after retries',
        reason: 'maxRetriesExceeded',
        errors: [terminalError]
      })

      const result = serializeError(retryError)

      expect(result.lastError).toMatchObject({
        name: 'AI_NoSuchToolError',
        toolName: 'missing_tool',
        availableTools: ['search', 'calculator'],
        stack: null,
        cause: null
      })
      expect(result.errors).toEqual([result.lastError])
    })

    it('serializes a NoSuchToolError with its discriminant fields', () => {
      const noSuchTool = new NoSuchToolError({
        toolName: 'missing_tool',
        availableTools: ['alpha', 'beta']
      })

      const result = serializeError(noSuchTool)

      expect(result.toolName).toBe('missing_tool')
      expect(result.availableTools).toEqual(['alpha', 'beta'])
    })
  })
})

describe('provider option rejection diagnostics (#27073)', () => {
  const noNetwork = (async () => {
    throw new Error('the provider must not be contacted')
  }) as unknown as typeof globalThis.fetch

  async function rejectAnthropicOptions(customParameters: Record<string, unknown>): Promise<unknown> {
    const providerOptions = mergeCustomProviderParameters(
      { anthropic: { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'high' } },
      customParameters,
      'deepseek',
      'anthropic'
    )
    const model = createAnthropic({ apiKey: 'fixture', baseURL: 'http://127.0.0.1:1', fetch: noNetwork })(
      'deepseek-flash'
    )
    return model
      .doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }],
        providerOptions
      })
      .then(
        () => undefined,
        (error: unknown) => error
      )
  }

  it('names a model custom parameter the anthropic schema rejects', async () => {
    const error = await rejectAnthropicOptions({ effort: 'auto' })

    expect(error).toMatchObject({ name: 'AI_InvalidArgumentError', argument: 'providerOptions' })
    const result = serializeError(error)
    expect(result.message).toContain('invalid anthropic provider options')
    expect(result.message).toContain('effort')
    expect(result.message).toContain('low')
  })

  it('names every rejected field without echoing the rejected value', async () => {
    const error = await rejectAnthropicOptions({
      effort: 'super-secret-token',
      cacheControl: { type: 'ephemeral', ttl: '24h' }
    })

    const result = serializeError(error)
    expect(result.message).toContain('effort')
    expect(result.message).toContain('cacheControl.ttl')
    expect(result.message).not.toContain('super-secret-token')
  })

  it('leaves other invalid-argument failures unchanged', () => {
    const error = new InvalidArgumentError({ argument: 'tools', message: 'invalid tool arguments' })
    expect(serializeError(error).message).toBe('invalid tool arguments')
  })
})

describe('provider option rejection hardening (#27073)', () => {
  function rejectionWith(issues: unknown[]): Error {
    return Object.assign(new Error('invalid anthropic provider options'), {
      name: 'AI_InvalidArgumentError',
      argument: 'providerOptions',
      cause: new TypeValidationError({ value: {}, cause: { issues } })
    })
  }

  it('names a root-level rejection when the namespace is not an object', async () => {
    const noNetwork = (async () => {
      throw new Error('the provider must not be contacted')
    }) as unknown as typeof globalThis.fetch
    const model = createAnthropic({ apiKey: 'fixture', baseURL: 'http://127.0.0.1:1', fetch: noNetwork })(
      'deepseek-flash'
    )
    const error = await model
      .doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }],
        providerOptions: { anthropic: 'not-an-object' } as never
      })
      .then(
        () => undefined,
        (rejection: unknown) => rejection
      )

    expect(serializeError(error).message).toContain('providerOptions (')
  })

  it('does not append the same detail twice', () => {
    const error = rejectionWith([{ path: ['effort'], message: 'Invalid option' }])
    const once = serializeError(error).message ?? ''
    expect(once).toContain('effort')
    expect(withProviderOptionDetails(once, error)).toBe(once)
  })

  it('leaves the message unchanged when the cause cannot be read', () => {
    const error = Object.assign(new Error('invalid anthropic provider options'), {
      name: 'AI_InvalidArgumentError',
      argument: 'providerOptions'
    })
    Object.defineProperty(error, 'cause', {
      get() {
        throw new Error('unreadable cause')
      }
    })

    expect(withProviderOptionDetails(error.message, error)).toBe('invalid anthropic provider options')
  })

  it('bounds the enriched message', () => {
    const error = rejectionWith([
      { path: Array.from({ length: 200 }, (_, index) => `k${index}`), message: 'x'.repeat(1000) }
    ])
    expect((serializeError(error).message ?? '').length).toBeLessThanOrEqual(501)
  })
})
