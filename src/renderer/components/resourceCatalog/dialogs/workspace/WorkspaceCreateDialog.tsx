import { Folder, FolderOpen, TriangleAlert } from 'lucide-react'
import { type ComponentType, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'
import { getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import type {
  AgentWorkspaceSourceDraft,
  AgentWorkspaceSourcePrepared,
  AgentWorkspaceSourceProps
} from '@cherrystudio/plugin-sdk/ui/agent'
import { agentWorkspaceSourceSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ErrorBoundary,
  Input,
  Label,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { PluginIcon } from '@renderer/components/plugins/PluginIcon'
import { WorkspaceIconPicker } from '@renderer/components/resourceCatalog/WorkspaceIconPicker'
import { useInvalidateCache, useMutation } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import {
  uiPluginRegistry,
  type UiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'
import { isWorkspaceCreationAbortError } from '@renderer/services/workspaceCreationErrors'
import {
  type WorkspaceCreationEditDraft,
  workspaceCreationTaskService,
  type WorkspaceCreationTaskService
} from '@renderer/services/WorkspaceCreationTaskService'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import {
  type AgentWorkspaceEntity,
  parseWorkspaceIcon,
  type UpdateAgentWorkspaceDto
} from '@shared/data/api/schemas/agentWorkspaces'
import { AbsoluteFilePathSchema } from '@shared/types/file'

const HOST_LOCAL_SOURCE_KEY = 'host:local'
const logger = loggerService.withContext('WorkspaceCreateDialog')

type SubmitPhase = 'idle' | 'preparing' | 'registering'

export interface WorkspaceCreateDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onCreated: (workspace: AgentWorkspaceEntity) => void | Promise<void>
  readonly registry?: UiPluginRegistry
  readonly initialDraft?: WorkspaceCreationEditDraft | null
  readonly shouldAutoSelectCreated?: () => boolean
  readonly taskService?: WorkspaceCreationTaskService
}

function isWindowsStylePath(targetPath: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(targetPath) || targetPath.startsWith('\\\\')
}

function getPathBasename(targetPath: string): string {
  const winStyle = isWindowsStylePath(targetPath)
  const normalized = winStyle ? targetPath.replace(/[\\/]+$/, '') : targetPath.replace(/\/+$/, '')
  const separatorIndex = winStyle
    ? Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
    : normalized.lastIndexOf('/')
  return separatorIndex >= 0 ? normalized.slice(separatorIndex + 1) || targetPath : normalized || targetPath
}

export function WorkspaceCreateDialog({
  open,
  onOpenChange,
  onCreated,
  registry = uiPluginRegistry,
  initialDraft = null,
  shouldAutoSelectCreated,
  taskService = workspaceCreationTaskService
}: WorkspaceCreateDialogProps) {
  const { t } = useTranslation()
  const invalidate = useInvalidateCache()
  const { trigger: updateWorkspace } = useMutation('PATCH', '/agent-workspaces/:workspaceId', {
    refresh: ['/agent-workspaces', '/agent-sessions', '/agent-sessions/*']
  })

  const registrySnapshot = useUiPluginRegistrySnapshot(registry)
  const pluginSources = useMemo(() => {
    void registrySnapshot.version
    return [...registry.getExtensions(agentWorkspaceSourceSlot)].sort(
      (a, b) => (a.contribution.order ?? 0) - (b.contribution.order ?? 0)
    )
  }, [registry, registrySnapshot.version])

  const [contentEl, setContentEl] = useState<HTMLDivElement | null>(null)
  const [openSeq, setOpenSeq] = useState(0)
  const [activeSourceKey, setActiveSourceKey] = useState<string>(HOST_LOCAL_SOURCE_KEY)
  const [name, setName] = useState('')
  const [icon, setIcon] = useState<string | null>(null)
  const [localFolderPath, setLocalFolderPath] = useState<string | null>(null)
  const [pluginDrafts, setPluginDrafts] = useState<Record<string, AgentWorkspaceSourceDraft | undefined>>({})
  const [submitPhase, setSubmitPhase] = useState<SubmitPhase>('idle')
  const submitPhaseRef = useRef<SubmitPhase>('idle')
  const setPhase = useCallback((nextPhase: SubmitPhase) => {
    submitPhaseRef.current = nextPhase
    setSubmitPhase(nextPhase)
  }, [])
  const submitting = submitPhase !== 'idle'
  const isRegistering = submitPhase === 'registering'
  const [selectingFolder, setSelectingFolder] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const iconRef = useRef<string | null>(icon)
  iconRef.current = icon
  const isNameManuallyEditedRef = useRef(false)
  const lastSuggestedNameRef = useRef('')
  const isIconManuallyEditedRef = useRef(false)
  const lastSuggestedIconRef = useRef<string | null>(null)
  const abortControllerRef = useRef<AbortController | null>(null)
  const activeSourceKeyRef = useRef(activeSourceKey)
  activeSourceKeyRef.current = activeSourceKey
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortControllerRef.current?.abort()
    }
  }, [])

  // Reset or restore form state whenever the dialog transitions to open.
  const prevOpenRef = useRef(false)
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      abortControllerRef.current?.abort()
      abortControllerRef.current = null
      setOpenSeq((prev) => prev + 1)
      if (initialDraft) {
        setActiveSourceKey(initialDraft.sourceKey)
        setName(initialDraft.name)
        setIcon(initialDraft.icon)
        setLocalFolderPath(null)
        setPluginDrafts({})
        setPhase('idle')
        setSelectingFolder(false)
        setErrorMsg(null)
        isNameManuallyEditedRef.current = initialDraft.isNameManuallyEdited
        lastSuggestedNameRef.current = initialDraft.name
        isIconManuallyEditedRef.current = initialDraft.isIconManuallyEdited
        lastSuggestedIconRef.current = initialDraft.icon
      } else {
        setActiveSourceKey(HOST_LOCAL_SOURCE_KEY)
        setName('')
        setIcon(null)
        setLocalFolderPath(null)
        setPluginDrafts({})
        setPhase('idle')
        setSelectingFolder(false)
        setErrorMsg(null)
        isNameManuallyEditedRef.current = false
        lastSuggestedNameRef.current = ''
        isIconManuallyEditedRef.current = false
        lastSuggestedIconRef.current = null
      }
    } else if (!open && prevOpenRef.current) {
      abortControllerRef.current?.abort()
      abortControllerRef.current = null
      setPhase('idle')
    }
    prevOpenRef.current = open
  }, [initialDraft, open, setPhase])

  const activePluginEntry = useMemo(
    () => pluginSources.find((entry) => `${entry.pluginId}:${entry.contribution.id}` === activeSourceKey) ?? null,
    [activeSourceKey, pluginSources]
  )

  useEffect(() => {
    if (activeSourceKey !== HOST_LOCAL_SOURCE_KEY && !activePluginEntry) {
      setActiveSourceKey(HOST_LOCAL_SOURCE_KEY)
      setErrorMsg(null)
    }
  }, [activePluginEntry, activeSourceKey])

  const activePluginDraft = activePluginEntry ? pluginDrafts[activeSourceKey] : undefined

  const activeSuggestedName =
    activeSourceKey === HOST_LOCAL_SOURCE_KEY
      ? localFolderPath
        ? getPathBasename(localFolderPath)
        : ''
      : (activePluginDraft?.suggestedName?.trim() ?? '')

  const rawSuggestedIcon =
    activeSourceKey === HOST_LOCAL_SOURCE_KEY ? null : (activePluginDraft?.suggestedIcon?.trim() ?? null)
  const activeSuggestedIcon = rawSuggestedIcon && parseWorkspaceIcon(rawSuggestedIcon) ? rawSuggestedIcon : null
  const activeSuggestedIconRef = useRef<string | null>(activeSuggestedIcon)
  activeSuggestedIconRef.current = activeSuggestedIcon

  // Keep pre-filled edit draft values intact while an async plugin source finishes loading its selection.
  const suppressEmptySuggestedSync =
    Boolean(initialDraft && initialDraft.sourceKey === activeSourceKey) &&
    activeSourceKey !== HOST_LOCAL_SOURCE_KEY &&
    !activePluginDraft?.canSubmit

  useEffect(() => {
    if (suppressEmptySuggestedSync && !activeSuggestedName) return
    if (activeSuggestedName === lastSuggestedNameRef.current) return
    lastSuggestedNameRef.current = activeSuggestedName
    if (!isNameManuallyEditedRef.current) {
      setName(activeSuggestedName)
    }
  }, [activeSuggestedName, suppressEmptySuggestedSync])

  useEffect(() => {
    if (suppressEmptySuggestedSync && activeSuggestedIcon === null) return
    if (activeSuggestedIcon === lastSuggestedIconRef.current) return
    lastSuggestedIconRef.current = activeSuggestedIcon
    if (!isIconManuallyEditedRef.current) {
      setIcon(activeSuggestedIcon)
    }
  }, [activeSuggestedIcon, suppressEmptySuggestedSync])

  const handlePluginDraftChange = useCallback((sourceKey: string, draft: AgentWorkspaceSourceDraft) => {
    setPluginDrafts((prev) => ({ ...prev, [sourceKey]: draft }))
    if (sourceKey === activeSourceKeyRef.current) {
      setErrorMsg(null)
    }
  }, [])

  const handleSelectFolder = async () => {
    if (submitting || selectingFolder) return
    setSelectingFolder(true)
    setErrorMsg(null)
    try {
      const folderPath = await ipcApi.request('file.select_folder', { canCreateDirectory: true })
      if (!mountedRef.current) return
      if (folderPath) {
        setLocalFolderPath(folderPath)
      }
    } catch (error) {
      if (!mountedRef.current) return
      logger.error('Failed to select workspace folder', error as Error)
      setErrorMsg(formatErrorMessageWithPrefix(error, t('agent.session.workspace_selector.select_failed')))
    } finally {
      if (mountedRef.current) setSelectingFolder(false)
    }
  }

  const handleCancel = () => {
    if (submitPhaseRef.current === 'registering') return
    abortControllerRef.current?.abort()
    abortControllerRef.current = null
    setPhase('idle')
    onOpenChange(false)
  }

  const canSubmit =
    activeSourceKey === HOST_LOCAL_SOURCE_KEY
      ? Boolean(localFolderPath)
      : Boolean(activePluginEntry && activePluginDraft?.canSubmit)

  const handleSubmit = async () => {
    if (!canSubmit || submitPhaseRef.current !== 'idle') return

    const controller = new AbortController()
    abortControllerRef.current = controller
    setPhase('preparing')
    setErrorMsg(null)
    let enteredRegistering = false

    const registerAndFinishWorkspace = async (prepared: AgentWorkspaceSourcePrepared) => {
      if (controller.signal.aborted || !mountedRef.current) return
      enteredRegistering = true
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null
      }
      setPhase('registering')

      const parsedPath = AbsoluteFilePathSchema.parse(prepared.path)
      const trimmedName = name.trim()
      const finalName = trimmedName || prepared.suggestedName?.trim() || getPathBasename(parsedPath)
      const trimmedPreparedIcon = prepared.suggestedIcon?.trim()
      const validPreparedIcon =
        trimmedPreparedIcon && parseWorkspaceIcon(trimmedPreparedIcon) ? trimmedPreparedIcon : null
      const finalIcon = isIconManuallyEditedRef.current
        ? iconRef.current
        : (validPreparedIcon ?? iconRef.current ?? activeSuggestedIconRef.current)

      let workspace = await ipcApi.request('ai.agent.workspace.register', {
        path: parsedPath,
        name: finalName,
        icon: finalIcon
      })

      // `ai.agent.workspace.register` preserves an existing row's name/icon on path collision;
      // apply only explicit user edits on top so auto-suggestions never clobber saved icons.
      const patch: UpdateAgentWorkspaceDto = {}
      if (isNameManuallyEditedRef.current && trimmedName && trimmedName !== workspace.name) {
        patch.name = trimmedName
      }
      if (isIconManuallyEditedRef.current && (finalIcon ?? null) !== (workspace.icon ?? null)) {
        patch.icon = finalIcon ?? null
      }
      if (Object.keys(patch).length > 0) {
        workspace = await updateWorkspace({
          params: { workspaceId: workspace.id },
          body: patch
        })
      }

      if (initialDraft?.replaceTaskId) {
        taskService.dismissTask(initialDraft.replaceTaskId)
      }
      await Promise.all([
        invalidate('/agent-workspaces'),
        invalidate('/agent-sessions'),
        invalidate('/agent-sessions/*')
      ])
      await onCreated(workspace)

      if (mountedRef.current) {
        onOpenChange(false)
      }
    }

    try {
      if (activeSourceKey === HOST_LOCAL_SOURCE_KEY) {
        if (!localFolderPath) return
        await registerAndFinishWorkspace({
          path: localFolderPath,
          suggestedName: getPathBasename(localFolderPath)
        })
        return
      }

      if (!activePluginDraft) return

      if (activePluginDraft.executionMode === 'background') {
        const preflightResult = activePluginDraft.preflight
          ? await activePluginDraft.preflight(controller.signal)
          : ({ status: 'background' } as const)

        if (controller.signal.aborted || !mountedRef.current) return

        if (preflightResult.status === 'ready') {
          await registerAndFinishWorkspace(preflightResult)
          return
        }

        const trimmedName = name.trim()
        const displayName = trimmedName || activeSuggestedName || t('common.unnamed')
        const resolvedIcon = isIconManuallyEditedRef.current
          ? iconRef.current
          : (iconRef.current ?? activeSuggestedIconRef.current)

        taskService.startTask({
          sourceKey: activeSourceKey,
          name: displayName,
          trimmedName,
          isNameManuallyEdited: isNameManuallyEditedRef.current,
          icon: resolvedIcon,
          isIconManuallyEdited: isIconManuallyEditedRef.current,
          targetPathPreview: activePluginDraft.targetPathPreview,
          sourceFormState: activePluginDraft.formState,
          replaceTaskId: initialDraft?.replaceTaskId,
          prepare: activePluginDraft.prepare,
          onCreated,
          shouldAutoSelect: shouldAutoSelectCreated
        })

        // Detach controller so closing the modal does not abort preflight-cleared background creation.
        abortControllerRef.current = null
        setPhase('idle')
        onOpenChange(false)
        return
      }

      const prepared = await activePluginDraft.prepare(controller.signal)
      if (controller.signal.aborted || !mountedRef.current) return
      await registerAndFinishWorkspace(prepared)
    } catch (error) {
      if (
        (!enteredRegistering && (controller.signal.aborted || isWorkspaceCreationAbortError(error))) ||
        !mountedRef.current
      ) {
        return
      }
      logger.error('Failed to create workspace', error as Error)
      setErrorMsg(formatErrorMessageWithPrefix(error, t('agent.session.workspace_selector.create_failed')))
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null
      }
      if (mountedRef.current) {
        setPhase('idle')
      }
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          handleCancel()
          return
        }
        onOpenChange(true)
      }}>
      <DialogContent
        ref={setContentEl}
        aria-describedby={undefined}
        motion="fade-scale"
        showCloseButton={!submitting}
        closeOnOverlayClick={false}
        onPointerDownOutside={(event) => event.preventDefault()}
        guardDismiss={submitting}
        className="max-h-[calc(100vh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('agent.workspace.create.title')}</DialogTitle>
        </DialogHeader>

        <div className="-mx-1 -my-1 flex min-h-0 flex-col gap-4 overflow-y-auto px-1 py-1">
          {/* Identity row: icon picker + project name */}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="workspace-create-name" className="text-foreground text-xs font-medium">
              {t('agent.workspace.create.name_label')}
            </Label>
            <div className="flex items-center gap-2">
              <WorkspaceIconPicker
                value={icon}
                onChange={(nextIcon) => {
                  setIcon(nextIcon)
                  isIconManuallyEditedRef.current = true
                }}
                disabled={submitting}
                portalContainer={contentEl}
              />
              <Input
                id="workspace-create-name"
                value={name}
                disabled={submitting}
                placeholder={t('agent.workspace.create.name_placeholder')}
                onChange={(event) => {
                  const nextValue = event.target.value
                  setName(nextValue)
                  isNameManuallyEditedRef.current = nextValue.trim().length > 0
                }}
              />
            </div>
          </div>

          {/* Source tabs: Host local folder + plugin-contributed sources */}
          <Tabs
            value={activeSourceKey}
            onValueChange={(nextKey) => {
              if (submitting) return
              setActiveSourceKey(nextKey)
              setErrorMsg(null)
            }}
            className="flex min-h-0 flex-col gap-3">
            <TabsList className="h-auto min-h-9 w-full flex-wrap justify-start gap-1 p-0.5">
              <TabsTrigger
                value={HOST_LOCAL_SOURCE_KEY}
                disabled={submitting}
                className="h-8 flex-1 gap-1.5 px-2.5 text-xs">
                <Folder className="size-3.5" aria-hidden="true" />
                {t('agent.workspace.create.source.local_folder')}
              </TabsTrigger>
              {pluginSources.map((entry) => {
                const sourceKey = `${entry.pluginId}:${entry.contribution.id}`
                const ns = [getPluginI18nNamespace(entry.pluginId), 'translation']
                return (
                  <TabsTrigger
                    key={sourceKey}
                    value={sourceKey}
                    disabled={submitting}
                    className="h-8 flex-1 gap-1.5 px-2.5 text-xs">
                    <PluginIcon
                      icon={entry.contribution.icon}
                      svgIcon={entry.contribution.svgIcon}
                      variant="glyph"
                      prefer="svgIcon"
                      size={14}
                    />
                    {t(entry.contribution.labelKey, { ns, defaultValue: entry.contribution.id })}
                  </TabsTrigger>
                )
              })}
            </TabsList>

            <TabsContent value={HOST_LOCAL_SOURCE_KEY} className="m-0 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-background-subtle px-3 py-2.5">
                <div className="flex min-w-0 items-center gap-2 text-xs">
                  <FolderOpen className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span
                    className={
                      localFolderPath
                        ? 'min-w-0 truncate font-mono text-foreground'
                        : 'min-w-0 truncate text-muted-foreground'
                    }
                    title={localFolderPath ?? undefined}>
                    {localFolderPath ?? t('agent.workspace.create.local_folder_placeholder')}
                  </span>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={submitting || selectingFolder}
                  onClick={() => void handleSelectFolder()}
                  className="shrink-0">
                  {t('code.select_folder')}
                </Button>
              </div>
            </TabsContent>

            {pluginSources.map((entry) => {
              const sourceKey = `${entry.pluginId}:${entry.contribution.id}`
              const Component = entry.contribution.component
              return (
                <TabsContent key={sourceKey} value={sourceKey} className="m-0">
                  <ErrorBoundary key={`${sourceKey}:${openSeq}`}>
                    <PluginScopeProvider pluginId={entry.pluginId}>
                      <PluginWorkspaceSourceBridge
                        sourceKey={sourceKey}
                        Component={Component}
                        disabled={submitting}
                        initialState={initialDraft?.sourceKey === sourceKey ? initialDraft.sourceFormState : undefined}
                        onDraftChange={handlePluginDraftChange}
                      />
                    </PluginScopeProvider>
                  </ErrorBoundary>
                </TabsContent>
              )
            })}
          </Tabs>

          {errorMsg ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-error-border bg-error-subtle px-3 py-2 text-error-subtle-foreground text-xs">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">{errorMsg}</span>
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={isRegistering} onClick={handleCancel}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            loading={submitting}
            disabled={!canSubmit || submitting}
            onClick={() => void handleSubmit()}>
            {t('agent.workspace.create.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function PluginWorkspaceSourceBridge({
  sourceKey,
  Component,
  disabled,
  initialState,
  onDraftChange
}: {
  readonly sourceKey: string
  readonly Component: ComponentType<AgentWorkspaceSourceProps>
  readonly disabled: boolean
  readonly initialState?: unknown
  readonly onDraftChange: (sourceKey: string, draft: AgentWorkspaceSourceDraft) => void
}) {
  const handleDraft = useCallback(
    (draft: AgentWorkspaceSourceDraft) => onDraftChange(sourceKey, draft),
    [onDraftChange, sourceKey]
  )
  return <Component disabled={disabled} initialState={initialState} onDraftChange={handleDraft} />
}
