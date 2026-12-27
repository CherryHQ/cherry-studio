/**
 * Tests for useAgentSessionStreamStatuses after migrating to
 * useSharedCacheSelector: the signature string is replaced by an explicit Map
 * comparator (session id, status, isPending), so both its equal branch (raw
 * entry fields change, derived state doesn't → no re-render) and its unequal
 * branch (derived state changes → re-render) must hold.
 */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import { resolveAgentSessionStatusBucket } from '@renderer/utils/chat/sessionListHelpers'
import { AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY } from '@shared/ai/agentSessionBackgroundTasks'
import { AGENT_SESSION_READINESS_CACHE_KEY } from '@shared/ai/agentSessionReadiness'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { TopicStatusSnapshotEntry, TopicStreamStatus } from '@shared/ai/transport'

import { useAgentSessionStreamStatuses } from '../useAgentSessionStreamStatuses'

// Undo the global mocks — these tests need the real cache wiring.
vi.unmock('@data/CacheService')
vi.unmock('@data/hooks/useCache')

const SESSION_ID = 'session-stream-test'
const KEY = `topic.stream.statuses.${buildAgentSessionTopicId(SESSION_ID)}` as const

const makeEntry = (status: TopicStreamStatus, lastCompletedAt: number): TopicStatusSnapshotEntry => ({
  status,
  activeExecutions: [],
  awaitingApprovalAnchors: [],
  lastCompletedAt
})

