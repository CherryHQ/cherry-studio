import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { render, screen, waitFor, within } from '@testing-library/react'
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
    <div>
      <header>{topBar}</header>
      <main>{center}</main>
    </div>
  )
}))

vi.mock('../components/AgentRightPane', () => ({
  AgentRightPane: {
    Scope: ({ children }: PropsWithChildren) => <>{children}</>,
    DetailsLayout: ({ children }: PropsWithChildren) => <>{children}</>,
    Viewport: () => null,
    Shortcuts: () => null
  },
  AgentTaskProgressCapsule: () => null,
  useOptionalAgentRightPaneActions: () => undefined,
  useAgentRightPaneActions: () => ({
    canOpenAgentToolFlow: false,
    canOpenArtifactFile: false,
    canPreviewInputFileInRightPane: false,
    openAgentToolFlow: vi.fn(),
    openArtifactFile: vi.fn(),
    openBrowserUrl: vi.fn(),
    openExternalUrl: vi.fn()
  })
}))

vi.mock('../AgentChatMain', () => ({
  default: () => <div data-testid="agent-chat-main" />
}))

vi.mock('../AgentComposerSlot', () => ({
  default: ({ aboveControls, belowControls }: { aboveControls?: ReactNode; belowControls?: ReactNode }) => (
    <div data-testid="agent-composer-slot">
      {aboveControls}
      {belowControls}
    </div>
  )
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

describe('AgentChat top-bar workspace identity', () => {
  beforeEach(async () => {
    HTMLElement.prototype.scrollIntoView = () => {}
    history.messages = []
    history.refresh.mockReset()
    MockUseCacheUtils.resetMocks()
    MockUseDataApiUtils.resetMocks()
    mockUseQuery.mockImplementation((path, options) => {
      const result = defaultQuery(path, options)
      return path === '/agent-workspaces' ? { ...result, data: [workspace, nextWorkspace] } : result
    })
    await i18n.changeLanguage('en-US')
    vi.mocked(window.api.ipcApi.request).mockReset()
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (route) => ({
      ok: true,
      data:
        route === 'computer_use.get_approvals'
          ? []
          : { pathKind: 'directory', targets: [{ id: 'file_manager', kind: 'file_manager' }] }
    }))
  })

  it('keeps the folder and workspace name in the non-empty conversation top bar as a directory opener', async () => {
    history.messages = [
      {
        id: 'message-1',
        role: 'user',
        parts: [{ type: 'text', text: 'Hello' }],
        metadata: { createdAt: timestamp, status: 'success' }
      }
    ]
    const user = userEvent.setup()
    const onSessionWorkspaceChange = vi.fn()
    renderConversation(onSessionWorkspaceChange)

    const topBar = within(screen.getByRole('banner'))
    const openWorkspace = topBar.getByRole('button', { name: workspace.name })
    expect(within(openWorkspace).getByText(workspace.name)).toBeVisible()
    expect(openWorkspace).not.toHaveAttribute('aria-haspopup')
    expect(topBar.queryByTestId('clear-workspace-button')).not.toBeInTheDocument()
    await waitFor(() => expect(openWorkspace).toBeEnabled())
    await user.click(openWorkspace)

    expect(window.api.ipcApi.request).toHaveBeenCalledWith('external_app.target.open', {
      targetPath: workspace.path,
      pathKind: 'directory',
      targetId: 'file_manager'
    })
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(onSessionWorkspaceChange).not.toHaveBeenCalled()
  })

  it('moves workspace selection above the composer and hides it from the top bar for a settled empty conversation', async () => {
    const user = userEvent.setup()
    const onSessionWorkspaceChange = vi.fn()
    renderConversation(onSessionWorkspaceChange)

    const topBar = within(screen.getByRole('banner'))
    expect(topBar.queryByRole('button', { name: workspace.name })).not.toBeInTheDocument()

    const composerRegion = within(screen.getByRole('main'))
    const selectWorkspace = composerRegion.getByRole('button', { name: workspace.name })
    expect(selectWorkspace).toBeEnabled()
    expect(composerRegion.getByTestId('clear-workspace-button')).toBeInTheDocument()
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
    await user.click(topBar.getByRole('button', { name: /My agent/ }))

    const agentList = await screen.findByRole('listbox')
    await user.click(within(agentList).getByRole('option', { name: /Claude Code/ }))

    expect(onSessionWorkspaceChange).not.toHaveBeenCalled()
  })

  it('opens the bound workspace environment directory instead of the parent workspace in the top bar', async () => {
    const user = userEvent.setup()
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
        <AgentChat conversationBootstrap={envBootstrap} showResourceListControls={false} />
      </SWRConfig>
    )

    const topBar = within(screen.getByRole('banner'))
    const openEnv = topBar.getByRole('button', { name: 'My workspace (pr/42)' })
    await waitFor(() => expect(openEnv).toBeEnabled())
    await user.click(openEnv)

    expect(window.api.ipcApi.request).toHaveBeenCalledWith('external_app.target.open', {
      targetPath: '/worktrees/pr-42',
      pathKind: 'directory',
      targetId: 'file_manager'
    })
  })
})
