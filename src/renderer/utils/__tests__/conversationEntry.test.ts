import { mockCacheService } from '@test-mocks/renderer/CacheService'
import { mockDataApiService } from '@test-mocks/renderer/DataApiService'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  resolveAgentEntrySessionId,
  resolveAgentEntrySessionIdForAgent,
  resolveAgentEntrySessionIdForMode,
  resolveChatEntryTopicId,
  resolveChatEntryTopicIdForAssistant
} from '@renderer/utils/conversationEntry'
import { DataApiError, ErrorCode } from '@shared/data/api/errors'

const mocks = { getPersist: mockCacheService.getPersist, get: mockDataApiService.get }

const notFoundError = () => new DataApiError(ErrorCode.NOT_FOUND, 'not found', 404)

afterEach(() => {
  vi.clearAllMocks()
  mocks.get.mockReset()
  mocks.getPersist.mockReset()
})

describe('resolveChatEntryTopicId', () => {
  it('resolves the last-used topic when it still exists', async () => {
    mocks.getPersist.mockReturnValue('topic-last')
    mocks.get.mockResolvedValue({ id: 'topic-last' })

    await expect(resolveChatEntryTopicId()).resolves.toBe('topic-last')
    expect(mocks.getPersist).toHaveBeenCalledWith('ui.chat.last_used_topic_id')
    expect(mocks.get).toHaveBeenCalledWith('/topics/topic-last')
    expect(mocks.get).toHaveBeenCalledTimes(1)
  })

  it('falls through to the latest topic when the last-used topic was deleted', async () => {
    mocks.getPersist.mockReturnValue('topic-deleted')
    mocks.get.mockRejectedValueOnce(notFoundError()).mockResolvedValueOnce({ topic: { id: 'topic-latest' } })

    await expect(resolveChatEntryTopicId()).resolves.toBe('topic-latest')
    expect(mocks.get).toHaveBeenNthCalledWith(2, '/topics/latest')
  })

  it('asks for the latest topic when nothing is remembered', async () => {
    mocks.getPersist.mockReturnValue(null)
    mocks.get.mockResolvedValue({ topic: { id: 'topic-latest' } })

    await expect(resolveChatEntryTopicId()).resolves.toBe('topic-latest')
    expect(mocks.get).toHaveBeenCalledWith('/topics/latest')
    expect(mocks.get).toHaveBeenCalledTimes(1)
  })

  it('returns null when the library is empty', async () => {
    mocks.getPersist.mockReturnValue(null)
    mocks.get.mockResolvedValue({ topic: null })

    await expect(resolveChatEntryTopicId()).resolves.toBeNull()
  })

  it('performs a fresh latest read on each entry resolution', async () => {
    mocks.getPersist.mockReturnValue(null)
    mocks.get.mockResolvedValueOnce({ topic: { id: 'topic-first' } }).mockResolvedValueOnce({ topic: null })

    await expect(resolveChatEntryTopicId()).resolves.toBe('topic-first')
    await expect(resolveChatEntryTopicId()).resolves.toBeNull()
    expect(mocks.get).toHaveBeenCalledTimes(2)
  })

  it('rethrows non-NOT_FOUND validation errors instead of silently rebinding', async () => {
    mocks.getPersist.mockReturnValue('topic-last')
    const serverError = new DataApiError(ErrorCode.INTERNAL_SERVER_ERROR, 'boom', 500)
    mocks.get.mockRejectedValue(serverError)

    await expect(resolveChatEntryTopicId()).rejects.toBe(serverError)
    expect(mocks.get).toHaveBeenCalledTimes(1)
  })
})

describe('resolveAgentEntrySessionId', () => {
  it('resolves the last-used session when it still exists', async () => {
    mocks.getPersist.mockReturnValue('session-last')
    mocks.get.mockResolvedValue({ id: 'session-last' })

    await expect(resolveAgentEntrySessionId()).resolves.toBe('session-last')
    expect(mocks.getPersist).toHaveBeenCalledWith('ui.agent.last_used_session_id')
    expect(mocks.get).toHaveBeenCalledWith('/agent-sessions/session-last', { query: { excludeTaskSessions: true } })
  })

  it('falls through to the latest session when the last-used session was deleted', async () => {
    mocks.getPersist.mockReturnValue('session-deleted')
    mocks.get.mockRejectedValueOnce(notFoundError()).mockResolvedValueOnce({ session: { id: 'session-latest' } })

    await expect(resolveAgentEntrySessionId()).resolves.toBe('session-latest')
    expect(mocks.get).toHaveBeenNthCalledWith(2, '/agent-sessions/latest')
  })

  it('rejects a cached task conversation through the ordinary-entry filter and restores the latest', async () => {
    mocks.getPersist.mockReturnValue('task-session')
    mocks.get.mockImplementation(async (path, options) => {
      if (path === '/agent-sessions/latest') return { session: { id: 'ordinary-session' } }
      if (options?.query?.excludeTaskSessions) throw notFoundError()
      return { id: 'task-session' }
    })
    await expect(resolveAgentEntrySessionId()).resolves.toBe('ordinary-session')
  })

  it('returns null when no sessions exist', async () => {
    mocks.getPersist.mockReturnValue(null)
    mocks.get.mockResolvedValue({ session: null })

    await expect(resolveAgentEntrySessionId()).resolves.toBeNull()
  })
})

