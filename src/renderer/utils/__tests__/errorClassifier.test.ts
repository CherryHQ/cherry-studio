import { APICallError, RetryError } from 'ai'
import { describe, expect, it } from 'vitest'

import type { SerializedError } from '@renderer/types/error'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import { PROXY_403_ERROR_MESSAGE, PROXY_403_LARGE_REQUEST_ERROR_MESSAGE } from '@shared/ai/providerError'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'

import { serializeError } from '../../../main/ai/utils/serializeError'
import { OAuthAuthenticationRequiredError } from '../../../main/services/oauth/errors'
import {
  classifyError,
  getLocalModelResolutionFailure,
  getProviderAuthenticationFailure,
  isUnattributedClaudeCodeExit
} from '../errorClassifier'
import { serializeToastError } from '../errorToast'

function makeError(overrides: Partial<SerializedError> = {}): SerializedError {
  return { name: 'Error', message: 'test error', stack: null, ...overrides }
}

/** Serialized RetryError with caller-supplied terminal attempts. */
function makeRetryError(overrides: Partial<SerializedError> = {}): SerializedError {
  return makeError({
    name: 'AI_RetryError',
    message: 'Failed after 2 attempts. Last error:',
    cause: null,
    reason: 'maxRetriesExceeded',
    ...overrides
  })
}

/** Serialized API call attempt. Status may be numeric or a numeric string, matching `classifyError`. */
function makeApiCallAttempt(overrides: Partial<SerializedError> = {}): SerializedError {
  return {
    name: 'AI_APICallError',
    message: null,
    stack: null,
    cause: null,
    url: '',
    requestBodyValues: null,
    statusCode: null,
    responseHeaders: null,
    responseBody: null,
    isRetryable: true,
    data: null,
    ...overrides
  }
}

/** ai-retry copies the terminal phrase onto a status-less RetryError and keeps lastError plus errors. */
function makeCopiedRetry(
  phrase: string,
  attempts: SerializedError[],
  wrapper: Partial<SerializedError> = {}
): SerializedError {
  return makeRetryError({
    message: `Failed after ${attempts.length} attempts. Last error: ${phrase}`,
    lastError: attempts[attempts.length - 1],
    errors: attempts,
    ...wrapper
  })
}

