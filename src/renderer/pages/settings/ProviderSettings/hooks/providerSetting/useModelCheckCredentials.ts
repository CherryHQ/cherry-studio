import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useProviderApiKeys, useProviderById } from '@renderer/hooks/useProvider'
import type {
  ModelCheckCredential,
  ModelCheckKeySelection
} from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import {
  getModelCheckCredentialPolicy,
  ModelCheckCredentialsError,
  resolveModelCheckCredentials
} from '@renderer/pages/settings/ProviderSettings/utils/healthCheck'
import {
  cherryInAvailabilityService,
  hashAvailabilityFingerprint
} from '@renderer/services/cherryInAvailabilityService'
import type { ApiKeyEntry } from '@shared/data/types/provider'

import type { ApiKeysData } from './types'
import { useAuthenticationApiKey } from './useAuthenticationApiKey'
import { useProviderMeta } from './useProviderMeta'

function getRefetchedApiKeyEntries(value: unknown, fallback: readonly ApiKeyEntry[]): readonly ApiKeyEntry[] {
  if (typeof value !== 'object' || value === null || !('keys' in value) || !Array.isArray(value.keys)) {
    return fallback
  }

  return (value as ApiKeysData).keys
}

function createCredentialFingerprint(entries: readonly ApiKeyEntry[]) {
  // `isEnabled` is part of the identity: toggling a key changes which
  // credentials a probe covers, so prior evidence must be invalidated.
  // Only the digest is kept/compared/copied onto summaries — never the
  // plaintext keys serialized here.
  return hashAvailabilityFingerprint(
    JSON.stringify(entries.map(({ id, key, label, isEnabled }) => ({ id, key, isEnabled, label: label ?? '' })))
  )
}

export interface PreparedModelCheckCredentials {
  credentials: ModelCheckCredential[]
  /** Enabled credential count from the refreshed list the probe actually used. */
  totalEnabledKeyCount: number
  /**
   * True when the refreshed list differs from the rendered list preparation
   * started from (e.g. a key was added while the rendered list was stale).
   * Prior evidence was collected without those credentials, so preparation
   * has already cleared the persistent availability summaries synchronously;
   * callers must likewise drop volatile rows before probing so only results
   * collected under the refreshed set remain.
   */
  credentialSetChanged: boolean
  /**
   * Fingerprint of the refreshed credential set the probe will actually use.
   * Callers record it on availability summaries so reads can reject evidence
   * collected under a previous credential set.
   */
  credentialFingerprint: string
}

export interface ModelCheckCredentialsState {
  apiKeyEntries: readonly ApiKeyEntry[]
  canSelectApiKey: boolean
  requiresApiKey: boolean
  credentialChangeVersion: number
  /**
   * Bumped when preparation discovers a credential set different from the
   * rendered one (success or failure). Unlike `credentialChangeVersion` it
   * never aborts a run: the probe that discovered the change proceeds with
   * the refreshed credentials, and consumers only drop prior completed
   * batch rows.
   */
  credentialDiscoveryVersion: number
  prepareCredentials: (selection: ModelCheckKeySelection, signal: AbortSignal) => Promise<PreparedModelCheckCredentials>
}

export class ModelCheckCredentialsSaveError extends Error {
  readonly cause: unknown

  constructor(cause: unknown) {
    super('Failed to save model check credentials')
    this.name = 'ModelCheckCredentialsSaveError'
    this.cause = cause
  }
}

