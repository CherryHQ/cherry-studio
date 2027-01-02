import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Activity, type ComponentProps, type PropsWithChildren, type ReactNode } from 'react'
import type * as ReactI18next from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ChatPrimitives from '@renderer/components/chat/primitives'
import { TabIdContext } from '@renderer/hooks/tab'
import type * as TabHooks from '@renderer/hooks/tab'
import { MinimalModeContext } from '@renderer/hooks/useMinimalMode'
import {
  agentWorkspaceProvisioningService,
  WORKSPACE_ENVIRONMENT_CANCELLED_CODE
} from '@renderer/services/AgentWorkspaceProvisioningService'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { agentWorkspaceInlineStatusSlot, agentWorkspaceProvisionerOptionsSlot } from '@renderer/utils/agentPluginSlots'
import { defineUiPlugin } from '@renderer/utils/pluginUi'
import { AGENT_SESSION_READINESS_CACHE_KEY } from '@shared/ai/agentSessionReadiness'

import AgentChat from '../AgentChat'

const partsByMessageIdMock = vi.hoisted(() => ({
  value: {} as Record<string, unknown[]>,
  isLoading: false
}))
const topicStreamStatusMock = vi.hoisted(() => ({
  isPending: false
}))

const activeAgentMock = vi.hoisted(() => ({
  value: { id: 'agent-1', model: 'provider::model-1' } as any,
  isLoading: false,
  lookupId: undefined as string | null | undefined
}))
const activeModelMock = vi.hoisted(() => ({
  value: { id: 'provider::model-1', name: 'Model 1' } as any,
  isLoading: false,
  lookupId: undefined as string | null | undefined
}))
const updateAgentMock = vi.hoisted(() => ({
  updateAgent: vi.fn()
}))
const updateSessionMock = vi.hoisted(() => ({
  updateSession: vi.fn(),
  reassignSessionAgent: vi.fn()
}))
const agentRightPanePropsMock = vi.hoisted(() => ({
  last: undefined as any,
  openAgentToolFlow: vi.fn(),
  openArtifactFile: vi.fn()
}))
const agentComposerPropsMock = vi.hoisted(() => ({
  last: undefined as any
}))
const agentConversationControlsPropsMock = vi.hoisted(() => ({
  last: undefined as any
}))
const conversationShellPropsMock = vi.hoisted(() => ({
  last: undefined as any
}))
const toolApprovalRespondMock = vi.hoisted(() => vi.fn())
const refreshCommandCatalogMock = vi.hoisted(() => vi.fn())
const ipcRequestOverrideMock = vi.hoisted(() => ({
  fn: undefined as ((route: string, input: unknown) => Promise<unknown>) | undefined
}))
const currentTab = vi.hoisted(() => ({ id: undefined as string | undefined, active: true }))
const agentSessionRefreshMock = vi.hoisted(() => vi.fn())
const citationsPanelModuleLoads = vi.hoisted(() => ({ value: 0 }))

const pluginStateListeners = vi.hoisted(() => new Set<(summary: unknown) => void>())

// Tool-approval responses now go through ipcApi.request('ai.tool.respond_approval', …).
vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (route: string, input: unknown) => {
      if (ipcRequestOverrideMock.fn) return ipcRequestOverrideMock.fn(route, input)
      if (route === 'ai.tool.respond_approval') return toolApprovalRespondMock(input)
      if (route === 'ai.agent.session.commands') return refreshCommandCatalogMock(input)
      if (route === 'agent.workspace.environment.list_provisioners') return Promise.resolve([])
      if (route === 'agent.workspace.environment.list_by_workspace') {
        return Promise.resolve({ workspacePath: '/workspace', environments: [] })
      }
      return Promise.resolve(route === 'ai.agent.attachment_selections.list' ? [] : undefined)
    },
    on: (route: string, listener: (summary: unknown) => void) => {
      if (route === 'plugin.state_changed') pluginStateListeners.add(listener)
      return () => {
        pluginStateListeners.delete(listener)
      }
    }
  },
  useIpcOn: vi.fn()
}))

vi.mock('@renderer/hooks/tab', async (importOriginal) => ({
  ...(await importOriginal<typeof TabHooks>()),
  useCurrentTabId: () => currentTab.id,
  useIsActiveTab: () => currentTab.active
}))

vi.mock('@renderer/components/chat/shell/ConversationCenterState', () => ({
  default: ({ state }: { state: string }) => <div data-testid="conversation-center-state" data-state={state} />
}))

vi.mock('@renderer/components/chat/shell/ConversationShell', () => ({
  default: (props: {
    topBar?: ReactNode
    topRightTool?: ReactNode
    sidePanel?: ReactNode
    center?: ReactNode
    rightPane?: ReactNode
    overlay?: ReactNode
    showTopRightToolWhenPaneOpen?: boolean
  }) => {
    conversationShellPropsMock.last = props
    return (
      <div>
        <div data-testid="agent-top-bar">{props.topBar}</div>
        <div data-testid="agent-top-right-tool">{props.topRightTool}</div>
        <div data-testid="agent-side-panel">{props.sidePanel}</div>
        <div>{props.center}</div>
        <div>{props.overlay}</div>
        {props.rightPane}
      </div>
    )
  }
}))

vi.mock('@renderer/components/chat/primitives', async (importActual) => ({
  ...(await importActual<typeof ChatPrimitives>()),
  LoadingState: () => <div data-testid="loading-state" />
}))

