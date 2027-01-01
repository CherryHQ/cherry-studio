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

describe('useProjectedStream error attribution', () => {
  beforeEach(() => {
    snapshot.current = { view: null }
  })

  it.each([
    ['the model that ran', 'openai-oidc::gpt-5', { message: 'Unauthorized' }, 'openai-oidc'],
    [
      'the fallback model that failed',
      'openai-oidc::gpt-5',
      { message: 'Unauthorized', providerId: 'openai' },
      'openai'
    ],
    ['no provider for a runtime execution', 'runtime:codex', { message: 'Unauthorized' }, undefined]
  ])('reports %s', (_case, executionId, error, providerId) => {
    snapshot.current = failedExecution(executionId, error)
    const onError = vi.fn()

    renderHook(() => useProjectedStream('topic-1', onError))

    expect(onError).toHaveBeenCalledOnce()
    expect(onError.mock.calls[0][0]).toBeInstanceOf(Error)
    expect(onError.mock.calls[0][0].message).toBe('Unauthorized')
    expect(onError.mock.calls[0][0].providerId).toBe(providerId)
  })
})
