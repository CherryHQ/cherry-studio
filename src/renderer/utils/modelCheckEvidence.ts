/**
 * Durable model-check evidence (#18967, Spec #25690).
 *
 * A past check result only describes the configuration it was gathered against. Everything here
 * exists to answer one question at read time: does this stored record still describe the provider,
 * model, endpoint and credential the app would use now? The identity is deliberately a small
 * non-secret allowlist - never the provider object, never key material, never a hash of it - and it
 * carries the durable endpoint and credential revisions so an edit that a sanitized URL cannot see
 * (a redacted query token, a replaced key) still changes the answer.
 */

/** Bumped when the probe's fixed inputs change, so older evidence reads as stale rather than valid. */
export const MODEL_CHECK_PROBE_CONTRACT_VERSION = 1

/** Retention cap. Eviction is loss of evidence, never a success signal. */
export const MODEL_CHECK_EVIDENCE_LIMIT = 1000

export type ModelCheckOutcome = 'passed' | 'failed' | 'skipped'

export interface ModelCheckConfigurationInput {
  providerId: string
  modelId: string
  /** Resolved endpoint type used for the probe, not the provider's default. */
  endpointType: string
  /** Resolved base URL as the probe used it, before sanitizing. */
  baseUrl?: string
  /** Wire model id sent on the request, when it differs from the catalog id. */
  wireModelId?: string
  /** Capability or probe mode the check exercised. */
  capability: string
  /** Credential reference (key entry id), never the key itself. */
  credentialReference?: string
  credentialRevision?: string
  endpointRevision?: string
  supportsStreaming?: boolean
}

export interface ModelCheckConfigurationIdentity {
  probeContractVersion: number
  providerId: string
  modelId: string
  wireModelId: string | null
  endpointType: string
  endpointUrl: string | null
  capability: string
  credentialReference: string | null
  credentialRevision: string | null
  endpointRevision: string | null
  supportsStreaming: boolean
}

export interface ModelCheckEvidenceRecord {
  /** Stable key of the identity this record was gathered against. */
  tuple: string
  identity: ModelCheckConfigurationIdentity
  outcome: ModelCheckOutcome
  /** Epoch milliseconds. */
  checkedAt: number
  /** Successful latency only; a failed check carries none. */
  latencyMs?: number
  /** Failure category from the error classifier. Never raw error text. */
  failureCategory?: string
}

const SECRET_QUERY_KEY = /^(token|access_?token|api_?key|key|secret|password|passwd|sig|signature|auth|credential)$/i

/**
 * Strip everything secret from an endpoint URL before it can reach evidence: embedded userinfo and
 * any query value whose name looks like a credential. The parameter itself is kept with an empty
 * value so two URLs that differ only in a secret stay distinguishable in shape, while the durable
 * endpoint revision - not this string - decides identity.
 */
export function sanitizeEndpointUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return raw.replace(/\/\/[^@/]*@/, '//')
  }
  parsed.username = ''
  parsed.password = ''
  for (const name of [...parsed.searchParams.keys()]) {
    if (SECRET_QUERY_KEY.test(name)) parsed.searchParams.set(name, '')
  }
  return parsed.toString()
}

export function composeConfigurationIdentity(input: ModelCheckConfigurationInput): ModelCheckConfigurationIdentity {
  return {
    probeContractVersion: MODEL_CHECK_PROBE_CONTRACT_VERSION,
    providerId: input.providerId,
    modelId: input.modelId,
    wireModelId: input.wireModelId ?? null,
    endpointType: input.endpointType,
    endpointUrl: sanitizeEndpointUrl(input.baseUrl) ?? null,
    capability: input.capability,
    credentialReference: input.credentialReference ?? null,
    credentialRevision: input.credentialRevision ?? null,
    endpointRevision: input.endpointRevision ?? null,
    supportsStreaming: input.supportsStreaming ?? false
  }
}

/** Stable tuple key. Field order is fixed here so a record written by an older build still matches. */
export function evidenceTupleKey(identity: ModelCheckConfigurationIdentity): string {
  return JSON.stringify([
    identity.probeContractVersion,
    identity.providerId,
    identity.modelId,
    identity.wireModelId,
    identity.endpointType,
    identity.endpointUrl,
    identity.capability,
    identity.credentialReference,
    identity.credentialRevision,
    identity.endpointRevision,
    identity.supportsStreaming
  ])
}

/**
 * Stale when the live configuration no longer composes the identity the record was gathered
 * against. Computed at read time, so no settings write can slip past it.
 */
export function isEvidenceStale(record: ModelCheckEvidenceRecord, live: ModelCheckConfigurationIdentity): boolean {
  return record.tuple !== evidenceTupleKey(live)
}

/**
 * Insert or replace the record for its own tuple, keeping other tuples intact, and bound the
 * stored history. Oldest records go first when the cap is reached.
 */
export function mergeEvidence(
  existing: readonly ModelCheckEvidenceRecord[],
  record: ModelCheckEvidenceRecord,
  limit: number = MODEL_CHECK_EVIDENCE_LIMIT
): ModelCheckEvidenceRecord[] {
  const kept = existing.filter((entry) => entry.tuple !== record.tuple)
  const next = [...kept, record].sort((left, right) => left.checkedAt - right.checkedAt)
  return next.length > limit ? next.slice(next.length - limit) : next
}