vi.mock('@renderer/components/chat/shell/RightPaneHost', () => ({
  ARTIFACT_RIGHT_PANE_CACHE_KEY: 'ui.chat.artifact_pane.width',
  ARTIFACT_RIGHT_PANE_DEFAULT_WIDTH: 460,
  ARTIFACT_RIGHT_PANE_MAX_WIDTH: 540,
  ARTIFACT_RIGHT_PANE_MIN_WIDTH: 360,
  RightPaneHost: ({ children, open }: PropsWithChildren<{ open?: boolean }>) => (
    <div data-testid="right-pane-host" data-open={String(Boolean(open))}>
      {open ? children : null}
    </div>
  ),
  PersistentRightPaneHost: ({ children, open }: PropsWithChildren<{ open?: boolean }>) => (
    <div data-testid="right-pane-host" data-open={String(Boolean(open))}>
      {children}
    </div>
  )
}))

vi.mock('@renderer/components/QuickPanel', () => ({
  QuickPanelProvider: ({ children }: PropsWithChildren) => <>{children}</>
}))

vi.mock('@renderer/components/composer/ConversationComposerStage', () => ({
  default: ({ placement, main, composer }: { placement: string; main: ReactNode; composer: ReactNode }) => (
    <div
      data-testid="composer-dock-frame"
      data-placement={placement}
      data-main-visible={String(placement === 'docked')}>
      {main}
      {composer}
    </div>
  )
}))

vi.mock('@renderer/data/hooks/useCache', async () => {
  const { MockUseCache } = await import('@test-mocks/renderer/useCache')
  return MockUseCache
})

vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useInvalidateCache: () => vi.fn(),
  useMutation: () => ({
    trigger: vi.fn(),
    isLoading: false
  })
}))

vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgent: (agentId?: string | null) => {
    activeAgentMock.lookupId = agentId
    return {
      agent: activeAgentMock.isLoading ? undefined : activeAgentMock.value,
      isLoading: activeAgentMock.isLoading
    }
  },
  useAgents: () => ({
    agents: [{ id: 'agent-1' }],
    isLoading: false
  }),
  useUpdateAgent: () => updateAgentMock
}))

vi.mock('@renderer/hooks/agent/useSession', () => ({
  useUpdateSession: () => updateSessionMock
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModelById: (modelId?: string | null) => {
    activeModelMock.lookupId = modelId
    return {
      model: modelId && !activeModelMock.isLoading ? activeModelMock.value : undefined,
      isLoading: activeModelMock.isLoading
    }
  }
}))

vi.mock('@renderer/hooks/agent/useAgentWorkspaceWarning', () => ({
  useAgentWorkspaceWarning: () => undefined
}))

vi.mock('@renderer/components/composer/variants/agent/AgentConversationControls', () => ({
  AgentConversationControls: (props: any) => {
    agentConversationControlsPropsMock.last = props
    return (
      <div
        data-testid="agent-conversation-controls"
        data-agent-trigger-mode={props.agentTriggerMode}
        data-agent-disabled={String(Boolean(props.agentDisabled))}
        data-can-change-workspace={String(Boolean(props.onWorkspaceChange))}
        data-hide-workspace={String(Boolean(props.hideWorkspace))}
        data-can-change-model={String(Boolean(props.canChangeModel))}>
        {props.agentTriggerMode !== 'hidden' && (
          <>
            <button type="button">edit topbar agent</button>
            <button type="button" onClick={() => void props.onAgentChange?.('agent-2')}>
              change topbar agent
            </button>
          </>
        )}
        {!props.hideWorkspace ? (
          <button
            type="button"
            disabled={Boolean(props.workspaceChanging)}
            onClick={() => void props.onWorkspaceChange?.('workspace-next')}>
            change topbar workspace
          </button>
        ) : null}
        <button type="button" onClick={() => void props.onModelSelect?.({ id: 'provider::model-2', name: 'Model 2' })}>
          change topbar model
        </button>
      </div>
    )
  },
  WorkspaceControl: (props: any) => (
    <button
      type="button"
      disabled={!props.onWorkspaceChange || Boolean(props.workspaceChanging)}
      onClick={() => void props.onWorkspaceChange?.('workspace-next')}>
      change composer workspace
    </button>
  ),
  AgentHandoffControl: (props: any) => (
    <div
      data-testid="agent-handoff-control"
      data-disabled={String(Boolean(props.disabled))}
      data-pending-agent-id={props.pendingAgent?.id ?? ''}>
      <button type="button" disabled={Boolean(props.disabled)} onClick={() => props.onSelectAgent?.('agent-2')}>
        select handoff agent
      </button>
      <button type="button" onClick={() => props.onSelectAgent?.(null)}>
        clear handoff agent
      </button>
    </div>
  )
}))

vi.mock('@renderer/hooks/useAgentSessionParts', () => ({
  useAgentSessionParts: () => ({
    persistedPartsByMessageId: partsByMessageIdMock.value,
    messages: Object.entries(partsByMessageIdMock.value).map(([id, parts]) => ({
      id,
      role: 'assistant',
      parts,
      metadata: { createdAt: '2026-01-01T00:00:00.000Z', status: 'pending' }
    })),
    isLoading: partsByMessageIdMock.isLoading,
    hasOlder: false,
    loadOlder: vi.fn(),
    refresh: agentSessionRefreshMock
  })
}))

vi.mock('@renderer/hooks/useChatWithHistory', () => ({
  useChatWithHistory: () => ({
    activeExecutions: [],
    sendMessage: vi.fn(),
    stop: vi.fn()
  })
}))

vi.mock('@renderer/hooks/useHistoryReplies', () => ({ useHistoryReplies: () => [] }))
vi.mock('@renderer/hooks/useTopicSpeech', () => ({ useTopicSpeech: () => {} }))
vi.mock('@renderer/hooks/useTopicCompletion', () => ({ useTopicCompletion: () => {} }))

vi.mock('@renderer/hooks/useTopicStreamStatus', () => ({
  useTopicStreamStatus: () => ({ isPending: topicStreamStatusMock.isPending })
}))

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('../components/AgentChatNavbar', () => ({
  AgentChatNavbar: ({ conversationControls }: { conversationControls?: ReactNode }) => (
    <div data-testid="agent-navbar">{conversationControls}</div>
  )
}))

