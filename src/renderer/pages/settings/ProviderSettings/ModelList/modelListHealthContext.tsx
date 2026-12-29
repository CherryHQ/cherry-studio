import type { ReactNode } from 'react'
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { useProviderMutations } from '@renderer/hooks/useProvider'
import { useModelCheckCredentials } from '@renderer/pages/settings/ProviderSettings/hooks/providerSetting/useModelCheckCredentials'
import { useProviderConnectionCheck } from '@renderer/pages/settings/ProviderSettings/hooks/providerSetting/useProviderConnectionCheck'
import type {
  ModelCheckKeySelection,
  ModelWithStatus
} from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import { toast } from '@renderer/services/toast'
import type { Model } from '@shared/data/types/model'
import type { ApiKeyEntry } from '@shared/data/types/provider'

import { clearModelHealthStatus, writeModelHealthStatus } from './modelHealthStatusCache'
import { useHealthCheck } from './useHealthCheck'

const logger = loggerService.withContext('ProviderSettings:ModelCheckContext')

interface ModelListHealthRunContextValue {
  providerId: string
  models: readonly Model[]
  apiKeyEntries: readonly ApiKeyEntry[]
  canSelectApiKey: boolean
  requiresApiKey: boolean
  modelCheckOpen: boolean
  isHealthChecking: boolean
  isSingleModelChecking: boolean
  isModelChecking: boolean
  completedModelStatuses: readonly ModelWithStatus[]
  singleModelResult: ModelWithStatus | null
  savingKeyId: string | null
  openModelCheck: () => void
  closeModelCheck: () => void
  resetSingleModelResult: () => void
  startSingleModelCheck: (config: {
    model: Model
    keySelection: ModelCheckKeySelection
  }) => Promise<'passed' | 'failed'>
  startHealthCheck: (config: {
    keySelection: ModelCheckKeySelection
    isConcurrent: boolean
    timeout: number
  }) => Promise<boolean>
  toggleApiKey: (keyId: string, enabled: boolean) => Promise<void>
}

const ModelListHealthRunContext = createContext<ModelListHealthRunContextValue | null>(null)

export function ModelListHealthProvider({ providerId, children }: { providerId: string; children: ReactNode }) {
  const { t } = useTranslation()
  const credentials = useModelCheckCredentials(providerId)
  const single = useProviderConnectionCheck(providerId, credentials)
  const all = useHealthCheck(providerId, credentials)
  const isHealthChecking = all.isChecking
  const runAllModels = all.startHealthCheck
  const runSingleModel = single.startSingleModelCheck
  const isSingleModelChecking = single.isSingleModelChecking
  const resetSingleModelResult = single.resetSingleModelResult
  const { updateApiKey } = useProviderMutations(providerId)
  const [modelCheckOpen, setModelCheckOpen] = useState(false)
  const [savingKeyId, setSavingKeyId] = useState<string | null>(null)
  const isModelChecking = isSingleModelChecking || isHealthChecking

  // Reconcile single-model retries into the row cache: a successful retry must
  // clear a stale batch failure (and vice versa) so the list never shows
  // outdated evidence while the persistent selector summary is updated by the
  // single-check hook itself.
  useEffect(() => {
    if (!single.singleModelResult) return
    // A single-key failure while other keys are enabled is key-specific, not
    // model-wide: it must not overwrite a prior complete failure in the row
    // cache while the persistent summary (and selector) still disables the row.
    if (single.singleModelResult.kind === 'failed' && single.singleModelResult.allEnabledCredentialsChecked === false) {
      return
    }
    writeModelHealthStatus(single.singleModelResult)
  }, [single.singleModelResult])

  // Preparation that discovers a credential set different from the rendered
  // list bumps only the discovery version (never the change version, so no
  // run is aborted and no failure toast is dismissed). Volatile rows were
  // collected under the old set and are stale: drop them for every model.
  // The discovering run repopulates its rows through its own publication
  // (batch initial statuses / the single-result write above), and persistent
  // summaries were already cleared synchronously by preparation.
  const lastDiscoveryVersionRef = useRef(credentials.credentialDiscoveryVersion)
  useEffect(() => {
    if (lastDiscoveryVersionRef.current === credentials.credentialDiscoveryVersion) return
    lastDiscoveryVersionRef.current = credentials.credentialDiscoveryVersion
    for (const { id } of single.models) clearModelHealthStatus(id)
  }, [credentials.credentialDiscoveryVersion, single.models])

  const openModelCheck = useCallback(() => {
    resetSingleModelResult()
    setModelCheckOpen(true)
  }, [resetSingleModelResult])
  const closeModelCheck = useCallback(() => setModelCheckOpen(false), [])

  const startSingleModelCheck = useCallback(
    async (config: { model: Model; keySelection: ModelCheckKeySelection }) => {
      if (isHealthChecking || isSingleModelChecking) return 'failed' as const
      const outcome = await runSingleModel(config)
      if (outcome === 'passed') setModelCheckOpen(false)
      return outcome
    },
    [isHealthChecking, isSingleModelChecking, runSingleModel]
  )

  const startHealthCheck = useCallback(
    async (config: { keySelection: ModelCheckKeySelection; isConcurrent: boolean; timeout: number }) => {
      if (isHealthChecking || isSingleModelChecking) return false
      const started = await runAllModels(config)
      if (started) setModelCheckOpen(false)
      return started
    },
    [isHealthChecking, isSingleModelChecking, runAllModels]
  )

  const toggleApiKey = useCallback(
    async (keyId: string, enabled: boolean) => {
      if (savingKeyId) return
      setSavingKeyId(keyId)
      try {
        await updateApiKey(keyId, { isEnabled: enabled })
      } catch (error) {
        logger.error('Failed to update API key from model check result', { providerId, keyId, error })
        toast.error(t('settings.provider.api_key.save_failed'))
        throw error
      } finally {
        setSavingKeyId(null)
      }
    },
    [providerId, savingKeyId, t, updateApiKey]
  )

  const runValue = useMemo<ModelListHealthRunContextValue>(
    () => ({
      providerId,
      models: single.models,
      apiKeyEntries: credentials.apiKeyEntries,
      canSelectApiKey: credentials.canSelectApiKey,
      requiresApiKey: credentials.requiresApiKey,
      modelCheckOpen,
      isHealthChecking,
      isSingleModelChecking,
      isModelChecking,
      completedModelStatuses: all.completedModelStatuses,
      singleModelResult: single.singleModelResult,
      savingKeyId,
      openModelCheck,
      closeModelCheck,
      resetSingleModelResult,
      startSingleModelCheck,
      startHealthCheck,
      toggleApiKey
    }),
    [
      credentials.apiKeyEntries,
      credentials.canSelectApiKey,
      credentials.requiresApiKey,
      all.completedModelStatuses,
      isHealthChecking,
      closeModelCheck,
      isModelChecking,
      modelCheckOpen,
      openModelCheck,
      providerId,
      savingKeyId,
      isSingleModelChecking,
      single.models,
      resetSingleModelResult,
      single.singleModelResult,
      startHealthCheck,
      startSingleModelCheck,
      toggleApiKey
    ]
  )
  return <ModelListHealthRunContext value={runValue}>{children}</ModelListHealthRunContext>
}

export function useModelListHealthRun() {
  const context = use(ModelListHealthRunContext)
  if (!context) throw new Error('useModelListHealthRun must be used within ModelListHealthProvider')
  return context
}
