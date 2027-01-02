import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useSharedCacheValue } from '@data/hooks/useCache'
import { ipcApi } from '@renderer/ipc'
import { loggerService } from '@renderer/services/LoggerService'
import { toast } from '@renderer/services/toast'
import { getErrorMessage } from '@renderer/utils/error'
import type { DoctorScopeKey } from '@shared/types/doctor'
import type { DoctorAgentIncident, DoctorAgentState } from '@shared/types/doctorAgent'
import { doctorAgentKey, doctorAgentStateCacheKey } from '@shared/utils/doctor'

const logger = loggerService.withContext('DoctorAgent')
const IDLE_STATE: DoctorAgentState = { status: 'idle' }

/** What the panel is waiting on; proposals and changes are keyed by their id. */
export type DoctorAgentBusy = { kind: 'start' } | { kind: 'cancel' } | { kind: 'apply' | 'undo'; id: string } | null

export function useDoctorAgent({
  scope,
  incident,
  reportRunId
}: {
  scope: DoctorScopeKey
  incident?: DoctorAgentIncident
  reportRunId?: string
}) {
  const { t } = useTranslation()
  const key = doctorAgentKey(scope, incident)
  const state = useSharedCacheValue(doctorAgentStateCacheKey(key)) ?? IDLE_STATE
  const [busy, setBusy] = useState<DoctorAgentBusy>(null)
  const [failure, setFailure] = useState<{ readonly key: string; readonly message: string } | null>(null)
  // A new incident key must not keep the previous fault's failure on screen.
  const actionError = failure?.key === key ? failure.message : null
  /** The analysis on screen read a report the user no longer sees; its proposals may not apply. */
  const isStale = state.status !== 'idle' && reportRunId !== undefined && state.reportRunId !== reportRunId

  const start = useCallback(
    async (modelId?: string) => {
      if (!reportRunId) return
      setFailure(null)
      setBusy({ kind: 'start' })
      try {
        const result = await ipcApi.request('diagnostics.doctor.agent.start', { scope, reportRunId, modelId, incident })
        if (result.status === 'disabled')
          setFailure({ key, message: t('settings.doctor.agent.messages.plugin_disabled') })
        else if (result.status === 'stale') setFailure({ key, message: t('settings.doctor.messages.stale') })
        else if (result.status === 'no_model')
          setFailure({ key, message: t('settings.doctor.agent.messages.no_model') })
        else if (result.status === 'failed')
          setFailure({ key, message: t('settings.doctor.agent.messages.start_failed') })
      } catch (error) {
        logger.error('Failed to start the doctor analysis', error as Error)
        setFailure({ key, message: t('settings.doctor.agent.messages.start_failed') })
      } finally {
        setBusy(null)
      }
    },
    [incident, key, reportRunId, scope, t]
  )

  const cancel = useCallback(async () => {
    if (state.status !== 'running') return
    setFailure(null)
    setBusy({ kind: 'cancel' })
    try {
      await ipcApi.request('diagnostics.doctor.agent.cancel', { key, runId: state.runId })
    } catch (error) {
      logger.error('Failed to cancel the doctor analysis', error as Error)
      setFailure({ key, message: t('settings.doctor.messages.cancel_failed') })
    } finally {
      setBusy(null)
    }
  }, [key, state, t])

  const apply = useCallback(
    async (proposalId: string) => {
      if (state.status === 'idle') return
      setFailure(null)
      setBusy({ kind: 'apply', id: proposalId })
      try {
        const result = await ipcApi.request('diagnostics.doctor.agent.apply', { key, runId: state.runId, proposalId })
        if (result.status === 'applied') {
          toast.success(
            t(
              result.fix?.status === 'requires_relaunch'
                ? 'settings.doctor.messages.relaunch_required'
                : 'settings.doctor.agent.messages.applied'
            )
          )
        } else if (result.status === 'stale') setFailure({ key, message: t('settings.doctor.messages.stale') })
        else {
          logger.warn('Doctor proposal was not applied', { message: result.message })
          setFailure({ key, message: t('settings.doctor.agent.messages.apply_failed') })
        }
      } catch (error) {
        logger.error('Failed to apply a doctor proposal', error as Error)
        setFailure({ key, message: t('settings.doctor.agent.messages.apply_failed') })
      } finally {
        setBusy(null)
      }
    },
    [key, state, t]
  )

  const undo = useCallback(
    async (changeId: string) => {
      if (state.status === 'idle') return
      setFailure(null)
      setBusy({ kind: 'undo', id: changeId })
      try {
        const result = await ipcApi.request('diagnostics.doctor.agent.undo', { key, runId: state.runId, changeId })
        if (result.status === 'undone') toast.success(t('settings.doctor.agent.messages.undone'))
        else if (result.status === 'stale') setFailure({ key, message: t('settings.doctor.messages.stale') })
        else setFailure({ key, message: t('settings.doctor.agent.messages.undo_failed', { message: result.message }) })
      } catch (error) {
        logger.error('Failed to undo a doctor change', error as Error)
        setFailure({
          key,
          message: t('settings.doctor.agent.messages.undo_failed', { message: getErrorMessage(error) })
        })
      } finally {
        setBusy(null)
      }
    },
    [key, state, t]
  )

  return { state, isStale, busy, actionError, start, cancel, apply, undo }
}

export type DoctorAgentController = ReturnType<typeof useDoctorAgent>
