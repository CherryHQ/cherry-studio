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
import { cherryInAvailabilityService } from '@renderer/services/cherryInAvailabilityService'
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
  return JSON.stringify(entries.map(({ id, key, label, isEnabled }) => ({ id, key, isEnabled, label: label ?? '' })))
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

  const prepareCredentials = useCallback(
    async (selection: ModelCheckKeySelection, signal: AbortSignal) => {
      preparingCredentialsRef.current = true
      try {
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
        const startFingerprint = createCredentialFingerprint(apiKeyEntries)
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
          const credentialSetChanged = refreshedFingerprint !== startFingerprint
          if (credentialSetChanged) {
            // Preparation is the first observer of this credential set (the
            // rendered list lagged behind, e.g. its refresh failed or was
            // suppressed by a concurrent preparation). Evidence collected
            // under the old set must not keep models disabled: clear the
            // persistent summaries now, synchronously and before any probe
            // writes fresh evidence, and signal consumers to drop completed
            // batch rows. The current run proceeds with the refreshed set.
            cherryInAvailabilityService.clearForProvider(providerId)
            setCredentialDiscoveryVersion((current) => current + 1)
          }
          // Coverage must come from the same refreshed snapshot the probe uses —
          // never from the render-time `apiKeyEntries` closure, which can miss a
          // newly saved key when a prior refresh failed.
          const totalEnabledKeyCount = canSelectApiKey ? latestEntries.filter((entry) => entry.isEnabled).length : 0
          return { credentials, totalEnabledKeyCount, credentialSetChanged }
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
            const credentialSetChanged =
              refreshedFingerprint !== startFingerprint ||
              (renderedFingerprint !== startFingerprint && renderedFingerprint !== refreshedFingerprint)
            error.credentialSetChanged = credentialSetChanged
            if (credentialSetChanged) {
              acceptedCredentialFingerprintRef.current = null
              previousCredentialFingerprintRef.current =
                renderedFingerprint !== startFingerprint ? renderedFingerprint : refreshedFingerprint
              cherryInAvailabilityService.clearForProvider(providerId)
              setCredentialDiscoveryVersion((current) => current + 1)
            }
          }
          throw error
        }
      } finally {
        preparingCredentialsRef.current = false
      }
    },
    [apiKeyEntries, canSelectApiKey, commitInputApiKeyNow, providerId, refetchApiKeys, requiresApiKey]
  )

  useEffect(() => {
    latestCredentialFingerprintRef.current = credentialFingerprint
  }, [credentialFingerprint])

  useEffect(() => {
    if (!hasPendingSync) return
    setCredentialChangeVersion((current) => current + 1)
  }, [hasPendingSync, inputApiKey])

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

    setCredentialChangeVersion((current) => current + 1)
  }, [credentialFingerprint])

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