describe('classifyError', () => {
  it('routes Chinese quota JSON without a precomputed category to provider quota recovery (#23588)', () => {
    const error = makeApiCallAttempt({
      message: 'Forbidden',
      statusCode: 403,
      responseBody: JSON.stringify({ error: { type: 'new_api_error', message: '用户额度不足, 剩余额度: ＄0.000000' } })
    })

    expect(classifyError(error, 'cherryin')).toEqual({
      category: 'quota',
      i18nKey: 'error.diagnosis.quota',
      navTarget: '/settings/provider?id=cherryin'
    })
  })

  describe.each(['cherryai-subscription', 'cherryai'])('managed provider %s', (providerId) => {
    it.each([400, 401, 403, 404, 429])('omits provider settings for HTTP %i', (statusCode) => {
      expect(classifyError(makeApiCallAttempt({ statusCode }), providerId).navTarget).toBeNull()
    })

    it('omits provider settings for a disabled chat endpoint', () => {
      const error = makeError({ message: '400: {"error":{"code":"chat_completions_disabled"}}' })
      expect(classifyError(error, providerId)).toMatchObject({
        i18nKey: 'error.diagnosis.chat_completions_disabled',
        navTarget: null
      })
    })

    it('keeps network and sign-in recovery available', () => {
      expect(classifyError(makeError({ providerErrorCategory: 'network' }), providerId).navTarget).toBe(
        '/settings/general'
      )
      expect(classifyError(makeSignInRefusal(providerId), providerId).navTarget).toBe('/settings/profile')
    })
  })

  it.each([
    '500: {"error":{"cause":{"name":"Error","message":"net::ERR_NETWORK_ACCESS_DENIED"},"message":"net::ERR_NETWORK_ACCESS_DENIED","type":"server_error","code":"internal_error"}}',
    'OpenAI API error (500): {"cause":{"name":"Error","message":"net::ERR_NETWORK_ACCESS_DENIED"},"message":"net::ERR_NETWORK_ACCESS_DENIED","type":"server_error","code":"internal_error"}'
  ])('keeps a transport failure diagnosed as network despite its synthetic 500 envelope: %s', (message) => {
    const error = makeError({ message, providerErrorCategory: 'network' })
    expect(classifyError(error, 'openai')).toEqual({
      category: 'network',
      i18nKey: 'error.diagnosis.network',
      navTarget: '/settings/general'
    })
  })

  it('identifies only a 400 with the complete auto tool choice configuration error', () => {
    const message = "'AUTO' tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set"
    const key = 'error.diagnosis.auto_tool_choice_unsupported'
    expect(classifyError(makeError({ statusCode: 400, message }), 'local')).toEqual({
      category: 'bad_request',
      i18nKey: key,
      navTarget: '/settings/provider?id=local'
    })
    expect(classifyError(makeError({ statusCode: 403, message })).i18nKey).not.toBe(key)
    expect(
      classifyError(makeError({ statusCode: 400, message: 'auto tool choice requires --enable-auto-tool-choice' }))
        .i18nKey
    ).not.toBe(key)
  })

  describe('unsupported thinking-off request (#22112)', () => {
    function rejection(code: string, statusCode = 422) {
      return serializeError(
        new APICallError({
          message: 'this model cannot preserve an explicit thinking-off request',
          statusCode,
          data: { error: { code, type: 'cpa_error', trace: 'private trace' } },
          url: 'https://relay.example/v1/chat/completions',
          requestBodyValues: { prompt: 'private prompt' }
        })
      )
    }

    const attempt = rejection('reasoning_off_unsupported')
    it.each([attempt, makeCopiedRetry('request failed', [attempt])])(
      'explains the rejected mode without exposing provider data',
      (error) => {
        expect(JSON.stringify(error)).not.toContain('private')
        expect(classifyError(error, 'relay').i18nKey).toBe('error.diagnosis.reasoning_off_unsupported')
      }
    )

    it.each([
      rejection('private code'),
      rejection('reasoning_off_unsupported', 401),
      makeCopiedRetry('request failed', [attempt], { statusCode: 503 })
    ])('requires the exact code and matching status', (error) => {
      expect(JSON.stringify(error)).not.toContain('private')
      expect(classifyError(error).i18nKey).not.toBe('error.diagnosis.reasoning_off_unsupported')
    })
  })

  describe('disabled Chat Completions endpoint (#27584)', () => {
    const responseBody = JSON.stringify({
      error: { code: 'chat_completions_disabled', message: '请使用 Responses API' }
    })
    const nativeError = serializeError(new Error(`400: ${responseBody}`))
    const apiError = serializeError(
      new APICallError({
        message: 'Bad Request',
        statusCode: 400,
        responseBody,
        url: 'https://relay.example/v1/chat/completions',
        requestBodyValues: {}
      })
    )

    it('offers API-mode recovery for a serialized Work rejection', () => {
      expect(classifyError(nativeError, 'custom relay')).toEqual({
        category: 'bad_request',
        i18nKey: 'error.diagnosis.chat_completions_disabled',
        navTarget: '/settings/provider?id=custom%20relay'
      })
    })

    it('avoids API-mode advice when SDK redaction removed the provider code', () => {
      expect(classifyError(apiError, 'custom relay')).toEqual({
        category: 'bad_request',
        i18nKey: 'error.diagnosis.bad_request',
        navTarget: '/settings/provider?id=custom%20relay'
      })
    })

    it.each([
      makeError({ message: '400: {"error":{"message":"chat_completions_disabled"}}' }),
      makeError({ message: '400: {"error":{"code":"chat_completions_disabled"}' }),
      makeError({ message: `401: ${responseBody}`, statusCode: 401 }),
      makeError({ message: `400: ${responseBody}`, errorSource: 'local' }),
      makeError({ message: '400: unsupported parameter' }),
      makeError({ message: responseBody })
    ])('keeps other failures out of API-mode recovery', (error) => {
      expect(classifyError(error, 'custom').i18nKey).not.toBe('error.diagnosis.chat_completions_disabled')
    })
  })

  // Gateways may give a schema path or omit both the tool name and keyword.
  it('offers recovery only for explicit tool schema keyword rejections from a provider', () => {
    const key = 'error.diagnosis.invalid_tool_schema'
    const detail = 'Unsupported tool schema keyword'
    const payload = JSON.stringify({ error: { message: detail, type: 'gateway_error', code: 'bad_request' } })
    const wrapped = serializeError(new Error('400: ' + payload))
    const path =
      'tools[9].function.parameters.properties.elements.items.oneOf[11].properties.props.properties.rows.items contains unsupported field propertyNames'
    for (const error of [
      wrapped,
      makeCopiedRetry('Bad Request', [wrapped]),
      makeApiCallAttempt({ statusCode: 400, message: 'Bad Request', responseBody: payload }),
      makeError({ statusCode: 400, message: path })
    ]) {
      expect(classifyError(error, 'custom')).toMatchObject({ category: 'bad_request', i18nKey: key })
    }
    for (const error of [
      makeError({ statusCode: 401, message: detail }),
      makeError({ statusCode: 400, message: detail, errorSource: 'local' }),
      makeError({ statusCode: 400, message: 'response_format contains unsupported field propertyNames' }),
      makeError({ statusCode: 400, message: 'Unsupported tool choice' }),
      makeError({
        statusCode: 400,
        message: 'Bad Request',
        responseBody: JSON.stringify({ request: { message: detail } })
      })
    ]) {
      expect(classifyError(error).i18nKey).not.toBe(key)
    }
  })

  it('diagnoses top-level combinator 400 rejections for MCP tools as invalid_tool_schema (#31195)', () => {
    const key = 'error.diagnosis.invalid_tool_schema'
    const message =
      "Invalid schema for function 'mcp__qa_oneof_31195__oneof_tool': schema must have type 'object' and not have 'oneOf'/'anyOf'/'allOf'/'enum'/'const'/'not' at the top level."
    const responseBody = JSON.stringify({
      error: {
        message,
        type: 'AI_APICallError',
        param: { statusCode: 400, name: 'AI_APICallError', isRetryable: false },
        code: 'bad_request'
      }
    })
    const workError = serializeError(new Error(`400: ${responseBody}`))
    const apiError = serializeError(
      new APICallError({
        message: 'Bad Request',
        statusCode: 400,
        responseBody,
        url: 'https://relay.example/v1/chat/completions',
        requestBodyValues: {}
      })
    )

    for (const error of [workError, apiError, makeCopiedRetry('Bad Request', [apiError])]) {
      expect(classifyError(error, 'custom')).toEqual({
        category: 'bad_request',
        i18nKey: key,
        navTarget: '/settings/provider?id=custom'
      })
    }
    expect(classifyError(makeError({ statusCode: 401, message })).i18nKey).not.toBe(key)
    expect(classifyError(makeError({ statusCode: 400, message, errorSource: 'local' })).i18nKey).not.toBe(key)
  })

  describe('image-only file_data rejection (#27613)', () => {
    const detail =
      'input[9].content[1]: file_data only accepts images; upload documents and text files through the Files API'
    const error = serializeError(new Error(`API Error: 400 ${detail}`))

    it.each([error, makeCopiedRetry(detail, [error])])(
      'suggests removing the document or pasting its text',
      (failure) => {
        expect(classifyError(failure).i18nKey).toBe('error.diagnosis.document_input_rejected')
      }
    )

    it.each([
      makeError({ statusCode: 400, message: 'Invalid file_data' }),
      makeError({ statusCode: 403, message: detail }),
      makeError({ statusCode: 400, message: detail, errorSource: 'local' })
    ])('requires the specific provider rejection', (failure) => {
      expect(classifyError(failure).i18nKey).not.toBe('error.diagnosis.document_input_rejected')
    })
  })

  describe('non-vision provider rejection (#27582)', () => {
    const detail = 'The model is not a VLM (Vision Language Model). Please use text-only prompts.'
    const attempt = serializeError(
      new APICallError({
        message: 'Bad Request',
        statusCode: 400,
        responseBody: JSON.stringify({ code: 20041, error: { message: detail, type: 'invalid_request_error' } }),
        url: 'https://api.siliconflow.cn/v1/chat/completions',
        requestBodyValues: {}
      })
    )

    it.each([
      serializeError(
        new Error(
          `400: ${JSON.stringify({ code: 20041, message: detail, error: { code: 'bad_request', message: detail } })}`
        )
      ),
      makeError({ name: null, message: `400: ${detail}`, streamStage: 'response-stream' }),
      attempt,
      makeCopiedRetry(detail, [attempt])
    ])('explains the image limitation and offers provider settings', (error) => {
      expect(classifyError(error, 'silicon')).toEqual({
        category: 'model',
        i18nKey: 'error.diagnosis.image_input_rejected',
        navTarget: '/settings/provider?id=silicon'
      })
    })

    it.each([
      makeError({ statusCode: 401, message: detail }),
      makeCopiedRetry(detail, [attempt], { statusCode: 401 }),
      makeError({ statusCode: 400, message: 'Request failed', code: 20041 }),
      makeError({ message: detail, errorSource: 'local' })
    ])('requires an HTTP 400 and the provider image rejection', (error) => {
      expect(classifyError(error, 'silicon').i18nKey).not.toBe('error.diagnosis.image_input_rejected')
    })
  })

  describe('image-fetch provider failures (#27372)', () => {
    const imageDetail = 'Could not fetch the supplied image: connection reset by the image server'
    const streamDetail = `400: ${imageDetail}`
    const streamError = makeError({ name: null, message: streamDetail, streamStage: 'response-stream' })
    const apiError = serializeError(
      new APICallError({
        message: 'Bad Request',
        statusCode: 400,
        responseBody: JSON.stringify({ error: { message: imageDetail } }),
        url: 'https://gateway.example.com/v1/chat/completions',
        requestBodyValues: {}
      })
    )

    it.each([
      ['status-less mid-stream throw', streamError, undefined],
      ['serialized HTTP 400', apiError, apiError],
      ['retry wrapping HTTP 400', makeCopiedRetry(imageDetail, [apiError]), apiError]
    ] as const)('classifies %s as a provider request failure', (_label, error, attempt) => {
      if (attempt) expect(attempt).toMatchObject({ providerErrorCategory: 'stream' })

      expect(classifyError(error, 'openai')).toEqual({
        category: 'bad_request',
        i18nKey: 'error.diagnosis.bad_request',
        navTarget: '/settings/provider?id=openai'
      })
    })

    it.each([
      [
        'nested HTTP 401',
        { ...streamError, message: '400: Could not download supplied image: returned HTTP 401 Unauthorized' },
        'auth'
      ],
      [
        'nested HTTP 429',
        { ...streamError, message: '400: The supplied image URL returned HTTP 429 Too Many Requests' },
        'rate_limit'
      ],
      ['structured HTTP 401', { ...streamError, statusCode: 401 }, 'auth'],
      ['structured HTTP 429', { ...streamError, statusCode: 429 }, 'rate_limit']
    ] as const)('keeps the diagnosis for %s', (_label, error, category) => {
      expect(classifyError(error, 'openai')).toEqual({
        category,
        i18nKey: `error.diagnosis.${category}`,
        navTarget: '/settings/provider?id=openai'
      })
    })

    it.each([
      ['transport reset', { ...streamError, message: 'Upstream streaming connection reset by peer' }],
      ['structured HTTP 200', { ...streamError, name: 'StreamError', statusCode: 200 }],
      ['unanchored error code', { ...streamError, message: 'read ECONNRESET while logging invalid_request_error' }],
      [
        'status-less API call with a body-only 400 marker',
        makeApiCallAttempt({
          message: 'Cannot connect to API: ECONNRESET',
          responseBody: '{"error":{"message":"400: nested"}}'
        })
      ],
      [
        'Claude Code process exit',
        makeError({
          name: 'ClaudeCodeProcessExitError',
          message: '400: connection reset',
          claudeCodeExitCategory: 'stream'
        })
      ]
    ] as const)('keeps the stream diagnosis for %s', (_label, error) => {
      expect(classifyError(error, 'openai')).toEqual({
        category: 'stream',
        i18nKey: 'error.diagnosis.stream',
        navTarget: null
      })
    })
  })

  it.each([
    'Response: content-type json, empty body, 0 bytes, request-id absent, server nginx.',
    'Response: content-type json, body is JSON but not a Message, 107 bytes, request-id absent.'
  ])('provides invalid-response recovery without replacing CLI diagnostics: %s', (detail) => {
    const message = `API Error: API returned an empty or malformed response (HTTP 200) — check for a proxy or gateway intercepting the request. ${detail} This was the non-streaming retry of streaming request.`
    const error = makeError({ message })

    expect(classifyError(error)).toEqual({
      category: 'parse',
      i18nKey: 'error.diagnosis.parse',
      navTarget: null
    })
    expect(error.message).toBe(message)
  })

  it.each(['', 'Provider unavailable', '   ', null, 'undefined'])(
    'keeps an unclassified response-stream failure unknown (%j)',
    (message) => {
      const error = makeError({ name: 'StreamError', message, streamStage: 'response-stream' })
      expect(classifyError(error)).toEqual({
        category: 'unknown',
        i18nKey: 'error.diagnosis.unknown',
        navTarget: null
      })
      expect(error.message).toBe(message)
      expect(classifyError(makeError({ name: 'StreamError', message })).category).toBe('unknown')
    }
  )

  it.each([
    ['write', '{"path":"draft.md","content":"unfinished markdown'],
    ['AskUserQuestion', '{"questions":[{"label":"connection reset'],
    ['codemode', '{"code":"console.log(123'],
    ['mcp:write', '{"path":"draft.md","content":"connection reset']
  ])('reports malformed %s arguments as a parse failure', (toolName, input) => {
    const message = `Invalid input for tool ${toolName}: JSON parsing failed: Text: ${input}`
    const error = makeError({ name: 'StreamError', message, streamStage: 'response-stream' })

    expect(classifyError(error)).toEqual({
      category: 'parse',
      i18nKey: 'error.diagnosis.tool_arguments',
      navTarget: null
    })
  })

  it.each([
    [
      'stream-banner wrapper',
      '响应传输中断，请检查网络稳定性或重试 (Invalid input for tool AskUserQuestion: JSON parsing failed: Text: {"questions": [{"description": "后期跃")'
    ],
    [
      'retry wrapper',
      'Failed after 2 attempts. Last error: Invalid input for tool AskUserQuestion: JSON parsing failed: Text: {"questions": [{"description": "后期跃")'
    ]
  ])('reports a %s truncated AskUserQuestion diagnostic as parse, not stream', (_kind, message) => {
    const error = makeError({ name: 'StreamError', message, streamStage: 'response-stream' })

    expect(classifyError(error)).toEqual({
      category: 'parse',
      i18nKey: 'error.diagnosis.tool_arguments',
      navTarget: null
    })
  })

  it.each(['[SQLITE_BUSY] database is locked', 'Local initialization failed — operation timed out'])(
    'keeps local diagnostics out of provider and stream guidance (%s)',
    (message) => {
      const error = makeError({ errorSource: 'local', message, streamStage: 'response-stream' })
      expect(classifyError(error)).toEqual({
        category: 'unknown',
        i18nKey: 'error.diagnosis.unknown',
        navTarget: null
      })
    }
  )

  // #24565: Pi internal gateway routing refusals must not fall back to generic stream/network guidance.
  it.each([
    'Provider "deepseek" cannot be routed through the internal gateway for pi agents',
    'Provider "network-proxy" cannot be routed through the internal gateway for pi agents',
    'Model "deepseek-flash" on provider "deepseek" cannot be routed through the internal gateway for pi agents'
  ])('keeps Pi internal gateway routing refusals out of stream guidance even without errorSource (%s)', (message) => {
    const error = makeError({ name: 'StreamError', message, streamStage: 'response-stream' })
    expect(classifyError(error, 'deepseek')).toEqual({
      category: 'unknown',
      i18nKey: 'error.diagnosis.unknown',
      navTarget: null
    })
  })

  const piRefusal = 'Provider "deepseek" cannot be routed through the internal gateway for pi agents'
  const oauth = new OAuthAuthenticationRequiredError('openai-codex')

  describe.each(['downstream ', ''])('Pi HTTP 400 OAuth quote with marker "%s"', (marker) => {
    const detail = `${piRefusal}: ${marker}${oauth.message}`
    const apiError = serializeError(
      new APICallError({
        message: 'Bad Request',
        url: 'https://gateway.example.com/v1/chat/completions',
        requestBodyValues: {},
        statusCode: 400,
        responseBody: JSON.stringify({ error: { message: detail } })
      })
    )
    it.each([
      apiError,
      makeError({ message: `HTTP 400: ${detail}`, streamStage: 'response-stream' }),
      makeCopiedRetry(detail, [apiError, apiError])
    ])('keeps bad request recovery for $name', (error) => {
      expect(getProviderAuthenticationFailure(error)).toBeNull()
      expect(classifyError(error, 'aimock')).toEqual({
        category: 'bad_request',
        i18nKey: 'error.diagnosis.bad_request',
        navTarget: '/settings/provider?id=aimock'
      })
    })
  })

  it.each([
    serializeError(oauth),
    makeError({ message: oauth.message }),
    makeError({ statusCode: 400, message: oauth.message }),
    makeError({ statusCode: 401, message: `${piRefusal}: ${oauth.message}` }),
    makeError({ message: `${piRefusal}: ${oauth.message}` }),
    makeError({ statusCode: 400, message: `${oauth.message} Previous error: ${piRefusal}` })
  ])('preserves direct Codex sign-in for $statusCode $message', (error) => {
    expect(classifyError(error, 'aimock')).toEqual({
      category: 'auth',
      i18nKey: 'error.chat.provider_sign_in_required',
      navTarget: '/settings/provider?id=openai-codex'
    })
  })

  it('keeps the reporting provider key failure before a quoted Pi OAuth error', () => {
    const error = makeError({
      statusCode: 400,
      message: `Invalid API key. Previous error: ${piRefusal}: downstream ${oauth.message}`
    })
    expect(classifyError(error, 'aimock')).toEqual({
      category: 'auth',
      i18nKey: 'error.diagnosis.auth',
      navTarget: '/settings/provider?id=aimock'
    })
  })

  it.each([
    [`${piRefusal}: downstream rate limit exceeded`, 'bad_request'],
    [`${piRefusal}: downstream invalid api key`, 'bad_request'],
    [
      'Model "deepseek-flash" on provider "deepseek" cannot be routed through the internal gateway for pi agents (downstream rate limit exceeded)',
      'bad_request'
    ],
    ['rate_limit exceeded', 'rate_limit'],
    ['Invalid API key', 'auth'],
    ['downstream rate limit exceeded', 'rate_limit'],
    ['downstream invalid api key', 'auth'],
    [`Invalid API key. Previous error: ${piRefusal}`, 'auth'],
    [`Invalid API key. Previous error: ${piRefusal}: downstream invalid api key`, 'auth'],
    [`${piRefusal}: downstream invalid api key`, 'auth', 'invalid_api_key'],
    [`${piRefusal}: downstream rate limit exceeded`, 'rate_limit', 'rate_limit_exceeded'],
    [`${piRefusal}: downstream invalid api key`, 'rate_limit', 'rate_limit_exceeded'],
    [piRefusal, 'auth', 'invalid_api_key'],
    [`${piRefusal}: downstream rate limit exceeded`, 'auth', 'invalid_api_key']
  ] as const)('classifies HTTP 400 "%s" as %s', (message, category, code?: string) => {
    const error = serializeError(
      new APICallError({
        message: 'Bad Request',
        url: 'https://gateway.example.com/v1/chat/completions',
        requestBodyValues: {},
        statusCode: 400,
        responseBody: JSON.stringify({ error: { message, code } })
      })
    )

    expect(classifyError(error).category).toBe(category)
  })

  it.each([
    [400, 'bad_request'],
    [429, 'rate_limit']
  ] as const)('classifies a plain inline image error with HTTP %i as %s', (code, category) => {
    const message = 'Too many requests (image/jpeg inlineData is not valid base64)'
    expect(classifyError(serializeError({ code, type: 'rate_limit_error', message })).category).toBe(category)
  })

  it.each([
    ['invalid_api_key', 'invalid api key', 'auth'],
    ['rate_limit_exceeded', 'rate limit exceeded', 'rate_limit'],
    ['invalid_api_key', 'rate limit exceeded', 'auth'],
    ['rate_limit_exceeded', 'invalid api key', 'rate_limit']
  ] as const)('preserves plain HTTP 400 code %s when Pi relays %s', (code, downstream, category) => {
    const message = `${piRefusal}: downstream ${downstream}`
    expect(classifyError(serializeError({ status: 400, code, message })).category).toBe(category)
  })

  it('uses the terminal structured type for a retried Pi relay', () => {
    const message = `${piRefusal}: downstream invalid api key`
    const attempt = new APICallError({
      message: 'Bad Request',
      url: 'https://gateway.example.com',
      requestBodyValues: {},
      statusCode: 400,
      data: { error: { type: 'rate_limit_exceeded', message } }
    })
    const retry = new RetryError({ message: 'Failed after retries', reason: 'maxRetriesExceeded', errors: [attempt] })
    expect(classifyError(serializeError(retry)).category).toBe('rate_limit')
  })

  it('recovers structured codes from unredacted Pi relay payloads', () => {
    const message = `${piRefusal}: downstream invalid api key`
    const data = { error: { message, code: 'invalid_api_key' } }
    const responseBody = JSON.stringify(data)
    for (const error of [
      makeError({ statusCode: 400, message, responseBody }),
      makeError({ statusCode: 400, message, data }),
      makeError({ message: `400: ${responseBody}` })
    ]) {
      expect(classifyError(error).category).toBe('auth')
    }
  })

  it('recognizes a Pi relay in a 400-prefixed stream without a stored category', () => {
    const error = makeError({
      message: `HTTP 400: ${piRefusal}: downstream rate limit exceeded`,
      streamStage: 'response-stream'
    })
    expect(classifyError(error).category).toBe('bad_request')
  })

  it('preserves a safety finish reason over an HTTP 400 Pi relay', () => {
    const error = makeError({
      statusCode: 400,
      message: `${piRefusal}: downstream invalid api key`,
      finishReason: 'safety'
    })
    expect(classifyError(error).category).toBe('content')
  })

  it.each([
    [null, `HTTP 400: ${piRefusal}`],
    [null, `400: ${piRefusal}`],
    ['StreamError', `Error code: 400 - ${piRefusal}`],
    [
      null,
      'HTTP 400: Model "deepseek-flash" on provider "deepseek" cannot be routed through the internal gateway for pi agents'
    ]
  ] as const)('classifies a streamed provider rejection as bad_request (%s, %s)', (name, message) => {
    const error = makeError({ name, message, streamStage: 'response-stream' })
    expect(classifyError(error, 'openai')).toEqual({
      category: 'bad_request',
      i18nKey: 'error.diagnosis.bad_request',
      navTarget: '/settings/provider?id=openai'
    })
  })

  it.each([
    { name: null, message: piRefusal },
    {
      name: 'StreamError',
      message: 'Provider "network-proxy HTTP 400: local" cannot be routed through the internal gateway for pi agents'
    },
    { errorSource: 'local', message: `HTTP 400: ${piRefusal}` }
  ] as const)('keeps local Pi refusals generic ($message)', (refusal) => {
    const error = makeError({ ...refusal, streamStage: 'response-stream' })
    expect(classifyError(error, 'openai')).toEqual({
      category: 'unknown',
      i18nKey: 'error.diagnosis.unknown',
      navTarget: null
    })
  })

  it.each([
    [401, 'auth'],
    [403, 'permission'],
    [404, 'model'],
    [429, 'rate_limit'],
    [503, 'server']
  ] as const)('preserves structured HTTP %i over a 400-prefixed Pi refusal', (statusCode, category) => {
    const error = makeError({ statusCode, message: `HTTP 400: ${piRefusal}`, streamStage: 'response-stream' })
    expect(classifyError(error, 'openai')).toEqual({
      category,
      i18nKey: `error.diagnosis.${category}`,
      navTarget: category === 'server' ? null : '/settings/provider?id=openai'
    })
  })

  it.each([
    [401, 'auth'],
    [429, 'rate_limit'],
    [503, 'server']
  ] as const)('classifies HTTP %i failures during response streaming', (statusCode, category) => {
    expect(classifyError(makeError({ message: '', statusCode, streamStage: 'response-stream' })).category).toBe(
      category
    )
    expect(
      classifyError(
        makeRetryError({
          lastError: { name: 'AI_APICallError', statusCode },
          errors: [{ name: 'AI_APICallError', statusCode }],
          streamStage: 'response-stream'
        })
      ).category
    ).toBe(category)
  })

  // #24238: a provider's validation error without a structured status was shown as
  // "Response interrupted, check network stability or retry".
  it('reports a status-less provider validation error in the response stream as a request failure', () => {
    const message =
      '400 {"message":"Unexpected role \\"tool\\". Allowed roles are \\"user\\", \\"assistant\\" or \\"system\\"","type":"invalid_request_error","code":"bad_request"}'

    expect(
      classifyError(makeError({ name: 'StreamError', message, streamStage: 'response-stream' }), 'custom')
    ).toEqual({
      category: 'bad_request',
      i18nKey: 'error.diagnosis.bad_request',
      navTarget: '/settings/provider?id=custom'
    })
  })

  describe('per-prompt image count limits (#22185)', () => {
    const detail = 'At most 10 image(s) may be provided in one prompt. (parameter=image)'
    const expected = { category: 'payload', i18nKey: 'error.diagnosis.image_count_limit', navTarget: null }

    it.each([
      makeError({ message: '400: At most 8 images may be provided in one prompt, parameter=image' }),
      makeError({ message: `400: ${JSON.stringify({ error: { message: detail, code: 'bad_request' } })}` }),
      serializeError(
        new APICallError({
          statusCode: 400,
          message: 'Bad Request',
          responseBody: JSON.stringify({ error: { message: detail } }),
          url: 'https://provider.test/v1/chat/completions',
          requestBodyValues: {}
        })
      ),
      makeApiCallAttempt({ statusCode: 400, message: 'Bad Request', data: { error: { message: detail } } })
    ])('offers image-count recovery for the reported provider rejection', (error) => {
      expect(classifyError(error, 'nvidia')).toEqual(expected)
    })

    it('keeps recovery when the final retry still exceeds the image limit', () => {
      const terminal = makeApiCallAttempt({ statusCode: 400, message: detail, providerErrorCategory: 'bad_request' })
      expect(classifyError(makeCopiedRetry(detail, [terminal]), 'nvidia')).toEqual(expected)
    })

    it.each(['At most 8 files may be provided in one prompt', 'invalid image count', 'Image size exceeds 10 MB'])(
      'does not infer this specific limit from %s',
      (message) => {
        expect(classifyError(makeError({ statusCode: 400, message })).i18nKey).not.toBe(expected.i18nKey)
      }
    )

    it.each([
      { statusCode: 403, message: detail },
      { statusCode: 400, message: detail, providerErrorCategory: 'permission' },
      { statusCode: 400, message: `Forbidden. ${detail}` }
    ] as const)('keeps permission recovery ahead of quoted image limits', (overrides) => {
      expect(classifyError(makeError(overrides), 'nvidia').category).toBe('permission')
    })
  })

  it('explains an image aspect-ratio rejection and preserves its reported position', () => {
    const detail =
      "invalid params, messages[83]'s content[3] image's aspect ratio exceeds 200:1, please check your input (2013)"
    const expected = { category: 'payload', i18nKey: 'error.diagnosis.image_aspect_ratio', navTarget: null }
    const error = serializeError(
      new APICallError({
        message: 'Invalid parameters',
        statusCode: 400,
        url: 'https://provider.test/v1/chat/completions',
        requestBodyValues: {},
        responseBody: JSON.stringify({ error: { message: detail } })
      })
    )

    expect(classifyError(error, 'minimax')).toEqual(expected)
    expect(error.message).toContain("messages[83]'s content[3]")
    expect(classifyError(makeError({ message: `API Error: 400 (${detail})` }))).toEqual(expected)
    expect(classifyError(makeError({ message: detail, statusCode: 429 })).category).toBe('rate_limit')
  })

  it('routes DeepSeek Harness route ownership errors to local configuration from a marked response stream', () => {
    const message = 'DeepSeek Harness route cherry-studio-codemate-gateway is not owned by CodeMate'
    const error = makeError({ name: 'StreamError', message, streamStage: 'response-stream' })

    expect(classifyError(error, 'deepseek')).toEqual({
      category: 'dsh',
      i18nKey: 'error.diagnosis.dsh_route_conflict',
      navTarget: '/settings/local-agents?id=deepseek-harness'
    })
    expect(classifyError({ ...error, statusCode: 503 }, 'deepseek').category).toBe('server')
  })

  it('leaves app-owned guidance in control of a marked unknown error', () => {
    const error = makeError({ i18nKey: 'missing_finish_reason', streamStage: 'response-stream' })
    expect(classifyError(error).category).toBe('unknown')
    expect(error.i18nKey).toBe('missing_finish_reason')
  })

  // #26943: the main-process Cherry AI refusal carries the provider sign-in identity; Cherry AI signs in
  // from Account settings. The class sits behind `@application` (unresolvable here), so reproduce its `name`
  // and the identity fields `serializeError` forwards.
  const makeSignInRefusal = (providerId: string): SerializedError =>
    JSON.parse(
      JSON.stringify(
        serializeError(
          Object.assign(new Error('Sign in to Cherry AI to use this model'), {
            name: 'ModelUnavailableError',
            i18nKey: 'chat.provider_sign_in_required',
            providerId
          })
        )
      )
    )

  it('routes the built-in Cherry AI sign-in refusal to Account settings', () => {
    const error = { ...makeSignInRefusal('cherryai'), streamStage: 'response-stream' }

    expect(classifyError(error, 'cherryai')).toEqual({
      category: 'auth',
      i18nKey: 'chat.input.quota_notice.sign_in_required',
      navTarget: '/settings/profile'
    })
  })

  it.each(['copilot', 'openai-codex'])(
    'keeps provider sign-in recovery for %s on its provider settings page',
    (providerId) => {
      const error = { ...makeSignInRefusal(providerId), streamStage: 'response-stream' }

      expect(classifyError(error, providerId)).toEqual({
        category: 'auth',
        i18nKey: 'error.chat.provider_sign_in_required',
        navTarget: `/settings/provider?id=${encodeURIComponent(providerId)}`
      })
    }
  )

  it('uses the neutral diagnosis for a sign-in refusal without provider identity', () => {
    const error = makeError({
      name: 'ModelUnavailableError',
      message: 'Sign in to Cherry AI to use this model',
      streamStage: 'response-stream'
    })

    expect(classifyError(error, 'cherryai')).toEqual({
      category: 'unknown',
      i18nKey: 'error.diagnosis.unknown',
      navTarget: null
    })
  })

  const groqBody = `service_tier auto is not available for this org. You can check your plan at
[Billing - Plans](https://console.groq.com/settings/billing/plans), and upgrade to access the
required service tier.`
  it.each([
    makeError({ message: groqBody, statusCode: 400 }),
    makeError({
      message: 'Bad Request',
      statusCode: 400,
      responseBody: JSON.stringify({ error: { message: groqBody } }),
      data: { error: { message: groqBody } }
    }),
    makeCopiedRetry(groqBody, [
      makeApiCallAttempt({ statusCode: 400, responseBody: JSON.stringify({ error: { message: groqBody } }) })
    ])
  ])('routes a Groq tier refusal to permission recovery: %s', (error) => {
    expect(classifyError(error, 'groq')).toMatchObject({
      category: 'permission',
      i18nKey: 'error.diagnosis.permission',
      navTarget: '/settings/provider?id=groq'
    })
  })

  it('uses the parse diagnosis for a serialized unresolved tool call', () => {
    expect(
      classifyError(
        makeError({
          name: 'AI_InvalidResponseDataError',
          message: "Expected 'function.name' to be a string."
        }),
        'custom'
      )
    ).toMatchObject({
      category: 'parse',
      i18nKey: 'error.diagnosis.parse',
      navTarget: null
    })
  })

  it.each([
    [new Error('OpenAI API key is missing. Pass it using the apiKey parameter.'), 'auth'],
    [
      Object.assign(new Error('Forbidden'), {
        statusCode: 403,
        responseBody: '{"error":{"message":"insufficient_user_quota"}}'
      }),
      'quota'
    ],
    [Object.assign(new Error('Too many requests'), { status: 429 }), 'rate_limit'],
    [{ name: 'Error', message: 'Process exited', stack: null, claudeCodeExitCategory: 'proxy' }, 'proxy'],
    ['net::ERR_INTERNET_DISCONNECTED', 'network'],
    ['DeepSeek Harness startup timed out', 'dsh'],
    ['DeepSeek Harness Web UI is unavailable', 'dsh'],
    ['DeepSeek Harness exited before it was ready (code 1, signal null)', 'dsh'],
    ['DeepSeek Harness failed during startup', 'dsh'],
    ['Unexplained failure', 'unknown']
  ] as const)('preserves the diagnosis when a thrown value enters a toast (%s)', (error, category) => {
    expect(classifyError(serializeToastError(error)).category).toBe(category)
  })
  describe('DSH startup guidance boundaries', () => {
    // Config-class DeepSeek Harness failures must NOT get retry/restart startup guidance. #21912
    it.each([
      'The selected DeepSeek Harness model is disabled',
      'DeepSeek Harness is not installed',
      'DeepSeek Harness startup was cancelled'
    ])('does not misclassify config-class failure %s as a retryable startup failure', (text) => {
      expect(classifyError({ name: 'Error', message: text, stack: null }).category).toBe('unknown')
    })

    it('keeps plain network timeouts on the network category', () => {
      expect(classifyError({ name: 'Error', message: 'Request timed out', stack: null }).category).toBe('network')
    })
  })
  it.each([
    ['auth', '/settings/provider?id=anthropic'],
    ['model', '/settings/provider?id=anthropic'],
    ['rate_limit', '/settings/provider?id=anthropic'],
    ['network', '/settings/general'],
    ['mcp', '/app/marketplace/mcp'],
    ['unknown', null]
  ] as const)('uses an explicit Claude Code %s exit category', (category, navTarget) => {
    expect(
      classifyError(
        {
          name: 'ClaudeCodeProcessExitError',
          message: 'Claude Code process exited with code 1',
          stack: null,
          claudeCodeExitCategory: category
        },
        'anthropic'
      )
    ).toMatchObject({ category, navTarget })
  })

  it('falls back to the message when the exit category is not one the app knows', () => {
    const result = classifyError(
      makeError({ message: 'HTTP 429 too many requests', claudeCodeExitCategory: 'sandbox_denied' }),
      'anthropic'
    )
    expect(result.category).toBe('rate_limit')
  })

  it('routes ACP local-agent Authentication required errors (without HTTP status or API key mention) to local_agent_auth', () => {
    expect(classifyError(makeError({ message: 'Authentication required: Authentication is required.' }))).toEqual({
      category: 'auth',
      i18nKey: 'error.diagnosis.local_agent_auth',
      navTarget: '/settings/provider'
    })

    // HTTP 401 or explicit API key mentions keep the standard auth diagnosis.
    expect(classifyError(makeError({ message: 'Authentication required', statusCode: 401 }))).toMatchObject({
      category: 'auth',
      i18nKey: 'error.diagnosis.auth'
    })
    expect(
      classifyError(makeError({ message: 'Authentication required', statusCode: undefined }), 'openai')
    ).toMatchObject({ category: 'auth', i18nKey: 'error.diagnosis.auth' })
  })

  it('routes LOCAL_AGENT_HOST_REQUIRED errors (top-level or nested) to local_agent_host_required', () => {
    expect(
      classifyError(
        makeError({
          code: 'LOCAL_AGENT_HOST_REQUIRED',
          message: 'ZCode requires ZCode Desktop / zcode CLI to be installed (or configured via ZCODE_BIN).'
        })
      )
    ).toEqual({
      category: 'unknown',
      i18nKey: 'error.diagnosis.local_agent_host_required',
      navTarget: '/settings/provider'
    })

    expect(
      classifyError(makeCopiedRetry('Agent host missing', [makeError({ code: 'LOCAL_AGENT_HOST_REQUIRED' })]))
    ).toEqual({
      category: 'unknown',
      i18nKey: 'error.diagnosis.local_agent_host_required',
      navTarget: '/settings/provider'
    })
  })

  it('returns unknown for undefined error', () => {
    const result = classifyError(undefined)
    expect(result.category).toBe('unknown')
  })

  it('returns unknown for empty error', () => {
    const result = classifyError(makeError({ message: '' }))
    expect(result.category).toBe('unknown')
  })

  // Wrapped errors — RetryError itself carries no status; the terminal lastError does.
  it.each([
    [401, 'auth'],
    [429, 'rate_limit'],
    [503, 'server']
  ])('classifies a retry error wrapping %i as %s', (statusCode, category) => {
    const wrapped = classifyError(
      makeRetryError({
        lastError: { name: 'AI_APICallError', statusCode },
        errors: [{ name: 'AI_APICallError', statusCode }]
      })
    )
    expect(wrapped.category).toBe(category)
  })

  it('diagnoses an earlier attempt when the last one says nothing', () => {
    const result = classifyError(
      makeRetryError({
        lastError: { name: 'AI_APICallError' },
        errors: [{ name: 'AI_APICallError', statusCode: 401 }, { name: 'AI_APICallError' }]
      })
    )
    expect(result.category).toBe('auth')
  })

  it('prefers an earlier specific diagnosis over the last attempt generic recovery', () => {
    const result = classifyError(
      makeRetryError({
        lastError: { name: 'AI_APICallError', statusCode: 400 },
        errors: [
          { name: 'AI_APICallError', statusCode: 401 },
          { name: 'AI_APICallError', statusCode: 400 }
        ]
      }),
      'openai'
    )

    expect(result.category).toBe('auth')
    expect(result.navTarget).toBe('/settings/provider?id=openai')
  })

  it('keeps the outer classification when the wrapper itself is diagnosable', () => {
    const result = classifyError(
      makeRetryError({
        message: 'rate limit exceeded',
        lastError: { name: 'AI_APICallError', statusCode: 401 },
        errors: [{ name: 'AI_APICallError', statusCode: 401 }]
      })
    )
    expect(result.category).toBe('rate_limit')
  })

  // Copied terminal phrase must not hide a structured HTTP 5xx on lastError.
  it.each(['unauthorized', 'insufficient_balance', 'too many requests', 'model_not_found', 'fetch failed'])(
    'classifies a retry wrapper that copied "%s" as server when the terminal attempt is HTTP 503',
    (phrase) => {
      const error = makeCopiedRetry(phrase, [
        makeApiCallAttempt({ statusCode: 401, providerErrorCategory: 'auth', message: 'unauthorized' }),
        makeApiCallAttempt({ statusCode: 429, providerErrorCategory: 'rate_limit', message: 'too many requests' }),
        makeApiCallAttempt({ statusCode: 503, providerErrorCategory: 'server', message: phrase })
      ])

      expect(classifyError(error, 'openai')).toMatchObject({
        category: 'server',
        i18nKey: 'error.diagnosis.server',
        navTarget: null
      })
    }
  )

  it('reads a string terminal status the same way as a numeric 503', () => {
    const byStatusCode = makeCopiedRetry('unauthorized', [
      makeApiCallAttempt({ statusCode: '503', message: 'unauthorized' })
    ])
    const byStatus = makeCopiedRetry('unauthorized', [makeApiCallAttempt({ status: '503', message: 'unauthorized' })])

    expect(classifyError(byStatusCode).category).toBe('server')
    expect(classifyError(byStatus).category).toBe('server')
  })

  it.each([
    [500, 'server'],
    [599, 'server'],
    [499, 'auth'],
    [600, 'auth']
  ] as const)('treats terminal HTTP %i as %s when the wrapper only copied "unauthorized"', (statusCode, category) => {
    const error = makeCopiedRetry('unauthorized', [makeApiCallAttempt({ statusCode, message: 'unauthorized' })])

    expect(classifyError(error).category).toBe(category)
  })

  it('does not let an earlier HTTP 503 override a terminal 401 or 429', () => {
    const terminalUnauthorized = makeCopiedRetry('rate limit exceeded', [
      makeApiCallAttempt({ statusCode: 503, providerErrorCategory: 'server', message: 'Service Unavailable' }),
      makeApiCallAttempt({ statusCode: 401, providerErrorCategory: 'auth', message: 'unauthorized' })
    ])
    const terminalRateLimit = makeCopiedRetry('too many requests', [
      makeApiCallAttempt({ statusCode: 503, providerErrorCategory: 'server', message: 'Service Unavailable' }),
      makeApiCallAttempt({ statusCode: 429, providerErrorCategory: 'rate_limit', message: 'too many requests' })
    ])

    expect(classifyError(terminalUnauthorized).category).toBe('auth')
    expect(classifyError(terminalRateLimit).category).toBe('rate_limit')
  })

  it('keeps outer status, provider category, Claude category, and finishReason ahead of a terminal 503', () => {
    const terminalServer = [
      makeApiCallAttempt({ statusCode: 503, providerErrorCategory: 'server', message: 'unauthorized' })
    ]

    expect(
      classifyError(makeCopiedRetry('too many requests', terminalServer, { statusCode: 401 }), 'openai')
    ).toMatchObject({
      category: 'auth',
      navTarget: '/settings/provider?id=openai'
    })
    expect(classifyError(makeCopiedRetry('too many requests', terminalServer, { status: '403' })).category).toBe(
      'permission'
    )
    expect(
      classifyError(makeCopiedRetry('unauthorized', terminalServer, { providerErrorCategory: 'quota' })).category
    ).toBe('quota')
    expect(
      classifyError(makeCopiedRetry('unauthorized', terminalServer, { claudeCodeExitCategory: 'mcp' })).category
    ).toBe('mcp')
    expect(
      classifyError(makeCopiedRetry('blocked by safety', terminalServer, { finishReason: 'SAFETY' })).category
    ).toBe('content')
  })

  it('keeps an outer HTTP 503 ahead of a terminal 401 and a copied unauthorized phrase', () => {
    const error = makeCopiedRetry('unauthorized', [makeApiCallAttempt({ statusCode: 401, message: 'unauthorized' })], {
      statusCode: 503
    })

    expect(classifyError(error).category).toBe('server')
  })

  it('lets a terminal HTTP 503 outrank message-only safety text', () => {
    const error = makeCopiedRetry('blocked by safety', [
      makeApiCallAttempt({ statusCode: 503, providerErrorCategory: 'server', message: 'blocked by safety' })
    ])

    expect(classifyError(error).category).toBe('server')
  })

  it('keeps message-only MCP, OCR, and transport categories without a terminal HTTP 5xx', () => {
    expect(
      classifyError(
        makeCopiedRetry('MCP error: service unavailable', [
          makeApiCallAttempt({ message: 'MCP error: service unavailable' })
        ])
      ).category
    ).toBe('mcp')
    expect(
      classifyError(
        makeCopiedRetry('OCR service unavailable', [makeApiCallAttempt({ message: 'OCR service unavailable' })])
      ).category
    ).toBe('ocr')
    expect(
      classifyError(makeCopiedRetry('fetch failed', [makeApiCallAttempt({ message: 'fetch failed' })])).category
    ).toBe('network')
    expect(
      classifyError(
        makeCopiedRetry('net::ERR_PROXY_CONNECTION_FAILED', [
          makeApiCallAttempt({ message: 'net::ERR_PROXY_CONNECTION_FAILED' })
        ])
      ).category
    ).toBe('proxy')
  })

  it('lets a terminal HTTP 503 outrank a copied MCP phrase', () => {
    const error = makeCopiedRetry('MCP error: service unavailable', [
      makeApiCallAttempt({
        statusCode: 503,
        providerErrorCategory: 'server',
        message: 'MCP error: service unavailable'
      })
    ])

    expect(classifyError(error).category).toBe('server')
  })

  it.each([
    ['direct', makeError({ statusCode: 400 })],
    [
      'retry-wrapped',
      makeRetryError({
        lastError: { name: 'AI_APICallError', statusCode: 400 },
        errors: [{ name: 'AI_APICallError', statusCode: 400 }]
      })
    ]
  ])('identifies a %s HTTP 400 as a failed request with provider settings recovery', (_kind, error) => {
    const result = classifyError(error, 'openai')

    expect(result.category).toBe('bad_request')
    expect(result.i18nKey).toBe('error.diagnosis.bad_request')
    expect(result.navTarget).toBe('/settings/provider?id=openai')
  })

  it('encodes the provider id in the generic HTTP 400 recovery target', () => {
    const result = classifyError(makeError({ statusCode: 400 }), 'gateway&fallback#beta')

    expect(result.navTarget).toBe('/settings/provider?id=gateway%26fallback%23beta')
  })

  // The provider rejected the request body (#22164). That is a request-side failure, so it
  // must not be diagnosed as "AI returned an invalid response, retry or switch model".
  it('diagnoses a rejected request body as a request failure, not invalid AI content', () => {
    const result = classifyError(
      makeError({ statusCode: 400, message: 'Failed to parse request body', responseBody: 'Bad Request' }),
      'openai'
    )

    expect(result.category).toBe('bad_request')
    expect(result.i18nKey).toBe('error.diagnosis.bad_request')
    expect(result.navTarget).toBe('/settings/provider?id=openai')
  })

  // Auth
  it('classifies 401 as auth', () => {
    const result = classifyError(makeError({ statusCode: 401 }))
    expect(result.category).toBe('auth')
  })

  it('classifies 401 as auth with providerId in navTarget', () => {
    const result = classifyError(makeError({ statusCode: 401 }), 'openai')
    expect(result.category).toBe('auth')
  })

  it.each([
    ['direct chat', (message: string) => makeError({ statusCode: 403, message })],
    ['Claude Code', (message: string) => makeError({ statusCode: 403, message: `API Error: 403 ${message}` })],
    ['a runtime that drops the status', (message: string) => makeError({ message: `403: ${message}` })]
  ])('explains an upstream gateway 403 relayed by %s', (_label, relay) => {
    expect(classifyError(relay(PROXY_403_ERROR_MESSAGE), 'custom')).toEqual({
      category: 'permission',
      i18nKey: 'error.diagnosis.gateway_rejected',
      navTarget: null
    })
    expect(classifyError(relay(PROXY_403_LARGE_REQUEST_ERROR_MESSAGE), 'custom')).toEqual({
      category: 'payload',
      i18nKey: 'error.diagnosis.gateway_rejected_too_large',
      navTarget: null
    })
  })

  // The wrapper keeps the raw provider text; only the serialized attempts carry the gateway message.
  it('explains an upstream gateway 403 that ended a retry, but not one from an earlier attempt', () => {
    const attempt = (statusCode: number, responseBody: string, requestBodyValues: unknown = {}) =>
      new APICallError({
        message: 'Forbidden',
        url: 'https://gateway.example.com/v1/chat/completions',
        requestBodyValues,
        statusCode,
        responseBody
      })
    const classifyRetry = (...errors: APICallError[]) =>
      classifyError(
        serializeError(
          new RetryError({
            message: 'Failed after 2 attempts. Last error: Forbidden',
            reason: 'errorNotRetryable',
            errors
          })
        ),
        'custom'
      )
    const busy = attempt(503, '{"error":{"message":"Service unavailable"}}')
    const html = '<html><h1>403 Forbidden</h1></html>'

    expect(classifyRetry(busy, attempt(403, html))).toEqual({
      category: 'permission',
      i18nKey: 'error.diagnosis.gateway_rejected',
      navTarget: null
    })
    expect(classifyRetry(busy, attempt(403, html, { image: 'a'.repeat(1024 * 1024) }))).toEqual({
      category: 'payload',
      i18nKey: 'error.diagnosis.gateway_rejected_too_large',
      navTarget: null
    })
    expect(classifyRetry(attempt(403, html), attempt(401, '{"error":{"message":"Invalid API key"}}')).category).toBe(
      'auth'
    )
  })

  // Permission — 403 means the key was accepted, so it must not read as "invalid API key".
  it('classifies 403 as permission, not auth', () => {
    const result = classifyError(makeError({ statusCode: 403 }), 'openai')
    expect(result.category).toBe('permission')
  })

  it('classifies a 403 with billing signals as quota, not permission', () => {
    const result = classifyError(makeError({ statusCode: 403, responseBody: '{"detail":"insufficient balance"}' }))
    expect(result.category).toBe('quota')
  })

  it('classifies a 403 unsupported-country response as region', () => {
    const result = classifyError(
      makeError({
        statusCode: 403,
        message: 'Country, region, or territory not supported (unsupported_country_region_territory)'
      })
    )
    expect(result.category).toBe('region')
  })

  it('classifies a service unavailable in the user region as region', () => {
    const result = classifyError(makeError({ message: 'This service is not available in your region' }))
    expect(result.category).toBe('region')
  })

  it('does not classify an unavailable account plan as region', () => {
    const result = classifyError(
      makeError({ message: 'This model is not available in your account, please upgrade your plan' })
    )
    expect(result.category).not.toBe('region')
  })

  it('classifies invalid_api_key message as auth', () => {
    const result = classifyError(makeError({ message: 'invalid_api_key: key is expired' }))
    expect(result.category).toBe('auth')
  })

  it('classifies a plain invalid API key message as auth', () => {
    const result = classifyError(makeError({ message: 'Invalid API key' }))
    expect(result.category).toBe('auth')
  })

  it('classifies forbidden message as permission', () => {
    const result = classifyError(makeError({ message: 'Forbidden: access denied' }))
    expect(result.category).toBe('permission')
  })

  // An OCR-fallback failure must not be re-owned by the chat provider: even when the
  // failing OCR processor's diagnostic carries auth-flavored tokens, the error text is
  // the generic non-vision headline, so recovery never points at provider settings (#20343).
  it('keeps an app-owned non-vision OCR error out of the provider auth routing', () => {
    const result = classifyError(
      makeError({
        name: 'NonVisionImageOcrError',
        i18nKey: 'image_unreadable_for_non_vision_model',
        message:
          "The selected model isn't configured for image input, and Cherry Studio couldn't extract readable text from the attachment. Enable Vision for this model in Provider Settings, choose another vision-capable model, or remove the image and try again."
      }),
      'anthropic'
    )
    expect(result.category).not.toBe('auth')
    expect(result.navTarget).toBeNull()
  })

  // Model
  it('classifies 404 as model', () => {
    const result = classifyError(makeError({ statusCode: 404 }))
    expect(result.category).toBe('model')
  })

  it('classifies model_not_found message as model', () => {
    const result = classifyError(makeError({ message: 'model_not_found: gpt-5' }))
    expect(result.category).toBe('model')
  })

  it('classifies a stale assistant model resolution failure as model', () => {
    const result = classifyError(
      makeError({ message: 'Cannot resolve modelId: not in request and assistant has no model' })
    )

    expect(result.category).toBe('model')
  })

  it('classifies a missing configured model id as model', () => {
    const result = classifyError(makeError({ message: "Model with id 'provider/model' not found" }))

    expect(result.category).toBe('model')
  })

  // #22571: main rejects a stale assistant-bound model before calling the provider. Falling through
  // to the unknown-text fallback labelled it `bad_request` ("check your request parameters").
  it.each([
    ['Cannot resolve modelId: not in request and assistant has no model'],
    ['Cannot resolve providerId: not in request and assistant has no model']
  ])('classifies the local model resolution failure %s as model', (message) => {
    const result = classifyError(makeError({ message }))

    expect(result.category).toBe('model')
    expect(result.i18nKey).toBe('error.diagnosis.model')
    expect(result.navTarget).toBe('/settings/provider')
  })

  // Format 4: DataApiErrorFactory.notFound('Model', 'provider/model')
  it('classifies DataApiError notFound for model as model with extracted id', () => {
    const result = classifyError(makeError({ message: "Model with id 'ollama/qwen2.5-14b-instruct' not found" }))

    expect(result.category).toBe('model')
    expect(result.i18nKey).toBe('error.diagnosis.model')
    expect(result.navTarget).toBe('/settings/provider')
  })

  // #25414: ProviderService.assertProviderAvailable throws DataApiErrorFactory.notFound('Provider', id).
  // Even when a Work conversation stream attaches streamStage: 'response-stream', it must classify as
  // model and route to provider settings instead of falling back to the stream/network interruption banner.
  it('classifies a missing provider error as model even when marked as response-stream', () => {
    const result = classifyError(
      makeError({
        name: 'DataApiError',
        message: "Provider with id 'deleted-provider' not found",
        streamStage: 'response-stream'
      })
    )

    expect(result).toEqual({
      category: 'model',
      i18nKey: 'error.diagnosis.model',
      navTarget: '/settings/provider'
    })
  })

  it('preserves apostrophe-containing provider IDs through the serialized Work error path', () => {
    const serialized = JSON.parse(
      JSON.stringify({
        ...serializeError(DataApiErrorFactory.notFound('Provider', "team's-relay")),
        streamStage: 'response-stream'
      })
    ) as SerializedError

    expect(getLocalModelResolutionFailure(serialized)).toEqual({ providerId: "team's-relay" })
    expect(classifyError(serialized, "team's-relay")).toEqual({
      category: 'model',
      i18nKey: 'error.diagnosis.model',
      navTarget: '/settings/provider'
    })
  })

  it.each([
    [402, 'quota'],
    [429, 'rate_limit']
  ] as const)(
    'preserves HTTP %i diagnosis across serialization when gateway text mimics missing provider',
    (statusCode, expectedCategory) => {
      const apiError = new APICallError({
        message: "Provider with id 'custom-1' not found",
        url: 'https://gateway.example.com/v1/chat/completions',
        requestBodyValues: {},
        statusCode,
        responseBody: JSON.stringify({ error: { message: "Provider with id 'custom-1' not found" } })
      })
      const serialized = JSON.parse(JSON.stringify(serializeError(apiError))) as SerializedError

      expect(getLocalModelResolutionFailure(serialized)).toBeNull()
      expect(classifyError(serialized).category).toBe(expectedCategory)
    }
  )

  // Rate limit
  it('classifies 429 as rate_limit', () => {
    const result = classifyError(makeError({ statusCode: 429 }))
    expect(result.category).toBe('rate_limit')
  })

  it('classifies rate_limit message as rate_limit', () => {
    const result = classifyError(makeError({ message: 'rate limit exceeded' }))
    expect(result.category).toBe('rate_limit')
  })

  it('classifies too many requests as rate_limit', () => {
    const result = classifyError(makeError({ message: 'Too many requests' }))
    expect(result.category).toBe('rate_limit')
  })

  // Quota
  it('classifies insufficient_quota message as quota', () => {
    const result = classifyError(makeError({ message: 'insufficient_quota' }))
    expect(result.category).toBe('quota')
  })

  it('classifies insufficient_balance message as quota', () => {
    const result = classifyError(makeError({ message: 'insufficient_balance' }))
    expect(result.category).toBe('quota')
  })

  it('does not classify insufficient permissions as quota', () => {
    const result = classifyError(makeError({ message: 'insufficient permissions' }))
    expect(result.category).not.toBe('quota')
  })

  it('prefers quota over rate_limit when both signals appear', () => {
    const result = classifyError(makeError({ statusCode: 429, message: 'rate limit: insufficient_balance' }))
    expect(result.category).toBe('quota')
  })

  it('reads quota signals from responseBody before classifying a 429', () => {
    const result = classifyError(
      makeError({
        statusCode: 429,
        message: 'Rate limit exceeded',
        responseBody: '{"error":{"type":"insufficient_quota","code":"billing_hard_limit_reached"}}'
      })
    )
    expect(result.category).toBe('quota')
  })

  it('reads quota signals from structured data', () => {
    const result = classifyError(
      makeError({
        statusCode: 429,
        message: 'Rate limit exceeded',
        data: { error: { code: 'billing_hard_limit_reached' } }
      })
    )
    expect(result.category).toBe('quota')
  })

  it('classifies HTTP 402 as quota', () => {
    const result = classifyError(makeError({ statusCode: 402, message: 'Payment Required' }))
    expect(result.category).toBe('quota')
  })

  it('classifies a serialized native 402 INSUFFICIENT_TOKENS rejection from its executionFailure', () => {
    const providerMessage =
      'Баланс токенов исчерпан. Пополните баланс, чтобы продолжить. Списания за этот запрос не было. ID запроса: fixture-request-id.'
    const nativeError = Object.assign(
      new Error(`402: ${JSON.stringify({ error: { code: 'INSUFFICIENT_TOKENS', message: providerMessage } })}`),
      { reason: 'model-error' }
    )
    const serialized = JSON.parse(JSON.stringify(serializeError(nativeError))) as SerializedError
    expect(serialized.statusCode).toBeUndefined()
    const executionFailure = toExecutionFailure(serialized, 'fixture-provider::fixture-model')
    expect(executionFailure.failure).toMatchObject({
      reasonCode: 'quota',
      source: { layer: 'provider' },
      context: { statusCode: 402, providerId: 'fixture-provider' }
    })
    const persisted = { ...serialized, executionFailure } as SerializedError

    expect(classifyError(persisted, 'fixture-provider')).toEqual({
      category: 'quota',
      i18nKey: 'error.diagnosis.quota',
      navTarget: '/settings/provider?id=fixture-provider'
    })
    const russianOnly = { ...persisted, message: providerMessage }
    expect(classifyError(russianOnly, 'fixture-provider')).toEqual({
      category: 'quota',
      i18nKey: 'error.diagnosis.quota',
      navTarget: '/settings/provider?id=fixture-provider'
    })
    const withoutExecutionFailure = { ...serialized, message: providerMessage }
    expect(classifyError(withoutExecutionFailure, 'fixture-provider')).toEqual({
      category: 'unknown',
      i18nKey: 'error.diagnosis.unknown',
      navTarget: null
    })
  })

  // Network
  it('classifies econnrefused as network', () => {
    const result = classifyError(makeError({ message: 'connect ECONNREFUSED 127.0.0.1:443' }))
    expect(result.category).toBe('network')
  })

  it('offers network recovery for the embedded runtime connection code', () => {
    expect(classifyError(makeError({ message: 'API Error: Unable to connect to API (ConnectionRefused)' }))).toEqual({
      category: 'network',
      i18nKey: 'error.diagnosis.network',
      navTarget: '/settings/general'
    })
  })

  it('does not infer a network failure from explanatory connection prose in provider data', () => {
    const result = classifyError(
      makeError({
        responseBody: 'The provider explains how to open a connection.',
        data: { detail: 'The guide discusses connection refused errors.' }
      })
    )

    expect(result.category).toBe('unknown')
  })

  it('classifies timeout as network', () => {
    const result = classifyError(makeError({ message: 'Request timeout after 30000ms' }))
    expect(result.category).toBe('network')
  })

  it('classifies a timed-out request as network', () => {
    const result = classifyError(makeError({ message: 'Request timed out' }))
    expect(result.category).toBe('network')
  })

  it('classifies fetch failed as network', () => {
    const result = classifyError(makeError({ message: 'fetch failed' }))
    expect(result.category).toBe('network')
  })

  it('classifies MCP timeout as mcp instead of network', () => {
    const result = classifyError(makeError({ message: 'MCP server timeout after 30000ms' }))
    expect(result.category).toBe('mcp')
  })

  it('classifies OCR timeout as ocr instead of network', () => {
    const result = classifyError(makeError({ message: 'OCR engine timeout' }))
    expect(result.category).toBe('ocr')
  })

  // Narrow and provider-specific variants
  it('classifies an Anthropic long prompt as context_length', () => {
    const result = classifyError(makeError({ message: 'prompt is too long: 200000 tokens > 199999' }))
    expect(result.category).toBe('context_length')
  })

  it('classifies a context window error as context_length', () => {
    const result = classifyError(makeError({ message: 'request exceeds the context window of this model' }))
    expect(result.category).toBe('context_length')
  })

  it('classifies ECONNRESET as stream', () => {
    const result = classifyError(makeError({ message: 'socket hang up: ECONNRESET' }))
    expect(result.category).toBe('stream')
  })

  it('does not classify a bare stream mention as stream', () => {
    const result = classifyError(makeError({ message: 'stream not supported by this model' }))
    expect(result.category).not.toBe('stream')
  })

  it('classifies an unexpected token response as parse', () => {
    const result = classifyError(makeError({ message: "Unexpected token '<' in JSON at position 0" }))
    expect(result.category).toBe('parse')
  })

  it('does not classify a bare JSON mention as parse', () => {
    const result = classifyError(makeError({ message: 'max_tokens must be a valid JSON number' }))
    expect(result.category).not.toBe('parse')
  })

  it('classifies a deprecated model as deprecated', () => {
    const result = classifyError(makeError({ message: 'This model has been deprecated, please upgrade' }))
    expect(result.category).toBe('deprecated')
  })

  it('does not classify a deprecated parameter as a deprecated model', () => {
    const result = classifyError(
      makeError({ message: 'Warning: parameter max_tokens is deprecated, use max_completion_tokens' })
    )
    expect(result.category).not.toBe('deprecated')
  })

  it('classifies an overloaded provider as server', () => {
    const result = classifyError(makeError({ statusCode: 529, message: 'Overloaded' }))
    expect(result.category).toBe('server')
  })

  it('classifies a provider content-filter rejection without a settings target', () => {
    expect(
      classifyError(
        makeError({
          statusCode: 400,
          providerId: 'openai',
          message: 'This request was blocked by our content filtering policy. Please revise your message.'
        }),
        'openai'
      )
    ).toEqual({ category: 'content', i18nKey: 'error.diagnosis.content', navTarget: null })
  })

  // Content filter
  it('classifies 400 + content_filter as content', () => {
    const result = classifyError(makeError({ statusCode: 400, message: 'content_filter triggered' }))
    expect(result.category).toBe('content')
  })

  it('classifies content_filter without a status', () => {
    const result = classifyError(makeError({ message: 'content_filter triggered' }))
    expect(result.category).toBe('content')
  })

  it('classifies a structured SAFETY finish reason as content', () => {
    const result = classifyError(makeError({ message: 'no object generated', finishReason: 'SAFETY' }))
    expect(result.category).toBe('content')
  })

  it('classifies a structured RECITATION finish reason as content', () => {
    const result = classifyError(makeError({ message: 'no object generated', finishReason: 'RECITATION' }))
    expect(result.category).toBe('content')
  })

  it.each([
    'Compaction failed: Summarization failed: Provider finish_reason: content_filter',
    'Summarization failed: Provider finish_reason: content_filter'
  ])('classifies compaction content filter rejection specifically: %s', (message) => {
    expect(classifyError(makeError({ message, providerId: 'openai' }), 'openai')).toEqual({
      category: 'content',
      i18nKey: 'error.diagnosis.compaction_content_filtered',
      navTarget: null
    })
  })

  it('classifies tagged compaction_content_filtered errors specifically', () => {
    expect(
      classifyError(
        makeError({
          message: 'Compaction failed: Summarization failed: Provider finish_reason: content_filter',
          i18nKey: 'compaction_content_filtered'
        })
      )
    ).toEqual({
      category: 'content',
      i18nKey: 'error.diagnosis.compaction_content_filtered',
      navTarget: null
    })
  })

  it('keeps ordinary content_filter rejections on the generic content diagnosis', () => {
    expect(classifyError(makeError({ message: 'Provider finish_reason: content_filter' }))).toEqual({
      category: 'content',
      i18nKey: 'error.diagnosis.content',
      navTarget: null
    })
  })

  it.each([
    'Compaction failed: Summarization failed: context_length_exceeded',
    'Compaction failed: Summarization failed: 400 Bad Request',
    'Compaction failed: Summarization failed: 429 rate_limit_exceeded'
  ])('does not misclassify non-content compaction errors as content filtered: %s', (message) => {
    expect(classifyError(makeError({ message })).i18nKey).not.toBe('error.diagnosis.compaction_content_filtered')
  })

  // Server
  it('classifies 500 as server', () => {
    const result = classifyError(makeError({ statusCode: 500 }))
    expect(result.category).toBe('server')
  })

  it('classifies 503 as server', () => {
    const result = classifyError(makeError({ statusCode: 503 }))
    expect(result.category).toBe('server')
  })

  it('classifies a 503 with a transport-looking message as server', () => {
    const result = classifyError(makeError({ statusCode: 503, message: 'fetch failed' }))
    expect(result.category).toBe('server')
  })

  it('keeps a provider 503 server classification ahead of feature text', () => {
    const result = classifyError(makeError({ statusCode: 503, message: 'MCP error: service unavailable' }))
    expect(result.category).toBe('server')
  })

  // Knowledge
  it('classifies embedding error as knowledge', () => {
    const result = classifyError(makeError({ message: 'embedding model failed' }))
    expect(result.category).toBe('knowledge')
  })

  it('classifies knowledge base error as knowledge', () => {
    const result = classifyError(makeError({ message: 'knowledge base not found' }))
    expect(result.category).toBe('knowledge')
  })

  it('does not match plain "knowledge" without "base"', () => {
    const result = classifyError(makeError({ message: 'some knowledge issue' }))
    expect(result.category).not.toBe('knowledge')
  })

  // OCR
  it('classifies ocr error', () => {
    const result = classifyError(makeError({ message: 'OCR engine not initialized' }))
    expect(result.category).toBe('ocr')
  })

  // MCP
  it('classifies mcp server error', () => {
    const result = classifyError(makeError({ message: 'MCP server failed to start' }))
    expect(result.category).toBe('mcp')
  })

  it('classifies mcp connection error', () => {
    const result = classifyError(makeError({ message: 'MCP connection refused' }))
    expect(result.category).toBe('mcp')
  })

  it('does not match plain "mcp" without qualifier', () => {
    const result = classifyError(makeError({ message: 'something mcp related' }))
    expect(result.category).not.toBe('mcp')
  })

  // Proxy — live Chromium net.fetch / undici / https-proxy-agent strings, not guessed English.
  it('classifies Chromium ERR_PROXY_CONNECTION_FAILED as proxy', () => {
    const result = classifyError(makeError({ message: 'net::ERR_PROXY_CONNECTION_FAILED' }))
    expect(result.category).toBe('proxy')
  })

  it('classifies Chromium ERR_PROXY_AUTH_REQUESTED as proxy', () => {
    const result = classifyError(makeError({ message: 'net::ERR_PROXY_AUTH_REQUESTED' }))
    expect(result.category).toBe('proxy')
  })

  // Electron net.fetch surfaces mandatory PAC failure as this Chromium code, not ERR_PROXY_*.
  it('classifies Chromium ERR_MANDATORY_PROXY_CONFIGURATION_FAILED as proxy', () => {
    const result = classifyError(makeError({ message: 'net::ERR_MANDATORY_PROXY_CONFIGURATION_FAILED' }))
    expect(result.category).toBe('proxy')
  })

  it('classifies a Chromium socket-to-proxies failure as proxy', () => {
    const result = classifyError(
      makeError({ message: 'Failed to establish a socket connection to proxies: PROXY 127.0.0.1:7890' })
    )
    expect(result.category).toBe('proxy')
  })

  it('classifies an undici ProxyAgent CONNECT failure as proxy', () => {
    const result = classifyError(makeError({ message: 'Proxy response (407) !== 200 when HTTP Tunneling' }))
    expect(result.category).toBe('proxy')
  })

  it('classifies an https-proxy-agent CONNECT close as proxy', () => {
    const result = classifyError(makeError({ message: 'Proxy connection ended before receiving CONNECT response' }))
    expect(result.category).toBe('proxy')
  })

  it('still classifies a SOCKS failure as proxy', () => {
    const result = classifyError(makeError({ message: 'Socks5 proxy rejected connection' }))
    expect(result.category).toBe('proxy')
  })

  it('still classifies a certificate failure as proxy', () => {
    const result = classifyError(makeError({ message: 'unable to verify the first certificate' }))
    expect(result.category).toBe('proxy')
  })

  it('classifies Chromium ERR_SSL_CLIENT_AUTH_CERT_NEEDED as proxy', () => {
    const result = classifyError(makeError({ message: 'net::ERR_SSL_CLIENT_AUTH_CERT_NEEDED' }))
    expect(result.category).toBe('proxy')
  })

  it('does not match plain "proxy" without qualifier', () => {
    const result = classifyError(makeError({ message: 'something proxy related' }))
    expect(result.category).not.toBe('proxy')
  })

  it('does not classify reverse-proxy configuration as a proxy transport failure', () => {
    const result = classifyError(makeError({ message: 'reverse proxies are configured' }))
    expect(result.category).not.toBe('proxy')
  })

  it('does not classify proxying prose as a proxy transport failure', () => {
    const result = classifyError(makeError({ message: 'proxying requests through a local gateway' }))
    expect(result.category).not.toBe('proxy')
  })

  it('does not treat an unrelated ERR_ token near proxy configuration prose as a proxy failure', () => {
    const result = classifyError(makeError({ message: 'net::ERR_INVALID_ARGUMENT in proxy configuration' }))
    expect(result.category).not.toBe('proxy')
  })

  // Status as string
  it('handles status as string', () => {
    const result = classifyError(makeError({ status: '401' }))
    expect(result.category).toBe('auth')
  })

  it('prioritizes finishReason over status code', () => {
    const result = classifyError(makeError({ finishReason: 'content-filter', statusCode: 500 }))
    expect(result.category).toBe('content')
  })
})

