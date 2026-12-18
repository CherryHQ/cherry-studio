import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useProviderApiKeys, useProviderById } from '@renderer/hooks/useProvider'
import type {
  ModelCheckCredential,
  ModelCheckKeySelection
} from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import {
  getModelCheckCredentialPolicy,
  resolveModelCheckCredentials
} from '@renderer/pages/settings/ProviderSettings/utils/healthCheck'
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
}

export interface ModelCheckCredentialsState {
  apiKeyEntries: readonly ApiKeyEntry[]
  canSelectApiKey: boolean
  requiresApiKey: boolean
  credentialChangeVersion: number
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
  const preparingCredentialsRef = useRef(false)
  const acceptedCredentialFingerprintRef = useRef<string | null>(null)
  const previousCredentialFingerprintRef = useRef(credentialFingerprint)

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
        let credentials: ModelCheckCredential[]
        try {
          credentials = resolveModelCheckCredentials(latestEntries, selection, {
            canSelectApiKey,
            requiresApiKey
          })
        } catch (error) {
          // Resolution failed before any probe ran (e.g. the refreshed list
          // makes the selected credential unavailable). Do not accept the
          // refreshed fingerprint — the effect above may already have recorded
          // it while preparation was in flight — and invalidate prior health
          // evidence instead of leaving stale summaries active.
          acceptedCredentialFingerprintRef.current = null
          setCredentialChangeVersion((current) => current + 1)
          throw error
        }
        // Only a successfully resolved snapshot counts as accepted.
        acceptedCredentialFingerprintRef.current = createCredentialFingerprint(latestEntries)
        // Coverage must come from the same refreshed snapshot the probe uses —
        // never from the render-time `apiKeyEntries` closure, which can miss a
        // newly saved key when a prior refresh failed.
        const totalEnabledKeyCount = canSelectApiKey ? latestEntries.filter((entry) => entry.isEnabled).length : 0
        return { credentials, totalEnabledKeyCount }
      } finally {
        preparingCredentialsRef.current = false
      }
    },
    [apiKeyEntries, canSelectApiKey, commitInputApiKeyNow, refetchApiKeys, requiresApiKey]
  )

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
      prepareCredentials
    }),
    [apiKeyEntries, canSelectApiKey, credentialChangeVersion, prepareCredentials, requiresApiKey]
  )
}
