import { describe, expect, it } from 'vitest'

import type { ClaudeControl } from '@cherrystudio/agent-runtime-claude-code'
import { serializeError } from '@main/ai/utils/serializeError'
import { PROXY_413_ERROR_MESSAGE } from '@shared/ai/providerError'

import { ClaudeCodeResultError, toAgentRuntimeEvent } from '../ClaudeRuntimeState'

describe('Claude product control mapping', () => {
  const identity = { session_id: 'native', uuid: crypto.randomUUID() }

  it.each([400, 401, 429, 503])('preserves native HTTP %i for product error handling', (statusCode) => {
    const error = new ClaudeCodeResultError({
      message: 'failed',
      subtype: 'success',
      errors: ['failed'],
      terminalReason: 'api_error',
      statusCode
    })
    expect(serializeError(error)).toMatchObject({ statusCode, message: 'failed' })
  })

  it.each([
    [`API Error: 400 ${PROXY_413_ERROR_MESSAGE}`, [`400 ${PROXY_413_ERROR_MESSAGE}`], PROXY_413_ERROR_MESSAGE],
    ['Request failed', ['Request failed', `400 ${PROXY_413_ERROR_MESSAGE}`], 'Request failed']
  ] as const)('clears the synthetic proxy status for %s', (message, errors, expectedMessage) => {
    const error = new ClaudeCodeResultError({
      message,
      errors,
      subtype: 'success',
      terminalReason: 'api_error',
      statusCode: 400
    })
    expect(error.message).toBe(expectedMessage)
    expect(error.errors).toEqual([...errors.slice(0, -1), PROXY_413_ERROR_MESSAGE])
    expect(error.statusCode).toBeUndefined()
    expect(serializeError(error).statusCode).toBeNull()
  })

  it.each([
    [400, 'API Error: 400 Bad request'],
    [400, `API Error: 400 ${PROXY_413_ERROR_MESSAGE} extra`],
    [400, 'API Error: Request rejected (400) · Bad request'],
    [413, 'API Error: 413 {"type":"error","error":{"type":"request_too_large","message":"Provider limit"}}']
  ] as const)('preserves HTTP %i and the native text for %s', (statusCode, message) => {
    const error = new ClaudeCodeResultError({
      message,
      errors: [message],
      subtype: 'success',
      terminalReason: 'api_error',
      statusCode
    })
    expect(error).toMatchObject({ statusCode, message, errors: [message] })
    expect(serializeError(error).statusCode).toBe(statusCode)
  })

  it('includes all input buckets and the native reasoning estimate in display statistics', () => {
    expect(
      toAgentRuntimeEvent({
        type: 'result',
        sessionId: 'native',
        terminal: true,
        reasoningTokens: 4,
        usage: {
          input_tokens: 3,
          output_tokens: 5,
          cache_creation_input_tokens: 7,
          cache_read_input_tokens: 11,
          get iterations() {
            throw new Error('Display statistics must only read the aggregate token counters')
          }
        } as never
      })
    ).toMatchObject({
      type: 'message-metadata',
      messageMetadata: {
        stats: {
          inputTokens: 21,
          outputTokens: 5,
          totalTokens: 26,
          inputTokenDetails: { noCacheTokens: 3, cacheWriteTokens: 7, cacheReadTokens: 11 },
          outputTokenDetails: { reasoningTokens: 4 }
        }
      }
    })
  })

  it('uses the task summary as its title while retaining current activity and measured usage', () => {
    expect(
      toAgentRuntimeEvent({
        type: 'background-task-event',
        data: {
          status: 'in_progress',
          message: {
            ...identity,
            type: 'system',
            subtype: 'task_progress',
            task_id: 'child',
            tool_use_id: 'spawn',
            description: 'Reading files',
            summary: 'Checking dependencies',
            last_tool_name: 'Read',
            usage: { total_tokens: 42, tool_uses: 2, duration_ms: 300 }
          }
        }
      })
    ).toMatchObject({
      type: 'background-task-event',
      data: {
        taskId: 'child',
        toolUseId: 'spawn',
        status: 'in_progress',
        title: 'Checking dependencies',
        activeText: 'Reading files',
        lastToolName: 'Read',
        usage: { totalTokens: 42, toolUses: 2, durationMs: 300 }
      }
    })
  })

  it('does not invent running state or usage when a task patch only changes presentation', () => {
    expect(
      toAgentRuntimeEvent({
        type: 'background-task-event',
        data: {
          message: {
            ...identity,
            type: 'system',
            subtype: 'task_updated',
            task_id: 'child',
            patch: { description: 'Updated title', is_backgrounded: false }
          }
        }
      })
    ).toEqual({
      type: 'background-task-event',
      data: {
        event: 'updated',
        taskId: 'child',
        title: 'Updated title',
        description: 'Updated title',
        isBackgrounded: false
      }
    })
  })

  it('keeps stopped task output readable without fabricating usage', () => {
    expect(
      toAgentRuntimeEvent({
        type: 'background-task-event',
        data: {
          status: 'stopped',
          message: {
            ...identity,
            type: 'system',
            subtype: 'task_notification',
            task_id: 'child',
            status: 'stopped',
            summary: 'Partial findings',
            output_file: 'child.txt'
          }
        }
      })
    ).toEqual({
      type: 'background-task-event',
      data: {
        event: 'notification',
        taskId: 'child',
        status: 'stopped',
        summary: 'Partial findings',
        outputFile: 'child.txt',
        skipTranscript: false
      }
    })
  })

  it.each([
    {
      type: 'api-retry',
      retry: {
        ...identity,
        type: 'system',
        subtype: 'api_retry',
        attempt: 1,
        max_retries: 3,
        retry_delay_ms: 2000,
        error_status: null,
        error: 'server_error'
      }
    },
    {
      type: 'api-retry',
      retry: {
        agent_id: 'child',
        attempt: 1,
        max_retries: 3,
        retry_delay_ms: 2000,
        error_status: null,
        error_category: 'server_error'
      },
      subagentType: 'Explore'
    }
  ] satisfies Extract<ClaudeControl, { type: 'api-retry' }>[])(
    'retains backoff timing and source for $subagentType',
    (control) => {
      expect(toAgentRuntimeEvent(control)).toEqual({
        type: 'api-retry',
        retry: {
          attempt: 1,
          maxRetries: 3,
          retryDelayMs: 2000,
          errorStatus: null,
          errorCategory: 'server_error',
          subagentType: control.subagentType
        }
      })
    }
  )

  it('keeps zero compaction measurements and does not fabricate an anchor without metadata', () => {
    const completedAt = '2026-11-05T00:00:00.000Z'
    expect(
      toAgentRuntimeEvent({
        type: 'compaction-complete',
        anchor: { trigger: 'manual', pre_tokens: 0, post_tokens: 0, duration_ms: 0, completedAt }
      })
    ).toEqual({
      type: 'compaction-complete',
      anchor: {
        status: 'done',
        phase: 'agent-session',
        trigger: 'manual',
        preTokens: 0,
        postTokens: 0,
        durationMs: 0,
        completedAt
      }
    })
    expect(toAgentRuntimeEvent({ type: 'compaction-complete' })).toEqual({ type: 'compaction-complete' })
  })

  it.each([
    '[ede_diagnostic] result_type=assistant last_content_type=none stop_reason=end_turn',
    '[ede_diagnostic] stop_reason=end_turn last_content_type=none result_type=assistant'
  ])('normalizes empty assistant [ede_diagnostic] failures without exposing the raw token: %s', (diagnostic) => {
    const error = new ClaudeCodeResultError({
      message: diagnostic,
      errors: [diagnostic],
      subtype: 'error_during_execution'
    })

    expect(error.edeDiagnosticKind).toBe('empty_response')
    expect(error.rawDiagnostic).toBe(diagnostic)
    expect(error.i18nKey).toBe('turn.no_content')
    expect(error.detailI18nKey).toBe('turn.no_content_detail')
    expect(error.message).not.toContain('[ede_diagnostic]')
    expect(error.errors).toEqual([])
    expect(error.stack).not.toContain('[ede_diagnostic]')

    const serialized = serializeError(error)
    expect(serialized).toMatchObject({
      i18nKey: 'turn.no_content',
      detailI18nKey: 'turn.no_content_detail'
    })
    expect(JSON.stringify(serialized)).not.toContain('[ede_diagnostic]')
    expect('rawDiagnostic' in serialized).toBe(false)
  })

  it('sanitizes non-empty [ede_diagnostic] failures without misclassifying them as empty responses', () => {
    const diagnostic = '[ede_diagnostic] result_type=assistant last_content_type=tool_use stop_reason=tool_use'
    const error = new ClaudeCodeResultError({
      message: [diagnostic, 'Tool host exited'].join('; '),
      errors: [diagnostic, 'Tool host exited'],
      subtype: 'error_during_execution'
    })

    expect(error.edeDiagnosticKind).toBe('execution_error')
    expect(error.rawDiagnostic).toBe(diagnostic)
    expect(error.i18nKey).toBe('claude_code_execution_failed')
    expect(error.detailI18nKey).toBe('claude_code_execution_failed_detail')
    expect(error.message).not.toContain('[ede_diagnostic]')
    expect(error.errors).toEqual(['Tool host exited'])
    expect(error.stack).not.toContain('[ede_diagnostic]')

    const serialized = serializeError(error)
    expect(serialized).toMatchObject({
      i18nKey: 'claude_code_execution_failed',
      detailI18nKey: 'claude_code_execution_failed_detail'
    })
    expect(JSON.stringify(serialized)).not.toContain('[ede_diagnostic]')
  })
})
