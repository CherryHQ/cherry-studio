import { ArrowLeft, History } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { DiagnosticHistoryDialog } from '@renderer/components/feedback/DiagnosticHistoryDialog'
import {
  DiagnosticUploadPanel,
  type DiagnosticUploadPanelHandle
} from '@renderer/components/feedback/DiagnosticUploadPanel'
import { useDoctorController } from '@renderer/hooks/doctor'
import { captureDiagnosticAiDiagnosis } from '@renderer/services/diagnosticAiSnapshot'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { POPUP_EXIT_MS, type PopupInjectedProps } from '@renderer/services/popup'
import type { AppErrorContext } from '@shared/types/appError'
import type { DiagnosticAiDiagnosis } from '@shared/types/diagnosticAi'
import type { DoctorNavigateTarget, DoctorRunTier } from '@shared/types/doctor'
import type { DoctorMessageIncident } from '@shared/types/doctorAgent'
import type { DoctorPanel } from '@shared/utils/doctor'

import { DoctorChecksPanel } from './DoctorChecksPanel'

const DiagnosticBundlePanel = lazy(() => import('@renderer/components/feedback/DiagnosticBundlePanel'))
const PANEL_DESCRIPTION_KEYS = {
  checks: 'settings.doctor.panel_descriptions.checks',
  export: 'settings.doctor.panel_descriptions.export',
  report: 'settings.doctor.panel_descriptions.report'
} as const satisfies Record<DoctorPanel, string>
const PANEL_TITLE_KEYS = {
  checks: 'settings.doctor.title',
  export: 'settings.doctor.panels.export',
  report: 'settings.doctor.panels.report'
} as const satisfies Record<DoctorPanel, string>

export interface DoctorDialogParams {
  readonly initialPanel: DoctorPanel
  readonly initialDescription?: string
  readonly incident?: DoctorMessageIncident
  readonly initialRunTier?: DoctorRunTier
  /** The same fault snapshot the error detail was opened with. Report and export carry it through. */
  readonly errorContext?: AppErrorContext
  /** Frozen AI snapshot from the error detail. A contextual report does not replace a missing one with the global analysis. */
  readonly aiDiagnosis?: DiagnosticAiDiagnosis
  readonly settingsLayout?: boolean
}

type DoctorDialogProps = DoctorDialogParams & PopupInjectedProps<Record<string, never>>