describe('getLocalModelResolutionFailure', () => {
  it.each([
    'Cannot resolve modelId: not in request and assistant has no model',
    'Cannot resolve providerId: not in request and assistant has no model'
  ])('does not invent an identifier for %s', (message) => {
    expect(getLocalModelResolutionFailure(makeError({ message }))).toEqual({})
    expect(classifyError(makeError({ message }), 'openai')).toEqual({
      category: 'model',
      i18nKey: 'error.diagnosis.model',
      navTarget: '/settings/provider?id=openai'
    })
  })

  it.each([
    ["Model with id 'openai/gpt-test' not found", { modelId: 'openai/gpt-test' }],
    ["Provider with id 'team's-relay' not found", { providerId: "team's-relay" }],
    ["Provider with id 'team\nrelay' not found", { providerId: 'team\nrelay' }],
    ["Provider with id 'custom-provider-1' not found", { providerId: 'custom-provider-1' }],
    ['Cannot resolve modelId: not-a-real-model', { modelId: 'not-a-real-model' }],
    ['Cannot resolve modelId="gpt-test" providerId="openai"', { providerId: 'openai', modelId: 'gpt-test' }],
    ['Cannot resolve modelId [gpt-test,other-model]', { modelId: 'gpt-test' }]
  ])('preserves identifiers supplied by %s', (message, expected) => {
    expect(getLocalModelResolutionFailure(makeError({ message }))).toEqual(expected)
  })

  it('does not mistake a provider response for a local resolution failure', () => {
    expect(getLocalModelResolutionFailure(makeError({ message: 'Model not found', status: 404 }))).toBeNull()
    expect(getLocalModelResolutionFailure(makeError({ message: 'Provider not found', status: 404 }))).toBeNull()
  })
})