vi.mock('../components/AgentRightPane', () => {
  const MockAgentRightPaneScope = ({ children, ...props }: PropsWithChildren<Record<string, unknown>>) => {
    agentRightPanePropsMock.last = props
    return <div data-testid="agent-right-pane">{children}</div>
  }

  return {
    AgentRightPane: {
      Scope: MockAgentRightPaneScope,
      Shell: ({ children }: PropsWithChildren) => <>{children}</>,
      Viewport: () => <div data-testid="agent-right-pane-viewport" />,
      BottomViewport: () => null,
      Shortcuts: () => <button type="button">Shortcuts</button>
    },
    AgentComposerStatusCapsule: () => null,
    AgentTaskProgressCapsule: () => null,
    useAgentRightPaneActions: () => ({
      canOpenAgentToolFlow: true,
      canOpenArtifactFile: true,
      canPreviewInputFileInRightPane: true,
      openAgentToolFlow: agentRightPanePropsMock.openAgentToolFlow,
      openArtifactFile: agentRightPanePropsMock.openArtifactFile,
      previewInputFileInRightPane: vi.fn()
    }),
    useOptionalAgentRightPaneActions: () => undefined,
    useOptionalAgentWorkbench: () => null
  }
})

vi.mock('@renderer/components/composer/variants/AgentComposer', () => ({
  default: (props: any) => {
    agentComposerPropsMock.last = props
    return (
      <div
        data-testid="agent-composer"
        data-external-context-controls={String(Boolean(props.externalContextControls))}
        data-resolved-agent-id={props.resolvedAgent?.id}
        data-resolved-model-id={props.resolvedModel?.id}>
        <button type="button" onClick={() => void props.sendMessage?.({ text: 'hello' })}>
          send composer message
        </button>
        {props.aboveControls}
      </div>
    )
  },
  AgentHomeComposer: () => <div data-testid="agent-home-composer" />,
  MissingAgentHomeComposer: ({
    onAgentChange,
    agentChanging
  }: {
    onAgentChange?: (agentId: string | null) => void | Promise<void>
    agentChanging?: boolean
  }) => (
    <button
      type="button"
      data-testid="missing-agent-home-composer"
      disabled={agentChanging}
      onClick={() => void Promise.resolve(onAgentChange?.('agent-2')).catch(() => undefined)}>
      select replacement agent
    </button>
  )
}))

vi.mock('../components/AgentSessionMessages', () => ({
  default: ({
    sessionId,
    onOpenCitationsPanel,
    onLocalRestoreChecked,
    pendingHandoffAgentId,
    onCancelPendingHandoff
  }: {
    sessionId: string
    onOpenCitationsPanel: (payload: { citations: unknown[] }) => void
    onLocalRestoreChecked?: (unavailable: boolean) => void
    pendingHandoffAgentId?: string | null
    onCancelPendingHandoff?: (fromAgentId?: string) => void
  }) => (
    <div data-testid="agent-messages" data-pending-handoff-agent-id={pendingHandoffAgentId ?? ''}>
      <button
        type="button"
        onClick={() => onOpenCitationsPanel({ citations: [{ number: 1, url: `/tmp/${sessionId}.md` }] })}>
        open citations
      </button>
      {onCancelPendingHandoff ? (
        <button type="button" onClick={() => onCancelPendingHandoff('agent-1')}>
          cancel pending handoff
        </button>
      ) : null}
      {onLocalRestoreChecked && (
        <>
          <button type="button" onClick={() => onLocalRestoreChecked(true)}>
            Restore unavailable
          </button>
          <button type="button" onClick={() => onLocalRestoreChecked(false)}>
            Restore available
          </button>
        </>
      )}
    </div>
  )
}))

vi.mock('@renderer/components/chat/citations/CitationsPanel', () => {
  citationsPanelModuleLoads.value += 1

  return {
    default: ({
      open,
      onClose,
      citations
    }: {
      open: boolean
      onClose: () => void
      citations: Array<{ number: number; url: string }>
    }) => (
      <div data-testid="citations-panel" data-open={String(open)} data-count={citations.length}>
        {open && citations.map((citation) => <span key={citation.number}>{citation.url}</span>)}
        {open && (
          <button type="button" onClick={onClose}>
            close citations
          </button>
        )}
      </div>
    )
  }
})

