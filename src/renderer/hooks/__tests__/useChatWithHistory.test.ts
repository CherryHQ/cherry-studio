import { projectionIpc } from '@test-mocks/renderer/ProjectionIpc'
import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { useChatWithHistory } from '../useChatWithHistory'
import { useStreamCommands } from '../useStreamCommands'

afterEach(() => vi.restoreAllMocks())

it('does not attach to a projection for command-only consumers', async () => {
  const ipc = projectionIpc()
  const hook = renderHook(() => useStreamCommands('command-only'))
  await act(async () => {
    await hook.result.current.stop()
  })
  expect(ipc.attachments).toHaveLength(0)
  hook.unmount()
})

it.each(['paused', 'rejected'])('reports a %s submit without waiting for a stream', async (reason) => {
  const ipc = projectionIpc()
  ipc.request.mockImplementationOnce(async () => {
    if (reason === 'rejected') throw new Error('No model configured')
    return { ok: true, data: { mode: 'blocked', reason: 'paused' } }
  })
  const onError = vi.fn()
  const hook = renderHook(() => useStreamCommands('quick', onError))
  expect(await hook.result.current.sendMessage({ text: 'question' })).toBe(false)
  expect(onError).toHaveBeenCalledWith(expect.any(Error))
  hook.unmount()
})

it('updates the visible reply without replacing the current topic commands', async () => {
  const ipc = projectionIpc()
  const hook = renderHook(() => useChatWithHistory('visible', async () => {}))
  const { sendMessage, regenerate, stop } = hook.result.current
  const messages = [{ id: 'reply', role: 'assistant' as const, parts: [{ type: 'text' as const, text: 'Hello' }] }]
  await act(async () => {
    ipc.attachments[0].resolve({ kind: 'topic', topicId: 'visible', revision: 1, executions: [], messages })
  })
  expect(hook.result.current.projection?.messages).toEqual(messages)
  expect(hook.result.current.sendMessage).toBe(sendMessage)
  expect(hook.result.current.regenerate).toBe(regenerate)
  expect(hook.result.current.stop).toBe(stop)
  hook.unmount()
})

// Dropping body selections would silently call a different model or lose the branch anchor.
it('sends explicit user input and request controls without opening a chunk stream', async () => {
  const ipc = projectionIpc()
  const fallback = ipc.request.getMockImplementation()!
  const accepted: unknown[] = []
  ipc.request.mockImplementation(async (route, input) => {
    if (route === 'ai.stream.open') {
      accepted.push(input)
      return { ok: true, data: { mode: 'started' } }
    }
    return fallback(route, input)
  })
  const hook = renderHook(() => useChatWithHistory('commands', async () => {}))
  await act(async () => {
    await hook.result.current.sendMessage(
      { text: 'question' },
      {
        body: {
          parentAnchorId: 'branch',
          mentionedModels: ['p::m'],
          fastMode: true,
          serviceTier: 'priority'
        }
      }
    )
  })
  expect(accepted).toEqual([
    {
      trigger: 'submit-message',
      topicId: 'commands',
      parentAnchorId: 'branch',
      userMessageParts: [{ type: 'text', text: 'question' }],
      mentionedModelIds: ['p::m'],
      fastMode: true,
      serviceTier: 'priority',
      reasoningEffort: undefined
    }
  ])
  expect(ipc.request.mock.calls.map(([route]) => route)).not.toContain('ai.stream.attach')
  hook.unmount()
})

// A delayed command failure belongs to its captured topic, not the next selected conversation.
it('fences old dispatch errors and waits for the Main stop barrier', async () => {
  const ipc = projectionIpc()
  const fallback = ipc.request.getMockImplementation()!
  let reject!: (error: Error) => void
  let stop!: () => void
  ipc.request.mockImplementation(async (route, input) => {
    if (route === 'ai.stream.open')
      return new Promise((_resolve, fail) => {
        reject = fail
      })
    if (route === 'ai.stream.abort') {
      await new Promise<void>((resolve) => {
        stop = resolve
      })
      return { ok: true, data: undefined }
    }
    return fallback(route, input)
  })
  const onError = vi.fn()
  const hook = renderHook(({ topic }) => useStreamCommands(topic, onError), {
    initialProps: { topic: 'old-command' }
  })
  let sent!: Promise<boolean>
  act(() => {
    sent = hook.result.current.sendMessage({ text: 'old input' })
  })
  hook.rerender({ topic: 'new-command' })
  await act(async () => {
    reject(new Error('old failure'))
    await sent
  })
  expect(onError).not.toHaveBeenCalled()
  let settled = false
  let stopping!: Promise<void>
  act(() => {
    stopping = hook.result.current.stop().then(() => {
      settled = true
    })
  })
  expect(settled).toBe(false)
  await act(async () => {
    stop()
    await stopping
  })
  expect(settled).toBe(true)
  hook.unmount()
})

it('routes dispatch errors to onError without duplicating projected execution errors', async () => {
  const ipc = projectionIpc()
  const onError = vi.fn()
  const hook = renderHook(() => useChatWithHistory('single-toast', async () => {}, onError))

  await act(async () => {
    ipc.attachments[0].resolve({
      kind: 'topic',
      topicId: 'single-toast',
      revision: 1,
      executions: [
        {
          executionId: 'openai::gpt-4o',
          attemptId: 1,
          messageId: 'reply-1',
          status: 'error'
        }
      ],
      messages: [
        {
          id: 'reply-1',
          role: 'assistant',
          parts: [{ type: 'data-error', data: { name: 'Error', message: 'rate limited', stack: null } }]
        }
      ]
    })
  })
  // Execution failures are owned by useTopicCompletion -> useConversationErrorToasts, not onError.
  expect(onError).not.toHaveBeenCalled()

  const fallback = ipc.request.getMockImplementation()!
  ipc.request.mockImplementation(async (route, input) => {
    if (route === 'ai.stream.open') throw new Error('dispatch rejected')
    return fallback(route, input)
  })
  await act(async () => {
    await hook.result.current.regenerate({ body: { parentAnchorId: 'u1' } })
  })
  expect(onError).toHaveBeenCalledTimes(1)
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'dispatch rejected' }))
  hook.unmount()
})
