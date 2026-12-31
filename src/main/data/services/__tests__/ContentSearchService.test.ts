import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DataApiErrorFactory } from '@shared/data/api/errors'
import {
  CONTENT_SEARCH_MAX_LIMIT_PER_SOURCE,
  ContentSearchQuerySchema,
  contentSearchSourceTypes,
  type SessionMessageContentSearchItem
} from '@shared/data/api/schemas/search'

const { sessionSearchMock } = vi.hoisted(() => ({
  sessionSearchMock: vi.fn()
}))

vi.mock('@data/services/AgentSessionMessageService', () => ({
  agentSessionMessageService: {
    search: sessionSearchMock
  }
}))

import { CONTENT_SEARCH_SOURCE_ADAPTERS, ContentSearchService } from '../ContentSearchService'

const sessionItem: SessionMessageContentSearchItem = {
  messageId: 'session-message-1',
  sessionId: 'session-1',
  sessionName: 'Session One',
  agentId: 'agent-1',
  agentName: 'Agent One',
  role: 'assistant',
  snippet: 'needle session',
  createdAt: '2026-05-04T00:00:00.000Z'
}

describe('ContentSearchService', () => {
  let service: ContentSearchService

  beforeEach(() => {
    vi.clearAllMocks()
    service = new ContentSearchService()
  })

  it('keeps the adapter registry exhaustive for every content source type', () => {
    expect(Object.keys(CONTENT_SEARCH_SOURCE_ADAPTERS)).toEqual([...contentSearchSourceTypes])
  })

  it('runs every source by default and returns grouped cursors', async () => {
    sessionSearchMock.mockReturnValueOnce({ items: [sessionItem], nextCursor: '300:session-message-1' })

    const result = service.search(
      ContentSearchQuerySchema.parse({
        q: '  needle  ',
        limitPerSource: 2,
        createdAtFrom: '2026-05-01T00:00:00.000Z'
      })
    )

    expect(sessionSearchMock).toHaveBeenCalledWith({
      q: 'needle',
      cursor: undefined,
      limit: 2,
      createdAtFrom: '2026-05-01T00:00:00.000Z'
    })
    expect(result).toEqual({
      query: 'needle',
      groups: [{ sourceType: 'session-message', items: [sessionItem], nextCursor: '300:session-message-1' }]
    })
  })

  it('forwards explicit source, cursor, filter, and limit options', async () => {
    sessionSearchMock.mockReturnValueOnce({ items: [sessionItem], nextCursor: undefined })

    const result = service.search(
      ContentSearchQuerySchema.parse({
        q: 'needle',
        sources: ['session-message'],
        cursors: { 'session-message': '300:session-message-1' },
        filters: { 'session-message': { sessionId: 'session-1' } },
        limitPerSource: 1
      })
    )

    expect(sessionSearchMock).toHaveBeenCalledWith({
      q: 'needle',
      sessionId: 'session-1',
      cursor: '300:session-message-1',
      limit: 1,
      createdAtFrom: undefined
    })
    expect(result.groups).toEqual([{ sourceType: 'session-message', items: [sessionItem], nextCursor: undefined }])
  })

  it('clamps direct service limitPerSource above the maximum', async () => {
    sessionSearchMock.mockReturnValueOnce({ items: [sessionItem], nextCursor: undefined })

    service.search({
      q: 'needle',
      sources: ['session-message'],
      limitPerSource: CONTENT_SEARCH_MAX_LIMIT_PER_SOURCE + 1
    })

    expect(sessionSearchMock).toHaveBeenCalledWith({
      q: 'needle',
      cursor: undefined,
      limit: CONTENT_SEARCH_MAX_LIMIT_PER_SOURCE,
      createdAtFrom: undefined
    })
  })

  it('reports malformed cursors on the source-specific cursor field', async () => {
    sessionSearchMock.mockImplementationOnce(() => {
      throw DataApiErrorFactory.validation({ cursor: ['must be a valid message cursor'] }, 'Invalid message cursor')
    })

    let err: unknown
    try {
      service.search(
        ContentSearchQuerySchema.parse({
          q: 'needle',
          sources: ['session-message'],
          cursors: { 'session-message': 'not-a-cursor' }
        })
      )
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Invalid message cursor',
      details: {
        fieldErrors: {
          'cursors.session-message': ['must be a valid message cursor']
        }
      }
    })
  })

  it('fails the full query with source context when a source has a non-cursor error', async () => {
    sessionSearchMock.mockImplementationOnce(() => {
      throw new Error('database is busy')
    })

    let err: unknown
    try {
      service.search(
        ContentSearchQuerySchema.parse({
          q: 'needle'
        })
      )
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: expect.stringContaining('content search source session-message')
    })
  })
})