it('uses the terminal structured quota identity ahead of copied retry text, preserving explicit outer facts', () => {
  const attempts = [makeApiCallAttempt({ statusCode: 429, providerErrorCategory: 'quota', message: 'Plan depleted' })]
  expect(classifyError(makeCopiedRetry('Too Many Requests', attempts)).category).toBe('quota')
  expect(
    classifyError(makeCopiedRetry('Too Many Requests', attempts, { providerErrorCategory: 'auth' })).category
  ).toBe('auth')
  expect(classifyError(makeCopiedRetry('Too Many Requests', attempts, { statusCode: 503 })).category).toBe('server')
  expect(
    classifyError(makeCopiedRetry('Too Many Requests', attempts, { finishReason: 'content-filter' })).category
  ).toBe('content')
  const retry = makeCopiedRetry('Too Many Requests', [
    ...attempts,
    makeApiCallAttempt({ statusCode: 429, providerErrorCategory: 'rate_limit' })
  ])
  expect(classifyError(retry).category).toBe('rate_limit')
  const unmarkedTerminal = makeCopiedRetry('Too Many Requests', [
    ...attempts,
    makeApiCallAttempt({ statusCode: 429, message: 'Too Many Requests' })
  ])
  expect(classifyError(unmarkedTerminal).category).toBe('rate_limit')
})

