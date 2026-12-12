import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { MockUseDataApiUtils, mockUseDataChange, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'

import { getTopicMessages, useTopicById } from '../useTopic'

vi.mock('@renderer/ipc', () => ({
  useIpcOn: vi.fn()
}))

const apiMessage = (id: string, isContextBoundary = false) => ({
  id,
  topicId: 'topic-a',
  parentId: 'root',
  role: 'user' as const,
  data: {
    parts: isContextBoundary ? [{ type: 'data-clear' as const, data: {} }] : [{ type: 'text' as const, text: id }]
  },
  searchableText: '',
  status: 'success' as const,
  siblingsGroupId: 0,
  modelId: null,
  messageSnapshot: null,
  stats: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
})

describe('getTopicMessages', () => {
  beforeEach(() => {
    MockDataApiUtils.resetMocks()
    vi.clearAllMocks()
  })

  it('filters clear markers and does not count them toward maxMessages', async () => {
    vi.mocked(dataApiService.get)
      .mockResolvedValueOnce({
        items: [{ message: apiMessage('clear-1', true) }, { message: apiMessage('newer') }],
        nextCursor: 'older-page',
        activeNodeId: 'newer',
        assistantId: 'assistant-1',
        rootId: 'root'
      })
      .mockResolvedValueOnce({
        items: [{ message: apiMessage('older') }],
        nextCursor: undefined,
        activeNodeId: 'newer',
        assistantId: 'assistant-1',
        rootId: 'root'
      })

    const messages = await getTopicMessages('topic-a', { maxMessages: 2 })

    expect(dataApiService.get).toHaveBeenCalledTimes(2)
    expect(messages.map((message) => message.id)).toEqual(['older', 'newer'])
  })

  it('filters awaiting-input messages and does not count them toward maxMessages', async () => {
    const awaitingInput = {
      ...apiMessage('awaiting-input'),
      data: { parts: [] }
    }

    vi.mocked(dataApiService.get)
      .mockResolvedValueOnce({
        items: [{ message: awaitingInput }, { message: apiMessage('newer') }],
        nextCursor: 'older-page',
        activeNodeId: 'awaiting-input',
        assistantId: 'assistant-1',
        rootId: 'root'
      })
      .mockResolvedValueOnce({
        items: [{ message: apiMessage('older') }],
        nextCursor: undefined,
        activeNodeId: 'awaiting-input',
        assistantId: 'assistant-1',
        rootId: 'root'
      })

    const messages = await getTopicMessages('topic-a', { maxMessages: 2 })

    expect(dataApiService.get).toHaveBeenCalledTimes(2)
    expect(messages.map((message) => message.id)).toEqual(['older', 'newer'])
  })

  it('lets a later message cite tool results from an earlier page', async () => {
    const searchPart = {
      type: 'tool-web_search' as const,
      toolCallId: 'search-1',
      state: 'output-available' as const,
      input: { query: 'q' },
      output: [{ id: '3f2a1b9c-1', title: 'First', url: 'https://a.com/x', content: 'alpha' }]
    }
    const searched = { ...apiMessage('searched'), role: 'assistant' as const, data: { parts: [searchPart] } }
    const followUp = {
      ...apiMessage('follow-up'),
      role: 'assistant' as const,
      data: { parts: [{ type: 'text' as const, text: 'still [cite:3f2a1b9c-1]' }] }
    }

    vi.mocked(dataApiService.get)
      .mockResolvedValueOnce({
        items: [{ message: followUp }],
        nextCursor: 'older-page',
        activeNodeId: 'follow-up',
        assistantId: 'assistant-1',
        rootId: 'root'
      })
      .mockResolvedValueOnce({
        items: [{ message: searched }],
        nextCursor: undefined,
        activeNodeId: 'follow-up',
        assistantId: 'assistant-1',
        rootId: 'root'
      })

    const messages = await getTopicMessages('topic-a')

    expect(messages.map((message) => message.id)).toEqual(['searched', 'follow-up'])
    expect(messages[0].priorCitationParts).toBeUndefined()
    expect(messages[1].priorCitationParts).toEqual([searchPart])
  })

  it('filters awaiting-input messages from sibling groups', async () => {
    const awaitingInputSibling = {
      ...apiMessage('awaiting-input-sibling'),
      data: { parts: [] }
    }
    const assistantSibling = {
      ...apiMessage('assistant-sibling'),
      role: 'assistant' as const
    }

    vi.mocked(dataApiService.get).mockResolvedValueOnce({
      items: [
        {
          message: apiMessage('user'),
          siblingsGroup: [awaitingInputSibling, assistantSibling]
        }
      ],
      nextCursor: undefined,
      activeNodeId: 'assistant-sibling',
      assistantId: 'assistant-1',
      rootId: 'root'
    })

    const messages = await getTopicMessages('topic-a')

    expect(messages.map((message) => message.id)).toEqual(['user', 'assistant-sibling'])
  })
})

describe('useTopicById', () => {
  beforeEach(() => {
    MockUseDataApiUtils.resetMocks()
    vi.clearAllMocks()
  })

  it('scopes concrete topic notifications by route and filters their entity id', () => {
    renderHook(() => useTopicById('topic-a'))
    const mutate = mockUseQuery.mock.results.at(-1)?.value.mutate
    const listener = mockUseDataChange.mock.calls.at(-1)?.[1]
    expect(mockUseDataChange).toHaveBeenCalledWith('/topics/:id', expect.any(Function), {
      routeParams: { id: 'topic-a' }
    })

    listener?.([{ endpoint: '/topics/:id', entityIds: ['topic-b'] }])
    expect(mutate).not.toHaveBeenCalled()

    listener?.([{ endpoint: '/topics/:id', entityIds: ['topic-a'] }])
    expect(mutate).toHaveBeenCalledOnce()
  })
})
