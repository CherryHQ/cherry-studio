import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { loggerService } from '@logger'
import { useModels } from '@renderer/hooks/useModel'
import { useProviderById } from '@renderer/hooks/useProvider'
import i18n from '@renderer/i18n/resolver'
import {
  ModelCheckCredentialsSaveError,
  type ModelCheckCredentialsState
} from '@renderer/pages/settings/ProviderSettings/hooks/providerSetting/useModelCheckCredentials'
import type {
  ModelCheckCredential,
  ModelCheckKeySelection,
  ModelWithStatus
} from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import { HealthStatus } from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import {
  getModelHealthCheckSkipReason,
  ModelCheckCredentialsError,
  summarizeHealthResults
} from '@renderer/pages/settings/ProviderSettings/utils/healthCheck'
import { cherryInAvailabilityService } from '@renderer/services/cherryInAvailabilityService'
import { toast } from '@renderer/services/toast'
import type { Model } from '@shared/data/types/model'

import { PROVIDER_SETTINGS_MODEL_SWR_OPTIONS } from '../hooks/providerSetting/constants'
import { syncCherryInAvailability } from '../utils/cherryInAvailabilitySync'
import { checkModelsHealth } from './checkModelsHealth'
import { clearModelHealthStatus, writeModelHealthStatus } from './modelHealthStatusCache'

const logger = loggerService.withContext('ProviderSettings:ModelCheck')

function createModelCheckFingerprint(model: Model) {
  return cherryInAvailabilityService.createModelFingerprint(model)
}

function withCoverage(result: ModelWithStatus, allEnabledCredentialsChecked: boolean): ModelWithStatus {
  if (result.kind === 'ok' || result.kind === 'failed') {
    return { ...result, allEnabledCredentialsChecked }
  }
  return result
}

function publishCherryInSummary(
  provider: { id: string; presetProviderId?: string } | undefined,
  status: ModelWithStatus,
  allEnabledCredentialsChecked: boolean,
  credentialFingerprint?: string
): void {
  syncCherryInAvailability(status, provider ?? undefined, { allEnabledCredentialsChecked, credentialFingerprint })
}

function reconcileModelStatuses(statuses: ModelWithStatus[], models: readonly Model[]) {
  let changed = false
  const currentModels = new Map(models.map((model) => [model.id, model]))
  const next: ModelWithStatus[] = []

  for (const status of statuses) {
    const currentModel = currentModels.get(status.model.id)
    if (!currentModel || createModelCheckFingerprint(currentModel) !== createModelCheckFingerprint(status.model)) {
      changed = true
      continue
    }

    if (currentModel.name !== status.model.name) {
      changed = true
      next.push({ ...status, model: currentModel })
    } else {
      next.push(status)
    }
  }

  return changed ? next : statuses
}

function createInitialStatuses(models: readonly Model[]) {
  return models.map<ModelWithStatus>((model) => {
    const skipReason = getModelHealthCheckSkipReason(model)
    return skipReason
      ? {
          kind: 'skipped',
          model,
          checking: false,
          status: HealthStatus.NOT_CHECKED,
          keyResults: [],
          skipReason
        }
      : {
          kind: 'checking',
          model,
          checking: true,
          status: HealthStatus.NOT_CHECKED,
          keyResults: []
        }
  })
}

