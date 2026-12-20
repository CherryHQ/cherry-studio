import type { TFunction } from 'i18next'
import { describe, expect, it } from 'vitest'

import type { AgentSessionDelivery } from '@shared/ai/agentSessionDelivery'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import {
  getSessionDeliveryFailureReason,
  isAgentDeliveryMissing,
  shouldPollDelegationRead,
  shouldPollSessionDelivery
} from '../sessionDeliveryStatus'

const t = ((key: string) => key) as TFunction

describe('shouldPollSessionDelivery', () => {
  it('keeps polling before the first snapshot lands', () => {
    expect(shouldPollSessionDelivery(undefined)).toBe(true)
    expect(shouldPollSessionDelivery(null)).toBe(true)
  })

  it('stops polling consumed deliveries', () => {
    expect(shouldPollSessionDelivery({ status: 'consumed', error: null })).toBe(false)
  })

  it('keeps polling retryable failures so a target-side retry un-stales the card', () => {
    expect(shouldPollSessionDelivery({ status: 'accepted', error: null })).toBe(true)
    expect(shouldPollSessionDelivery({ status: 'delivering', error: null })).toBe(true)
    expect(shouldPollSessionDelivery({ status: 'failed', error: { code: 'TARGET_UNAVAILABLE' } })).toBe(true)
    expect(shouldPollSessionDelivery({ status: 'failed', error: null })).toBe(true)
  })

  it('stops polling permanent failures the service refuses to retry', () => {
    for (const code of ['CALLER_SESSION_DELETED', 'DELIVERY_TURN_DELETED', 'TARGET_EXECUTION_FAILED']) {
      expect(shouldPollSessionDelivery({ status: 'failed', error: { code } })).toBe(false)
    }
  })

  it('stops polling failures recorded after admission that retry cannot requeue', () => {
    expect(
      shouldPollSessionDelivery({
        status: 'failed',
        error: { code: 'TARGET_AGENT_DELETED' },
        admittedBeforeFailure: true
      })
    ).toBe(false)
    expect(
      shouldPollSessionDelivery({
        status: 'failed',
        error: { code: 'TARGET_UNAVAILABLE' },
        admittedBeforeFailure: false
      })
    ).toBe(true)
  })

  it('stops polling legacy interruptions without pre-admission proof', () => {
    expect(shouldPollSessionDelivery({ status: 'failed', error: { code: 'TARGET_SESSION_DELETED' } })).toBe(false)
    expect(shouldPollSessionDelivery({ status: 'failed', error: { code: 'TARGET_AGENT_DELETED' } })).toBe(false)
  })

  it('keeps polling legacy failures whose code can only predate admission', () => {
    expect(shouldPollSessionDelivery({ status: 'failed', error: { code: 'TARGET_UNAVAILABLE' } })).toBe(true)
    expect(shouldPollSessionDelivery({ status: 'failed', error: null })).toBe(true)
  })
})

function delegationSnapshot(terminal: boolean, delivery: AgentSessionDelivery) {
  return { terminal, delivery }
}

describe('shouldPollDelegationRead', () => {
  const retryableFailed = {
    version: 1 as const,
    sender: { agentId: 'a', sessionId: 'origin' },
    receiver: { agentId: 'b', sessionId: 'target' },
    replyPolicy: 'completion' as const,
    sourceMessageId: null,
    outcome: 'failed' as const,
    error: { code: 'TARGET_UNAVAILABLE', message: 'no model' },
    admittedBeforeFailure: false,
    statusAt: new Date().toISOString(),
    status: 'failed' as const,
    inReplyTo: null,
    turnRef: null
  }

  it('keeps polling before the first snapshot lands and while running', () => {
    expect(shouldPollDelegationRead(undefined)).toBe(true)
    expect(shouldPollDelegationRead(null)).toBe(true)
    expect(shouldPollDelegationRead(delegationSnapshot(false, { ...retryableFailed, status: 'delivering' }))).toBe(true)
  })

  it('keeps polling a retryable terminal failure so a detached retry un-stales the card', () => {
    expect(shouldPollDelegationRead(delegationSnapshot(true, retryableFailed))).toBe(true)
  })

  it('stops polling settled and permanent failures', () => {
    const consumed = { ...retryableFailed, status: 'consumed' as const, outcome: 'success' as const, error: null }
    expect(shouldPollDelegationRead(delegationSnapshot(true, consumed))).toBe(false)
    const permanent = {
      ...retryableFailed,
      error: { code: 'DELIVERY_TURN_DELETED', message: 'turn deleted' }
    }
    expect(shouldPollDelegationRead(delegationSnapshot(true, permanent))).toBe(false)
  })
})

describe('getSessionDeliveryFailureReason', () => {
  const base = {
    version: 1 as const,
    sender: { agentId: 'a', sessionId: 'origin' },
    receiver: { agentId: 'b', sessionId: 'target' },
    replyPolicy: 'none' as const,
    sourceMessageId: null,
    outcome: 'failed' as const,
    statusAt: new Date().toISOString(),
    status: 'failed' as const,
    inReplyTo: null,
    turnRef: null
  }

  it('keeps the service message when the row carries error text', () => {
    expect(getSessionDeliveryFailureReason({ ...base, error: { code: 'TARGET_UNAVAILABLE', message: 'raw' } }, t)).toBe(
      'raw'
    )
    expect(getSessionDeliveryFailureReason({ ...base, error: { code: 'INTERNAL_ERROR', message: 'raw' } }, t)).toBe(
      'raw'
    )
  })

  it('prefers a sender-side dispatch failure over the frozen reported error', () => {
    expect(
      getSessionDeliveryFailureReason(
        {
          ...base,
          error: null,
          dispatchFailure: { code: 'TARGET_UNAVAILABLE', message: 'sender dispatch raw', admittedBeforeFailure: false }
        },
        t
      )
    ).toBe('sender dispatch raw')
    expect(
      getSessionDeliveryFailureReason(
        {
          ...base,
          error: { code: 'TARGET_EXECUTION_FAILED', message: 'reported raw' },
          dispatchFailure: { code: 'TARGET_UNAVAILABLE', message: '', admittedBeforeFailure: false }
        },
        t
      )
    ).toBe('agent.session_delivery.error.target_unavailable')
  })

  it('falls back to the generic copy when the row carries no error text', () => {
    expect(getSessionDeliveryFailureReason({ ...base, error: null }, t)).toBe('agent.session_delivery.error.generic')
  })

  it('falls back to the mapped copy for a known code without error text', () => {
    expect(getSessionDeliveryFailureReason({ ...base, error: { code: 'TARGET_UNAVAILABLE', message: '' } }, t)).toBe(
      'agent.session_delivery.error.target_unavailable'
    )
  })

  it('returns undefined without a delivery', () => {
    expect(getSessionDeliveryFailureReason(undefined, t)).toBeUndefined()
    expect(getSessionDeliveryFailureReason(null, t)).toBeUndefined()
  })
})

describe('isAgentDeliveryMissing', () => {
  it('only matches the deleted-delivery transport code', () => {
    expect(isAgentDeliveryMissing(new IpcError(aiErrorCodes.AI_AGENT_DELIVERY_NOT_FOUND, 'gone'))).toBe(true)
    expect(isAgentDeliveryMissing(new IpcError('INTERNAL', 'gone'))).toBe(false)
    expect(isAgentDeliveryMissing(new Error('gone'))).toBe(false)
    expect(isAgentDeliveryMissing(undefined)).toBe(false)
  })
})