beforeEach(() => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      cache: {
        broadcastSync: vi.fn(),
        onSync: vi.fn(),
        getAllShared: vi.fn(async () => ({}))
      }
    }
  })

  // The singleton persists across tests — make sure the key starts absent.
  cacheService.deleteShared(KEY)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('useAgentSessionStreamStatuses', () => {
  it('tracks child activity after the reply ends and returns to idle with only a background shell', () => {
    const key = AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY(SESSION_ID)
    const child = { id: 'child', type: 'subagent', description: 'Review' }
    const shell = { id: 'server', type: 'local_bash', description: 'pnpm dev' }
    const { result, unmount } = renderHook(() => useAgentSessionStreamStatuses([SESSION_ID]))
    const bucket = () => resolveAgentSessionStatusBucket({ completedAt: null }, result.current.get(SESSION_ID))
    try {
      act(() => cacheService.setShared(key, [child]))
      expect(bucket()).toBe('active')
      act(() => cacheService.setShared(KEY, makeEntry('done', 1)))
      expect(bucket()).toBe('active')
      act(() => cacheService.setShared(key, [shell, { ...child, type: 'local_agent' }]))
      expect(bucket()).toBe('active')
      act(() => cacheService.setShared(key, [child, { ...child, id: 'other', requiresAction: true }]))
      expect(bucket()).toBe('needs-you')
      act(() => cacheService.setShared(key, [shell]))
      expect(bucket()).toBe('idle')
      act(() => cacheService.setShared(key, [{ ...child, type: 'local_workflow' }]))
      expect(bucket()).toBe('active')
      act(() => {
        cacheService.deleteShared(key)
      })
      expect(bucket()).toBe('idle')
    } finally {
      unmount()
      cacheService.deleteShared(key)
    }
  })

  it('classifies a published status into the session map', () => {
    const { result } = renderHook(() => useAgentSessionStreamStatuses([SESSION_ID]))

    act(() => {
      cacheService.setShared(KEY, makeEntry('streaming', 1))
    })

    expect(result.current.get(SESSION_ID)).toEqual({
      isPending: true,
      isStreaming: true,
      isAwaitingApproval: false,
      status: 'streaming'
    })
  })

  it('follows a recovered run on its original topic and switches back for the next admission', () => {
    const route = `agent.session.stream_topic.${SESSION_ID}` as const
    const topic = `agent-session:${SESSION_ID}/context/recovered`
    const { result } = renderHook(() => useAgentSessionStreamStatuses([SESSION_ID]))
    act(() => {
      cacheService.setShared(KEY, makeEntry('done', 1))
      cacheService.setShared(`topic.stream.statuses.${topic}`, makeEntry('streaming', 0))
      cacheService.setShared(route, topic)
    })
    expect(result.current.get(SESSION_ID)?.isPending).toBe(true)
    act(() => cacheService.setShared(route, null))
    expect(result.current.get(SESSION_ID)?.status).toBe('done')
  })

  it('comparator unequal branch: derived state change re-renders with the new map', () => {
    act(() => {
      cacheService.setShared(KEY, makeEntry('streaming', 1))
    })

    const { result } = renderHook(() => useAgentSessionStreamStatuses([SESSION_ID]))
    expect(result.current.get(SESSION_ID)?.isPending).toBe(true)

    act(() => {
      cacheService.setShared(KEY, makeEntry('done', 3))
    })

    expect(result.current.get(SESSION_ID)).toEqual({
      isPending: false,
      isStreaming: false,
      isAwaitingApproval: false,
      status: 'done'
    })
  })

  it('tracks isAwaitingApproval for both terminal awaiting-approval status and mid-stream anchors', () => {
    const { result } = renderHook(() => useAgentSessionStreamStatuses([SESSION_ID]))

    act(() => {
      cacheService.setShared(KEY, makeEntry('awaiting-approval', 1))
    })
    expect(result.current.get(SESSION_ID)).toEqual({
      isPending: true,
      isStreaming: false,
      isAwaitingApproval: true,
      status: 'awaiting-approval'
    })

    // Keep raw status fixed at 'streaming' so only isAwaitingApproval changes trigger updates.
    act(() => {
      cacheService.setShared(KEY, makeEntry('streaming', 1))
    })
    expect(result.current.get(SESSION_ID)).toEqual({
      isPending: true,
      isStreaming: true,
      isAwaitingApproval: false,
      status: 'streaming'
    })

    act(() => {
      cacheService.setShared(KEY, {
        status: 'streaming',
        activeExecutions: [],
        awaitingApprovalAnchors: [{ anchorMessageId: 'msg-1' } as never],
        lastCompletedAt: 1
      })
    })
    expect(result.current.get(SESSION_ID)).toEqual({
      isPending: true,
      isStreaming: true,
      isAwaitingApproval: true,
      status: 'streaming'
    })

    act(() => {
      cacheService.setShared(KEY, makeEntry('streaming', 1))
    })
    expect(result.current.get(SESSION_ID)).toEqual({
      isPending: true,
      isStreaming: true,
      isAwaitingApproval: false,
      status: 'streaming'
    })
  })

  it('surfaces readiness pending approval without fabricating an active turn', () => {
    const readinessKey = AGENT_SESSION_READINESS_CACHE_KEY(SESSION_ID)
    const { result, unmount } = renderHook(() => useAgentSessionStreamStatuses([SESSION_ID]))
    try {
      act(() => {
        cacheService.setShared(readinessKey, { busy: true, reason: 'pending_approval' })
      })
      expect(result.current.get(SESSION_ID)).toEqual({
        isPending: false,
        isStreaming: false,
        isAwaitingApproval: true,
        status: undefined
      })

      act(() => {
        cacheService.setShared(readinessKey, { busy: true, reason: 'background_work' })
      })
      expect(result.current.get(SESSION_ID)).toBeUndefined()

      act(() => {
        cacheService.setShared(readinessKey, { busy: true, reason: 'pending_approval' })
        cacheService.setShared(KEY, makeEntry('streaming', 1))
      })
      expect(result.current.get(SESSION_ID)).toEqual({
        isPending: true,
        isStreaming: true,
        isAwaitingApproval: true,
        status: 'streaming'
      })

      act(() => {
        cacheService.deleteShared(readinessKey)
      })
      expect(result.current.get(SESSION_ID)).toEqual({
        isPending: true,
        isStreaming: true,
        isAwaitingApproval: false,
        status: 'streaming'
      })
    } finally {
      unmount()
      cacheService.deleteShared(readinessKey)
    }
  })
})