describe('isUnattributedClaudeCodeExit', () => {
  it.each([
    ['POSIX code', { processExitCode: 134 }, true],
    ['code 3 control', { processExitCode: 3 }, true],
    ['Windows status', { processExitCode: 3221225785 }, true],
    ['signal only', { processExitSignal: 'SIGABRT' }, true],
    ['null code with signal', { processExitCode: null, processExitSignal: 'SIGABRT' }, true],
    ['recognised category', { claudeCodeExitCategory: 'auth', processExitCode: 1 }, false],
    ['invalid category', { claudeCodeExitCategory: 'future-category', processExitCode: 134 }, false],
    ['missing reference', { diagnosticReference: undefined, processExitCode: 134 }, false],
    ['empty reference', { diagnosticReference: '', processExitCode: 134 }, false],
    ['blank reference', { diagnosticReference: ' \t ', processExitCode: 134 }, false],
    ['code zero', { processExitCode: 0 }, false],
    ['code zero with signal', { processExitCode: 0, processExitSignal: 'SIGABRT' }, false],
    ['no exit status', {}, false],
    ['blank signal', { processExitSignal: ' \t ' }, false],
    ['string code', { processExitCode: '134' }, false],
    ['string code with signal', { processExitCode: '134', processExitSignal: 'SIGABRT' }, false],
    ['fractional code', { processExitCode: 1.5 }, false],
    ['unsafe integer', { processExitCode: Number.MAX_SAFE_INTEGER + 1 }, false],
    ['non-finite code', { processExitCode: Infinity }, false],
    ['ordinary error mentioning 134', { claudeCodeExitCategory: undefined, message: 'Unmapped failure 134' }, false]
  ] as const)('%s', (_case, fields, expected) => {
    expect(
      isUnattributedClaudeCodeExit(
        makeError({
          claudeCodeExitCategory: 'unknown',
          diagnosticReference: 'diagnostic-ref',
          ...fields
        })
      )
    ).toBe(expected)
  })

  it('does not attribute an absent error', () => {
    expect(isUnattributedClaudeCodeExit()).toBe(false)
  })
})

