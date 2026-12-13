import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'

import { useTemporaryTopic } from '../useTemporaryTopic'

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

describe('useTemporaryTopic', () => {
  let nextId = 0

  beforeEach(() => {
    nextId = 0
    vi.clearAllMocks()
    vi.mocked(ipcApi.request).mockImplementation(async (route: string) => {
      if (route === 'ai.temporary_topic.create') {
        nextId += 1
        return { id: `temp-topic-${nextId}` } as never
      }
      if (route === 'ai.temporary_topic.delete') return undefined as never
      throw new Error(`Unexpected request ${route}`)
    })
  })

  it('leases a temporary topic for an agent on mount and deletes it on unmount', async () => {
    const { result, unmount } = renderHook(() => useTemporaryTopic({ assistantId: 'agent-1' }))

    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.topicId).toBe('temp-topic-1')
    expect(ipcApi.request).toHaveBeenCalledWith('ai.temporary_topic.create', { assistantId: 'agent-1' })

    unmount()
    expect(ipcApi.request).toHaveBeenCalledWith('ai.temporary_topic.delete', { id: 'temp-topic-1' })
  })

  it('drops the previous topic and leases a fresh one when reset() is called', async () => {
    const { result } = renderHook(() => useTemporaryTopic({ enabled: true }))

    await waitFor(() => expect(result.current.topicId).toBe('temp-topic-1'))

    act(() => {
      result.current.reset()
    })

    await waitFor(() => expect(result.current.topicId).toBe('temp-topic-2'))
    expect(ipcApi.request).toHaveBeenCalledWith('ai.temporary_topic.delete', { id: 'temp-topic-1' })
    expect(ipcApi.request).toHaveBeenCalledWith('ai.temporary_topic.create', {})
  })

  it('cleans up a temporary topic that resolves after unmount', async () => {
    const pending = deferred<{ id: string }>()
    vi.mocked(ipcApi.request).mockImplementation(async (route: string) => {
      if (route === 'ai.temporary_topic.create') return pending.promise as never
      if (route === 'ai.temporary_topic.delete') return undefined as never
      throw new Error(`Unexpected request ${route}`)
    })

    const { unmount } = renderHook(() => useTemporaryTopic({ enabled: true }))
    unmount()

    await act(async () => {
      pending.resolve({ id: 'temp-topic-raced' })
      await pending.promise
    })

    expect(ipcApi.request).toHaveBeenCalledWith('ai.temporary_topic.delete', { id: 'temp-topic-raced' })
  })
})
