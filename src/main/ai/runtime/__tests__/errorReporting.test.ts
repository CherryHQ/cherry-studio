import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { describe, expect, it } from 'vitest'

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

  it('classifies empty [ede_diagnostic] as expected provider empty_response and keeps non-empty unknown', () => {
    const emptyFailure = classifyClaudeFailure(
      new ClaudeCodeResultError({
        message: '[ede_diagnostic] result_type=assistant last_content_type=none stop_reason=end_turn',
        subtype: 'error_during_execution',
        errors: ['[ede_diagnostic] result_type=assistant last_content_type=none stop_reason=end_turn']
      })
    )
    expect(emptyFailure).toMatchObject({ source: 'provider', kind: 'expected', reason: 'empty_response' })
    expect(shouldReportFailure(emptyFailure)).toBe(false)

    const nonEmptyFailure = classifyClaudeFailure(
      new ClaudeCodeResultError({
        message: '[ede_diagnostic] result_type=assistant last_content_type=tool_use stop_reason=tool_use',
        subtype: 'error_during_execution',
        errors: ['[ede_diagnostic] result_type=assistant last_content_type=tool_use stop_reason=tool_use']
      })
    )
    expect(nonEmptyFailure).toMatchObject({ source: 'sdk', kind: 'unknown', reason: 'error_during_execution' })
    expect(shouldReportFailure(nonEmptyFailure)).toBe(true)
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
})
