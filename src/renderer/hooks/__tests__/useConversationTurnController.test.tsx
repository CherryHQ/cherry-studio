import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { streamDispatchService } from '@renderer/services/aiTransport'
import type { AiStreamOpenResponse } from '@shared/ai/transport'

import { useConversationTurnController } from '../useConversationTurnController'

const mocks = vi.hoisted(() => ({
  streamOpen: vi.fn(),
  toastError: vi.fn(),
  loggerWarn: vi.fn()
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (...args: unknown[]) => mocks.streamOpen(...args)
  }
}))

vi.mock('@renderer/services/toast', () => ({
  toast: {
    error: mocks.toastError
  }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      warn: mocks.loggerWarn
    })
  }
}))

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function renderController(initialScopeKey = 'topic-a', onError?: (error: unknown, input: string) => void) {
  const refreshMetadata = vi.fn()
  const callbacks = { onAccepted: vi.fn(), onRollback: vi.fn() }
  const view = renderHook(
    ({ scopeKey }: { scopeKey: string }) =>
      useConversationTurnController<string, { topicId: string }>({
        scopeKey,
        ...callbacks,
        ensureConversation: () => ({ topicId: scopeKey }),
        buildStreamRequest: (_input, conversation) => ({
          trigger: 'submit-message',
          topicId: conversation.topicId,
          userMessageParts: []
        }),
        refreshMetadata,
        onError
      }),
    { initialProps: { scopeKey: initialScopeKey } }
  )

  return { ...view, callbacks, refreshMetadata }
}