describe('AgentChat settings panel', () => {
  const defaultSession = {
    id: 'session-1',
    agentId: 'agent-1',
    workspaceId: 'workspace-1',
    workspace: { id: 'workspace-1', type: 'user', name: 'Workspace 1', path: '/workspace' },
    accessiblePaths: []
  } as any
  const createConversationBootstrap = (
    session: ComponentProps<typeof AgentChat>['conversationBootstrap']['session'] = defaultSession
  ): ComponentProps<typeof AgentChat>['conversationBootstrap'] => ({
    session,
    sessionLoading: false,
    sessionSource: session ? 'query' : 'none',
    resources: {
      agent: activeAgentMock.isLoading ? undefined : activeAgentMock.value,
      agentLoading: activeAgentMock.isLoading,
      model: activeModelMock.isLoading ? undefined : activeModelMock.value,
      modelLoading: activeModelMock.isLoading
    }
  })
  const renderAgentChat = (props: Partial<ComponentProps<typeof AgentChat>> = {}) =>
    render(
      <AgentChat {...props} conversationBootstrap={props.conversationBootstrap ?? createConversationBootstrap()} />
    )

  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    agentWorkspaceProvisioningService.reset()
    MockUseCacheUtils.resetMocks()
    partsByMessageIdMock.value = {}
    partsByMessageIdMock.isLoading = false
    topicStreamStatusMock.isPending = false
    activeAgentMock.value = { id: 'agent-1', model: 'provider::model-1' }
    activeAgentMock.isLoading = false
    activeAgentMock.lookupId = undefined
    activeModelMock.value = { id: 'provider::model-1', name: 'Model 1' }
    activeModelMock.isLoading = false
    activeModelMock.lookupId = undefined
    agentRightPanePropsMock.last = undefined
    agentComposerPropsMock.last = undefined
    agentConversationControlsPropsMock.last = undefined
    conversationShellPropsMock.last = undefined
    updateAgentMock.updateAgent.mockReset()
    updateAgentMock.updateAgent.mockResolvedValue({ id: 'agent-1' })
    updateSessionMock.updateSession.mockReset()
    updateSessionMock.updateSession.mockResolvedValue({ id: 'session-1' } as any)
    updateSessionMock.reassignSessionAgent.mockReset()
    updateSessionMock.reassignSessionAgent.mockResolvedValue({ id: 'session-1' } as any)
    agentRightPanePropsMock.openAgentToolFlow.mockReset()
    agentRightPanePropsMock.openArtifactFile.mockReset()
    toolApprovalRespondMock.mockReset()
    toolApprovalRespondMock.mockResolvedValue({ ok: true })
    refreshCommandCatalogMock.mockReset().mockResolvedValue(undefined)
    ipcRequestOverrideMock.fn = undefined
    currentTab.id = undefined
    currentTab.active = true
    agentSessionRefreshMock.mockReset()
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {}
    })
  })

  it('keeps the agent control out of the minimal home toolbar when the sidebar collapses', () => {
    const renderHome = (paneOpen: boolean) => (
      <MinimalModeContext value={{ enabled: true, homeTabId: 'home' }}>
        <TabIdContext value="home">
          <AgentChat conversationBootstrap={createConversationBootstrap()} paneOpen={paneOpen} panePosition="left" />
        </TabIdContext>
      </MinimalModeContext>
    )
    const view = render(renderHome(true))
    expect(screen.queryByRole('button', { name: 'edit topbar agent' })).not.toBeInTheDocument()

    view.rerender(renderHome(false))

    expect(screen.queryByRole('button', { name: 'edit topbar agent' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'change topbar model' })).toBeVisible()
  })

  it('allows switching an empty session workspace in minimal home and locks it once messages exist', () => {
    const onSessionWorkspaceChange = vi.fn()
    const renderHome = () => (
      <MinimalModeContext value={{ enabled: true, homeTabId: 'home' }}>
        <TabIdContext value="home">
          <AgentChat
            conversationBootstrap={createConversationBootstrap()}
            onSessionWorkspaceChange={onSessionWorkspaceChange}
          />
        </TabIdContext>
      </MinimalModeContext>
    )
    const view = render(renderHome())
    expect(screen.queryByRole('button', { name: 'edit topbar agent' })).not.toBeInTheDocument()

    const workspaceButton = screen.getByRole('button', { name: 'change composer workspace' })
    expect(workspaceButton).toBeEnabled()
    fireEvent.click(workspaceButton)
    expect(onSessionWorkspaceChange).toHaveBeenCalledWith('workspace-next')

    partsByMessageIdMock.value = {
      'message-1': [{ type: 'text', text: 'hello' }]
    }
    view.rerender(renderHome())
    expect(screen.queryByRole('button', { name: 'change composer workspace' })).not.toBeInTheDocument()
  })

  it.each(['claude-code', 'claude', 'codex'] as const)(
    'refreshes the %s command catalog when a writable conversation becomes active',
    (runtime) => {
      activeAgentMock.value = {
        id: 'agent-1',
        type: runtime === 'claude-code' ? 'claude-code' : 'local',
        model: runtime === 'claude-code' ? 'provider::model-1' : null,
        ...(runtime !== 'claude-code' && {
          localRuntime: { providerId: 'local-provider', presetId: runtime, enabled: true, args: [], env: {} }
        })
      }
      const conversationBootstrap = createConversationBootstrap({
        ...defaultSession,
        workspace: { id: 'workspace', type: 'user', path: '/workspace' }
      })
      currentTab.id = 'agent-tab'
      currentTab.active = false
      const view = renderAgentChat({ conversationBootstrap })
      expect(refreshCommandCatalogMock).not.toHaveBeenCalled()

      currentTab.active = true
      view.rerender(<AgentChat conversationBootstrap={conversationBootstrap} />)
      expect(refreshCommandCatalogMock).toHaveBeenCalledWith({ sessionId: 'session-1', refresh: true })

      currentTab.active = false
      view.rerender(<AgentChat conversationBootstrap={conversationBootstrap} />)
      expect(refreshCommandCatalogMock).toHaveBeenCalledTimes(1)
      currentTab.active = true
      view.rerender(<AgentChat conversationBootstrap={conversationBootstrap} />)
      expect(refreshCommandCatalogMock).toHaveBeenCalledTimes(2)

      view.rerender(<AgentChat conversationBootstrap={conversationBootstrap} onStartNewTaskConversation={vi.fn()} />)
      expect(refreshCommandCatalogMock).toHaveBeenCalledTimes(2)
    }
  )

  it.each([true, false])(
    'keeps ACP task history visible while checking whether it can be continued (%s)',
    async (unavailable) => {
      const user = userEvent.setup()
      const openNew = vi.fn()
      activeAgentMock.value = {
        id: 'agent-1',
        type: 'local',
        localRuntime: {
          providerId: 'custom-provider',
          executableOverride: '/custom/acp',
          enabled: true,
          args: [],
          env: {}
        }
      }
      renderAgentChat({ onStartNewTaskConversation: openNew })

      expect(screen.getByTestId('agent-messages')).toBeInTheDocument()
      expect(screen.queryByTestId('agent-composer')).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: unavailable ? 'Restore unavailable' : 'Restore available' }))

      if (unavailable) {
        expect(screen.queryByTestId('agent-composer')).not.toBeInTheDocument()
        expect(screen.getByText('local_agents.no_resume')).toBeInTheDocument()
        await user.click(screen.getByRole('button', { name: 'chat.add.topic.title' }))
        expect(openNew).toHaveBeenCalledWith('agent-1')
      } else {
        expect(screen.getByTestId('agent-composer')).toBeInTheDocument()
        expect(screen.queryByText('local_agents.no_resume')).not.toBeInTheDocument()
      }
    }
  )

  it('resets localRestoreUnavailable when switching away from an unrestorable local agent', async () => {
    const user = userEvent.setup()
    activeAgentMock.value = {
      id: 'agent-local',
      type: 'local',
      localRuntime: {
        providerId: 'custom-provider',
        executableOverride: '/custom/acp',
        enabled: true,
        args: [],
        env: {}
      }
    }
    const view = renderAgentChat({ onStartNewTaskConversation: vi.fn() })

    await user.click(screen.getByRole('button', { name: 'Restore unavailable' }))
    expect(screen.queryByTestId('agent-composer')).not.toBeInTheDocument()
    expect(screen.getByText('local_agents.no_resume')).toBeInTheDocument()

    activeAgentMock.value = { id: 'agent-pi', type: 'pi-durable', model: 'provider::model-1' }
    view.rerender(
      <AgentChat onStartNewTaskConversation={vi.fn()} conversationBootstrap={createConversationBootstrap()} />
    )

    expect(screen.getByTestId('agent-composer')).toBeInTheDocument()
    expect(screen.queryByText('local_agents.no_resume')).not.toBeInTheDocument()
  })

  it('loads citations on first open and keeps the panel mounted while closing', async () => {
    const user = userEvent.setup()
    renderAgentChat()

    expect(citationsPanelModuleLoads.value).toBe(0)
    expect(screen.queryByTestId('citations-panel')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'open citations' }))
    expect(await screen.findByTestId('citations-panel')).toHaveAttribute('data-open', 'true')
    expect(screen.getByTestId('citations-panel')).toHaveAttribute('data-count', '1')
    expect(citationsPanelModuleLoads.value).toBe(1)

    await user.click(screen.getByRole('button', { name: 'close citations' }))
    expect(screen.getByTestId('citations-panel')).toHaveAttribute('data-open', 'false')
  })

  it('closes citations when switching sessions', async () => {
    const user = userEvent.setup()
    const view = renderAgentChat()

    await user.click(screen.getByRole('button', { name: 'open citations' }))
    expect(screen.getByText('/tmp/session-1.md')).toBeInTheDocument()

    view.rerender(
      <AgentChat conversationBootstrap={createConversationBootstrap({ ...defaultSession, id: 'session-2' })} />
    )
    expect(screen.queryByText('/tmp/session-1.md')).not.toBeInTheDocument()

    view.rerender(<AgentChat conversationBootstrap={createConversationBootstrap()} />)
    expect(screen.queryByText('/tmp/session-1.md')).not.toBeInTheDocument()
  })

  it('resolves session context above the composer and changes an empty session workspace from the composer bar', () => {
    const onSessionWorkspaceChange = vi.fn()
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspaceId: 'workspace-1',
      workspace: { id: 'workspace-1', type: 'user', name: 'Workspace 1', path: '/workspace' }
    } as any

    renderAgentChat({
      conversationBootstrap: createConversationBootstrap(session),
      onSessionWorkspaceChange
    })

    expect(screen.getByTestId('agent-conversation-controls')).toHaveAttribute('data-hide-workspace', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'change composer workspace' }))

    expect(onSessionWorkspaceChange).toHaveBeenCalledWith('workspace-next')
  })

  it('reassigns an unlinked existing session without replacing it', async () => {
    const user = userEvent.setup()
    let finishUpdate: (() => void) | undefined
    updateSessionMock.reassignSessionAgent.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishUpdate = resolve
      })
    )
    activeAgentMock.value = undefined
    const session = {
      id: 'session-unlinked',
      agentId: null,
      workspaceId: 'workspace-1',
      workspace: { id: 'workspace-1', type: 'user', name: 'Workspace 1', path: '/workspace' },
      accessiblePaths: []
    } as any

    renderAgentChat({ conversationBootstrap: createConversationBootstrap(session) })

    const selectAgent = screen.getByRole('button', { name: 'select replacement agent' })
    await user.click(selectAgent)

    expect(updateSessionMock.reassignSessionAgent).toHaveBeenCalledWith('session-unlinked', 'agent-2')
    expect(selectAgent).toBeDisabled()

    finishUpdate?.()
    await waitFor(() => expect(selectAgent).toBeEnabled())
  })

  it('re-enables agent selection when reassigning an unlinked session fails', async () => {
    const user = userEvent.setup()
    let failUpdate: ((error: Error) => void) | undefined
    updateSessionMock.reassignSessionAgent.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        failUpdate = reject
      })
    )
    activeAgentMock.value = undefined
    const session = {
      id: 'session-unlinked',
      agentId: null,
      workspaceId: 'workspace-1',
      workspace: { id: 'workspace-1', type: 'user', name: 'Workspace 1', path: '/workspace' },
      accessiblePaths: []
    } as any

    renderAgentChat({ conversationBootstrap: createConversationBootstrap(session) })

    const selectAgent = screen.getByRole('button', { name: 'select replacement agent' })
    await user.click(selectAgent)
    expect(selectAgent).toBeDisabled()

    failUpdate?.(new Error('update failed'))
    await waitFor(() => expect(selectAgent).toBeEnabled())
  })

  it('does not allow switching the workspace while the empty session is pending', () => {
    topicStreamStatusMock.isPending = true
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspaceId: 'workspace-1',
      workspace: { id: 'workspace-1', type: 'user', name: 'Workspace 1', path: '/workspace' }
    } as any

    renderAgentChat({
      conversationBootstrap: createConversationBootstrap(session),
      onSessionWorkspaceChange: vi.fn()
    })

    expect(screen.getByTestId('agent-conversation-controls')).toHaveAttribute('data-can-change-workspace', 'false')
  })

  it('does not allow switching the workspace after messages are present', () => {
    partsByMessageIdMock.value = {
      'message-1': [{ type: 'text', text: 'hello' }]
    }
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspaceId: 'workspace-1',
      workspace: { id: 'workspace-1', type: 'user', name: 'Workspace 1', path: '/workspace' }
    } as any

    renderAgentChat({
      conversationBootstrap: createConversationBootstrap(session),
      onSessionWorkspaceChange: vi.fn()
    })

    expect(screen.getByTestId('agent-conversation-controls')).toHaveAttribute('data-can-change-workspace', 'false')
  })

  it.each([false, true])('keeps selection local while empty history is loading=%s', async (isLoading) => {
    partsByMessageIdMock.isLoading = isLoading
    renderAgentChat()

    await act(() => agentComposerPropsMock.last.onModelSelect({ id: 'provider::model-2', name: 'Model 2' }))

    expect(updateSessionMock.updateSession).toHaveBeenCalledWith(
      { id: 'session-1', model: 'provider::model-2' },
      { showSuccessToast: false }
    )
    expect(updateAgentMock.updateAgent).not.toHaveBeenCalled()
  })

  it('switches the session and default model directly without confirmation even when the session has messages', async () => {
    partsByMessageIdMock.value = {
      'message-1': [{ type: 'text', text: 'hello' }]
    }

    renderAgentChat()

    await act(() => agentComposerPropsMock.last.onModelSelect({ id: 'provider::model-2', name: 'Model 2' }))

    await waitFor(() =>
      expect(updateAgentMock.updateAgent).toHaveBeenCalledWith(
        { id: 'agent-1', modelSessionId: 'session-1', model: 'provider::model-2' },
        { showSuccessToast: false }
      )
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    const { onModelChange } = agentRightPanePropsMock.last as { onModelChange: (model: unknown) => Promise<void> }
    await act(() => onModelChange({ id: 'provider::model-2', name: 'Model 2' }))

    await waitFor(() =>
      expect(updateSessionMock.updateSession).toHaveBeenCalledWith(
        { id: 'session-1', model: 'provider::model-2' },
        { showSuccessToast: false }
      )
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('uses profile mode in the top bar on non-empty sessions and exposes deferred handoff in the composer tray', async () => {
    partsByMessageIdMock.value = {
      'message-1': [{ type: 'text', text: 'hello' }]
    }

    const view = renderAgentChat()
    const controls = screen.getByTestId('agent-conversation-controls')
    expect(controls).toHaveAttribute('data-agent-trigger-mode', 'profile')
    expect(screen.getByTestId('agent-handoff-control')).toHaveAttribute('data-disabled', 'false')

    // Selecting a handoff target defers reassignSessionAgent until send and forwards pendingHandoffAgentId to messages.
    fireEvent.click(screen.getByRole('button', { name: 'select handoff agent' }))
    expect(updateSessionMock.reassignSessionAgent).not.toHaveBeenCalled()
    expect(screen.getByTestId('agent-messages')).toHaveAttribute('data-pending-handoff-agent-id', 'agent-2')

    // Cancelling from the timeline divider clears pending handoff without mutating the session.
    fireEvent.click(screen.getByRole('button', { name: 'cancel pending handoff' }))
    expect(screen.getByTestId('agent-messages')).toHaveAttribute('data-pending-handoff-agent-id', '')
    expect(updateSessionMock.reassignSessionAgent).not.toHaveBeenCalled()

    // Re-selecting and sending commits reassignSessionAgent before dispatching the message.
    updateSessionMock.reassignSessionAgent.mockResolvedValue({ ...defaultSession, agentId: 'agent-2' })
    fireEvent.click(screen.getByRole('button', { name: 'select handoff agent' }))
    fireEvent.click(screen.getByRole('button', { name: 'send composer message' }))
    await waitFor(() => expect(updateSessionMock.reassignSessionAgent).toHaveBeenCalledWith('session-1', 'agent-2'))
    expect(screen.getByTestId('agent-messages')).toHaveAttribute('data-pending-handoff-agent-id', '')

    topicStreamStatusMock.isPending = true
    view.rerender(<AgentChat conversationBootstrap={createConversationBootstrap()} />)
    expect(screen.getByTestId('agent-handoff-control')).toHaveAttribute('data-disabled', 'true')

    topicStreamStatusMock.isPending = false
    view.rerender(
      <AgentChat conversationBootstrap={createConversationBootstrap({ ...defaultSession, deletedAt: '2026-01-01' })} />
    )
    expect(controls).toHaveAttribute('data-agent-trigger-mode', 'edit')
    expect(screen.queryByTestId('agent-handoff-control')).not.toBeInTheDocument()

    view.rerender(
      <AgentChat conversationBootstrap={createConversationBootstrap()} onStartNewTaskConversation={vi.fn()} />
    )
    expect(controls).toHaveAttribute('data-agent-trigger-mode', 'edit')
    expect(screen.queryByTestId('agent-handoff-control')).not.toBeInTheDocument()
  })

  it('uses selector mode on empty sessions in non-agent grouping and profile mode in agent grouping', () => {
    MockUsePreferenceUtils.setPreferenceValue('agent.session.display_mode', 'time')
    const view = renderAgentChat()
    expect(screen.getByTestId('agent-conversation-controls')).toHaveAttribute('data-agent-trigger-mode', 'selector')
    expect(screen.queryByTestId('agent-handoff-control')).not.toBeInTheDocument()

    MockUsePreferenceUtils.setPreferenceValue('agent.session.display_mode', 'agent')
    view.rerender(<AgentChat conversationBootstrap={createConversationBootstrap()} />)
    expect(screen.getByTestId('agent-conversation-controls')).toHaveAttribute('data-agent-trigger-mode', 'profile')
    expect(screen.queryByTestId('agent-handoff-control')).not.toBeInTheDocument()
  })

  it('routes empty-session topbar agent switching through reassignSessionAgent', async () => {
    MockUsePreferenceUtils.setPreferenceValue('agent.session.display_mode', 'time')
    renderAgentChat()
    fireEvent.click(screen.getByRole('button', { name: 'change topbar agent' }))

    await waitFor(() => expect(updateSessionMock.reassignSessionAgent).toHaveBeenCalledWith('session-1', 'agent-2'))
  })

  it('disables topbar agent switching while background tasks are running even when foreground stream is idle', () => {
    MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_READINESS_CACHE_KEY('session-1'), {
      busy: true,
      reason: 'background_work'
    })

    const view = renderAgentChat()
    const controls = screen.getByTestId('agent-conversation-controls')
    expect(controls).toHaveAttribute('data-agent-disabled', 'true')

    MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_READINESS_CACHE_KEY('session-1'), { busy: false })
    view.rerender(<AgentChat conversationBootstrap={createConversationBootstrap()} />)
    expect(controls).toHaveAttribute('data-agent-disabled', 'false')
  })

  it('keeps the missing-agent home composer for pending tool permissions', async () => {
    partsByMessageIdMock.value = {
      'message-1': [
        {
          type: 'tool-CustomTool',
          toolName: 'CustomTool',
          toolCallId: 'call-1',
          state: 'approval-requested',
          input: { command: 'pnpm test' },
          approval: { id: 'approval-1' },
          callProviderMetadata: {
            'claude-code': {
              rawInput: { command: 'pnpm test' },
              parentToolCallId: null
            }
          }
        }
      ]
    }

    renderAgentChat({
      conversationBootstrap: createConversationBootstrap(null),
      missingAgentSelection: true
    })

    // The home composer is lazy-loaded; wait for the chunk to resolve.

    expect(screen.queryByRole('button', { name: 'agent.toolPermission.button.allow' })).not.toBeInTheDocument()
  })

  it('responds to agent-session approvals with session topic and anchor context', async () => {
    partsByMessageIdMock.value = {
      'message-1': [
        {
          type: 'tool-CustomTool',
          toolName: 'CustomTool',
          toolCallId: 'call-1',
          state: 'approval-requested',
          input: { command: 'pnpm test' },
          approval: { id: 'approval-1' },
          callProviderMetadata: {
            'claude-code': {
              rawInput: { command: 'pnpm test' },
              parentToolCallId: null
            }
          }
        }
      ]
    }

    renderAgentChat()

    fireEvent.click(screen.getByRole('button', { name: 'agent.toolPermission.button.allow' }))

    await waitFor(() => expect(toolApprovalRespondMock).toHaveBeenCalledTimes(1))
    const payload = toolApprovalRespondMock.mock.calls[0][0]
    expect(payload).toMatchObject({
      approvalId: 'approval-1',
      approved: true,
      reason: undefined,
      updatedInput: undefined,
      topicId: 'agent-session:session-1',
      anchorId: 'message-1'
    })
  })
})