it('does not classify local agent session message part invariant errors as stream interruptions', () => {
  const result = classifyError(
    makeError({
      message: 'Agent session message part IDs must be unique in session "sess-1", message "msg-1", part "part-1"',
      errorSource: 'local',
      streamStage: 'response-stream'
    })
  )
  expect(result.category).toBe('unknown')
  expect(result.i18nKey).toBe('error.diagnosis.unknown')
})

describe('classifyError local-llm provider errors', () => {
  it('classifies local VRAM exhaustion as prefill_memory even during response-stream', () => {
    const error = makeError({
      message: 'A context size of 24 is too large for the available VRAM',
      streamStage: 'response-stream'
    })
    expect(classifyError(error, LOCAL_LLM_PROVIDER_ID)).toEqual({
      category: 'prefill_memory',
      i18nKey: 'error.diagnosis.prefill_memory',
      navTarget: null
    })
  })

  it('keeps unrecognized local-llm stream failures as unknown instead of network stream interruption', () => {
    const message = 'Local multimodal runtime exited (1): segfault'
    expect(classifyError(makeError({ message, streamStage: 'response-stream' }), LOCAL_LLM_PROVIDER_ID)).toEqual({
      category: 'unknown',
      i18nKey: 'error.diagnosis.unknown',
      navTarget: null
    })
    expect(
      classifyError(makeError({ message, streamStage: 'response-stream', providerId: LOCAL_LLM_PROVIDER_ID }))
    ).toEqual({
      category: 'unknown',
      i18nKey: 'error.diagnosis.unknown',
      navTarget: null
    })
  })
})

