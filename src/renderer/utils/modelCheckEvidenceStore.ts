import { cacheService } from '@renderer/data/CacheService'

import {
  evidenceTupleKey,
  isEvidenceStale,
  mergeEvidence,
  type ModelCheckConfigurationIdentity,
  type ModelCheckEvidenceRecord
} from './modelCheckEvidence'

/**
 * Durable storage for model-check evidence (#18967).
 *
 * The record type and the identity rules live in `modelCheckEvidence`; this module is only the
 * place they are kept. It is regenerable display evidence, so it lives in the renderer persist
 * cache rather than in a business table: a local cache reset may drop it, a restart must not.
 */
export const MODEL_CHECK_EVIDENCE_CACHE_KEY = 'feature.model_check.evidence'

export function readModelCheckEvidence(): ModelCheckEvidenceRecord[] {
  return cacheService.getPersist(MODEL_CHECK_EVIDENCE_CACHE_KEY) ?? []
}

export function recordModelCheckEvidence(record: ModelCheckEvidenceRecord): ModelCheckEvidenceRecord[] {
  const next = mergeEvidence(readModelCheckEvidence(), record)
  cacheService.setPersist(MODEL_CHECK_EVIDENCE_CACHE_KEY, next)
  return next
}

export interface ModelCheckEvidenceView {
  record: ModelCheckEvidenceRecord
  /** True when the live configuration no longer composes the identity this record was gathered against. */
  stale: boolean
}

/**
 * The stored evidence for one model, with staleness computed against the live identities the caller
 * passes in. Stale records stay in the list: evidence is never deleted automatically, only marked.
 */
export function modelCheckEvidenceForModel(
  providerId: string,
  modelId: string,
  liveIdentities: readonly ModelCheckConfigurationIdentity[],
  records: readonly ModelCheckEvidenceRecord[] = readModelCheckEvidence()
): ModelCheckEvidenceView[] {
  const liveByTuple = new Map(liveIdentities.map((identity) => [evidenceTupleKey(identity), identity]))
  return records
    .filter((record) => record.identity.providerId === providerId && record.identity.modelId === modelId)
    .map((record) => {
      const live = liveByTuple.get(record.tuple)
      return { record, stale: live ? isEvidenceStale(record, live) : true }
    })
    .sort((left, right) => right.record.checkedAt - left.record.checkedAt)
}
