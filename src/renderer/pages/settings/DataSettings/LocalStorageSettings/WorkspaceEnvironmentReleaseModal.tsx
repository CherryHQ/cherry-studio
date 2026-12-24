import { AlertTriangle, LoaderCircle } from 'lucide-react'
import type React from 'react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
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
  RadioGroupItem
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { formatFileSize } from '@renderer/utils/file'
import { localStorageErrorCodes } from '@shared/ipc/errors/localStorage'
import { WorkspaceEnvironmentErrorCode } from '@shared/ipc/errors/workspaceEnvironment'
import type { OutputFor } from '@shared/ipc/types'
import type {
  LocalStorageClonedRepo,
  LocalStorageManagedEnvironment,
  LocalStorageOrphanDirectory
} from '@shared/types/localStorage'

const logger = loggerService.withContext('WorkspaceEnvironmentReleaseModal')

export type LocalStorageReleaseTarget =
  | { readonly kind: 'managed'; readonly environment: LocalStorageManagedEnvironment }
  | { readonly kind: 'missing'; readonly environment: LocalStorageManagedEnvironment }
  | { readonly kind: 'orphan'; readonly directory: LocalStorageOrphanDirectory }
  | { readonly kind: 'repo'; readonly repo: LocalStorageClonedRepo }

