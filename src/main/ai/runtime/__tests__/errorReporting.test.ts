import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { APICallError, NoSuchToolError, RetryError } from 'ai'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@main/i18n', async () => {
  const { default: english } = await import('@main/i18n/locales/en-us.json')
  return {
    t: (key: string, params?: Record<string, string | number>) => {
      const template = (english as Record<string, string>)[key] ?? key
      if (!params) return template
      return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, name) => (name in params ? String(params[name]) : match))
    }
  }
})

import { logAiFailure } from '@main/ai/errorReporting'
import { serializeError } from '@main/ai/utils/serializeError'
import { OAuthAuthenticationRequiredError, OAuthTransientError } from '@main/services/oauth/errors'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { parseFailureFacts, shouldReportFailure } from '@shared/utils/errorReporting'
import { getSentryLogContext } from '@shared/utils/sentry'

import { classifyAiSdkFailure } from '../aiSdk'
import { classifyStreamFailure } from '../classifyStreamFailure'
import { ClaudeCodeResultError } from '../claudeCode/ClaudeRuntimeState'
import { classifyClaudeFailure } from '../claudeCode/failureFacts'

describe('runtime reporting decisions', () => {
  it.each(['error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries'] as const)(
    'keeps Claude %s in diagnostics, regardless of the wrapper exitCode',
    (subtype) => {
      const failure = classifyClaudeFailure(
        new ClaudeCodeResultError({ message: 'Limit reached', subtype, errors: [] })
      )
      expect(shouldReportFailure(failure)).toBe(false)
      expect(failure.reason).toBe(subtype)
    }
  )

  it('uses the API status even when Claude returns subtype success', () => {
    const failure = classifyClaudeFailure(
      new ClaudeCodeResultError({
        message: 'Unauthorized',
        subtype: 'success',
        errors: [],
        terminalReason: 'api_error',
        statusCode: 401
      })
    )
    expect(failure.source).toBe('provider')
    expect(shouldReportFailure(failure)).toBe(false)
  })

  it('retains unknown Claude execution errors and actual process crashes', () => {
    const failure = classifyClaudeFailure(
      new ClaudeCodeResultError({ message: 'Unexpected SDK state', subtype: 'error_during_execution', errors: [] })
    )
    expect(shouldReportFailure(failure)).toBe(true)
    expect(failure.kind).toBe('unknown')
    const crash = new Error('Claude Code process terminated by signal SIGSEGV')
    expect(classifyClaudeFailure(crash).kind).toBe('reliability')
    expect(shouldReportFailure(classifyClaudeFailure(crash, { cancelled: true }))).toBe(false)
  })

  it('preserves ownership across repeated logging and IPC without exposing provider payloads', () => {
    mockMainLoggerService.error.mockClear()
    const error = Object.assign(new Error('private conversation content'), {
      responseBody: 'private conversation content'
    })
    const facts = classifyClaudeFailure(error)
    logAiFailure(mockMainLoggerService, 'Claude failed', error, 'agent.claude.prompt', facts)
    const first = mockMainLoggerService.error.mock.calls[0][1]
    expect(getSentryLogContext({ ...first, level: 'error' })).toBeDefined()
    expect(JSON.stringify(first)).not.toContain('private conversation content')
    logAiFailure(mockMainLoggerService, 'Claude failed again', error, 'agent.claude.prompt', facts)
    expect(getSentryLogContext({ ...mockMainLoggerService.error.mock.calls[1][1], level: 'error' })).toBeUndefined()
    expect(serializeError(error).reportingHandled).toBe(true)
    const received = IpcError.fromJSON({ code: 'INTERNAL', message: 'Failure', reportingHandled: true })
    expect(
      getSentryLogContext({ level: 'error', stack: received.stack, reportingHandled: received.reportingHandled })
    ).toBeUndefined()
  })

  it('classifies Claude refusal results as expected content failures', () => {
    const failure = classifyClaudeFailure(
      new ClaudeCodeResultError(
        {
          message:
            "API Error: cherryin:google/gemini-3.6-flash[1m] can't help with this. Start a new session to continue.",
          subtype: 'success',
          errors: [],
          stopReason: 'refusal'
        },
        {
          refusalAttribution: {
            primary: {
              isFirstPartyAnthropic: false,
              providerId: 'cherryin',
              providerName: 'CherryIN',
              modelId: 'google/gemini-3.6-flash'
            }
          }
        }
      )
    )
    expect(failure).toMatchObject({ source: 'provider', kind: 'expected', reason: 'content', outcome: 'failed' })
    expect(shouldReportFailure(failure)).toBe(false)
  })
})

