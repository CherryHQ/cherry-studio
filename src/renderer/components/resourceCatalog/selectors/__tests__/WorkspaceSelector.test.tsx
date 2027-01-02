import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import type * as ReactI18next from 'react-i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import enUs from '@renderer/i18n/locales/en-us.json'
import {
  type AgentWorkspaceSourceDraft,
  type AgentWorkspaceSourceProps,
  agentWorkspaceSourceSlot
} from '@renderer/utils/agentPluginSlots'
import { defineUiPlugin } from '@renderer/utils/pluginUi'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

const {
  closeConversationTabsMock,
  createEmptyWorkspaceMock,
  createWorkspaceMock,
  deleteWorkspaceMock,
  getCreateDefaultsMock,
  invalidateCacheMock,
  ipcRequestMock,
  refetchReferencesMock,
  refetchWorkspacesMock,
  selectFolderMock,
  toastErrorMock,
  toastSuccessMock,
  updateWorkspaceMock,
  useMutationMock,
  useQueryMock
} = vi.hoisted(() => ({
  closeConversationTabsMock: vi.fn(),
  createEmptyWorkspaceMock: vi.fn(),
  createWorkspaceMock: vi.fn(),
  deleteWorkspaceMock: vi.fn(),
  getCreateDefaultsMock: vi.fn(),
  invalidateCacheMock: vi.fn(),
  ipcRequestMock: vi.fn(),
  refetchReferencesMock: vi.fn(),
  refetchWorkspacesMock: vi.fn(),
  selectFolderMock: vi.fn(),
  toastErrorMock: vi.fn(),
  toastSuccessMock: vi.fn(),
  updateWorkspaceMock: vi.fn(),
  useMutationMock: vi.fn(),
  useQueryMock: vi.fn()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof CherryStudioUi>()
  return actual
})

vi.mock('@renderer/data/hooks/useDataApi', async () => ({
  invalidateDataApiCache: invalidateCacheMock,
  useDataChange: (await import('@renderer/data/hooks/useDataChange')).useDataChange,
  useInvalidateCache: () => invalidateCacheMock,
  useMutation: useMutationMock,
  useQuery: useQueryMock
}))

vi.mock('@renderer/hooks/tab', () => ({
  useCloseConversationTabs: () => closeConversationTabsMock
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: ipcRequestMock, on: vi.fn(() => () => undefined) }
}))

vi.mock('@renderer/services/toast', () => ({
  toast: {
    error: toastErrorMock,
    success: toastSuccessMock
  }
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactI18next>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: { count?: number; name?: string; max?: number; defaultValue?: string }) => {
        const translations: Record<string, string> = {
          'agent.session.new': 'New task',
          'agent.session.workdir.delete.channels_count': `${options?.count} channels`,
          'agent.session.workdir.delete.channels_empty': 'No channels will be changed.',
          'agent.session.workdir.delete.channels_title': 'Channels changed to no work directory',
          'agent.session.workdir.delete.disk_preserved': 'The folder on disk and its files will not be deleted.',
          'agent.session.workdir.delete.more_count': `…and ${options?.count} more items`,
          'agent.session.workdir.delete.preview': `Deleting “${options?.name}” shows every impact.`,
          'agent.session.workdir.delete.preview_failed': 'The deletion impact could not be loaded',
          'agent.session.workdir.delete.preview_loading': 'Loading deletion impact…',
          'agent.session.workdir.delete.sessions_count': `${options?.count} sessions`,
          'agent.session.workdir.delete.sessions_empty': 'No sessions will be deleted.',
          'agent.session.workdir.delete.sessions_title': 'Sessions to be deleted',
          'agent.session.workdir.delete.tasks_count': `${options?.count} scheduled tasks`,
          'agent.session.workdir.delete.tasks_empty': 'No scheduled tasks will be changed.',
          'agent.session.workdir.delete.tasks_title': 'Scheduled tasks changed to no work directory',
          'agent.session.workdir.delete.title': 'Delete work directory',
          'agent.session.workdir.delete.trigger': 'Delete work directory',
          'agent.session.workspace_selector.create_failed': 'Failed to add work directory',
          'agent.session.workspace_selector.create_new': 'Add new work directory',
          'agent.session.workspace_selector.empty_text': 'No work directories',
          'agent.session.workspace_selector.no_project': 'No work directory',
          'agent.session.workspace_selector.search_placeholder': 'Search work directories',
          'agent.session.workspace_selector.select_failed': 'Failed to select folder',
          'agent.workspace.create.empty.error.already_exists':
            'A folder with this name already exists at the selected location',
          'agent.workspace.create.empty.error.git_unavailable':
            'Git is unavailable. Turn off Git initialization or install Git first.',
          'agent.workspace.create.empty.git_unavailable': 'Git not detected',
          'agent.workspace.create.empty.init_git_description': 'Enables worktrees and change review',
          'agent.workspace.create.empty.init_git_label': 'Initialize Git repository',
          'agent.workspace.create.empty.invalid_name':
            'Project name cannot contain path separators or invalid filename characters',
          'agent.workspace.create.empty.location_label': 'Location',
          'agent.workspace.create.empty.name_too_long': enUs['agent.workspace.create.empty.name_too_long'].replace(
            '{{max}}',
            String(options?.max ?? '')
          ),
          'agent.workspace.create.icon_aria': 'Choose project icon',
          'agent.workspace.create.icon_reset': 'Reset to default folder icon',
          'agent.workspace.create.icon_tab_emoji': 'Emoji',
          'agent.workspace.create.icon_tab_icons': 'Icons',
          'agent.workspace.create.local_folder_placeholder': 'Select a folder on this computer',
          'agent.workspace.create.name_label': 'Project name',
          'agent.workspace.create.name_placeholder': 'Enter project name',
          'agent.workspace.create.source.empty_project': 'Empty project',
          'agent.workspace.create.source.local_folder': 'Local folder',
          'agent.workspace.create.submit': 'Create project',
          'agent.workspace.create.task.copy_logs': 'Copy logs',
          'agent.workspace.create.task.created': `Created ${options && 'name' in options ? String((options as { name?: string }).name) : ''}`,
          'agent.workspace.create.task.creating': `Creating ${options && 'name' in options ? String((options as { name?: string }).name) : ''}`,
          'agent.workspace.create.task.error.auth': 'Authentication failed',
          'agent.workspace.create.task.error.branch_not_found': 'Branch not found',
          'agent.workspace.create.task.error.conflict': 'Directory conflict',
          'agent.workspace.create.task.error.disk': 'Disk full',
          'agent.workspace.create.task.error.network': 'Network error',
          'agent.workspace.create.task.error.timeout': 'Timed out',
          'agent.workspace.create.task.error.unavailable': 'Tool unavailable',
          'agent.workspace.create.task.error.unknown': 'Failed to prepare repository',
          'agent.workspace.create.task.failed': `Failed to create ${options && 'name' in options ? String((options as { name?: string }).name) : ''}`,
          'agent.workspace.create.task.logs': 'Logs',
          'agent.workspace.create.task.logs_empty': 'No log output yet.',
          'agent.workspace.create.task.registering': 'Finishing project setup…',
          'agent.workspace.create.task.section_in_progress': 'In progress',
          'agent.workspace.create.task.starting': 'Preparing repository…',
          'agent.workspace.create.task.switch_to': 'Switch',
          'agent.workspace.create.title': 'Create project',
          'code.select_folder': 'Select folder',
          'common.cancel': 'Cancel',
          'common.close': 'Close',
          'common.copied': 'Copied',
          'common.copy': 'Copy',
          'common.delete': 'Delete',
          'common.delete_success': 'Deleted',
          'common.edit': 'Edit',
          'common.loading': 'Loading...',
          'common.retry': 'Retry',
          'common.unnamed': 'Unnamed'
        }
        return translations[key] ?? options?.defaultValue ?? key
      }
    })
  }
})

