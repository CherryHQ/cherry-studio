import { ArrowUpRight, ExternalLink } from 'lucide-react'
import type { FormEvent } from 'react'
import { useCallback, useEffect, useId, useImperativeHandle, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Button, Checkbox, ControlRow, DialogFooter, ScrollArea, Textarea } from '@cherrystudio/ui'
import CopyButton from '@renderer/components/CopyButton'
import { ipcApi } from '@renderer/ipc'
import { loggerService } from '@renderer/services/LoggerService'
import { openExternalWebsite } from '@renderer/services/website'
import type { DiagnosticUploadFailureReason } from '@shared/ipc/schemas/diagnostics'
import type { OutputFor } from '@shared/ipc/types'
import type { AppErrorContext } from '@shared/types/appError'
import type { DiagnosticAiDiagnosis } from '@shared/types/diagnosticAi'
import type { DoctorMessageIncident } from '@shared/types/doctorAgent'
import {
  DIAGNOSTIC_DESCRIPTION_MAX_BYTES,
  DIAGNOSTIC_FEEDBACK_FORM_URL,
  diagnosticDescriptionByteLength
} from '@shared/utils/diagnostics'
import { createFilePathHandle } from '@shared/utils/file'

import { DIAGNOSTIC_STATUS_TRANSLATION_KEYS } from './diagnosticStatusLabels'

const logger = loggerService.withContext('DiagnosticUploadPanel')
type UploadResult = Exclude<OutputFor<'diagnostics.bundle.upload'>, { status: 'busy' }>
type SavedUploadResult = Extract<OutputFor<'diagnostics.bundle.save_upload'>, { status: 'saved' }>
type OperationStatus = 'discarding' | 'idle' | 'saving' | 'submitting'

function discardRetainedUpload(bundleId: string) {
  return ipcApi.request('diagnostics.bundle.discard_upload', { bundleId })
}

interface DiagnosticUploadPanelProps {
  readonly aiDiagnosis?: DiagnosticAiDiagnosis
  readonly incident?: DoctorMessageIncident
  readonly description: string
  readonly errorContext?: AppErrorContext
  readonly onBusyChange?: (busy: boolean) => void
  readonly onClose: () => void
  readonly onDescriptionChange: (description: string) => void
  readonly settingsLayout?: boolean
}

export interface DiagnosticUploadPanelHandle {
  readonly requestClose: () => Promise<boolean>
}