export function DoctorDialog({
  aiDiagnosis,
  errorContext,
  incident,
  initialDescription,
  initialPanel,
  initialRunTier,
  settingsLayout,
  open,
  resolve
}: DoctorDialogProps) {
  const { t } = useTranslation()
  const reportPanelRef = useRef<DiagnosticUploadPanelHandle>(null)
  const panelHeadingRef = useRef<HTMLDivElement>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const canReturnToChecks = initialPanel === 'checks'
  // A supplied snapshot wins. Global capture is only for the checks flow, and only when it has no fault.
  const panelDiagnosis =
    aiDiagnosis ??
    (initialPanel === 'checks' && errorContext === undefined
      ? captureDiagnosticAiDiagnosis({ scope: 'global' })
      : undefined)

  const finishHandoff = useCallback(
    async (action: () => void) => {
      if (reportPanelRef.current) {
        const canClose = await reportPanelRef.current.requestClose()
        if (!canClose) return
      }
      resolve({})
      window.setTimeout(action, POPUP_EXIT_MS)
    },
    [resolve]
  )

  const navigate = useCallback(
    (target: DoctorNavigateTarget) => void finishHandoff(() => openRoute(target)),
    [finishHandoff]
  )
  const controller = useDoctorController({
    subject: { kind: 'global' },
    initialDescription,
    initialPanel,
    initialRunTier,
    onNavigate: navigate
  })
  const { setPanelInteraction } = controller
  const isExportPanel = controller.session.activePanel === 'export'

  const close = useCallback(async () => {
    if (controller.isCloseBlocked) return
    if (reportPanelRef.current) {
      const canClose = await reportPanelRef.current.requestClose()
      if (!canClose) return
    }
    resolve({})
  }, [controller.isCloseBlocked, resolve])

  const returnToChecks = useCallback(async () => {
    if (!controller.canChangePanel) return
    if (controller.session.activePanel === 'report' && reportPanelRef.current) {
      const canClose = await reportPanelRef.current.requestClose()
      if (canClose) controller.setPanel('checks')
      return
    }
    controller.setPanel('checks')
  }, [controller])

  const setBundleBusy = useCallback(
    (busy: boolean) => setPanelInteraction('bundle-operation', busy),
    [setPanelInteraction]
  )
  const setReportBusy = useCallback(
    (busy: boolean) => setPanelInteraction('report-operation', busy),
    [setPanelInteraction]
  )
  const finishSecondaryPanel = useCallback(() => {
    if (canReturnToChecks) {
      controller.setPanel('checks')
      return
    }
    resolve({})
  }, [canReturnToChecks, controller, resolve])

  const panelTitle = t(PANEL_TITLE_KEYS[controller.session.activePanel])
  const panelDescription = t(PANEL_DESCRIPTION_KEYS[controller.session.activePanel])

  useEffect(() => {
    panelHeadingRef.current?.focus()
  }, [controller.session.activePanel])

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && void close()}>
      <DialogContent
        {...(!isExportPanel ? { 'aria-describedby': undefined } : {})}
        size="xl"
        closeLabel={t('common.close')}
        closeOnOverlayClick={!controller.isCloseBlocked}
        showCloseButton={!controller.isCloseBlocked}
        className="grid max-h-[calc(100vh-100px)] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0"
        onEscapeKeyDown={(event) => {
          if (controller.isCloseBlocked) event.preventDefault()
        }}>
        <DialogHeader
          className={cn('flex-row items-start gap-2 pt-5 pr-12 pb-4 pl-5', isExportPanel && 'border-b border-border')}>
          {controller.session.activePanel !== 'checks' && canReturnToChecks ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('settings.doctor.actions.back_to_checks')}
              disabled={!controller.canChangePanel}
              onClick={() => void returnToChecks()}>
              <ArrowLeft className="size-4" aria-hidden />
            </Button>
          ) : null}
          <div ref={panelHeadingRef} tabIndex={-1} className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center gap-1">
              <DialogTitle>{panelTitle}</DialogTitle>
              {controller.session.activePanel === 'report' ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('settings.about.feedback.history.title')}
                  title={t('settings.about.feedback.history.title')}
                  onClick={() => setHistoryOpen(true)}>
                  <History className="size-4 text-muted-foreground!" aria-hidden />
                </Button>
              ) : null}
            </div>
            {isExportPanel ? <DialogDescription>{panelDescription}</DialogDescription> : null}
          </div>
        </DialogHeader>

        <div hidden={controller.session.activePanel !== 'checks'} className="contents">
          <DoctorChecksPanel controller={controller} />
        </div>

        {controller.session.activePanel === 'export' ? (
          <Suspense fallback={<PanelLoading />}>
            <DiagnosticBundlePanel
              aiDiagnosis={panelDiagnosis}
              appVersion={controller.viewModel.report?.basics.version ?? ''}
              errorContext={errorContext}
              onBusyChange={setBundleBusy}
              onClose={finishSecondaryPanel}
            />
          </Suspense>
        ) : null}

        {controller.session.activePanel === 'report' ? (
          <DiagnosticUploadPanel
            ref={reportPanelRef}
            aiDiagnosis={panelDiagnosis}
            incident={incident}
            settingsLayout={settingsLayout}
            description={controller.session.descriptionDraft}
            errorContext={errorContext}
            onBusyChange={setReportBusy}
            onDescriptionChange={controller.setDescription}
            onClose={finishSecondaryPanel}
          />
        ) : null}
      </DialogContent>
      <DiagnosticHistoryDialog open={historyOpen} onOpenChange={setHistoryOpen} />
    </Dialog>
  )
}

function PanelLoading() {
  const { t } = useTranslation()
  return (
    <div className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center text-sm" role="status">
      {t('common.loading')}
    </div>
  )
}
