import { describe, expect, it } from 'vitest'

import type { EntitySearchResponse } from '@shared/data/api/schemas/search'

import {
  buildGlobalMessageSearchGroups,
  buildGlobalSearchGroups,
  createRecentRouteEntryFromTab,
  createRecentSessionEntryFromSession,
  getDisplayGlobalSearchRecentEntries,
  getGlobalSearchTypes,
  GLOBAL_MESSAGE_SEARCH_GROUP_COLLAPSED_LIMIT,
  GLOBAL_SEARCH_DISPLAY_RECENT_LIMIT,
  GLOBAL_SEARCH_ENTITY_GROUP_COLLAPSED_LIMIT,
  GLOBAL_SEARCH_MESSAGE_PREVIEW_LIMIT,
  GLOBAL_SEARCH_RECENT_ITEM_LIMIT,
  sanitizeGlobalSearchRecentEntries,
  upsertGlobalSearchRecentEntry
} from '../globalSearchGroups'

describe('globalSearchGroups', () => {
  it('keeps recent items de-duplicated and capped by latest access', () => {
    const entries = Array.from({ length: GLOBAL_SEARCH_RECENT_ITEM_LIMIT }, (_, index) => ({
      kind: 'session' as const,
      sessionId: `session-${index}`,
      title: `Session ${index}`,
      lastAccessTime: index
    }))

    const next = upsertGlobalSearchRecentEntry(entries, {
      kind: 'session',
      sessionId: 'session-10',
      title: 'Updated session',
      lastAccessTime: 100
    })

    expect(next).toHaveLength(GLOBAL_SEARCH_RECENT_ITEM_LIMIT)
    expect(next[0]).toEqual({
      kind: 'session',
      sessionId: 'session-10',
      title: 'Updated session',
      lastAccessTime: 100
    })
    expect(next.filter((entry) => entry.kind === 'session' && entry.sessionId === 'session-10')).toHaveLength(1)
  })

  it('preserves the recent items array reference when an upsert is structurally unchanged', () => {
    const entries = [
      {
        kind: 'session' as const,
        sessionId: 'session-1',
        title: 'Session 1',
        lastAccessTime: 20
      },
      {
        kind: 'route' as const,
        url: '/app/settings',
        title: 'Settings',
        lastAccessTime: 10
      }
    ]

    const unchanged = upsertGlobalSearchRecentEntry(entries, {
      kind: 'session',
      sessionId: 'session-1',
      title: 'Session 1',
      lastAccessTime: 20
    })
    const changed = upsertGlobalSearchRecentEntry(entries, {
      kind: 'session',
      sessionId: 'session-1',
      title: 'Session 1',
      lastAccessTime: 30
    })

    expect(unchanged).toBe(entries)
    expect(changed).not.toBe(entries)
    expect(changed[0]).toEqual(expect.objectContaining({ kind: 'session', sessionId: 'session-1', lastAccessTime: 30 }))
  })

  it('filters legacy routes and upgrades legacy topic recents into session recents', () => {
    const entries = [
      {
        kind: 'route' as const,
        url: '/app/library?resourceType=assistant',
        title: 'Library',
        lastAccessTime: 30
      },
      {
        kind: 'route' as const,
        url: '/app/chat',
        title: 'Chat',
        lastAccessTime: 25
      },
      {
        kind: 'route' as const,
        url: '/app/settings',
        title: 'Settings',
        lastAccessTime: 20
      }
    ]

    expect(sanitizeGlobalSearchRecentEntries(entries)).toEqual([
      {
        kind: 'route',
        url: '/app/settings',
        title: 'Settings',
        lastAccessTime: 20
      }
    ])

    const migrated = sanitizeGlobalSearchRecentEntries([
      {
        kind: 'topic',
        topicId: 'session-1',
        title: 'Legacy Topic',
        lastAccessTime: 40
      },
      {
        kind: 'session',
        sessionId: 'session-1',
        title: 'Newer Session',
        lastAccessTime: 10
      }
    ])
    expect(migrated).toEqual([
      {
        kind: 'session',
        sessionId: 'session-1',
        title: 'Legacy Topic',
        lastAccessTime: 40
      }
    ])

    expect(
      upsertGlobalSearchRecentEntry(entries, {
        kind: 'route',
        url: '/app/library',
        title: 'Library',
        lastAccessTime: 40
      })
    ).toEqual([
      {
        kind: 'route',
        url: '/app/settings',
        title: 'Settings',
        lastAccessTime: 20
      }
    ])
    expect(
      getDisplayGlobalSearchRecentEntries([
        ...entries,
        {
          kind: 'session',
          sessionId: 'session-1',
          title: 'Session',
          lastAccessTime: 10
        }
      ])
    ).toEqual([
      {
        kind: 'route',
        url: '/app/settings',
        title: 'Settings',
        lastAccessTime: 20
      },
      {
        kind: 'session',
        sessionId: 'session-1',
        title: 'Session',
        lastAccessTime: 10
      }
    ])
  })

  it('shows recent items only before a search query is entered', () => {
    const recentItems = Array.from({ length: GLOBAL_SEARCH_DISPLAY_RECENT_LIMIT + 1 }, (_, index) => ({
      kind: 'route' as const,
      url: `/app/item-${index}`,
      title: `Item ${index}`,
      lastAccessTime: 100 - index
    }))

    expect(
      buildGlobalSearchGroups({
        query: '',
        filter: 'all',
        recentItems,
        response: undefined
      })
    ).toEqual([
      expect.objectContaining({
        id: 'recent',
        items: expect.arrayContaining([expect.objectContaining({ id: 'route:/app/item-0' })])
      })
    ])

    const response: EntitySearchResponse = {
      query: 'agent',
      groups: [
        {
          type: 'agent',
          items: [
            {
              type: 'agent',
              id: 'agent-1',
              title: 'Agent',
              target: { agentId: 'agent-1' }
            }
          ]
        }
      ]
    }

    expect(
      buildGlobalSearchGroups({
        query: 'agent',
        filter: 'all',
        recentItems,
        response
      }).map((group) => group.id)
    ).toEqual(['agent'])
  })

  it('includes knowledge bases in all search and supports knowledge filtering', () => {
    const response: EntitySearchResponse = {
      query: 'docs',
      groups: [
        {
          type: 'knowledge-base',
          items: [
            {
              type: 'knowledge-base',
              id: 'knowledge-1',
              title: 'Docs',
              target: { knowledgeBaseId: 'knowledge-1' }
            }
          ]
        }
      ]
    }

    expect(getGlobalSearchTypes('all')).toEqual(['session', 'agent', 'knowledge-base'])
    expect(getGlobalSearchTypes('knowledge')).toEqual(['knowledge-base'])
    expect(
      buildGlobalSearchGroups({
        query: 'docs',
        filter: 'all',
        recentItems: [],
        response
      })
    ).toEqual([
      expect.objectContaining({
        id: 'knowledge-base',
        items: [expect.objectContaining({ id: 'knowledge-base:knowledge-1' })]
      })
    ])
  })

  it('creates entity-level recent entries and skips coarse chat routes', () => {
    expect(
      createRecentRouteEntryFromTab({
        id: 'library',
        type: 'route',
        url: '/app/library',
        title: 'Library',
        lastAccessTime: 10
      })
    ).toBeNull()

    expect(
      createRecentRouteEntryFromTab({
        id: 'chat',
        type: 'route',
        url: '/app/chat',
        title: 'Chat',
        lastAccessTime: 10
      })
    ).toBeNull()

    expect(
      createRecentSessionEntryFromSession(
        {
          id: 'session-1',
          name: 'Session title'
        },
        30
      )
    ).toEqual({
      kind: 'session',
      sessionId: 'session-1',
      title: 'Session title',
      lastAccessTime: 30
    })
  })

  it('maps session filter to session search types and groups', () => {
    const response: EntitySearchResponse = {
      query: 'plan',
      groups: [
        {
          type: 'agent',
          items: [
            {
              type: 'agent',
              id: 'agent-1',
              title: 'Agent',
              target: { agentId: 'agent-1' }
            }
          ]
        },
        {
          type: 'session',
          items: [
            {
              type: 'session',
              id: 'session-1',
              title: 'Session',
              target: { sessionId: 'session-1', agentId: 'agent-1' }
            }
          ]
        }
      ]
    }

    expect(getGlobalSearchTypes('session')).toEqual(['session'])
    expect(
      buildGlobalSearchGroups({
        query: 'plan',
        filter: 'session',
        recentItems: [],
        response
      })
    ).toEqual([
      expect.objectContaining({
        id: 'session',
        items: [expect.objectContaining({ id: 'session:session-1' })]
      })
    ])

    expect(
      buildGlobalSearchGroups({
        query: 'plan',
        filter: 'all',
        recentItems: [],
        response
      }).map((group) => group.id)
    ).toEqual(['session', 'agent'])
  })

  it('collapses session group only in all search', () => {
    const response: EntitySearchResponse = {
      query: 'plan',
      groups: [
        {
          type: 'session',
          items: Array.from({ length: GLOBAL_SEARCH_ENTITY_GROUP_COLLAPSED_LIMIT + 1 }, (_, index) => ({
            type: 'session',
            id: `session-${index}`,
            title: `Session ${index}`,
            target: { sessionId: `session-${index}`, agentId: 'agent-1' }
          }))
        }
      ]
    }

    const collapsedGroups = buildGlobalSearchGroups({
      query: 'plan',
      filter: 'all',
      recentItems: [],
      response
    })

    expect(collapsedGroups[0]).toEqual(
      expect.objectContaining({
        id: 'session',
        total: GLOBAL_SEARCH_ENTITY_GROUP_COLLAPSED_LIMIT + 1,
        items: expect.arrayContaining([expect.objectContaining({ id: 'session:session-0' })]),
        footer: expect.objectContaining({ kind: 'expand-results', remainingCount: 1 })
      })
    )
    expect(collapsedGroups[0]?.items).toHaveLength(GLOBAL_SEARCH_ENTITY_GROUP_COLLAPSED_LIMIT)

    const expandedGroups = buildGlobalSearchGroups({
      expandedGroupIds: new Set(['session']),
      query: 'plan',
      filter: 'all',
      recentItems: [],
      response
    })
    expect(expandedGroups[0]?.items).toHaveLength(GLOBAL_SEARCH_ENTITY_GROUP_COLLAPSED_LIMIT + 1)
    expect(expandedGroups[0]?.footer).toBeUndefined()

    const filteredGroups = buildGlobalSearchGroups({
      query: 'plan',
      filter: 'session',
      recentItems: [],
      response
    })
    expect(filteredGroups[0]?.items).toHaveLength(GLOBAL_SEARCH_ENTITY_GROUP_COLLAPSED_LIMIT + 1)
    expect(filteredGroups[0]?.footer).toBeUndefined()
  })

  it('adds a capped message preview group in all search', () => {
    const groups = buildGlobalSearchGroups({
      query: 'needle',
      filter: 'all',
      recentItems: [],
      response: { query: 'needle', groups: [] },
      messageItems: Array.from({ length: GLOBAL_SEARCH_MESSAGE_PREVIEW_LIMIT + 1 }, (_, index) => ({
        sourceType: 'session' as const,
        messageId: `message-${index}`,
        sessionId: 'session-1',
        sessionName: 'Session',
        snippet: `Snippet ${index}`,
        createdAt: `2026-01-01T00:00:0${index}.000Z`
      }))
    })

    expect(groups).toEqual([
      expect.objectContaining({
        id: 'message',
        total: GLOBAL_SEARCH_MESSAGE_PREVIEW_LIMIT + 1,
        items: expect.arrayContaining([
          expect.objectContaining({
            kind: 'message-parent',
            group: expect.objectContaining({ title: 'Session', total: GLOBAL_SEARCH_MESSAGE_PREVIEW_LIMIT + 1 })
          }),
          expect.objectContaining({ id: 'message-preview:session:session-1:message-0' })
        ]),
        footer: { kind: 'open-message-search' }
      })
    ])
    expect(groups[0]?.items.filter((item) => item.kind === 'message')).toHaveLength(GLOBAL_SEARCH_MESSAGE_PREVIEW_LIMIT)
  })

  it('groups session message results by parent session', () => {
    const groups = buildGlobalMessageSearchGroups({
      expandedParentIds: new Set(),
      items: [
        ...Array.from({ length: GLOBAL_MESSAGE_SEARCH_GROUP_COLLAPSED_LIMIT + 1 }, (_, index) => ({
          sourceType: 'session' as const,
          messageId: `message-${index}`,
          sessionId: 'session-1',
          sessionName: 'Session 1',
          snippet: `Snippet ${index}`,
          createdAt: `2026-01-01T00:00:0${index}.000Z`
        })),
        {
          sourceType: 'session',
          messageId: 'session-message-2',
          sessionId: 'session-2',
          sessionName: 'Session 2',
          snippet: 'Session 2 snippet',
          createdAt: '2026-01-01T00:00:10.000Z'
        }
      ]
    })

    expect(groups).toHaveLength(2)
    expect(groups[0]).toEqual(
      expect.objectContaining({
        id: 'session:session-1',
        sourceType: 'session',
        title: 'Session 1',
        total: GLOBAL_MESSAGE_SEARCH_GROUP_COLLAPSED_LIMIT + 1,
        items: expect.arrayContaining([expect.objectContaining({ kind: 'more', remainingCount: 1 })])
      })
    )
    expect(groups[1]).toEqual(
      expect.objectContaining({
        id: 'session:session-2',
        sourceType: 'session',
        title: 'Session 2',
        total: 1
      })
    )
  })

  it('orders messages from oldest to newest within each message search group', () => {
    const groups = buildGlobalMessageSearchGroups({
      expandedParentIds: new Set(['session:session-1']),
      items: [
        {
          sourceType: 'session',
          messageId: 'message-late',
          sessionId: 'session-1',
          sessionName: 'Session',
          snippet: 'Late snippet',
          createdAt: '2026-01-01T00:00:30.000Z'
        },
        {
          sourceType: 'session',
          messageId: 'message-early',
          sessionId: 'session-1',
          sessionName: 'Session',
          snippet: 'Early snippet',
          createdAt: '2026-01-01T00:00:10.000Z'
        },
        {
          sourceType: 'session',
          messageId: 'message-middle',
          sessionId: 'session-1',
          sessionName: 'Session',
          snippet: 'Middle snippet',
          createdAt: '2026-01-01T00:00:20.000Z'
        }
      ]
    })

    expect(
      groups[0]?.items
        .filter((item) => item.kind === 'message')
        .map((item) => (item.kind === 'message' ? item.result.messageId : item.id))
    ).toEqual(['message-early', 'message-middle', 'message-late'])
  })
})
