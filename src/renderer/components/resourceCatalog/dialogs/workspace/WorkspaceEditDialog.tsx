import { Check, Copy, Folder, FolderOpen } from 'lucide-react'
import { type FormEvent, type KeyboardEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'
import { agentWorkspaceSettingsSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FieldError,
  Input,
  Label,
  Tooltip
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { FinderIcon } from '@renderer/components/icons/SvgIcon'
import { getFileManagerName } from '@renderer/components/OpenTarget'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { WorkspaceIconPicker } from '@renderer/components/resourceCatalog/WorkspaceIconPicker'
import { ipcApi } from '@renderer/ipc'
import { uiPluginRegistry, useUiPluginRegistrySnapshot } from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { isMac } from '@renderer/utils/platform'
import { parseWorkspaceIcon, type UpdateAgentWorkspaceDto } from '@shared/data/api/schemas/agentWorkspaces'

import { useWorkspaceProject, WorkspaceProjectSettings } from './WorkspaceProjectSettings'

const logger = loggerService.withContext('WorkspaceEditDialog')
const COPY_FEEDBACK_DURATION_MS = 1800

export interface WorkspaceEditDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly initialName: string
  readonly initialIcon: string | null
  readonly workspaceId?: string
  readonly workspacePath: string
  readonly onSubmit: (patch: UpdateAgentWorkspaceDto) => boolean | void | Promise<boolean | void>
  readonly onOpenPath?: (workspacePath: string) => void | Promise<void>
}

function normalizeWorkspaceIcon(rawIcon: string | null | undefined): string | null {
  const trimmed = rawIcon?.trim()
  return trimmed && parseWorkspaceIcon(trimmed) ? trimmed : null
}

/** Dialog for updating a project's icon, display name, and inspecting its local path. */
export function WorkspaceEditDialog({
  open,
  onOpenChange,
  initialName,
  initialIcon,
  workspaceId,
  workspacePath,
  onSubmit,
  onOpenPath
}: WorkspaceEditDialogProps) {
  const { t } = useTranslation()
  const registrySnapshot = useUiPluginRegistrySnapshot(uiPluginRegistry)
  const settingsEntries = useMemo(() => {
    registrySnapshot.version
    return workspaceId ? uiPluginRegistry.getExtensions(agentWorkspaceSettingsSlot) : []
  }, [registrySnapshot.version, workspaceId])
  const [pendingSaves, setPendingSaves] = useState<Array<() => Promise<boolean>>>([])
  const registerSave = useCallback((save: () => Promise<boolean>) => {
    setPendingSaves((current) => [...current, save])
    return () => setPendingSaves((current) => current.filter((item) => item !== save))
  }, [])
  const inputId = useId()
  const [name, setName] = useState(initialName)
  const [savedName, setSavedName] = useState(initialName)
  const project = useWorkspaceProject(open ? workspaceId : undefined)
  const [icon, setIcon] = useState<string | null>(() => normalizeWorkspaceIcon(initialIcon))
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [copiedPath, setCopiedPath] = useState(false)
  const [contentEl, setContentEl] = useState<HTMLDivElement | null>(null)
  const copyResetTimerRef = useRef<number | null>(null)

  useEffect(() => {
    if (copyResetTimerRef.current) {
      window.clearTimeout(copyResetTimerRef.current)
      copyResetTimerRef.current = null
    }
    setCopiedPath(false)
    setHasAttemptedSubmit(false)
    setIsSubmitting(false)

    if (!open) {
      setName('')
      setIcon(null)
      return
    }

    setName(initialName)
    setSavedName(initialName)
    setIcon(normalizeWorkspaceIcon(initialIcon))
  }, [initialIcon, initialName, open])

  useEffect(() => {
    return () => {
      if (copyResetTimerRef.current) window.clearTimeout(copyResetTimerRef.current)
    }
  }, [])

  const normalizedInitialName = savedName.trim()
  const normalizedInitialIcon = normalizeWorkspaceIcon(initialIcon)
  const trimmedName = name.trim()
  const normalizedIcon = normalizeWorkspaceIcon(icon)
  const trimmedPath = workspacePath.trim()

  const nameChanged = trimmedName !== normalizedInitialName
  const iconChanged = normalizedIcon !== normalizedInitialIcon
  const isDirty = nameChanged || iconChanged || project.dirty || pendingSaves.length > 0
  const canSave = !!trimmedName && isDirty && !isSubmitting && !project.stale
  const fieldError = hasAttemptedSubmit && !trimmedName ? t('common.required_field') : undefined

  const copyPathLabel = t('agent.session.copy.workspace_path')
  const openInFileManagerLabel = t('common.open_in', { name: getFileManagerName(t) })

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && isSubmitting) return
    onOpenChange(nextOpen)
  }

  const submitChanges = async () => {
    if (isSubmitting) return
    setHasAttemptedSubmit(true)

    if (!canSave) return

    const patch: UpdateAgentWorkspaceDto = {}
    if (nameChanged && !project.dirty) patch.name = trimmedName
    if (iconChanged) patch.icon = normalizedIcon

    setIsSubmitting(true)
    try {
      if (project.dirty) {
        if (!(await project.save(nameChanged ? trimmedName : undefined))) return
        setSavedName(trimmedName)
      }
      if ((patch.name !== undefined || iconChanged) && (await onSubmit(patch)) === false) return
      for (const save of pendingSaves) {
        if (!(await save())) return
      }
      if (project.dirty && !iconChanged) toast.success(t('common.saved'))
      onOpenChange(false)
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void submitChanges()
  }

  const handleNameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Prevent sortable keyboard sensors in the sidebar behind the modal from intercepting
    // IME composition or Space/Enter presses.
    // oxlint-disable-next-line no-deprecated
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation()
      return
    }
    if (event.key === ' ' || event.key === 'Spacebar') {
      event.stopPropagation()
      return
    }
    if (event.key !== 'Enter') return

    event.preventDefault()
    void submitChanges()
  }

  const handleCopyPath = async () => {
    if (!trimmedPath) return
    try {
      await navigator.clipboard.writeText(trimmedPath)
      setCopiedPath(true)
      toast.success(t('common.copied'))
      if (copyResetTimerRef.current) window.clearTimeout(copyResetTimerRef.current)
      copyResetTimerRef.current = window.setTimeout(() => {
        copyResetTimerRef.current = null
        setCopiedPath(false)
      }, COPY_FEEDBACK_DURATION_MS)
    } catch (err) {
      logger.error('Failed to copy workspace path', { err, workspacePath: trimmedPath })
      toast.error(t('common.copy_failed'))
    }
  }

  const handleOpenPath = () => {
    if (!trimmedPath) return
    if (onOpenPath) {
      void onOpenPath(trimmedPath)
      return
    }
    void ipcApi.request('system.shell.open_path', trimmedPath).catch((err) => {
      logger.error('Failed to open workspace directory', { err, workdirPath: trimmedPath })
      toast.error(formatErrorMessageWithPrefix(err, t('files.error.open_path', { path: trimmedPath })))
    })
  }

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        ref={setContentEl}
        closeOnOverlayClick={false}
        size="sm"
        className="max-h-[calc(100vh-2rem)] overflow-y-auto"
        onEscapeKeyDown={(event) => {
          if (isSubmitting) event.preventDefault()
        }}>
        <DialogHeader>
          <DialogTitle>{t('agent.session.workdir.rename.title')}</DialogTitle>
        </DialogHeader>
        <form className="flex min-w-0 flex-col gap-4" onSubmit={handleSubmit}>
          <div className="space-y-1.5">
            <Label htmlFor={inputId} className="text-[13px] leading-5">
              {t('agent.workspace.create.name_label')}
            </Label>
            <div className="flex items-center gap-2">
              <WorkspaceIconPicker
                value={normalizedIcon}
                onChange={setIcon}
                disabled={isSubmitting}
                portalContainer={contentEl}
              />
              <Input
                id={inputId}
                aria-invalid={!!fieldError}
                autoFocus
                className="h-9 flex-1 rounded-lg px-2.5 leading-4 placeholder:text-muted-foreground"
                disabled={isSubmitting}
                placeholder={t('agent.workspace.create.name_placeholder')}
                value={name}
                onChange={(event) => {
                  setName(event.target.value)
                  setHasAttemptedSubmit(false)
                }}
                onKeyDown={handleNameKeyDown}
              />
            </div>
            {fieldError ? <FieldError className="leading-4">{fieldError}</FieldError> : null}
          </div>

          {trimmedPath ? (
            <div className="space-y-1.5">
              <Label className="text-[13px] leading-5">{t('agent.workspace.create.source.local_folder')}</Label>
              <div className="flex min-w-0 items-center gap-2 rounded-lg border border-border/70 bg-muted/40 py-1.5 pr-1.5 pl-2.5">
                <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <OverflowTitle title={trimmedPath}>
                  <span className="min-w-0 flex-1 select-all truncate font-mono text-xs text-muted-foreground">
                    {trimmedPath}
                  </span>
                </OverflowTitle>
                <div className="flex shrink-0 items-center gap-0.5">
                  <Tooltip title={copyPathLabel} delay={500}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={copyPathLabel}
                      disabled={isSubmitting}
                      onClick={() => void handleCopyPath()}>
                      {copiedPath ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
                    </Button>
                  </Tooltip>
                  <Tooltip title={openInFileManagerLabel} delay={500}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={openInFileManagerLabel}
                      disabled={isSubmitting}
                      onClick={handleOpenPath}>
                      {isMac ? <FinderIcon className="size-3.5" /> : <FolderOpen className="size-3.5" />}
                    </Button>
                  </Tooltip>
                </div>
              </div>
            </div>
          ) : null}

          {open && workspaceId ? (
            <WorkspaceProjectSettings
              workspaceId={workspaceId}
              project={project}
              disabled={isSubmitting}
              onResolve={(keepEdits) => {
                if (!project.latest) return
                if (!keepEdits || !nameChanged) setName(project.latest.name)
                setSavedName(project.latest.name)
                project.resolve(keepEdits)
              }}
            />
          ) : null}

          {open && workspaceId && settingsEntries.length > 0 ? (
            <div className="space-y-3 border-border-subtle border-t pt-4">
              {settingsEntries.map((entry) => {
                const SettingsComponent = entry.contribution.component
                return (
                  <ErrorBoundary key={`${workspaceId}:${entry.pluginId}:${entry.contribution.id}`}>
                    <PluginScopeProvider pluginId={entry.pluginId}>
                      <SettingsComponent
                        registerSave={registerSave}
                        workspaceId={workspaceId}
                        workspacePath={trimmedPath}
                        disabled={isSubmitting}
                      />
                    </PluginScopeProvider>
                  </ErrorBoundary>
                )
              })}
            </div>
          ) : null}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={isSubmitting} onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={!canSave} loading={isSubmitting} variant="emphasis">
              {t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