export const DiagnosticUploadPanel = function DiagnosticUploadPanel({
  ref,
  aiDiagnosis,
  incident,
  description,
  errorContext,
  onBusyChange,
  onClose,
  onDescriptionChange,
  settingsLayout
}: DiagnosticUploadPanelProps & { ref?: React.RefObject<DiagnosticUploadPanelHandle | null> }) {
  const { t } = useTranslation()
  const [attachedDiagnosis] = useState(aiDiagnosis)
  const uploadFormId = useId()
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false)
  const [includeIncidentContext, setIncludeIncidentContext] = useState(false)
  const [acknowledged, setAcknowledged] = useState(true)
  const [operationStatus, setOperationStatus] = useState<OperationStatus>('idle')
  const [result, setResult] = useState<UploadResult | null>(null)
  const [savedUpload, setSavedUpload] = useState<SavedUploadResult | null>(null)
  const [retainedBundleId, setRetainedBundleId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const primaryActionRef = useRef<HTMLButtonElement>(null)
  const retainedBundleIdRef = useRef<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      const retainedBundleId = retainedBundleIdRef.current
      if (!retainedBundleId) return
      retainedBundleIdRef.current = null
      void discardRetainedUpload(retainedBundleId).catch((error) =>
        logger.error('Failed to discard retained diagnostic upload on unmount', error as Error)
      )
    }
  }, [])

  useEffect(() => {
    if (result) primaryActionRef.current?.focus()
  }, [result])

  const normalizedDescription = description.trim()
  const descriptionValid =
    normalizedDescription.length > 0 &&
    diagnosticDescriptionByteLength(normalizedDescription) <= DIAGNOSTIC_DESCRIPTION_MAX_BYTES
  const showDescriptionError = hasAttemptedSubmit && !descriptionValid
  const isBusy = operationStatus !== 'idle'
  // A failed-message analysis may quote the conversation, so it follows the chat-history opt-in.
  const sentDiagnosis =
    attachedDiagnosis?.topicId === undefined || includeIncidentContext ? attachedDiagnosis : undefined
  const canAttemptUpload = operationStatus === 'idle' && acknowledged

  useEffect(() => onBusyChange?.(isBusy), [isBusy, onBusyChange])

  useEffect(
    () => () => {
      onBusyChange?.(false)
    },
    [onBusyChange]
  )

  const changeDescription = (nextDescription: string) => {
    onDescriptionChange(nextDescription)
  }

  const requestClose = useCallback(async () => {
    if (isBusy) return false
    if (retainedBundleId) {
      setActionError(null)
      setOperationStatus('discarding')
      try {
        const discardResult = await discardRetainedUpload(retainedBundleId)
        if (discardResult.status === 'busy') {
          setActionError(t('settings.about.diagnostics.errors.busy'))
          return false
        }
        retainedBundleIdRef.current = null
        setRetainedBundleId(null)
      } catch (error) {
        logger.error('Failed to discard retained diagnostic upload', error as Error)
        setActionError(t('settings.about.diagnostics.upload.errors.discard_failed'))
        return false
      } finally {
        if (mountedRef.current) setOperationStatus('idle')
      }
    }
    onClose()
    return true
  }, [isBusy, onClose, retainedBundleId, t])

  useImperativeHandle(ref, () => ({ requestClose }), [requestClose])

  const openManualForm = async () => {
    setActionError(null)
    try {
      await openExternalWebsite(DIAGNOSTIC_FEEDBACK_FORM_URL)
    } catch (error) {
      logger.error('Failed to open the diagnostic feedback form', error as Error)
      setActionError(t('settings.about.diagnostics.upload.errors.open_form_failed'))
    }
  }

  const openReport = async () => {
    if (result?.status !== 'uploaded') return
    setActionError(null)
    try {
      await openExternalWebsite(result.reportUrl)
    } catch (error) {
      logger.error('Failed to open diagnostic status page', error as Error)
      setActionError(t('settings.about.diagnostics.report.open_failed'))
    }
  }

  const revealBundle = async () => {
    if (!savedUpload) return
    setActionError(null)
    try {
      await ipcApi.request('file.show_in_folder', createFilePathHandle(savedUpload.filePath))
    } catch (error) {
      logger.error('Failed to reveal diagnostic upload fallback', error as Error)
      setActionError(t('settings.about.diagnostics.errors.reveal_failed'))
    }
  }

  const acceptSubmissionResult = (uploadResult: OutputFor<'diagnostics.bundle.upload'>) => {
    if (!mountedRef.current) {
      if (uploadResult.status !== 'busy' && uploadResult.status !== 'uploaded') {
        void discardRetainedUpload(uploadResult.bundleId).catch((error) =>
          logger.error('Failed to discard retained diagnostic upload after unmount', error as Error)
        )
      }
      return
    }
    if (uploadResult.status === 'busy') {
      setActionError(t('settings.about.diagnostics.errors.busy'))
      return
    }
    const nextBundleId = uploadResult.status === 'uploaded' ? null : uploadResult.bundleId
    retainedBundleIdRef.current = nextBundleId
    setRetainedBundleId(nextBundleId)
    setResult(uploadResult)
  }

  const uploadBundle = async () => {
    if (!canAttemptUpload || !descriptionValid) return
    setActionError(null)
    setOperationStatus('submitting')
    try {
      const uploadResult = await ipcApi.request('diagnostics.bundle.upload', {
        description: normalizedDescription,
        ...(incident
          ? {
              // The upload schema is strict, so send only the fields it accepts.
              incident: {
                topicId: incident.topicId,
                messageId: incident.messageId,
                ...(incident.traceAttemptId ? { traceAttemptId: incident.traceAttemptId } : {})
              },
              includeIncidentContext
            }
          : {}),
        includeLogs: true,
        includeTraces: !incident,
        range: '24h',
        ...(errorContext ? { errorContext } : {}),
        ...(sentDiagnosis ? { aiDiagnosis: sentDiagnosis } : {})
      })
      acceptSubmissionResult(uploadResult)
    } catch (error) {
      logger.error('Failed to upload diagnostic bundle', error as Error)
      if (mountedRef.current) setActionError(t('settings.about.diagnostics.upload.errors.upload_failed'))
    } finally {
      if (mountedRef.current) setOperationStatus('idle')
    }
  }

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setHasAttemptedSubmit(true)
    if (!descriptionValid || !canAttemptUpload) return
    void uploadBundle()
  }

  const retryUpload = async () => {
    if (!result || result.status === 'uploaded' || isBusy) return
    if (!retainedBundleId) {
      await uploadBundle()
      return
    }
    setActionError(null)
    setOperationStatus('submitting')
    try {
      const retryResult = await ipcApi.request('diagnostics.bundle.retry_upload', { bundleId: retainedBundleId })
      acceptSubmissionResult(retryResult)
    } catch (error) {
      logger.error('Failed to retry diagnostic upload', error as Error)
      if (mountedRef.current) setActionError(t('settings.about.diagnostics.upload.errors.upload_failed'))
    } finally {
      if (mountedRef.current) setOperationStatus('idle')
    }
  }

  const saveUpload = async () => {
    if (!retainedBundleId || savedUpload || isBusy) return
    setActionError(null)
    setOperationStatus('saving')
    try {
      const saveResult = await ipcApi.request('diagnostics.bundle.save_upload', { bundleId: retainedBundleId })
      if (saveResult.status === 'busy') {
        setActionError(t('settings.about.diagnostics.errors.busy'))
      } else if (saveResult.status === 'saved') {
        setSavedUpload(saveResult)
      }
    } catch (error) {
      logger.error('Failed to save retained diagnostic upload', error as Error)
      if (mountedRef.current) setActionError(t('settings.about.diagnostics.upload.errors.save_failed'))
    } finally {
      if (mountedRef.current) setOperationStatus('idle')
    }
  }

  return (
    <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)_auto] gap-0 overflow-hidden">
      <ScrollArea contentProps={{ className: 'px-6 py-2' }} className="min-h-0">
        {sentDiagnosis ? (
          <p className="text-muted-foreground mb-4 text-sm">
            {t('settings.about.diagnostics.report.ai_diagnosis_included')}
          </p>
        ) : null}
        {result ? (
          <UploadResultContent
            result={result}
            settingsLayout={settingsLayout}
            savedUpload={savedUpload}
            onReveal={revealBundle}
            onOpenReport={openReport}
          />
        ) : (
          <form id={uploadFormId} className="space-y-4" onSubmit={handleSubmit}>
            <section className="space-y-2">
              <Textarea.Input
                id="diagnostic-description"
                aria-label={t('settings.about.diagnostics.report.description_label')}
                value={description}
                onValueChange={changeDescription}
                placeholder={t('settings.about.diagnostics.report.description_placeholder')}
                className="min-h-48"
                disabled={isBusy}
                hasError={showDescriptionError}
                aria-describedby={showDescriptionError ? 'diagnostic-description-error' : undefined}
              />
              {showDescriptionError ? (
                <p id="diagnostic-description-error" className="text-error text-xs">
                  {t(
                    normalizedDescription.length === 0
                      ? 'settings.about.diagnostics.report.description_required'
                      : 'settings.about.diagnostics.report.description_too_long'
                  )}
                </p>
              ) : null}
            </section>

            <ControlRow
              className="gap-3"
              htmlFor="diagnostic-acknowledgement"
              control={
                <Checkbox
                  id="diagnostic-acknowledgement"
                  checked={acknowledged}
                  disabled={isBusy}
                  onCheckedChange={(checked) => setAcknowledged(checked === true)}
                />
              }>
              <span>{t('settings.about.diagnostics.report.acknowledgement')}</span>
            </ControlRow>

            {incident ? (
              <ControlRow
                className="gap-3"
                htmlFor="diagnostic-incident-context"
                control={
                  <Checkbox
                    id="diagnostic-incident-context"
                    checked={includeIncidentContext}
                    disabled={isBusy}
                    onCheckedChange={(checked) => setIncludeIncidentContext(checked === true)}
                  />
                }>
                <span>{t('settings.about.diagnostics.report.include_incident_context')}</span>
              </ControlRow>
            ) : null}
          </form>
        )}
      </ScrollArea>

      {actionError ? (
        <p role="alert" className="text-error px-6 text-xs">
          {actionError}
        </p>
      ) : null}
      <DialogFooter className="mt-4 px-6 py-4">
        {isBusy ? (
          <Button variant={operationStatus === 'discarding' ? 'destructive' : 'emphasis'} loading disabled>
            {t(
              operationStatus === 'discarding'
                ? 'common.loading'
                : operationStatus === 'saving'
                  ? 'settings.about.diagnostics.report.saving'
                  : 'settings.about.diagnostics.report.submitting'
            )}
          </Button>
        ) : result ? (
          <>
            <Button
              ref={result.status === 'uploaded' ? primaryActionRef : undefined}
              variant={retainedBundleId && !savedUpload ? 'destructive' : 'outline'}
              onClick={() => void requestClose()}>
              {t(retainedBundleId && !savedUpload ? 'common.delete' : 'settings.about.diagnostics.actions.close')}
            </Button>
            {result.status !== 'uploaded' && retainedBundleId ? (
              <Button variant="outline" onClick={() => void openManualForm()}>
                {t('settings.about.diagnostics.report.open_manual_form')}
              </Button>
            ) : null}
            {result.status !== 'uploaded' && retainedBundleId && !savedUpload ? (
              <Button variant="outline" onClick={() => void saveUpload()}>
                {t('settings.about.diagnostics.report.save_locally')}
              </Button>
            ) : null}
            {result.status !== 'uploaded' ? (
              <Button ref={primaryActionRef} variant="emphasis" onClick={() => void retryUpload()}>
                {t('settings.about.diagnostics.report.retry')}
              </Button>
            ) : null}
          </>
        ) : (
          <>
            <Button variant="outline" onClick={() => void requestClose()}>
              {t('settings.about.diagnostics.actions.cancel')}
            </Button>
            <Button type="submit" form={uploadFormId} variant="emphasis" disabled={!canAttemptUpload}>
              {t('settings.about.diagnostics.upload.actions.consent_upload')}
            </Button>
          </>
        )}
      </DialogFooter>
    </div>
  )
}

