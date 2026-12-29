import { AlertTriangle, LoaderCircle } from 'lucide-react'
import { useCallback, useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
  Button,
  Checkbox,
  ControlRow,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  RadioGroup,
  RadioGroupItem,
  ScrollArea
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { WorkspaceEnvironmentErrorCode } from '@shared/ipc/errors/workspaceEnvironment'
import type { OutputFor } from '@shared/ipc/types'
import type { LocalStorageManagedEnvironment } from '@shared/types/localStorage'

import { formatBytes } from './storageDisplay'

const logger = loggerService.withContext('WorkspaceEnvironmentReleaseModal')

interface Props {
  environment: LocalStorageManagedEnvironment
  onClose: () => void
  onCompleted: () => void
}

function PluginMessage({
  pluginId,
  messageKey,
  params
}: {
  readonly pluginId: string
  readonly messageKey: string
  readonly params?: Readonly<Record<string, string | number>>
}) {
  const { t } = usePluginNamespaceTranslation(pluginId)
  return <>{t(messageKey, params)}</>
}

type InspectionState = OutputFor<'agent.workspace.environment.inspect_release'>

export function WorkspaceEnvironmentReleaseModal({ environment: env, onClose, onCompleted }: Props) {
  const { t } = useTranslation()
  const radioId = useId()
  const missing = env.status === 'missing'
  const size = formatBytes(env.sizeBytes, env.sizeCompleteness, t('settings.data.clear_cache.unavailable'))
  const [inspecting, setInspecting] = useState(!missing)
  const [inspectFailed, setInspectFailed] = useState(false)
  const [inspection, setInspection] = useState<InspectionState | null>(null)
  const [mode, setMode] = useState<'delete' | 'keep'>('keep')
  const [optionValues, setOptionValues] = useState<Record<string, boolean>>({})
  const [submitting, setSubmitting] = useState(false)

  const refreshInspection = useCallback(async () => {
    setInspection(null)
    setInspecting(true)
    setInspectFailed(false)
    try {
      const next = await ipcApi.request('agent.workspace.environment.inspect_release', {
        environmentId: env.id
      })
      setInspection(next)
      setOptionValues(Object.fromEntries(next.options.map((opt) => [opt.id, opt.defaultChecked])))
      setMode(env.status === 'safe' && next.available && !next.inUse && next.risks.length === 0 ? 'delete' : 'keep')
    } catch (error) {
      logger.warn('Failed to inspect environment release state', error as Error)
      setInspection(null)
      setInspectFailed(true)
      setMode('keep')
    } finally {
      setInspecting(false)
    }
  }, [env])

  useEffect(() => {
    if (!missing) void refreshInspection()
  }, [missing, refreshInspection])

  const risks = inspection?.risks ?? []
  const canDelete = Boolean(inspection?.available && !inspection.inUse)
  const isDelete = !missing && mode === 'delete' && canDelete
  const handleClose = () => {
    if (!submitting) onClose()
  }
  const confirmDisabled = submitting || inspecting || Boolean(inspection?.inUse)
  const handleConfirm = async () => {
    if (confirmDisabled) return
    setSubmitting(true)
    try {
      const force = isDelete && risks.length > 0
      await ipcApi.request('agent.workspace.environment.release', {
        environmentId: env.id,
        keepFiles: !isDelete,
        force,
        options: isDelete ? optionValues : {},
        ...(force ? { confirmedRisks: risks } : {})
      })
      toast.success(
        t(
          missing
            ? 'settings.data.local_storage.toast.record_cleaned'
            : isDelete
              ? 'settings.data.local_storage.toast.environment_released'
              : 'settings.data.local_storage.toast.environment_untracked',
          { name: env.label ?? env.name }
        )
      )
      onClose()
      onCompleted()
    } catch (error) {
      const code = (error as { code?: string })?.code
      if (code === WorkspaceEnvironmentErrorCode.IN_USE) {
        toast.warning(t('settings.data.local_storage.toast.target_in_use'))
      } else if (code === WorkspaceEnvironmentErrorCode.RELEASE_RISKS) {
        toast.warning(t('settings.data.local_storage.toast.risks_changed'))
      } else if (code === WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND) {
        toast.warning(t('settings.data.local_storage.modal.plugin_unavailable'))
      } else {
        logger.error('Failed to release workspace environment', error as Error)
        toast.error(t('settings.data.local_storage.toast.action_failed'))
      }
      if (!missing) await refreshInspection()
      else onClose()
      onCompleted()
    } finally {
      setSubmitting(false)
    }
  }

  const renderBody = () => {
    if (missing) {
      return (
        <div className="space-y-3 text-xs">
          <div className="space-y-1 rounded-lg border border-border-subtle bg-muted/30 px-3.5 py-3">
            <div className="break-all font-mono text-xs text-foreground">{env.path}</div>
            <p className="pt-1 leading-5 text-muted-foreground">
              {t('settings.data.local_storage.modal.missing_notice')}
            </p>
          </div>
        </div>
      )
    }

    return (
      <div className="space-y-3 text-xs">
        <div className="space-y-1 rounded-lg border border-border-subtle bg-muted/30 px-3.5 py-3">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-mono text-[13px] font-medium text-foreground">{env.label ?? env.name}</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">{size}</span>
          </div>
          <div className="break-all font-mono text-xs text-muted-foreground">{env.path}</div>
        </div>

        {inspecting && (
          <div className="flex items-center gap-2 text-muted-foreground">
            <LoaderCircle className="size-3.5 animate-spin" />
            <span>{t('settings.data.local_storage.modal.inspecting')}</span>
          </div>
        )}

        {!inspecting && inspectFailed && (
          <Alert
            type="warning"
            showIcon
            className="shadow-none"
            description={t('settings.data.local_storage.modal.inspect_failed')}
          />
        )}

        {inspectFailed && (
          <Button variant="outline" size="sm" onClick={() => void refreshInspection()}>
            {t('common.retry')}
          </Button>
        )}
        {!inspecting && inspection?.inUse && (
          <Alert
            type="warning"
            showIcon
            className="shadow-none"
            description={t('settings.data.local_storage.modal.in_use')}
          />
        )}

        {!inspecting && !inspectFailed && inspection && !inspection.available && (
          <Alert
            type="warning"
            showIcon
            className="shadow-none"
            description={t('settings.data.local_storage.modal.plugin_unavailable')}
          />
        )}

        {inspection && risks.length > 0 && (
          <Alert
            type="warning"
            showIcon
            icon={<AlertTriangle className="size-4" />}
            className="shadow-none"
            message={t('settings.data.local_storage.modal.risks_heading')}
            description={
              <ul className="mt-1 list-disc space-y-0.5 pl-4">
                {risks.map((risk, index) => (
                  <li key={`${risk.messageKey}-${index}`}>
                    <PluginMessage pluginId={inspection.pluginId} messageKey={risk.messageKey} params={risk.params} />
                  </li>
                ))}
              </ul>
            }
          />
        )}

        {inspection && !inspecting && (
          <RadioGroup
            disabled={submitting || inspection.inUse}
            value={isDelete ? 'delete' : 'keep'}
            onValueChange={(val) => setMode(val === 'delete' ? 'delete' : 'keep')}
            className="gap-2">
            <ControlRow
              htmlFor={`${radioId}-delete`}
              className={`rounded-lg border p-3.5 transition-colors ${
                !canDelete
                  ? 'cursor-not-allowed border-border-subtle opacity-50'
                  : isDelete
                    ? 'border-border-selected bg-accent/35'
                    : 'border-border-subtle hover:bg-accent/20'
              }`}
              control={<RadioGroupItem id={`${radioId}-delete`} value="delete" disabled={!canDelete} />}>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="text-[13px] font-medium text-foreground">
                  {t('settings.data.local_storage.modal.option_delete', { size })}
                </div>
                <p className="text-xs leading-5 text-muted-foreground">
                  {t(
                    risks.length > 0
                      ? 'settings.data.local_storage.modal.option_delete_risky_desc'
                      : 'settings.data.local_storage.modal.option_delete_desc'
                  )}
                </p>
                {isDelete && (
                  <p className="text-destructive">{t('settings.data.local_storage.modal.ignored_warning')}</p>
                )}
              </div>
            </ControlRow>

            <ControlRow
              htmlFor={`${radioId}-keep`}
              className={`rounded-lg border p-3.5 transition-colors ${
                !isDelete ? 'border-border-selected bg-accent/35' : 'border-border-subtle hover:bg-accent/20'
              }`}
              control={<RadioGroupItem id={`${radioId}-keep`} value="keep" />}>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="text-[13px] font-medium text-foreground">
                  {t('settings.data.local_storage.modal.option_keep')}
                </div>
                <p className="text-xs leading-5 text-muted-foreground">
                  {t('settings.data.local_storage.modal.option_keep_desc')}
                </p>
              </div>
            </ControlRow>
          </RadioGroup>
        )}
        {isDelete && inspection && inspection.options.length > 0 && (
          <div className="space-y-2 pl-3.5">
            {inspection.options.map((option) => (
              <div key={option.id} className="flex items-center gap-2">
                <Checkbox
                  id={`${radioId}-opt-${option.id}`}
                  checked={optionValues[option.id] ?? false}
                  disabled={submitting}
                  onCheckedChange={(checked) => setOptionValues((prev) => ({ ...prev, [option.id]: checked === true }))}
                />
                <Label htmlFor={`${radioId}-opt-${option.id}`} className="text-xs font-normal text-foreground">
                  <PluginMessage pluginId={inspection.pluginId} messageKey={option.labelKey} />
                </Label>
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  const renderConfirmLabel = () => {
    if (missing) return t('settings.data.local_storage.modal.confirm_missing')
    if (mode === 'keep' || !inspection?.available) return t('settings.data.local_storage.modal.confirm_keep')
    if ((inspection?.risks.length ?? 0) > 0) return t('settings.data.local_storage.modal.confirm_force_delete')
    return t('settings.data.local_storage.modal.confirm_delete')
  }
  return (
    <Dialog open onOpenChange={(next) => !next && handleClose()}>
      <DialogContent size="lg" className="max-h-[90vh] gap-4">
        <DialogHeader>
          <DialogTitle>
            {t(
              missing
                ? 'settings.data.local_storage.modal.missing_title'
                : 'settings.data.local_storage.modal.release_title'
            )}
          </DialogTitle>
          <DialogDescription className="truncate font-mono text-xs">
            {[env.workspaceName, env.label ?? env.name].filter(Boolean).join(' · ')}
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="-mx-1 min-h-0" contentProps={{ className: 'p-1' }}>
          {renderBody()}
        </ScrollArea>

        <DialogFooter>
          <Button type="button" variant="outline" className="h-8" disabled={submitting} onClick={handleClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant={isDelete ? 'destructive' : 'default'}
            className="h-8"
            disabled={confirmDisabled}
            loading={submitting}
            onClick={() => void handleConfirm()}>
            {renderConfirmLabel()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
