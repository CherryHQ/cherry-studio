import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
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
import { IpcError } from '@shared/ipc/errors/IpcError'
import { shouldReportFailure } from '@shared/utils/errorReporting'
import { getSentryLogContext } from '@shared/utils/sentry'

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
