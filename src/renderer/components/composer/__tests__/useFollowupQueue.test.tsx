import { Blob as NodeBlob } from 'node:buffer'

import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, render, renderHook, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { KeepAliveActivity } from '@renderer/components/layout/KeepAliveActivity'
import { toast } from '@renderer/services/toast'
import { COMPOSER_FOLLOWUPS_CACHE_KEY, type ComposerFollowupQueueItem } from '@shared/ai/composerFollowups'

import {
  type FollowupEditTarget,
  type FollowupQueueItem,
  hasFollowupBlockingInput,
  useFollowupQueue
} from '../useFollowupQueue'

const ipcRequest = vi.hoisted(() => vi.fn())

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: ipcRequest }
}))

const item: ComposerFollowupQueueItem = {
  id: '11111111-1111-4111-8111-111111111111',
  draft: {
    text: 'check this',
    tokens: [{ id: 'file:pasted', kind: 'file', label: 'shot.png', index: 0, textOffset: 0 }]
  },
  payload: {
    text: 'check this',
    userMessageParts: [{ type: 'text', text: 'check this' }],
    attachments: [
      {
        fileTokenSourceId: 'pasted',
        name: 'shot.png',
        origin_name: 'shot.png',
        type: 'image',
        size: 3,
        ext: '.png',
        data: new Uint8Array([1, 2, 3])
      }
    ]
  }
}

const target = {
  isOccupied: vi.fn((_active: boolean) => false),
  restore: vi.fn((_item: FollowupQueueItem, _active: boolean) => true)
}
const removeRequest = ['ai.followups.remove', { topicId: 'topic-a', id: item.id, forEdit: true }] as const