describe('resolveChatEntryTopicIdForAssistant', () => {
  it('resolves the latest topic of the given assistant', async () => {
    mocks.get.mockResolvedValue({ topic: { id: 'topic-assistant' } })

    await expect(resolveChatEntryTopicIdForAssistant('assistant-1')).resolves.toBe('topic-assistant')
    expect(mocks.get).toHaveBeenCalledWith('/topics/latest', { query: { assistantId: 'assistant-1' } })
    expect(mocks.get).toHaveBeenCalledTimes(1)
  })

  it('returns null when the assistant has no topics', async () => {
    mocks.get.mockResolvedValue({ topic: null })

    await expect(resolveChatEntryTopicIdForAssistant('assistant-1')).resolves.toBeNull()
  })

  it('never consults the global last-focused topic cache', async () => {
    mocks.getPersist.mockReturnValue('topic-global')
    mocks.get.mockResolvedValue({ topic: { id: 'topic-assistant' } })

    await expect(resolveChatEntryTopicIdForAssistant('assistant-1')).resolves.toBe('topic-assistant')
    expect(mocks.getPersist).not.toHaveBeenCalled()
  })
})

describe('resolveAgentEntrySessionIdForAgent', () => {
  it('resolves the latest session of the given agent', async () => {
    mocks.get.mockResolvedValue({ session: { id: 'session-agent' } })

    await expect(resolveAgentEntrySessionIdForAgent('agent-1')).resolves.toBe('session-agent')
    expect(mocks.get).toHaveBeenCalledWith('/agent-sessions/latest', { query: { agentId: 'agent-1' } })
    expect(mocks.get).toHaveBeenCalledTimes(1)
  })

  it('returns null when the agent has no sessions', async () => {
    mocks.get.mockResolvedValue({ session: null })

    await expect(resolveAgentEntrySessionIdForAgent('agent-1')).resolves.toBeNull()
  })

  it('never consults the global last-focused session cache', async () => {
    mocks.getPersist.mockReturnValue('session-global')
    mocks.get.mockResolvedValue({ session: { id: 'session-agent' } })

    await expect(resolveAgentEntrySessionIdForAgent('agent-1')).resolves.toBe('session-agent')
    expect(mocks.getPersist).not.toHaveBeenCalled()
  })
})

describe('resolveAgentEntrySessionIdForMode', () => {
  it('prefers the remembered session when it matches the requested chat/work workspace mode', async () => {
    mocks.getPersist.mockReturnValue('session-work-1')
    mocks.get.mockResolvedValue({
      id: 'session-work-1',
      workspaceId: 'ws-user-1',
      workspace: { type: 'user' }
    })

    await expect(resolveAgentEntrySessionIdForMode('work')).resolves.toBe('session-work-1')
    expect(mocks.get).toHaveBeenCalledTimes(1)
  })

  it('scans active sessions when the remembered session belongs to the opposite mode', async () => {
    mocks.getPersist.mockReturnValue('session-chat-1')
    mocks.get
      .mockResolvedValueOnce({
        id: 'session-chat-1',
        workspaceId: 'ws-sys-1',
        workspace: { type: 'system' }
      })
      .mockResolvedValueOnce({
        items: [
          { id: 'session-chat-1', workspaceId: 'ws-sys-1', workspace: { type: 'system' } },
          { id: 'session-work-2', workspaceId: 'ws-user-2', workspace: { type: 'user' } }
        ]
      })

    await expect(resolveAgentEntrySessionIdForMode('work')).resolves.toBe('session-work-2')
  })

  it('resolves system-workspace sessions in chat mode and returns null when none exist', async () => {
    mocks.getPersist.mockReturnValue(null)
    mocks.get.mockResolvedValueOnce({
      items: [
        { id: 'session-work-1', workspaceId: 'ws-user-1', workspace: { type: 'user' } },
        { id: 'session-chat-2', workspaceId: 'ws-sys-2', workspace: { type: 'system' } }
      ]
    })

    await expect(resolveAgentEntrySessionIdForMode('chat')).resolves.toBe('session-chat-2')

    mocks.get.mockResolvedValueOnce({
      items: [{ id: 'session-work-1', workspaceId: 'ws-user-1', workspace: { type: 'user' } }]
    })
    await expect(resolveAgentEntrySessionIdForMode('chat')).resolves.toBeNull()
  })
})
