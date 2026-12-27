import { CircleSlash, FolderPlus, Loader2, Pencil, RotateCcw, Terminal, Trash2, TriangleAlert, X } from 'lucide-react'
import {
  lazy,
  type ReactElement,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  DEFAULT_SELECTOR_CONTENT_HEIGHT,
  EmptyState,
  ScrollArea,
  Selector,
  type SelectorContentProps,
  type SelectorMountStrategy,
  Tooltip,
  useSelectorLayout
} from '@cherrystudio/ui'
import { ModelSelectorRow, ModelSelectorRowActionButton } from '@renderer/components/ModelSelector'
import { WorkspaceIcon } from '@renderer/components/resourceCatalog/WorkspaceIcon'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { useExitPresence } from '@renderer/hooks/useExitPresence'
import {
  useWorkspaceCreationTasks,
  workspaceCreationTaskService,
  type WorkspaceCreationTaskView
} from '@renderer/services/WorkspaceCreationTaskService'
import { AGENT_WORKSPACE_TYPE, type AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'

const DEFAULT_MIN_LIST_HEIGHT = 144
const loadWorkspaceCreateDialog = () =>
  import('@renderer/components/resourceCatalog/dialogs/workspace').then((module) => ({
    default: module.WorkspaceCreateDialog
  }))
const WorkspaceCreateDialog = lazy(() => loadWorkspaceCreateDialog())
const preloadWorkspaceCreateDialog = () => void loadWorkspaceCreateDialog()
const loadWorkspaceDeleteConfirmDialog = () =>
  import('@renderer/components/resourceCatalog/dialogs/workspace').then((module) => ({
    default: module.WorkspaceDeleteConfirmDialog
  }))
const WorkspaceDeleteConfirmDialog = lazy(() => loadWorkspaceDeleteConfirmDialog())
const preloadWorkspaceDeleteConfirmDialog = () => void loadWorkspaceDeleteConfirmDialog()

type SharedProps = {
  trigger: ReactElement
  open?: boolean
  onOpenChange?: (open: boolean) => void
  side?: SelectorContentProps['side']
  align?: SelectorContentProps['align']
  sideOffset?: SelectorContentProps['sideOffset']
  mountStrategy?: SelectorMountStrategy
  disabled?: boolean
}

function WorkspaceListBody({
  listboxId,
  listRef,
  children
}: {
  listboxId: string
  listRef: RefObject<HTMLDivElement | null>
  children: ReactNode
}) {
  const { availableListHeight } = useSelectorLayout()

  return (
    <ScrollArea
      contentProps={{ className: 'px-1 py-1' }}
      viewportProps={{
        ref: listRef,
        id: listboxId,
        role: 'listbox',
        tabIndex: -1,
        className: 'outline-none'
      }}
      className="min-h-0 flex-1"
      style={{ height: availableListHeight ?? DEFAULT_MIN_LIST_HEIGHT }}>
      {children}
    </ScrollArea>
  )
}

export type WorkspaceSelectorProps = SharedProps & {
  value: string | null | undefined
  onChange: (value: string | null) => void | Promise<void>
  /** Clear a selected value after deletion. Session-backed consumers opt out because the session itself is deleted. */
  shouldClearSelectionOnDelete?: boolean
}

function workspaceMatchesSearch(workspace: AgentWorkspaceEntity, searchValue: string) {
  const query = searchValue.trim().toLowerCase()
  if (!query) return true

  return workspace.name.toLowerCase().includes(query) || workspace.path.toLowerCase().includes(query)
}

function taskMatchesSearch(task: WorkspaceCreationTaskView, searchValue: string) {
  const query = searchValue.trim().toLowerCase()
  if (!query) return true

  return task.name.toLowerCase().includes(query) || (task.targetPathPreview?.toLowerCase().includes(query) ?? false)
}

export function WorkspaceSelector({
  trigger,
  open: openProp,
  onOpenChange,
  side,
  align,
  sideOffset,
  mountStrategy,
  disabled,
  value,
  onChange,
  shouldClearSelectionOnDelete = true
}: WorkspaceSelectorProps) {
  const { t } = useTranslation()
  const [internalOpen, setInternalOpen] = useState(false)
  const [searchValue, setSearchValue] = useState('')
  const [deletingWorkspace, setDeletingWorkspace] = useState<AgentWorkspaceEntity | null>(null)
  const { value: retainedDeletingWorkspace } = useExitPresence(deletingWorkspace)
  const [createDialogOpen, setCreateDialogOpen] = useState(false)
  const { isPresent: isCreateDialogPresent } = useExitPresence(createDialogOpen ? true : null)
  const open = openProp ?? internalOpen
  const listboxId = useId()
  const listRef = useRef<HTMLDivElement>(null)

  const allTasks = useWorkspaceCreationTasks()
  const { data: workspaces, isLoading, refetch } = useQuery('/agent-workspaces')
  useDataChange('/agent-workspaces', () => void refetch())

  const selectedId = value ?? null
  const mountedRef = useRef(true)
  const selectedIdRef = useRef(selectedId)
  selectedIdRef.current = selectedId
  const launchSelectedIdRef = useRef<string | null>(selectedId)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (openProp === undefined) {
        setInternalOpen(nextOpen)
      }
      onOpenChange?.(nextOpen)
    },
    [onOpenChange, openProp]
  )

  useEffect(() => {
    if (open) {
      void refetch()
      preloadWorkspaceCreateDialog()
      return
    }

    setSearchValue('')
  }, [open, refetch])

  const filteredWorkspaces = useMemo(
    () => (workspaces ?? []).filter((workspace) => workspaceMatchesSearch(workspace, searchValue)),
    [searchValue, workspaces]
  )

  const activeTasks = useMemo(
    () =>
      allTasks.filter(
        (task) => (task.status === 'running' || task.status === 'failed') && taskMatchesSearch(task, searchValue)
      ),
    [allTasks, searchValue]
  )

  useEffect(() => {
    if (!open || selectedId === null || !filteredWorkspaces.some((workspace) => workspace.id === selectedId)) {
      return
    }

    const element = listRef.current?.querySelector<HTMLElement>(`[data-option-id="${CSS.escape(selectedId)}"]`)
    element?.scrollIntoView({ block: 'start' })
  }, [filteredWorkspaces, open, selectedId])

  const handleSelectWorkspace = useCallback(
    async (workspaceId: string | null) => {
      if (workspaceId === selectedId) {
        handleOpenChange(false)
        return
      }

      await onChange(workspaceId)
      handleOpenChange(false)
    },
    [handleOpenChange, onChange, selectedId]
  )

  const handleOpenCreateDialog = useCallback(() => {
    launchSelectedIdRef.current = selectedIdRef.current
    handleOpenChange(false)
    setCreateDialogOpen(true)
  }, [handleOpenChange])

  const handleWorkspaceCreated = useCallback(
    async (workspace: AgentWorkspaceEntity) => {
      await onChange(workspace.id)
    },
    [onChange]
  )

  const shouldAutoSelectCreated = useCallback(
    () => mountedRef.current && selectedIdRef.current === launchSelectedIdRef.current,
    []
  )

  const handleRequestDeleteWorkspace = useCallback(
    (workspace: AgentWorkspaceEntity) => {
      handleOpenChange(false)
      setDeletingWorkspace(workspace)
    },
    [handleOpenChange]
  )

  const handleWorkspaceDeleted = useCallback(
    async (workspaceId: string) => {
      if (shouldClearSelectionOnDelete && workspaceId === selectedId) {
        await onChange(null)
      }
    },
    [onChange, selectedId, shouldClearSelectionOnDelete]
  )

  const renderTaskRow = (task: WorkspaceCreationTaskView) => {
    const isRunning = task.status === 'running'
    const subtitle = isRunning
      ? `${task.statusLine || t('agent.workspace.create.task.starting')}${task.percent !== undefined ? ` (${task.percent}%)` : ''}`
      : t(task.errorMessageKey ?? 'agent.workspace.create.task.error.unknown')

    return (
      <div
        key={task.id}
        data-testid={`workspace-selector-task-${task.id}`}
        className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-muted/50">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <WorkspaceIcon icon={task.icon} size={16} className="text-muted-foreground" />
          {isRunning ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" aria-hidden="true" />
          ) : (
            <TriangleAlert className="size-3.5 shrink-0 text-error" aria-hidden="true" />
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium text-foreground">{task.name}</div>
            <div
              className={isRunning ? 'truncate text-[11px] text-muted-foreground' : 'truncate text-[11px] text-error'}>
              {subtitle}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {!isRunning ? (
            <>
              <Tooltip content={t('common.retry')}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`${t('common.retry')} ${task.name}`}
                  onClick={() => workspaceCreationTaskService.retryTask(task.id)}
                  className="size-6 text-muted-foreground hover:text-foreground">
                  <RotateCcw className="size-3.5" aria-hidden="true" />
                </Button>
              </Tooltip>
              <Tooltip content={t('common.edit')}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`${t('common.edit')} ${task.name}`}
                  onClick={() => {
                    handleOpenChange(false)
                    workspaceCreationTaskService.requestEditTask(task.id)
                  }}
                  className="size-6 text-muted-foreground hover:text-foreground">
                  <Pencil className="size-3.5" aria-hidden="true" />
                </Button>
              </Tooltip>
            </>
          ) : null}
          <Tooltip content={t('agent.workspace.create.task.logs')}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={`${t('agent.workspace.create.task.logs')} ${task.name}`}
              onClick={() => {
                workspaceCreationTaskService.focusTask(task.id)
                handleOpenChange(false)
              }}
              className="size-6 text-muted-foreground hover:text-foreground">
              <Terminal className="size-3.5" aria-hidden="true" />
            </Button>
          </Tooltip>
          <Tooltip content={isRunning ? t('common.cancel') : t('common.close')}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={isRunning && task.phase === 'registering'}
              aria-label={`${isRunning ? t('common.cancel') : t('common.close')} ${task.name}`}
              onClick={() => {
                if (isRunning) {
                  workspaceCreationTaskService.cancelTask(task.id)
                } else {
                  workspaceCreationTaskService.dismissTask(task.id)
                }
              }}
              className="size-6 text-muted-foreground hover:text-foreground">
              <X className="size-3.5" aria-hidden="true" />
            </Button>
          </Tooltip>
        </div>
      </div>
    )
  }

  const renderWorkspaceRow = (workspace: AgentWorkspaceEntity) => {
    const selected = workspace.id === selectedId

    return (
      <div key={workspace.id} className="py-0.5">
        <ModelSelectorRow
          selected={selected}
          showSelectedIndicator={selected}
          leading={
            <WorkspaceIcon
              workspaceId={workspace.type === AGENT_WORKSPACE_TYPE.USER ? workspace.id : undefined}
              icon={workspace.icon}
              current={selected}
              size={16}
              className="text-muted-foreground"
            />
          }
          actions={
            <ModelSelectorRowActionButton
              disabled={disabled}
              aria-label={t('agent.session.workdir.delete.trigger')}
              onMouseEnter={preloadWorkspaceDeleteConfirmDialog}
              onFocus={preloadWorkspaceDeleteConfirmDialog}
              onClick={() => handleRequestDeleteWorkspace(workspace)}>
              <Trash2 className="size-3.5" />
            </ModelSelectorRowActionButton>
          }
          onSelect={() => void handleSelectWorkspace(workspace.id)}
          rootProps={{ 'data-option-row': workspace.id, className: 'pr-1' }}
          optionProps={{
            'aria-selected': selected,
            'data-option-id': workspace.id
          }}>
          <span className="truncate text-foreground">{workspace.name}</span>
        </ModelSelectorRow>
      </div>
    )
  }

  const workspaceListContent = (
    <>
      {activeTasks.length > 0 ? (
        <div
          data-testid="workspace-selector-tasks"
          className={filteredWorkspaces.length > 0 ? 'mb-1.5 border-b border-border-subtle pb-1.5' : ''}>
          <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
            {t('agent.workspace.create.task.section_in_progress')}
          </div>
          {activeTasks.map(renderTaskRow)}
        </div>
      ) : null}
      {isLoading ? null : filteredWorkspaces.length === 0 ? (
        activeTasks.length === 0 ? (
          <EmptyState
            compact
            description={t('agent.session.workspace_selector.empty_text')}
            className="min-h-full px-3 py-4"
          />
        ) : null
      ) : (
        filteredWorkspaces.map(renderWorkspaceRow)
      )}
    </>
  )

  return (
    <>
      <Selector.Root open={open} onOpenChange={handleOpenChange}>
        <Selector.Trigger>{trigger}</Selector.Trigger>
        <Selector.Content
          width={320}
          side={side}
          align={align}
          sideOffset={sideOffset ?? 6}
          className="min-w-[280px]"
          mountStrategy={mountStrategy}
          contentHeight={DEFAULT_SELECTOR_CONTENT_HEIGHT}>
          <Selector.Search
            value={searchValue}
            onChange={setSearchValue}
            placeholder={t('agent.session.workspace_selector.search_placeholder')}
            clearLabel={t('common.clear')}
            ariaControls={listboxId}
          />
          <Selector.Body>
            <WorkspaceListBody listboxId={listboxId} listRef={listRef}>
              {workspaceListContent}
            </WorkspaceListBody>
          </Selector.Body>
          <Selector.Footer className="p-1">
            <Selector.Action
              icon={<FolderPlus size={14} className="shrink-0" />}
              disabled={disabled}
              onClick={handleOpenCreateDialog}>
              {t('agent.session.workspace_selector.create_new')}
            </Selector.Action>
            <Selector.SelectableAction
              icon={<CircleSlash size={14} className="shrink-0" />}
              selected={selectedId === null}
              onClick={() => void handleSelectWorkspace(null)}>
              {t('agent.session.workspace_selector.no_project')}
            </Selector.SelectableAction>
          </Selector.Footer>
        </Selector.Content>
      </Selector.Root>

      {isCreateDialogPresent ? (
        <Suspense fallback={null}>
          <WorkspaceCreateDialog
            open={createDialogOpen}
            onOpenChange={setCreateDialogOpen}
            onCreated={handleWorkspaceCreated}
            shouldAutoSelectCreated={shouldAutoSelectCreated}
          />
        </Suspense>
      ) : null}

      {retainedDeletingWorkspace ? (
        <Suspense fallback={null}>
          <WorkspaceDeleteConfirmDialog
            workspace={retainedDeletingWorkspace}
            open={deletingWorkspace !== null}
            onDeleted={handleWorkspaceDeleted}
            onClose={() => setDeletingWorkspace(null)}
          />
        </Suspense>
      ) : null}
    </>
  )
}
