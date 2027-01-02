import { GatewayInternalServerError } from '@ai-sdk/gateway'
import {
  APICallError,
  EmptyResponseBodyError,
  InvalidToolInputError,
  JSONParseError,
  RetryError,
  TypeValidationError
} from 'ai'
import { describe, expect, it } from 'vitest'

import type { SerializedError } from '../../types/error'
import { toExecutionFailure } from '../executionFailure'
import {
  extractProviderErrorFromValidationValue,
  getSafeProviderErrorMessage,
  parseClaudeCodeSyntheticRefusal,
  PROXY_403_ERROR_MESSAGE,
  PROXY_403_LARGE_REQUEST_ERROR_MESSAGE,
  PROXY_413_ERROR_MESSAGE,
  serializeNestedProviderError,
  stripAnthropicAupAttribution,
  stripClaudeCodeRejectionPrefix
} from '../providerError'

const PROVIDER_TEXT_FIELDS = [
  ['message', (value: string) => ({ message: value })],
  ['msg', (value: string) => ({ msg: value })],
  ['error.message', (value: string) => ({ error: { message: value } })],
  ['detail.message', (value: string) => ({ detail: { message: value } })],
  ['detail.error.message', (value: string) => ({ detail: { error: { message: value } } })],
  ['detail', (value: string) => ({ detail: value })],
  ['error', (value: string) => ({ error: value })]
] as const

describe('getSafeProviderErrorMessage', () => {
  it.each(PROVIDER_TEXT_FIELDS)(
    'rejects closed unquoted and numeric-leading containers in %s',
    (_field, payloadFor) => {
      for (const text of [
        'Provider failed: [private prompt, internal trace]',
        'Provider failed: [123, private prompt]',
        'Provider failed: [123, "private prompt"]',
        'Provider failed: [123,\nprivate prompt]',
        'Provider failed: {123: private prompt}',
        'Provider failed: {-1.5: private prompt}'
      ]) {
        for (const encoded of [text, JSON.stringify(text)]) {
          expect(getSafeProviderErrorMessage({ message: encoded })).toBe('')
          expect(
            getSafeProviderErrorMessage({ message: 'Bad Request', responseBody: JSON.stringify(payloadFor(encoded)) })
          ).toBe('Bad Request')
          expect(getSafeProviderErrorMessage({ message: 'Bad Request', data: payloadFor(encoded) })).toBe('Bad Request')
        }
      }
    }
  )

  it.each(PROVIDER_TEXT_FIELDS)('rejects multiline truncated arrays in %s', (_field, payloadFor) => {
    for (const newline of ['\n', '\r\n', '\r']) {
      const text = `Provider failed: [private prompt,${newline}internal trace`
      for (const encoded of [text, JSON.stringify(text)]) {
        expect(
          getSafeProviderErrorMessage({ message: 'Bad Request', responseBody: JSON.stringify(payloadFor(encoded)) })
        ).toBe('Bad Request')
        expect(getSafeProviderErrorMessage({ message: encoded })).toBe('')
      }
    }
  })

  it.each(PROVIDER_TEXT_FIELDS)('ignores direct and repeatedly encoded JSON containers in %s', (_field, payloadFor) => {
    const privatePayloads = [
      JSON.stringify({ prompt: 'private user prompt', trace: 'internal trace' }),
      JSON.stringify([{ prompt: 'private user prompt' }])
    ].flatMap((value) => [value, JSON.stringify(value)])

    for (const privatePayload of privatePayloads) {
      const message = getSafeProviderErrorMessage({
        message: 'Bad Request',
        responseBody: JSON.stringify(payloadFor(privatePayload))
      })

      expect(message).toBe('Bad Request')
      expect(message).not.toMatch(/private user prompt|internal trace/)
    }
  })

  it.each(PROVIDER_TEXT_FIELDS)(
    'ignores direct and repeatedly encoded malformed objects in %s',
    (_field, payloadFor) => {
      const malformed = '{"prompt":"private user prompt","trace":"internal trace"'

      for (const privatePayload of [malformed, JSON.stringify(malformed)]) {
        const message = getSafeProviderErrorMessage({
          message: 'Bad Request',
          responseBody: JSON.stringify(payloadFor(privatePayload))
        })

        expect(message).toBe('Bad Request')
        expect(message).not.toMatch(/private user prompt|internal trace/)
      }
    }
  )

  it.each(PROVIDER_TEXT_FIELDS)(
    'ignores direct and repeatedly encoded malformed quote-prefixed containers in %s',
    (_field, payloadFor) => {
      const malformed = `"${JSON.stringify({ prompt: 'private user prompt', trace: 'internal trace' })}`

      for (const privatePayload of [malformed, JSON.stringify(malformed)]) {
        const message = getSafeProviderErrorMessage({
          message: 'Bad Request',
          responseBody: JSON.stringify(payloadFor(privatePayload))
        })

        expect(message).toBe('Bad Request')
        expect(message).not.toMatch(/private user prompt|internal trace/)
      }
    }
  )

  it.each(PROVIDER_TEXT_FIELDS)(
    'ignores malformed single-quoted and escaped-quote containers in %s',
    (_field, payloadFor) => {
      const privateObject = JSON.stringify({ prompt: 'private user prompt', trace: 'internal trace' })

      for (const privatePayload of [`'${privateObject}`, `\\"${privateObject}`]) {
        const message = getSafeProviderErrorMessage({
          message: 'Bad Request',
          responseBody: JSON.stringify(payloadFor(privatePayload))
        })

        expect(message).toBe('Bad Request')
        expect(message).not.toMatch(/private user prompt|internal trace/)
      }
    }
  )

  it.each(PROVIDER_TEXT_FIELDS)(
    'ignores malformed containers after arbitrary provider prefixes in %s',
    (_field, payloadFor) => {
      const malformed = 'Provider failed: {"prompt":"private user prompt","trace":"internal trace"'
      const message = getSafeProviderErrorMessage({
        message: 'Bad Request',
        responseBody: JSON.stringify(payloadFor(malformed))
      })

      expect(message).toBe('Bad Request')
      expect(message).not.toMatch(/private user prompt|internal trace/)
    }
  )

  it.each(PROVIDER_TEXT_FIELDS)('ignores malformed unquoted objects and scalar arrays in %s', (_field, payloadFor) => {
    for (const privatePayload of [
      'Provider failed: {prompt:"private user prompt",trace:"internal trace"',
      'Provider failed: [400, "private user prompt"',
      'Provider failed: [private user prompt, internal trace',
      'Provider failed: [private user prompt'
    ]) {
      const message = getSafeProviderErrorMessage({
        message: 'Bad Request',
        responseBody: JSON.stringify(payloadFor(privatePayload))
      })

      expect(message).toBe('Bad Request')
      expect(message).not.toMatch(/private user prompt|internal trace/)
    }
  })

  it.each(PROVIDER_TEXT_FIELDS)('ignores HTML documents in %s', (_field, payloadFor) => {
    for (const privatePayload of [
      '<!doctype html><html><body>private user prompt</body></html>',
      '<html><body>internal trace</body></html>',
      'Provider failed: <!doctype html><html><body>private user prompt</body></html>',
      'Upstream response: <html><body>internal trace</body></html>'
    ]) {
      const message = getSafeProviderErrorMessage({
        message: 'Bad Request',
        responseBody: JSON.stringify(payloadFor(privatePayload))
      })

      expect(message).toBe('Bad Request')
      expect(message).not.toMatch(/private user prompt|internal trace/)
    }
  })

  it('ignores an oversized provider payload before decoding it', () => {
    const message = getSafeProviderErrorMessage({
      message: 'Bad Request',
      responseBody: JSON.stringify({ detail: 'x'.repeat(1_000_000) })
    })

    expect(message).toBe('Bad Request')
  })

  it('ignores provider text nested beyond the supported decode depth', () => {
    let deeplyEncoded = 'Service temporarily unavailable'
    for (let depth = 0; depth < 8; depth += 1) deeplyEncoded = JSON.stringify(deeplyEncoded)

    expect(
      getSafeProviderErrorMessage({
        message: 'Bad Request',
        responseBody: JSON.stringify({ detail: deeplyEncoded })
      })
    ).toBe('Bad Request')
  })

  it.each(PROVIDER_TEXT_FIELDS)('keeps normal provider text in %s', (_field, payloadFor) => {
    expect(
      getSafeProviderErrorMessage({ responseBody: JSON.stringify(payloadFor('Service temporarily unavailable')) })
    ).toBe('Service temporarily unavailable')
  })

  it.each(['400 null', '429 null', 'API Error: 400 null (request id: 20251128abcdef)', 'API Error: 429 null'])(
    'rejects status-only SDK wrapper text: %s',
    (message) => {
      expect(getSafeProviderErrorMessage({ message })).toBe('')
    }
  )

  it.each([
    'Template variable {name} is required',
    'Input [0] must be a string',
    'Input indexes [0,1] must be unique',
    'Input indexes [ 0, 1 ] must be unique'
  ])('keeps ordinary provider text containing braces or brackets: %s', (providerMessage) => {
    expect(getSafeProviderErrorMessage({ responseBody: JSON.stringify({ error: { message: providerMessage } }) })).toBe(
      providerMessage
    )
  })

  it.each(PROVIDER_TEXT_FIELDS)('keeps JSON primitive payload text in %s', (_field, payloadFor) => {
    for (const value of ['"quoted provider message"', '400', 'true']) {
      expect(getSafeProviderErrorMessage({ responseBody: JSON.stringify(payloadFor(value)) })).toBe(value)
    }
  })

  it('preserves the terminal provider error inside a nested RetryError', () => {
    const terminalError = new APICallError({
      message: 'Forbidden',
      url: 'https://api.example.com/chat?token=url-secret',
      requestBodyValues: { prompt: 'private user prompt' },
      statusCode: 429,
      responseHeaders: { 'set-cookie': 'session=header-secret' },
      responseBody: JSON.stringify({ error: { message: 'provider concurrency limit reached' } }),
      data: { apiKey: 'data-secret' },
      isRetryable: true
    })
    const retryError = new RetryError({
      message: 'Nested retry failed',
      reason: 'maxRetriesExceeded',
      errors: [terminalError]
    })

    const serialized = serializeNestedProviderError(retryError)

    expect(serialized).toMatchObject({
      name: 'AI_RetryError',
      reason: 'maxRetriesExceeded',
      lastError: {
        name: 'AI_APICallError',
        message: 'provider concurrency limit reached',
        statusCode: 429,
        isRetryable: true
      }
    })
    expect(serialized).toHaveProperty('errors.0.message', 'provider concurrency limit reached')
    expect(JSON.stringify(serialized)).not.toMatch(/url-secret|private user prompt|header-secret|data-secret/)
  })

  it('keeps surrogate pairs intact when truncating provider error messages', () => {
    const message = `${'a'.repeat(499)}😀${'b'.repeat(100)}`
    const truncated = `${'a'.repeat(499)}…`

    expect(getSafeProviderErrorMessage({ message })).toBe(truncated)
    expect(extractProviderErrorFromValidationValue({ error: { message } })).toMatchObject({ message: truncated })
  })
})

