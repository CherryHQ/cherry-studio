import { describe, expect, it } from 'vitest'

import { hasPreAdmissionFailureProof } from '@shared/ai/agentSessionDelivery'

describe('hasPreAdmissionFailureProof', () => {
  it('denies rows proven to have failed after admission', () => {
    expect(hasPreAdmissionFailureProof({ error: { code: 'TARGET_UNAVAILABLE' }, admittedBeforeFailure: true })).toBe(
      false
    )
  })

  it('allows rows proven to have failed before admission', () => {
    for (const code of ['TARGET_UNAVAILABLE', 'TARGET_SESSION_DELETED', 'TARGET_AGENT_DELETED']) {
      expect(hasPreAdmissionFailureProof({ error: { code }, admittedBeforeFailure: false })).toBe(true)
    }
  })

  it('denies legacy interruptions that may postdate admission', () => {
    for (const code of ['TARGET_SESSION_DELETED', 'TARGET_AGENT_DELETED']) {
      expect(hasPreAdmissionFailureProof({ error: { code } })).toBe(false)
      expect(hasPreAdmissionFailureProof({ error: { code }, admittedBeforeFailure: null })).toBe(false)
    }
  })

  it('denies legacy delegation cancellations and timeouts that may postdate admission', () => {
    for (const code of ['CANCELLED', 'TIMEOUT']) {
      expect(hasPreAdmissionFailureProof({ error: { code } })).toBe(false)
      expect(hasPreAdmissionFailureProof({ error: { code }, admittedBeforeFailure: null })).toBe(false)
    }
    // Explicit pre-admission provenance still wins for a queued cancellation.
    expect(hasPreAdmissionFailureProof({ error: { code: 'TIMEOUT' }, admittedBeforeFailure: false })).toBe(true)
  })

  it('denies a deleted delivery turn, which only a claimed request can record', () => {
    expect(hasPreAdmissionFailureProof({ error: { code: 'DELIVERY_TURN_DELETED' } })).toBe(false)
  })

  it('denies finalized completion results even when the failure carries no error', () => {
    // A stranded non-durable assistant is marked terminal without an error
    // part, so finalization leaves `error: null`; the assistant source id is
    // the evidence the target turn ran. Failure placeholders carry no source.
    expect(hasPreAdmissionFailureProof({ error: null, inReplyTo: 'request-1', sourceMessageId: 'assistant-1' })).toBe(
      false
    )
    expect(
      hasPreAdmissionFailureProof({
        error: { code: 'TIMEOUT' },
        inReplyTo: 'request-1',
        sourceMessageId: 'assistant-1'
      })
    ).toBe(false)
    expect(
      hasPreAdmissionFailureProof({
        error: { code: 'TARGET_UNAVAILABLE' },
        inReplyTo: 'request-1',
        sourceMessageId: null
      })
    ).toBe(true)
  })

  it('denies consumed requests, which only finalization of an admitted turn produces', () => {
    expect(hasPreAdmissionFailureProof({ error: null, status: 'consumed', inReplyTo: null })).toBe(false)
    // A consumed failure placeholder keeps its pre-admission reading: it is a
    // result row, not a consumed request.
    expect(
      hasPreAdmissionFailureProof({
        error: { code: 'TARGET_UNAVAILABLE' },
        status: 'consumed',
        inReplyTo: 'request-1',
        sourceMessageId: null
      })
    ).toBe(true)
  })

  it('denies failures whose code proves the turn already ran, even without provenance', () => {
    expect(hasPreAdmissionFailureProof({ error: { code: 'TARGET_EXECUTION_FAILED' } })).toBe(false)
    expect(
      hasPreAdmissionFailureProof({ error: { code: 'TARGET_EXECUTION_FAILED' }, admittedBeforeFailure: null })
    ).toBe(false)
    expect(
      hasPreAdmissionFailureProof({ error: { code: 'TARGET_EXECUTION_FAILED' }, admittedBeforeFailure: true })
    ).toBe(false)
  })

  it('lets explicit pre-admission proof win over a post-admission code', () => {
    expect(
      hasPreAdmissionFailureProof({ error: { code: 'TARGET_EXECUTION_FAILED' }, admittedBeforeFailure: false })
    ).toBe(true)
  })

  it('allows legacy failures whose code can only predate admission', () => {
    expect(hasPreAdmissionFailureProof({ error: { code: 'TARGET_UNAVAILABLE' } })).toBe(true)
    expect(hasPreAdmissionFailureProof({ error: { code: 'SENDER_FORBIDDEN' } })).toBe(true)
    expect(hasPreAdmissionFailureProof({ error: null })).toBe(true)
  })

  it('denies a missing delivery snapshot', () => {
    expect(hasPreAdmissionFailureProof(null)).toBe(false)
    expect(hasPreAdmissionFailureProof(undefined)).toBe(false)
  })
})
