import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { snapshot } = vi.hoisted((): { snapshot: { current: { view: unknown } } } => ({
  snapshot: { current: { view: null } }
}))

vi.mock('@renderer/services/aiTransport', () => ({
  getStreamBlockedMessage: vi.fn(),
  messageProjectionService: { subscribe: () => () => {}, getSnapshot: () => snapshot.current },
  streamDispatchService: { dispatch: vi.fn() }
}))

import { aiErrorDetail } from '@shared/ipc/errors/ai'

import { useProjectedStream } from '../useStreamCommands'

function failedExecution(executionId: string, error: object) {
  return {
    view: {
      kind: 'topic',
      topicId: 'topic-1',
      executions: [{ executionId, attemptId: 1, messageId: 'message-1', status: 'error' }],
      messages: [{ id: 'message-1', role: 'assistant', parts: [{ type: 'data-error', data: error }] }]
    }
  }
}

const rejected = { name: 'AI_APICallError', message: 'token rejected', stack: null, statusCode: 401 }

describe('useProjectedStream failures', () => {
  beforeEach(() => {
    snapshot.current = { view: null }
  })

  it.each([
    ['the model that ran', 'openai-oidc::gpt-5', rejected, 'openai-oidc'],
    ['the fallback model that failed', 'openai-oidc::gpt-5', { ...rejected, providerId: 'openai' }, 'openai'],
    ['no provider for a runtime execution', 'runtime:codex', rejected, undefined]
  ])('keeps the full error and names %s', (_case, executionId, error, providerId) => {
    snapshot.current = failedExecution(executionId, error)
    const onError = vi.fn()

    renderHook(() => useProjectedStream('topic-1', onError))

    expect(onError).toHaveBeenCalledOnce()
    const failure = onError.mock.calls[0][0]
    expect(failure.message).toBe('token rejected')
    expect(aiErrorDetail(failure)).toMatchObject({ statusCode: 401 })
    expect(aiErrorDetail(failure)?.providerId).toBe(providerId)
  })
})