describe('useConversationTurnController', () => {
  beforeEach(() => {
    streamDispatchService.dispose()
    vi.clearAllMocks()
    mocks.streamOpen.mockReset()
  })

  afterEach(() => {
    streamDispatchService.dispose()
  })

  it('keeps send stable across projection renders and snapshots the current opener for each turn', async () => {
    const pending = createDeferred<{ topicId: string }>()
    const opened: string[] = []
    const { result, rerender } = renderHook(
      (version: string) =>
        useConversationTurnController<string, { topicId: string }>({
          scopeKey: 'agent-session:a',
          ensureConversation: () => pending.promise,
          buildStreamRequest: (_, { topicId }) => ({ trigger: 'submit-message', topicId, userMessageParts: [] }),
          openStream: async () => {
            opened.push(version)
            return { mode: 'started', reservedMessages: [], activeExecutions: [] }
          },
          onRollback: vi.fn()
        }),
      { initialProps: 'first' }
    )
    const send = result.current.send
    let first!: Promise<boolean>
    act(() => {
      first = send('first turn')
    })
    rerender('second')
    expect(result.current.send).toBe(send)
    await act(async () => {
      pending.resolve({ topicId: 'agent-session:a' })
      await first
      await send('second turn')
    })
    expect(opened).toEqual(['first', 'second'])
  })

  it('does not redirect a retained send command to a different conversation', async () => {
    mocks.streamOpen.mockResolvedValueOnce({ mode: 'started' })
    const { result, rerender } = renderController('topic-a')
    const send = result.current.send
    rerender({ scopeKey: 'topic-b' })
    await act(async () => {
      expect(await send('old draft')).toBe(false)
    })
    expect(mocks.streamOpen).not.toHaveBeenCalled()
  })

  it('marks the topic as starting across async conversation preparation and clears on blocked admission', async () => {
    const conversation = createDeferred<{ topicId: string }>()
    const ack = createDeferred<AiStreamOpenResponse>()
    mocks.streamOpen.mockReturnValueOnce(ack.promise)
    const { result } = renderHook(() =>
      useConversationTurnController<string, { topicId: string }>({
        scopeKey: 'topic-a',
        ensureConversation: () => conversation.promise,
        buildStreamRequest: (_input, { topicId }) => ({
          trigger: 'submit-message',
          topicId,
          userMessageParts: []
        }),
        onRollback: vi.fn()
      })
    )

    let pendingSend!: Promise<boolean>
    act(() => {
      pendingSend = result.current.send('hello')
    })
    expect(streamDispatchService.isStarting('topic-a')).toBe(true)

    await act(async () => {
      conversation.resolve({ topicId: 'topic-a' })
      await Promise.resolve()
    })
    expect(streamDispatchService.isStarting('topic-a')).toBe(true)

    await act(async () => {
      ack.resolve({ mode: 'blocked', reason: 'paused' })
      expect(await pendingSend).toBe(false)
    })
    expect(streamDispatchService.isStarting('topic-a')).toBe(false)
  })

  it('ignores a stream-open acknowledgement from a previous scope', async () => {
    const pendingAck = createDeferred<AiStreamOpenResponse>()
    mocks.streamOpen.mockReturnValueOnce(pendingAck.promise)
    const { result, rerender, callbacks, refreshMetadata } = renderController('agent-session:a')

    let sendFromA!: Promise<boolean>
    act(() => {
      sendFromA = result.current.send('from A')
    })
    await waitFor(() => expect(mocks.streamOpen).toHaveBeenCalledOnce())

    rerender({ scopeKey: 'agent-session:b' })
    await act(async () => {
      pendingAck.resolve({
        mode: 'started',
        reservedMessages: [{ id: 'assistant-a', role: 'assistant', parts: [] }]
      })
      await sendFromA
    })

    expect(result.current.phase).toBe('draft')
    expect(callbacks.onAccepted).not.toHaveBeenCalled()
    expect(refreshMetadata).toHaveBeenCalledWith(
      { topicId: 'agent-session:a' },
      expect.objectContaining({ mode: 'started' })
    )

    mocks.streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    let sentFromB: boolean | undefined
    await act(async () => {
      sentFromB = await result.current.send('from B')
    })

    expect(sentFromB).toBe(true)
    expect(result.current.phase).toBe('streaming')
  })

  it.each([false, true])(
    'returns to ready when stream open is blocked (caller owns errors: %s)',
    async (throwOnError) => {
      mocks.streamOpen.mockResolvedValueOnce({
        mode: 'blocked',
        reason: 'agent-session-workspace',
        message: 'Workspace access is required'
      })
      const onError = vi.fn()
      const { result, callbacks } = renderController('topic-a', onError)

      let sent: boolean | undefined
      await act(async () => {
        const request = result.current.send('blocked message', { throwOnError })
        if (throwOnError) await expect(request).rejects.toThrow('Workspace access is required')
        else sent = await request
      })

      if (!throwOnError) expect(sent).toBe(false)
      expect(result.current.phase).toBe('ready')
      if (throwOnError) expect(mocks.toastError).not.toHaveBeenCalled()
      else expect(mocks.toastError).toHaveBeenCalledWith('Workspace access is required')
      expect(onError).not.toHaveBeenCalled()
      expect(callbacks.onAccepted).not.toHaveBeenCalled()
      expect(callbacks.onRollback).not.toHaveBeenCalled()
    }
  )

  it('returns to draft when stream open fails', async () => {
    mocks.streamOpen.mockRejectedValueOnce(new Error('stream open failed'))
    const { result, callbacks } = renderController()

    await act(async () => {
      await expect(result.current.send('failed message')).rejects.toThrow('stream open failed')
    })

    expect(result.current.phase).toBe('draft')
    expect(callbacks.onAccepted).not.toHaveBeenCalled()
    expect(callbacks.onRollback).toHaveBeenCalledOnce()
  })

  it('does not surface a stream-open failure after switching scopes', async () => {
    const pendingAck = createDeferred<AiStreamOpenResponse>()
    mocks.streamOpen.mockReturnValueOnce(pendingAck.promise)
    const onError = vi.fn()
    const { result, rerender, callbacks } = renderController('agent-session:a', onError)

    let sendFromA!: Promise<boolean>
    act(() => {
      sendFromA = result.current.send('from A')
    })
    await waitFor(() => expect(mocks.streamOpen).toHaveBeenCalledOnce())
    rerender({ scopeKey: 'agent-session:b' })

    await act(async () => {
      pendingAck.reject(new Error('old session failed'))
      expect(await sendFromA).toBe(false)
    })

    expect(result.current.phase).toBe('draft')
    expect(callbacks.onRollback).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it.each([false, true])('keeps the new scope intact during rollback (rollback fails: %s)', async (rollbackFails) => {
    const failure = new Error('old session failed')
    mocks.streamOpen.mockRejectedValueOnce(failure)
    const pendingRollback = createDeferred<void>()
    const onError = vi.fn()
    const { result, rerender, callbacks } = renderController('agent-session:a', onError)
    vi.mocked(callbacks.onRollback).mockImplementation(async () => {
      await pendingRollback.promise
      if (rollbackFails) throw new Error('rollback failed')
    })

    let sendFromA!: Promise<boolean>
    act(() => {
      sendFromA = result.current.send('from A')
    })
    await waitFor(() => expect(callbacks.onRollback).toHaveBeenCalledOnce())
    rerender({ scopeKey: 'agent-session:b' })

    mocks.streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    await act(async () => {
      expect(await result.current.send('from B')).toBe(true)
    })
    expect(result.current.phase).toBe('streaming')

    await act(async () => {
      pendingRollback.resolve()
      expect(await sendFromA).toBe(false)
    })
    expect(result.current.phase).toBe('streaming')
    expect(onError).not.toHaveBeenCalled()
  })
})
