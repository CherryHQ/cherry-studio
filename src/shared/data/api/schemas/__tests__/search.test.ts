import { describe, expect, expectTypeOf, it } from 'vitest'

import { type AgentSessionMessageSearchRole } from '@shared/data/types/message'

import {
  CONTENT_SEARCH_MAX_LIMIT_PER_SOURCE,
  type ContentSearchGroup,
  ContentSearchQuerySchema,
  ENTITY_SEARCH_MAX_LIMIT_PER_TYPE,
  type EntitySearchGroup,
  type EntitySearchItem,
  EntitySearchQuerySchema,
  type SessionMessageContentSearchItem
} from '../search'

describe('EntitySearchQuerySchema', () => {
  it('trims q without applying a default limit', () => {
    expect(EntitySearchQuerySchema.parse({ q: '  agent  ' })).toEqual({
      q: 'agent'
    })
  })

  it('accepts type filters and explicit positive limitPerType', () => {
    expect(
      EntitySearchQuerySchema.parse({
        q: 'agent',
        types: ['agent', 'session'],
        updatedAtFrom: '2026-05-01T00:00:00.000Z',
        limitPerType: ENTITY_SEARCH_MAX_LIMIT_PER_TYPE
      })
    ).toEqual({
      q: 'agent',
      types: ['agent', 'session'],
      updatedAtFrom: '2026-05-01T00:00:00.000Z',
      limitPerType: ENTITY_SEARCH_MAX_LIMIT_PER_TYPE
    })
  })

  it('rejects blank q, legacy types, invalid updatedAtFrom, out-of-range limits, and message flags', () => {
    expect(() => EntitySearchQuerySchema.parse({ q: '   ' })).toThrow()
    expect(() => EntitySearchQuerySchema.parse({ q: 'agent', types: ['assistant'] })).toThrow()
    expect(() => EntitySearchQuerySchema.parse({ q: 'agent', types: ['topic'] })).toThrow()
    expect(() => EntitySearchQuerySchema.parse({ q: 'agent', updatedAtFrom: 'today' })).toThrow()
    expect(() => EntitySearchQuerySchema.parse({ q: 'agent', limitPerType: 0 })).toThrow()
    expect(() =>
      EntitySearchQuerySchema.parse({ q: 'agent', limitPerType: ENTITY_SEARCH_MAX_LIMIT_PER_TYPE + 1 })
    ).toThrow()
    expect(() => EntitySearchQuerySchema.parse({ q: 'agent', includeMessages: true })).toThrow()
  })

  it('narrows target by result type at compile time', () => {
    const assertItemNarrowing = (item: EntitySearchItem) => {
      if (item.type === 'agent') {
        expectTypeOf(item.target).toEqualTypeOf<{ agentId: string }>()
      }
      if (item.type === 'session') {
        expectTypeOf(item.target).toEqualTypeOf<{ sessionId: string; agentId: string | null }>()
      }
      if (item.type === 'knowledge-base') {
        expectTypeOf(item.target).toEqualTypeOf<{ knowledgeBaseId: string }>()
      }
    }

    const assertGroupNarrowing = (group: EntitySearchGroup) => {
      if (group.type === 'agent') {
        expectTypeOf(group.items).toEqualTypeOf<Array<Extract<EntitySearchItem, { type: 'agent' }>>>()
      }
      if (group.type === 'session') {
        expectTypeOf(group.items).toEqualTypeOf<Array<Extract<EntitySearchItem, { type: 'session' }>>>()
      }
      if (group.type === 'knowledge-base') {
        expectTypeOf(group.items).toEqualTypeOf<Array<Extract<EntitySearchItem, { type: 'knowledge-base' }>>>()
      }
    }

    expectTypeOf(assertItemNarrowing).toBeFunction()
    expectTypeOf(assertGroupNarrowing).toBeFunction()
  })
})

describe('ContentSearchQuerySchema', () => {
  it('trims q without applying a default limit', () => {
    expect(ContentSearchQuerySchema.parse({ q: '  message  ' })).toEqual({
      q: 'message'
    })
  })

  it('accepts source filters, per-source cursors, time, and explicit limitPerSource', () => {
    expect(
      ContentSearchQuerySchema.parse({
        q: 'needle',
        sources: ['session-message'],
        cursors: { 'session-message': '200:message-1' },
        filters: {
          'session-message': { sessionId: 'session-1' }
        },
        createdAtFrom: '2026-05-01T00:00:00.000Z',
        limitPerSource: CONTENT_SEARCH_MAX_LIMIT_PER_SOURCE
      })
    ).toEqual({
      q: 'needle',
      sources: ['session-message'],
      cursors: { 'session-message': '200:message-1' },
      filters: {
        'session-message': { sessionId: 'session-1' }
      },
      createdAtFrom: '2026-05-01T00:00:00.000Z',
      limitPerSource: CONTENT_SEARCH_MAX_LIMIT_PER_SOURCE
    })
  })

  it('rejects blank q, invalid sources, invalid filters, invalid createdAtFrom, and out-of-range limits', () => {
    expect(() => ContentSearchQuerySchema.parse({ q: '   ' })).toThrow()
    expect(() => ContentSearchQuerySchema.parse({ q: 'message', sources: ['topic-message'] })).toThrow()
    expect(() => ContentSearchQuerySchema.parse({ q: 'message', sources: ['topic'] })).toThrow()
    expect(() => ContentSearchQuerySchema.parse({ q: 'message', cursors: { topic: '1:m1' } })).toThrow()
    expect(() => ContentSearchQuerySchema.parse({ q: 'message', cursors: { 'session-message': '' } })).toThrow()
    expect(() =>
      ContentSearchQuerySchema.parse({ q: 'message', filters: { 'topic-message': { topicId: 'topic-1' } } })
    ).toThrow()
    expect(() =>
      ContentSearchQuerySchema.parse({ q: 'message', filters: { 'session-message': { topicId: 'topic-1' } } })
    ).toThrow()
    expect(() =>
      ContentSearchQuerySchema.parse({ q: 'message', filters: { 'knowledge-item': { knowledgeBaseId: 'kb-1' } } })
    ).toThrow()
    expect(() => ContentSearchQuerySchema.parse({ q: 'message', createdAtFrom: 'today' })).toThrow()
    expect(() => ContentSearchQuerySchema.parse({ q: 'message', limitPerSource: 0 })).toThrow()
    expect(() =>
      ContentSearchQuerySchema.parse({ q: 'message', limitPerSource: CONTENT_SEARCH_MAX_LIMIT_PER_SOURCE + 1 })
    ).toThrow()
  })

  it('narrows grouped response items by their source type', () => {
    const assertNarrowing = (group: ContentSearchGroup) => {
      if (group.sourceType === 'session-message') {
        expectTypeOf(group.items).toEqualTypeOf<SessionMessageContentSearchItem[]>()
      }
    }

    expectTypeOf(assertNarrowing).toBeFunction()
  })

  it('derives result role types from shared search role allowlists', () => {
    expectTypeOf<SessionMessageContentSearchItem['role']>().toEqualTypeOf<AgentSessionMessageSearchRole | undefined>()
  })
})
