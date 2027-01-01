import { describe, expect, it } from 'vitest'

import {
  MODEL_CHECK_EVIDENCE_LIMIT,
  canRecordEvidence,
  MODEL_CHECK_PROBE_CONTRACT_VERSION,
  composeConfigurationIdentity,
  evidenceTupleKey,
  isEvidenceStale,
  mergeEvidence,
  sanitizeEndpointUrl,
  type ModelCheckEvidenceRecord
} from '../modelCheckEvidence'

const baseInput = {
  providerId: 'openai',
  modelId: 'gpt-5',
  endpointType: 'openai-responses',
  baseUrl: 'https://api.example.com/v1',
  capability: 'text',
  credentialReference: 'key-1',
  credentialRevision: 'cred-1',
  endpointRevision: 'ep-1'
}

function record(overrides: Partial<ModelCheckEvidenceRecord> = {}): ModelCheckEvidenceRecord {
  const identity = composeConfigurationIdentity(baseInput)
  return { tuple: evidenceTupleKey(identity), identity, outcome: 'passed', checkedAt: 1, ...overrides }
}

describe('sanitizeEndpointUrl', () => {
  it('drops userinfo and secret query values while keeping the endpoint shape', () => {
    const sanitized = sanitizeEndpointUrl('https://user:pass@api.example.com/v1?token=sk-secret&region=eu')
    expect(sanitized).not.toContain('user')
    expect(sanitized).not.toContain('pass')
    expect(sanitized).not.toContain('sk-secret')
    expect(sanitized).toContain('region=eu')
  })

  it('blanks credential-shaped parameters the shared classifier knows, not just my own list', () => {
    const sanitized = sanitizeEndpointUrl(
      'https://api.example.com/v1?api-key=marker-a&X-Api-Key=marker-b&client_secret=marker-c&access-token=marker-d&region=eu'
    )
    expect(sanitized).not.toContain('marker-a')
    expect(sanitized).not.toContain('marker-b')
    expect(sanitized).not.toContain('marker-c')
    expect(sanitized).not.toContain('marker-d')
    expect(sanitized).toContain('region=eu')
  })

  it('blanks signed-URL parameters, which are authorization material on their own', () => {
    const sanitized = sanitizeEndpointUrl(
      'https://api.example.com/v1?sig=marker-sig&signature=marker-signature&X-Amz-Signature=marker-amz&region=eu'
    )
    expect(sanitized).not.toContain('marker-sig')
    expect(sanitized).not.toContain('marker-signature')
    expect(sanitized).not.toContain('marker-amz')
    expect(sanitized).toContain('region=eu')
  })

  it('rejects a URL it cannot parse instead of storing it raw', () => {
    expect(sanitizeEndpointUrl('not a url?token=sk-secret')).toBeUndefined()
  })

  it('leaves a URL with no secrets untouched', () => {
    expect(sanitizeEndpointUrl('https://api.example.com/v1')).toBe('https://api.example.com/v1')
  })
})

describe('composeConfigurationIdentity', () => {
  it('carries no key material and only the allowlisted fields', () => {
    const identity = composeConfigurationIdentity({
      ...baseInput,
      baseUrl: 'https://api.example.com/v1?token=sk-live-secret'
    })
    const serialized = JSON.stringify(identity)
    expect(serialized).not.toContain('sk-live-secret')
    expect(Object.keys(identity).sort()).toEqual(
      [
        'capability',
        'credentialReference',
        'credentialRevision',
        'endpointRevision',
        'endpointType',
        'endpointUrl',
        'modelId',
        'probeContractVersion',
        'providerId',
        'revisionsComplete',
        'supportsStreaming',
        'wireModelId'
      ].sort()
    )
    expect(identity.probeContractVersion).toBe(MODEL_CHECK_PROBE_CONTRACT_VERSION)
  })
})

