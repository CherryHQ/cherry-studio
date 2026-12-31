import { renderHook } from '@testing-library/react'
import type { Editor } from '@tiptap/core'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'

import { useEntityReferenceMentionItems } from '../useEntityReferenceMentionSource'

vi.mock('@data/DataApiService', () => ({
  dataApiService: { get: vi.fn() }
}))

const fakeEditor = {
  state: {
    doc: {
      descendants: vi.fn()
    }
  }
} as unknown as Editor

describe('useEntityReferenceMentionItems', () => {
  beforeEach(() => {
    vi.mocked(dataApiService.get).mockReset()
  })

  it('lists recent agent sessions for empty queries and excludes the active session', async () => {
    vi.mocked(dataApiService.get).mockResolvedValueOnce({
      items: [
        { id: 'session-old', name: 'Old task', agentId: 'agent-1', lastActivityAt: '2026-01-01T00:00:00.000Z' },
        { id: 'session-self', name: 'Current task', agentId: 'agent-1', lastActivityAt: '2026-01-03T00:00:00.000Z' },
        { id: 'session-new', name: 'New task', agentId: 'agent-1', lastActivityAt: '2026-01-02T00:00:00.000Z' }
      ]
    })

    const { result } = renderHook(() => useEntityReferenceMentionItems({ excludeId: 'session-self' }))
    const items = await result.current.getItems({ query: '   ', editor: fakeEditor })

    expect(dataApiService.get).toHaveBeenCalledWith('/agent-sessions', { query: { limit: 200 } })
    expect(items.map((item) => item.id)).toEqual(['reference:session:session-new', 'reference:session:session-old'])
  })

  it('searches agent sessions by name for non-empty queries', async () => {
    vi.mocked(dataApiService.get).mockResolvedValueOnce({
      query: 'launch',
      groups: [
        {
          type: 'session',
          items: [
            {
              type: 'session',
              id: 'session-1',
              title: 'Launch checklist',
              subtitle: 'Ops Agent',
              target: { sessionId: 'session-1', agentId: 'agent-1' }
            }
          ]
        }
      ]
    })

    const { result } = renderHook(() => useEntityReferenceMentionItems({}))
    const items = await result.current.getItems({ query: ' launch ', editor: fakeEditor })

    expect(dataApiService.get).toHaveBeenCalledWith('/search/entities', {
      query: { q: 'launch', types: ['session'], limitPerType: 50 }
    })
    expect(items.map((item) => ({ id: item.id, label: item.label, description: item.description }))).toEqual([
      { id: 'reference:session:session-1', label: 'Launch checklist', description: 'Ops Agent' }
    ])
  })
})
