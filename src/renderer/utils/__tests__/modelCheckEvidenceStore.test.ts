import { beforeEach, describe, expect, it, vi } from 'vitest'

import { composeConfigurationIdentity, evidenceTupleKey, type ModelCheckEvidenceRecord } from '../modelCheckEvidence'
import {
  MODEL_CHECK_EVIDENCE_CACHE_KEY,
  modelCheckEvidenceForModel,
  readModelCheckEvidence,
  recordModelCheckEvidence
} from '../modelCheckEvidenceStore'

const store = new Map<string, unknown>()

vi.mock('@renderer/data/CacheService', () => ({
  cacheService: {
    getPersist: (key: string) => store.get(key),
    setPersist: (key: string, value: unknown) => {
      store.set(key, value)
    }
  }
}))

const input = {
  providerId: 'openai',
  modelId: 'gpt-5',
  endpointType: 'openai-responses',
  baseUrl: 'https://api.example.com/v1',
  capability: 'text',
  credentialReference: 'key-1',
  credentialRevision: 'cred-1',
  endpointRevision: 'ep-1'
}

function evidence(overrides: Partial<ModelCheckEvidenceRecord> = {}): ModelCheckEvidenceRecord {
  const identity = composeConfigurationIdentity(input)
  return { tuple: evidenceTupleKey(identity), identity, outcome: 'passed', checkedAt: 100, ...overrides }
}

describe('model check evidence store', () => {
  beforeEach(() => store.clear())

  it('starts empty and persists what it records', () => {
    expect(readModelCheckEvidence()).toEqual([])
    recordModelCheckEvidence(evidence())
    expect(store.get(MODEL_CHECK_EVIDENCE_CACHE_KEY)).toHaveLength(1)
    expect(readModelCheckEvidence()).toHaveLength(1)
  })

  it('replaces the record for its own tuple instead of appending a duplicate', () => {
    recordModelCheckEvidence(evidence({ checkedAt: 100 }))
    recordModelCheckEvidence(evidence({ checkedAt: 200, outcome: 'failed', failureCategory: 'auth' }))
    const stored = readModelCheckEvidence()
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ checkedAt: 200, outcome: 'failed', failureCategory: 'auth' })
  })

  it('keeps a second endpoint result alongside the first', () => {
    const other = composeConfigurationIdentity({ ...input, endpointRevision: 'ep-2' })
    recordModelCheckEvidence(evidence())
    recordModelCheckEvidence({ ...evidence({ checkedAt: 300 }), identity: other, tuple: evidenceTupleKey(other) })
    expect(readModelCheckEvidence()).toHaveLength(2)
  })

  it('reports staleness against the live identity and keeps stale evidence visible', () => {
    recordModelCheckEvidence(evidence({ checkedAt: 100 }))
    const live = composeConfigurationIdentity(input)
    const rotated = composeConfigurationIdentity({ ...input, credentialRevision: 'cred-2' })

    expect(modelCheckEvidenceForModel('openai', 'gpt-5', [live])).toEqual([expect.objectContaining({ stale: false })])
    // The live configuration changed, so nothing the caller passes matches the stored tuple.
    const stale = modelCheckEvidenceForModel('openai', 'gpt-5', [rotated])
    expect(stale).toHaveLength(1)
    expect(stale[0].stale).toBe(true)
  })

  it('returns only the requested model, newest first', () => {
    recordModelCheckEvidence(evidence({ checkedAt: 100 }))
    const older = composeConfigurationIdentity({ ...input, endpointRevision: 'ep-9' })
    recordModelCheckEvidence({ ...evidence({ checkedAt: 50 }), identity: older, tuple: evidenceTupleKey(older) })
    const otherModel = composeConfigurationIdentity({ ...input, modelId: 'gpt-4.1' })
    recordModelCheckEvidence({
      ...evidence({ checkedAt: 900 }),
      identity: otherModel,
      tuple: evidenceTupleKey(otherModel)
    })

    const views = modelCheckEvidenceForModel('openai', 'gpt-5', [])
    expect(views.map((view) => view.record.checkedAt)).toEqual([100, 50])
  })
})
