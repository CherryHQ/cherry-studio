import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApiUtils, mockUseInvalidateCache, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { PropsWithChildren, ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { PROFILE_PANE_ID } from '@renderer/components/chat/panes/profile'
import { type RightPanelCapability, RightPanelProvider } from '@renderer/components/chat/panes/Shell'
import { TabIdContext } from '@renderer/hooks/tab'
import { MinimalModeContext } from '@renderer/hooks/useMinimalMode'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import type { CherryUIMessage } from '@shared/data/types/message'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import AgentChat from '../AgentChat'
import type { AgentConversationBootstrap } from '../useAgentConversationBootstrap'

const history = vi.hoisted(() => ({
  messages: [] as CherryUIMessage[],
  persistedPartsByMessageId: {},
  refresh: vi.fn()
}))
const defaultQuery = mockUseQuery.getMockImplementation()!

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

vi.mock('@renderer/components/chat/shell/ConversationShell', () => ({
  default: ({ topBar, topBarCenter, center }: { topBar?: ReactNode; topBarCenter?: ReactNode; center?: ReactNode }) => (
    <>
      <header>
        {topBar}
        {topBarCenter}
      </header>
      <main>{center}</main>
    </>
  )
}))

vi.mock('../AgentChatMain', () => ({
  default: () => null
}))

vi.mock('../AgentComposerSlot', () => ({
  default: ({ aboveControls }: { aboveControls?: ReactNode }) => <>{aboveControls}</>
}))

vi.mock('../components/AgentRightPane', () => ({
  AgentRightPane: {
    Scope: ({ children, environment }: PropsWithChildren<{ environment?: { id: string } }>) => (
      <div data-testid="plugin-pane" data-environment={environment?.id}>
        {children}
      </div>
    ),
    Viewport: () => null,
    BottomViewport: () => null,
    Shortcuts: () => null
  },
  AgentComposerStatusCapsule: () => null,
  AgentTaskProgressCapsule: () => null,
  useOptionalAgentRightPaneActions: () => undefined,
  useOptionalAgentWorkbench: () => null
}))

vi.mock('@renderer/hooks/useAgentSessionParts', () => ({
  useAgentSessionParts: () => ({
    messages: history.messages,
    persistedPartsByMessageId: history.persistedPartsByMessageId,
    isLoading: false,
    hasOlder: false,
    refresh: history.refresh
  })
}))

vi.mock('@renderer/hooks/useChatWithHistory', () => ({
  useChatWithHistory: () => ({ activeExecutions: [], sendMessage: vi.fn(), stop: vi.fn() })
}))

vi.mock('@renderer/hooks/useHistoryReplies', () => ({ useHistoryReplies: () => [] }))
vi.mock('@renderer/hooks/useTopicSpeech', () => ({ useTopicSpeech: () => {} }))
vi.mock('@renderer/hooks/useTopicCompletion', () => ({ useTopicCompletion: () => {} }))

vi.mock('@renderer/hooks/useTopicStreamStatus', () => ({
  useTopicStreamStatus: () => ({ isPending: false })
}))

vi.mock('@renderer/hooks/agent/useAgentWorkspaceWarning', () => ({
  useAgentWorkspaceWarning: () => undefined
}))

const timestamp = '2026-11-11T00:00:00.000Z'
const workspace = {
  id: 'workspace-1',
  type: 'user' as const,
  name: 'My workspace',
  path: '/projects/my-workspace',
  orderKey: 'a0',
  createdAt: timestamp,
  updatedAt: timestamp
}
const nextWorkspace = { ...workspace, id: 'workspace-2', name: 'Other workspace', path: '/projects/other-workspace' }
const bootstrap: AgentConversationBootstrap = {
  session: {
    id: 'session-1',
    agentId: 'agent-1',
    name: 'Workspace conversation',
    isNameManuallyEdited: false,
    workspaceId: workspace.id,
    workspace,
    orderKey: 'a0',
    lastActivityAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp
  },
  sessionLoading: false,
  sessionSource: 'query',
  resources: {
    agent: {
      id: 'agent-1',
      name: 'My agent',
      avatarSrc: 'file:///avatars/agent.webp',
      type: 'claude-code',
      model: null,
      modelName: null,
      orderKey: 'a0',
      createdAt: timestamp,
      updatedAt: timestamp
    },
    agentLoading: false,
    modelLoading: false
  }
}

function renderConversation(onSessionWorkspaceChange: (workspaceId: string | null) => void) {
  return render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <AgentChat
        conversationBootstrap={bootstrap}
        onSessionWorkspaceChange={onSessionWorkspaceChange}
        showResourceListControls={false}
      />
    </SWRConfig>
  )
}

