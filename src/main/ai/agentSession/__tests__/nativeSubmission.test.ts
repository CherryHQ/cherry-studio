import { describe, expect, it } from 'vitest'

import { classifyAiSdkFailure } from '@main/ai/runtime/aiSdk/failureFacts'
import { serializeError } from '@main/ai/utils/serializeError'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import { classifyErrorCategory } from '@shared/utils/errorCategory'
import { shouldReportFailure } from '@shared/utils/errorReporting'

import { nativeOutcomeTerminal, normalizeCompactionContentFilterError } from '../nativeSubmission'

describe('nativeOutcomeTerminal', () => {
  it('keeps Groq token throttling recognizable after native submission and serialization', () => {
    const message =
      '413: {"error":{"message":"Request too large on tokens per minute (TPM): Limit 8000, Requested 15112. Please reduce your message size and try again. Visit https://console.groq.com/settings/billing to upgrade.","code":"rate_limit_exceeded"}}'
    const terminal = nativeOutcomeTerminal({
      outcome: 'failed',
      error: { operation: 'input', code: 'model_error', message }
    })
    if (terminal?.status !== 'error') throw new Error('Expected an error terminal')

    const error = serializeError(terminal.error)
    expect(classifyErrorCategory({ text: error.message ?? '' })).toBe('rate_limit')
    expect(error.message).toContain('Please reduce your message size and try again')
  })

  it.each([
    ['net::ERR_SSL_BAD_RECORD_MAC_ALERT', 'proxy'],
    ['net::ERR_CONNECTION_RESET', 'stream'],
    ['net::ERR_NAME_NOT_RESOLVED', 'network'],
    ['net::ERR_INSUFFICIENT_RESOURCES', 'insufficient_resources'],
    ['net::ERR_OUT_OF_MEMORY', 'insufficient_resources']
  ] as const)('preserves transport provenance for %s', (message, reason) => {
    const terminal = nativeOutcomeTerminal({
      outcome: 'failed',
      error: { operation: 'input', code: 'model-error', message }
    })
    if (terminal?.status !== 'error') throw new Error('Expected an error terminal')
    expect(terminal.error).toMatchObject({ name: 'ProviderTransportError', message, reason })
    const failure = classifyAiSdkFailure(terminal.error)
    expect(failure).toMatchObject({
      runtime: 'ai-sdk',
      source: 'environment',
      kind: 'expected',
      reason,
      outcome: 'failed'
    })
    expect(shouldReportFailure(failure)).toBe(false)
  })

  it.each([
    [
      'OpenAI 500 without cause',
      '500: {"error":{"message":"net::ERR_INSUFFICIENT_RESOURCES","type":"server_error","code":"internal_error"}}',
      'net::ERR_INSUFFICIENT_RESOURCES'
    ],
    [
      'OpenAI 500 with cause',
      '500: {"error":{"cause":{"name":"Error","message":"net::ERR_INSUFFICIENT_RESOURCES"},"message":"net::ERR_INSUFFICIENT_RESOURCES","type":"server_error","code":"internal_error"}}',
      'net::ERR_INSUFFICIENT_RESOURCES'
    ],
    [
      'Anthropic 500',
      '500: {"type":"error","error":{"type":"api_error","message":"net::ERR_INSUFFICIENT_RESOURCES"}}',
      'net::ERR_INSUFFICIENT_RESOURCES'
    ],
    [
      'Gemini 500',
      '500: {"error":{"code":500,"message":"net::ERR_INSUFFICIENT_RESOURCES","status":"INTERNAL"}}',
      'net::ERR_INSUFFICIENT_RESOURCES'
    ]
  ])('unwraps gateway 500 Chromium resource envelope (%s) (#31695)', (_label, message, expectedCode) => {
    const terminal = nativeOutcomeTerminal({
      outcome: 'failed',
      error: { operation: 'input', code: 'model_error', message }
    })
    if (terminal?.status !== 'error') throw new Error('Expected an error terminal')
    expect(terminal.error).toMatchObject({
      name: 'ProviderTransportError',
      reason: 'insufficient_resources',
      message: expectedCode
    })
    expect((terminal.error.cause as Error)?.cause).toMatchObject({ message })

    const failure = classifyAiSdkFailure(terminal.error)
    expect(failure).toMatchObject({
      runtime: 'ai-sdk',
      source: 'environment',
      kind: 'expected',
      reason: 'insufficient_resources',
      outcome: 'failed'
    })
    expect(shouldReportFailure(failure)).toBe(false)

    const serialized = serializeError(terminal.error)
    expect(serialized.message).toBe(expectedCode)
    expect(serialized.statusCode).toBeUndefined()
    const executionFailure = toExecutionFailure(serialized)
    expect(executionFailure.failure.source.layer).toBe('runtime')
    expect(executionFailure.failure.context?.statusCode).toBeUndefined()
  })

  it.each([
    ['504 timeout', '504: Upstream request timed out', 504],
    [
      '500 with non-bare message mentioning resource code',
      '500: {"error":{"message":"Upstream crashed with net::ERR_INSUFFICIENT_RESOURCES","type":"server_error","code":"internal_error"}}',
      500
    ]
  ])(
    'keeps real server error (%s) as APICallError provider/expected/server (#31695)',
    (_label, message, statusCode) => {
      const terminal = nativeOutcomeTerminal({
        outcome: 'failed',
        error: { operation: 'input', code: 'model_error', message }
      })
      if (terminal?.status !== 'error') throw new Error('Expected an error terminal')
      expect(terminal.error.name).toBe('AI_APICallError')
      const failure = classifyAiSdkFailure(terminal.error)
      expect(failure).toMatchObject({ source: 'provider', kind: 'expected', reason: 'server', outcome: 'failed' })
      expect(serializeError(terminal.error)).toMatchObject({ statusCode, providerErrorCategory: 'server' })
    }
  )

  it.each(['model_error', 'model-error'])('diagnoses the native Chinese model rejection for %s (#31126)', (code) => {
    const detail = '模型不存在: kimi-k3.1-pro-cloud，请调用 /v1/models 查看可用模型'
    const message =
      '400: ' + JSON.stringify({ error: { message: detail, type: 'invalid_request_error', param: null, code: null } })
    const terminal = nativeOutcomeTerminal({ outcome: 'failed', error: { operation: 'input', code, message } })
    if (terminal?.status !== 'error') throw new Error('Expected an error terminal')

    const failure = classifyAiSdkFailure(terminal.error)
    expect(failure).toMatchObject({ source: 'provider', kind: 'expected', reason: 'model', outcome: 'failed' })
    expect(shouldReportFailure(failure)).toBe(false)
    expect(shouldReportFailure(classifyAiSdkFailure(new Error(message)))).toBe(true)
    expect(toExecutionFailure(serializeError(terminal.error))).toMatchObject({
      message: detail,
      failure: { reasonCode: 'model_not_found', context: { statusCode: 400 } }
    })
  })

  it.each(['model_error', 'model-error'])(
    'keeps an unloaded model rejection local for %s without HTTP status',
    (code) => {
      const message = 'The model "example-35b" is not loaded; currently serving "small".'
      const terminal = nativeOutcomeTerminal({
        outcome: 'failed',
        error: { operation: 'input', code, message }
      })
      if (terminal?.status !== 'error') throw new Error('Expected an error terminal')
      expect(terminal.error).toMatchObject({ message, reason: code })
      const failure = classifyAiSdkFailure(terminal.error)
      expect(failure).toMatchObject({ source: 'provider', kind: 'expected', reason: 'model', outcome: 'failed' })
      expect(shouldReportFailure(failure)).toBe(false)
      expect(shouldReportFailure(classifyAiSdkFailure(new Error(message)))).toBe(true)
    }
  )

  it('recognizes the serialized gateway rejection after the native relay loses the HTTP status', () => {
    const detail = 'The model "example-35b" is not loaded; currently serving "small".'
    const message = '404 ' + JSON.stringify({ error: { message: detail } })
    const terminal = nativeOutcomeTerminal({
      outcome: 'failed',
      error: { operation: 'input', code: 'model_error', message }
    })
    if (terminal?.status !== 'error') throw new Error('Expected an error terminal')
    expect(terminal.error.message).toBe(message)
    const failure = classifyAiSdkFailure(terminal.error)
    expect(failure).toMatchObject({ source: 'provider', kind: 'expected', reason: 'model' })
    expect(shouldReportFailure(failure)).toBe(false)
    expect(shouldReportFailure(classifyAiSdkFailure(new Error(message)))).toBe(true)
  })

  it.each(['model_error', 'model-error'])('keeps a native 403 quota rejection local for %s', (code) => {
    const message = '403: {"error":{"type":"new_api_error","message":"用户额度不足, 剩余额度: ＄0.000000"}}'
    const terminal = nativeOutcomeTerminal({ outcome: 'failed', error: { operation: 'input', code, message } })
    if (terminal?.status !== 'error') throw new Error('Expected an error terminal')
    expect(terminal.error.message).toBe(message)
    const failure = classifyAiSdkFailure(terminal.error)
    expect(failure).toMatchObject({ source: 'provider', kind: 'expected', reason: 'quota', outcome: 'failed' })
    expect(shouldReportFailure(failure)).toBe(false)
    expect(shouldReportFailure(classifyAiSdkFailure(new Error(message)))).toBe(true)
  })

  it.each(['model_error', 'model-error'])('keeps a native 402 quota rejection local for %s', (code) => {
    const message =
      '402: {"error":{"code":"INSUFFICIENT_TOKENS","message":"Баланс токенов исчерпан. Пополните баланс, чтобы продолжить."}}'
    const terminal = nativeOutcomeTerminal({ outcome: 'failed', error: { operation: 'input', code, message } })
    if (terminal?.status !== 'error') throw new Error('Expected an error terminal')
    expect(terminal.error.message).toBe(message)
    expect(serializeError(terminal.error)).toMatchObject({ statusCode: 402 })
    const failure = classifyAiSdkFailure(terminal.error)
    expect(failure).toMatchObject({ source: 'provider', kind: 'expected', reason: 'quota', outcome: 'failed' })
    expect(shouldReportFailure(failure)).toBe(false)
    expect(shouldReportFailure(classifyAiSdkFailure(new Error(message)))).toBe(true)
  })

  it.each(['model_error', 'model-error'])('restores a retryable native HTTP 503 failure for %s', (code) => {
    const message = '503: {"error":{"code":"source_temporarily_unavailable","message":"Source unavailable"}}'
    const terminal = nativeOutcomeTerminal({ outcome: 'failed', error: { operation: 'input', code, message } })
    if (terminal?.status !== 'error') throw new Error('Expected an error terminal')

    const failure = classifyAiSdkFailure(terminal.error)
    expect(failure).toMatchObject({ source: 'provider', kind: 'expected', reason: 'server', outcome: 'failed' })
    expect(shouldReportFailure(failure)).toBe(false)

    const serialized = serializeError(terminal.error)
    expect(serialized).toMatchObject({ statusCode: 503, isRetryable: true, providerErrorCategory: 'server' })
    expect(toExecutionFailure(serialized)).toMatchObject({
      retryable: true,
      failure: {
        reasonCode: 'provider_unavailable',
        source: { layer: 'provider' },
        context: { statusCode: 503 }
      }
    })
  })

  it.each([
    ['model_error', 'Unexpected state while reading the response'],
    ['model-error', 'Unexpected state while reading the response'],
    ['model-error', '403: Forbidden'],
    ['model_error', 'Failed to read local quota settings']
  ])('keeps an unrecognized native %s failure reportable: %s', (code, message) => {
    const terminal = nativeOutcomeTerminal({
      outcome: 'failed',
      error: { operation: 'input', code, message }
    })
    if (terminal?.status !== 'error') throw new Error('Expected an error terminal')
    expect(shouldReportFailure(classifyAiSdkFailure(terminal.error))).toBe(true)
  })

  it('keeps non-transport native failure details', () => {
    expect(
      nativeOutcomeTerminal({
        outcome: 'failed',
        error: { operation: 'input', code: 'model-error', message: '429: CONCURRENCY_LIMITED' }
      })
    ).toMatchObject({ status: 'error', error: { name: 'Error', reason: 'model-error' } })
    expect(
      nativeOutcomeTerminal({
        outcome: 'unanswered',
        error: { operation: 'input', code: 'output-truncated', message: 'Output limit reached' }
      })
    ).toMatchObject({
      status: 'error',
      error: { reason: 'output-truncated', finishReason: 'length', i18nKey: 'output_token_limit_reached' }
    })
  })

  it('tags compaction content_filter failures while preserving the raw error message', () => {
    const message = 'Compaction failed: Summarization failed: Provider finish_reason: content_filter'
    const terminal = nativeOutcomeTerminal({
      outcome: 'failed',
      error: { operation: 'input', code: 'model-error', message }
    })
    expect(terminal).toMatchObject({
      status: 'error',
      error: { name: 'Error', message, reason: 'model-error', i18nKey: 'compaction_content_filtered' }
    })

    const normalContentFilter = nativeOutcomeTerminal({
      outcome: 'failed',
      error: { operation: 'input', code: 'model-error', message: 'Provider finish_reason: content_filter' }
    })
    if (normalContentFilter?.status !== 'error') throw new Error('Expected an error terminal')
    expect(normalContentFilter.error).not.toHaveProperty('i18nKey')
  })
})

describe('normalizeCompactionContentFilterError', () => {
  it('tags unprefixed content_filter errors when compactionError is true', () => {
    const message = 'Provider finish_reason: content_filter'
    const normalized = normalizeCompactionContentFilterError(new Error(message), true)
    expect(normalized).toMatchObject({
      name: 'Error',
      message,
      i18nKey: 'compaction_content_filtered'
    })
  })

  it('returns non-content errors unchanged when compactionError is true', () => {
    const error = new Error('429: CONCURRENCY_LIMITED')
    expect(normalizeCompactionContentFilterError(error, true)).toBe(error)
  })

  it('returns errors that already carry an i18nKey unchanged', () => {
    const error = Object.assign(
      new Error('Compaction failed: Summarization failed: Provider finish_reason: content_filter'),
      {
        i18nKey: 'custom_key'
      }
    )
    expect(normalizeCompactionContentFilterError(error, true)).toBe(error)
  })
})
