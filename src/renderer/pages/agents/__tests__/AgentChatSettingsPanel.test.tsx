import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, PropsWithChildren, ReactNode } from 'react'
import type * as ReactI18next from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ChatPrimitives from '@renderer/components/chat/primitives'
import type * as TabHooks from '@renderer/hooks/tab'

import AgentChat from '../AgentChat'

const partsByMessageIdMock = vi.hoisted(() => ({
  value: {} as Record<string, unknown[]>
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
  updateSession: vi.fn()
}))
const modelSwitchConfirmationCacheMock = vi.hoisted(() => ({
  value: false,
  set: vi.fn()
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
const currentTab = vi.hoisted(() => ({ id: undefined as string | undefined, active: true }))
const agentSessionRefreshMock = vi.hoisted(() => vi.fn())
const citationsPanelModuleLoads = vi.hoisted(() => ({ value: 0 }))

// Tool-approval responses now go through ipcApi.request('ai.tool.respond_approval', …).
vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (route: string, input: unknown) => {
      if (route === 'ai.tool.respond_approval') return toolApprovalRespondMock(input)
      if (route === 'ai.agent.session.commands') return refreshCommandCatalogMock(input)
      if (route === 'ai.agent.session.edit_target') {
        const { messageId } = input as { messageId: string }
        return Promise.resolve({ messageId, version: 1, parts: [{ type: 'text', text: 'hello' }] })
      }
      return Promise.resolve(route === 'ai.agent.attachment_selections.list' ? [] : undefined)
    },
    on: () => () => {}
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
  return {
    ...MockUseCache,
    useSharedCache: (key: string) =>
      key === 'agent.model_switch_confirmation.skipped'
        ? [modelSwitchConfirmationCacheMock.value, modelSwitchConfirmationCacheMock.set]
        : [null, vi.fn()]
  }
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
        data-can-change-workspace={String(Boolean(props.onWorkspaceChange))}
        data-can-change-model={String(Boolean(props.canChangeModel))}>
        <button type="button" disabled={props.agentChanging} onClick={() => void props.onAgentChange?.('agent-2')}>
          change topbar agent
        </button>
        <button type="button" onClick={() => void props.onWorkspaceChange?.('workspace-next')}>
          change topbar workspace
        </button>
        <button type="button" onClick={() => void props.onModelSelect?.({ id: 'provider::model-2', name: 'Model 2' })}>
          change topbar model
        </button>
      </div>
    )
  }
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
    isLoading: false,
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
      DetailsLayout: ({ children }: PropsWithChildren) => <>{children}</>,
      Shell: ({ children }: PropsWithChildren) => <>{children}</>,
      Viewport: () => <div data-testid="agent-right-pane-viewport" />,
      Shortcuts: () => <button type="button">Shortcuts</button>
    },
    AgentTaskProgressCapsule: () => null,
    useAgentRightPaneActions: () => ({
      canOpenAgentToolFlow: true,
      canOpenArtifactFile: true,
      canPreviewInputFileInRightPane: true,
      openAgentToolFlow: agentRightPanePropsMock.openAgentToolFlow,
      openArtifactFile: agentRightPanePropsMock.openArtifactFile,
      previewInputFileInRightPane: vi.fn()
    }),
    useOptionalAgentRightPaneActions: () => undefined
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
        {props.launchOptions?.editing ? (
          <button type="button" onClick={props.launchOptions.editing.onCancel}>
            cancel edit
          </button>
        ) : null}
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
    startEditing,
    onLocalRestoreChecked
  }: {
    sessionId: string
    onOpenCitationsPanel: (payload: { citations: unknown[] }) => void
    startEditing?: (messageId: string) => Promise<void>
    onLocalRestoreChecked?: (unavailable: boolean) => void
  }) => (
    <div data-testid="agent-messages">
      <button
        type="button"
        onClick={() => onOpenCitationsPanel({ citations: [{ number: 1, url: `/tmp/${sessionId}.md` }] })}>
        open citations
      </button>
      {startEditing ? (
        <button type="button" onClick={() => void startEditing('message-1')}>
          edit message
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
  const defaultSession = { id: 'session-1', agentId: 'agent-1', accessiblePaths: [] } as any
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
    MockUseCacheUtils.resetMocks()
    partsByMessageIdMock.value = {}
    topicStreamStatusMock.isPending = false
    activeAgentMock.value = { id: 'agent-1', model: 'provider::model-1' }
    activeAgentMock.isLoading = false
    activeAgentMock.lookupId = undefined
    activeModelMock.value = { id: 'provider::model-1', name: 'Model 1' }
    activeModelMock.isLoading = false
    activeModelMock.lookupId = undefined
    modelSwitchConfirmationCacheMock.value = false
    modelSwitchConfirmationCacheMock.set.mockReset()
    modelSwitchConfirmationCacheMock.set.mockImplementation((value: boolean) => {
      modelSwitchConfirmationCacheMock.value = value
    })
    agentRightPanePropsMock.last = undefined
    agentComposerPropsMock.last = undefined
    agentConversationControlsPropsMock.last = undefined
    conversationShellPropsMock.last = undefined
    updateAgentMock.updateAgent.mockReset()
    updateAgentMock.updateAgent.mockResolvedValue({ id: 'agent-1' })
    updateSessionMock.updateSession.mockReset()
    updateSessionMock.updateSession.mockResolvedValue({ id: 'session-1' } as any)
    agentRightPanePropsMock.openAgentToolFlow.mockReset()
    agentRightPanePropsMock.openArtifactFile.mockReset()
    toolApprovalRespondMock.mockReset()
    toolApprovalRespondMock.mockResolvedValue({ ok: true })
    refreshCommandCatalogMock.mockReset().mockResolvedValue(undefined)
    currentTab.id = undefined
    currentTab.active = true
    agentSessionRefreshMock.mockReset()
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {}
    })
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

  it('resolves session context above the composer and changes an empty session workspace from the top bar', () => {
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

    fireEvent.click(screen.getByRole('button', { name: 'change topbar workspace' }))

    expect(onSessionWorkspaceChange).toHaveBeenCalledWith('workspace-next')
  })

  it('reassigns an unlinked existing session without replacing it', async () => {
    const user = userEvent.setup()
    let finishUpdate: (() => void) | undefined
    updateSessionMock.updateSession.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishUpdate = resolve
      })
    )
    activeAgentMock.value = undefined
    const session = { id: 'session-unlinked', agentId: null, accessiblePaths: [] } as any

    renderAgentChat({ conversationBootstrap: createConversationBootstrap(session) })

    const selectAgent = screen.getByRole('button', { name: 'select replacement agent' })
    await user.click(selectAgent)

    expect(updateSessionMock.updateSession).toHaveBeenCalledWith(
      { id: 'session-unlinked', agentId: 'agent-2' },
      { showSuccessToast: false }
    )
    expect(selectAgent).toBeDisabled()

    finishUpdate?.()
    await waitFor(() => expect(selectAgent).toBeEnabled())
  })

  it('re-enables agent selection when reassigning an unlinked session fails', async () => {
    const user = userEvent.setup()
    let failUpdate: ((error: Error) => void) | undefined
    updateSessionMock.updateSession.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        failUpdate = reject
      })
    )
    activeAgentMock.value = undefined
    const session = { id: 'session-unlinked', agentId: null, accessiblePaths: [] } as any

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

  it('switches the session and default model directly when the session has no messages', async () => {
    renderAgentChat()

    fireEvent.click(screen.getByRole('button', { name: 'change topbar model' }))

    await waitFor(() =>
      expect(updateAgentMock.updateAgent).toHaveBeenCalledWith(
        { id: 'agent-1', modelSessionId: 'session-1', model: 'provider::model-2' },
        { showSuccessToast: false }
      )
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('asks for confirmation before switching the model when the session has messages', async () => {
    partsByMessageIdMock.value = {
      'message-1': [{ type: 'text', text: 'hello' }]
    }

    renderAgentChat()

    fireEvent.click(screen.getByRole('button', { name: 'change topbar model' }))

    expect(screen.getByRole('dialog')).toHaveTextContent('agent.session.model_switch_confirm.description_with_default')
    expect(updateAgentMock.updateAgent).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('checkbox', { name: 'agent.session.model_switch_confirm.skip_for_app_run' }))
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(updateAgentMock.updateAgent).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'change topbar model' }))
    expect(
      screen.getByRole('checkbox', { name: 'agent.session.model_switch_confirm.skip_for_app_run' })
    ).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'agent.session.model_switch_confirm.confirm' }))

    await waitFor(() =>
      expect(updateAgentMock.updateAgent).toHaveBeenCalledWith(
        { id: 'agent-1', modelSessionId: 'session-1', model: 'provider::model-2' },
        { showSuccessToast: false }
      )
    )
  })

  it('asks the same confirmation when the profile pane switches the model of a session with messages', async () => {
    partsByMessageIdMock.value = {
      'message-1': [{ type: 'text', text: 'hello' }]
    }

    renderAgentChat()
    const { onModelChange } = agentRightPanePropsMock.last as { onModelChange: (model: unknown) => Promise<void> }
    await act(() => onModelChange({ id: 'provider::model-2', name: 'Model 2' }))

    expect(screen.getByRole('dialog')).toHaveTextContent('agent.session.model_switch_confirm.description')
    expect(updateSessionMock.updateSession).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'agent.session.model_switch_confirm.confirm' }))

    await waitFor(() =>
      expect(updateSessionMock.updateSession).toHaveBeenCalledWith(
        { id: 'session-1', model: 'provider::model-2' },
        { showSuccessToast: false }
      )
    )
    expect(updateAgentMock.updateAgent).not.toHaveBeenCalled()
  })

  it('shares the model confirmation opt-out for the current app run when requested', async () => {
    partsByMessageIdMock.value = {
      'message-1': [{ type: 'text', text: 'hello' }]
    }

    renderAgentChat()

    fireEvent.click(screen.getByRole('button', { name: 'change topbar model' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'agent.session.model_switch_confirm.skip_for_app_run' }))
    fireEvent.click(screen.getByRole('button', { name: 'agent.session.model_switch_confirm.confirm' }))

    await waitFor(() => expect(modelSwitchConfirmationCacheMock.set).toHaveBeenCalledWith(true))
  })

  it('skips model confirmations when the app-run shared cache is enabled', async () => {
    partsByMessageIdMock.value = {
      'message-1': [{ type: 'text', text: 'hello' }]
    }
    modelSwitchConfirmationCacheMock.value = true

    renderAgentChat()

    fireEvent.click(screen.getByRole('button', { name: 'change topbar model' }))

    await waitFor(() => expect(updateAgentMock.updateAgent).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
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

  it('switches the agent from the top bar in a non-empty conversation and disables switching while saving', async () => {
    const user = userEvent.setup()
    let finishUpdate: (() => void) | undefined
    updateSessionMock.updateSession.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishUpdate = resolve
      })
    )
    partsByMessageIdMock.value = {
      'message-1': [{ type: 'text', text: 'hello' }]
    }

    renderAgentChat()

    expect(screen.getByTestId('agent-conversation-controls')).toHaveAttribute('data-agent-trigger-mode', 'selector')
    const switchAgent = screen.getByRole('button', { name: 'change topbar agent' })
    expect(switchAgent).toBeEnabled()

    await user.click(switchAgent)

    expect(updateSessionMock.updateSession).toHaveBeenCalledWith(
      { id: 'session-1', agentId: 'agent-2' },
      { showSuccessToast: false }
    )
    expect(switchAgent).toBeDisabled()

    finishUpdate?.()
    await waitFor(() => expect(switchAgent).toBeEnabled())
  })

  it('disables top-bar agent switching while streaming, awaiting tool approval, or editing a message', async () => {
    const user = userEvent.setup()
    partsByMessageIdMock.value = {
      'message-1': [{ type: 'text', text: 'hello' }]
    }

    // 1. Streaming
    topicStreamStatusMock.isPending = true
    const view = renderAgentChat()
    const switchAgent = screen.getByRole('button', { name: 'change topbar agent' })
    expect(switchAgent).toBeDisabled()
    await act(() => agentConversationControlsPropsMock.last.onAgentChange('agent-2'))
    expect(updateSessionMock.updateSession).not.toHaveBeenCalled()

    // Idle re-enables switching
    topicStreamStatusMock.isPending = false
    view.rerender(<AgentChat conversationBootstrap={createConversationBootstrap()} />)
    expect(switchAgent).toBeEnabled()

    // 2. Pending tool approval
    partsByMessageIdMock.value = {
      'message-1': [
        {
          type: 'tool-CustomTool',
          toolName: 'CustomTool',
          toolCallId: 'call-1',
          state: 'approval-requested',
          input: { command: 'pnpm test' },
          approval: { id: 'approval-1' }
        }
      ]
    }
    view.rerender(<AgentChat conversationBootstrap={createConversationBootstrap()} />)
    expect(switchAgent).toBeDisabled()
    await act(() => agentConversationControlsPropsMock.last.onAgentChange('agent-2'))
    expect(updateSessionMock.updateSession).not.toHaveBeenCalled()

    // 3. Editing a message
    partsByMessageIdMock.value = {
      'message-1': [{ type: 'text', text: 'hello' }]
    }
    view.rerender(<AgentChat conversationBootstrap={createConversationBootstrap()} />)
    expect(switchAgent).toBeEnabled()

    await user.click(screen.getByRole('button', { name: 'edit message' }))
    const cancelEdit = await screen.findByRole('button', { name: 'cancel edit' })
    expect(switchAgent).toBeDisabled()
    await act(() => agentConversationControlsPropsMock.last.onAgentChange('agent-2'))
    expect(updateSessionMock.updateSession).not.toHaveBeenCalled()

    await user.click(cancelEdit)
    expect(switchAgent).toBeEnabled()
    await user.click(switchAgent)
    expect(updateSessionMock.updateSession).toHaveBeenCalledWith(
      { id: 'session-1', agentId: 'agent-2' },
      { showSuccessToast: false }
    )
  })

  it('clears the local restore unavailable banner when switching to another agent in the same session', async () => {
    const user = userEvent.setup()
    const openNew = vi.fn()
    const localAcpAgent1 = {
      id: 'agent-1',
      type: 'local',
      localRuntime: {
        providerId: 'custom-provider-1',
        executableOverride: '/custom/acp-1',
        enabled: true,
        args: [],
        env: {}
      }
    }
    const localAcpAgent2 = {
      id: 'agent-2',
      type: 'local',
      localRuntime: {
        providerId: 'custom-provider-2',
        executableOverride: '/custom/acp-2',
        enabled: true,
        args: [],
        env: {}
      }
    }
    const standardAgent = {
      id: 'agent-3',
      type: 'claude-code',
      model: 'provider::model-1'
    }

    activeAgentMock.value = localAcpAgent1
    const view = renderAgentChat({
      conversationBootstrap: createConversationBootstrap({ ...defaultSession, agentId: 'agent-1' }),
      onStartNewTaskConversation: openNew
    })

    await user.click(screen.getByRole('button', { name: 'Restore unavailable' }))
    expect(screen.getByText('local_agents.no_resume')).toBeInTheDocument()
    expect(screen.queryByTestId('agent-composer')).not.toBeInTheDocument()

    // Switching to another ACP agent clears the stale unavailable banner and re-enters checking state.
    activeAgentMock.value = localAcpAgent2
    view.rerender(
      <AgentChat
        conversationBootstrap={createConversationBootstrap({ ...defaultSession, agentId: 'agent-2' })}
        onStartNewTaskConversation={openNew}
      />
    )
    expect(screen.queryByText('local_agents.no_resume')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('common.loading')

    // Switching to a standard agent renders the composer without the unavailable banner.
    activeAgentMock.value = standardAgent
    view.rerender(
      <AgentChat
        conversationBootstrap={createConversationBootstrap({ ...defaultSession, agentId: 'agent-3' })}
        onStartNewTaskConversation={openNew}
      />
    )
    expect(screen.queryByText('local_agents.no_resume')).not.toBeInTheDocument()
    expect(screen.getByTestId('agent-composer')).toBeInTheDocument()

    // Switching back to the original ACP agent does not resurrect the stale unavailable state.
    activeAgentMock.value = localAcpAgent1
    view.rerender(
      <AgentChat
        conversationBootstrap={createConversationBootstrap({ ...defaultSession, agentId: 'agent-1' })}
        onStartNewTaskConversation={openNew}
      />
    )
    expect(screen.queryByText('local_agents.no_resume')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('common.loading')
  })
})
