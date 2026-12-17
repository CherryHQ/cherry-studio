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
    for (const code of ['TARGET_SESSION_DELETED', 'TARGET_AGENT_DELETED', 'TARGET_EXECUTION_FAILED']) {
      expect(hasPreAdmissionFailureProof({ error: { code } })).toBe(false)
      expect(hasPreAdmissionFailureProof({ error: { code }, admittedBeforeFailure: null })).toBe(false)
    }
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
