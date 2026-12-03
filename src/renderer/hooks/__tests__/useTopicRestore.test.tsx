import { act, renderHook, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { createSWRTestWrapper } from '@data/hooks/__tests__/testUtils'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { Topic } from '@shared/data/types/topic'

import { useTopicById, useTopicMutations } from '../useTopic'

vi.unmock('@data/hooks/useDataApi')
vi.mock('@renderer/hooks/tab', () => ({ useCloseConversationTabs: () => vi.fn() }))

it('opens a restored topic while its first active detail request is still pending', async () => {
  const id = 'topic-to-restore'
  const topic: Topic = {
    id,
    name: 'Restored conversation',
    isNameManuallyEdited: false,
    orderKey: 'a0',
    lastActivityAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }
  const archived = DataApiErrorFactory.notFound('Topic', id)
  vi.mocked(dataApiService.get)
    .mockRejectedValueOnce(archived)
    .mockImplementationOnce(() => new Promise(() => {}))
  vi.mocked(dataApiService.post).mockResolvedValueOnce(topic)
  const { Wrapper } = createSWRTestWrapper()
  const detail = renderHook(({ topicId }: { topicId?: string }) => useTopicById(topicId), {
    wrapper: Wrapper,
    initialProps: { topicId: id }
  })
  await waitFor(() => expect(detail.result.current.error).toBe(archived))
  detail.rerender({})

  const { result } = renderHook(() => useTopicMutations(), { wrapper: Wrapper })
  await act(() => result.current.restoreTopic(id))
  detail.rerender({ topicId: id })

  expect(detail.result.current.error).toBeUndefined()
  expect(detail.result.current.topic).toEqual(topic)
})