function UploadResultContent({
  result,
  settingsLayout,
  savedUpload,
  onReveal,
  onOpenReport
}: {
  readonly result: UploadResult
  readonly settingsLayout?: boolean
  readonly savedUpload: SavedUploadResult | null
  readonly onReveal: () => Promise<void>
  readonly onOpenReport: () => Promise<void>
}) {
  const { t } = useTranslation()
  const FeedbackLinkIcon = settingsLayout ? ArrowUpRight : ExternalLink
  if (result.status === 'uploaded') {
    return (
      <Alert type="success" showIcon role="status" aria-live="polite" aria-atomic="true">
        <div className="space-y-2">
          <p className="font-medium">{t('settings.about.diagnostics.report.success_title')}</p>
          <div className="flex items-center gap-2 text-sm">
            <span className="text-muted-foreground">{t('settings.about.diagnostics.report.feedback_id')}</span>
            <code className="break-all">{result.reportId}</code>
            <CopyButton textToCopy={result.reportId} aria-label={t('settings.about.diagnostics.report.copy_id')} />
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">{t('settings.about.diagnostics.report.status_url')}</span>
            <code className="min-w-0 break-all">{result.reportUrl}</code>
            <CopyButton textToCopy={result.reportUrl} aria-label={t('settings.about.diagnostics.report.copy_url')} />
            <Button variant="link" size="sm" className="h-auto px-0" onClick={() => void onOpenReport()}>
              <FeedbackLinkIcon className="mr-1 size-3.5" aria-hidden />
              {t('settings.about.feedback.history.open')}
            </Button>
          </div>
          <div className="text-sm">
            <span className="text-muted-foreground">{t('settings.about.diagnostics.report.processing_status')}: </span>
            <strong>{t(DIAGNOSTIC_STATUS_TRANSLATION_KEYS[result.processingStatus ?? 'unavailable'])}</strong>
          </div>
          {!result.historySaved ? (
            <p className="text-warning text-xs">{t('settings.about.diagnostics.report.history_save_failed')}</p>
          ) : null}
        </div>
      </Alert>
    )
  }

  const isUnknown = result.status === 'submission_unknown'
  return (
    <div className="space-y-4">
      <Alert
        type="warning"
        showIcon
        message={t(
          isUnknown
            ? 'settings.about.diagnostics.upload.unknown.title'
            : 'settings.about.diagnostics.upload.manual.title'
        )}
        description={
          isUnknown ? t('settings.about.diagnostics.upload.unknown.description') : failureReasonText(t, result.reason)
        }
      />
      {savedUpload ? (
        <section
          aria-label={t('settings.about.diagnostics.report.saved_locally')}
          className="flex items-center justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <p className="text-sm break-all">{savedUpload.fileName}</p>
            <p className="text-muted-foreground text-xs">{t('settings.about.diagnostics.report.saved_locally')}</p>
          </div>
          <Button variant="link" className="h-auto shrink-0 px-0 py-0" onClick={() => void onReveal()}>
            {t('settings.about.diagnostics.report.open_location')}
          </Button>
        </section>
      ) : null}
    </div>
  )
}

function failureReasonText(t: ReturnType<typeof useTranslation>['t'], reason: DiagnosticUploadFailureReason): string {
  const keys: Record<DiagnosticUploadFailureReason, string> = {
    archive_too_large: 'settings.about.diagnostics.report.failure_reasons.archive_too_large',
    authentication_failed: 'settings.about.diagnostics.report.failure_reasons.authentication_failed',
    invalid_archive: 'settings.about.diagnostics.report.failure_reasons.invalid_archive',
    rate_limited: 'settings.about.diagnostics.report.failure_reasons.rate_limited',
    service_unavailable: 'settings.about.diagnostics.report.failure_reasons.service_unavailable',
    submission_rejected: 'settings.about.diagnostics.report.failure_reasons.submission_rejected'
  }
  return t(keys[reason])
}