/** Runs a provider-wide model check in the background and streams row results. */
export function useHealthCheck(providerId: string, credentialsState: ModelCheckCredentialsState) {
  const { provider } = useProviderById(providerId)
  const { models } = useModels({ providerId }, { swrOptions: PROVIDER_SETTINGS_MODEL_SWR_OPTIONS })
  const { canSelectApiKey, credentialChangeVersion, credentialDiscoveryVersion, prepareCredentials } = credentialsState
  // Effective connection identity: any endpoint/header/auth change invalidates evidence.
  const connectionFingerprint = useMemo(
    () => cherryInAvailabilityService.createConnectionFingerprint(provider),
    [provider]
  )
  const [isChecking, setIsChecking] = useState(false)
  const [completedModelStatuses, setCompletedModelStatuses] = useState<ModelWithStatus[]>([])
  const isCheckingRef = useRef(false)
  const modelsRef = useRef(models)
  const statusesRef = useRef<ModelWithStatus[]>([])
  const runIdRef = useRef(0)
  const abortControllerRef = useRef<AbortController | null>(null)

  useLayoutEffect(() => {
    modelsRef.current = models
  }, [models])

  /**
   * Publishes the run's rows and drops every other row's result — including results a
   * previous mount left in the cache. The cache itself skips writes whose value is unchanged.
   * Persistent CherryIN summaries are synced separately per completed probe (never for
   * `checking`/`skipped` rows) so an interrupted recheck retains completed evidence.
   */
  const publishStatuses = useCallback((statuses: ModelWithStatus[]) => {
    const nextIds = new Set(statuses.map((status) => status.model.id))
    const staleIds = [...statusesRef.current.map((status) => status.model.id), ...modelsRef.current.map((m) => m.id)]
    for (const modelId of staleIds) {
      if (!nextIds.has(modelId)) clearModelHealthStatus(modelId)
    }
    statusesRef.current = statuses
    statuses.forEach((status) => {
      writeModelHealthStatus(status)
    })
  }, [])

  const abortInFlightCheck = useCallback(() => {
    abortControllerRef.current?.abort()
    abortControllerRef.current = null
    runIdRef.current += 1
    isCheckingRef.current = false
    setIsChecking(false)
  }, [])

  const runHealthCheck = useCallback(
    async ({
      runId,
      controller,
      initialStatuses,
      checkableModels,
      originalIndexes,
      credentials,
      isConcurrent,
      timeout,
      allEnabledCredentialsChecked,
      credentialFingerprint
    }: {
      runId: number
      controller: AbortController
      initialStatuses: ModelWithStatus[]
      checkableModels: Model[]
      originalIndexes: number[]
      credentials: ModelCheckCredential[]
      isConcurrent: boolean
      timeout: number
      allEnabledCredentialsChecked: boolean
      credentialFingerprint?: string
    }) => {
      let finalStatuses = initialStatuses

      try {
        const checkedResults = await checkModelsHealth(
          {
            models: checkableModels,
            credentials,
            isConcurrent,
            timeout,
            signal: controller.signal
          },
          (checkResult, index) => {
            if (runIdRef.current !== runId || controller.signal.aborted) return
            const originalIndex = originalIndexes[index]
            if (originalIndex == null) return

            const covered = withCoverage(checkResult, allEnabledCredentialsChecked)
            statusesRef.current = statusesRef.current.with(originalIndex, covered)
            writeModelHealthStatus(covered)
            publishCherryInSummary(provider, covered, allEnabledCredentialsChecked, credentialFingerprint)
          }
        )
        if (runIdRef.current !== runId || controller.signal.aborted) return

        finalStatuses = [...initialStatuses]
        checkedResults.forEach((result, index) => {
          const originalIndex = originalIndexes[index]
          if (originalIndex != null) finalStatuses[originalIndex] = withCoverage(result, allEnabledCredentialsChecked)
        })
        finalStatuses = reconcileModelStatuses(finalStatuses, modelsRef.current)
        publishStatuses(finalStatuses)
        setCompletedModelStatuses(finalStatuses)
        toast.success(summarizeHealthResults(finalStatuses, provider?.name))
      } catch (error) {
        if (runIdRef.current !== runId || controller.signal.aborted) return
        logger.error('All-model check failed', { providerId, runId, error })
        toast.error(i18n.t('settings.models.check.failed_to_start'))
      } finally {
        if (runIdRef.current === runId) {
          abortControllerRef.current = null
          isCheckingRef.current = false
          setIsChecking(false)
        }
      }
    },
    [provider, providerId, publishStatuses]
  )

  const startHealthCheck = useCallback(
    async ({
      keySelection,
      isConcurrent,
      timeout
    }: {
      keySelection: ModelCheckKeySelection
      isConcurrent: boolean
      timeout: number
    }) => {
      if (!provider || isCheckingRef.current) return false

      abortInFlightCheck()
      const controller = new AbortController()
      abortControllerRef.current = controller
      const runId = ++runIdRef.current
      isCheckingRef.current = true
      setIsChecking(true)
      let backgroundStarted = false

      try {
        const prepared = await prepareCredentials(keySelection, controller.signal)
        if (runIdRef.current !== runId || controller.signal.aborted) return false

        const credentials = prepared.credentials

        const runModels = modelsRef.current

        if (runModels.length === 0) {
          toast.error({ timeout: 5000, title: i18n.t('settings.provider.no_models_for_check') })
          return false
        }

        // A failure only proves unavailability when every enabled credential was
        // checked: ordinary requests fall back across enabled keys. Coverage comes
        // from the refreshed snapshot used for the probe, not the render-time list.
        const allEnabledCredentialsChecked =
          keySelection.mode === 'all' || !canSelectApiKey || prepared.totalEnabledKeyCount <= 1

        const initialStatuses = createInitialStatuses(runModels)
        const originalIndexes = initialStatuses.flatMap((status, index) => (status.kind === 'skipped' ? [] : [index]))
        const checkableModels = originalIndexes
          .map((index) => runModels[index])
          .filter((model): model is Model => !!model)
        publishStatuses(initialStatuses)
        setCompletedModelStatuses([])

        if (checkableModels.length === 0) {
          abortControllerRef.current = null
          isCheckingRef.current = false
          setIsChecking(false)
          setCompletedModelStatuses(initialStatuses)
          toast.success(summarizeHealthResults(initialStatuses, provider.name))
          return true
        }

        backgroundStarted = true
        void runHealthCheck({
          runId,
          controller,
          initialStatuses,
          checkableModels,
          originalIndexes,
          credentials,
          isConcurrent,
          timeout,
          allEnabledCredentialsChecked,
          credentialFingerprint: prepared.credentialFingerprint
        })
        return true
      } catch (error) {
        if (runIdRef.current !== runId || controller.signal.aborted) return false
        if (error instanceof ModelCheckCredentialsSaveError) {
          logger.error('Failed to save API keys before all-model check', { providerId, error: error.cause })
        } else if (error instanceof ModelCheckCredentialsError) {
          if (error.credentialSetChanged) {
            // Preparation failed under a newly discovered credential set:
            // prior batch rows were collected under the old set (persistent
            // summaries were already cleared by preparation). Drop them
            // synchronously; no credential version bump is involved, so this
            // does not abort anything or dismiss the error toast below.
            publishStatuses([])
            setCompletedModelStatuses([])
          }
          toast.error(i18n.t('message.error.enter.api.label'))
        } else {
          logger.error('Failed to prepare all-model check', { providerId, error })
          toast.error(i18n.t('settings.models.check.failed_to_start'))
        }
        return false
      } finally {
        if (!backgroundStarted && runIdRef.current === runId) {
          abortControllerRef.current = null
          isCheckingRef.current = false
          setIsChecking(false)
        }
      }
    },
    [abortInFlightCheck, canSelectApiKey, prepareCredentials, provider, providerId, publishStatuses, runHealthCheck]
  )

  // Any change to what is being checked (provider, connection config, credentials)
  // invalidates the run and its results; the cleanup also covers unmount.
  // Volatile rows are dropped, but the persistent CherryIN summary survives:
  // only a completed probe under the new config (or an explicit config change
  // below) supersedes it.
  useEffect(() => {
    publishStatuses([])
    setCompletedModelStatuses([])
    return () => {
      abortInFlightCheck()
      publishStatuses([])
    }
  }, [abortInFlightCheck, connectionFingerprint, credentialChangeVersion, providerId, publishStatuses])

  // The persistent CherryIN summary survives provider switching (different model ids),
  // but connection edits (any endpoint override, custom headers, API version, auth
  // type) or credential changes for the same provider invalidate prior evidence.
  // Track the last config so a fresh mount restores prior summaries instead of clearing them.
  const lastInvalidationConfigRef = useRef({
    connectionFingerprint,
    credentialChangeVersion
  })
  useEffect(() => {
    const last = lastInvalidationConfigRef.current
    if (
      last.connectionFingerprint !== connectionFingerprint ||
      last.credentialChangeVersion !== credentialChangeVersion
    ) {
      cherryInAvailabilityService.clearForProvider(providerId)
    }
    lastInvalidationConfigRef.current = { connectionFingerprint, credentialChangeVersion }
  }, [connectionFingerprint, credentialChangeVersion, providerId])

  // A preparation (batch or single) that discovers a credential set different
  // from the rendered one bumps the discovery version instead of the change
  // version, so no run is aborted. Completed batch rows from the old set are
  // stale and dropped here; the discovering run repopulates rows through its
  // own publication (batch initial statuses / single volatile write).
  const lastDiscoveryVersionRef = useRef(credentialDiscoveryVersion)
  useEffect(() => {
    if (lastDiscoveryVersionRef.current === credentialDiscoveryVersion) return
    lastDiscoveryVersionRef.current = credentialDiscoveryVersion
    setCompletedModelStatuses([])
    // `statusesRef` (and the volatile rows behind it) also hold batch results
    // collected under the old credential set. Clear them too, otherwise the
    // reconcile effect below can republish those stale rows as completed
    // results after a single-model preparation discovers the new set.
    // While a batch run is in flight this discovery came from that run's own
    // preparation: its initial/final publication replaces the rows under the
    // new set, and clearing here would wipe them mid-run (per-result updates
    // index into `statusesRef` by position).
    if (!isCheckingRef.current) {
      publishStatuses([])
    }
  }, [credentialDiscoveryVersion, publishStatuses])

  useEffect(() => {
    if (isChecking) return
    const nextStatuses = reconcileModelStatuses(statusesRef.current, models)
    if (nextStatuses !== statusesRef.current) {
      publishStatuses(nextStatuses)
      setCompletedModelStatuses(nextStatuses)
    }
  }, [isChecking, models, publishStatuses])

  return {
    isChecking,
    completedModelStatuses,
    startHealthCheck
  }
}
