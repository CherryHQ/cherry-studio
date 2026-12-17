import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type * as ReactI18next from 'react-i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import { agentWorkspaceSourceSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import type * as CherryStudioUi from '@cherrystudio/ui'

const {
  closeConversationTabsMock,
  createWorkspaceMock,
  deleteWorkspaceMock,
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
  createWorkspaceMock: vi.fn(),
  deleteWorkspaceMock: vi.fn(),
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
      t: (key: string, options?: { count?: number; name?: string; defaultValue?: string }) => {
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
          'agent.workspace.create.icon_aria': 'Choose project icon',
          'agent.workspace.create.icon_reset': 'Reset to default folder icon',
          'agent.workspace.create.icon_tab_emoji': 'Emoji',
          'agent.workspace.create.icon_tab_icons': 'Icons',
          'agent.workspace.create.local_folder_placeholder': 'Select a folder on this computer',
          'agent.workspace.create.name_label': 'Project name',
          'agent.workspace.create.name_placeholder': 'Enter project name',
          'agent.workspace.create.source.local_folder': 'Local folder',
          'agent.workspace.create.submit': 'Create project',
          'agent.workspace.create.title': 'Create project',
          'code.select_folder': 'Select folder',
          'common.cancel': 'Cancel',
          'common.delete': 'Delete',
          'common.delete_success': 'Deleted',
          'common.retry': 'Retry',
          'common.unnamed': 'Unnamed'
        }
        return translations[key] ?? options?.defaultValue ?? key
      }
    })
  }
})

import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'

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

beforeAll(() => {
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
  updateWorkspaceMock.mockResolvedValue({ ...CREATED_WORKSPACE })
  deleteWorkspaceMock.mockResolvedValue({ deletedIds: ['session-alpha-recent', 'session-alpha-older'] })
  ipcRequestMock.mockImplementation((route, input) =>
    route === 'file.select_folder'
      ? selectFolderMock(input)
      : route === 'ai.agent.workspace.register'
        ? createWorkspaceMock(input)
        : deleteWorkspaceMock({ params: { workspaceId: input.workspaceId } })
  )
  invalidateCacheMock.mockResolvedValue(undefined)
  refetchReferencesMock.mockResolvedValue(undefined)
  refetchWorkspacesMock.mockResolvedValue(undefined)
  selectFolderMock.mockResolvedValue(null)
})

afterEach(() => {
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

  it('filters workspaces by name or path', () => {
    renderSelector()
    openPopover()

    fireEvent.change(screen.getByPlaceholderText('Search work directories'), { target: { value: 'projects' } })

    expect(screen.queryByRole('option', { name: /\/Users\/jd\/cherry-studio/ })).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: /cherry-studio-1/ })).toBeInTheDocument()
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

  it('fires onChange with the selected workspace id', async () => {
    const { onChange } = renderSelector()
    openPopover()

    fireEvent.click(screen.getByText('cherry-studio-1'))

    await waitFor(() => expect(onChange).toHaveBeenCalledWith('workspace-beta'))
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

  it('renders custom emoji workspace icons on selector rows', () => {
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

    renderSelector()
    openPopover()

    expect(screen.getAllByRole('option')[0]).toHaveTextContent('🚀')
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
    renderSelector()
    openPopover()

    await user.click(screen.getAllByRole('button', { name: 'Delete work directory' })[0])

    const dialog = await screen.findByRole('dialog')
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
})
