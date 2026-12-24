import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement, type PropsWithChildren, useEffect } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import type { AgentDelegationListItem } from '@shared/ai/agentSessionDelivery'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'
import type { CherryUIMessage } from '@shared/data/types/message'

import { normalizeDelegationFlowMessages } from '../../../messages/normalizeDelegationFlowMessages'
import { useSessionDelegationsIndicator } from '../AgentSubagentsPane'
import { useSessionDelegations } from '../useSessionDelegations'

const mocks = vi.hoisted(() => ({
  dataChangeListeners: new Map<string, Set<(effects: readonly DataApiDataChangeEffect[]) => void>>(),
  sessionById: new Map<string, Record<string, unknown>>()
}))

vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useDataChange: (route: string, listener: (effects: readonly DataApiDataChangeEffect[]) => void) => {
    useEffect(() => {
      let bucket = mocks.dataChangeListeners.get(route)
      if (!bucket) {
        bucket = new Set()
        mocks.dataChangeListeners.set(route, bucket)
      }
      bucket.add(listener)
      return () => {
        bucket?.delete(listener)
      }
    }, [route, listener])
  }
}))

vi.mock('@renderer/hooks/agent/useSession', () => ({
  useSession: (sessionId: string | null) => ({
    session: sessionId ? mocks.sessionById.get(sessionId) : undefined,
    isLoading: false
  })
}))

function emitDataChange(route: string, effects: readonly DataApiDataChangeEffect[]) {
  for (const listener of mocks.dataChangeListeners.get(route) ?? []) {
    listener(effects)
  }
}

function makeMessage(overrides: Partial<CherryUIMessage> = {}): CherryUIMessage {
  return {
    id: 'msg-1',
    role: 'user',
    parts: [],
    ...overrides
  }
}

function makeDelegationItem(overrides: Partial<AgentDelegationListItem> = {}): AgentDelegationListItem {
  return {
    requestId: 'req-1',
    originSessionId: 'origin-1',
    targetSessionId: 'child-1',
    agentId: 'sub-1',
    agentName: 'OpenCode',
    sessionName: 'Inspect repo',
    workspacePath: '/tmp/work',
    terminal: false,
    approvals: [],
    createdAt: '2026-12-17T00:00:00.000Z',
    delivery: {
      version: 1,
      delegation: true,
      sender: { agentId: 'parent-agent', sessionId: 'origin-1' },
      receiver: { agentId: 'sub-1', sessionId: 'child-1' },
      replyPolicy: 'completion',
      sourceMessageId: null,
      status: 'delivering',
      statusAt: '2026-12-17T00:00:00.000Z',
      outcome: null,
      error: null,
      inReplyTo: null,
      turnRef: null
    },
    ...overrides
  }
}

const swrWrapper = ({ children }: PropsWithChildren) =>
  createElement(SWRConfig, { value: { provider: () => new Map(), dedupingInterval: 0 } }, children)

