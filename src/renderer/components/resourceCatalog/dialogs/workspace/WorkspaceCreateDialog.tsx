import { Folder, FolderOpen, FolderPlus, GitBranch, TriangleAlert } from 'lucide-react'
import { type ComponentType, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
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
  Switch,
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
import { getInlineFilePathHomePath } from '@renderer/utils/filePath'
import {
  type AgentWorkspaceEntity,
  isValidWorkspaceFolderName,
  parseWorkspaceIcon,
  type UpdateAgentWorkspaceDto
} from '@shared/data/api/schemas/agentWorkspaces'
import { isAgentWorkspaceAlreadyExistsError, isAgentWorkspaceGitUnavailableError } from '@shared/ipc/errors/ai'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { isBroadWorkspaceRootPath } from '@shared/utils/file'

const HOST_LOCAL_SOURCE_KEY = 'host:local'
const HOST_EMPTY_SOURCE_KEY = 'host:empty'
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

function joinChildPath(parentDir: string, folderName: string): string {
  const winStyle = isWindowsStylePath(parentDir)
  const sep = winStyle ? '\\' : '/'
  const trimmed = winStyle ? parentDir.replace(/[\\/]+$/, '') : parentDir.replace(/\/+$/, '')
  if (!trimmed && !winStyle) return `/${folderName}`
  return `${trimmed}${sep}${folderName}`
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

  const initGitSwitchId = useId()
  const [contentEl, setContentEl] = useState<HTMLDivElement | null>(null)
  const [visitedSources, setVisitedSources] = useState<ReadonlySet<string>>(() => new Set())
  const [openSeq, setOpenSeq] = useState(0)
  const [activeSourceKey, setActiveSourceKey] = useState<string>(HOST_LOCAL_SOURCE_KEY)
  const [name, setName] = useState('')
  const [icon, setIcon] = useState<string | null>(null)
  const [localFolderPath, setLocalFolderPath] = useState<string | null>(null)
  const [emptyParentDir, setEmptyParentDir] = useState<string | null>(null)
  const [loadingEmptyDefaults, setLoadingEmptyDefaults] = useState(false)
  const [selectingEmptyParentDir, setSelectingEmptyParentDir] = useState(false)
  const [gitAvailable, setGitAvailable] = useState<boolean | null>(null)
  const [initGit, setInitGit] = useState(true)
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
  const isInitGitManuallyToggledRef = useRef(false)
  const isEmptyParentDirManuallyEditedRef = useRef(false)
  const emptyDefaultsLoadedForOpenSeqRef = useRef<number | null>(null)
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
        setEmptyParentDir(null)
        setLoadingEmptyDefaults(false)
        setSelectingEmptyParentDir(false)
        setGitAvailable(null)
        setInitGit(true)
        setPluginDrafts({})
        setPhase('idle')
        setSelectingFolder(false)
        setErrorMsg(null)
        isNameManuallyEditedRef.current = initialDraft.isNameManuallyEdited
        lastSuggestedNameRef.current = initialDraft.name
        isIconManuallyEditedRef.current = initialDraft.isIconManuallyEdited
        lastSuggestedIconRef.current = initialDraft.icon
        isInitGitManuallyToggledRef.current = false
        isEmptyParentDirManuallyEditedRef.current = false
        emptyDefaultsLoadedForOpenSeqRef.current = null
      } else {
        setActiveSourceKey(HOST_LOCAL_SOURCE_KEY)
        setName('')
        setIcon(null)
        setLocalFolderPath(null)
        setEmptyParentDir(null)
        setLoadingEmptyDefaults(false)
        setSelectingEmptyParentDir(false)
        setGitAvailable(null)
        setInitGit(true)
        setPluginDrafts({})
        setPhase('idle')
        setSelectingFolder(false)
        setErrorMsg(null)
        isNameManuallyEditedRef.current = false
        lastSuggestedNameRef.current = ''
        isIconManuallyEditedRef.current = false
        lastSuggestedIconRef.current = null
        isInitGitManuallyToggledRef.current = false
        isEmptyParentDirManuallyEditedRef.current = false
        emptyDefaultsLoadedForOpenSeqRef.current = null
      }
    } else if (!open && prevOpenRef.current) {
      setVisitedSources(new Set())
      abortControllerRef.current?.abort()
      abortControllerRef.current = null
      setActiveSourceKey(HOST_LOCAL_SOURCE_KEY)
      setEmptyParentDir(null)
      setLoadingEmptyDefaults(false)
      setSelectingEmptyParentDir(false)
      setGitAvailable(null)
      setInitGit(true)
      setPhase('idle')
      isInitGitManuallyToggledRef.current = false
      isEmptyParentDirManuallyEditedRef.current = false
      emptyDefaultsLoadedForOpenSeqRef.current = null
    }
    prevOpenRef.current = open
  }, [initialDraft, open, setPhase])

  const activePluginEntry = useMemo(
    () => pluginSources.find((entry) => `${entry.pluginId}:${entry.contribution.id}` === activeSourceKey) ?? null,
    [activeSourceKey, pluginSources]
  )

  const isHostSource = activeSourceKey === HOST_LOCAL_SOURCE_KEY || activeSourceKey === HOST_EMPTY_SOURCE_KEY

  useEffect(() => {
    if (!isHostSource && !activePluginEntry) {
      setActiveSourceKey(HOST_LOCAL_SOURCE_KEY)
      setErrorMsg(null)
    }
  }, [activePluginEntry, isHostSource])

  // Lazily fetch defaults only when the user opens the Empty project tab.
  useEffect(() => {
    if (!open || activeSourceKey !== HOST_EMPTY_SOURCE_KEY) return
    if (emptyDefaultsLoadedForOpenSeqRef.current === openSeq) return

    let active = true
    setLoadingEmptyDefaults(true)
    void ipcApi
      .request('ai.agent.workspace.get_create_defaults')
      .then((defaults) => {
        if (!active || !mountedRef.current) return
        emptyDefaultsLoadedForOpenSeqRef.current = openSeq
        if (!isEmptyParentDirManuallyEditedRef.current) {
          setEmptyParentDir(defaults.defaultProjectsDir)
        }
        setGitAvailable(defaults.gitAvailable)
        if (!defaults.gitAvailable) {
          setInitGit(false)
        } else if (!isInitGitManuallyToggledRef.current) {
          setInitGit(true)
        }
      })
      .catch((error) => {
        if (!active || !mountedRef.current) return
        logger.warn('Failed to load empty project creation defaults', error as Error)
      })
      .finally(() => {
        if (active && mountedRef.current) {
          setLoadingEmptyDefaults(false)
        }
      })

    return () => {
      active = false
    }
  }, [activeSourceKey, open, openSeq])

  const activePluginDraft = activePluginEntry ? pluginDrafts[activeSourceKey] : undefined

  const activeSuggestedName =
    activeSourceKey === HOST_LOCAL_SOURCE_KEY
      ? localFolderPath
        ? getPathBasename(localFolderPath)
        : ''
      : activeSourceKey === HOST_EMPTY_SOURCE_KEY
        ? ''
        : (activePluginDraft?.suggestedName?.trim() ?? '')

  const rawSuggestedIcon = isHostSource ? null : (activePluginDraft?.suggestedIcon?.trim() ?? null)
  const activeSuggestedIcon = rawSuggestedIcon && parseWorkspaceIcon(rawSuggestedIcon) ? rawSuggestedIcon : null
  const activeSuggestedIconRef = useRef<string | null>(activeSuggestedIcon)
  activeSuggestedIconRef.current = activeSuggestedIcon

  // Keep pre-filled edit draft values intact while an async plugin source finishes loading its selection.
  const suppressEmptySuggestedSync =
    Boolean(initialDraft && initialDraft.sourceKey === activeSourceKey) &&
    !isHostSource &&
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

  const handleSelectEmptyParentDir = async () => {
    if (submitting || selectingEmptyParentDir) return
    setSelectingEmptyParentDir(true)
    setErrorMsg(null)
    try {
      const parsedDefault = emptyParentDir ? AbsoluteFilePathSchema.safeParse(emptyParentDir) : null
      const folderPath = await ipcApi.request('file.select_folder', {
        canCreateDirectory: true,
        defaultPath: parsedDefault?.success ? parsedDefault.data : undefined
      })
      if (!mountedRef.current) return
      if (folderPath) {
        isEmptyParentDirManuallyEditedRef.current = true
        setEmptyParentDir(folderPath)
      }
    } catch (error) {
      if (!mountedRef.current) return
      logger.error('Failed to select parent directory for empty project', error as Error)
      setErrorMsg(formatErrorMessageWithPrefix(error, t('agent.session.workspace_selector.select_failed')))
    } finally {
      if (mountedRef.current) setSelectingEmptyParentDir(false)
    }
  }

  const handleCancel = () => {
    if (submitPhaseRef.current === 'registering') return
    abortControllerRef.current?.abort()
    abortControllerRef.current = null
    setPhase('idle')
    onOpenChange(false)
  }

  const trimmedNameInput = name.trim()
  const emptyNameInvalid =
    activeSourceKey === HOST_EMPTY_SOURCE_KEY &&
    trimmedNameInput.length > 0 &&
    !isValidWorkspaceFolderName(trimmedNameInput)

  const emptyTargetPreview =
    activeSourceKey === HOST_EMPTY_SOURCE_KEY && emptyParentDir && trimmedNameInput && !emptyNameInvalid
      ? joinChildPath(emptyParentDir, trimmedNameInput)
      : null

  const localFolderBroadWarning =
    activeSourceKey === HOST_LOCAL_SOURCE_KEY &&
    localFolderPath &&
    isBroadWorkspaceRootPath(localFolderPath, getInlineFilePathHomePath())
      ? t('agent.workspace.create.warning.broad_root', { path: localFolderPath })
      : null

  const canSubmit =
    activeSourceKey === HOST_LOCAL_SOURCE_KEY
      ? Boolean(localFolderPath)
      : activeSourceKey === HOST_EMPTY_SOURCE_KEY
        ? Boolean(emptyParentDir && trimmedNameInput && !emptyNameInvalid)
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

      if (activeSourceKey === HOST_EMPTY_SOURCE_KEY) {
        if (!emptyParentDir || !trimmedNameInput || emptyNameInvalid) return
        enteredRegistering = true
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null
        }
        setPhase('registering')

        const parsedParentDir = AbsoluteFilePathSchema.parse(emptyParentDir)
        const workspace = await ipcApi.request('ai.agent.workspace.create_empty', {
          parentDir: parsedParentDir,
          name: trimmedNameInput,
          icon: iconRef.current,
          initGit: gitAvailable === false ? false : initGit
        })
        await Promise.all([
          invalidate('/agent-workspaces'),
          invalidate('/agent-sessions'),
          invalidate('/agent-sessions/*')
        ])
        await onCreated(workspace)

        if (mountedRef.current) {
          onOpenChange(false)
        }
        return
      }

      if (!activePluginDraft) return

      if (activePluginDraft.executionMode === 'background') {
        const preflightResult = activePluginDraft.preflight
          ? await activePluginDraft.preflight(controller.signal)
          : ({ status: 'background' } as const)

        if (controller.signal.aborted || !mountedRef.current) return

        if (preflightResult.status === 'rejected') {
          setErrorMsg(preflightResult.message)
          return
        }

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
      if (isAgentWorkspaceAlreadyExistsError(error)) {
        setErrorMsg(t('agent.workspace.create.empty.error.already_exists'))
      } else if (isAgentWorkspaceGitUnavailableError(error)) {
        setGitAvailable(false)
        setInitGit(false)
        setErrorMsg(t('agent.workspace.create.empty.error.git_unavailable'))
      } else {
        setErrorMsg(formatErrorMessageWithPrefix(error, t('agent.session.workspace_selector.create_failed')))
      }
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
        className="max-h-[calc(100vh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('agent.workspace.create.title')}</DialogTitle>
        </DialogHeader>

        <Tabs
          orientation="vertical"
          value={activeSourceKey}
          onValueChange={(nextKey) => {
            if (submitting) return
            // Keep the outgoing plugin mounted without starting sources the user hasn't opened.
            if (activePluginEntry && !visitedSources.has(activeSourceKey)) {
              setVisitedSources(new Set(visitedSources).add(activeSourceKey))
            }
            setActiveSourceKey(nextKey)
            setErrorMsg(null)
          }}
          className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden sm:min-h-[260px] sm:flex-row sm:gap-5">
          {/* Left vertical navigation rail for project creation sources */}
          <TabsList className="flex h-auto w-full flex-row flex-wrap items-stretch justify-start gap-1 rounded-xl bg-muted/40 p-1 sm:w-40 sm:shrink-0 sm:flex-col sm:bg-transparent sm:p-0">
            <TabsTrigger
              value={HOST_LOCAL_SOURCE_KEY}
              disabled={submitting}
              className="h-8 flex-1 justify-start gap-2 rounded-lg border-0 bg-transparent px-2.5 text-xs font-medium text-muted-foreground shadow-none hover:bg-muted/60 hover:text-foreground data-[state=active]:bg-muted data-[state=active]:text-foreground data-[state=active]:shadow-none sm:h-9 sm:w-full sm:flex-none">
              <Folder className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{t('agent.workspace.create.source.local_folder')}</span>
            </TabsTrigger>
            <TabsTrigger
              value={HOST_EMPTY_SOURCE_KEY}
              disabled={submitting}
              className="h-8 flex-1 justify-start gap-2 rounded-lg border-0 bg-transparent px-2.5 text-xs font-medium text-muted-foreground shadow-none hover:bg-muted/60 hover:text-foreground data-[state=active]:bg-muted data-[state=active]:text-foreground data-[state=active]:shadow-none sm:h-9 sm:w-full sm:flex-none">
              <FolderPlus className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{t('agent.workspace.create.source.empty_project')}</span>
            </TabsTrigger>
            {pluginSources.map((entry) => {
              const sourceKey = `${entry.pluginId}:${entry.contribution.id}`
              const ns = [getPluginI18nNamespace(entry.pluginId), 'translation']
              return (
                <TabsTrigger
                  key={sourceKey}
                  value={sourceKey}
                  disabled={submitting}
                  className="h-8 flex-1 justify-start gap-2 rounded-lg border-0 bg-transparent px-2.5 text-xs font-medium text-muted-foreground shadow-none hover:bg-muted/60 hover:text-foreground data-[state=active]:bg-muted data-[state=active]:text-foreground data-[state=active]:shadow-none sm:h-9 sm:w-full sm:flex-none">
                  <PluginIcon
                    icon={entry.contribution.icon}
                    svgIcon={entry.contribution.svgIcon}
                    variant="glyph"
                    prefer="svgIcon"
                    size={14}
                  />
                  <span className="truncate">
                    {t(entry.contribution.labelKey, { ns, defaultValue: entry.contribution.id })}
                  </span>
                </TabsTrigger>
              )
            })}
          </TabsList>

          {/* Right form pane: shared identity row + active source fields */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto px-0.5 py-0.5 sm:border-l sm:border-border-subtle sm:pl-5">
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
                    if (activeSourceKey === HOST_EMPTY_SOURCE_KEY) setErrorMsg(null)
                  }}
                  onKeyDown={(event) => {
                    // oxlint-disable-next-line no-deprecated
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return
                    if (event.key === 'Enter' && canSubmit && !submitting) {
                      event.preventDefault()
                      void handleSubmit()
                    }
                  }}
                />
              </div>
            </div>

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
              {localFolderBroadWarning ? (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-lg border border-warning-border bg-warning-subtle px-3 py-2 text-warning-subtle-foreground text-xs">
                  <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 break-words">{localFolderBroadWarning}</span>
                </div>
              ) : null}
            </TabsContent>

            <TabsContent value={HOST_EMPTY_SOURCE_KEY} className="m-0 flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <Label className="text-foreground text-xs font-medium">
                  {t('agent.workspace.create.empty.location_label')}
                </Label>
                <div className="flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-background-subtle px-3 py-2.5">
                  <div className="flex min-w-0 items-center gap-2 text-xs">
                    <FolderOpen className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span
                      className={
                        emptyParentDir
                          ? 'min-w-0 truncate font-mono text-foreground'
                          : 'min-w-0 truncate text-muted-foreground'
                      }
                      title={emptyParentDir ?? undefined}>
                      {emptyParentDir ??
                        (loadingEmptyDefaults
                          ? t('common.loading')
                          : t('agent.workspace.create.local_folder_placeholder'))}
                    </span>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={submitting || selectingEmptyParentDir}
                    onClick={() => void handleSelectEmptyParentDir()}
                    className="shrink-0">
                    {t('code.select_folder')}
                  </Button>
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 rounded-lg border border-border-subtle bg-background-subtle px-3 py-2.5">
                <div className="flex min-w-0 items-center gap-2.5">
                  <GitBranch className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <Label htmlFor={initGitSwitchId} className="text-foreground text-xs font-medium leading-4">
                      {t('agent.workspace.create.empty.init_git_label')}
                    </Label>
                    <span className="text-muted-foreground text-xs leading-4">
                      {gitAvailable === false
                        ? t('agent.workspace.create.empty.git_unavailable')
                        : t('agent.workspace.create.empty.init_git_description')}
                    </span>
                  </div>
                </div>
                <Switch
                  id={initGitSwitchId}
                  size="sm"
                  checked={gitAvailable === false ? false : initGit}
                  disabled={submitting || gitAvailable === false}
                  onCheckedChange={(checked) => {
                    isInitGitManuallyToggledRef.current = true
                    setInitGit(checked)
                    setErrorMsg(null)
                  }}
                />
              </div>

              {emptyNameInvalid ? (
                <p className="text-xs text-destructive">{t('agent.workspace.create.empty.invalid_name')}</p>
              ) : emptyTargetPreview ? (
                <div
                  className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs"
                  title={emptyTargetPreview}>
                  <FolderPlus className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 truncate font-mono">{emptyTargetPreview}</span>
                </div>
              ) : null}
            </TabsContent>

            {pluginSources.map((entry) => {
              const sourceKey = `${entry.pluginId}:${entry.contribution.id}`
              const Component = entry.contribution.component
              return (
                <TabsContent
                  key={sourceKey}
                  value={sourceKey}
                  forceMount={visitedSources.has(sourceKey) ? true : undefined}
                  hidden={activeSourceKey !== sourceKey}
                  className="m-0">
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

            {errorMsg ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-error-border bg-error-subtle px-3 py-2 text-error-subtle-foreground text-xs">
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words">{errorMsg}</span>
              </div>
            ) : null}
          </div>
        </Tabs>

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