describe('AgentChat workspace environment', () => {
  const baseSession = {
    id: 'session-1',
    agentId: 'agent-1',
    name: 'Session 1',
    model: null,
    workspaceId: 'workspace-1',
    workspace: { id: 'workspace-1', type: 'user', name: 'Workspace 1', path: '/workspace' },
    accessiblePaths: []
  } as any

  const makeBootstrap = (session = baseSession): ComponentProps<typeof AgentChat>['conversationBootstrap'] => ({
    session,
    sessionLoading: false,
    sessionSource: 'query',
    resources: {
      agent: activeAgentMock.value,
      agentLoading: false,
      model: activeModelMock.value,
      modelLoading: false
    }
  })

  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    agentWorkspaceProvisioningService.reset()
    MockUseCacheUtils.resetMocks()
    partsByMessageIdMock.value = {}
    partsByMessageIdMock.isLoading = false
    topicStreamStatusMock.isPending = false
    activeAgentMock.value = { id: 'agent-1', model: 'provider::model-1' }
    activeAgentMock.isLoading = false
    activeModelMock.value = { id: 'provider::model-1', name: 'Model 1' }
    activeModelMock.isLoading = false
    ipcRequestOverrideMock.fn = undefined
    currentTab.id = undefined
    currentTab.active = true
  })

  // Catches React <Activity> hide/reveal resetting pendingProvision for the same session before first send.
  it('preserves pendingProvision and options across Activity hide/reveal before first send', async () => {
    const user = userEvent.setup()
    const createCalls: Array<{ route: string; input: unknown }> = []
    const streamOpenCalls: unknown[] = []
    ipcRequestOverrideMock.fn = async (route, input) => {
      if (route === 'agent.workspace.environment.list_provisioners') {
        return [{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New copy' }]
      }
      if (route === 'agent.workspace.environment.list_by_workspace') {
        return { workspacePath: '/workspace', environments: [] }
      }
      if (route === 'agent.workspace.environment.create_session') {
        createCalls.push({ route, input })
        return { ...baseSession, environmentId: 'env-1' }
      }
      if (route === 'ai.stream.open') {
        streamOpenCalls.push(input)
        return { activeExecutions: [], reservedMessages: [] }
      }
      return route === 'ai.agent.attachment_selections.list' ? [] : undefined
    }

    const disposable = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'vcs',
        setup(ctx) {
          ctx.slots.register(agentWorkspaceProvisionerOptionsSlot, {
            id: 'options',
            provisionerId: 'worktree',
            component: ({ value, onChange }) => (
              <button type="button" onClick={() => onChange({ baseRef: 'origin/main' })}>
                Base: {(value as { baseRef?: string } | null)?.baseRef ?? 'HEAD'}
              </button>
            )
          })
        }
      })
    )

    try {
      const renderTree = (mode: 'visible' | 'hidden') => (
        <Activity mode={mode}>
          <AgentChat conversationBootstrap={makeBootstrap()} onSessionWorkspaceChange={vi.fn()} />
        </Activity>
      )
      const view = render(renderTree('visible'))

      await user.click(await screen.findByRole('checkbox', { name: 'New copy' }))
      await user.click(await screen.findByRole('button', { name: 'Base: HEAD' }))
      expect(screen.getByRole('button', { name: 'Base: origin/main' })).toBeInTheDocument()

      view.rerender(renderTree('hidden'))
      view.rerender(renderTree('visible'))

      expect(await screen.findByRole('button', { name: 'Base: origin/main' })).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'send composer message' }))

      await waitFor(() => expect(streamOpenCalls).toHaveLength(1))
      expect(createCalls).toHaveLength(1)
      expect(createCalls[0].input).toMatchObject({
        sessionId: 'session-1',
        pluginId: 'vcs',
        provisionerId: 'worktree',
        options: { baseRef: 'origin/main' }
      })
      expect(streamOpenCalls[0]).toMatchObject({
        trigger: 'submit-message',
        topicId: 'agent-session:session-1'
      })
    } finally {
      disposable.dispose()
    }
  })

  // Catches stuck pendingProvision breaking sends after disabling the plugin that provided it.
  it('clears pendingProvision when its plugin is disabled so sending uses the working copy', async () => {
    const user = userEvent.setup()
    let provisioners = [{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New copy' }]
    const createCalls: unknown[] = []
    const streamOpenCalls: unknown[] = []
    ipcRequestOverrideMock.fn = async (route, input) => {
      if (route === 'agent.workspace.environment.list_provisioners') return provisioners
      if (route === 'agent.workspace.environment.list_by_workspace') {
        return { workspacePath: '/workspace', environments: [] }
      }
      if (route === 'agent.workspace.environment.create_session') {
        createCalls.push(input)
        return baseSession
      }
      if (route === 'ai.stream.open') {
        streamOpenCalls.push(input)
        return { activeExecutions: [], reservedMessages: [] }
      }
      return route === 'ai.agent.attachment_selections.list' ? [] : undefined
    }

    const disposable = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'vcs',
        setup() {}
      })
    )

    try {
      render(<AgentChat conversationBootstrap={makeBootstrap()} onSessionWorkspaceChange={vi.fn()} />)

      const checkbox = await screen.findByRole('checkbox', { name: 'New copy' })
      await user.click(checkbox)
      expect(checkbox).toBeChecked()

      provisioners = []
      act(() => {
        uiPluginRegistry.disablePlugin('vcs')
        for (const listener of pluginStateListeners)
          listener({
            id: 'vcs',
            version: '1',
            builtin: true,
            installState: 'installed-disabled',
            runtimeState: 'dormant',
            generation: 2
          })
      })

      await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'New copy' })).not.toBeInTheDocument())
      await user.click(screen.getByRole('button', { name: 'send composer message' }))

      await waitFor(() => expect(streamOpenCalls).toHaveLength(1))
      expect(streamOpenCalls[0]).toMatchObject({
        trigger: 'submit-message',
        topicId: 'agent-session:session-1'
      })
      expect(createCalls).toEqual([])
    } finally {
      disposable.dispose()
    }
  })

  it('prevents workspace switching during provisioning and restores it after cancellation', async () => {
    const user = userEvent.setup()
    const onSessionWorkspaceChange = vi.fn()
    const creation = Promise.withResolvers<unknown>()
    ipcRequestOverrideMock.fn = async (route) => {
      if (route === 'agent.workspace.environment.list_provisioners') {
        return [{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New copy' }]
      }
      if (route === 'agent.workspace.environment.list_by_workspace') {
        return { workspacePath: '/workspace', environments: [] }
      }
      if (route === 'agent.workspace.environment.create_session') {
        return creation.promise
      }
      return undefined
    }

    render(<AgentChat conversationBootstrap={makeBootstrap()} onSessionWorkspaceChange={onSessionWorkspaceChange} />)

    await user.click(await screen.findByRole('checkbox', { name: 'New copy' }))
    expect(screen.getByRole('button', { name: 'change composer workspace' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'send composer message' }))

    await waitFor(() => {
      for (const button of screen.queryAllByRole('button', { name: /^change (composer|topbar) workspace$/ })) {
        expect(button).toBeDisabled()
      }
    })

    await act(async () => {
      creation.reject(Object.assign(new Error('Cancelled'), { code: WORKSPACE_ENVIRONMENT_CANCELLED_CODE }))
    })
    const workspaceButton = await screen.findByRole('button', { name: 'change composer workspace' })
    expect(onSessionWorkspaceChange).not.toHaveBeenCalled()
    await user.click(workspaceButton)
    expect(onSessionWorkspaceChange).toHaveBeenCalledWith('workspace-next')
  })

  // Catches status-only plugins failing to mount agentWorkspaceInlineStatusSlot when mode lists are empty.
  it('mounts the environment bar when provisioners and environments are empty but a status slot is registered', async () => {
    const disposable = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'status-plugin',
        setup(ctx) {
          ctx.slots.register(agentWorkspaceInlineStatusSlot, {
            id: 'unborn-status',
            component: ({ workspacePath }) => <span data-testid="unborn-branch-status">{workspacePath}:unborn</span>
          })
        }
      })
    )

    try {
      render(<AgentChat conversationBootstrap={makeBootstrap()} onSessionWorkspaceChange={vi.fn()} />)
      expect(await screen.findByTestId('unborn-branch-status')).toHaveTextContent('/workspace:unborn')
      expect(screen.queryByTestId('derived-workspace-mode-trigger')).not.toBeInTheDocument()
    } finally {
      disposable.dispose()
    }
  })
})