describe('stripClaudeCodeRejectionPrefix', () => {
  it.each([
    ['API Error: Request rejected (429) · 套餐额度已耗尽。', '套餐额度已耗尽。'],
    ['API Error: 401 Authentication Fails', 'API Error: 401 Authentication Fails'],
    ['Provider said: API Error: Request rejected (429) · x', 'Provider said: API Error: Request rejected (429) · x']
  ])('turns %j into %j', (input, expected) => {
    expect(stripClaudeCodeRejectionPrefix(input)).toBe(expected)
  })
})

describe('stripClaudeCodeRejectionPrefix for proxy 413 errors', () => {
  it.each([
    'API Error: 400 ',
    'api error: 400 ',
    '400 ',
    'API Error: Request rejected (400) · ',
    'API Error: Request rejected (400) · 400 '
  ])('cleans the synthetic %j prefix for the exact proxy error', (prefix) => {
    expect(stripClaudeCodeRejectionPrefix(prefix + PROXY_413_ERROR_MESSAGE)).toBe(PROXY_413_ERROR_MESSAGE)
  })

  it.each([
    'API Error: 400 Bad request',
    '400 Bad request',
    `API Error: 400 ${PROXY_413_ERROR_MESSAGE} extra`,
    `API Error: 413 ${PROXY_413_ERROR_MESSAGE}`
  ])('keeps %j intact', (message) => {
    expect(stripClaudeCodeRejectionPrefix(message)).toBe(message)
  })
})

describe('parseClaudeCodeSyntheticRefusal', () => {
  it('parses CLI 0.3.311 refusal text with [1m] suffix and Message ID', () => {
    const text = [
      "API Error: cherryin:google/gemini-3.6-flash[1m] can't help with this. Start a new session to continue.",
      '',
      'Learn more: https://www.anthropic.com/legal/aup',
      '',
      'Message ID: msg_mock_30628'
    ].join('\n')
    expect(parseClaudeCodeSyntheticRefusal(text)).toEqual({
      rawModel: 'cherryin:google/gemini-3.6-flash',
      messageId: 'msg_mock_30628'
    })
  })

  it('parses CLI 0.3.355 refusal wording with safeguards banner and parenthetical AUP URL', () => {
    const text = [
      "API Error: cherryin:google/gemini-3.6-flash[1m]'s safeguards flagged this message (https://www.anthropic.com/legal/aup). This sometimes happens with safe, normal conversations. Claude Code can't respond to this message with cherryin:google/gemini-3.6-flash[1m].",
      '',
      'Try rephrasing the request in a new session or change your model.',
      '',
      'Request ID: req_30628'
    ].join('\n')
    expect(parseClaudeCodeSyntheticRefusal(text)).toEqual({
      rawModel: 'cherryin:google/gemini-3.6-flash',
      messageId: 'req_30628'
    })
  })

  it('parses CLI 0.3.355 "can\'t respond to your last message with" variant', () => {
    const text =
      "Claude Code can't respond to your last message with cherryin:google/gemini-3.6-flash[1m]. Safeguards sometimes flag harmless images (https://www.anthropic.com/legal/aup)."
    expect(parseClaudeCodeSyntheticRefusal(text)).toEqual({
      rawModel: 'cherryin:google/gemini-3.6-flash'
    })
  })

  it.each([
    'API Error: 400 Bad request',
    'API Error: 401 Authentication Fails',
    'API Error: Request rejected (429) · 套餐额度已耗尽。',
    `API Error: 400 ${PROXY_413_ERROR_MESSAGE}`
  ])('returns undefined for non-refusal error %j', (text) => {
    expect(parseClaudeCodeSyntheticRefusal(text)).toBeUndefined()
  })

  it('does not treat an HTTP 403 AUP policy ban as a synthetic refusal', () => {
    expect(
      parseClaudeCodeSyntheticRefusal(
        'API Error: 403 Account suspended for violating https://www.anthropic.com/legal/aup'
      )
    ).toBeUndefined()
  })

  it('strips Anthropic AUP links cleanly', () => {
    expect(
      stripAnthropicAupAttribution(
        'Refused (https://www.anthropic.com/legal/aup)\n\nLearn more: https://www.anthropic.com/legal/aup\n\nNext step.'
      )
    ).toBe('Refused\n\nNext step.')
  })
})

