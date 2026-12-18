import { describe, expect, it } from 'vitest'

import type { CherryUIMessage } from '@shared/data/types/message'

import { normalizeDelegationFlowMessages } from '../useSessionDelegations'

function makeMessage(overrides: Partial<CherryUIMessage> = {}): CherryUIMessage {
  return {
    id: 'msg-1',
    role: 'user',
    parts: [],
    ...overrides
  }
}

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
