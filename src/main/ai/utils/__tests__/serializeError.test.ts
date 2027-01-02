import { APICallError, JSONParseError, NoSuchToolError, RetryError, TypeValidationError } from 'ai'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'

import { normalizeProviderError } from '@main/ai/runtime/aiSdk/params/features/providerErrorBoundary'
import { createLocalError } from '@shared/utils/localError'

import { serializeError } from '../serializeError'

describe('serializeError', () => {
  it('classifies a nested moderation code even when the vendor uses custom wording', () => {
    const message = 'Request declined due to policy.'
    const frame = `data: ${JSON.stringify({ error: { code: 'data_inspection_failed', message } })}\r\n\r\ndata: [DONE]`
    const data = { message: 'Bad Request', error: { message: frame, code: 'bad_request' } }
    const api = new APICallError({
      message: data.message,
      url: 'https://provider.invalid',
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify(data)
    })

    for (const error of [serializeError(api), serializeError({ ...data, status: 400 })]) {
      expect(error).toMatchObject({ providerErrorCategory: 'content', message })
      expect(error).not.toHaveProperty('providerErrorCodeCategory')
    }
  })

  it('preserves the current SSE rate limit after a moderated attempt across provider wrappers', () => {
    const frame = `data: ${JSON.stringify({
      error: { code: 'rate_limit_exceeded', message: 'Try later.' },
      previousAttempt: { code: 'data_inspection_failed' }
    })}`
    const api = new APICallError({
      message: 'Bad Request',
      url: 'https://provider.invalid',
      requestBodyValues: {},
      statusCode: 400,
      responseBody: frame
    })
    const retry = new RetryError({ message: 'Failed', reason: 'maxRetriesExceeded', errors: [api] })
    const plain = { status: 400, message: 'Bad Request', error: { message: frame, code: 'bad_request' } }
    for (const error of [serializeError(api), serializeError(retry).lastError, serializeError(plain)]) {
      expect(error).toMatchObject({ providerErrorCategory: 'rate_limit', providerErrorCodeCategory: 'rate_limit' })
    }
  })

  it('retains structured recovery categories without exposing provider fields', () => {
    const payload = { message: 'Bad Request', code: 'invalid_api_key', prompt: 'private prompt' }
    const api = new APICallError({
      message: payload.message,
      url: 'https://provider.invalid',
      requestBodyValues: {},
      statusCode: 400,
      data: payload
    })
    const retry = new RetryError({ message: 'Failed', reason: 'maxRetriesExceeded', errors: [api] })
    for (const error of [
      serializeError(api),
      serializeError(retry).lastError,
      serializeError({ ...payload, status: 400 })
    ]) {
      expect(error).toMatchObject({ providerErrorCategory: 'auth', providerErrorCodeCategory: 'auth' })
      expect(JSON.stringify(error)).not.toMatch(/invalid_api_key|private prompt/)
    }
  })

  it.each([
    [{ code: 400 }, 400, 'bad_request'],
    [{ code: 429 }, 429, 'rate_limit'],
    [{ status: 429 }, 429, 'rate_limit']
  ] as const)('preserves inline image error priority for plain objects with %j', (status, statusCode, category) => {
    const message = 'Too many requests (image/jpeg inlineData is not valid base64)'
    const error = serializeError({ ...status, type: 'rate_limit_error', message })

    expect(error).toStrictEqual({
      name: null,
      message,
      stack: null,
      statusCode,
      providerErrorCategory: category,
      providerErrorCodeCategory: 'rate_limit'
    })
  })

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

    it('preserves content classification for plain-object errors with standalone data_inspection_failed and no provider code', () => {
      const result = serializeError({
        status: 400,
        message: 'Request declined.\ndata_inspection_failed'
      })

      expect(result).toMatchObject({
        message: 'Request declined.\ndata_inspection_failed',
        statusCode: 400,
        providerErrorCategory: 'content'
      })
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

  // Response headers never cross the IPC boundary, so a refusal the gateway declares only in
  // `Cherry-Error-Code` must be classified here or the UI falls back to the 429 rate-limit text.
  it.each([
    ['canonical', { 'Cherry-Error-Code': 'QUOTA_EXHAUSTED' }],
    ['lower-cased', { 'cherry-error-code': 'QUOTA_EXHAUSTED' }]
  ])('retains a quota refusal declared only in the %s response header', (_name, responseHeaders) => {
    const error = new APICallError({
      message: 'Request rejected by provider',
      url: 'https://cloud.invalid',
      requestBodyValues: {},
      statusCode: 429,
      responseHeaders,
      responseBody: JSON.stringify({ error: { message: 'Request rejected by provider' } })
    })

    expect(serializeError(error)).toMatchObject({ statusCode: 429, providerErrorCategory: 'quota' })
    expect(
      serializeError(new RetryError({ message: 'Failed', reason: 'maxRetriesExceeded', errors: [error] })).lastError
    ).toMatchObject({ providerErrorCategory: 'quota' })
  })

  it.each([
    ['no header', undefined],
    ['another gateway code', { 'Cherry-Error-Code': 'REQUEST_IN_PROGRESS' }]
  ])('keeps a 429 with %s a rate limit', (_name, responseHeaders) => {
    const error = new APICallError({
      message: 'Request rejected by provider',
      url: 'https://cloud.invalid',
      requestBodyValues: {},
      statusCode: 429,
      responseHeaders,
      responseBody: JSON.stringify({ error: { message: 'Request rejected by provider' } })
    })

    expect(serializeError(error)).toMatchObject({ statusCode: 429, providerErrorCategory: 'rate_limit' })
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

  it('keeps the status and category of a plain 429 object whose text is only "429 null"', () => {
    const serialized = serializeError({ message: '429 null', code: 'rate_limit_exceeded' })
    expect(serialized.statusCode).toBe(429)
    expect(serialized.providerErrorCategory).toBe('rate_limit')
    expect(serialized.message).toBeNull()
  })

  it('classifies a cause that sits at the end of an oversized message', () => {
    const message = `${'x'.repeat(262_144)} Input exceeds the context limit by 500 tokens.`
    expect(serializeError({ message, code: null }).providerErrorCategory).toBe('context_length')
  })

  it('reads the status from an HTTP-versioned status line', () => {
    expect(serializeError({ message: 'HTTP/1.1 429 Too Many Requests', code: null }).statusCode).toBe(429)
  })

  it('classifies a very long plain stream error in bounded time and keeps its cause', () => {
    const message = `Input exceeds the context limit by 500 tokens. ${'x'.repeat(262_144)}`
    const started = performance.now()
    const serialized = serializeError({ message, code: null })
    expect(performance.now() - started).toBeLessThan(500)
    expect(serialized.providerErrorCategory).toBe('context_length')
  })

  // An explicit provider status always wins. Nothing in the error marks a 500 as synthesized by an adapter, so the
  // message text never overrides it; the same texts without a status still recover their cause.
  it('keeps an explicit 500 even when the message is a "429 null" wrapper', () => {
    const serialized = serializeError({ message: '429 null', code: null, statusCode: 500 })
    expect(serialized.statusCode).toBe(500)
    expect(serialized.providerErrorCategory).toBe('server')
  })

  it('recovers the 429 wrapper status only when no explicit status exists', () => {
    const serialized = serializeError({ message: '429 null', code: null })
    expect(serialized.statusCode).toBe(429)
    expect(serialized.providerErrorCategory).toBe('rate_limit')
  })

  it('keeps an explicit 500 for rate-limit, context-limit and safety text', () => {
    const longContext = `Input exceeds the context window of this model. ${'x'.repeat(600)}`
    for (const error of [
      { message: 'Too many requests', code: null, statusCode: 500 },
      { message: longContext, code: null, statusCode: 500 },
      { message: 'Input exceeds the context window of this model', code: null, statusCode: 500 },
      { message: 'Your request was rejected by the content policy', code: 'content_policy_violation', statusCode: 500 }
    ]) {
      const serialized = serializeError(error)
      expect(serialized.statusCode).toBe(500)
      expect(serialized.providerErrorCategory).toBe('server')
    }
  })

  it('recovers a context-limit or safety cause from statusless text of any length', () => {
    const longContext = `Input exceeds the context window of this model. ${'x'.repeat(600)}`
    expect(serializeError({ message: longContext, code: null })).toMatchObject({
      providerErrorCategory: 'context_length'
    })
    expect(serializeError({ message: 'Input exceeds the context window of this model', code: null })).toMatchObject({
      providerErrorCategory: 'context_length'
    })
    expect(
      serializeError({ message: 'Your request was rejected by the content policy', code: 'content_policy_violation' })
    ).toMatchObject({ providerErrorCategory: 'content' })
    expect(serializeError({ message: 'Too many requests', code: null }).statusCode).toBeUndefined()
  })

  it('keeps a genuine 500 server failure as a server error', () => {
    const serialized = serializeError({
      message: 'The server had an error while processing your request',
      code: 'server_error',
      statusCode: 500
    })
    expect(serialized.statusCode).toBe(500)
    expect(serialized.providerErrorCategory).toBe('server')
  })

  it('does not read a token count in a statusless context-limit message as an HTTP status', () => {
    const serialized = serializeError({ message: 'Input exceeds the context limit by 500 tokens' })
    expect(serialized.statusCode).toBeUndefined()
    expect(serialized.providerErrorCategory).toBe('context_length')
  })

  it('still recovers a labelled status from statusless text', () => {
    expect(serializeError({ message: 'upstream failed with HTTP 503' }).statusCode).toBe(503)
  })
})