describe('structured provider error categories', () => {
  it.each([
    [{ responseBody: JSON.stringify({ error: { code: 'invalid_api_key' } }) }, 'auth'],
    [{ data: { detail: { error: { type: 'rate_limit_exceeded' } } } }, 'rate_limit'],
    [{ message: '400: {"code":"invalid_api_key"}' }, 'auth'],
    [{ data: { type: 'invalid_request_error' } }, undefined],
    [{}, undefined]
  ] as const)('redacts %j while retaining only recovery categories', (source, category) => {
    const error = serializeNestedProviderError(
      new APICallError({
        message: 'Invalid API key',
        url: 'https://provider.invalid',
        requestBodyValues: {},
        statusCode: 400,
        ...source
      })
    )
    expect(error).toMatchObject({ responseBody: null, data: null })
    if (category) expect(error).toHaveProperty('providerErrorCodeCategory', category)
    else expect(error).not.toHaveProperty('providerErrorCodeCategory')
  })
})

describe('Chinese quota serialization (#23588)', () => {
  it('extracts Chinese exhaustion from a real API error without retaining private diagnostics', () => {
    const error = new APICallError({
      message: 'Forbidden',
      url: 'https://api.example.com/chat?token=url-secret',
      requestBodyValues: { prompt: 'private user prompt' },
      statusCode: 403,
      responseHeaders: { 'set-cookie': 'session=header-secret' },
      responseBody: JSON.stringify({ error: { type: 'new_api_error', message: '用户额度不足, 剩余额度: ＄0.000000' } }),
      data: { apiKey: 'data-secret' },
      isRetryable: false
    })

    const serialized = serializeNestedProviderError(error)

    expect(serialized).toMatchObject({
      name: 'AI_APICallError',
      message: '用户额度不足, 剩余额度: ＄0.000000',
      providerErrorCategory: 'quota',
      statusCode: 403,
      stack: null,
      url: '',
      requestBodyValues: null,
      responseHeaders: null,
      responseBody: null,
      data: null
    })
    expect(JSON.stringify(serialized)).not.toMatch(
      /url-secret|private user prompt|header-secret|data-secret|new_api_error/
    )
  })
})

describe('Groq service-tier serialization', () => {
  it('freshly classifies actual API and retry errors as permission', () => {
    const body =
      'service_tier auto is not available for this org. You can check your plan at https://console.groq.com/settings/billing/plans, and upgrade to access the required service tier.'
    const error = new APICallError({
      message: 'Bad Request',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({ error: { message: body } }),
      isRetryable: false
    })
    expect.soft(serializeNestedProviderError(error)).toMatchObject({
      message: body,
      statusCode: 400,
      providerErrorCategory: 'permission'
    })
    const retry = new RetryError({ message: 'Failed after 1 attempt', reason: 'maxRetriesExceeded', errors: [error] })
    expect(serializeNestedProviderError(retry)).toMatchObject({
      lastError: { message: body, statusCode: 400, providerErrorCategory: 'permission' },
      errors: [{ message: body, statusCode: 400, providerErrorCategory: 'permission' }]
    })
  })
})

describe('provider moderation rejection', () => {
  it.each([
    'This conversation was blocked by an upstream moderation rule. Start a new conversation and retry.',
    '当前会话被上游审核规则拦截，请开启新会话后重试。'
  ])('preserves the provider recovery instructions for %s', (message) => {
    const error = new APICallError({
      message: 'Response stream interrupted',
      url: 'https://example.invalid',
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({ error: { type: 'server_error', code: 'bad_request', message } })
    })
    const serialized = serializeNestedProviderError(error) as SerializedError

    expect(toExecutionFailure(serialized)).toMatchObject({
      message,
      retryable: false,
      failure: { reasonCode: 'content_filter', context: { statusCode: 400 } }
    })
  })
})

describe('nested Gateway failures', () => {
  it('keeps only safe HTTP diagnostics from a real Gateway error nested in RetryError', () => {
    const error = new GatewayInternalServerError({ message: '', statusCode: 504, cause: new Error('private prompt') })
    const retry = new RetryError({ message: 'Failed after retries', reason: 'maxRetriesExceeded', errors: [error] })
    const result = serializeNestedProviderError(retry)
    expect(result).toMatchObject({
      lastError: { name: 'GatewayInternalServerError', statusCode: 504, isRetryable: true, stack: null, cause: null }
    })
    expect(JSON.stringify(result)).not.toContain('private prompt')
    expect(result).not.toHaveProperty('lastError.generationId')
  })
})

describe('SenseNova security rejection', () => {
  const providerMessage = 'Inappropriate input/output rejected for security reasons'
  const recordedBody = JSON.stringify({
    error: {
      message: providerMessage,
      type: 'invalid_request_error',
      code: '18'
    }
  })

  it('serializes the recorded 400 payload as content and maps execution failure to content_filter', () => {
    const error = new APICallError({
      message: 'Bad Request',
      url: 'https://api.sensenova.example/v1/chat/completions',
      requestBodyValues: {},
      statusCode: 400,
      responseBody: recordedBody,
      isRetryable: false
    })
    const serialized = serializeNestedProviderError(error)
    expect(serialized).toMatchObject({
      message: providerMessage,
      statusCode: 400,
      providerErrorCategory: 'content'
    })
    const failure = toExecutionFailure(serialized as SerializedError, 'sensenova::model')
    expect(failure).toMatchObject({
      retryable: false,
      failure: { reasonCode: 'content_filter', context: { statusCode: 400 } }
    })
  })

  it('keeps an invalid-parameter 400 with code 18 as bad_request', () => {
    const invalidParameter = 'Invalid parameter'
    const error = new APICallError({
      message: 'Bad Request',
      url: 'https://api.sensenova.example/v1/chat/completions',
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({
        error: { message: invalidParameter, type: 'invalid_request_error', code: '18' }
      }),
      isRetryable: false
    })
    const serialized = serializeNestedProviderError(error)
    expect(serialized).toMatchObject({
      message: invalidParameter,
      statusCode: 400,
      providerErrorCategory: 'bad_request'
    })
  })

  it('keeps an HTTP 400 parameter error quoting the SenseNova refusal sentence as bad_request (#28022)', () => {
    const diagnostic = `Invalid value for 'response_format': "${providerMessage}"`
    const error = new APICallError({
      message: 'Bad Request',
      url: 'https://api.example.invalid/v1/chat/completions',
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({
        error: {
          message: diagnostic,
          type: 'invalid_request_error',
          param: 'response_format',
          code: 'invalid_value'
        }
      }),
      isRetryable: false
    })

    const serialized = serializeNestedProviderError(error)
    expect(serialized).toMatchObject({
      message: diagnostic,
      statusCode: 400,
      providerErrorCategory: 'bad_request'
    })
    const failure = toExecutionFailure(serialized as SerializedError, 'openai-compatible::model')
    expect(failure.failure?.reasonCode).not.toBe('content_filter')
  })
})

