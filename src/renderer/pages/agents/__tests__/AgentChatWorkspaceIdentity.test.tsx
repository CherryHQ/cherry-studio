import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { PropsWithChildren, ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import i18n from '@renderer/i18n/resolver'
import type { CherryUIMessage } from '@shared/data/types/message'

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
  default: ({ topBar, center }: { topBar?: ReactNode; center?: ReactNode }) => (
    <>
      <header>{topBar}</header>
      <main>{center}</main>
    </>
  )
}))

vi.mock('../AgentChatMain', () => ({
  default: () => null
}))

const composerSlotSpy = vi.hoisted(() => ({
  lastWorkspaceWarning: undefined as string | undefined
}))

vi.mock('../AgentComposerSlot', () => ({
  default: ({ aboveControls, workspaceWarning }: { aboveControls?: ReactNode; workspaceWarning?: string }) => {
    composerSlotSpy.lastWorkspaceWarning = workspaceWarning
    return <>{aboveControls}</>
  }
}))

vi.mock('../components/AgentRightPane', () => ({
  AgentRightPane: {
    Scope: ({ children }: PropsWithChildren) => <>{children}</>,
    Viewport: () => null,
    BottomViewport: () => null,
    Shortcuts: () => null
  },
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

  it('hides the workspace and restores the agent switcher when the agent list collapses', () => {
    MockUsePreferenceUtils.setPreferenceValue('agent.session.display_mode', 'agent')
    const view = render(<AgentChat conversationBootstrap={bootstrap} sidebarOpen />)
    const bar = within(screen.getByRole('banner'))
    expect(bar.queryByText('My agent')).not.toBeInTheDocument()
    expect(bar.queryByRole('button', { name: 'Select Model' })).not.toBeInTheDocument()
    expect(bar.queryByRole('button', { name: workspace.name })).not.toBeInTheDocument()

    view.rerender(<AgentChat conversationBootstrap={bootstrap} sidebarOpen={false} />)
    const switcher = bar.getByRole('button', { name: 'My agent' })
    expect(switcher.querySelector('img')).toHaveAttribute('src', bootstrap.resources.agent?.avatarSrc)
    expect(switcher).toHaveAttribute('aria-haspopup', 'dialog')
  })

  it.each(['time', 'workdir'])('keeps the agent button beside an open %s list', (mode) => {
    MockUsePreferenceUtils.setPreferenceValue('agent.session.display_mode', mode)
    render(<AgentChat conversationBootstrap={bootstrap} sidebarOpen />)
    expect(screen.getByRole('button', { name: 'My agent' })).toBeEnabled()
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

  it('shows the bound environment only in the empty conversation composer', () => {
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
          name: 'My workspace (pr/42)',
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
    expect(topBar.queryByText('My workspace (pr/42)')).not.toBeInTheDocument()
    expect(within(screen.getByRole('main')).getByRole('button', { name: 'My workspace (pr/42)' })).toBeEnabled()
  })

  it('shows a broad-root advisory warning without passing a blocking warning to the composer', () => {
    composerSlotSpy.lastWorkspaceWarning = 'stale'
    const rootWorkspace = { ...workspace, id: 'workspace-root', name: 'Root', path: '/' }
    const rootBootstrap: AgentConversationBootstrap = {
      ...bootstrap,
      session: {
        ...bootstrap.session!,
        workspaceId: rootWorkspace.id,
        workspace: rootWorkspace
      }
    }
    mockUseQuery.mockImplementation((path, options) => {
      const result = defaultQuery(path, options)
      return path === '/agent-workspaces' ? { ...result, data: [rootWorkspace] } : result
    })

    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <AgentChat
          conversationBootstrap={rootBootstrap}
          onSessionWorkspaceChange={vi.fn()}
          showResourceListControls={false}
        />
      </SWRConfig>
    )

    expect(composerSlotSpy.lastWorkspaceWarning).toBeUndefined()
    const workspaceButton = within(screen.getByRole('main')).getByRole('button', { name: /broad directory/i })
    expect(workspaceButton).toHaveTextContent(rootWorkspace.name)
    expect(workspaceButton.querySelector('.lucide-triangle-alert')).not.toBeNull()
  })
})
