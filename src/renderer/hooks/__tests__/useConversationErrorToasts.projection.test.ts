import { projectionIpc } from '@test-mocks/renderer/ProjectionIpc'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import type { MessageProjectionView, TopicProjectionState } from '@shared/ai/messageProjection'
import type { Provider } from '@shared/data/types/provider'

import { useConversationErrorToasts } from '../useConversationErrorToasts'
import { useTopicCompletion } from '../useTopicCompletion'

vi.mock('@renderer/services/toast', (importOriginal) => importOriginal())
vi.mock('@cherrystudio/ui', async () => import('@cherrystudio/ui/components/primitives/toast'))
vi.mock('@renderer/services/mainWindowNavigation', () => ({ openSettingsTab: vi.fn() }))

beforeEach(() => {
  vi.spyOn(toast, 'errorFromException')
  vi.mocked(openSettingsTab).mockClear()
})

afterEach(() => {
  toast.closeAll()
  vi.restoreAllMocks()
})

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

it.each([
  { source: 'stream', fallback: true },
  { source: 'projection', fallback: true },
  { source: 'projection', fallback: false }
])('reports quota against the failed provider via $source (fallback=$fallback)', async ({ source, fallback }) => {
  const primary = { id: 'primary-qa', name: 'MCV Primary QA' }
  const backup = { id: 'backup-qa', name: 'MCV Backup QA' }
  const get = vi.mocked(dataApiService.get)
  get
    .mockClear()
    .mockImplementationOnce(async (path) => (path === '/providers/backup-qa' ? backup : primary) as Provider)
  const topicId = `quota-${source}-${fallback}`
  const executionId = 'primary-qa::primary-model'
  const quota = { ...error, message: 'insufficient_quota', statusCode: 429 }
  const failure = fallback ? { ...quota, providerId: backup.id, modelId: 'backup-model' } : quota
  const ipc = projectionIpc()
  const on = vi.mocked(window.api.ipcApi.on)
  on.mockClear()
  const { result } = renderHook(() => {
    const feedback = useConversationErrorToasts(topicId)
    useTopicCompletion(topicId, [], feedback.onFinish)
    return feedback
  })
  act(() => result.current.track([], queued))
  await act(async () => {
    if (source === 'stream') {
      const listener = on.mock.calls.find(([route]) => route === 'ai.stream.error')![1]
      listener({ topicId, executionId, attemptId: 10, userMessageId: queued[0].id, error: failure })
    } else {
      const view = terminal(topicId, 'error')
      view.executions[0].executionId = executionId
      view.messages[0].parts = [
        { type: 'data-error', data: { ...failure, executionFailure: toExecutionFailure(failure, executionId) } }
      ]
      ipc.attachments[0].resolve(view)
    }
  })
  await waitFor(() => expect(toast.errorFromException).toHaveBeenCalledOnce())
  const provider = fallback ? backup : primary
  expect.soft(get).toHaveBeenCalledExactlyOnceWith(`/providers/${provider.id}`)
  expect(toast.errorFromException).toHaveBeenCalledWith(
    expect.objectContaining(failure),
    expect.objectContaining({ provider, modelName: fallback ? 'backup-model' : 'primary-model' })
  )
})

it.each(['stream', 'projection', 'dismiss'])(
  'retries backup 503 after backup is disabled and handles primary quota (%s)',
  async (source) => {
    const topicId = 'retry-quota'
    const executionId = 'primary-qa::primary-model'
    const message = { id: 'reply', role: 'assistant' as const, metadata: { parentId: queued[0].id }, parts: [] }
    const backup = { id: 'backup-qa', name: 'MCV Backup QA' }
    const primary = Promise.withResolvers<Provider>()
    const get = vi.mocked(dataApiService.get).mockClear()
    get.mockImplementation(async (path) => (path === '/providers/backup-qa' ? (backup as Provider) : primary.promise))
    const on = vi.mocked(window.api.ipcApi.on).mockClear()
    const ipc = projectionIpc()
    const retry = vi.fn(async () => {
      result.current.track([{ executionId, attemptId: 10, anchorMessageId: message.id }], [message])
    })
    const { result } = renderHook(() => {
      const feedback = useConversationErrorToasts(topicId, { retry })
      useTopicCompletion(topicId, [], feedback.onFinish)
      return feedback
    })
    await result.current.report(
      { ...error, message: 'Service unavailable', statusCode: 503, providerId: backup.id, modelId: 'backup-model' },
      executionId,
      message
    )
    const initial = toast.getToastQueue().toasts[0]
    expect(initial.description).toBe('MCV Backup QA · backup-model')
    const pending = initial.action!.onClick()
    await waitFor(() => expect(retry).toHaveBeenCalledWith(message, executionId))

    // Main skips the disabled backup, so only the primary failure reaches the renderer.
    const quota = { ...error, message: 'insufficient_quota', statusCode: 429 }
    await act(async () => {
      if (source === 'projection') {
        const view = terminal(topicId, 'error')
        view.executions[0].executionId = executionId
        view.messages[0].parts = [
          { type: 'data-error', data: { ...quota, executionFailure: toExecutionFailure(quota, executionId) } }
        ]
        ipc.attachments[0].resolve(view)
      } else {
        const listener = on.mock.calls.find(([route]) => route === 'ai.stream.error')![1]
        listener({ topicId, executionId, attemptId: 10, error: quota })
      }
    })
    expect.soft(get).toHaveBeenLastCalledWith('/providers/primary-qa')
    if (source === 'dismiss') toast.closeToast(initial.key)
    primary.resolve({ id: 'primary-qa', name: 'MCV Primary QA' } as Provider)
    await pending
    get.mockReset()
    if (source === 'dismiss') {
      expect(toast.getToastQueue().toasts).toHaveLength(0)
      return
    }
    const replacement = toast.getToastQueue().toasts.find((item) => item.key === initial.key)!
    expect.soft(replacement.description).toBe('MCV Primary QA · primary-model')
    await replacement.action!.onClick()
    expect(openSettingsTab).toHaveBeenCalledExactlyOnceWith('/settings/provider?id=primary-qa')
  }
)
