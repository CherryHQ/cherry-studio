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

  it('maps the SDK run id onto task event data and omits it when absent', () => {
    expect(
      toAgentRuntimeEvent({
        type: 'background-task-event',
        data: {
          status: 'in_progress',
          message: {
            ...identity,
            type: 'system',
            subtype: 'task_started',
            task_id: 'child',
            run_id: 'run-2',
            tool_use_id: 'continue',
            description: 'Resumed',
            task_type: 'local_agent'
          }
        }
      })
    ).toMatchObject({
      type: 'background-task-event',
      data: {
        event: 'started',
        taskId: 'child',
        toolUseId: 'continue',
        runId: 'run-2',
        status: 'in_progress'
      }
    })

    const withoutRun = toAgentRuntimeEvent({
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
    expect(withoutRun).toEqual({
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

  it('normalizes non-Anthropic refusal results and classifies them as content errors', () => {
    const raw =
      "API Error: cherryin:google/gemini-3.6-flash[1m] can't help with this. Start a new session to continue.\n\nLearn more: https://www.anthropic.com/legal/aup\n\nMessage ID: msg_mock_30628"
    const error = new ClaudeCodeResultError(
      {
        message: raw,
        errors: [raw],
        subtype: 'success',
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
        },
        refusalOriginalModel: 'cherryin:google/gemini-3.6-flash[1m]'
      }
    )
    expect(error.message).not.toContain('anthropic.com/legal/aup')
    expect(error.message).not.toContain('[1m]')
    expect(error.message).toContain('CherryIN / google/gemini-3.6-flash')
    expect(error.errors[0]).toBe(error.message)
    expect(error.finishReason).toBe('refusal')
    expect(error.providerErrorCategory).toBe('content')
    expect(serializeError(error)).toMatchObject({
      message: error.message,
      finishReason: 'refusal',
      providerErrorCategory: 'content'
    })
  })

  it('preserves first-party Anthropic refusal copy while still classifying it as content', () => {
    const raw =
      "API Error: claude-sonnet-4-5 can't help with this. Start a new session to continue.\n\nLearn more: https://www.anthropic.com/legal/aup"
    const error = new ClaudeCodeResultError(
      {
        message: raw,
        errors: [raw],
        subtype: 'success',
        stopReason: 'refusal'
      },
      {
        refusalAttribution: {
          primary: {
            isFirstPartyAnthropic: true,
            providerId: 'anthropic',
            providerName: 'Anthropic',
            modelId: 'claude-sonnet-4-5'
          }
        }
      }
    )
    expect(error.message).toBe(raw)
    expect(error.errors).toEqual([raw])
    expect(error.finishReason).toBe('refusal')
    expect(error.providerErrorCategory).toBe('content')
  })

  it('preserves HTTP 403 account policy errors that mention Anthropic AUP without reclassifying as refusal', () => {
    const raw = 'API Error: 403 Account suspended for violating https://www.anthropic.com/legal/aup'
    const error = new ClaudeCodeResultError(
      {
        message: raw,
        errors: [raw],
        subtype: 'success',
        statusCode: 403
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
    expect(error.message).toBe(raw)
    expect(error.errors).toEqual([raw])
    expect(error.statusCode).toBe(403)
    expect(error.finishReason).toBeUndefined()
    expect(error.providerErrorCategory).toBeUndefined()
  })
})