import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { workspaceCreationTaskService } from '@renderer/services/WorkspaceCreationTaskService'

import { WorkspaceCreationTaskDock } from '../../WorkspaceCreationTaskDock'
import { WorkspaceSelector } from '../../WorkspaceSelector'

const WORKSPACES = [
  {
    id: 'workspace-alpha',
    name: 'cherry-studio',
    path: '/Users/jd/cherry-studio',
    type: 'user',
    orderKey: 'a0',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  },
  {
    id: 'workspace-beta',
    name: 'cherry-studio-1',
    path: '/Users/jd/projects/cherry-studio-1',
    type: 'user',
    orderKey: 'a1',
    createdAt: '2026-01-02T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z'
  }
]

const CREATED_WORKSPACE = {
  id: 'workspace-created',
  name: 'new-project',
  path: '/Users/jd/new-project',
  type: 'user',
  orderKey: 'a2',
  createdAt: '2026-01-03T00:00:00.000Z',
  updatedAt: '2026-01-03T00:00:00.000Z'
}

const SESSIONS = [
  {
    id: 'session-alpha-recent',
    agentId: 'agent-1',
    name: 'Fix workspace selector',
    isNameManuallyEdited: false,
    workspaceId: 'workspace-alpha',
    workspace: WORKSPACES[0],
    orderKey: 'a0',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-04T00:00:00.000Z'
  },
  {
    id: 'session-alpha-older',
    agentId: 'agent-1',
    name: 'Review delete dialog',
    isNameManuallyEdited: true,
    workspaceId: 'workspace-alpha',
    workspace: WORKSPACES[0],
    orderKey: 'a1',
    createdAt: '2026-01-02T00:00:00.000Z',
    updatedAt: '2026-01-03T00:00:00.000Z'
  },
  {
    id: 'session-beta',
    agentId: 'agent-1',
    name: 'Unrelated session',
    isNameManuallyEdited: false,
    workspaceId: 'workspace-beta',
    workspace: WORKSPACES[1],
    orderKey: 'a2',
    createdAt: '2026-01-03T00:00:00.000Z',
    updatedAt: '2026-01-05T00:00:00.000Z'
  }
]

const REFERENCES = {
  sessions: {
    items: SESSIONS.slice(0, 2).map(({ id, name }) => ({ id, name })),
    total: 5
  },
  channels: {
    items: [{ id: 'channel-alpha', name: 'Release bot' }],
    total: 1
  },
  tasks: {
    items: [{ id: 'task-alpha', name: 'Nightly review' }],
    total: 1
  }
}

let referencesQueryResult: {
  data: typeof REFERENCES | undefined
  isLoading: boolean
  isRefreshing: boolean
  error: Error | undefined
  refetch: typeof refetchReferencesMock
  mutate: ReturnType<typeof vi.fn>
}

beforeAll(async () => {
  await i18next.changeLanguage('en-us')
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  if (!HTMLElement.prototype.hasPointerCapture) {
    HTMLElement.prototype.hasPointerCapture = () => false
  }
  if (!HTMLElement.prototype.releasePointerCapture) {
    HTMLElement.prototype.releasePointerCapture = () => {}
  }
  if (!HTMLElement.prototype.setPointerCapture) {
    HTMLElement.prototype.setPointerCapture = () => {}
  }
  HTMLElement.prototype.scrollIntoView = () => {}
})

beforeEach(() => {
  referencesQueryResult = {
    data: REFERENCES,
    isLoading: false,
    isRefreshing: false,
    error: undefined,
    refetch: refetchReferencesMock,
    mutate: vi.fn()
  }
  useQueryMock.mockImplementation((path: string) => {
    if (path === '/agent-workspaces/:workspaceId/references') return referencesQueryResult
    return {
      data: WORKSPACES,
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      refetch: refetchWorkspacesMock,
      mutate: vi.fn()
    }
  })
  useMutationMock.mockImplementation((method: string, path: string) => {
    if (method === 'DELETE' && path === '/agent-workspaces/:workspaceId') {
      return {
        trigger: deleteWorkspaceMock,
        isLoading: false,
        error: undefined
      }
    }
    if (method === 'PATCH' && path === '/agent-workspaces/:workspaceId') {
      return {
        trigger: updateWorkspaceMock,
        isLoading: false,
        error: undefined
      }
    }

    return {
      trigger: createWorkspaceMock,
      isLoading: false,
      error: undefined
    }
  })
  createWorkspaceMock.mockImplementation(async (input?: { name?: string; icon?: string | null }) => ({
    ...CREATED_WORKSPACE,
    name: input?.name ?? CREATED_WORKSPACE.name,
    icon: input?.icon ?? null
  }))
  getCreateDefaultsMock.mockResolvedValue({
    defaultProjectsDir: '/Users/jd/.cherrystudio/projects',
    gitAvailable: true
  })
  createEmptyWorkspaceMock.mockImplementation(
    async (input?: { parentDir?: string; name?: string; icon?: string | null }) => ({
      ...CREATED_WORKSPACE,
      id: 'ws-empty-created',
      name: input?.name ?? 'empty-project',
      path: `${input?.parentDir ?? '/Users/jd/.cherrystudio/projects'}/${input?.name ?? 'empty-project'}`,
      icon: input?.icon ?? null
    })
  )
  updateWorkspaceMock.mockResolvedValue({ ...CREATED_WORKSPACE })
  deleteWorkspaceMock.mockResolvedValue({ deletedIds: ['session-alpha-recent', 'session-alpha-older'] })
  ipcRequestMock.mockImplementation((route, input) => {
    if (route === 'file.select_folder') return selectFolderMock(input)
    if (route === 'ai.agent.workspace.register') return createWorkspaceMock(input)
    if (route === 'ai.agent.workspace.get_create_defaults') return getCreateDefaultsMock(input)
    if (route === 'ai.agent.workspace.create_empty') return createEmptyWorkspaceMock(input)
    return deleteWorkspaceMock({ params: { workspaceId: input.workspaceId } })
  })
  invalidateCacheMock.mockResolvedValue(undefined)
  refetchReferencesMock.mockResolvedValue(undefined)
  refetchWorkspacesMock.mockResolvedValue(undefined)
  selectFolderMock.mockResolvedValue(null)
})