function renderMinimalConversation(
  onSessionWorkspaceChange: (workspaceId: string | null) => void,
  conversationBootstrap: AgentConversationBootstrap = bootstrap
) {
  return render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <MinimalModeContext value={{ enabled: true, homeTabId: 'home' }}>
        <TabIdContext value="home">
          <AgentChat
            conversationBootstrap={conversationBootstrap}
            onSessionWorkspaceChange={onSessionWorkspaceChange}
            showResourceListControls={false}
          />
        </TabIdContext>
      </MinimalModeContext>
    </SWRConfig>
  )
}

describe('AgentChat top-bar controls', () => {
  beforeEach(async () => {
    HTMLElement.prototype.scrollIntoView = () => {}
    history.messages = []
    history.refresh.mockReset()
    MockUseCacheUtils.resetMocks()
    MockUseDataApiUtils.resetMocks()
    MockUsePreferenceUtils.resetMocks()
    mockUseQuery.mockImplementation((path, options) => {
      const result = defaultQuery(path, options)
      return path === '/agent-workspaces' ? { ...result, data: [workspace, nextWorkspace] } : result
    })
    await i18n.changeLanguage('en-US')
    vi.mocked(window.api.ipcApi.request).mockReset()
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (route) => ({
      ok: true,
      data:
        route === 'computer_use.get_approvals' || route === 'agent.workspace.environment.list_provisioners'
          ? []
          : route === 'agent.workspace.environment.list_by_workspace'
            ? { workspacePath: workspace.path, environments: [] }
            : { pathKind: 'directory', targets: [{ id: 'file_manager', kind: 'file_manager' }] }
    }))
  })

  it('keeps the agent switcher visible and hides workspace controls when the agent list is open', () => {
    MockUsePreferenceUtils.setPreferenceValue('agent.session.display_mode', 'agent')
    const view = render(<AgentChat conversationBootstrap={bootstrap} sidebarOpen />)
    const bar = within(screen.getByRole('banner'))
    const openSwitcher = bar.getByRole('button', { name: 'My agent' })
    expect(openSwitcher).toBeEnabled()
    expect(openSwitcher.querySelector('img')).toHaveAttribute('src', bootstrap.resources.agent?.avatarSrc)
    expect(bar.queryByRole('button', { name: 'Select Model' })).not.toBeInTheDocument()
    expect(bar.queryByRole('button', { name: workspace.name })).not.toBeInTheDocument()

    view.rerender(<AgentChat conversationBootstrap={bootstrap} sidebarOpen={false} />)
    const switcher = bar.getByRole('button', { name: 'My agent' })
    expect(switcher.querySelector('img')).toHaveAttribute('src', bootstrap.resources.agent?.avatarSrc)
    expect(switcher).toHaveAttribute('aria-haspopup', 'dialog')
  })

  it('shows the concrete local runtime name in the top bar for custom local agents even when grouped by agent', () => {
    MockUsePreferenceUtils.setPreferenceValue('agent.session.display_mode', 'agent')
    const localBootstrap: AgentConversationBootstrap = {
      ...bootstrap,
      resources: {
        ...bootstrap.resources,
        agent: {
          ...bootstrap.resources.agent!,
          id: 'custom-local-1',
          name: 'Local Overlay',
          type: 'local',
          localRuntime: {
            providerId: 'prov-opencode',
            presetId: 'opencode',
            enabled: true,
            args: [],
            env: {}
          },
          configuration: {
            avatar: '🤖',
            local_profile: true
          }
        }
      }
    }
    render(<AgentChat conversationBootstrap={localBootstrap} sidebarOpen />)
    const bar = within(screen.getByRole('banner'))
    expect(bar.getByText('Local Overlay')).toBeVisible()
    expect(bar.getByText('OpenCode')).toBeVisible()
  })

  it.each(['time', 'workdir'])('keeps the agent button beside an open %s list', (mode) => {
    MockUsePreferenceUtils.setPreferenceValue('agent.session.display_mode', mode)
    render(<AgentChat conversationBootstrap={bootstrap} sidebarOpen />)
    expect(screen.getByRole('button', { name: 'My agent' })).toBeEnabled()
  })

  it('always names the agent once while bubble messages hide their headers', () => {
    MockUsePreferenceUtils.setPreferenceValue('agent.session.display_mode', 'agent')
    MockUsePreferenceUtils.setPreferenceValue('chat.message.style', 'bubble')
    MockUsePreferenceUtils.setPreferenceValue('chat.message.show_header', false)
    const view = render(<AgentChat conversationBootstrap={bootstrap} sidebarOpen />)
    const bar = within(screen.getByRole('banner'))
    expect(bar.getByRole('button', { name: 'My agent' })).toBeEnabled()

    view.rerender(<AgentChat conversationBootstrap={bootstrap} sidebarOpen={false} />)
    expect(bar.getByRole('button', { name: 'My agent' })).toBeEnabled()

    view.rerender(<AgentChat conversationBootstrap={bootstrap} conversationToolbar={<span>Toolbar</span>} />)
    expect(bar.getByText('Toolbar')).toBeVisible()
    expect(bar.queryByRole('button', { name: 'My agent' })).not.toBeInTheDocument()
  })

  it('omits the duplicate project opener once a conversation has messages', () => {
    history.messages = [
      {
        id: 'message-1',
        role: 'user',
        parts: [{ type: 'text', text: 'Hello' }],
        metadata: { createdAt: timestamp, status: 'success' }
      }
    ]
    renderConversation(vi.fn())

    expect(within(screen.getByRole('banner')).queryByText(workspace.name)).not.toBeInTheDocument()
    expect(within(screen.getByRole('main')).queryByText(workspace.name)).not.toBeInTheDocument()
  })

  it('keeps workspace selection available for a settled empty conversation', async () => {
    const user = userEvent.setup()
    const onSessionWorkspaceChange = vi.fn()
    renderConversation(onSessionWorkspaceChange)

    const topBar = within(screen.getByRole('banner'))
    expect(topBar.queryByRole('button', { name: workspace.name })).not.toBeInTheDocument()

    const center = within(screen.getByRole('main'))
    const selectWorkspace = center.getByRole('button', { name: workspace.name })
    expect(selectWorkspace).toBeEnabled()
    expect(center.getByTestId('clear-workspace-button')).toBeInTheDocument()
    await user.click(selectWorkspace)

    const workspaces = await screen.findByRole('listbox')
    await user.click(within(workspaces).getByRole('option', { name: nextWorkspace.name }))

    expect(onSessionWorkspaceChange).toHaveBeenCalledWith(nextWorkspace.id)
    expect(window.api.ipcApi.request).not.toHaveBeenCalledWith('external_app.target.open', expect.anything())
  })

  it('allows switching the project directory on a blank session in minimal mode and preserves it on reopen', async () => {
    const user = userEvent.setup()
    const onSessionWorkspaceChange = vi.fn()
    const view = renderMinimalConversation(onSessionWorkspaceChange)

    const topBar = within(screen.getByRole('banner'))
    expect(topBar.queryByRole('button', { name: 'My agent' })).not.toBeInTheDocument()
    expect(topBar.queryByRole('button', { name: workspace.name })).not.toBeInTheDocument()

    const center = within(screen.getByRole('main'))
    const selectWorkspace = center.getByRole('button', { name: workspace.name })
    expect(selectWorkspace).toBeEnabled()
    expect(center.getByTestId('clear-workspace-button')).toBeInTheDocument()
    await user.click(selectWorkspace)

    const workspaces = await screen.findByRole('listbox')
    await user.click(within(workspaces).getByRole('option', { name: nextWorkspace.name }))

    expect(onSessionWorkspaceChange).toHaveBeenCalledWith(nextWorkspace.id)

    view.unmount()
    const reopenedBootstrap: AgentConversationBootstrap = {
      ...bootstrap,
      session: {
        ...bootstrap.session!,
        workspaceId: nextWorkspace.id,
        workspace: nextWorkspace
      }
    }
    renderMinimalConversation(onSessionWorkspaceChange, reopenedBootstrap)

    const reopenedTopBar = within(screen.getByRole('banner'))
    expect(reopenedTopBar.queryByRole('button', { name: 'My agent' })).not.toBeInTheDocument()
    expect(reopenedTopBar.queryByRole('button', { name: nextWorkspace.name })).not.toBeInTheDocument()
    expect(within(screen.getByRole('main')).getByRole('button', { name: nextWorkspace.name })).toBeEnabled()
  })

  it('locks the workspace directory after the first message is sent in minimal mode', () => {
    history.messages = [
      {
        id: 'message-1',
        role: 'user',
        parts: [{ type: 'text', text: 'Hello' }],
        metadata: { createdAt: timestamp, status: 'success' }
      }
    ]
    renderMinimalConversation(vi.fn())

    expect(within(screen.getByRole('banner')).queryByText(workspace.name)).not.toBeInTheDocument()
    const center = within(screen.getByRole('main'))
    expect(center.queryByText(workspace.name)).not.toBeInTheDocument()
    expect(center.queryByTestId('clear-workspace-button')).not.toBeInTheDocument()
  })

  it('keeps the selected workspace when switching an empty session to a local agent', async () => {
    const localAgent = {
      id: 'local-agent-1',
      name: 'Claude Code',
      type: 'local' as const,
      model: null,
      modelName: null,
      orderKey: 'a1',
      createdAt: timestamp,
      updatedAt: timestamp,
      localRuntime: { providerId: 'claude-provider', presetId: 'claude', enabled: true, args: [], env: {} }
    }
    mockUseQuery.mockImplementation((path, options) => {
      const result = defaultQuery(path, options)
      if (path === '/agent-workspaces') return { ...result, data: [workspace, nextWorkspace] }
      if (path === '/agents') return { ...result, data: { items: [bootstrap.resources.agent, localAgent] } }
      if (path === '/pins') return { ...result, data: [] }
      return result
    })
    const user = userEvent.setup()
    const onSessionWorkspaceChange = vi.fn()
    renderConversation(onSessionWorkspaceChange)

    const topBar = within(screen.getByRole('banner'))
    const switcher = topBar.getByRole('button', { name: /My agent/ })
    await user.click(within(switcher).getByRole('presentation'))

    const agentList = await screen.findByRole('listbox')
    await user.click(within(agentList).getByRole('option', { name: /Claude Code/ }))

    expect(onSessionWorkspaceChange).not.toHaveBeenCalled()
  })

  it('keeps the workspace name in the composer when bound to an environment', () => {
    const envBootstrap: AgentConversationBootstrap = {
      ...bootstrap,
      session: {
        ...bootstrap.session!,
        environmentId: 'env-1',
        environment: {
          id: 'env-1',
          workspaceId: workspace.id,
          pluginId: 'builtin.vcs',
          provisionerId: 'worktree',
          name: 'pr/42',
          path: '/worktrees/pr-42',
          releasedAt: null,
          createdAt: timestamp,
          updatedAt: timestamp
        }
      }
    }

    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <AgentChat
          conversationBootstrap={envBootstrap}
          onSessionWorkspaceChange={vi.fn()}
          showResourceListControls={false}
        />
      </SWRConfig>
    )

    const topBar = within(screen.getByRole('banner'))
    expect(screen.getByTestId('plugin-pane')).toHaveAttribute('data-environment', 'env-1')
    expect(topBar.queryByText('My workspace (pr/42)')).not.toBeInTheDocument()
    expect(within(screen.getByRole('main')).getByRole('button', { name: 'My workspace' })).toBeEnabled()
  })

  it('does not render the profile button in the composer header for an empty conversation', () => {
    const profileCapability: RightPanelCapability<object> = {
      component: () => <div>profile content</div>,
      widthPreset: 'profile',
      resolve: () => ({
        id: PROFILE_PANE_ID,
        instanceKey: 'profile',
        title: 'Profile',
        readiness: 'ready',
        headerMode: 'content',
        canMaximize: false
      })
    }

    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <RightPanelProvider capabilities={[profileCapability]} scope={{}}>
          <AgentChat
            conversationBootstrap={bootstrap}
            onSessionWorkspaceChange={vi.fn()}
            showResourceListControls={false}
          />
        </RightPanelProvider>
      </SWRConfig>
    )

    expect(
      within(screen.getByRole('main')).queryByRole('button', {
        name: i18n.t('chat.profile_pane.open', { name: 'My agent' })
      })
    ).not.toBeInTheDocument()
  })

  it('invalidates session cache when prewarming the active session reports AI_AGENT_SESSION_NOT_FOUND', async () => {
    const invalidate = vi.fn().mockResolvedValue(undefined)
    mockUseInvalidateCache.mockReturnValue(invalidate)
    const requestSpy = vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
      if (route === 'ai.agent.session.commands' || route === 'ai.local_agents.set_session_interactive') {
        throw new IpcError(aiErrorCodes.AI_AGENT_SESSION_NOT_FOUND, "Session with id 'session-1' not found")
      }
      return undefined
    })

    renderConversation(vi.fn())

    await waitFor(() => {
      expect(invalidate).toHaveBeenCalledWith(['/agent-sessions', '/agent-sessions/session-1'])
    })
    requestSpy.mockRestore()
  })
})