/** Owns credential preparation and invalidation shared by provider model checks. */
export function useModelCheckCredentials(providerId: string): ModelCheckCredentialsState {
  const { provider } = useProviderById(providerId)
  const { data: apiKeysData, refetch: refetchApiKeys } = useProviderApiKeys(providerId)
  const { commitInputApiKeyNow, hasPendingSync, inputApiKey } = useAuthenticationApiKey()
  const { isApiKeyFieldVisible } = useProviderMeta(providerId)
  const apiKeyEntries = useMemo(() => apiKeysData?.keys ?? [], [apiKeysData?.keys])
  const { canSelectApiKey, requiresApiKey } = getModelCheckCredentialPolicy(provider, isApiKeyFieldVisible)
  const credentialFingerprint = useMemo(() => createCredentialFingerprint(apiKeyEntries), [apiKeyEntries])
  const [credentialChangeVersion, setCredentialChangeVersion] = useState(0)
  const [credentialDiscoveryVersion, setCredentialDiscoveryVersion] = useState(0)
  const preparingCredentialsRef = useRef(false)
  const acceptedCredentialFingerprintRef = useRef<string | null>(null)
  const previousCredentialFingerprintRef = useRef(credentialFingerprint)
  const latestCredentialFingerprintRef = useRef(credentialFingerprint)
  // Last credential fingerprint whose prior evidence was already invalidated
  // by preparation. The success, resolution-failure, and preparation-failure
  // paths below can all observe the same newly discovered credential set
  // within one preparation; guarding on the fingerprint keeps the discovery
  // bump to exactly one per discovered set.
  const invalidatedCredentialFingerprintRef = useRef<string | null>(null)
  // Fingerprints a preparation has already accounted for (refreshed snapshot,
  // rendered list at failure/finally time). When the rendered list later
  // commits one of these, the fingerprint effect must not bump the change
  // version: that bump aborts runs and closes the feedback scope, dismissing
  // the very toast that reports the preparation's own failure. Reset at the
  // start of each preparation so entries cannot leak across epochs.
  const preparationHandledFingerprintsRef = useRef<Set<string>>(new Set())
  const invalidateEvidenceForCredentialSet = useCallback(
    (fingerprint: string) => {
      cherryInAvailabilityService.setCurrentCredentialFingerprint(providerId, fingerprint)
      if (invalidatedCredentialFingerprintRef.current === fingerprint) return
      invalidatedCredentialFingerprintRef.current = fingerprint
      cherryInAvailabilityService.clearForProvider(providerId)
      setCredentialDiscoveryVersion((current) => current + 1)
    },
    [providerId]
  )

  const prepareCredentials = useCallback(
    async (selection: ModelCheckKeySelection, signal: AbortSignal) => {
      preparingCredentialsRef.current = true
      preparationHandledFingerprintsRef.current = new Set()
      // Captured before any await so the finally block can tell whether the
      // rendered credential set moved while this preparation was in flight,
      // even when preparation fails before the refetch (save failure, refetch
      // failure, abort) and never reaches the resolution paths below.
      let startFingerprint: string | null = null
      try {
        startFingerprint = createCredentialFingerprint(apiKeyEntries)
        try {
          await commitInputApiKeyNow()
        } catch (error) {
          throw new ModelCheckCredentialsSaveError(error)
        }
        signal.throwIfAborted()

        const refetched = await refetchApiKeys()
        signal.throwIfAborted()

        const latestEntries = getRefetchedApiKeyEntries(refetched, apiKeyEntries)
        const refreshedFingerprint = createCredentialFingerprint(latestEntries)
        try {
          const credentials = resolveModelCheckCredentials(latestEntries, selection, {
            canSelectApiKey,
            requiresApiKey
          })
          // The rendered list may have moved beyond the refreshed snapshot
          // while preparation was in flight (a key added during a concurrent
          // check). Probing from the older snapshot could record a complete
          // failure that ignores the newest credential, so refuse this run:
          // the caller reports the preparation failure and re-preparing sees
          // the current set.
          const renderedFingerprint = latestCredentialFingerprintRef.current
          const snapshotStale = renderedFingerprint !== startFingerprint && renderedFingerprint !== refreshedFingerprint
          if (snapshotStale) {
            throw new ModelCheckCredentialsError('api_key_unavailable')
          }
          // Only a successfully resolved, current snapshot counts as accepted.
          // Accepting it suppresses the fingerprint effect's version bump for
          // the refresh this preparation caused, so the current run is not
          // aborted; prior evidence is invalidated separately below.
          acceptedCredentialFingerprintRef.current = refreshedFingerprint
          preparationHandledFingerprintsRef.current.add(refreshedFingerprint)
          cherryInAvailabilityService.setCurrentCredentialFingerprint(providerId, refreshedFingerprint)
          const credentialSetChanged = refreshedFingerprint !== startFingerprint
          if (credentialSetChanged) {
            // Preparation is the first observer of this credential set (the
            // rendered list lagged behind, e.g. its refresh failed or was
            // suppressed by a concurrent preparation). Evidence collected
            // under the old set must not keep models disabled: clear the
            // persistent summaries now, synchronously and before any probe
            // writes fresh evidence, and signal consumers to drop completed
            // batch rows. The current run proceeds with the refreshed set.
            invalidateEvidenceForCredentialSet(refreshedFingerprint)
          }
          // Coverage must come from the same refreshed snapshot the probe uses —
          // never from the render-time `apiKeyEntries` closure, which can miss a
          // newly saved key when a prior refresh failed.
          const totalEnabledKeyCount = canSelectApiKey ? latestEntries.filter((entry) => entry.isEnabled).length : 0
          return {
            credentials,
            totalEnabledKeyCount,
            credentialSetChanged,
            credentialFingerprint: refreshedFingerprint
          }
        } catch (error) {
          // Resolution failed before any probe ran (e.g. the refreshed list
          // makes the selected credential unavailable). Do not accept the
          // refreshed fingerprint — the effect above may already have recorded
          // it while preparation was in flight. When the credential set
          // actually changed, invalidate prior evidence synchronously (as in
          // the success path) instead of bumping `credentialChangeVersion`:
          // that bump aborts the run and its feedback-scope cleanup closes
          // the very toast that reports this failure.
          if (error instanceof ModelCheckCredentialsError) {
            const renderedFingerprint = latestCredentialFingerprintRef.current
            // Both snapshots are accounted for by this preparation: when
            // either later commits to the rendered list, the fingerprint
            // effect must stay silent instead of bumping the change version
            // and dismissing this failure's toast.
            preparationHandledFingerprintsRef.current.add(refreshedFingerprint)
            preparationHandledFingerprintsRef.current.add(renderedFingerprint)
            const credentialSetChanged =
              refreshedFingerprint !== startFingerprint ||
              (renderedFingerprint !== startFingerprint && renderedFingerprint !== refreshedFingerprint)
            error.credentialSetChanged = credentialSetChanged
            if (credentialSetChanged) {
              const invalidatedFingerprint =
                renderedFingerprint !== startFingerprint ? renderedFingerprint : refreshedFingerprint
              acceptedCredentialFingerprintRef.current = null
              previousCredentialFingerprintRef.current = invalidatedFingerprint
              invalidateEvidenceForCredentialSet(invalidatedFingerprint)
            }
          }
          throw error
        }
      } finally {
        // Preparation can fail before resolution (pending-key save, refetch,
        // abort) while a credential move lands and the fingerprint effect
        // silently accepts it because preparation is in flight. Without this,
        // no later preparation would ever rediscover the change — the rendered
        // list already matches the refreshed one — and evidence collected
        // before the new credential existed would keep models disabled.
        // Invalidate here instead, and record the new fingerprint as seen so
        // the effect does not later bump the change version and dismiss this
        // preparation's own failure feedback. Paths that already invalidated
        // this fingerprint above are skipped by the helper's guard.
        if (startFingerprint !== null) {
          const renderedFingerprint = latestCredentialFingerprintRef.current
          preparationHandledFingerprintsRef.current.add(renderedFingerprint)
          if (
            renderedFingerprint !== startFingerprint &&
            invalidatedCredentialFingerprintRef.current !== renderedFingerprint
          ) {
            acceptedCredentialFingerprintRef.current = null
            previousCredentialFingerprintRef.current = renderedFingerprint
            invalidateEvidenceForCredentialSet(renderedFingerprint)
          }
        }
        preparingCredentialsRef.current = false
      }
    },
    [
      apiKeyEntries,
      canSelectApiKey,
      commitInputApiKeyNow,
      invalidateEvidenceForCredentialSet,
      providerId,
      refetchApiKeys,
      requiresApiKey
    ]
  )

  useEffect(() => {
    latestCredentialFingerprintRef.current = credentialFingerprint
    // Register the rendered set as current (including on mount/remount) so
    // summary reads reject evidence recorded under a previous credential
    // set even when this hook instance never observed the transition.
    cherryInAvailabilityService.setCurrentCredentialFingerprint(providerId, credentialFingerprint)
  }, [credentialFingerprint, providerId])

  useEffect(() => {
    if (!hasPendingSync) return
    // The owner of credential invalidation clears persistent summaries itself
    // rather than relying on a consumer effect to notice the version bump:
    // a credential change must never leave evidence collected under the old
    // set able to disable a model in the selector.
    cherryInAvailabilityService.clearForProvider(providerId)
    setCredentialChangeVersion((current) => current + 1)
  }, [hasPendingSync, inputApiKey, providerId])

  useEffect(() => {
    if (previousCredentialFingerprintRef.current === credentialFingerprint) return
    previousCredentialFingerprintRef.current = credentialFingerprint

    if (preparingCredentialsRef.current) {
      acceptedCredentialFingerprintRef.current = credentialFingerprint
      return
    }
    if (acceptedCredentialFingerprintRef.current === credentialFingerprint) {
      acceptedCredentialFingerprintRef.current = null
      return
    }
    if (preparationHandledFingerprintsRef.current.has(credentialFingerprint)) {
      // A just-finished preparation already accounted for this set (cleared
      // summaries synchronously and registered it as current). Bumping the
      // change version here would abort runs and close the feedback scope,
      // dismissing the preparation failure's own toast.
      preparationHandledFingerprintsRef.current.delete(credentialFingerprint)
      return
    }

    // Clear persistent summaries synchronously with the version bump so the
    // invalidation does not depend on a consumer effect observing the bump
    // (e.g. a key added via the key-list drawer or OAuth while the batch
    // hook is mid-teardown). Preparation-time discovery above covers the
    // cases where this effect deliberately stays silent.
    cherryInAvailabilityService.clearForProvider(providerId)
    setCredentialChangeVersion((current) => current + 1)
  }, [credentialFingerprint, providerId])

  return useMemo(
    () => ({
      apiKeyEntries,
      canSelectApiKey,
      requiresApiKey,
      credentialChangeVersion,
      credentialDiscoveryVersion,
      prepareCredentials
    }),
    [
      apiKeyEntries,
      canSelectApiKey,
      credentialChangeVersion,
      credentialDiscoveryVersion,
      prepareCredentials,
      requiresApiKey
    ]
  )
}
