import { useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import type { WorkspaceEnvironmentReleaseRisk } from '@cherrystudio/protocol/domain/agent-session'
import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { formatErrorMessage } from '@renderer/utils/error'
import type { WorkspaceEnvironmentCleanupFailedEvent } from '@shared/ipc/schemas/agent'

const logger = loggerService.withContext('useWorkspaceEnvironmentCleanupNotification')

function CleanupFailedDescription({ event }: { readonly event: WorkspaceEnvironmentCleanupFailedEvent }) {
  const { t } = useTranslation()
  const { t: tPlugin } = usePluginNamespaceTranslation(event.pluginId)

  let reasonText: string
  if (event.reason === 'risks' && event.risks && event.risks.length > 0) {
    reasonText = event.risks.map((risk) => tPlugin(risk.messageKey, risk.params)).join(' · ')
  } else if (event.reason === 'timeout') {
    reasonText = t('workspace_environment.cleanup.timeout')
  } else {
    reasonText = event.errorMessage?.trim() || t('workspace_environment.cleanup.unknown_error')
  }

  return (
    <div className="space-y-0.5">
      <div>{reasonText}</div>
      <div className="font-mono break-all opacity-80">{event.path}</div>
    </div>
  )
}

function extractReleaseRisks(error: unknown): WorkspaceEnvironmentReleaseRisk[] | null {
  const risks = (error as { data?: { risks?: unknown } } | null)?.data?.risks
  if (!Array.isArray(risks) || risks.length === 0) return null
  return risks.filter(
    (entry): entry is WorkspaceEnvironmentReleaseRisk =>
      Boolean(entry) && typeof entry === 'object' && typeof (entry as { messageKey?: unknown }).messageKey === 'string'
  )
}

/**
 * Surfaces background workspace-environment cleanup failures (uncommitted/unpushed
 * work, timeout, or VCS errors) with a "Delete anyway" action that revalidates
 * displayed risks before forcing removal.
 *
 * Main delivers each event to at most one window (the originating Main/SubWindow if
 * open, otherwise Main), so mounting in both MainWindowRuntime and SubWindowRuntime
 * shows the notice in the active window without duplication.
 */
export function useWorkspaceEnvironmentCleanupNotification(): void {
  const { t } = useTranslation()
  const inFlightRef = useRef(new Set<string>())

  const showFailureToast = useCallback(
    (event: WorkspaceEnvironmentCleanupFailedEvent) => {
      const key = `workspace-env-cleanup:${event.environmentId}`

      toast.warning({
        key,
        title: t('workspace_environment.cleanup.failed_title', { name: event.name }),
        description: <CleanupFailedDescription event={event} />,
        timeout: 0,
        data: { suppressDetail: true },
        action: {
          label: t('workspace_environment.cleanup.delete_anyway'),
          onClick: async () => {
            if (inFlightRef.current.has(event.environmentId)) return
            inFlightRef.current.add(event.environmentId)
            toast.loading({
              key,
              title: t('workspace_environment.cleanup.deleting', { name: event.name })
            })
            try {
              const isRiskPrompt = event.reason === 'risks'
              await ipcApi.request('agent.workspace.environment.release', {
                environmentId: event.environmentId,
                keepFiles: false,
                force: true,
                options: {},
                confirmedRisks: isRiskPrompt ? [...(event.risks ?? [])] : [],
                ...(isRiskPrompt ? {} : { allowUninspectedForce: true })
              })
              toast.success({
                key,
                title: t('workspace_environment.cleanup.deleted', { name: event.name })
              })
            } catch (error) {
              const code = (error as { code?: string } | null)?.code
              if (code === 'WORKSPACE_ENVIRONMENT_IN_USE') {
                toast.warning({
                  key,
                  title: t('conversation.delete_permanently.derived_workspace.in_use'),
                  data: { suppressDetail: true }
                })
                return
              }
              if (code === 'WORKSPACE_ENVIRONMENT_RELEASE_RISKS') {
                const updatedRisks = extractReleaseRisks(error)
                if (updatedRisks && updatedRisks.length > 0) {
                  showFailureToast({
                    ...event,
                    reason: 'risks',
                    risks: updatedRisks,
                    errorMessage: undefined
                  })
                  return
                }
              }
              if (code === 'WORKSPACE_ENVIRONMENT_INSPECT_FAILED') {
                const timedOut = (error as { data?: { timedOut?: unknown } } | null)?.data?.timedOut === true
                showFailureToast({
                  ...event,
                  reason: timedOut ? 'timeout' : 'error',
                  risks: undefined,
                  errorMessage: timedOut ? undefined : formatErrorMessage(error)
                })
                return
              }
              logger.error('Failed to force-delete workspace environment', error as Error, {
                environmentId: event.environmentId,
                path: event.path
              })
              toast.error({
                key,
                title: t('workspace_environment.cleanup.force_delete_failed', { name: event.name }),
                description: formatErrorMessage(error),
                cause: error
              })
            } finally {
              inFlightRef.current.delete(event.environmentId)
            }
          }
        }
      })
    },
    [t]
  )

  useIpcOn('agent.workspace.environment.cleanup_failed', showFailureToast)
}