describe('prompt usage-policy rejection', () => {
  const providerMessage =
    'Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt: https://example.invalid/policy'

  it('maps a status-less Work runtime prompt-policy rejection to content_filter', () => {
    const failure = toExecutionFailure(
      {
        name: 'Error',
        message: providerMessage,
        stack: null
      },
      'custom-provider::gpt-6.3-astra'
    )
    expect(failure).toMatchObject({
      retryable: false,
      failure: { reasonCode: 'content_filter' }
    })
  })

  it('serializes a 400 payload with prompt usage-policy rejection as content', () => {
    const error = new APICallError({
      message: 'Bad Request',
      url: 'https://api.example.invalid/v1/chat/completions',
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({
        error: { message: providerMessage, type: 'invalid_request_error' }
      }),
      isRetryable: false
    })
    const serialized = serializeNestedProviderError(error)
    expect(serialized).toMatchObject({
      message: providerMessage,
      statusCode: 400,
      providerErrorCategory: 'content'
    })
    const failure = toExecutionFailure(serialized as SerializedError, 'custom-provider::model')
    expect(failure).toMatchObject({
      retryable: false,
      failure: { reasonCode: 'content_filter', context: { statusCode: 400 } }
    })
  })

  it('keeps an ordinary request-validation error and a quoted echo as bad_request', () => {
    const validationDiagnostic = 'Invalid prompt: prompt must be a non-empty string'
    const validationSerialized = serializeNestedProviderError(
      new APICallError({
        message: 'Bad Request',
        url: 'https://api.example.invalid/v1/chat/completions',
        requestBodyValues: {},
        statusCode: 400,
        responseBody: JSON.stringify({
          error: { message: validationDiagnostic, type: 'invalid_request_error' }
        }),
        isRetryable: false
      })
    )
    expect(validationSerialized).toMatchObject({
      message: validationDiagnostic,
      statusCode: 400,
      providerErrorCategory: 'bad_request'
    })

    const quotedDiagnostic =
      'Invalid value for \'prompt\': "your prompt was flagged as potentially violating our usage policy"'
    const quotedSerialized = serializeNestedProviderError(
      new APICallError({
        message: 'Bad Request',
        url: 'https://api.example.invalid/v1/chat/completions',
        requestBodyValues: {},
        statusCode: 400,
        responseBody: JSON.stringify({
          error: {
            message: quotedDiagnostic,
            type: 'invalid_request_error',
            param: 'prompt',
            code: 'invalid_value'
          }
        }),
        isRetryable: false
      })
    )
    expect(quotedSerialized).toMatchObject({
      message: quotedDiagnostic,
      statusCode: 400,
      providerErrorCategory: 'bad_request'
    })
    const quotedFailure = toExecutionFailure(quotedSerialized as SerializedError, 'custom-provider::model')
    expect(quotedFailure.failure?.reasonCode).not.toBe('content_filter')
  })
})