afterEach(() => {
  workspaceCreationTaskService.reset()
  cleanup()
  MockUseDataApiUtils.resetMocks()
  vi.clearAllMocks()
})

function renderSelector(onChange = vi.fn()) {
  render(<WorkspaceSelector trigger={<button type="button">Open</button>} value={null} onChange={onChange} />)
  return { onChange }
}

function openPopover() {
  fireEvent.click(screen.getByRole('button', { name: 'Open' }))
}

describe('WorkspaceSelector', () => {
  it('refreshes the open list after a workspace membership notification', async () => {
    const props = { trigger: <button type="button">Open</button>, value: null, onChange: vi.fn(), open: true }
    const view = render(<WorkspaceSelector {...props} />)
    expect(screen.getAllByRole('option')).toHaveLength(2)
    refetchWorkspacesMock.mockImplementationOnce(async () => {
      useQueryMock.mockReturnValue({ data: [WORKSPACES[1]], refetch: refetchWorkspacesMock, isLoading: false })
      view.rerender(<WorkspaceSelector {...props} />)
    })
    await act(async () => {
      MockUseDataApiUtils.emitDataChange([{ endpoint: '/agent-workspaces', kind: 'membership' }])
    })
    expect(screen.getAllByRole('option')).toHaveLength(1)
    expect(screen.getByRole('option')).toHaveTextContent('cherry-studio-1')
  })

  it('loads workspaces and renders folder rows', () => {
    renderSelector()
    openPopover()

    const options = screen.getAllByRole('option')
    expect(options[0]).toHaveTextContent('cherry-studio')
    expect(options[1]).toHaveTextContent('cherry-studio-1')
  })

  it('renders and selects the no-project option', async () => {
    const onChange = vi.fn()
    render(
      <WorkspaceSelector trigger={<button type="button">Open</button>} value="workspace-alpha" onChange={onChange} />
    )
    openPopover()

    const noProjectButton = screen.getByRole('button', { name: 'No work directory' })

    fireEvent.click(noProjectButton)

    await waitFor(() => expect(onChange).toHaveBeenCalledWith(null))
  })

  it('scrolls the selected workspace to the start when opened', async () => {
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {})
    const onChange = vi.fn()
    render(
      <WorkspaceSelector
        trigger={<button type="button">Open</button>}
        value="workspace-beta"
        onChange={onChange}
        mountStrategy="lazy-keep"
      />
    )

    openPopover()

    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' }))
    scrollIntoView.mockRestore()
  })

  it('reveals the active row on Home and when a filter replaces it at the same index', async () => {
    const user = userEvent.setup()
    const { onChange } = renderSelector()
    await user.click(screen.getByRole('button', { name: 'Open' }))
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {})
    const revealed = (name: string) => {
      const option = screen.getByRole('option', { name })
      return scroll.mock.contexts.some((row) => row instanceof HTMLElement && row.contains(option))
    }
    try {
      await user.keyboard('{Home}')
      expect(revealed('cherry-studio')).toBe(true)
      scroll.mockClear()
      await user.keyboard('p')
      expect(revealed('cherry-studio-1')).toBe(true)
      expect(onChange).not.toHaveBeenCalled()
    } finally {
      scroll.mockRestore()
    }
  })

  it('selects the clicked project by id', async () => {
    const user = userEvent.setup()
    const { onChange } = renderSelector()
    await user.click(screen.getByRole('button', { name: 'Open' }))
    await user.click(screen.getByRole('option', { name: 'cherry-studio-1' }))
    expect(onChange).toHaveBeenCalledExactlyOnceWith('workspace-beta')
  })

  it('opens only the active filtered project on Enter and ignores IME confirmation', async () => {
    const user = userEvent.setup()
    const { onChange } = renderSelector()
    await user.click(screen.getByRole('button', { name: 'Open' }))
    const search = screen.getByRole('textbox', { name: 'Search work directories' })
    const getTarget = () => screen.getByRole('option', { name: 'cherry-studio-1' })
    await user.keyboard('{ArrowDown}')
    expect(search).toHaveAttribute('aria-activedescendant', getTarget().id)
    await user.type(search, 'projects')
    await user.keyboard('{ArrowDown}')
    expect(search).toHaveFocus()
    const list = screen.getByRole('listbox')
    expect(search).toHaveAttribute('aria-controls', list.id)
    expect(screen.queryByRole('option', { name: 'cherry-studio' })).not.toBeInTheDocument()
    expect(search).toHaveAttribute('aria-activedescendant', getTarget().id)
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(search, { key: 'Enter', keyCode: 229 })
    expect(onChange).not.toHaveBeenCalled()
    await user.keyboard('{Enter}')
    expect(onChange).toHaveBeenCalledExactlyOnceWith('workspace-beta')
  })

  it('ignores keyboard selection while disabled and closes on Enter for the current project', async () => {
    const user = userEvent.setup()
    const props = {
      trigger: <button type="button">Open</button>,
      open: true,
      value: 'workspace-beta',
      onChange: vi.fn(),
      onOpenChange: vi.fn()
    }
    const view = render(<WorkspaceSelector {...props} disabled />)
    const search = screen.getByRole('textbox', { name: 'Search work directories' })
    await user.click(search)
    await user.keyboard('{ArrowDown}{Enter}')
    expect(props.onOpenChange).not.toHaveBeenCalled()
    expect(props.onChange).not.toHaveBeenCalled()
    expect(search).not.toHaveAttribute('aria-activedescendant')

    view.rerender(<WorkspaceSelector {...props} />)
    const current = screen.getByRole('option', { name: 'cherry-studio-1' })
    expect(search).toHaveAttribute('aria-activedescendant', current.id)
    await user.keyboard('{Enter}')
    expect(props.onOpenChange).toHaveBeenCalledWith(false)
    expect(props.onChange).not.toHaveBeenCalled()
  })

  it('does nothing when the create project dialog is canceled', async () => {
    const user = userEvent.setup()
    const { onChange } = renderSelector()
    openPopover()

    await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Select folder' }))
    await waitFor(() => expect(selectFolderMock).toHaveBeenCalledWith({ canCreateDirectory: true }))
    expect(screen.getByRole('button', { name: 'Create project' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(createWorkspaceMock).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('creates and selects a workspace without an extra list refetch', async () => {
    const user = userEvent.setup()
    selectFolderMock.mockResolvedValue('/Users/jd/new-project')
    const { onChange } = renderSelector()
    openPopover()

    await waitFor(() => expect(refetchWorkspacesMock).toHaveBeenCalledOnce())
    refetchWorkspacesMock.mockClear()

    await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
    await screen.findByRole('dialog')

    await user.click(screen.getByRole('button', { name: 'Select folder' }))
    await waitFor(() => expect(screen.getByLabelText('Project name')).toHaveValue('new-project'))

    await user.click(screen.getByRole('button', { name: 'Create project' }))

    await waitFor(() =>
      expect(ipcRequestMock).toHaveBeenCalledWith('ai.agent.workspace.register', {
        path: '/Users/jd/new-project',
        name: 'new-project',
        icon: null
      })
    )
    expect(updateWorkspaceMock).not.toHaveBeenCalled()
    expect(refetchWorkspacesMock).not.toHaveBeenCalled()
    expect(invalidateCacheMock).toHaveBeenCalledWith('/agent-workspaces')
    expect(invalidateCacheMock).toHaveBeenCalledWith('/agent-sessions')
    expect(onChange).toHaveBeenCalledWith('workspace-created')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('explains an installation-directory rejection without changing the selected workspace', async () => {
    const user = userEvent.setup()
    selectFolderMock.mockResolvedValue('/opt/cherry/work')
    createWorkspaceMock.mockRejectedValueOnce(
      new IpcError(aiErrorCodes.AI_AGENT_WORKSPACE_INSTALL_DIRECTORY, 'internal', {
        workspacePath: '/opt/cherry/work',
        installDirectory: '/opt/cherry'
      })
    )
    const { onChange } = renderSelector()
    openPopover()

    await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
    await screen.findByRole('dialog')
    await user.click(screen.getByRole('button', { name: 'Select folder' }))
    await waitFor(() => expect(screen.getByLabelText('Project name')).toHaveValue('work'))

    await user.click(screen.getByRole('button', { name: 'Create project' }))
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        'This folder is inside the Cherry Studio installation directory (/opt/cherry), which in-app upgrades replace. Choose a folder outside it.'
      )
    )
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
    expect(invalidateCacheMock).not.toHaveBeenCalled()
  })

  it('preserves the selection and allows retry after registration is rejected', async () => {
    const user = userEvent.setup()
    selectFolderMock.mockResolvedValue('/Users/jd/new-project')
    createWorkspaceMock.mockRejectedValueOnce(new Error('Workspace storage is in use'))
    const { onChange } = renderSelector()
    openPopover()

    await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
    await screen.findByRole('dialog')
    await user.click(screen.getByRole('button', { name: 'Select folder' }))
    await waitFor(() => expect(screen.getByLabelText('Project name')).toHaveValue('new-project'))

    await user.click(screen.getByRole('button', { name: 'Create project' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Failed to add work directory'))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
    expect(invalidateCacheMock).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Create project' }))
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('workspace-created'))
  })

  it('supports custom project name and icon selection including PATCH updates for existing paths', async () => {
    const user = userEvent.setup()
    selectFolderMock.mockResolvedValue('/Users/jd/new-project')
    createWorkspaceMock.mockResolvedValueOnce({
      ...CREATED_WORKSPACE,
      name: 'existing-name',
      icon: null
    })
    updateWorkspaceMock.mockResolvedValueOnce({
      ...CREATED_WORKSPACE,
      name: 'My Rocket Project',
      icon: 'lucide:rocket'
    })

    const { onChange } = renderSelector()
    openPopover()

    await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
    await screen.findByRole('dialog')

    await user.click(screen.getByRole('button', { name: 'Select folder' }))
    const nameInput = screen.getByLabelText('Project name')
    await waitFor(() => expect(nameInput).toHaveValue('new-project'))
    await user.clear(nameInput)
    await user.type(nameInput, 'My Rocket Project')

    await user.click(screen.getByRole('button', { name: 'Choose project icon' }))
    await user.click(await screen.findByRole('radio', { name: 'rocket' }))

    await user.click(screen.getByRole('button', { name: 'Create project' }))

    await waitFor(() =>
      expect(ipcRequestMock).toHaveBeenCalledWith('ai.agent.workspace.register', {
        path: '/Users/jd/new-project',
        name: 'My Rocket Project',
        icon: 'lucide:rocket'
      })
    )
    expect(updateWorkspaceMock).toHaveBeenCalledWith({
      params: { workspaceId: 'workspace-created' },
      body: { name: 'My Rocket Project', icon: 'lucide:rocket' }
    })
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('workspace-created'))
  })

  it('renders and selects a workspace with a fixed emoji', async () => {
    const user = userEvent.setup()
    useQueryMock.mockImplementation((path: string) => {
      if (path === '/agent-workspaces/:workspaceId/references') return referencesQueryResult
      return {
        data: [{ ...WORKSPACES[0], icon: 'emoji:🚀' }, WORKSPACES[1]],
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        refetch: refetchWorkspacesMock,
        mutate: vi.fn()
      }
    })

    const { onChange } = renderSelector()
    await user.click(screen.getByRole('button', { name: 'Open' }))
    const project = screen.getByRole('option', { name: 'cherry-studio' })
    expect(project).toHaveTextContent('🚀')
    await user.click(project)
    expect(onChange).toHaveBeenCalledExactlyOnceWith('workspace-alpha')
  })

  it('renders plugin agentWorkspaceSourceSlot tabs, syncs suggestedName, and aborts prepare on Cancel', async () => {
    const user = userEvent.setup()
    let activeAbortSignal: AbortSignal | undefined
    let resolvePendingPrepare: ((value: { path: string; suggestedName?: string }) => void) | undefined

    const MockSource = ({
      onDraftChange
    }: {
      readonly disabled?: boolean
      readonly onDraftChange: (draft: {
        canSubmit: boolean
        suggestedName?: string
        prepare: (signal: AbortSignal) => Promise<{ path: string; suggestedName?: string }>
      }) => void
    }) => (
      <button
        type="button"
        onClick={() =>
          onDraftChange({
            canSubmit: true,
            suggestedName: 'cloned-from-plugin',
            prepare: (signal) => {
              activeAbortSignal = signal
              return new Promise((resolve) => {
                resolvePendingPrepare = resolve
              })
            }
          })
        }>
        Ready source
      </button>
    )

    const disposable = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'test.source-plugin',
        setup(api) {
          api.contribute(agentWorkspaceSourceSlot, {
            id: 'mock-source',
            labelKey: 'mock.source.label',
            order: 5,
            component: MockSource
          })
        }
      })
    )

    try {
      const { onChange } = renderSelector()
      openPopover()

      await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
      await screen.findByRole('dialog')

      await user.click(screen.getByRole('tab', { name: /mock-source/ }))
      await user.click(screen.getByRole('button', { name: 'Ready source' }))
      await waitFor(() => expect(screen.getByLabelText('Project name')).toHaveValue('cloned-from-plugin'))

      await user.click(screen.getByRole('button', { name: 'Create project' }))
      await waitFor(() => expect(activeAbortSignal).toBeDefined())
      expect(activeAbortSignal?.aborted).toBe(false)

      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(activeAbortSignal?.aborted).toBe(true)
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(ipcRequestMock).not.toHaveBeenCalledWith('ai.agent.workspace.register', expect.anything())
      expect(onChange).not.toHaveBeenCalled()

      // Second attempt finishes prepare and creates workspace.
      resolvePendingPrepare = undefined
      activeAbortSignal = undefined
      openPopover()
      await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
      await user.click(await screen.findByRole('tab', { name: /mock-source/ }))
      await user.click(screen.getByRole('button', { name: 'Ready source' }))
      await user.click(screen.getByRole('button', { name: 'Create project' }))
      await waitFor(() => expect(resolvePendingPrepare).toBeDefined())
      resolvePendingPrepare!({
        path: '/Users/jd/.cherrystudio/repos/org/cloned-from-plugin',
        suggestedName: 'cloned-from-plugin'
      })

      await waitFor(() =>
        expect(ipcRequestMock).toHaveBeenCalledWith('ai.agent.workspace.register', {
          path: '/Users/jd/.cherrystudio/repos/org/cloned-from-plugin',
          name: 'cloned-from-plugin',
          icon: null
        })
      )
      await waitFor(() => expect(onChange).toHaveBeenCalledWith('workspace-created'))
    } finally {
      disposable.dispose()
    }
  })

  it('auto-applies valid plugin suggestedIcon and respects subsequent manual icon choices', async () => {
    const user = userEvent.setup()

    const AvatarSource = ({
      onDraftChange
    }: {
      readonly disabled?: boolean
      readonly onDraftChange: (draft: {
        canSubmit: boolean
        suggestedName?: string
        suggestedIcon?: string
        prepare: () => Promise<{ path: string; suggestedName?: string; suggestedIcon?: string }>
      }) => void
    }) => (
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() =>
            onDraftChange({
              canSubmit: true,
              suggestedName: 'lobehub',
              suggestedIcon: 'url:https://github.com/lobehub.png?size=64',
              prepare: async () => ({
                path: '/Users/jd/.cherrystudio/repos/lobehub/lobehub',
                suggestedName: 'lobehub',
                suggestedIcon: 'url:https://github.com/lobehub.png?size=64'
              })
            })
          }>
          Load first avatar
        </button>
        <button
          type="button"
          onClick={() =>
            onDraftChange({
              canSubmit: true,
              suggestedName: 'cherry-studio',
              suggestedIcon: 'url:https://github.com/CherryHQ.png?size=64',
              prepare: async () => ({
                path: '/Users/jd/.cherrystudio/repos/CherryHQ/cherry-studio',
                suggestedName: 'cherry-studio',
                suggestedIcon: 'url:https://github.com/CherryHQ.png?size=64'
              })
            })
          }>
          Load second avatar
        </button>
      </div>
    )

    const disposable = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'test.avatar-source-plugin',
        setup(api) {
          api.contribute(agentWorkspaceSourceSlot, {
            id: 'avatar-source',
            labelKey: 'avatar.source.label',
            order: 5,
            component: AvatarSource
          })
        }
      })
    )

    try {
      const { onChange } = renderSelector()
      openPopover()

      await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
      await user.click(await screen.findByRole('tab', { name: /avatar-source/ }))
      await user.click(screen.getByRole('button', { name: 'Load first avatar' }))

      const iconTrigger = screen.getByRole('button', { name: 'Choose project icon' })
      await waitFor(() => {
        const img = iconTrigger.querySelector('img')
        expect(img).toHaveAttribute('src', 'https://github.com/lobehub.png?size=64')
      })

      // Manually pick a lucide icon; a subsequent suggestedIcon must not overwrite it.
      await user.click(iconTrigger)
      await user.click(await screen.findByRole('radio', { name: 'rocket' }))
      await user.click(screen.getByRole('button', { name: 'Load second avatar' }))
      expect(iconTrigger.querySelector('img')).toBeNull()

      await user.click(screen.getByRole('button', { name: 'Create project' }))
      await waitFor(() =>
        expect(ipcRequestMock).toHaveBeenCalledWith('ai.agent.workspace.register', {
          path: '/Users/jd/.cherrystudio/repos/CherryHQ/cherry-studio',
          name: 'cherry-studio',
          icon: 'lucide:rocket'
        })
      )
      await waitFor(() => expect(onChange).toHaveBeenCalledWith('workspace-created'))

      // Second open without manual override keeps and submits suggestedIcon automatically.
      openPopover()
      await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
      await user.click(await screen.findByRole('tab', { name: /avatar-source/ }))
      await user.click(screen.getByRole('button', { name: 'Load first avatar' }))
      await waitFor(() => {
        const reopenedTrigger = screen.getByRole('button', { name: 'Choose project icon' })
        expect(reopenedTrigger.querySelector('img')).toHaveAttribute('src', 'https://github.com/lobehub.png?size=64')
      })
      await user.click(screen.getByRole('button', { name: 'Create project' }))
      await waitFor(() =>
        expect(ipcRequestMock).toHaveBeenCalledWith('ai.agent.workspace.register', {
          path: '/Users/jd/.cherrystudio/repos/lobehub/lobehub',
          name: 'lobehub',
          icon: 'url:https://github.com/lobehub.png?size=64'
        })
      )
    } finally {
      disposable.dispose()
    }
  })

  it('keeps the create project dialog open on overlay click until closed explicitly', async () => {
    const user = userEvent.setup()
    renderSelector()
    openPopover()

    await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
    await screen.findByRole('dialog')

    const overlay = document.querySelector('[data-slot="dialog-overlay"]')
    expect(overlay).toBeInTheDocument()

    fireEvent.pointerDown(overlay!)
    fireEvent.click(overlay!)
    await user.click(overlay!)
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('previews capped affected resource summaries before deleting a workspace', async () => {
    const user = userEvent.setup()
    const { onChange } = renderSelector()
    await user.click(screen.getByRole('button', { name: 'Open' }))

    screen.getAllByRole('button', { name: 'Delete work directory' })[0].focus()
    await user.keyboard('{Enter}')

    const dialog = await screen.findByRole('dialog')
    expect(onChange).not.toHaveBeenCalled()
    expect(dialog).toHaveTextContent('cherry-studio')
    expect(dialog).toHaveTextContent('5 sessions')
    expect(dialog).toHaveTextContent('Fix workspace selector')
    expect(dialog).toHaveTextContent('Review delete dialog')
    expect(dialog).not.toHaveTextContent('Unrelated session')
    expect(dialog).toHaveTextContent('…and 3 more items')
    expect(dialog).toHaveTextContent('1 channels')
    expect(dialog).toHaveTextContent('Release bot')
    expect(dialog).toHaveTextContent('1 scheduled tasks')
    expect(dialog).toHaveTextContent('Nightly review')
    expect(dialog).toHaveTextContent('/Users/jd/cherry-studio')
    expect(screen.getByRole('list', { name: 'Sessions to be deleted' })).toHaveAttribute('tabindex', '0')

    await user.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() =>
      expect(deleteWorkspaceMock).toHaveBeenCalledWith({ params: { workspaceId: 'workspace-alpha' } })
    )
    expect(closeConversationTabsMock).toHaveBeenCalledWith('agents', ['session-alpha-recent', 'session-alpha-older'])
    expect(invalidateCacheMock).toHaveBeenCalledWith([
      '/agent-sessions/session-alpha-recent',
      '/agent-sessions/session-alpha-older'
    ])
    expect(toastSuccessMock).toHaveBeenCalledWith('Deleted')
  })

  it('resets the parent when the deleted workspace is selected', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(
      <WorkspaceSelector trigger={<button type="button">Open</button>} value="workspace-alpha" onChange={onChange} />
    )
    openPopover()

    await user.click(screen.getAllByRole('button', { name: 'Delete work directory' })[0])
    await user.click(await screen.findByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(onChange).toHaveBeenCalledWith(null))
  })

  it('does not allow confirmation while a cached impact is refreshing', async () => {
    referencesQueryResult = { ...referencesQueryResult, isRefreshing: true }
    const user = userEvent.setup()
    renderSelector()
    openPopover()

    await user.click(screen.getAllByRole('button', { name: 'Delete work directory' })[0])

    expect(await screen.findByRole('button', { name: 'Delete' })).toBeDisabled()
    expect(screen.getByText('Loading deletion impact…')).toBeInTheDocument()
  })

  it('keeps the dialog open and reports a failed deletion', async () => {
    const user = userEvent.setup()
    deleteWorkspaceMock.mockRejectedValueOnce(new Error('delete failed'))
    renderSelector()
    openPopover()

    await user.click(screen.getAllByRole('button', { name: 'Delete work directory' })[0])
    await user.click(await screen.findByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledOnce())
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('keeps preflight failures inline and completes immediately when preflight returns ready', async () => {
    const user = userEvent.setup()
    let rejectPreflight = true

    const MockBackgroundSource = ({ onDraftChange }: AgentWorkspaceSourceProps) => (
      <button
        type="button"
        onClick={() =>
          onDraftChange({
            canSubmit: true,
            suggestedName: 'ready-repo',
            executionMode: 'background',
            preflight: async () => {
              if (rejectPreflight) {
                throw new Error('Target directory already exists')
              }
              return {
                status: 'ready',
                path: '/Users/jd/.cherrystudio/repos/org/ready-repo',
                suggestedName: 'ready-repo'
              }
            },
            prepare: vi.fn()
          })
        }>
        Select ready repo
      </button>
    )

    const disposable = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'test.bg-preflight-plugin',
        setup(api) {
          api.contribute(agentWorkspaceSourceSlot, {
            id: 'bg-preflight',
            labelKey: 'bg.preflight.label',
            order: 5,
            component: MockBackgroundSource
          })
        }
      })
    )

    try {
      const onChange = vi.fn()
      render(
        <>
          <WorkspaceSelector trigger={<button type="button">Open</button>} value={null} onChange={onChange} />
          <WorkspaceCreationTaskDock />
        </>
      )
      openPopover()

      await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
      await user.click(await screen.findByRole('tab', { name: /bg-preflight/ }))
      await user.click(screen.getByRole('button', { name: 'Select ready repo' }))
      await user.click(screen.getByRole('button', { name: 'Create project' }))

      expect(await screen.findByRole('alert')).toHaveTextContent('Target directory already exists')
      expect(screen.getByRole('dialog')).toBeInTheDocument()
      expect(workspaceCreationTaskService.getSnapshot().tasks).toHaveLength(0)

      rejectPreflight = false
      await user.click(screen.getByRole('button', { name: 'Create project' }))

      await waitFor(() =>
        expect(ipcRequestMock).toHaveBeenCalledWith('ai.agent.workspace.register', {
          path: '/Users/jd/.cherrystudio/repos/org/ready-repo',
          name: 'ready-repo',
          icon: null
        })
      )
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(onChange).toHaveBeenCalledWith('workspace-created')
      expect(workspaceCreationTaskService.getSnapshot().tasks).toHaveLength(0)
    } finally {
      disposable.dispose()
    }
  })

  it('closes dialog immediately for background clone, streams dock/selector progress & logs, cancels, retries, and restores edit drafts', async () => {
    const user = userEvent.setup()
    const writeTextMock = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)

    type PendingPrepare = {
      signal: AbortSignal
      reportProgress?: NonNullable<Parameters<AgentWorkspaceSourceDraft['prepare']>[1]>['reportProgress']
      resolve: (value: { path: string; suggestedName?: string }) => void
      reject: (err: unknown) => void
    }
    const prepares: PendingPrepare[] = []

    const MockAsyncSource = ({ initialState, onDraftChange }: AgentWorkspaceSourceProps) => {
      const initialBranch =
        initialState && typeof initialState === 'object' && 'branch' in initialState
          ? String((initialState as { branch?: unknown }).branch ?? '')
          : 'initial-branch'
      return (
        <div>
          <span data-testid="restored-branch">{initialBranch}</span>
          <button
            type="button"
            onClick={() =>
              onDraftChange({
                canSubmit: true,
                suggestedName: 'async-repo',
                targetPathPreview: '/Users/jd/.cherrystudio/repos/org/async-repo',
                executionMode: 'background',
                formState: { branch: 'feat/custom-branch' },
                preflight: async () => ({ status: 'background' }),
                prepare: (signal, ctx) =>
                  new Promise((resolve, reject) => {
                    prepares.push({
                      signal,
                      reportProgress: ctx?.reportProgress,
                      resolve,
                      reject
                    })
                  })
              })
            }>
            Configure async repo
          </button>
        </div>
      )
    }

    const disposable = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'test.bg-async-plugin',
        setup(api) {
          api.contribute(agentWorkspaceSourceSlot, {
            id: 'bg-async',
            labelKey: 'bg.async.label',
            order: 5,
            component: MockAsyncSource
          })
        }
      })
    )

    try {
      const onChange = vi.fn()
      render(
        <>
          <WorkspaceSelector trigger={<button type="button">Open</button>} value={null} onChange={onChange} />
          <WorkspaceCreationTaskDock />
        </>
      )

      // 1. Submit background source -> modal closes right away and dock appears with progress & logs.
      await user.click(screen.getByRole('button', { name: 'Open' }))
      await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
      await user.click(await screen.findByRole('tab', { name: /bg-async/ }))
      await user.click(screen.getByRole('button', { name: 'Configure async repo' }))
      await user.click(screen.getByRole('button', { name: 'Create project' }))

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(await screen.findByText('Creating async-repo')).toBeInTheDocument()
      expect(prepares).toHaveLength(1)

      act(() => {
        prepares[0].reportProgress?.({
          statusLine: 'Receiving objects:  60%',
          percent: 60,
          logLines: ['Cloning into async-repo...']
        })
      })
      expect(screen.getByText('60%')).toBeInTheDocument()

      // Expand logs in dock & copy
      await user.click(screen.getByRole('button', { name: /Logs async-repo/i }))
      expect(screen.getByRole('log')).toHaveTextContent('Cloning into async-repo...')
      await user.click(screen.getByRole('button', { name: 'Copy logs' }))
      await waitFor(() =>
        expect(writeTextMock).toHaveBeenCalledWith(expect.stringContaining('Cloning into async-repo...'))
      )

      // Selector also displays the in-progress task section
      await user.click(screen.getByRole('button', { name: 'Open' }))
      expect(screen.getByTestId('workspace-selector-tasks')).toHaveTextContent('In progress')
      expect(screen.getByTestId('workspace-selector-tasks')).toHaveTextContent('async-repo')
      const search = screen.getByRole('textbox', { name: 'Search work directories' })
      await user.type(search, 'async-repo')
      await user.keyboard('{ArrowDown}{Enter}')
      expect(search).not.toHaveAttribute('aria-activedescendant')
      expect(onChange).not.toHaveBeenCalled()
      await user.clear(search)

      // Fail first attempt -> Retry -> Fail second attempt -> Edit -> Reopen pre-filled dialog -> Complete!
      act(() => {
        prepares[0].reject(new Error('fatal: Could not resolve host: github.com'))
      })
      expect(await screen.findByText('Failed to create async-repo')).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Retry' }))
      await waitFor(() => expect(prepares).toHaveLength(2))

      act(() => {
        prepares[1].reject(new Error('fatal: Remote branch feat/missing not found'))
      })
      expect(await screen.findByText('Branch not found')).toBeInTheDocument()

      // Click Edit -> opens Create Project dialog prefilled with saved formState and replaces failed task on resubmit
      await user.click(screen.getByRole('button', { name: 'Edit' }))
      const editDialog = await screen.findByRole('dialog')
      expect(editDialog).toHaveTextContent('feat/custom-branch')
      await user.click(screen.getByRole('button', { name: 'Configure async repo' }))
      await user.click(screen.getByRole('button', { name: 'Create project' }))

      await waitFor(() => expect(prepares).toHaveLength(3))
      act(() => {
        prepares[2].resolve({
          path: '/Users/jd/.cherrystudio/repos/org/async-repo',
          suggestedName: 'async-repo'
        })
      })

      await waitFor(() =>
        expect(ipcRequestMock).toHaveBeenCalledWith('ai.agent.workspace.register', {
          path: '/Users/jd/.cherrystudio/repos/org/async-repo',
          name: 'async-repo',
          icon: null
        })
      )
      await waitFor(() => expect(onChange).toHaveBeenCalledWith('workspace-created'))

      // Cancel test on a fresh task removes without error
      openPopover()
      await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
      await user.click(await screen.findByRole('tab', { name: /bg-async/ }))
      await user.click(screen.getByRole('button', { name: 'Configure async repo' }))
      await user.click(screen.getByRole('button', { name: 'Create project' }))
      await waitFor(() => expect(prepares).toHaveLength(4))
      await user.click(screen.getByRole('button', { name: 'Cancel async-repo' }))
      expect(prepares[3].signal.aborted).toBe(true)
      expect(screen.queryByText('Creating async-repo')).not.toBeInTheDocument()
    } finally {
      disposable.dispose()
      writeTextMock.mockRestore()
    }
  })

  it('preserves existing workspace icons on auto-suggestion, PATCHes explicit folder resets, disables Cancel during registration, keeps POSIX backslashes, and supports radiogroup arrows', async () => {
    const user = userEvent.setup()

    const AvatarReuseSource = ({ onDraftChange }: AgentWorkspaceSourceProps) => (
      <button
        type="button"
        onClick={() =>
          onDraftChange({
            canSubmit: true,
            suggestedName: 'existing-repo',
            suggestedIcon: 'url:https://github.com/octocat.png?size=64',
            prepare: async () => ({
              path: '/Users/jd/.cherrystudio/repos/octocat/existing-repo',
              suggestedName: 'existing-repo',
              suggestedIcon: 'url:https://github.com/octocat.png?size=64'
            })
          })
        }>
        Select existing repo
      </button>
    )

    const disposable = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'test.avatar-reuse-plugin',
        setup(api) {
          api.contribute(agentWorkspaceSourceSlot, {
            id: 'avatar-reuse',
            labelKey: 'avatar.reuse.label',
            order: 5,
            component: AvatarReuseSource
          })
        }
      })
    )

    try {
      const onChange = vi.fn()
      render(<WorkspaceSelector trigger={<button type="button">Open</button>} value={null} onChange={onChange} />)

      // 1. Existing workspace keeps saved `lucide:rocket` when plugin suggests an avatar without manual icon edit.
      createWorkspaceMock.mockResolvedValueOnce({
        ...CREATED_WORKSPACE,
        id: 'ws-saved-icon',
        name: 'existing-repo',
        icon: 'lucide:rocket'
      })
      openPopover()
      await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
      await user.click(await screen.findByRole('tab', { name: /avatar-reuse/ }))
      await user.click(screen.getByRole('button', { name: 'Select existing repo' }))
      await user.click(screen.getByRole('button', { name: 'Create project' }))

      await waitFor(() => expect(onChange).toHaveBeenCalledWith('ws-saved-icon'))
      expect(updateWorkspaceMock).not.toHaveBeenCalled()
      expect(invalidateCacheMock).toHaveBeenCalledWith('/agent-sessions/*')

      // 2. Explicit reset to default folder icon PATCHes `{ icon: null }`.
      createWorkspaceMock.mockResolvedValueOnce({
        ...CREATED_WORKSPACE,
        id: 'ws-reset-icon',
        name: 'existing-repo',
        icon: 'lucide:rocket'
      })
      updateWorkspaceMock.mockResolvedValueOnce({
        ...CREATED_WORKSPACE,
        id: 'ws-reset-icon',
        name: 'existing-repo',
        icon: null
      })

      openPopover()
      await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
      await user.click(await screen.findByRole('tab', { name: /avatar-reuse/ }))
      await user.click(screen.getByRole('button', { name: 'Select existing repo' }))

      // Test composite keyboard navigation in WorkspaceIconPicker radiogroup then reset via folder radio.
      await user.click(screen.getByRole('button', { name: 'Choose project icon' }))
      const rocketRadio = await screen.findByRole('radio', { name: 'rocket' })
      const folderRadio = screen.getByRole('radio', { name: 'folder' })
      expect(folderRadio).toHaveAttribute('tabindex', '0')
      expect(rocketRadio).toHaveAttribute('tabindex', '-1')
      folderRadio.focus()
      fireEvent.keyDown(folderRadio, { key: 'ArrowRight' })
      const codeRadio = screen.getByRole('radio', { name: 'code' })
      expect(codeRadio).toHaveAttribute('aria-checked', 'true')
      expect(codeRadio).toHaveAttribute('tabindex', '0')
      expect(document.activeElement).toBe(codeRadio)

      await user.click(folderRadio)
      await user.click(screen.getByRole('button', { name: 'Create project' }))

      await waitFor(() =>
        expect(updateWorkspaceMock).toHaveBeenCalledWith({
          params: { workspaceId: 'ws-reset-icon' },
          body: { icon: null }
        })
      )
      await waitFor(() => expect(onChange).toHaveBeenCalledWith('ws-reset-icon'))

      // 3. POSIX folder containing `\` keeps its full basename and Cancel is disabled once registration starts.
      let resolveRegister!: (value: typeof CREATED_WORKSPACE & { icon: string | null }) => void
      createWorkspaceMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRegister = resolve
          })
      )
      selectFolderMock.mockResolvedValue('/Users/jd/team\\repo')
      openPopover()
      await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
      await user.click(await screen.findByRole('button', { name: 'Select folder' }))
      // Folder selection resolves async (`file.select_folder` → local path →
      // suggested-name sync effect), so the name input updates after the click
      // settles; asserting synchronously races that update.
      await waitFor(() => expect(screen.getByLabelText('Project name')).toHaveValue('team\\repo'), {
        timeout: 10_000
      })

      await user.click(screen.getByRole('button', { name: 'Create project' }))
      await waitFor(() => expect(resolveRegister).toBeDefined())
      const cancelBtn = screen.getByRole('button', { name: 'Cancel' })
      expect(cancelBtn).toBeDisabled()
      fireEvent.keyDown(cancelBtn, { key: 'Escape' })
      expect(screen.getByRole('dialog')).toBeInTheDocument()

      resolveRegister({
        ...CREATED_WORKSPACE,
        id: 'ws-posix-backslash',
        name: 'team\\repo',
        path: '/Users/jd/team\\repo',
        icon: null
      })
      await waitFor(() => expect(onChange).toHaveBeenCalledWith('ws-posix-backslash'))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    } finally {
      disposable.dispose()
    }
  })

  it('blocks the reported 260-character empty project name and accepts 255 characters', async () => {
    const user = userEvent.setup()
    const { onChange } = renderSelector()

    openPopover()
    await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
    await user.click(await screen.findByRole('tab', { name: 'Empty project' }))
    await screen.findByText('/Users/jd/.cherrystudio/projects')

    const input = screen.getByRole('textbox', { name: 'Project name' })
    const create = screen.getByRole('button', { name: 'Create project' })
    await user.click(input)
    await user.paste('x'.repeat(260))
    expect(create).toBeDisabled()
    const lengthHint = 'Project name must be 255 characters or fewer'
    expect(screen.getByText(lengthHint)).toBeVisible()
    expect(input).toHaveAccessibleDescription(lengthHint)
    await user.keyboard('{Enter}')
    expect(createEmptyWorkspaceMock).not.toHaveBeenCalled()

    const boundaryName = 'x'.repeat(255)
    await user.clear(input)
    await user.paste(boundaryName)
    expect(create).toBeEnabled()
    await user.click(create)
    expect(createEmptyWorkspaceMock).toHaveBeenCalledWith(expect.objectContaining({ name: boundaryName }))
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('ws-empty-created'))
  })

  it('creates an empty project with optional Git initialization and validates folder names and conflicts', async () => {
    const user = userEvent.setup()
    const { onChange } = renderSelector()

    openPopover()
    await user.click(screen.getByRole('button', { name: 'Add new work directory' }))

    // Defaults should not be fetched until switching to Empty project.
    expect(getCreateDefaultsMock).not.toHaveBeenCalled()

    await user.click(await screen.findByRole('tab', { name: 'Empty project' }))
    await waitFor(() => expect(getCreateDefaultsMock).toHaveBeenCalledTimes(1))

    expect(screen.getByText('/Users/jd/.cherrystudio/projects')).toBeInTheDocument()
    const gitSwitch = screen.getByRole('switch', { name: 'Initialize Git repository' })
    expect(gitSwitch).toBeChecked()
    expect(gitSwitch).toBeEnabled()

    const nameInput = screen.getByLabelText('Project name')
    const createBtn = screen.getByRole('button', { name: 'Create project' })
    expect(createBtn).toBeDisabled()

    await user.type(nameInput, 'bad/name')
    expect(
      screen.getByText('Project name cannot contain path separators or invalid filename characters')
    ).toBeInTheDocument()
    expect(createBtn).toBeDisabled()

    await user.clear(nameInput)
    await user.type(nameInput, 'hello-world')
    expect(screen.getByText('/Users/jd/.cherrystudio/projects/hello-world')).toBeInTheDocument()
    expect(createBtn).toBeEnabled()

    await user.click(createBtn)
    await waitFor(() =>
      expect(ipcRequestMock).toHaveBeenCalledWith('ai.agent.workspace.create_empty', {
        parentDir: '/Users/jd/.cherrystudio/projects',
        name: 'hello-world',
        icon: null,
        initGit: true
      })
    )
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('ws-empty-created'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    // Custom parent folder + Git init toggled off.
    openPopover()
    await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
    await user.click(await screen.findByRole('tab', { name: 'Empty project' }))
    await waitFor(() => expect(getCreateDefaultsMock).toHaveBeenCalledTimes(2))

    selectFolderMock.mockResolvedValueOnce('/Users/jd/custom-root')
    await user.click(screen.getByRole('button', { name: 'Select folder' }))
    await waitFor(() => expect(screen.getByText('/Users/jd/custom-root')).toBeInTheDocument())

    await user.click(screen.getByRole('switch', { name: 'Initialize Git repository' }))
    expect(screen.getByRole('switch', { name: 'Initialize Git repository' })).not.toBeChecked()

    await user.type(screen.getByLabelText('Project name'), 'plain-folder')
    await user.click(screen.getByRole('button', { name: 'Create project' }))

    await waitFor(() =>
      expect(ipcRequestMock).toHaveBeenCalledWith('ai.agent.workspace.create_empty', {
        parentDir: '/Users/jd/custom-root',
        name: 'plain-folder',
        icon: null,
        initGit: false
      })
    )

    // When Git is unavailable, disable switch and surface collision error cleanly without closing.
    getCreateDefaultsMock.mockResolvedValueOnce({
      defaultProjectsDir: '/Users/jd/.cherrystudio/projects',
      gitAvailable: false
    })
    createEmptyWorkspaceMock.mockRejectedValueOnce(
      new IpcError(aiErrorCodes.AI_AGENT_WORKSPACE_ALREADY_EXISTS, 'Directory already exists')
    )

    openPopover()
    await user.click(screen.getByRole('button', { name: 'Add new work directory' }))
    await user.click(await screen.findByRole('tab', { name: 'Empty project' }))

    const disabledGitSwitch = await screen.findByRole('switch', { name: 'Initialize Git repository' })
    await waitFor(() => expect(disabledGitSwitch).toBeDisabled())
    expect(disabledGitSwitch).not.toBeChecked()
    expect(screen.getByText('Git not detected')).toBeInTheDocument()

    await user.type(screen.getByLabelText('Project name'), 'existing')
    await user.click(screen.getByRole('button', { name: 'Create project' }))

    expect(
      await screen.findByText('A folder with this name already exists at the selected location')
    ).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})
