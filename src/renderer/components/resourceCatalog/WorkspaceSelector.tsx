import { CircleSlash, FolderPlus, Trash2 } from 'lucide-react'
import { lazy, type ReactElement, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { EmptyState, ScrollArea } from '@cherrystudio/ui'
import { ModelSelectorRow, ModelSelectorRowActionButton } from '@renderer/components/ModelSelector'
import { WorkspaceIcon } from '@renderer/components/resourceCatalog/WorkspaceIcon'
import {
  DEFAULT_SELECTOR_CONTENT_HEIGHT,
  SelectorShell,
  type SelectorShellMountStrategy,
  type SelectorShellProps
} from '@renderer/components/SelectorShell'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { useExitPresence } from '@renderer/hooks/useExitPresence'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'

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
  side?: SelectorShellProps['side']
  align?: SelectorShellProps['align']
  sideOffset?: SelectorShellProps['sideOffset']
  mountStrategy?: SelectorShellMountStrategy
  disabled?: boolean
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

  const { data: workspaces, isLoading, refetch } = useQuery('/agent-workspaces')
  useDataChange('/agent-workspaces', () => void refetch())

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

  const selectedId = value ?? null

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
    handleOpenChange(false)
    setCreateDialogOpen(true)
  }, [handleOpenChange])

  const handleWorkspaceCreated = useCallback(
    async (workspace: AgentWorkspaceEntity) => {
      await onChange(workspace.id)
    },
    [onChange]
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

  const renderWorkspaceRow = (workspace: AgentWorkspaceEntity) => {
    const selected = workspace.id === selectedId

    return (
      <div key={workspace.id} className="py-0.5">
        <ModelSelectorRow
          selected={selected}
          showSelectedIndicator={selected}
          leading={<WorkspaceIcon icon={workspace.icon} size={16} className="text-muted-foreground" />}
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

  const workspaceListContent = isLoading ? null : filteredWorkspaces.length === 0 ? (
    <EmptyState
      compact
      description={t('agent.session.workspace_selector.empty_text')}
      className="min-h-full px-3 py-4"
    />
  ) : (
    filteredWorkspaces.map(renderWorkspaceRow)
  )

  return (
    <>
      <SelectorShell
        trigger={trigger}
        open={open}
        onOpenChange={handleOpenChange}
        width={320}
        side={side}
        align={align}
        sideOffset={sideOffset ?? 6}
        contentClassName="min-w-[280px]"
        mountStrategy={mountStrategy}
        contentHeight={DEFAULT_SELECTOR_CONTENT_HEIGHT}
        search={{
          value: searchValue,
          onChange: setSearchValue,
          placeholder: t('agent.session.workspace_selector.search_placeholder'),
          ariaControls: listboxId
        }}
        bottomAction={[
          {
            icon: <FolderPlus size={14} className="shrink-0" />,
            label: t('agent.session.workspace_selector.create_new'),
            disabled,
            onClick: handleOpenCreateDialog
          },
          {
            type: 'selectable',
            icon: <CircleSlash size={14} className="shrink-0" />,
            label: t('agent.session.workspace_selector.no_project'),
            selected: selectedId === null,
            onClick: () => void handleSelectWorkspace(null)
          }
        ]}>
        {({ availableListHeight }) => {
          const listHeight = availableListHeight ?? DEFAULT_MIN_LIST_HEIGHT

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
              style={{ height: listHeight }}>
              {workspaceListContent}
            </ScrollArea>
          )
        }}
      </SelectorShell>

      {isCreateDialogPresent ? (
        <Suspense fallback={null}>
          <WorkspaceCreateDialog
            open={createDialogOpen}
            onOpenChange={setCreateDialogOpen}
            onCreated={handleWorkspaceCreated}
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