describe('evidenceTupleKey', () => {
  it('separates two endpoints whose sanitized URLs match but whose revisions differ', () => {
    const a = composeConfigurationIdentity({ ...baseInput, endpointRevision: 'ep-a' })
    const b = composeConfigurationIdentity({ ...baseInput, endpointRevision: 'ep-b' })
    expect(a.endpointUrl).toBe(b.endpointUrl)
    expect(evidenceTupleKey(a)).not.toBe(evidenceTupleKey(b))
  })

  it('separates the same model on different credentials', () => {
    const a = composeConfigurationIdentity({ ...baseInput, credentialRevision: 'cred-a' })
    const b = composeConfigurationIdentity({ ...baseInput, credentialRevision: 'cred-b' })
    expect(evidenceTupleKey(a)).not.toBe(evidenceTupleKey(b))
  })
})

describe('completeness', () => {
  it('refuses evidence when a needed revision is missing', () => {
    const unknownCredential = composeConfigurationIdentity({ ...baseInput, credentialRevision: undefined })
    expect(unknownCredential.revisionsComplete).toBe(false)
    expect(canRecordEvidence(unknownCredential)).toBe(false)

    const unknownEndpoint = composeConfigurationIdentity({ ...baseInput, endpointRevision: undefined })
    expect(canRecordEvidence(unknownEndpoint)).toBe(false)

    // A credential-free provider is not the same thing as an unknown credential.
    const credentialFree = composeConfigurationIdentity({
      ...baseInput,
      credentialRevision: undefined,
      credentialReference: undefined,
      credentialRequired: false
    })
    expect(credentialFree.revisionsComplete).toBe(true)
    expect(canRecordEvidence(credentialFree)).toBe(true)
  })

  it('treats a record with an incomplete identity as stale even when the tuple matches', () => {
    const incomplete = composeConfigurationIdentity({ ...baseInput, endpointRevision: undefined })
    const record = {
      tuple: evidenceTupleKey(incomplete),
      identity: incomplete,
      outcome: 'passed' as const,
      checkedAt: 1
    }
    expect(isEvidenceStale(record, incomplete)).toBe(true)
  })
})

describe('isEvidenceStale', () => {
  it('is current while the live identity matches, and stale once a revision changes', () => {
    const stored = record()
    expect(isEvidenceStale(stored, composeConfigurationIdentity(baseInput))).toBe(false)
    expect(isEvidenceStale(stored, composeConfigurationIdentity({ ...baseInput, credentialRevision: 'cred-2' }))).toBe(
      true
    )
    expect(isEvidenceStale(stored, composeConfigurationIdentity({ ...baseInput, endpointRevision: 'ep-2' }))).toBe(true)
    expect(isEvidenceStale(stored, composeConfigurationIdentity({ ...baseInput, supportsStreaming: true }))).toBe(true)
  })
})

describe('mergeEvidence', () => {
  it('replaces only the record for the same tuple and keeps other configurations', () => {
    const first = record({ checkedAt: 1 })
    const otherEndpoint = record({
      checkedAt: 2,
      identity: composeConfigurationIdentity({ ...baseInput, endpointRevision: 'ep-2' })
    })
    otherEndpoint.tuple = evidenceTupleKey(otherEndpoint.identity)

    const merged = mergeEvidence([first, otherEndpoint], { ...first, checkedAt: 3, outcome: 'failed' })
    expect(merged).toHaveLength(2)
    expect(merged.find((entry) => entry.tuple === first.tuple)).toMatchObject({ checkedAt: 3, outcome: 'failed' })
    expect(merged.find((entry) => entry.tuple === otherEndpoint.tuple)).toMatchObject({ checkedAt: 2 })
  })

  it('bounds the stored history, dropping the oldest first', () => {
    // Every history entry needs its own tuple: an identity equal to the merged record's would be
    // replaced instead of evicted, which is what the case below is not about.
    const existing = Array.from({ length: 3 }, (_, index) =>
      record({
        checkedAt: index + 1,
        identity: composeConfigurationIdentity({ ...baseInput, endpointRevision: `ep-history-${index}` })
      })
    ).map((entry) => ({ ...entry, tuple: evidenceTupleKey(entry.identity) }))

    const merged = mergeEvidence(existing, record({ checkedAt: 4 }), 3)
    expect(merged).toHaveLength(3)
    expect(merged.map((entry) => entry.checkedAt)).toEqual([2, 3, 4])
    expect(MODEL_CHECK_EVIDENCE_LIMIT).toBe(1000)
  })
})