describe('classifyError AI SDK tool-input parse failures (#25237, #25401)', () => {
  it.each([
    [
      'serialized AI_InvalidToolInputError in response stream',
      makeError({
        name: 'AI_InvalidToolInputError',
        message:
          'Invalid input for tool write: JSON parsing failed: Text: {"path": "/workspace/doc.md", "content": "# Safety & Network Timeout',
        cause: null,
        toolName: 'write',
        toolInput: '{"path": "/workspace/doc.md", "content": "# Safety & Network Timeout',
        streamStage: 'response-stream'
      }),
      'error.diagnosis.tool_arguments'
    ],
    [
      'serialized AI_InvalidToolInputError with custom cause wording in response stream',
      makeError({
        name: 'AI_InvalidToolInputError',
        message: 'Invalid input for tool write: missing required path',
        cause: null,
        toolName: 'write',
        toolInput: '{}',
        streamStage: 'response-stream'
      }),
      'error.diagnosis.parse'
    ],
    [
      'StreamError carrying tool-input parse diagnostic in response stream',
      makeError({
        name: 'StreamError',
        message: 'Invalid input for tool AskUserQuestion: JSON parsing failed.',
        streamStage: 'response-stream'
      }),
      'error.diagnosis.parse'
    ],
    [
      'AI_ToolCallRepairError wrapping AI_InvalidToolInputError in response stream',
      makeError({
        name: 'AI_ToolCallRepairError',
        message: 'Error repairing tool call: repair failed',
        cause: null,
        streamStage: 'response-stream',
        originalError: makeError({
          name: 'AI_InvalidToolInputError',
          message: 'Invalid input for tool write: JSON parsing failed: Text: {"path": "/workspace/doc.md"',
          cause: null,
          toolName: 'write',
          toolInput: '{"path": "/workspace/doc.md"'
        })
      }),
      'error.diagnosis.tool_arguments'
    ]
  ])('classifies %s as parse instead of stream interruption', (_label, error, i18nKey) => {
    expect(classifyError(error, 'silicon')).toEqual({
      category: 'parse',
      i18nKey,
      navTarget: null
    })
  })
})