// These cases catch payload echoes and false diagnoses before evidence is discarded.
describe('response processing diagnostics', () => {
  const sentinel = 'SENTINEL_PAYLOAD_9f3'
  const empty = 'Invalid response: empty response body. Retry or switch model.'
  const json = 'Invalid JSON data. Retry or check the provider endpoint and model.'
  const validation = 'Type validation failed: unexpected data structure. Check the provider endpoint and model.'
  const terminated = 'Invalid response: response processing terminated. Retry the turn.'
  const generic =
    'Invalid response: the provider response could not be processed. Retry or check the provider endpoint and model.'
  const jsonError = () => new JSONParseError({ text: sentinel, cause: new Error(sentinel) })
  const validationError = () => new TypeValidationError({ value: { private: sentinel }, cause: new Error(sentinel) })
  const wrapper = (options: Partial<ConstructorParameters<typeof APICallError>[0]> = {}) =>
    new APICallError({
      message: 'Failed to process successful response',
      url: `https://example.invalid/${sentinel}`,
      requestBodyValues: { prompt: sentinel },
      statusCode: 200,
      ...options
    })

  describe('DashScope moderation errors', () => {
    const sentence = 'Input text data may contain inappropriate content.'
    const code = 'data_inspection_failed'
    const body = JSON.stringify({
      error: { code, param: null, message: sentence, type: code },
      id: 'chatcmpl-<redacted>'
    })
    const frame = `data: ${body}`
    const workError = `400: ${JSON.stringify({ message: frame, error: { message: frame, type: 'invalid_request_error', code: 'bad_request' } })}`

    it.each(['\r\n\r\ndata: [DONE]\r\n\r\n', '\r\ndata: [DONE]', '\n\ndata:[DONE]', '\r data: [DONE]  '])(
      'preserves the moderation reason through serialization and execution failure with %j',
      (suffix) => {
        const data = { error: { message: frame + suffix, type: 'invalid_request_error', code: 'bad_request' } }
        const error = wrapper({ message: 'Bad Request', statusCode: 400, responseBody: JSON.stringify(data), data })
        const serialized = serializeNestedProviderError(error) as SerializedError

        expect(serialized).toMatchObject({
          providerErrorCategory: 'content',
          message: sentence,
          responseBody: null,
          data: null
        })
        expect(toExecutionFailure(serialized, 'dashscope::qwen')).toMatchObject({
          message: sentence,
          failure: { reasonCode: 'content_filter' }
        })
      }
    )

    it('recognizes a moderation frame carried only by the SDK message', () => {
      const message = `data: ${JSON.stringify({ error: { type: code, message: 'Request declined.' } })}\r\n\r\ndata: [DONE]`
      expect(serializeNestedProviderError(wrapper({ message, statusCode: 400 }))).toMatchObject({
        providerErrorCategory: 'content',
        message: 'Request declined.'
      })
    })

    it('extracts the provider explanation from the Work envelope', () => {
      expect(getSafeProviderErrorMessage({ message: workError })).toBe(sentence)
    })

    it.each([
      [body, sentence, 'content'],
      [frame, sentence, 'content'],
      [
        `data: ${JSON.stringify({ error: { type: code, message: 'Request declined.' } })}`,
        'Request declined.',
        'content'
      ],
      ['{"error":{"message":"Invalid parameter"}}', 'Invalid parameter', 'bad_request'],
      ['data: {"error":{"message":"Invalid parameter: timeout"}}\r\n\r\ndata: [DONE]', 'Bad Request', 'bad_request'],
      [
        `data: ${JSON.stringify({
          error: { code: 'invalid_parameter', message: 'Invalid parameter: timeout' },
          previousAttempt: { code }
        })}\r\n\r\ndata: [DONE]`,
        'Bad Request',
        'bad_request'
      ],
      [
        `data: ${JSON.stringify({
          error: { code: 'invalid_parameter', message: 'Invalid parameter: timeout' },
          previousAttempt: { message: sentence }
        })}`,
        'Bad Request',
        'bad_request'
      ],
      ['data: {"error":{"message":"Invalid parameter: timeout"}}', 'Bad Request', 'bad_request']
    ])('preserves the diagnosis and safe message for %s', (responseBody, message, providerErrorCategory) => {
      const error = wrapper({ message: 'Bad Request', statusCode: 400, responseBody })
      expect(serializeNestedProviderError(error)).toMatchObject({
        message,
        providerErrorCategory,
        statusCode: 400,
        responseBody: null,
        data: null,
        requestBodyValues: null
      })
    })

    it.each([
      'data: {"error":{"code":"data_inspection_failed",',
      'data: {"error":{"code":"data_inspection_failed",\r\n\r\ndata: [DONE]',
      'data: {"prompt":"private"}\r\n\r\ndata: [DONE]',
      `${frame} data: [DONE]`,
      `${frame}\r\n\r\ndata: [DONE]\r\n\r\ndata: {"prompt":"private"}`,
      'data: {"prompt":"private"}',
      `data: ${JSON.stringify({ error: { code, message: JSON.stringify({ prompt: 'private' }) } })}`
    ])('does not expose malformed or private frames for %s', (responseBody) => {
      expect(getSafeProviderErrorMessage({ responseBody })).toBe('')
    })

    it('redacts credentials in framed explanations', () => {
      const responseBody = `data: ${JSON.stringify({ error: { message: sentence + ' Authorization: Bearer secret-token' } })}`
      const text = getSafeProviderErrorMessage({ responseBody })
      expect(text).toContain(sentence)
      expect(text).not.toContain('secret-token')
    })

    it('keeps HTTP 400 invalid_parameter echoing DashScope moderation wording as bad_request (#28032)', () => {
      const diagnostic = `Invalid value for 'response_format': "${sentence}"`
      const error = wrapper({
        message: 'Bad Request',
        statusCode: 400,
        responseBody: JSON.stringify({
          error: {
            message: diagnostic,
            type: 'invalid_request_error',
            param: 'response_format',
            code: 'invalid_parameter'
          }
        })
      })

      expect(serializeNestedProviderError(error)).toMatchObject({
        message: diagnostic,
        providerErrorCategory: 'bad_request',
        statusCode: 400
      })
    })

    it('ignores data-framed invalid_parameter echoing DashScope moderation wording', () => {
      const frameInvalidParam = `data: ${JSON.stringify({
        error: {
          code: 'invalid_parameter',
          message: `Invalid value for 'response_format': "${sentence}"`
        }
      })}`

      expect(getSafeProviderErrorMessage({ responseBody: frameInvalidParam })).toBe('')
      expect(
        serializeNestedProviderError(
          wrapper({ message: 'Bad Request', statusCode: 400, responseBody: frameInvalidParam })
        )
      ).toMatchObject({
        message: 'Bad Request',
        providerErrorCategory: 'bad_request',
        statusCode: 400
      })
    })

    it.each([
      [
        'invalid_parameter with quoted SAFETY finishReason',
        { error: { code: 'invalid_parameter', message: 'Generation stopped: finishReason="SAFETY"' } },
        'Generation stopped: finishReason="SAFETY"'
      ],
      [
        'invalid_parameter with temperature diagnostic preceding quoted SAFETY finishReason',
        {
          error: {
            code: 'invalid_parameter',
            message: 'Invalid value for \'temperature\': -1; Generation stopped: finishReason="SAFETY"'
          }
        },
        'Invalid value for \'temperature\': -1; Generation stopped: finishReason="SAFETY"'
      ],
      [
        'invalid_parameter with parameter diagnostic preceding quoted policy name',
        {
          error: {
            code: 'invalid_parameter',
            message: 'Invalid value for \'response_format\': "foo"; Your request was blocked by our "safety system".'
          }
        },
        'Invalid value for \'response_format\': "foo"; Your request was blocked by our "safety system".'
      ],
      [
        'plain prose with quoted policy name',
        { error: { message: 'Your request was blocked by our "safety system".' } },
        'Your request was blocked by our "safety system".'
      ]
    ] as const)('preserves genuine moderation evidence for %s', (_label, payload, expectedMessage) => {
      const error = wrapper({ message: 'Bad Request', statusCode: 400, responseBody: JSON.stringify(payload) })
      const serialized = serializeNestedProviderError(error) as SerializedError

      expect(serialized).toMatchObject({
        message: expectedMessage,
        providerErrorCategory: 'content',
        statusCode: 400
      })
      expect(toExecutionFailure(serialized, 'google::gemini')).toMatchObject({
        message: expectedMessage,
        failure: { reasonCode: 'content_filter' }
      })
    })

    it('rejects SSE validation frames with embedded multiline data_inspection_failed in message', () => {
      const frameWithEmbeddedCode = `data: ${JSON.stringify({
        error: {
          code: 'invalid_parameter',
          message: 'Invalid parameter: response_format\nReceived:\ndata_inspection_failed'
        }
      })}`

      expect(getSafeProviderErrorMessage({ responseBody: frameWithEmbeddedCode })).toBe('')
      const serialized = serializeNestedProviderError(
        wrapper({ message: 'Bad Request', statusCode: 400, responseBody: frameWithEmbeddedCode })
      ) as SerializedError
      expect(serialized).toMatchObject({
        message: 'Bad Request',
        providerErrorCategory: 'bad_request',
        statusCode: 400
      })
      expect(toExecutionFailure(serialized, 'dashscope::qwen')).toMatchObject({
        message: 'Bad Request',
        failure: { reasonCode: 'unknown' }
      })
    })

    it('keeps non-SSE JSON validation responses with embedded multiline data_inspection_failed as bad_request', () => {
      const diagnostic = 'Invalid parameter: response_format\nReceived:\ndata_inspection_failed'
      const responseBody = JSON.stringify({
        error: {
          code: 'invalid_parameter',
          message: diagnostic
        }
      })

      const serialized = serializeNestedProviderError(
        wrapper({ message: 'Bad Request', statusCode: 400, responseBody })
      ) as SerializedError
      expect(serialized).toMatchObject({
        message: diagnostic,
        providerErrorCategory: 'bad_request',
        statusCode: 400
      })
      expect(toExecutionFailure(serialized, 'dashscope::qwen')).toMatchObject({
        message: diagnostic,
        failure: { reasonCode: 'unknown' }
      })
    })

    it('keeps invalid_parameter with next-line quoted moderation echo as bad_request', () => {
      const diagnostic =
        'Invalid value for \'response_format\':\n"Inappropriate input/output rejected for security reasons"'
      const responseBody = JSON.stringify({
        error: {
          code: 'invalid_parameter',
          message: diagnostic
        }
      })

      const serialized = serializeNestedProviderError(
        wrapper({ message: 'Bad Request', statusCode: 400, responseBody })
      ) as SerializedError
      expect(serialized).toMatchObject({
        message: diagnostic,
        providerErrorCategory: 'bad_request',
        statusCode: 400
      })
    })

    it('preserves content classification for standalone data_inspection_failed accompanied by generic bad_request code', () => {
      const diagnostic = 'Request declined.\ndata_inspection_failed'
      const responseBody = JSON.stringify({
        error: {
          code: 'bad_request',
          message: diagnostic
        }
      })

      const serialized = serializeNestedProviderError(
        wrapper({ message: 'Bad Request', statusCode: 400, responseBody })
      ) as SerializedError
      expect(serialized).toMatchObject({
        message: diagnostic,
        providerErrorCategory: 'content',
        statusCode: 400
      })
    })
  })

  it.each([
    ['empty SDK body', () => wrapper({ cause: new EmptyResponseBodyError({ message: sentinel }) }), empty],
    [
      'empty JSON handler body',
      () => wrapper({ message: 'Invalid JSON response', responseBody: '', cause: jsonError() }),
      empty
    ],
    [
      'whitespace JSON body',
      () => wrapper({ message: 'Invalid JSON response', responseBody: ' ', cause: jsonError() }),
      json
    ],
    ['absent JSON body', () => wrapper({ message: 'Invalid JSON response', cause: jsonError() }), json],
    ['JSON cause', () => wrapper({ cause: jsonError() }), json],
    ['validation cause', () => wrapper({ cause: validationError() }), validation],
    ['terminated reader', () => wrapper({ cause: new TypeError('terminated') }), terminated],
    ['unknown cause', () => wrapper({ cause: new Error(sentinel) }), generic],
    ['no cause', () => wrapper(), generic],
    ['spoofed SDK name', () => wrapper({ cause: { name: 'AI_JSONParseError', text: sentinel } }), generic],
    ['spoofed constructor', () => wrapper({ cause: { constructor: JSONParseError, message: sentinel } }), generic],
    ['spoofed TypeError', () => wrapper({ cause: { name: 'TypeError', message: 'terminated' } }), generic],
    ['different TypeError', () => wrapper({ cause: new TypeError(sentinel) }), generic],
    ['direct JSON error', jsonError, json],
    ['direct validation error', validationError, validation],
    ['direct empty body error', () => new EmptyResponseBodyError({ message: sentinel }), empty]
  ])('%s selects a fixed payload-free description', (_label, error, message) => {
    const serialized = serializeNestedProviderError(error())
    expect(serialized).toMatchObject({ message, providerErrorCategory: 'parse', stack: null, cause: null })
    expect(serialized).not.toHaveProperty('text')
    expect(serialized).not.toHaveProperty('value')
    expect(serialized).not.toHaveProperty('issues')
    expect(JSON.stringify(serialized)).not.toContain(sentinel)
  })

  it.each([undefined, null])('does not treat %s body as empty without evidence', (body) => {
    const error = wrapper({ message: 'Invalid JSON response' })
    Object.assign(error, { responseBody: body })
    expect(serializeNestedProviderError(error)).toMatchObject({ message: generic })
  })

  it('requires SDK identity, successful status and recognised outer wording', () => {
    for (const error of [
      wrapper({ statusCode: 400, cause: jsonError() }),
      wrapper({ statusCode: 300, cause: jsonError() }),
      wrapper({ statusCode: 199, cause: jsonError() }),
      wrapper({ statusCode: Number.NaN, cause: jsonError() }),
      wrapper({ message: 'Some other error', cause: jsonError() }),
      Object.assign(new Error('Failed to process successful response'), { statusCode: 200, cause: jsonError() })
    ])
      expect(serializeNestedProviderError(error)).not.toHaveProperty('message', json)
    for (const statusCode of [200, 201, 299]) {
      expect(serializeNestedProviderError(wrapper({ statusCode, cause: jsonError() }))).toMatchObject({
        message: json,
        statusCode,
        isRetryable: false
      })
    }
  })

  it.each([
    ['auth', { error: { type: 'invalid_api_key' } }],
    ['region', { error: { type: 'unsupported_country' } }],
    ['quota', { error: { type: 'insufficient_quota' } }],
    ['content', { error: { type: 'content_filter' } }],
    ['stream', { error: { type: 'ECONNRESET' } }],
    ['proxy', { error: { message: 'proxy connection failed' } }],
    ['network', { error: { message: 'ENOTFOUND' } }],
    ['server', { error: { message: 'service unavailable' } }]
  ])('retains %s evidence when replacing the wrapper message', (category, data) => {
    expect(serializeNestedProviderError(wrapper({ data, cause: jsonError() }))).toMatchObject({
      message: json,
      providerErrorCategory: category
    })
  })

  it('recognises only bounded Anthropic parser records and preserves server precedence', () => {
    const record = JSON.stringify({ name: 'AI_JSONParseError', text: sentinel, message: sentinel })
    let encoded = record
    for (let i = 0; i < 4; i++) encoded = JSON.stringify(encoded)
    for (const responseBody of [record, JSON.stringify(record), JSON.stringify(JSON.stringify(record))]) {
      expect(serializeNestedProviderError(wrapper({ statusCode: 500, responseBody }))).toMatchObject({
        message: json,
        providerErrorCategory: 'server'
      })
    }
    for (const responseBody of [record + ' '.repeat(16_384), encoded, JSON.stringify({ name: 'AI_JSONParseError' })]) {
      expect(serializeNestedProviderError(wrapper({ statusCode: 500, responseBody }))).not.toHaveProperty(
        'message',
        json
      )
    }
    expect(serializeNestedProviderError(wrapper({ responseBody: record }))).toHaveProperty('message', generic)
  })

  it('keeps the exact message input, output and decode bounds', () => {
    expect(getSafeProviderErrorMessage({ message: 'x'.repeat(16_385) })).toBe('')
    expect(getSafeProviderErrorMessage({ message: 'x'.repeat(16_384) })).toBe('x'.repeat(500) + '…')
    let body = JSON.stringify({ error: { message: 'Useful detail' } })
    for (let i = 0; i < 3; i++) {
      expect(getSafeProviderErrorMessage({ responseBody: body })).toBe('Useful detail')
      body = JSON.stringify(body)
    }
    expect(getSafeProviderErrorMessage({ responseBody: body })).toBe('')
    for (const message of ['null', 'undefined', '[object Object]', '{}', '[]']) {
      expect(getSafeProviderErrorMessage({ message })).toBe('')
    }
    expect(getSafeProviderErrorMessage({ message: 'Authorization: Bearer secret-token' })).not.toContain('secret-token')
  })

  it('bounds nested retry errors to five levels even with cycles', () => {
    const cycle = new RetryError({
      message: 'Retry failed',
      reason: 'maxRetriesExceeded',
      errors: [wrapper({ cause: jsonError() })]
    })
    Object.assign(cycle, { lastError: cycle, errors: [cycle] })
    let serialized = serializeNestedProviderError(cycle) as SerializedError
    for (let depth = 0; depth < 4; depth++) serialized = serialized.lastError as SerializedError
    expect(serialized.lastError).toBeNull()
    expect(serialized.errors).toEqual([null])
    expect(JSON.stringify(serializeNestedProviderError(cycle))).not.toContain(sentinel)
    const causeCycle = wrapper()
    Object.assign(causeCycle, { cause: causeCycle })
    expect(serializeNestedProviderError(causeCycle)).toHaveProperty('message', generic)
  })

  it('does not inspect diagnostic causes beyond the serialization depth budget', () => {
    let error: Error = wrapper({ cause: jsonError() })
    for (let depth = 0; depth < 4; depth++) {
      error = new RetryError({ message: 'Retry failed', reason: 'maxRetriesExceeded', errors: [error] })
    }
    let serialized = serializeNestedProviderError(error) as SerializedError
    for (let depth = 0; depth < 4; depth++) serialized = serialized.lastError as SerializedError
    expect(serialized).toMatchObject({ message: generic, cause: null })
  })
})