describe('classifyStreamFailure', () => {
  it('classifies Claude Code provider 429 rate limits as expected provider failures', () => {
    const message =
      'API Error: Request rejected (429) · Your account org-demo / proj-demo reached organization (kimi-k3.1-pro) TPM rate limit, limit: 4000000'
    const error = new ClaudeCodeResultError({
      message,
      subtype: 'success',
      errors: [message],
      terminalReason: 'api_error',
      statusCode: 429
    })

    const facts = classifyStreamFailure(error)

    expect(facts).toEqual({
      runtime: 'claude-code',
      source: 'provider',
      kind: 'expected',
      reason: 'rate_limit',
      outcome: 'failed'
    })
    expect(parseFailureFacts(facts)).toEqual(facts)
    expect(shouldReportFailure(facts)).toBe(false)
  })

  it('routes other Claude Code result errors through classifyClaudeFailure', () => {
    const maxTurns = new ClaudeCodeResultError({
      message: 'Limit reached',
      subtype: 'error_max_turns',
      errors: []
    })
    const maxTurnsFacts = classifyStreamFailure(maxTurns)
    expect(maxTurnsFacts).toEqual({
      runtime: 'claude-code',
      source: 'sdk',
      kind: 'expected',
      reason: 'error_max_turns',
      outcome: 'failed'
    })
    expect(parseFailureFacts(maxTurnsFacts)).toEqual(maxTurnsFacts)
    expect(shouldReportFailure(maxTurnsFacts)).toBe(false)

    const executionError = new ClaudeCodeResultError({
      message: 'Unexpected SDK state',
      subtype: 'error_during_execution',
      errors: []
    })
    const executionFacts = classifyStreamFailure(executionError)
    expect(executionFacts).toEqual({
      runtime: 'claude-code',
      source: 'sdk',
      kind: 'unknown',
      reason: 'error_during_execution',
      outcome: 'failed'
    })
    expect(parseFailureFacts(executionFacts)).toEqual(executionFacts)
    expect(shouldReportFailure(executionFacts)).toBe(true)
  })

  it.each([
    [
      'RetryError wrapping APICallError 429',
      new RetryError({
        message: 'Retries exhausted',
        reason: 'maxRetriesExceeded',
        errors: [
          new APICallError({
            message: 'Rate limited',
            url: 'https://provider.invalid',
            requestBodyValues: {},
            statusCode: 429
          })
        ]
      })
    ],
    [
      'APICallError 400',
      new APICallError({
        message: 'Malformed request',
        url: 'https://provider.invalid',
        requestBodyValues: {},
        statusCode: 400
      })
    ],
    [
      'APICallError 429',
      new APICallError({
        message: 'Rate limited',
        url: 'https://provider.invalid',
        requestBodyValues: {},
        statusCode: 429
      })
    ],
    ['AbortError cancellation', new DOMException('Cancelled', 'AbortError')],
    ['NoSuchToolError', new NoSuchToolError({ toolName: 'missing_tool' })],
    ['TypeError runtime defect', new TypeError('Unexpected null dereference')],
    ['unknown Error', new Error('Unexpected stream failure')],
    ['plain object streamed provider error', { code: 413, message: 'Request body exceeds the provider maximum size' }]
  ])('falls back identically to classifyAiSdkFailure for %s', (_label, error) => {
    const facts = classifyStreamFailure(error)
    expect(facts).toEqual(classifyAiSdkFailure(error))
    expect(parseFailureFacts(facts)).toEqual(facts)
  })

  it('keeps AbortError cancellation unreportable with cancelled outcome', () => {
    const error = new DOMException('Cancelled', 'AbortError')
    const facts = classifyStreamFailure(error)
    expect(facts).toEqual(classifyAiSdkFailure(error))
    expect(facts).toMatchObject({ outcome: 'cancelled', reason: 'cancelled' })
    expect(parseFailureFacts(facts)).toEqual(facts)
    expect(shouldReportFailure(facts)).toBe(false)
  })

  it('classifies OAuthAuthenticationRequiredError as expected auth failure and suppresses Sentry reporting', () => {
    mockMainLoggerService.error.mockClear()
    const error = new OAuthAuthenticationRequiredError(
      'openai-codex',
      'Not signed in to OpenAI Codex. Open the provider settings and sign in again.'
    )
    const facts = classifyStreamFailure(error)
    expect(facts).toEqual(classifyAiSdkFailure(error))
    expect(facts).toEqual({
      runtime: 'ai-sdk',
      source: 'environment',
      kind: 'expected',
      reason: 'auth',
      outcome: 'failed'
    })
    expect(parseFailureFacts(facts)).toEqual(facts)
    expect(shouldReportFailure(facts)).toBe(false)

    logAiFailure(mockMainLoggerService, 'Stream failed', error, 'ai.stream', facts)
    expect(getSentryLogContext({ ...mockMainLoggerService.error.mock.calls[0][1], level: 'error' })).toBeUndefined()
  })

  it('keeps OAuthTransientError reportable through classifyStreamFailure and logAiFailure', () => {
    mockMainLoggerService.error.mockClear()
    const error = new OAuthTransientError('Token refresh failed transiently')
    const facts = classifyStreamFailure(error)
    expect(facts).toEqual(classifyAiSdkFailure(error))
    expect(parseFailureFacts(facts)).toEqual(facts)
    expect(shouldReportFailure(facts)).toBe(true)

    logAiFailure(mockMainLoggerService, 'Stream failed', error, 'ai.stream', facts)
    expect(getSentryLogContext({ ...mockMainLoggerService.error.mock.calls[0][1], level: 'error' })).toBeDefined()
  })
})