interface Props {
  readonly target: LocalStorageReleaseTarget | null
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onCompleted: () => void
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

export const WorkspaceEnvironmentReleaseModal: React.FC<Props> = ({ target, open, onOpenChange, onCompleted }) => {
  const { t } = useTranslation()
  const radioId = useId()
  const reqIdRef = useRef(0)
  const [inspecting, setInspecting] = useState(false)
  const [inspectFailed, setInspectFailed] = useState(false)
  const [inspection, setInspection] = useState<InspectionState | null>(null)
  const [mode, setMode] = useState<'delete' | 'keep'>('delete')
  const [optionValues, setOptionValues] = useState<Record<string, boolean>>({})
  const [submitting, setSubmitting] = useState(false)

  const refreshInspection = useCallback(async (env: LocalStorageManagedEnvironment) => {
    const reqId = ++reqIdRef.current
    setInspection(null)
    setInspecting(true)
    setInspectFailed(false)
    try {
      const next = await ipcApi.request('agent.workspace.environment.inspect_release', {
        environmentId: env.id
      })
      if (reqId !== reqIdRef.current) return
      setInspection(next)
      setOptionValues(Object.fromEntries(next.options.map((opt) => [opt.id, opt.defaultChecked])))
      setMode(next.available && !next.inUse ? 'delete' : 'keep')
    } catch (error) {
      if (reqId !== reqIdRef.current) return
      logger.warn('Failed to inspect environment release state', error as Error)
      setInspection(null)
      setInspectFailed(true)
      setMode('keep')
    } finally {
      if (reqId === reqIdRef.current) {
        setInspecting(false)
      }
    }
  }, [])

  useEffect(() => {
    if (!open || !target) {
      reqIdRef.current += 1
      return
    }
    setSubmitting(false)
    setInspectFailed(false)
    if (target.kind === 'managed') {
      void refreshInspection(target.environment)
    } else {
      reqIdRef.current += 1
      setInspection(null)
      setInspecting(false)
      setOptionValues({})
      setMode(target.kind === 'missing' ? 'keep' : 'delete')
    }
  }, [open, target, refreshInspection])

  if (!target) return null

  const handleClose = () => {
    if (!submitting) onOpenChange(false)
  }

  const handleConfirm = async () => {
    if (submitting) return
    setSubmitting(true)
    try {
      if (target.kind === 'orphan') {
        await ipcApi.request('app.local_storage.remove_orphan_directory', {
          path: target.directory.path,
          pluginId: target.directory.pluginId
        })
        toast.success(t('settings.data.local_storage.toast.orphan_removed', { name: target.directory.name }))
      } else if (target.kind === 'repo') {
        await ipcApi.request('app.local_storage.remove_cloned_repo', {
          path: target.repo.path,
          pluginId: target.repo.pluginId
        })
        toast.success(t('settings.data.local_storage.toast.repo_removed', { name: target.repo.name }))
      } else if (target.kind === 'missing') {
        // Always record-only so a directory restored after the snapshot can never be physically deleted.
        await ipcApi.request('agent.workspace.environment.release', {
          environmentId: target.environment.id,
          keepFiles: true,
          force: false,
          options: {}
        })
        toast.success(
          t('settings.data.local_storage.toast.record_cleaned', {
            name: target.environment.branch ?? target.environment.name
          })
        )
      } else {
        const env = target.environment
        const keepFiles = mode === 'keep' || !inspection?.available
        const risks = inspection?.risks ?? []
        const force = !keepFiles && risks.length > 0
        await ipcApi.request('agent.workspace.environment.release', {
          environmentId: env.id,
          keepFiles,
          force,
          options: keepFiles ? {} : optionValues,
          ...(force ? { confirmedRisks: risks } : {})
        })
        toast.success(
          t(
            keepFiles
              ? 'settings.data.local_storage.toast.environment_untracked'
              : 'settings.data.local_storage.toast.environment_released',
            { name: env.branch ?? env.name }
          )
        )
      }
      onOpenChange(false)
      onCompleted()
    } catch (error) {
      const code = (error as { code?: string })?.code
      if (target.kind === 'managed' && code === WorkspaceEnvironmentErrorCode.RELEASE_RISKS) {
        toast.warning(t('settings.data.local_storage.toast.risks_changed'))
        await refreshInspection(target.environment)
      } else if (target.kind === 'managed' && code === WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND) {
        toast.warning(t('settings.data.local_storage.modal.plugin_unavailable'))
        await refreshInspection(target.environment)
        onCompleted()
      } else if (code === localStorageErrorCodes.TARGET_NOT_FOUND) {
        toast.warning(t('settings.data.local_storage.toast.target_not_found'))
        onOpenChange(false)
        onCompleted()
      } else if (code === localStorageErrorCodes.TARGET_IN_USE || code === WorkspaceEnvironmentErrorCode.IN_USE) {
        toast.warning(t('settings.data.local_storage.toast.target_in_use'))
        if (target.kind === 'managed') {
          await refreshInspection(target.environment)
        }
        onCompleted()
      } else if (code === localStorageErrorCodes.UNSAFE_TARGET) {
        toast.error(t('settings.data.local_storage.toast.unsafe_target'))
      } else {
        logger.error('Failed to release local storage target', error as Error)
        toast.error(t('settings.data.local_storage.toast.action_failed'))
      }
    } finally {
      setSubmitting(false)
    }
  }

  const sizeLabel = (bytes: number | null) =>
    bytes === null ? t('settings.data.clear_cache.unavailable') : formatFileSize(bytes)

  const renderTitle = () => {
    if (target.kind === 'repo') return t('settings.data.local_storage.modal.repo_title')
    if (target.kind === 'orphan') return t('settings.data.local_storage.modal.orphan_title')
    if (target.kind === 'missing') return t('settings.data.local_storage.modal.missing_title')
    return t('settings.data.local_storage.modal.release_title')
  }

  const renderDescription = () => {
    if (target.kind === 'repo') return target.repo.displayPath
    if (target.kind === 'orphan') return t('settings.data.local_storage.modal.orphan_subtitle')
    const env = target.environment
    return env.workspaceName ? `${env.workspaceName} · ${env.branch ?? env.name}` : (env.branch ?? env.name)
  }

  const renderBody = () => {
    if (target.kind === 'repo') {
      return (
        <div className="space-y-3 text-xs">
          <div className="space-y-1 rounded-lg border border-border-subtle bg-muted/30 px-3.5 py-3">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-[13px] font-medium text-foreground">{target.repo.name}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">{sizeLabel(target.repo.sizeBytes)}</span>
            </div>
            <div className="break-all font-mono text-xs text-muted-foreground">{target.repo.path}</div>
          </div>
          <p className="leading-5 text-muted-foreground">{t('settings.data.local_storage.modal.repo_notice')}</p>
        </div>
      )
    }

    if (target.kind === 'orphan') {
      return (
        <div className="space-y-3 text-xs">
          <Alert
            type="warning"
            showIcon
            className="shadow-none"
            description={t('settings.data.local_storage.modal.orphan_warning')}
          />
          <div className="space-y-1 rounded-lg border border-border-subtle bg-muted/30 px-3.5 py-3">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-mono text-[13px] font-medium text-foreground">
                {target.directory.name}
              </span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {sizeLabel(target.directory.sizeBytes)}
              </span>
            </div>
            <div className="break-all font-mono text-xs text-muted-foreground">{target.directory.path}</div>
          </div>
        </div>
      )
    }

    if (target.kind === 'missing') {
      return (
        <div className="space-y-3 text-xs">
          <div className="space-y-1 rounded-lg border border-border-subtle bg-muted/30 px-3.5 py-3">
            <div className="break-all font-mono text-xs text-foreground">{target.environment.path}</div>
            <p className="pt-1 leading-5 text-muted-foreground">
              {t('settings.data.local_storage.modal.missing_notice')}
            </p>
          </div>
        </div>
      )
    }

    const env = target.environment
    const risks = inspection?.risks ?? []
    const canDelete = Boolean(inspection?.available && !inspection.inUse)
    const isDelete = mode === 'delete' && canDelete

    return (
      <div className="space-y-3 text-xs">
        <div className="space-y-1 rounded-lg border border-border-subtle bg-muted/30 px-3.5 py-3">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-mono text-[13px] font-medium text-foreground">{env.branch ?? env.name}</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">{sizeLabel(env.sizeBytes)}</span>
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

        {!inspecting && isDelete && risks.length > 0 && (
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
                    <PluginMessage pluginId={inspection!.pluginId} messageKey={risk.messageKey} params={risk.params} />
                  </li>
                ))}
              </ul>
            }
          />
        )}

        {!inspecting && (
          <RadioGroup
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
                  {t('settings.data.local_storage.modal.option_delete', { size: sizeLabel(env.sizeBytes) })}
                </div>
                <p className="text-xs leading-5 text-muted-foreground">
                  {t(
                    risks.length > 0
                      ? 'settings.data.local_storage.modal.option_delete_risky_desc'
                      : 'settings.data.local_storage.modal.option_delete_desc'
                  )}
                </p>
                {isDelete && inspection && inspection.options.length > 0 && (
                  <div className="space-y-2 pt-2">
                    {inspection.options.map((option) => (
                      <div key={option.id} className="flex items-center gap-2">
                        <Checkbox
                          id={`${radioId}-opt-${option.id}`}
                          checked={optionValues[option.id] ?? false}
                          disabled={submitting}
                          onCheckedChange={(checked) =>
                            setOptionValues((prev) => ({ ...prev, [option.id]: checked === true }))
                          }
                        />
                        <Label htmlFor={`${radioId}-opt-${option.id}`} className="text-xs font-normal text-foreground">
                          <PluginMessage pluginId={inspection.pluginId} messageKey={option.labelKey} />
                        </Label>
                      </div>
                    ))}
                  </div>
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
      </div>
    )
  }

  const renderConfirmLabel = () => {
    if (target.kind === 'repo') return t('settings.data.local_storage.modal.confirm_repo')
    if (target.kind === 'orphan') return t('settings.data.local_storage.modal.confirm_orphan')
    if (target.kind === 'missing') return t('settings.data.local_storage.modal.confirm_missing')
    if (mode === 'keep' || !inspection?.available) return t('settings.data.local_storage.modal.confirm_keep')
    if ((inspection?.risks.length ?? 0) > 0) return t('settings.data.local_storage.modal.confirm_force_delete')
    return t('settings.data.local_storage.modal.confirm_delete')
  }

  const isDestructive =
    target.kind === 'repo' ||
    target.kind === 'orphan' ||
    (target.kind === 'managed' && mode === 'delete' && Boolean(inspection?.available))

  const confirmDisabled =
    submitting ||
    ((target.kind === 'managed' || target.kind === 'missing') && inspecting) ||
    (target.kind === 'managed' && Boolean(inspection?.inUse))

  return (
    <Dialog open={open} onOpenChange={(next) => !next && handleClose()}>
      <DialogContent size="lg" className="gap-4">
        <DialogHeader>
          <DialogTitle>{renderTitle()}</DialogTitle>
          <DialogDescription className="truncate font-mono text-xs">{renderDescription()}</DialogDescription>
        </DialogHeader>

        {renderBody()}

        <DialogFooter>
          <Button type="button" variant="outline" className="h-8" disabled={submitting} onClick={handleClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant={isDestructive ? 'destructive' : 'default'}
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
