import { APICallError, NoSuchToolError, RetryError } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import { isSerializedAiSdkErrorUnion } from '@renderer/types/error'
import { safeValidateMcpConfig } from '@renderer/types/mcp'
import { aiStreamAdmissionReasons } from '@shared/ai/transport'
import { DataApiError, DataApiErrorFactory, ErrorCode } from '@shared/data/api/errors'
import { aiErrorCodes, aiErrorDetail } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import {
  formatAiSdkError,
  formatErrorMessage,
  formatErrorMessageWithPrefix,
  formatZodError,
  getErrorMessage,
  isAbortError,
  isTimeoutError,
  providerErrorText,
  serializeError,
  serializeHealthCheckError
} from '../error'
import { classifyError } from '../errorClassifier'

vi.mock('i18next', async () => {
  const { default: enUS } = await import('@renderer/i18n/locales/en-us.json')
  return {
    t: (key: string) => (key === 'message.error.agent_session_message_protected' ? enUS[key as keyof typeof enUS] : key)
  }
})

describe('error', () => {
  it.each([
    ['添加项目失败。', '添加项目失败: detail'],
    ['Failed to add project.', 'Failed to add project: detail'],
    ['Waiting... ', 'Waiting...: detail']
  ])('normalizes the error prefix %s', (prefix, expected) => {
    expect(formatErrorMessageWithPrefix(new Error('detail'), prefix)).toBe(expected)
  })

  it.each(['responseBody', 'data'] as const)('preserves quota diagnosis after sanitizing %s', (field) => {
    for (const signal of [{ type: 'insufficient_quota' }, { code: 'billing_hard_limit_reached' }]) {
      const payload = { error: signal, prompt: 'private prompt' }
      const error = new APICallError({
        message: 'Rate limit exceeded',
        url: 'https://example.com',
        requestBodyValues: {},
        statusCode: 429,
        [field]: field === 'responseBody' ? JSON.stringify(payload) : payload
      })
      const serialized = serializeError(error)
      expect(classifyError(serialized, 'provider').category).toBe('quota')
      expect(JSON.stringify(serialized)).not.toContain('private prompt')
      expect(serialized).toMatchObject({ responseBody: null, data: null })
      const retry = new RetryError({ message: 'Failed after retries', reason: 'maxRetriesExceeded', errors: [error] })
      expect(classifyError(serializeError(retry), 'provider').category).toBe('quota')
    }
  })

  it('keeps real throttling distinct from unrelated payload text', () => {
    const error = new APICallError({
      message: 'Rate limit exceeded',
      url: 'https://example.com',
      requestBodyValues: {},
      statusCode: 429,
      data: { error: { code: 'rate_limit_exceeded' }, prompt: 'billing quota private prompt' }
    })
    expect(classifyError(serializeError(error)).category).toBe('rate_limit')
  })

  it.each([
    ['SINGLE_MODEL_REQUIRED', 'single_model_required'],
    ['TARGET_NOT_IN_LIVE_GROUP', 'target_not_in_live_group'],
    ['MODEL_ALREADY_IN_LIVE_GROUP', 'model_already_in_live_group'],
    ['EXECUTION_NOT_READY', 'execution_not_ready'],
    ['EXECUTION_CHANGED', 'execution_changed'],
    ['TOPIC_BUSY', 'topic_busy']
  ] as const)('keeps %s admission guidance from falling through to a generic prefix', (reason, key) => {
    const error = new IpcError(aiErrorCodes.AI_STREAM_ADMISSION_REJECTED, 'reason-code', {
      reason: aiStreamAdmissionReasons[reason]
    })

    expect(getErrorMessage(error)).toBe(`message.error.stream_admission.${key}`)
    expect(formatErrorMessageWithPrefix(error, 'Unknown error')).toBe(`message.error.stream_admission.${key}`)
  })

  it('maps Agent Session archive busy errors to localized guidance without the internal message', () => {
    const error = new IpcError(aiErrorCodes.AI_AGENT_SESSION_ARCHIVE_BUSY, 'internal session IDs', {
      sessionIds: ['session-a']
    })

    expect(getErrorMessage(error)).toBe('recycle_bin.move.blocked_generation')
    expect(formatErrorMessageWithPrefix(error, 'Failed to delete the session')).toBe(
      'recycle_bin.move.blocked_generation'
    )
  })

  describe('Agent-session message protection guidance', () => {
    const guidance =
      'This message is protected to preserve session history or a pending reply. Choose New task to start a new session, or use Fork on an earlier completed reply if available. Both options keep the original session and this message.'

    it.each(['factory', 'IPC round trip', 'different id and text without request context'])(
      'prevents internal lock details leaking through either display helper: %s',
      (variant) => {
        let error: DataApiError = DataApiErrorFactory.resourceLocked('Message', 'u', 'native input binding')
        if (variant === 'IPC round trip') error = DataApiError.fromJSON(error.toJSON())
        if (variant === 'different id and text without request context') {
          error = DataApiErrorFactory.resourceLocked('Message', 'protected-message-id', 'native input binding')
          error.message = 'A different operation was refused'
        }
        expect(error.requestContext).toBeUndefined()
        const outputs = [formatErrorMessageWithPrefix(error, 'Unknown error'), getErrorMessage(error)]
        for (const output of outputs) {
          expect(output).toBe(guidance)
          for (const internal of [
            'Unknown error',
            'message.error.unknown',
            'error.unknown',
            'native input binding',
            'inputContextId',
            'nativeSessionId',
            'deliveryReplyAnchor',
            'RESOURCE_LOCKED',
            'message.error.agent_session_message_protected',
            variant === 'different id and text without request context' ? 'protected-message-id' : "'u'",
            'is locked by'
          ]) {
            expect(output).not.toContain(internal)
          }
        }
      }
    )

    it.each([
      ['delivery lock', { details: { resource: 'Message', id: 'u', lockedBy: 'an in-flight Session delivery' } }],
      ['root lock', { details: { resource: 'Message', id: 'u', lockedBy: 'the conversation root' } }],
      ['other lock', { details: { resource: 'Message', id: 'u', lockedBy: 'another operation' } }],
      ['missing lock owner', { details: { resource: 'Message', id: 'u' } }],
      ['missing details', { details: undefined }],
      ['other resource', { details: { resource: 'Session', id: 'u', lockedBy: 'native input binding' } }],
      ['other code', { code: ErrorCode.CONFLICT }],
      ['wrong status', { status: 409 }]
    ] as const)('does not misclassify a partial protection signature: %s', (_regression, overrides) => {
      const original = DataApiErrorFactory.resourceLocked('Message', 'u', 'native input binding')
      const error = DataApiError.fromJSON({ ...original.toJSON(), ...overrides })
      expect(formatErrorMessageWithPrefix(error, 'Unknown error')).toBe(
        "Unknown error: Message 'u' is locked by native input binding"
      )
      expect(getErrorMessage(error)).toBe("Message 'u' is locked by native input binding")
    })

    it('does not mistake plain error text for a structured protection refusal', () => {
      const error = new Error("Message 'u' is locked by native input binding")
      expect(formatErrorMessageWithPrefix(error, 'Unknown error')).toBe(
        "Unknown error: Message 'u' is locked by native input binding"
      )
      expect(getErrorMessage(error)).toBe(error.message)
    })
  })

  describe('formatZodError', () => {
    // Regression: a root-level issue carries an empty `path`, so the field-path separator used
    // to become the first character of the MCP install/import warning (": Invalid input: ...").
    it.each([
      ['null', 'expected object, received null'],
      ['[]', 'expected object, received array']
    ])('reports a root value mismatch for %s without a leading path separator', (input, expected) => {
      const validated = safeValidateMcpConfig(JSON.parse(input))

      expect(validated.error?.issues).toMatchObject([{ path: [] }])
      const formatted = formatZodError(validated.error!)
      expect(formatted).not.toMatch(/^\s*:/)
      expect(formatted).toContain(expected)
      expect(formatted.startsWith('Invalid input')).toBe(true)
    })

    it('keeps the leading path separator for issues that do name a field path', () => {
      const validated = safeValidateMcpConfig({ mcpServers: { '@cherry/kling': { type: 'inMemory' } } })

      expect(formatZodError(validated.error!)).toBe(
        `${validated.error!.issues[0].path.join('.')}: ${validated.error!.issues[0].message}`
      )
    })

    it('drops the root separator while keeping the title prefix', () => {
      const validated = safeValidateMcpConfig(null)
      const title = 'settings.mcp.addServer.importFrom.invalid'

      expect(formatZodError(validated.error!, title)).toBe(`${title}: \nInvalid input: expected object, received null`)
    })
  })

  describe('formatErrorMessage', () => {
    it('should format error with message directly when message exists', () => {
      console.error = vi.fn()

      const error = new Error('Test error')
      const result = formatErrorMessage(error)

      // When error has a message property, it returns the message directly
      expect(result).toBe('Test error')
    })

    it('should return message directly when error object has message property', () => {
      console.error = vi.fn()

      const error = {
        message: 'API error',
        headers: { Authorization: 'Bearer token' },
        stack: 'Error stack trace',
        request_id: '12345'
      }

      const result = formatErrorMessage(error)

      // When error has a message property, it returns the message directly
      expect(result).toBe('API error')
    })

    it('should handle errors during formatting and return placeholder message', () => {
      console.error = vi.fn()

      const problematicError = {
        get message() {
          throw new Error('Cannot access')
        }
      }

      const result = formatErrorMessage(problematicError)
      // When message property throws error, it's caught and set to '<Unable to access property>'
      expect(result).toBe('<Unable to access property>')
    })

    it('should format error object without message property with full details', () => {
      console.error = vi.fn()

      const errorWithoutMessage = {
        code: 500,
        status: 'Internal Server Error'
      }

      const result = formatErrorMessage(errorWithoutMessage)
      // When no message property exists, it returns full error details
      expect(result).toContain('Error Details:')
      expect(result).toContain('"code": 500')
      expect(result).toContain('"status": "Internal Server Error"')
    })
  })

  describe('aiErrorDetail', () => {
    const providerDetail = {
      name: 'AI_APICallError',
      message: '401 Unauthorized',
      stack: null,
      statusCode: 401,
      responseBody: 'invalid api key'
    }

    it('recovers the serialized provider detail from an AI_REQUEST_FAILED IpcError', () => {
      const err = new IpcError(aiErrorCodes.AI_REQUEST_FAILED, '401 Unauthorized', providerDetail)
      expect(aiErrorDetail(err)).toBe(providerDetail)
    })

    it('returns undefined for a plain Error', () => {
      expect(aiErrorDetail(new Error('boom'))).toBeUndefined()
    })

    it('returns undefined for an IpcError with a different code (no mislabeling of sibling IpcErrors)', () => {
      const err = new IpcError('VALIDATION_FAILED', 'bad input', { issues: [] })
      expect(aiErrorDetail(err)).toBeUndefined()
    })
  })

  describe('serializeHealthCheckError', () => {
    it('preserves plain Error message instead of stringifying to an empty object', () => {
      const error = new Error('Health check failed')
      const result = serializeHealthCheckError(error)

      expect(result).toMatchObject({
        name: 'Error',
        message: 'Health check failed'
      })
      expect(result.message).not.toBe('{}')
    })

    it('recovers the rich provider detail (status/body) from an AI_REQUEST_FAILED IpcError', () => {
      const detail = {
        name: 'AI_APICallError',
        message: '500 upstream error',
        stack: null,
        statusCode: 500,
        responseBody: 'upstream exploded'
      }
      const err = new IpcError(aiErrorCodes.AI_REQUEST_FAILED, '500 upstream error', detail)

      const result = serializeHealthCheckError(err)

      // The exact behaviour the migration delivers: rich `data`, not the flattened `message`.
      expect(result).toBe(detail)
      expect(result).toMatchObject({ statusCode: 500, responseBody: 'upstream exploded' })
    })

    it('uses the safe terminal detail from an IPC RetryError in health checks', () => {
      const detail = {
        name: 'AI_RetryError',
        message: '',
        stack: null,
        cause: null,
        reason: 'maxRetriesExceeded',
        lastError: { name: 'Error', message: 'Rate limit reached', stack: null, cause: null },
        errors: [{ name: 'Error', message: 'Rate limit reached', stack: null, cause: null }]
      }
      const error = IpcError.fromJSON({ code: aiErrorCodes.AI_REQUEST_FAILED, message: '', data: detail })

      const result = serializeHealthCheckError(error)

      expect(result).toBe(detail)
      expect(providerErrorText(result)).toBe('Rate limit reached')
      expect(JSON.stringify(result)).not.toMatch(/private user prompt|internal trace/)
    })

    it('keeps safe direct provider diagnostics recognizable without exposing request payloads', () => {
      const error = new APICallError({
        message: 'Forbidden',
        url: 'https://api.example.com/chat?token=url-secret',
        requestBodyValues: { prompt: 'private user prompt' },
        statusCode: 403,
        responseHeaders: { 'set-cookie': 'session=header-secret' },
        responseBody: JSON.stringify({ error: { message: 'model access denied' }, trace: 'response-secret' }),
        data: { apiKey: 'data-secret' },
        isRetryable: false
      })

      const result = serializeHealthCheckError(error)

      expect(isSerializedAiSdkErrorUnion(result)).toBe(true)
      if (!isSerializedAiSdkErrorUnion(result)) return
      expect(formatAiSdkError(result)).toContain('error.statusCode: 403')
      expect(formatAiSdkError(result)).toContain('model access denied')
      expect(formatAiSdkError(result)).not.toContain('error.requestUrl')
      expect(formatAiSdkError(result)).not.toContain('error.requestBodyValues')
      expect(JSON.stringify(result)).not.toMatch(
        /url-secret|private user prompt|header-secret|response-secret|data-secret/
      )
    })

    it('falls through to message for an IpcError with a different code (does not leak its data)', () => {
      const err = new IpcError('VALIDATION_FAILED', 'bad input', { issues: ['x'] })

      const result = serializeHealthCheckError(err)

      expect(result).toMatchObject({ name: 'IpcError', message: 'bad input' })
      // The wrong-code discriminator must not surface the sibling IpcError's `data`.
      expect((result as Record<string, unknown>).issues).toBeUndefined()
    })
  })

  describe('isAbortError', () => {
    it('should identify OpenAI abort errors by message', () => {
      const openaiError = { message: 'Request was aborted.' }
      expect(isAbortError(openaiError)).toBe(true)
    })

    it('should identify DOM AbortError', () => {
      const domError = new DOMException('The operation was aborted', 'AbortError')
      expect(isAbortError(domError)).toBe(true)
    })

    it('should identify aborted signal errors', () => {
      const signalError = { message: 'The operation was aborted because signal is aborted without reason' }
      expect(isAbortError(signalError)).toBe(true)
    })

    it('should return false for other errors', () => {
      expect(isAbortError(new Error('Generic error'))).toBe(false)
      expect(isAbortError({ message: 'Not an abort error' })).toBe(false)
      expect(isAbortError('String error')).toBe(false)
      expect(isAbortError(null)).toBe(false)
    })

    it('should return false for timeout errors', () => {
      const timeoutError = new DOMException('The operation timed out', 'TimeoutError')
      expect(isAbortError(timeoutError)).toBe(false)
    })
  })

  describe('isTimeoutError', () => {
    it('should identify DOM TimeoutError', () => {
      const timeoutError = new DOMException('The operation timed out', 'TimeoutError')
      expect(isTimeoutError(timeoutError)).toBe(true)
    })

    it('should identify timeout errors wrapped in error.cause', () => {
      const timeoutError = new DOMException('The operation timed out', 'TimeoutError')
      const wrappedError = new Error('Wrapped error') as Error & { cause: unknown }
      wrappedError.cause = timeoutError
      expect(isTimeoutError(wrappedError)).toBe(true)
    })

    it('should return false for AbortError', () => {
      const abortError = new DOMException('The operation was aborted', 'AbortError')
      expect(isTimeoutError(abortError)).toBe(false)
    })

    it('should return false for generic errors', () => {
      expect(isTimeoutError(new Error('Generic error'))).toBe(false)
      expect(isTimeoutError({ message: 'Not a timeout error' })).toBe(false)
      expect(isTimeoutError('String error')).toBe(false)
      expect(isTimeoutError(null)).toBe(false)
    })

    it('should return false when error.cause is not a TimeoutError', () => {
      const abortError = new DOMException('The operation was aborted', 'AbortError')
      const wrappedError = new Error('Wrapped error') as Error & { cause: unknown }
      wrappedError.cause = abortError
      expect(isTimeoutError(wrappedError)).toBe(false)
    })
  })

  describe('providerErrorText', () => {
    it('keeps bracketed local diagnostics while retaining provider payload filtering', () => {
      const diagnostic = '[SQLITE_BUSY] database is locked; apiKey=private-key'
      expect(providerErrorText({ name: 'Error', message: diagnostic, stack: null, errorSource: 'local' })).toBe(
        '[SQLITE_BUSY] database is locked; apiKey="<redacted>"'
      )
      expect(providerErrorText({ name: 'Error', message: diagnostic, stack: null })).toBe('')
      expect(
        providerErrorText({
          name: 'AI_APICallError',
          message: 'Forbidden',
          stack: null,
          responseBody: '{"error":{"message":"Permission denied"},"prompt":"private prompt"}'
        })
      ).toBe('Permission denied')
    })

    // AI SDK degrades `message` to the HTTP statusText when the body does not match the
    // provider's error schema; the real reason only survives in `responseBody`.
    it('prefers a non-OpenAI-shaped body over the degraded message', () => {
      expect(
        providerErrorText({
          name: 'AI_APICallError',
          message: 'Forbidden',
          stack: null,
          statusCode: 403,
          responseBody: '{"detail":"Chute not available on your plan"}'
        })
      ).toBe('Chute not available on your plan')
    })

    it.each([
      [400, '{"detail":{"message":"invalid model id"}}', 'invalid model id'],
      [429, '{"error":{"message":"concurrency limit reached"}}', 'concurrency limit reached'],
      [502, '{"message":"upstream service unavailable"}', 'upstream service unavailable']
    ])('extracts the provider message from an HTTP %s response', (statusCode, responseBody, expected) => {
      expect(
        providerErrorText({
          name: 'AI_APICallError',
          message: null,
          stack: null,
          statusCode,
          responseBody
        })
      ).toBe(expected)
    })

    it.each([
      'Failed after retries. Last error:',
      'Failed after retries. Last error: Invalid input for tool codemode: JSON parsing failed: Text: {"code":"unfinished'
    ])('extracts the final provider message from a retry error (%s)', (message) => {
      expect(
        providerErrorText({
          name: 'AI_RetryError',
          message,
          stack: null,
          cause: null,
          reason: 'maxRetriesExceeded',
          lastError: {
            name: 'AI_APICallError',
            statusCode: 429,
            responseBody: '{"error":{"message":"concurrency limit reached"}}'
          },
          errors: []
        })
      ).toBe('concurrency limit reached')
    })

    it('prefers a message-only HTTP rejection over unrelated tool diagnostics', () => {
      expect(
        providerErrorText({
          name: 'Error',
          stack: null,
          message:
            'API Error: 400 ' +
            JSON.stringify({
              error: { message: 'Tool use disabled by policy' },
              debug: 'Invalid input for tool codemode: JSON parsing failed: Text: {"code":"private'
            })
        })
      ).toBe('Tool use disabled by policy')
    })

    it('keeps HTTP-like argument text out of the displayed parser diagnostic', () => {
      const message =
        'Invalid input for tool codemode: JSON parsing failed: Text: {"text":"API Error: 400 private input"}'
      expect(providerErrorText({ name: 'Error', stack: null, message })).toBe(
        'Invalid input for tool codemode: JSON parsing failed'
      )
    })

    it('does not extract validation values as a tool identifier', () => {
      const message =
        'Invalid input for tool edit: Type validation failed: Value: {"text":"customer notes: JSON parsing failed: trailing"}'
      expect(providerErrorText({ name: 'Error', stack: null, message })).not.toContain('customer notes')
    })

    it.each(['session', 'mcp__doctor__session', 'mcp.browser-read_page'])(
      'preserves the parser reason for tool %s',
      (tool) => {
        expect(
          providerErrorText({
            name: 'Error',
            stack: null,
            message: `Invalid input for tool ${tool}: JSON parsing failed: Text: {"private":"unfinished`
          })
        ).toBe(`Invalid input for tool ${tool}: JSON parsing failed`)
      }
    )

    it('preserves only safe provider details when serializing a retry error', () => {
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
        isRetryable: true
      })
      const retryError = new RetryError({
        message: 'Failed after retries',
        reason: 'maxRetriesExceeded',
        errors: [providerError]
      })

      const serialized = serializeError(retryError)

      expect(providerErrorText(serialized)).toBe('account is not authorized for this model')
      expect(serialized.lastError).toMatchObject({
        name: 'AI_APICallError',
        message: 'account is not authorized for this model',
        url: '',
        requestBodyValues: null,
        statusCode: 403,
        responseHeaders: null,
        responseBody: null,
        isRetryable: true,
        data: null
      })
      expect(JSON.stringify(serialized)).not.toMatch(
        /url-secret|private user prompt|header-secret|response-secret|data-secret|cause-secret/
      )
    })

    it('preserves a plain terminal error when serializing a retry error', () => {
      const terminalError = new Error('upstream socket closed; Authorization: Bearer message-secret', {
        cause: new Error('Authorization: Bearer cause-secret')
      })
      const retryError = new RetryError({
        message: 'Failed after retries',
        reason: 'maxRetriesExceeded',
        errors: [terminalError]
      })

      const serialized = serializeError(retryError)

      expect(serialized.lastError).toMatchObject({
        name: 'Error',
        message: 'upstream socket closed; Authorization: "<redacted>"',
        stack: null,
        cause: null
      })
      expect(providerErrorText(serialized)).toBe('upstream socket closed; Authorization: "<redacted>"')
      expect(JSON.stringify(serialized)).not.toMatch(/message-secret|cause-secret/)
    })

    it('preserves the terminal provider message through a nested retry error', () => {
      const providerError = new APICallError({
        message: 'Forbidden',
        url: 'https://api.example.com/chat',
        requestBodyValues: {},
        statusCode: 429,
        responseHeaders: {},
        responseBody: JSON.stringify({ error: { message: 'provider concurrency limit reached' } }),
        isRetryable: true
      })
      const nestedRetryError = new RetryError({
        message: 'Nested retry failed',
        reason: 'maxRetriesExceeded',
        errors: [providerError]
      })
      const outerRetryError = new RetryError({
        message: 'Outer retry failed',
        reason: 'maxRetriesExceeded',
        errors: [nestedRetryError]
      })

      expect(providerErrorText(serializeError(outerRetryError))).toBe('provider concurrency limit reached')
    })

    it('drops unknown nested retry values instead of serializing credentials', () => {
      const retryError = new RetryError({
        message: 'Failed after retries',
        reason: 'maxRetriesExceeded',
        errors: ['Authorization: Bearer string-secret', { apiKey: 'object-secret', nested: { token: 'nested-secret' } }]
      })

      const serialized = serializeError(retryError)

      expect(serialized.lastError).toBeNull()
      expect(serialized.errors).toEqual([null, null])
      expect(JSON.stringify(serialized)).not.toMatch(/string-secret|object-secret|nested-secret/)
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

      const serialized = serializeError(retryError)

      expect(serialized.lastError).toMatchObject({
        name: 'AI_NoSuchToolError',
        toolName: 'missing_tool',
        availableTools: ['search', 'calculator'],
        stack: null,
        cause: null
      })
      expect(serialized.errors).toEqual([serialized.lastError])
    })

    it('uses the newest retry attempt when lastError is absent', () => {
      expect(
        providerErrorText({
          name: 'AI_RetryError',
          message: 'Failed after retries. Last error:',
          stack: null,
          cause: null,
          reason: 'maxRetriesExceeded',
          lastError: null,
          errors: [
            { statusCode: 400, responseBody: '{"error":{"message":"older invalid request"}}' },
            { statusCode: 502, responseBody: '{"error":{"message":"latest upstream failure"}}' }
          ]
        })
      ).toBe('latest upstream failure')
    })

    it('extracts structured provider data when the response body is absent', () => {
      expect(
        providerErrorText({
          name: 'AI_APICallError',
          message: null,
          stack: null,
          statusCode: 400,
          responseBody: null,
          data: { error: { message: 'invalid model id' } }
        })
      ).toBe('invalid model id')
    })

    it('does not display unknown fields from a structured provider body', () => {
      expect(
        providerErrorText({
          name: 'AI_APICallError',
          message: 'Forbidden',
          stack: null,
          responseBody: '{"token":"secret","internal":"trace"}'
        })
      ).toBe('Forbidden')
    })

    it('does not display an unstructured provider body', () => {
      expect(
        providerErrorText({ name: 'AI_APICallError', message: 'Forbidden', stack: null, responseBody: '<html>nope' })
      ).toBe('Forbidden')
    })

    it('redacts credentials from an extracted provider message', () => {
      expect(
        providerErrorText({
          name: 'AI_APICallError',
          message: null,
          stack: null,
          responseBody: '{"error":{"message":"Authorization: Bearer sk-provider-secret"}}'
        })
      ).toBe('Authorization: "<redacted>"')
    })

    it('falls back to message when there is no body', () => {
      expect(providerErrorText({ name: 'Error', message: 'boom', stack: null })).toBe('boom')
      expect(providerErrorText(undefined)).toBe('')
    })
  })
})