describe('interrupted response transport', () => {
  it.each(['INCOMPLETE_CHUNKED_ENCODING', 'CONNECTION_CLOSED', 'CONNECTION_RESET', 'EMPTY_RESPONSE'])(
    'preserves net::ERR_%s as a network failure without exposing provider payloads',
    (code) => {
      const error = new APICallError({
        message: 'Failed to process successful response',
        statusCode: 200,
        url: 'https://provider.invalid/private',
        requestBodyValues: { prompt: 'PRIVATE_PAYLOAD' },
        cause: new Error(`net::ERR_${code}`)
      })
      const result = serializeNestedProviderError(error)
      expect(result).toMatchObject({
        providerErrorCategory: 'network',
        message: 'Connection interrupted while receiving the response. Retry the turn.',
        cause: null
      })
      expect(JSON.stringify(result)).not.toContain('PRIVATE_PAYLOAD')
    }
  )

  it('recognizes an Undici socket closure inside a terminated body reader', () => {
    const cause = new TypeError('terminated', {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
    })
    const result = serializeNestedProviderError(
      new APICallError({
        message: 'Failed to process successful response',
        statusCode: 200,
        url: 'https://provider.invalid',
        requestBodyValues: {},
        cause
      })
    )
    expect(result).toMatchObject({ providerErrorCategory: 'network' })
  })
})

