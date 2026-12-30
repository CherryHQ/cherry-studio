import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ServiceContainer } from '../../../../core/lifecycle/ServiceContainer'

const reassignSessionMock = vi.hoisted(() => vi.fn())

vi.mock('@application', async () => {
  const { ServiceContainer } = await import('../../../../core/lifecycle/ServiceContainer')
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const mock = mockApplicationFactory()
  ServiceContainer.reset()
  const container = ServiceContainer.getInstance()

  class AgentLifecycleService {
    reassignSession = reassignSessionMock
  }
  container.register(AgentLifecycleService)

  return {
    ...mock,
    application: {
      ...mock.application,
      get: container.get.bind(container),
      getOptional: container.getOptional.bind(container)
    }
  }
})

const {
  assertConversationsAvailableMock,
  getConversationByIdMock,
  getLatestActiveMock,
  updateMock,
  moveMock,
  reorderMock,
  reorderBatchMock
} = vi.hoisted(() => ({
  assertConversationsAvailableMock: vi.fn(),
  getConversationByIdMock: vi.fn(),
  getLatestActiveMock: vi.fn(),
  updateMock: vi.fn(),
  moveMock: vi.fn(),
  reorderMock: vi.fn(),
  reorderBatchMock: vi.fn()
}))

vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: {
    assertConversationsAvailable: assertConversationsAvailableMock,
    getConversationById: getConversationByIdMock,
    getLatestActive: getLatestActiveMock,
    update: updateMock,
    move: moveMock,
    reorder: reorderMock,
    reorderBatch: reorderBatchMock
  }
}))

import { agentSessionHandlers } from '../agentSessions'

afterAll(() => {
  ServiceContainer.reset()
})

describe('agentSessionHandlers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // `getConversationById` is synchronous; scope violations throw inline.
    getConversationByIdMock.mockReturnValue({ id: 'session-1' })
  })

  describe('/agent-sessions/latest', () => {
    it('wraps the latest session from AgentSessionService', async () => {
      const session = { id: 'session-latest' }
      getLatestActiveMock.mockReturnValueOnce(session)

      await expect(agentSessionHandlers['/agent-sessions/latest'].GET({})).resolves.toEqual({ session })
    })

    it('returns { session: null } when there are no sessions', async () => {
      getLatestActiveMock.mockReturnValueOnce(null)

      await expect(agentSessionHandlers['/agent-sessions/latest'].GET({})).resolves.toEqual({ session: null })
    })

    it('narrows the latest lookup to one agent when agentId is given', async () => {
      const session = { id: 'session-agent' }
      getLatestActiveMock.mockReturnValueOnce(session)

      await expect(
        agentSessionHandlers['/agent-sessions/latest'].GET({ query: { agentId: 'agent-1' } })
      ).resolves.toEqual({ session })

      expect(getLatestActiveMock).toHaveBeenCalledWith({ agentId: 'agent-1' })
    })

    it('rejects an empty agentId', async () => {
      await expect(agentSessionHandlers['/agent-sessions/latest'].GET({ query: { agentId: '' } })).rejects.toThrow()

      expect(getLatestActiveMock).not.toHaveBeenCalled()
    })
  })

  describe('/agent-sessions/:sessionId', () => {
    it('rejects an agentId patch because reassignment closes live runtimes outside DataApi', async () => {
      await expect(
        agentSessionHandlers['/agent-sessions/:sessionId'].PATCH({
          params: { sessionId: 'session-1' },
          body: { agentId: 'agent-2' }
        } as never)
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })

      expect(reassignSessionMock).not.toHaveBeenCalled()
      expect(updateMock).not.toHaveBeenCalled()
    })

    it('rejects a mutation for a session outside the conversation scope before touching it', async () => {
      getConversationByIdMock.mockImplementationOnce(() => {
        throw new Error('not found')
      })

      await expect(
        agentSessionHandlers['/agent-sessions/:sessionId'].PATCH({
          params: { sessionId: 'session-bg' },
          body: { name: 'Renamed' }
        })
      ).rejects.toThrow('not found')

      expect(updateMock).not.toHaveBeenCalled()
    })
  })

  describe('/agent-sessions/:id/order', () => {
    it('rejects an out-of-scope session before reordering', async () => {
      getConversationByIdMock.mockImplementationOnce(() => {
        throw new Error('not found')
      })

      await expect(
        agentSessionHandlers['/agent-sessions/:id/order'].PATCH({
          params: { id: 'session-bg' },
          body: { after: 'session-2' }
        })
      ).rejects.toThrow('not found')

      expect(reorderMock).not.toHaveBeenCalled()
    })
  })

  describe('/agent-sessions/order:batch', () => {
    it('rejects when any moved session is out of scope and reorders nothing', async () => {
      assertConversationsAvailableMock.mockImplementationOnce(() => {
        throw new Error('not found')
      })

      await expect(
        agentSessionHandlers['/agent-sessions/order:batch'].PATCH({
          body: {
            moves: [
              { id: 'session-1', anchor: { after: 'session-2' } },
              { id: 'session-bg', anchor: { after: 'session-2' } }
            ]
          }
        })
      ).rejects.toThrow('not found')

      expect(assertConversationsAvailableMock).toHaveBeenCalledWith(['session-1', 'session-bg'])
      expect(reorderBatchMock).not.toHaveBeenCalled()
    })
  })

  describe('/agent-sessions/:sessionId/move', () => {
    const GROUP_ID = '11111111-1111-4111-8111-111111111101'

    it('rejects an out-of-scope session before moving it', async () => {
      getConversationByIdMock.mockImplementationOnce(() => {
        throw new Error('not found')
      })

      await expect(
        agentSessionHandlers['/agent-sessions/:sessionId/move'].POST({
          params: { sessionId: 'session-bg' },
          body: { groupId: GROUP_ID, order: { position: 'first' } }
        })
      ).rejects.toThrow('not found')

      expect(moveMock).not.toHaveBeenCalled()
    })

    it('forwards validated move payloads to AgentSessionService.move', async () => {
      const moved = { id: 'session-1', groupId: GROUP_ID }
      moveMock.mockReturnValueOnce(moved)

      await expect(
        agentSessionHandlers['/agent-sessions/:sessionId/move'].POST({
          params: { sessionId: 'session-1' },
          body: { groupId: GROUP_ID, order: { position: 'first' } }
        })
      ).resolves.toBe(moved)

      expect(moveMock).toHaveBeenCalledWith('session-1', { groupId: GROUP_ID, order: { position: 'first' } })
    })
  })
})
