import { type Dispatch, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { cacheService } from '@data/CacheService'
import { useSharedCacheValue } from '@data/hooks/useCache'
import { useAppUpdateState } from '@renderer/hooks/useAppUpdateState'
import { ipcApi } from '@renderer/ipc'
import { loggerService } from '@renderer/services/LoggerService'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { buildDoctorViewModel, canCancelDoctorRun } from '@renderer/utils/doctor'
import {
  DOCTOR_CHECK_CATALOG,
  type DoctorAction,
  type DoctorCheckId,
  type DoctorFixRequest,
  type DoctorNavigateTarget,
  type DoctorPendingCheck,
  type DoctorRunTier,
  type DoctorScopeKey,
  type DoctorState,
  type DoctorSubjectRef
} from '@shared/types/doctor'
import { doctorCheckTitleKey, type DoctorPanel, doctorScopeKey, doctorStateCacheKey } from '@shared/utils/doctor'

import {
  createDoctorSession,
  type DoctorInteraction,
  type DoctorSessionAction,
  doctorSessionReducer
} from './doctorSessionReducer'

const logger = loggerService.withContext('DoctorController')
const IDLE_DOCTOR_STATE: DoctorState = { status: 'idle' }

interface UseDoctorControllerOptions {
  readonly initialPanel: DoctorPanel
  readonly initialDescription?: string
  readonly initialRunTier?: DoctorRunTier
  readonly subject: DoctorSubjectRef
  readonly onNavigate: (target: DoctorNavigateTarget) => void
  readonly onReportProblem?: (description: string) => void
}

interface DoctorControllerDeps {
  canChangePanel: boolean
  descriptionDraft: string
  dispatch: Dispatch<DoctorSessionAction>
  doctorState: DoctorState
  evidenceConfirmationVisible: boolean
  interaction: DoctorInteraction
  isStale: boolean
  onNavigate: (target: DoctorNavigateTarget) => void
  onReportProblem?: (description: string) => void
  runId: string | undefined
  scope: DoctorScopeKey
  subject: DoctorSubjectRef
  t: (key: string, options?: Record<string, unknown>) => string
}

function assertNever(value: never): never {
  throw new Error(`Unhandled Doctor action: ${JSON.stringify(value)}`)
}

function fixRequestFor(
  scope: DoctorScopeKey,
  runId: string,
  checkId: DoctorCheckId,
  action: Extract<DoctorAction, { kind: 'fix' }>
): DoctorFixRequest | undefined {
  if (!DOCTOR_CHECK_CATALOG[checkId].fixes.some((candidate) => candidate.id === action.fixId)) return undefined
  return {
    scope,
    runId,
    checkId,
    fixId: action.fixId,
    ...(action.target ? { target: action.target } : {})
  } as DoctorFixRequest
}

function createDoctorControllerActions(depsRef: { current: DoctorControllerDeps }) {
  const run = async (mode: DoctorRunTier | 'contextual') => {
    const { dispatch, subject, t } = depsRef.current
    const tier = mode === 'contextual' ? 'live' : mode
    dispatch({
      type: 'start-interaction',
      interaction: { kind: 'run', tier }
    })
    try {
      if (mode === 'contextual' && subject.kind !== 'global') {
        await ipcApi.request('diagnostics.doctor.run_contextual', { subject })
      } else {
        await ipcApi.request('diagnostics.doctor.run', { tier, subject })
      }
    } catch (error) {
      logger.error('Failed to run system diagnostics', error as Error)
      toast.error(t('settings.doctor.messages.run_failed'))
    } finally {
      dispatch({ type: 'finish-interaction', kind: 'run' })
    }
  }

  const cancel = async () => {
    const { dispatch, doctorState, scope, t } = depsRef.current
    if (!canCancelDoctorRun(doctorState)) return
    dispatch({ type: 'start-interaction', interaction: { kind: 'cancel' } })
    try {
      await ipcApi.request('diagnostics.doctor.cancel', { scope, runId: doctorState.runId })
    } catch (error) {
      logger.error('Failed to cancel system diagnostics', error as Error)
      toast.error(t('settings.doctor.messages.cancel_failed'))
    } finally {
      dispatch({ type: 'finish-interaction', kind: 'cancel' })
    }
  }

  const confirmCheck = async (pending: DoctorPendingCheck) => {
    const { dispatch, runId, scope, t } = depsRef.current
    if (!runId) return
    dispatch({ type: 'start-interaction', interaction: { kind: 'confirm-check' } })
    try {
      const result = await ipcApi.request('diagnostics.doctor.confirm_check', {
        scope,
        runId,
        requestId: pending.requestId
      })
      if (result.status === 'stale') toast.error(t('settings.doctor.messages.result_changed'))
      if (result.status === 'busy') toast.error(t('settings.doctor.messages.run_failed'))
    } catch (error) {
      logger.error('Failed to confirm a diagnostic check', error as Error)
      toast.error(t('settings.doctor.messages.action_failed'))
    } finally {
      dispatch({ type: 'finish-interaction', kind: 'confirm-check' })
    }
  }

  const performAction = async (
    interaction: Omit<Extract<DoctorInteraction, { kind: 'action' }>, 'kind'>,
    operation: () => Promise<unknown>,
    errorMessage: string
  ) => {
    const { dispatch, t } = depsRef.current
    dispatch({ type: 'start-interaction', interaction: { kind: 'action', ...interaction } })
    try {
      await operation()
    } catch (error) {
      logger.error(errorMessage, error as Error)
      toast.error(t('settings.doctor.messages.action_failed'))
    } finally {
      dispatch({ type: 'finish-interaction', kind: 'action' })
    }
  }

  const performFix = async (request: DoctorFixRequest) => {
    const { dispatch, t } = depsRef.current
    dispatch({ type: 'start-interaction', interaction: { kind: 'fixing', request } })
    try {
      const result = await ipcApi.request('diagnostics.doctor.fix', request)
      switch (result.status) {
        case 'fixed':
          dispatch({ type: 'mark-check-fixed', checkId: request.checkId, runId: request.runId })
          toast.success(t('settings.doctor.messages.fix_completed'))
          break
        case 'requires_relaunch':
          dispatch({ type: 'mark-check-fixed', checkId: request.checkId, runId: request.runId })
          dispatch({ type: 'mark-relaunch-required' })
          toast.success(t('settings.doctor.messages.relaunch_required'))
          break
        case 'failed':
          toast.error(t('settings.doctor.messages.fix_failed'))
          break
        case 'stale':
          toast.error(t('settings.doctor.messages.result_changed'))
          break
      }
    } catch (error) {
      logger.error('Failed to apply a system diagnostics action', error as Error)
      toast.error(t('settings.doctor.messages.fix_failed'))
    } finally {
      dispatch({ type: 'finish-interaction', kind: 'fixing' })
    }
  }

  const executeAction = async (checkId: DoctorCheckId, action: DoctorAction, runId?: string) => {
    const { descriptionDraft, dispatch, isStale, onNavigate, onReportProblem, scope, t } = depsRef.current
    if (isStale) {
      toast.error(t('settings.doctor.messages.stale'))
      return
    }
    switch (action.kind) {
      case 'fix': {
        if (!runId) return
        const request = fixRequestFor(scope, runId, checkId, action)
        if (!request) return
        await performFix(request)
        return
      }
      case 'navigate':
        onNavigate(action.target)
        return
      case 'open_path':
        await performAction(
          { actionKind: action.kind, checkId },
          () => ipcApi.request('system.shell.open_path', action.path),
          'Failed to open a system diagnostics path'
        )
        return
      case 'open_external':
        await performAction(
          { actionKind: action.kind, checkId },
          () => openExternalWebsite(action.url),
          'Failed to open a system diagnostics link'
        )
        return
      case 'relaunch':
        await performAction(
          { actionKind: action.kind, checkId },
          () => ipcApi.request('app.relaunch'),
          'Failed to relaunch Cherry Studio'
        )
        return
      case 'report': {
        const reportDescription =
          descriptionDraft.trim() ||
          t('settings.doctor.report.check_description', {
            checkId,
            title: t(doctorCheckTitleKey(checkId))
          })
        if (onReportProblem) {
          onReportProblem(reportDescription)
          return
        }
        if (descriptionDraft.trim().length === 0) {
          dispatch({
            type: 'set-description',
            description: reportDescription
          })
        }
        dispatch({ type: 'set-panel', panel: 'report' })
        return
      }
      default:
        return assertNever(action)
    }
  }

  const openPath = (path: string) =>
    performAction(
      { actionKind: 'open_path' },
      () => ipcApi.request('system.shell.open_path', path),
      'Failed to open the system diagnostics data path'
    )

  const openLogsPath = () =>
    performAction(
      { actionKind: 'open_path' },
      async () => {
        const { logsPath } = await ipcApi.request('app.get_info')
        await ipcApi.request('system.shell.open_path', logsPath)
      },
      'Failed to open the system diagnostics logs path'
    )

  const toggleDevTools = () =>
    performAction(
      { actionKind: 'toggle_dev_tools' },
      () => ipcApi.request('system.toggle_dev_tools'),
      'Failed to open developer tools from system diagnostics'
    )

  const confirmEvidence = () => {
    const { dispatch, evidenceConfirmationVisible, interaction } = depsRef.current
    if (interaction.kind !== 'confirm-evidence' || !evidenceConfirmationVisible) return
    dispatch({
      type: 'reveal-evidence',
      runId: interaction.runId,
      checkId: interaction.checkId
    })
    dispatch({ type: 'finish-interaction', kind: 'confirm-evidence' })
  }

  const requestEvidence = (checkId: DoctorCheckId) => {
    const { dispatch, runId } = depsRef.current
    if (!runId) return
    dispatch({ type: 'confirm-evidence', runId, checkId })
  }

  const setPanel = (panel: DoctorPanel) => {
    const { canChangePanel, dispatch } = depsRef.current
    if (canChangePanel) dispatch({ type: 'set-panel', panel })
  }

  const setPanelInteraction = (kind: 'bundle-operation' | 'report-operation', active: boolean) => {
    depsRef.current.dispatch(
      active ? { type: 'start-interaction', interaction: { kind } } : { type: 'finish-interaction', kind }
    )
  }

  const cancelConfirmation = () => depsRef.current.dispatch({ type: 'cancel-confirmation' })

  const setDescription = (description: string) => depsRef.current.dispatch({ type: 'set-description', description })

  return {
    run,
    cancel,
    confirmCheck,
    executeAction,
    openPath,
    openLogsPath,
    toggleDevTools,
    confirmEvidence,
    requestEvidence,
    setPanel,
    setPanelInteraction,
    cancelConfirmation,
    setDescription
  }
}

export function useDoctorController({
  initialPanel,
  initialDescription,
  initialRunTier,
  subject,
  onNavigate,
  onReportProblem
}: UseDoctorControllerOptions) {
  const { t } = useTranslation()
  const scope = doctorScopeKey(subject)
  const cachedDoctorState = useSharedCacheValue(doctorStateCacheKey(scope))
  const [sharedCacheReady, setSharedCacheReady] = useState(() => cacheService.isSharedCacheReady())
  const doctorState = cachedDoctorState ?? IDLE_DOCTOR_STATE
  const { appUpdateState } = useAppUpdateState()
  const [session, dispatch] = useReducer(
    doctorSessionReducer,
    { initialPanel, initialDescription },
    createDoctorSession
  )
  const [now, setNow] = useState(Date.now)
  const [isAutoRunPending, setIsAutoRunPending] = useState(
    initialPanel === 'checks' && (doctorState.status === 'idle' || initialRunTier !== undefined)
  )
  const autoRunRequestedRef = useRef(false)

  useEffect(() => {
    if (sharedCacheReady) return
    return cacheService.onSharedCacheReady(() => setSharedCacheReady(true))
  }, [sharedCacheReady])

  useEffect(() => {
    if (doctorState.status !== 'completed') return
    const remaining = Date.parse(doctorState.report.expiresAt) - Date.now()
    if (remaining <= 0) {
      setNow(Date.now())
      return
    }
    const timer = window.setTimeout(() => setNow(Date.now()), remaining)
    return () => window.clearTimeout(timer)
  }, [doctorState])

  const viewModel = useMemo(() => buildDoctorViewModel(doctorState, now), [doctorState, now])
  const confirmation = session.interaction
  const evidenceConfirmationVisible =
    confirmation.kind === 'confirm-evidence' &&
    viewModel.status === 'completed' &&
    viewModel.runId === confirmation.runId &&
    viewModel.rows.some(
      (row) =>
        row.id === confirmation.checkId &&
        (row.status === 'warn' || row.status === 'fail') &&
        row.result?.evidence?.some((item) => item.dataClass === 'consent_required')
    )
  useEffect(() => {
    if (session.interaction.kind === 'confirm-evidence' && !evidenceConfirmationVisible) {
      dispatch({ type: 'cancel-confirmation' })
    }
  }, [evidenceConfirmationVisible, session.interaction])
  const isInteracting = session.interaction.kind !== 'idle'
  const isCloseBlocked =
    session.interaction.kind === 'fixing' ||
    session.interaction.kind === 'action' ||
    session.interaction.kind === 'bundle-operation' ||
    session.interaction.kind === 'report-operation'
  const canChangePanel = !isCloseBlocked && session.interaction.kind !== 'confirm-evidence'

  const [depsRef] = useState<{ current: DoctorControllerDeps }>(() => ({
    current: {
      canChangePanel,
      descriptionDraft: session.descriptionDraft,
      dispatch,
      doctorState,
      evidenceConfirmationVisible,
      interaction: session.interaction,
      isStale: viewModel.isStale,
      onNavigate,
      onReportProblem,
      runId: viewModel.runId,
      scope,
      subject,
      t
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      canChangePanel,
      descriptionDraft: session.descriptionDraft,
      dispatch,
      doctorState,
      evidenceConfirmationVisible,
      interaction: session.interaction,
      isStale: viewModel.isStale,
      onNavigate,
      onReportProblem,
      runId: viewModel.runId,
      scope,
      subject,
      t
    }
  }, [
    canChangePanel,
    depsRef,
    doctorState,
    evidenceConfirmationVisible,
    onNavigate,
    onReportProblem,
    scope,
    session.descriptionDraft,
    session.interaction,
    subject,
    t,
    viewModel.isStale,
    viewModel.runId
  ])
  const [actions] = useState(() => createDoctorControllerActions(depsRef))

  useEffect(() => {
    if (initialPanel !== 'checks' || !sharedCacheReady || autoRunRequestedRef.current) return
    if (doctorState.status === 'running') {
      autoRunRequestedRef.current = true
      setIsAutoRunPending(false)
      return
    }
    if (initialRunTier) {
      autoRunRequestedRef.current = true
      void actions.run(initialRunTier).finally(() => setIsAutoRunPending(false))
      return
    }
    if (doctorState.status !== 'idle') {
      autoRunRequestedRef.current = true
      setIsAutoRunPending(false)
      return
    }
    autoRunRequestedRef.current = true
    void actions.run(subject.kind === 'global' ? 'quick' : 'contextual').finally(() => setIsAutoRunPending(false))
  }, [actions, doctorState.status, initialPanel, initialRunTier, sharedCacheReady, subject.kind])

  return {
    appUpdateState,
    cancel: actions.cancel,
    canChangePanel,
    cancelConfirmation: actions.cancelConfirmation,
    confirmCheck: actions.confirmCheck,
    confirmEvidence: actions.confirmEvidence,
    executeAction: actions.executeAction,
    isAutoRunPending,
    isInteracting,
    isCloseBlocked,
    openLogsPath: actions.openLogsPath,
    openPath: actions.openPath,
    run: actions.run,
    session: { ...session, fixedCheckIds: session.fixedRunId === viewModel.runId ? session.fixedCheckIds : [] },
    setDescription: actions.setDescription,
    setPanel: actions.setPanel,
    setPanelInteraction: actions.setPanelInteraction,
    toggleDevTools: actions.toggleDevTools,
    requestEvidence: actions.requestEvidence,
    scope,
    viewModel
  }
}

export type DoctorController = ReturnType<typeof useDoctorController>