describe('status-prefixed provider JSON messages (#25526)', () => {
  it.each([
    'API Error: 400 {"code":"11-128","message":"Illegal API invocation from an unapproved channel"}',
    'API Error: 400 {"code":"11-128","message":"Illegal API invocation from an unapproved channel","type":"error","error":{"code":"11-128","type":"invalid_request_error","message":"Illegal API invocation from an unapproved channel"}}',
    '400: {"code":"11-128","message":"Illegal API invocation from an unapproved channel"}'
  ])('extracts the upstream message from %s', (message) => {
    expect(getSafeProviderErrorMessage({ message })).toBe('Illegal API invocation from an unapproved channel')
  })

  it('keeps plain status-prefixed text intact and drops container-only payloads without leaking fields', () => {
    expect(getSafeProviderErrorMessage({ message: 'API Error: 400 Provider returned error' })).toBe(
      'API Error: 400 Provider returned error'
    )
    expect(
      getSafeProviderErrorMessage({
        message: 'API Error: 400 {"prompt":"private user prompt","trace":"internal trace"}'
      })
    ).toBe('')
    expect(
      getSafeProviderErrorMessage({
        message: 'API Error: 400 {"error":{"message":"{\\"prompt\\":\\"private\\"}"}}'
      })
    ).toBe('')
  })
})

describe('compaction summarization 400 issues diagnostics (#26256)', () => {
  const issues = [{ code: 'custom', message: 'String must not contain null bytes', path: ['messages', 1, 'content'] }]
  const error = { type: 'invalid_request_error' }

  it.each([
    ['Compaction failed: Summarization failed: 400', { error: { ...error, issues } }],
    [
      'Compaction failed: Summarization failed: 400:',
      { error: { ...error, message: 'Bad Request', code: 'bad_request', issues } }
    ],
    ['Summarization failed: 400:', { error: { ...error, message: 'Bad Request', issues } }],
    ['Compaction failed: Summarization failed: 400', { error, issues }]
  ])('extracts the field and reason from %s %j', (prefix, payload) => {
    const message = prefix + ' ' + JSON.stringify(payload)
    expect(getSafeProviderErrorMessage({ message })).toBe('messages.1.content: String must not contain null bytes')
  })

  it('redacts secrets in issue messages and across the joined path and message', () => {
    const message = (path: string[], issueMessage: string) =>
      'Compaction failed: Summarization failed: 400: ' +
      JSON.stringify({
        error: { ...error, message: 'Bad Request', issues: [{ code: 'custom', path, message: issueMessage }] }
      })
    const joined = getSafeProviderErrorMessage({ message: message(['api_key'], 'PRIVATE_SENTINEL') })
    expect(joined).toBe('api_key: "<redacted>"')
    expect(joined).not.toContain('PRIVATE_SENTINEL')
    const bearer = getSafeProviderErrorMessage({ message: message(['messages'], 'Invalid Bearer secret-token') })
    expect(bearer).toContain('<redacted>')
    expect(bearer).not.toContain('secret-token')

    const container = getSafeProviderErrorMessage({
      message:
        'Compaction failed: Summarization failed: 400: ' +
        JSON.stringify({ error: { ...error, issues: [{ message: '{"prompt":"private"}' }] } })
    })
    expect(container).toBe('')
    expect(container).not.toContain('private')
    const plainText = 'Compaction failed: Summarization failed: 400 Bad Request'
    expect(getSafeProviderErrorMessage({ message: plainText })).toBe(plainText)
  })
})

describe('TypeValidationError carrying a provider error object (#27974)', () => {
  const timeoutText =
    'We were unable to start processing your request within the 900-second timeout limit. Please try again later.'

  it('unwraps the provider error message and classifies completed-HTTP timeout text as server, not network or parse', () => {
    const error = new TypeValidationError({
      value: { error: { message: timeoutText } },
      cause: new Error('Invalid discriminator value')
    })
    expect(serializeNestedProviderError(error)).toMatchObject({
      name: 'AI_TypeValidationError',
      message: timeoutText,
      providerErrorCategory: 'server',
      stack: null,
      cause: null
    })
  })

  it('preserves specific provider error categories (e.g. rate_limit) and redacts labeled and bare secrets', () => {
    const bareKey = 'sk-proj-secretvalue1234567890123'
    const rateLimited = new TypeValidationError({
      value: {
        error: {
          type: 'rate_limit_error',
          status: 429,
          message: `Rate limit exceeded for Bearer secret-token and ${bareKey}`
        }
      },
      cause: new Error('Invalid discriminator value')
    })
    const serialized = serializeNestedProviderError(rateLimited) as Record<string, unknown>
    expect(serialized).toMatchObject({
      statusCode: 429,
      providerErrorCategory: 'rate_limit'
    })
    expect(String(serialized.message)).toContain('<redacted>')
    expect(String(serialized.message)).not.toContain('secret-token')
    expect(String(serialized.message)).not.toContain(bareKey)
  })

  it('classifies using the full pre-truncation message so long context-overflow errors stay context_length', () => {
    const longOverflow = `${'a'.repeat(550)} context_length_exceeded`
    const error = new TypeValidationError({
      value: { error: { status: 400, message: longOverflow } },
      cause: new Error('Invalid discriminator value')
    })
    const serialized = serializeNestedProviderError(error) as Record<string, unknown>
    expect(serialized).toMatchObject({
      statusCode: 400,
      providerErrorCategory: 'context_length'
    })
    expect(String(serialized.message).length).toBeLessThanOrEqual(501)
  })

  it('keeps non-error TypeValidationError payloads redacted behind the generic structure diagnostic', () => {
    const error = new TypeValidationError({
      value: { content: 'PRIVATE_MODEL_OUTPUT' },
      cause: new Error('Invalid structure')
    })
    const serialized = serializeNestedProviderError(error) as Record<string, unknown>
    expect(serialized).toMatchObject({
      message: 'Type validation failed: unexpected data structure. Check the provider endpoint and model.',
      providerErrorCategory: 'parse'
    })
    expect(JSON.stringify(serialized)).not.toContain('PRIVATE_MODEL_OUTPUT')
  })

  it.each([
    {
      label: 'standalone data_inspection_failed line under invalid_parameter',
      payload: {
        error: {
          code: 'invalid_parameter',
          type: 'invalid_request_error',
          status: 400,
          message: 'Invalid parameter: response_format\nReceived:\ndata_inspection_failed'
        }
      }
    },
    {
      label: 'quoted security rejection under invalid_parameter',
      payload: {
        error: {
          code: 'invalid_parameter',
          type: 'invalid_request_error',
          status: 400,
          message: 'response_format: "Inappropriate input/output rejected for security reasons"'
        }
      }
    },
    {
      label: 'quoted moderation phrase under invalid_value',
      payload: {
        error: {
          code: 'invalid_value',
          status: 400,
          message: 'Received: "Input text data may contain inappropriate content."'
        }
      }
    },
    {
      label: 'quoted safety token under invalid_parameter',
      payload: {
        error: {
          code: 'invalid_parameter',
          status: 400,
          message: 'response_format: "safety"'
        }
      }
    }
  ])('passes structured codes separately so $label stays bad_request', ({ payload }) => {
    expect(extractProviderErrorFromValidationValue(payload)).toMatchObject({
      status: 400,
      category: 'bad_request'
    })

    const error = new TypeValidationError({
      value: payload,
      cause: new Error('Invalid discriminator value')
    })
    expect(serializeNestedProviderError(error)).toMatchObject({
      statusCode: 400,
      providerErrorCategory: 'bad_request'
    })
  })

  it('keeps genuine structured moderation codes classified as content', () => {
    const payload = {
      error: {
        code: 'data_inspection_failed',
        type: 'invalid_request_error',
        status: 400,
        message: 'Input data may contain inappropriate content.'
      }
    }
    expect(extractProviderErrorFromValidationValue(payload)).toMatchObject({
      status: 400,
      category: 'content'
    })

    const error = new TypeValidationError({
      value: payload,
      cause: new Error('Invalid discriminator value')
    })
    expect(serializeNestedProviderError(error)).toMatchObject({
      statusCode: 400,
      providerErrorCategory: 'content'
    })
  })

  it('unwraps flat { code, message } provider error payloads without an outer error wrapper (#20940)', () => {
    const payload = {
      code: 'InvalidParameter',
      message: "Invalid 'id': message id must be a string starting with 'msg_'",
      request_id: 'req-123'
    }
    expect(extractProviderErrorFromValidationValue(payload)).toMatchObject({
      code: 'InvalidParameter',
      message: "Invalid 'id': message id must be a string starting with 'msg_'"
    })

    // Non-error Responses event envelopes must not be mistaken for flat error payloads.
    expect(
      extractProviderErrorFromValidationValue({
        type: 'response.output_text.delta',
        code: 'noop',
        message: 'not an error'
      })
    ).toBeUndefined()
  })
})

