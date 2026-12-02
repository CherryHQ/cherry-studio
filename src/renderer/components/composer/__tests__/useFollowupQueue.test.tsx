import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { COMPOSER_FOLLOWUPS_CACHE_KEY } from '@shared/ai/composerFollowups'

import { useFollowupQueue } from '../useFollowupQueue'

const ipcRequest = vi.hoisted(() => vi.fn())

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: ipcRequest }
}))

const item = {
  id: '11111111-1111-4111-8111-111111111111',
  draft: { text: 'held draft', tokens: [] },
  payload: { text: 'held draft', userMessageParts: [{ type: 'text' as const, text: 'held draft' }] }
}

describe('useFollowupQueue edit lifecycle', () => {
  beforeEach(() => {
    MockUseCacheUtils.resetMocks()
    ipcRequest.mockReset()
    ipcRequest.mockImplementation(async (route: string) => (route === 'ai.followups.begin_edit' ? item : true))
    MockUseCacheUtils.setSharedCacheValue(COMPOSER_FOLLOWUPS_CACHE_KEY('topic-a'), {
      items: [item],
      paused: false
    })
  })

  const beginEdit = async (scopeKey: string) => {
    const hook = renderHook((props: { scopeKey: string }) => useFollowupQueue({ scopeKey: props.scopeKey }), {
      initialProps: { scopeKey }
    })
    await act(async () => {
      await hook.result.current.editItem(item.id, {
        editingMessage: false,
        getDraft: () => ({ text: '', tokens: [] }),
        buildPayload: () => null,
        hasFiles: false,
        restore: vi.fn()
      })
    })
    expect(ipcRequest).toHaveBeenCalledWith(
      'ai.followups.begin_edit',
      expect.objectContaining({ topicId: 'topic-a', id: item.id })
    )
    ipcRequest.mockClear()
    return hook
  }

  it('releases the held edit when the composer unmounts', async () => {
    const hook = await beginEdit('topic-a')

    hook.unmount()

    await waitFor(() =>
      expect(ipcRequest).toHaveBeenCalledWith('ai.followups.release_edit', {
        topicId: 'topic-a',
        id: item.id
      })
    )
    expect(ipcRequest).not.toHaveBeenCalledWith('ai.followups.release_edit', expect.objectContaining({ consume: true }))
  })

  it('releases the held edit when the composer switches topic scope', async () => {
    const hook = await beginEdit('topic-a')

    hook.rerender({ scopeKey: 'topic-b' })

    await waitFor(() =>
      expect(ipcRequest).toHaveBeenCalledWith('ai.followups.release_edit', {
        topicId: 'topic-a',
        id: item.id
      })
    )
  })

  it.each(['consume', 'release'] as const)(
    'isolates a retained edit lease from consumeEdit in a switched-in scope (%s)',
    async (resolution) => {
      const hook = await beginEdit('topic-a')

      const lease = hook.result.current.retainEdit()
      expect(lease).toEqual({ scopeKey: 'topic-a', id: item.id })

      hook.rerender({ scopeKey: 'topic-b' })
      act(() => {
        hook.result.current.consumeEdit()
      })
      expect(ipcRequest).not.toHaveBeenCalledWith(
        'ai.followups.release_edit',
        expect.objectContaining({ topicId: 'topic-a', id: item.id })
      )

      act(() => {
        hook.result.current.settleRetainedEdit(lease!, resolution)
      })
      await waitFor(() =>
        expect(ipcRequest).toHaveBeenCalledWith('ai.followups.release_edit', {
          topicId: 'topic-a',
          id: item.id,
          ...(resolution === 'consume' ? { consume: true } : {})
        })
      )
    }
  )

  it('preserves a retained edit lease when another edit starts in a switched-in scope', async () => {
    const itemB = {
      id: '22222222-2222-4222-8222-222222222222',
      draft: { text: 'topic b draft', tokens: [] },
      payload: { text: 'topic b draft', userMessageParts: [{ type: 'text' as const, text: 'topic b draft' }] }
    }
    MockUseCacheUtils.setSharedCacheValue(COMPOSER_FOLLOWUPS_CACHE_KEY('topic-b'), {
      items: [itemB],
      paused: false
    })
    const hook = await beginEdit('topic-a')

    const lease = hook.result.current.retainEdit()
    expect(lease).toEqual({ scopeKey: 'topic-a', id: item.id })

    hook.rerender({ scopeKey: 'topic-b' })
    ipcRequest.mockImplementation(async (route: string) => (route === 'ai.followups.begin_edit' ? itemB : true))
    await act(async () => {
      await hook.result.current.editItem(itemB.id, {
        editingMessage: false,
        getDraft: () => ({ text: '', tokens: [] }),
        buildPayload: () => null,
        hasFiles: false,
        restore: vi.fn()
      })
    })
    ipcRequest.mockClear()

    act(() => {
      hook.result.current.settleRetainedEdit(lease!, 'consume')
    })
    await waitFor(() =>
      expect(ipcRequest).toHaveBeenCalledWith('ai.followups.release_edit', {
        topicId: 'topic-a',
        id: item.id,
        consume: true
      })
    )

    act(() => {
      hook.result.current.consumeEdit()
    })
    await waitFor(() =>
      expect(ipcRequest).toHaveBeenCalledWith('ai.followups.release_edit', {
        topicId: 'topic-b',
        id: itemB.id,
        consume: true
      })
    )
  })
})
