import { projectionIpc } from '@test-mocks/renderer/ProjectionIpc'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'
import type { MessageProjectionView, TopicProjectionState } from '@shared/ai/messageProjection'

import { useConversationErrorToasts } from '../useConversationErrorToasts'
import { useTopicCompletion } from '../useTopicCompletion'

afterEach(() => vi.restoreAllMocks())

const queued = [{ id: 'queued-user', role: 'user' as const, parts: [] }]
const error = { name: 'Error', message: 'queued execution failed', stack: '' }
function terminal(
  topicId: string,
  status: 'done' | 'error' | 'unresolved'
): MessageProjectionView<TopicProjectionState> {
  return {
    kind: 'topic',
    topicId,
    revision: 1,
    executions: [
      {
        executionId: 'p::m',
        attemptId: 10,
        userMessageId: 'queued-user',
        messageId: 'reply',
        ...(status === 'unresolved' ? { status, persistenceError: error } : { status })
      }
    ],
    messages: [
      {
        id: 'reply',
        role: 'assistant',
        parts: [
          { type: 'text', text: 'answer' },
          ...(status === 'done' ? [] : [{ type: 'data-error' as const, data: error }])
        ]
      }
    ]
  }
}

// A queued ACK has no assistant attempt; only the projected user identity can settle its waiter.
it.each([
  { beforeAck: false, status: 'done' },
  { beforeAck: false, status: 'error' },
  { beforeAck: false, status: 'unresolved' },
  { beforeAck: true, status: 'done' },
  { beforeAck: true, status: 'error' },
  { beforeAck: true, status: 'unresolved' }
] as const)('settles queued recovery from projection alone: %j', async ({ beforeAck, status }) => {
  const ipc = projectionIpc()
  const topic = `queued-${beforeAck}-${status}`
  const { result } = renderHook(() => {
    const feedback = useConversationErrorToasts(topic)
    useTopicCompletion(topic, [], feedback.onFinish)
    return feedback
  })
  const accepted = Promise.withResolvers<void>()
  const outcomes: unknown[] = []
  let completion!: Promise<void>
  await act(async () => {
    completion = result.current
      .waitForFinish(async () => {
        await accepted.promise
        result.current.track([], queued)
      })
      .then(
        (success) => {
          outcomes.push(success)
        },
        (failure) => {
          outcomes.push(failure)
        }
      )
  })
  const finish = () => ipc.attachments[0].resolve(terminal(topic, status))
  if (beforeAck) await act(async () => finish())
  await act(async () => accepted.resolve())
  if (!beforeAck) await act(async () => finish())
  await waitFor(() => expect(outcomes).toEqual([status === 'done' ? true : error]))
  await completion
})

// Ordinary queued errors must show recovery feedback without any raw ai.stream.error event.
it.each(['error', 'unresolved'] as const)('reports an ordinary queued %s failure once', async (status) => {
  const ipc = projectionIpc()
  const topic = `queued-notification-${status}`
  const { result } = renderHook(() => {
    const feedback = useConversationErrorToasts(topic)
    useTopicCompletion(topic, [], feedback.onFinish)
    return feedback
  })
  act(() => result.current.track([], queued))
  await act(async () => ipc.attachments[0].resolve(terminal(topic, status)))
  await waitFor(() => expect(toast.errorFromException).toHaveBeenCalledWith(error, expect.anything()))
  act(() => ipc.emit(ipc.attachments[0].subscriptionId, { ...terminal(topic, status), patches: [], order: ['reply'] }))
  expect(toast.errorFromException).toHaveBeenCalledTimes(1)
})

// A runtime failure can finish without a structured error part (issue #24257): the
// trailing text then carries the only detail and must be surfaced as-is, instead of
// the generic stream diagnosis that misreads local failures as network interruptions.
it('surfaces the trailing text detail when an error finish carries no data-error part', async () => {
  const ipc = projectionIpc()
  const topic = 'unstructured-error-detail'
  const detail = 'Claude Code open: native-storage-unavailable'
  const { result } = renderHook(() => {
    const feedback = useConversationErrorToasts(topic)
    useTopicCompletion(topic, [], feedback.onFinish)
    return feedback
  })
  act(() => result.current.track([], queued))
  const view = terminal(topic, 'error')
  view.messages[0].parts = [{ type: 'text', text: detail }]
  await act(async () => ipc.attachments[0].resolve(view))
  await waitFor(() =>
    expect(toast.errorFromException).toHaveBeenCalledWith(
      expect.objectContaining({ message: detail }),
      expect.anything()
    )
  )
})

it('reports an unknown error when an error finish carries no detail', async () => {
  const ipc = projectionIpc()
  const topic = 'unstructured-error-bare'
  const { result } = renderHook(() => {
    const feedback = useConversationErrorToasts(topic)
    useTopicCompletion(topic, [], feedback.onFinish)
    return feedback
  })
  act(() => result.current.track([], queued))
  const view = terminal(topic, 'error')
  view.messages[0].parts = []
  await act(async () => ipc.attachments[0].resolve(view))
  await waitFor(() =>
    expect(toast.errorFromException).toHaveBeenCalledWith(
      expect.objectContaining({ message: '发生未知错误' }),
      expect.anything()
    )
  )
})

it('shows localized provider-disabled warning once for a projected steer-continuation launchError and settles dropped steers without extra toasts', async () => {
  const ipc = projectionIpc()
  const topic = 'steer-continuation-disabled'
  const warningSpy = vi.spyOn(toast, 'warning').mockImplementation(() => '')
  const errorSpy = vi.spyOn(toast, 'errorFromException')
  const { result } = renderHook(() => {
    const feedback = useConversationErrorToasts(topic)
    useTopicCompletion(topic, [], feedback.onFinish)
    return feedback
  })

  act(() => {
    result.current.track(
      [],
      [
        { id: 'steer-1', role: 'user', parts: [] },
        { id: 'steer-2', role: 'user', parts: [] }
      ]
    )
  })

  const launchFailureView: MessageProjectionView<TopicProjectionState> = {
    kind: 'topic',
    topicId: topic,
    revision: 1,
    executions: [
      {
        executionId: 'openai::gpt-4o',
        attemptId: 41,
        userMessageId: 'steer-1',
        status: 'error',
        launchError: {
          name: 'AiStreamAdmissionError',
          message: 'PROVIDER_DISABLED',
          stack: null,
          reason: 'PROVIDER_DISABLED',
          providerId: 'openai',
          modelId: 'openai::gpt-4o',
          i18nKey: 'provider_disabled'
        }
      },
      {
        executionId: 'openai::gpt-4o',
        attemptId: 42,
        userMessageId: 'steer-2',
        status: 'paused'
      }
    ],
    messages: []
  }

  await act(async () => ipc.attachments[0].resolve(launchFailureView))
  await waitFor(() =>
    expect(warningSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        description: 'gpt-4o',
        action: expect.objectContaining({ onClick: expect.any(Function) })
      })
    )
  )
  expect(warningSpy).toHaveBeenCalledTimes(1)
  expect(errorSpy).not.toHaveBeenCalled()
})
