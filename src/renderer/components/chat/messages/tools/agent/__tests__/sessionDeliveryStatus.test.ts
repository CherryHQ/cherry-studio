import { describe, expect, it } from 'vitest'

import { shouldPollSessionDelivery } from '../sessionDeliveryStatus'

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