describe('serializeNestedProviderError for HTTP 403', () => {
  const html = '<!DOCTYPE html><html><body><h1>403 Forbidden</h1></body></html>'
  const serialize = (responseBody: string, requestBodyValues: unknown = {}) =>
    serializeNestedProviderError(
      new APICallError({
        message: 'Forbidden',
        url: 'https://private.invalid',
        requestBodyValues,
        statusCode: 403,
        responseBody
      })
    )

  it('names the gateway for an HTML page and the size only when the request was large', () => {
    expect(serialize(html)).toMatchObject({
      statusCode: 403,
      message: PROXY_403_ERROR_MESSAGE,
      providerErrorCategory: 'permission'
    })
    expect(serialize(html, { image: 'a'.repeat(1024 * 1024) })).toMatchObject({
      statusCode: 403,
      message: PROXY_403_LARGE_REQUEST_ERROR_MESSAGE,
      providerErrorCategory: 'payload'
    })
  })

  it('measures the request in bytes, so 400,000 Chinese characters count as large', () => {
    expect(serialize(html, { text: '中'.repeat(400_000) })).toMatchObject({
      message: PROXY_403_LARGE_REQUEST_ERROR_MESSAGE
    })
    expect(serialize(html, { text: 'a'.repeat(400_000) })).toMatchObject({ message: PROXY_403_ERROR_MESSAGE })
  })

  it('names the gateway when the request size cannot be measured', () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(serialize(html, circular)).toMatchObject({ message: PROXY_403_ERROR_MESSAGE })
  })

  it('keeps a provider JSON 403 after a large request', () => {
    expect(serialize('{"error":{"message":"Invalid API key"}}', { image: 'a'.repeat(1024 * 1024) })).toMatchObject({
      statusCode: 403,
      message: 'Invalid API key',
      providerErrorCategory: 'auth'
    })
  })
})

describe('tool-input parse diagnostics (#25237, #25401)', () => {
  it('preserves the tool name and parse reason without leaking embedded payload text', () => {
    const longMarkdown = `# Private Plan\n${'x'.repeat(20_000)}`
    const writeMessage = `Invalid input for tool write: JSON parsing failed: Text: {"path": "/workspace/secret.md", "content": "${longMarkdown}`
    const askMessage =
      'Invalid input for tool AskUserQuestion: JSON parsing failed: Text: {"questions": [{"description": "private novel draft'
    const validationMessage =
      'Invalid input for tool write: Type validation failed: Value: {"path": 123, "content": "private"}.\nError message: Expected string'

    expect(getSafeProviderErrorMessage({ message: writeMessage })).toBe(
      'Invalid input for tool write: JSON parsing failed.'
    )
    expect(getSafeProviderErrorMessage({ message: askMessage })).toBe(
      'Invalid input for tool AskUserQuestion: JSON parsing failed.'
    )
    expect(getSafeProviderErrorMessage({ message: validationMessage })).toBe(
      'Invalid input for tool write: Type validation failed.'
    )
    expect(getSafeProviderErrorMessage({ message: JSON.stringify(askMessage) })).toBe(
      'Invalid input for tool AskUserQuestion: JSON parsing failed.'
    )
  })

  it('falls back to a generic parse diagnostic for container-shaped or path-like tool names without flipping HTTP 400', () => {
    for (const toolName of [
      '{"secret":"value"}',
      '/Users/alice/workspace/secret.ts',
      'C:\\Users\\alice\\repo\\secret.ts',
      'tool with spaces'
    ]) {
      const jsonMessage = getSafeProviderErrorMessage({
        message: `Invalid input for tool ${toolName}: JSON parsing failed: Text: {"a":1`
      })
      expect(jsonMessage).toBe('Invalid input for tool: JSON parsing failed.')
      expect(jsonMessage).not.toContain('alice')
      expect(jsonMessage).not.toContain('secret')

      const validationMessage = getSafeProviderErrorMessage({
        message: `Invalid input for tool ${toolName}: Type validation failed: Value: {"a":1}`
      })
      expect(validationMessage).toBe('Invalid input for tool: Type validation failed.')
      expect(validationMessage).not.toContain('alice')
      expect(validationMessage).not.toContain('secret')
    }
  })

  it('serializes nested InvalidToolInputError as a payload-free parse diagnostic', () => {
    const sentinel = 'PRIVATE_MARKDOWN_9f3'
    const cause = new JSONParseError({
      text: `{"path":"/workspace/secret.md","content":"${sentinel}`,
      cause: new SyntaxError(`Unterminated string near ${sentinel}`)
    })
    const toolError = new InvalidToolInputError({ toolName: 'write', toolInput: cause.text, cause })
    const retry = new RetryError({
      message: `Failed after 1 attempt. Last error: ${toolError.message}`,
      reason: 'maxRetriesExceeded',
      errors: [toolError]
    })

    const serializedDirect = serializeNestedProviderError(toolError)
    expect(serializedDirect).toMatchObject({
      name: 'AI_InvalidToolInputError',
      message: 'Invalid input for tool write: JSON parsing failed.',
      providerErrorCategory: 'parse',
      toolName: 'write',
      stack: null,
      cause: null
    })
    expect(serializedDirect).not.toHaveProperty('toolInput')
    expect(JSON.stringify(serializedDirect)).not.toContain(sentinel)

    const serializedRetry = serializeNestedProviderError(retry)
    expect(serializedRetry).toMatchObject({
      lastError: {
        name: 'AI_InvalidToolInputError',
        message: 'Invalid input for tool write: JSON parsing failed.',
        providerErrorCategory: 'parse',
        toolName: 'write'
      }
    })
    expect(JSON.stringify(serializedRetry)).not.toContain(sentinel)
  })
})
