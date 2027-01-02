import { Settings2, Undo2 } from 'lucide-react'
import type { ReactNode } from 'react'
import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { BeatLoader } from 'react-spinners'

import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ScrollArea
} from '@cherrystudio/ui'
import { useSharedCacheValue } from '@data/hooks/useCache'
import { DefaultModelSelector } from '@renderer/components/DefaultModelSelector'
import { ErrorDetailLink } from '@renderer/components/ErrorDetailLink'
import { ErrorNotice, type ErrorNoticeAction } from '@renderer/components/ErrorNotice'
import { AppMarkdown } from '@renderer/components/markdown'
import type { ModelSelectorFilter } from '@renderer/components/ModelSelector'
import { translation, StreamFollow, StreamText } from '@renderer/components/StreamText'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useDoctorAgent } from '@renderer/hooks/doctor'
import { useModels } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { checkDoctorAgentModel } from '@renderer/services/modelHealthCheck'
import { providerErrorText, serializeHealthCheckError } from '@renderer/utils/error'
import { classifyError } from '@renderer/utils/errorClassifier'
import type { Model } from '@shared/data/types/model'
import { normalizeSettingsPath } from '@shared/data/types/settingsPath'
import type { DoctorSubjectRef } from '@shared/types/doctor'
import type { DoctorAgentIncident } from '@shared/types/doctorAgent'
import type {
  DoctorAgentChange,
  DoctorAgentOwnedRunFailure,
  DoctorAgentProposal,
  DoctorAgentProposalStatus,
  DoctorAgentState,
  DoctorAgentWrite
} from '@shared/types/doctorAgent'
import {
  doctorCheckTitleKey,
  doctorProposalFailureDetail,
  doctorRunFailureDetail,
  doctorScopeKey,
  doctorStateCacheKey,
  isOperationIncident
} from '@shared/utils/doctor'
import { isGatewayRoutableModel } from '@shared/utils/model'
import { isExternalCliProvider } from '@shared/utils/provider'

const PROPOSAL_STATUS_KEYS = {
  pending: 'settings.doctor.agent.proposal_status.pending',
  applied: 'settings.doctor.agent.proposal_status.applied',
  failed: 'settings.doctor.agent.proposal_status.failed',
  rejected: 'settings.doctor.agent.proposal_status.rejected'
} as const satisfies Record<DoctorAgentProposalStatus, string>

type ModelCheckState =
  | { status: 'idle' }
  | { status: 'checking'; key: string }
  | { status: 'failed'; key: string; message: string; raw?: string; settingsPath: string }

export interface DoctorAgentDialogProps {
  readonly subject: DoctorSubjectRef
  /** A message incident reads that conversation; an operation incident reads its error context and diagnostics. */
  readonly incident?: DoctorAgentIncident
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onReportProblem?: () => void
}

/**
 * The "AI consultation" flow: pick a model, run one headless doctor turn over the report the panel
 * shows, then apply or undo what it proposed. Reopening shows the last analysis for this scope.
 */