describe('editing a queued follow-up as a draft', () => {
  let removal: PromiseWithResolvers<boolean>

  beforeEach(() => {
    MockUseCacheUtils.resetMocks()
    MockUseCacheUtils.setSharedCacheValue(COMPOSER_FOLLOWUPS_CACHE_KEY('topic-a'), { items: [item], paused: false })
    vi.clearAllMocks()
    removal = Promise.withResolvers<boolean>()
    ipcRequest.mockImplementation(async (route: string) => (route === 'ai.followups.remove' ? removal.promise : item))
  })

  it('waits for removal before restoring the file and token', async () => {
    const { result } = renderHook(() => useFollowupQueue({ scopeKey: 'topic-a' }))
    const pending = result.current.editItem(item.id, target)

    expect(target.restore).not.toHaveBeenCalled()
    expect(ipcRequest).toHaveBeenCalledExactlyOnceWith(...removeRequest)
    act(() => MockUseCacheUtils.deleteSharedCacheValue(COMPOSER_FOLLOWUPS_CACHE_KEY('topic-a')))
    removal.resolve(true)
    await pending

    expect(target.restore).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        draft: {
          text: item.draft.text,
          tokens: [expect.objectContaining({ payload: expect.objectContaining({ blob: expect.any(Blob) }) })]
        },
        payload: expect.objectContaining({
          attachments: [expect.objectContaining({ blob: expect.objectContaining({ size: 3 }) })]
        })
      }),
      true
    )
  })

  it('serializes a new attachment alongside the restored bytes on resubmission', async () => {
    const { result } = renderHook(() => useFollowupQueue({ scopeKey: 'topic-a' }))
    const { draft, payload } = result.current.items[0]
    const [restored] = payload.attachments!
    const data = new Uint8Array([4, 5, 6])
    const added = { ...restored, fileTokenSourceId: 'added', data: undefined, blob: new NodeBlob([data]) }
    const addedToken = { ...draft.tokens[0], id: 'file:added', payload: added, index: 1 }
    await result.current.enqueue(
      { ...draft, tokens: [...draft.tokens, addedToken] },
      { ...payload, attachments: [restored, added] }
    )

    const [original] = item.payload.attachments!
    expect(ipcRequest).toHaveBeenCalledExactlyOnceWith(
      'ai.followups.enqueue',
      expect.objectContaining({
        topicId: 'topic-a',
        payload: { ...item.payload, attachments: [original, { ...original, fileTokenSourceId: 'added', data }] }
      })
    )
  })

  it('leaves the editor and the queue untouched on refused removal', async () => {
    const { result } = renderHook(() => useFollowupQueue({ scopeKey: 'topic-a' }))
    removal.resolve(false)
    await result.current.editItem(item.id, target)

    expect(target.restore).not.toHaveBeenCalled()
    expect(ipcRequest).toHaveBeenCalledExactlyOnceWith(...removeRequest)
    expect(result.current.items.map(({ id }) => id)).toEqual([item.id])
  })

  it('refuses an occupied composer before touching the queue', async () => {
    const { result } = renderHook(() => useFollowupQueue({ scopeKey: 'topic-a' }))
    await result.current.editItem(item.id, { ...target, isOccupied: () => true })

    expect(toast.warning).toHaveBeenCalledOnce()
    expect(ipcRequest).not.toHaveBeenCalled()
    expect(target.restore).not.toHaveBeenCalled()
  })

  it('returns the message to the queue when input arrives while its removal is pending', async () => {
    const { result } = renderHook(() => useFollowupQueue({ scopeKey: 'topic-a' }))
    const isOccupied = vi.fn(() => false)
    const pending = result.current.editItem(item.id, { ...target, isOccupied })
    isOccupied.mockReturnValue(true)
    removal.resolve(true)
    await pending

    expect(target.restore).not.toHaveBeenCalled()
    expect(isOccupied).toHaveBeenLastCalledWith(true)
    expect(ipcRequest).toHaveBeenLastCalledWith(
      'ai.followups.enqueue',
      expect.objectContaining({
        topicId: 'topic-a',
        draft: expect.objectContaining({ text: item.draft.text }),
        payload: item.payload
      })
    )
    expect(toast.warning).toHaveBeenCalledOnce()
  })

  it('does not remove a second item while the first Edit is waiting for confirmation', async () => {
    const second = { ...item, id: '22222222-2222-4222-8222-222222222222' }
    MockUseCacheUtils.setSharedCacheValue(COMPOSER_FOLLOWUPS_CACHE_KEY('topic-a'), {
      items: [item, second],
      paused: false
    })
    const { result } = renderHook(() => useFollowupQueue({ scopeKey: 'topic-a' }))
    const firstEdit = result.current.editItem(item.id, target)
    const secondEdit = result.current.editItem(second.id, target)
    removal.resolve(true)
    await Promise.all([firstEdit, secondEdit])

    expect(ipcRequest).toHaveBeenCalledExactlyOnceWith(...removeRequest)
    expect(target.restore).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: item.id }), true)
  })

  it('allows an Edit in the next conversation while the first removal is still pending', async () => {
    const other = { ...item, id: '22222222-2222-4222-8222-222222222222' }
    MockUseCacheUtils.setSharedCacheValue(COMPOSER_FOLLOWUPS_CACHE_KEY('topic-b'), { items: [other], paused: false })
    const { result, rerender } = renderHook((scopeKey) => useFollowupQueue({ scopeKey }), { initialProps: 'topic-a' })
    const first = result.current.editItem(item.id, target)
    rerender('topic-b')
    ipcRequest.mockResolvedValueOnce(true)
    await result.current.editItem(other.id, target)
    removal.resolve(true)
    await first

    expect(target.restore.mock.calls).toEqual([
      [expect.objectContaining({ id: other.id }), true],
      [expect.objectContaining({ id: item.id }), false]
    ])
  })

  describe.each(['switch', 'unmount'])('when removal is confirmed after %s', (action) => {
    async function editThenLeave(late: Partial<FollowupEditTarget>) {
      const { result, rerender, unmount } = renderHook((scopeKey) => useFollowupQueue({ scopeKey }), {
        initialProps: 'topic-a'
      })
      const pending = result.current.editItem(item.id, { ...target, ...late })
      if (action === 'switch') rerender('topic-b')
      else unmount()
      removal.resolve(true)
      await pending
    }

    it('hands the message to the conversation it came from', async () => {
      await editThenLeave({})

      expect(target.isOccupied).toHaveBeenLastCalledWith(false)
      expect(target.restore).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: item.id }), false)
      expect(ipcRequest).toHaveBeenCalledExactlyOnceWith(...removeRequest)
    })

    it.each([
      ['its stored draft is occupied', { isOccupied: (active: boolean) => !active }],
      ['nothing there can hold it', { restore: vi.fn(() => false) }]
    ])('queues the message there again when %s', async (_reason, late) => {
      await editThenLeave(late)

      expect(target.restore).not.toHaveBeenCalled()
      expect(ipcRequest).toHaveBeenLastCalledWith(
        'ai.followups.enqueue',
        expect.objectContaining({ topicId: 'topic-a', payload: item.payload })
      )
      expect(toast.warning).not.toHaveBeenCalled()
    })
  })

  function Composer() {
    const queue = useFollowupQueue({ scopeKey: 'topic-a' })
    const [text, setText] = useState('')
    const restore = (entry: FollowupQueueItem, active: boolean) => {
      if (active) setText(entry.draft.text)
      return target.restore(entry, active)
    }
    return (
      <>
        <button type="button" onClick={() => void queue.editItem(item.id, { ...target, restore })}>
          Edit
        </button>
        <output>{text}</output>
      </>
    )
  }

  const tab = (mode: 'visible' | 'hidden') => (
    <KeepAliveActivity mode={mode}>
      <Composer />
    </KeepAliveActivity>
  )

  it.each(['before', 'during'])(
    'keeps a removal confirmed %s tab suspension without any further IPC',
    async (timing) => {
      const view = render(tab('visible'))
      if (timing === 'before') removal.resolve(true)
      await userEvent.setup().click(screen.getByRole('button', { name: 'Edit' }))
      view.rerender(tab('hidden'))
      if (timing === 'during') await act(async () => removal.resolve(true))
      view.rerender(tab('visible'))

      expect(screen.getByRole('status')).toHaveTextContent(item.draft.text)
      expect(ipcRequest).toHaveBeenCalledExactlyOnceWith(...removeRequest)
    }
  )

  it('hands the message to the stored draft if the suspended tab closes before confirmation', async () => {
    const view = render(tab('visible'))
    await userEvent.setup().click(screen.getByRole('button', { name: 'Edit' }))
    view.rerender(tab('hidden'))
    view.unmount()
    await act(async () => removal.resolve(true))
    expect(target.restore).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: item.id }), false)
  })
})

describe('hasFollowupBlockingInput', () => {
  const quote = { id: 'quote:1', kind: 'quote' as const, label: 'Quote', index: 0, textOffset: 0 }
  const knowledge = {
    id: 'knowledge:notes',
    kind: 'knowledge' as const,
    label: 'Notes',
    promptText: 'Use Notes.',
    index: 0,
    textOffset: 0
  }

  it.each([
    ['blocks on text', { text: 'hi', tokens: [] }, 0, true],
    ['blocks on a standalone token beside blank text', { text: '   ', tokens: [quote] }, 0, true],
    ['blocks on a file beside blank text', { text: '   ', tokens: [] }, 1, true],
    ['allows whitespace only', { text: '  \n', tokens: [] }, 0, false],
    ['allows a knowledge selection and whitespace', { text: 'Use Notes.  ', tokens: [knowledge] }, 0, false]
  ])('%s', (_name, draft, filesCount, expected) => {
    expect(hasFollowupBlockingInput(draft, filesCount)).toBe(expected)
  })
})