beforeEach(() => {
  mocks.dataChangeListeners.clear()
  mocks.sessionById.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('normalizeDelegationFlowMessages', () => {
  it('strips delivery metadata from incoming delegation task user messages', () => {
    const incomingTask = makeMessage({
      id: 'req-1',
      role: 'user',
      metadata: {
        delivery: {
          version: 1,
          delegation: true,
          sender: { agentId: 'parent-agent', sessionId: 'parent-session' },
          receiver: { agentId: 'child-agent', sessionId: 'child-session' },
          senderSnapshot: { agentName: 'Google Antigravity', sessionName: 'Ready' },
          receiverSnapshot: { agentName: 'OpenCode', sessionName: 'OpenCode' },
          replyPolicy: 'completion',
          sourceMessageId: null,
          status: 'consumed',
          statusAt: '2026-12-17T00:01:00.000Z',
          outcome: 'success',
          error: null,
          inReplyTo: null,
          turnRef: 'reply-1'
        }
      }
    })
    const assistantReply = makeMessage({
      id: 'reply-1',
      role: 'assistant',
      metadata: {
        stats: { totalTokens: 9564, inputTokens: 9500, outputTokens: 64 }
      }
    })

    const normalized = normalizeDelegationFlowMessages([incomingTask, assistantReply])
    expect(normalized).toHaveLength(2)
    expect(normalized[0].metadata?.delivery).toBeUndefined()
    expect(normalized[1]).toBe(assistantReply)
  })

  it('preserves approval review notices, reply envelopes, and non-delegation deliveries', () => {
    const approvalNotice = makeMessage({
      id: 'app-1',
      role: 'user',
      metadata: {
        delivery: {
          version: 1,
          delegation: true,
          sender: { agentId: 'child-agent', sessionId: 'child-session' },
          receiver: { agentId: 'parent-agent', sessionId: 'parent-session' },
          replyPolicy: 'completion',
          sourceMessageId: null,
          status: 'consumed',
          statusAt: '2026-12-17T00:01:00.000Z',
          outcome: 'success',
          error: null,
          inReplyTo: null,
          turnRef: null,
          approvalReview: {
            requestId: 'req-1',
            approvalId: 'app-1',
            toolName: 'Bash',
            subagentName: 'OpenCode'
          }
        }
      }
    })
    const delegationReply = makeMessage({
      id: 'rep-1',
      role: 'user',
      metadata: {
        delivery: {
          version: 1,
          delegation: true,
          sender: { agentId: 'child-agent', sessionId: 'child-session' },
          receiver: { agentId: 'parent-agent', sessionId: 'parent-session' },
          replyPolicy: 'completion',
          sourceMessageId: null,
          status: 'consumed',
          statusAt: '2026-12-17T00:01:00.000Z',
          outcome: 'success',
          error: null,
          inReplyTo: 'req-1',
          turnRef: null
        }
      }
    })
    const regularDelivery = makeMessage({
      id: 'msg-regular',
      role: 'user',
      metadata: {
        delivery: {
          version: 1,
          sender: { agentId: 'other-agent', sessionId: 'other-session' },
          receiver: { agentId: 'child-agent', sessionId: 'child-session' },
          replyPolicy: 'completion',
          sourceMessageId: null,
          status: 'consumed',
          statusAt: '2026-12-17T00:01:00.000Z',
          outcome: 'success',
          error: null,
          inReplyTo: null,
          turnRef: null
        }
      }
    })

    const normalized = normalizeDelegationFlowMessages([approvalNotice, delegationReply, regularDelivery])
    expect(normalized[0]).toBe(approvalNotice)
    expect(normalized[1]).toBe(delegationReply)
    expect(normalized[2]).toBe(regularDelivery)
  })
})

describe('useSessionDelegations and useSessionDelegationsIndicator', () => {
  it('revalidates only when data-change effects reference originSessionId or targetSessionId', async () => {
    const item = makeDelegationItem({ terminal: true })
    const requestSpy = vi.spyOn(ipcApi, 'request').mockResolvedValue([item] as never)

    const { result } = renderHook(() => useSessionDelegations('origin-1'), { wrapper: swrWrapper })
    await waitFor(() => expect(result.current.delegations).toHaveLength(1))
    expect(requestSpy).toHaveBeenCalledTimes(1)

    act(() => {
      emitDataChange('/agent-sessions', [
        { endpoint: '/agent-sessions', kind: 'projection', entityIds: ['unrelated-session'] }
      ])
    })
    expect(requestSpy).toHaveBeenCalledTimes(1)

    act(() => {
      emitDataChange('/agent-sessions', [{ endpoint: '/agent-sessions', kind: 'projection', entityIds: ['child-1'] }])
    })
    await waitFor(() => expect(requestSpy).toHaveBeenCalledTimes(2))
  })

  it('retains the toolbar indicator dot while in-flight delegations exist even after subagentDelegation is cleared', async () => {
    let items: AgentDelegationListItem[] = [makeDelegationItem({ terminal: false })]
    const requestSpy = vi.spyOn(ipcApi, 'request').mockImplementation(async () => items)
    mocks.sessionById.set('origin-1', {
      id: 'origin-1',
      agentId: 'main-agent',
      subagentDelegation: { members: [{ agentId: 'sub-1' }] }
    })

    const { result, rerender } = renderHook(
      ({ sessionId }) => useSessionDelegationsIndicator(sessionId, 'main-agent'),
      { initialProps: { sessionId: 'origin-1' }, wrapper: swrWrapper }
    )

    await waitFor(() => expect(result.current).toBe('active'))

    // Clear configured subagent members while the child delegation is still running.
    mocks.sessionById.set('origin-1', {
      id: 'origin-1',
      agentId: 'main-agent',
      subagentDelegation: undefined
    })
    rerender({ sessionId: 'origin-1' })
    expect(result.current).toBe('active')

    // Once the in-flight delegation finishes, the latched indicator clears cleanly.
    items = [makeDelegationItem({ terminal: true })]
    act(() => {
      emitDataChange('/agent-sessions', [{ endpoint: '/agent-sessions', kind: 'projection', entityIds: ['origin-1'] }])
    })
    await waitFor(() => expect(result.current).toBeUndefined())
    expect(requestSpy).toHaveBeenCalled()
  })
})