export function DoctorAgentConsultation({
  subject,
  incident,
  open,
  onOpenChange,
  onReportProblem
}: DoctorAgentDialogProps) {
  const { t } = useTranslation()
  const scope = doctorScopeKey(subject)
  const doctorState = useSharedCacheValue(doctorStateCacheKey(scope))
  const reportRunId = doctorState?.status === 'completed' ? doctorState.report.runId : undefined
  const agent = useDoctorAgent({ scope, incident, reportRunId })
  const { state } = agent
  const [pickerForced, setPickerForced] = useState(false)
  const showPicker = pickerForced || state.status === 'idle' || agent.isStale
  const { models } = useModels({ enabled: true })
  const modelLabel =
    state.status === 'idle'
      ? ''
      : (models.find((model) => model.id === state.modelId)?.name ?? state.modelId.split('::').pop() ?? state.modelId)
  const handleSettingsNavigate = useCallback(
    (navigate: () => void) => {
      onOpenChange(false)
      navigate()
    },
    [onOpenChange]
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg" closeLabel={t('common.close')} className="max-h-[calc(100vh-2rem)]">
        <DialogHeader className="pr-8">
          <DialogTitle>{t('settings.doctor.agent.title')}</DialogTitle>
          <DialogDescription>
            {showPicker ? t('settings.doctor.agent.model_picker.description') : t('settings.doctor.agent.description')}
          </DialogDescription>
          {showPicker && incident ? (
            <p className="text-xs text-muted-foreground">
              {t(
                isOperationIncident(incident)
                  ? 'settings.doctor.agent.operation_incident_disclosure'
                  : 'settings.doctor.agent.incident_disclosure'
              )}
            </p>
          ) : null}
          {!showPicker ? (
            <p className="text-xs text-muted-foreground">
              {t('settings.doctor.agent.agent_model', { model: modelLabel })}
            </p>
          ) : null}
        </DialogHeader>
        {showPicker ? (
          <ModelPicker
            actionError={agent.actionError}
            disabled={!reportRunId || agent.busy?.kind === 'start'}
            loading={agent.busy?.kind === 'start'}
            onCancel={() => (pickerForced ? setPickerForced(false) : onOpenChange(false))}
            onSettingsNavigate={handleSettingsNavigate}
            onStart={async (modelId) => {
              await agent.start(modelId)
              setPickerForced(false)
            }}
          />
        ) : (
          <Consultation
            agent={agent}
            onDismiss={() => onOpenChange(false)}
            onRestart={() => setPickerForced(true)}
            onReportProblem={onReportProblem}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function ModelPicker({
  actionError,
  disabled,
  loading,
  onCancel,
  onSettingsNavigate,
  onStart
}: {
  readonly actionError: string | null
  readonly disabled: boolean
  readonly loading: boolean
  readonly onCancel: () => void
  readonly onSettingsNavigate: (navigate: () => void) => void
  readonly onStart: (modelId: string) => Promise<void>
}) {
  const { t } = useTranslation()
  const [defaultModelId] = usePreference('chat.default_model_id')
  const { providers, isLoading: providersLoading } = useProviders({ enabled: true })
  const { models, isLoading: modelsLoading } = useModels({ enabled: true })
  const [selected, setSelected] = useState<Model | undefined>(undefined)
  const [checkState, setCheckState] = useState<ModelCheckState>({ status: 'idle' })
  const checkRequest = useRef(0)
  const filter = useCallback<ModelSelectorFilter>(
    (candidate, provider) =>
      provider?.isEnabled !== false &&
      !(provider && isExternalCliProvider(provider)) &&
      isGatewayRoutableModel(candidate),
    []
  )
  const model =
    selected ??
    models.find(
      (candidate) =>
        candidate.id === defaultModelId &&
        filter(
          candidate,
          providers.find((provider) => provider.id === candidate.providerId)
        )
    )
  const provider = providers.find((candidate) => candidate.id === model?.providerId)
  const providerId = provider?.id
  const modelCheckKey = model ? JSON.stringify({ model, provider }) : ''
  const currentCheckState =
    checkState.status !== 'idle' && checkState.key === modelCheckKey ? checkState : ({ status: 'idle' } as const)
  const dataLoading = providersLoading || modelsLoading

  const start = async () => {
    if (disabled || dataLoading || !model || currentCheckState.status === 'checking') return

    const request = ++checkRequest.current
    const key = modelCheckKey
    setCheckState({ status: 'checking', key })

    try {
      await checkDoctorAgentModel(model.id)
      if (request !== checkRequest.current) return

      setCheckState({ status: 'idle' })
      await onStart(model.id)
    } catch (error) {
      if (request !== checkRequest.current) return

      const serializedError = serializeHealthCheckError(error)
      const classification = classifyError(serializedError, providerId)
      const unclassified = classification.category === 'unknown'
      const message = unclassified
        ? t('settings.doctor.agent.model_picker.check_failed')
        : t(classification.i18nKey, { provider: provider?.name })
      const raw = unclassified ? providerErrorText(serializedError) || undefined : undefined
      const rawNavTarget =
        classification.navTarget ??
        (providerId ? `/settings/provider?id=${encodeURIComponent(providerId)}` : '/settings/provider')
      const settingsPath = rawNavTarget.startsWith('/app/') ? rawNavTarget : normalizeSettingsPath(rawNavTarget)
      setCheckState({ status: 'failed', key, message, raw, settingsPath })
    }
  }

  const selectModel = useCallback((nextModel: Model | undefined) => {
    checkRequest.current += 1
    setCheckState({ status: 'idle' })
    setSelected(nextModel)
  }, [])

  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <h3 className="shrink-0 text-sm font-medium">{t('settings.doctor.agent.model_picker.title')}</h3>
        <DefaultModelSelector
          model={model}
          providers={providers}
          filter={filter}
          includeAgentOnlyModels
          onSelect={selectModel}
          placeholder={t('settings.doctor.agent.model_picker.empty')}
        />
      </div>
      {currentCheckState.status === 'failed' ? (
        <FailureNotice
          className="mt-3"
          title={currentCheckState.message}
          raw={currentCheckState.raw}
          action={{
            label: t('common.go_to_settings'),
            icon: <Settings2 className="size-3.5" aria-hidden />,
            onClick: () => onSettingsNavigate(() => openRoute(currentCheckState.settingsPath))
          }}
        />
      ) : null}
      {actionError ? <ErrorNotice variant="inline" className="mt-3" title={actionError} /> : null}
      <DialogFooter>
        <Button variant="outline" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button
          variant="emphasis"
          disabled={disabled || dataLoading || !model || currentCheckState.status === 'checking'}
          loading={loading || currentCheckState.status === 'checking'}
          onClick={() => void start()}>
          {t('settings.doctor.agent.actions.start')}
        </Button>
      </DialogFooter>
    </>
  )
}

function Consultation({
  agent,
  onDismiss,
  onRestart,
  onReportProblem
}: {
  readonly agent: ReturnType<typeof useDoctorAgent>
  readonly onDismiss: () => void
  readonly onRestart: () => void
  readonly onReportProblem?: () => void
}) {
  const { t } = useTranslation()
  const { state } = agent
  const viewport = useRef<HTMLDivElement>(null)
  if (state.status === 'idle') return null
  const running = state.status === 'running'

  return (
    <>
      <div className="relative">
        <div
          ref={viewport}
          className="max-h-[55vh] space-y-3 overflow-y-auto rounded-xl border border-border bg-background p-4 text-sm">
          {agent.actionError ? <ErrorNotice variant="inline" title={agent.actionError} /> : null}
          {running && state.toolCalls.length > 0 ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground" role="status" aria-live="polite">
              <BeatLoader color="currentColor" size={4} speedMultiplier={0.8} />
              <span>{t('settings.doctor.agent.running_tool', { tool: state.toolCalls.at(-1) })}</span>
            </div>
          ) : null}
          {state.status === 'failed' ? <RunFailureAlert state={state} /> : null}
          {state.status === 'canceled' ? (
            <Alert type="warning" showIcon description={t('settings.doctor.agent.canceled')} />
          ) : null}
          <StreamText
            wait={!state.toolCalls.length}
            key={state.runId}
            live={running}
            source={state.text}
            settings={translation}
            markdown>
            {(shown, busy) =>
              shown ? (
                <AppMarkdown id={`doctor-agent-${state.runId}`} className="static-markdown" isStreaming={busy}>
                  {shown}
                </AppMarkdown>
              ) : null
            }
          </StreamText>

          {state.proposals.length > 0 ? (
            <section className="space-y-2">
              <h4 className="text-xs font-medium text-muted-foreground">{t('settings.doctor.agent.proposals')}</h4>
              <ul className="space-y-2">
                {state.proposals.map((proposal) => (
                  <ProposalRow
                    key={proposal.id}
                    proposal={proposal}
                    disabled={running}
                    loading={agent.busy?.kind === 'apply' && agent.busy.id === proposal.id}
                    onApply={() => void agent.apply(proposal.id)}
                  />
                ))}
              </ul>
            </section>
          ) : null}

          {state.changes.length > 0 ? (
            <section className="space-y-2">
              <h4 className="text-xs font-medium text-muted-foreground">{t('settings.doctor.agent.changes')}</h4>
              <ul className="space-y-2">
                {state.changes.map((change) => (
                  <ChangeRow
                    key={change.id}
                    change={change}
                    loading={agent.busy?.kind === 'undo' && agent.busy.id === change.id}
                    onUndo={() => void agent.undo(change.id)}
                  />
                ))}
              </ul>
            </section>
          ) : null}
        </div>
        <StreamFollow viewport={viewport} active={running} />
      </div>
      <DialogFooter>
        {running ? (
          <Button variant="outline" loading={agent.busy?.kind === 'cancel'} onClick={() => void agent.cancel()}>
            {t('settings.doctor.agent.actions.cancel')}
          </Button>
        ) : (
          <>
            {onReportProblem ? (
              <Button variant="outline" onClick={onReportProblem}>
                {t('settings.doctor.actions.report_problem')}
              </Button>
            ) : null}
            <Button variant="outline" onClick={onRestart}>
              {t('settings.doctor.agent.actions.restart')}
            </Button>
            <Button variant="ghost" onClick={onDismiss}>
              {t('settings.doctor.agent.actions.dismiss')}
            </Button>
          </>
        )}
      </DialogFooter>
    </>
  )
}

function serviceRunFailureText(t: (key: string) => string, failure: DoctorAgentOwnedRunFailure): string | null {
  if (failure.kind === 'unknown') return null
  if (failure.kind === 'execution_failed') return t('settings.doctor.agent.messages.execution_failed')
  switch (failure.reason) {
    case 'busy':
      return t('settings.doctor.agent.messages.not_started_busy')
    case 'session-invalid':
      return t('settings.doctor.agent.messages.not_started_session_invalid')
  }
}

function RunFailureAlert({ state }: { readonly state: Extract<DoctorAgentState, { status: 'failed' }> }) {
  const { t } = useTranslation()
  const detail = doctorRunFailureDetail(state)
  const serviceText =
    detail.source === 'service' && detail.failure.kind !== 'report_superseded'
      ? serviceRunFailureText(t, detail.failure)
      : null
  return (
    <FailureNotice
      title={
        <>
          {t('settings.doctor.agent.messages.run_failed')} {serviceText ? <span>{serviceText}</span> : null}
        </>
      }
      raw={detail.source === 'external' ? detail.text : undefined}
    />
  )
}

function ProposalFailure({ proposal }: { readonly proposal: DoctorAgentProposal }) {
  const { t } = useTranslation()
  const detail = doctorProposalFailureDetail(proposal)
  if (!detail) return null
  return (
    <FailureNotice
      role="note"
      title={
        detail.source === 'service' && detail.failure.kind === 'report_superseded'
          ? t('settings.doctor.agent.messages.report_superseded')
          : t('settings.doctor.agent.messages.proposal_failed')
      }
      raw={detail.source === 'external' ? detail.text : undefined}
    />
  )
}

// This dialog is often opened from the error detail modal, which cannot stack a second one,
// so the raw cause unfolds in place behind Details.
function FailureNotice({
  title,
  raw,
  role,
  action,
  className
}: {
  readonly title: ReactNode
  readonly raw?: string
  readonly role?: string
  readonly action?: ErrorNoticeAction
  readonly className?: string
}) {
  const [expanded, setExpanded] = useState(false)
  return (
    <div className={className}>
      <ErrorNotice
        variant="inline"
        role={role}
        title={title}
        action={action}
        detail={raw ? <ErrorDetailLink expanded={expanded} onClick={() => setExpanded((open) => !open)} /> : undefined}
      />
      {expanded && raw ? (
        <ScrollArea className="mt-1.5 max-h-48">
          <p className="px-3 font-mono text-[11px] leading-4 [overflow-wrap:anywhere] text-muted-foreground select-text">
            {raw}
          </p>
        </ScrollArea>
      ) : null}
    </div>
  )
}

function ProposalRow({
  proposal,
  disabled,
  loading,
  onApply
}: {
  readonly proposal: DoctorAgentProposal
  readonly disabled: boolean
  readonly loading: boolean
  readonly onApply: () => void
}) {
  const { t } = useTranslation()
  return (
    <li className="flex items-start justify-between gap-3 rounded-lg border border-border p-3 text-xs">
      <div className="min-w-0 space-y-1">
        <div className="font-medium">{proposal.summary}</div>
        <div className="text-muted-foreground">
          <WriteLabel write={proposal.write} />
        </div>
        <ProposalFailure proposal={proposal} />
      </div>
      {proposal.status === 'pending' ? (
        <Button size="sm" variant="outline" disabled={disabled} loading={loading} onClick={onApply}>
          {t('settings.doctor.agent.actions.apply')}
        </Button>
      ) : (
        <span className="shrink-0 text-muted-foreground">{t(PROPOSAL_STATUS_KEYS[proposal.status])}</span>
      )}
    </li>
  )
}

function ChangeRow({
  change,
  loading,
  onUndo
}: {
  readonly change: DoctorAgentChange
  readonly loading: boolean
  readonly onUndo: () => void
}) {
  const { t } = useTranslation()
  return (
    <li className="flex items-start justify-between gap-3 rounded-lg border border-border p-3 text-xs">
      <div className="min-w-0 space-y-1">
        <div className={change.undone ? 'font-medium line-through' : 'font-medium'}>{change.summary}</div>
        <div className="text-muted-foreground">
          <WriteLabel write={change.write} />
        </div>
      </div>
      {change.undoable && !change.undone ? (
        <Button size="sm" variant="outline" loading={loading} onClick={onUndo}>
          <Undo2 className="size-3.5" aria-hidden />
          {t('settings.doctor.agent.actions.undo')}
        </Button>
      ) : change.undone ? (
        <span className="shrink-0 text-muted-foreground">{t('settings.doctor.agent.change_status.undone')}</span>
      ) : null}
    </li>
  )
}

function WriteLabel({ write }: { readonly write: DoctorAgentWrite }) {
  const { t } = useTranslation()
  switch (write.kind) {
    case 'data_api_patch':
      return (
        <code>
          {t('settings.doctor.agent.write.data_api_patch', {
            path: write.path,
            fields: Object.keys(write.body).join(', ')
          })}
        </code>
      )
    case 'preference_set':
      return (
        <code>
          {t('settings.doctor.agent.write.preference_set', { key: write.key, value: JSON.stringify(write.value) })}
        </code>
      )
    case 'doctor_fix':
      return (
        <span>
          {t('settings.doctor.agent.write.doctor_fix', {
            fix: write.request.fixId,
            check: t(doctorCheckTitleKey(write.request.checkId))
          })}
        </span>
      )
  }
}
