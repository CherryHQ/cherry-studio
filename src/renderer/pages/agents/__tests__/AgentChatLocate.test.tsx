import { render, screen, waitFor } from '@testing-library/react'
import type * as MotionReact from 'motion/react'
import type { ComponentProps, PropsWithChildren, ReactNode } from 'react'
import type * as ReactI18next from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ChatPrimitives from '@renderer/components/chat/primitives'
import { FileEditSessionProvider } from '@renderer/components/FileEditSessionProvider'
import { DataApiError, ErrorCode } from '@shared/data/api/errors'

import AgentChat from '../AgentChat'

const renderAgentChat = (ui: ReactNode) => render(ui, { wrapper: FileEditSessionProvider })

vi.mock('@cherrystudio/ui', async (importOriginal) => ({
  ...(await importOriginal()),
  Badge: ({ children }: PropsWithChildren) => <span>{children}</span>,
  Button: ({ children, ...props }: PropsWithChildren<Record<string, unknown>>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  HoverCard: ({ children }: PropsWithChildren) => <div>{children}</div>,
  HoverCardContent: ({ children }: PropsWithChildren) => <div>{children}</div>,
  HoverCardTrigger: ({ children }: PropsWithChildren) => <>{children}</>,
  Tabs: ({ children }: PropsWithChildren) => <div>{children}</div>,
  TabsContent: ({ children }: PropsWithChildren) => <div>{children}</div>,
  TabsList: ({ children }: PropsWithChildren) => <div>{children}</div>,
  TabsTrigger: ({ children, ...props }: PropsWithChildren<Record<string, unknown>>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  Tooltip: ({ children }: PropsWithChildren) => children
}))

vi.mock('@renderer/components/chat/shell/ChatAppShell', () => ({
  ChatAppShell: ({
    pane,
    paneOpen,
    panePosition,
    topBar,
    sidePanel,
    main,
    centerContent,
    bottomComposer,
    overlay,
    centerOverlay
  }: {
    pane?: ReactNode
    paneOpen?: boolean
    panePosition?: string
    topBar?: ReactNode
    sidePanel?: ReactNode
    main?: ReactNode
    centerContent?: ReactNode
    bottomComposer?: ReactNode
    overlay?: ReactNode
    centerOverlay?: ReactNode
  }) => (
    <div data-testid="chat-app-shell" data-pane-open={String(Boolean(paneOpen))} data-pane-position={panePosition}>
      <div>{topBar}</div>
      <div>{pane}</div>
      <div>{sidePanel}</div>
      <div>{centerContent ?? main}</div>
      <div>{bottomComposer}</div>
      <div>{centerOverlay}</div>
      <div>{overlay}</div>
    </div>
  )
}))

vi.mock('@renderer/components/chat/shell/ConversationShell', () => ({
  default: ({
    pane,
    paneOpen,
    panePosition,
    topBar,
    topRightTool,
    sidePanel,
    center,
    overlay,
    centerOverlay,
    rightPane
  }: {
    pane?: ReactNode
    paneOpen?: boolean
    panePosition?: string
    topBar?: ReactNode
    topRightTool?: ReactNode
    sidePanel?: ReactNode
    center?: ReactNode
    overlay?: ReactNode
    centerOverlay?: ReactNode
    rightPane?: ReactNode
  }) => (
    <div data-testid="chat-app-shell" data-pane-open={String(Boolean(paneOpen))} data-pane-position={panePosition}>
      <div>{topBar}</div>
      <div>{topRightTool}</div>
      <div>{pane}</div>
      <div>{sidePanel}</div>
      <div>{center}</div>
      <div>{centerOverlay}</div>
      <div>{overlay}</div>
      {rightPane}
    </div>
  )
}))

vi.mock('@renderer/components/chat/shell/ConversationCenterState', () => ({
  default: ({ state }: { state: string }) => <div data-testid="conversation-center-state" data-state={state} />
}))

vi.mock('@renderer/components/chat/primitives', async (importActual) => ({
  ...(await importActual<typeof ChatPrimitives>()),
  EmptyState: ({ title, description }: { title?: string; description?: string }) => (
    <div>
      {title}
      {description}
    </div>
  ),
  LoadingState: () => <div />
}))

vi.mock('@renderer/components/chat/shell/RightPaneHost', () => ({
  RightPaneHost: ({ children, open }: PropsWithChildren<{ open?: boolean }>) => (
    <section data-testid="agent-right-pane" data-open={String(Boolean(open))}>
      {open ? children : null}
    </section>
  ),
  PersistentRightPaneHost: ({ children, open }: PropsWithChildren<{ open?: boolean }>) => (
    <section data-testid="agent-right-pane" data-open={String(Boolean(open))}>
      {children}
    </section>
  )
}))

vi.mock('@renderer/components/chat/panes/ArtifactPane', () => ({
  ARTIFACT_PANE_WIDTH: 460,
  normalizeArtifactPaneFilePath: (workspacePath: string, rawPath: string) =>
    rawPath.startsWith(`${workspacePath}/`) ? rawPath.slice(workspacePath.length + 1) : rawPath,
  resolveArtifactPaneFileSelection: (workspacePath: string | undefined, rawPath: string) =>
    workspacePath ? { workspacePath, filePath: rawPath.replace(`${workspacePath}/`, '') } : null,
  ArtifactPaneView: () => <div />
}))

vi.mock('@renderer/components/composer/ComposerContext', () => ({
  ComposerContextProvider: ({ children }: PropsWithChildren) => <>{children}</>
}))

vi.mock('@renderer/components/composer/ComposerCore', () => ({
  default: ({ fallback }: { fallback: ReactNode }) => <>{fallback}</>
}))

vi.mock('@renderer/components/composer/useToolApprovalComposerOverrides', () => ({
  useToolApprovalComposerOverrides: () => []
}))

vi.mock('@renderer/components/composer/ComposerDockTransitionFrame', () => ({
  default: ({ main, composer }: { main: ReactNode; composer: ReactNode }) => (
    <div>
      {main}
      {composer}
    </div>
  )
}))

vi.mock('@renderer/components/composer/variants/AgentComposer', () => ({
  default: () => <div />,
  AgentHomeComposer: () => <div />,
  MissingAgentHomeComposer: () => <div />
}))

vi.mock('@renderer/components/QuickPanel', () => ({
  QuickPanelProvider: ({ children }: PropsWithChildren) => <>{children}</>
}))

vi.mock('motion/react', async (importOriginal) => ({
  ...(await importOriginal<typeof MotionReact>()),
  AnimatePresence: ({ children }: PropsWithChildren) => <>{children}</>,
  useReducedMotion: () => false
}))

vi.mock('@renderer/components/NavbarIcon', () => ({
  default: ({ children, ...props }: PropsWithChildren<Record<string, unknown>>) => (
    <button type="button" {...props}>
      {children}
    </button>
  )
}))

vi.mock('@renderer/data/hooks/useCache', async () => {
  const { MockUseCache } = await import('@test-mocks/renderer/useCache')

  return {
    ...MockUseCache,
    useCache: MockUseCache.useCache,
    useSharedCache: () => [null, vi.fn()],
    useSharedCacheValue: () => undefined,
    usePersistCache: MockUseCache.usePersistCache
  }
})

vi.mock('@renderer/data/hooks/usePreference', () => ({
  usePreference: (key: string) => [key === 'chat.narrow_mode' ? false : 'none', vi.fn()]
}))

vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgent: () => ({
    agent: { id: 'agent-1', model: 'provider::model-1' },
    isLoading: false
  }),
  useAgents: () => ({
    agents: [{ id: 'agent-1', model: 'provider::model-1' }],
    isLoading: false
  }),
  useUpdateAgent: () => ({ updateModel: vi.fn() })
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModelById: (modelId?: string | null) => ({
    model: modelId ? { id: modelId, name: 'Model 1' } : undefined,
    isLoading: false
  })
}))

vi.mock('@renderer/hooks/agent/useAgentWorkspaceWarning', () => ({
  useAgentWorkspaceWarning: () => undefined
}))

const activeSessionMocks = vi.hoisted(() => ({
  result: {
    activeSessionId: 'session-1',
    session: { id: 'session-1', agentId: 'agent-1', workspace: { path: '/tmp/workspace' } },
    isLoading: false,
    setActiveSessionId: vi.fn()
  } as {
    activeSessionId: string | null
    session: { id: string; agentId: string | null; workspace: { path: string } | null } | undefined
    isLoading: boolean
    setActiveSessionId: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  }
}))

const agentSessionPartsMocks = vi.hoisted(() => ({
  loadOlder: vi.fn(),
  locateAgentMessageInList: vi.fn(),
  scrollToEnd: vi.fn(),
  result: {
    messages: [] as any[],
    isLoading: false,
    hasOlder: false,
    error: undefined as Error | undefined,
    loadOlder: vi.fn(),
    refresh: vi.fn(),
    deleteMessage: vi.fn()
  }
}))

vi.mock('@renderer/hooks/agent/useSession', () => ({
  useActiveSession: () => activeSessionMocks.result,
  useUpdateSession: () => ({ updateSession: vi.fn() })
}))

vi.mock('@renderer/hooks/useAgentSessionParts', () => ({
  useAgentSessionParts: () => agentSessionPartsMocks.result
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
  useTopicStreamStatus: () => ({ isPending: false })
}))

vi.mock('@renderer/utils/agentSession', () => ({
  buildAgentFileWorkspaceKey: (workspaceId?: string | null, workspacePath?: string) =>
    `${workspaceId ?? ''}\0${workspacePath ?? ''}`
}))

vi.mock('../messages/agentMessageListAdapter', () => ({
  scrollAgentMessageListToEnd: (...args: unknown[]) => agentSessionPartsMocks.scrollToEnd(...args),
  locateAgentMessageInList: (...args: unknown[]) => agentSessionPartsMocks.locateAgentMessageInList(...args)
}))

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('../components/AgentChatNavbar', () => ({
  AgentChatNavbar: ({ tools }: { tools?: ReactNode }) => <div data-testid="agent-chat-navbar">{tools}</div>
}))

vi.mock('../components/AgentSessionMessages', () => ({
  default: ({ sessionId }: { sessionId: string }) => <div data-testid="agent-messages" data-session-id={sessionId} />
}))

vi.mock('@renderer/components/chat/citations/CitationsPanel', () => ({
  default: ({ open }: { open: boolean }) => <div data-testid="citations-panel" data-open={String(open)} />
}))

describe('AgentChat locate pending message', () => {
  const createConversationBootstrap = (
    session: ComponentProps<typeof AgentChat>['conversationBootstrap']['session'] = activeSessionMocks.result
      .session as ComponentProps<typeof AgentChat>['conversationBootstrap']['session'],
    sessionLoading = activeSessionMocks.result.isLoading,
    sessionSource: ComponentProps<typeof AgentChat>['conversationBootstrap']['sessionSource'] = session
      ? 'query'
      : 'none'
  ): ComponentProps<typeof AgentChat>['conversationBootstrap'] => ({
    session,
    sessionLoading,
    sessionSource,
    resources: {
      agent: session?.agentId ? ({ id: session.agentId, model: 'provider::model-1' } as any) : undefined,
      agentLoading: false,
      model: session?.agentId ? ({ id: 'provider::model-1', name: 'Model 1' } as any) : undefined,
      modelLoading: false
    }
  })
  const activeSessionProps = (): Pick<ComponentProps<typeof AgentChat>, 'conversationBootstrap'> => ({
    conversationBootstrap: createConversationBootstrap()
  })

  beforeEach(() => {
    activeSessionMocks.result = {
      activeSessionId: 'session-1',
      session: { id: 'session-1', agentId: 'agent-1', workspace: { path: '/tmp/workspace' } },
      isLoading: false,
      setActiveSessionId: vi.fn()
    }
    agentSessionPartsMocks.loadOlder = vi.fn()
    agentSessionPartsMocks.locateAgentMessageInList = vi.fn()
    agentSessionPartsMocks.scrollToEnd = vi.fn()
    agentSessionPartsMocks.result = {
      messages: [],
      isLoading: false,
      hasOlder: false,
      error: undefined,
      loadOlder: agentSessionPartsMocks.loadOlder,
      refresh: vi.fn(),
      deleteMessage: vi.fn()
    }
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        ai: {
          toolApproval: {
            respond: vi.fn()
          }
        },
        file: {
          getMetadata: vi.fn().mockResolvedValue({ kind: 'file', size: 1024 })
        },
        // Replacing `window.api` wholesale drops the setup's IpcApi bridge, which `useIpcOn`
        // subscribers in the tree call on mount.
        ipcApi: {
          request: vi.fn().mockResolvedValue(undefined),
          on: vi.fn(() => () => {})
        }
      }
    })
  })

  it.each([true, false])('retains navigation while a center surface hides messages (end=%s)', async (toEnd) => {
    agentSessionPartsMocks.result.messages = [{ id: 'target', role: 'user', parts: [] }]
    const handled = vi.fn()
    const props = {
      ...activeSessionProps(),
      locateMessageId: toEnd ? undefined : 'target',
      locateToEnd: toEnd,
      onLocateMessageHandled: handled
    }
    const { rerender } = renderAgentChat(<AgentChat {...props} centerSurface={{ content: <div>History</div> }} />)
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
    expect(handled).not.toHaveBeenCalled()
    expect(agentSessionPartsMocks.locateAgentMessageInList).not.toHaveBeenCalled()
    expect(agentSessionPartsMocks.scrollToEnd).not.toHaveBeenCalled()

    rerender(<AgentChat {...props} />)
    // Navigation must claim the viewport before the initial-restore animation frame.
    expect(handled).toHaveBeenCalledOnce()
    if (toEnd) expect(agentSessionPartsMocks.scrollToEnd).toHaveBeenCalledWith('agent-session:session-1')
    else
      expect(agentSessionPartsMocks.locateAgentMessageInList).toHaveBeenCalledWith(
        'agent-session:session-1',
        'target',
        true
      )
  })

  it.each([true, false])(
    'scrolls to the end for an explicit end request or a missing anchor (explicit=%s)',
    async (explicit) => {
      const handled = vi.fn()
      renderAgentChat(
        <AgentChat
          {...activeSessionProps()}
          locateToEnd={explicit}
          locateMessageId={explicit ? undefined : 'deleted-message'}
          onLocateMessageHandled={handled}
        />
      )
      await waitFor(() => expect(agentSessionPartsMocks.scrollToEnd).toHaveBeenCalledWith('agent-session:session-1'))
      expect(handled).toHaveBeenCalledOnce()
      expect(agentSessionPartsMocks.loadOlder).not.toHaveBeenCalled()
    }
  )

  it('keeps pending locate requests while session history is still loading', () => {
    const onLocateMessageHandled = vi.fn()
    agentSessionPartsMocks.result = {
      ...agentSessionPartsMocks.result,
      messages: [{ id: 'session-message-old', role: 'user', parts: [] }],
      isLoading: true,
      hasOlder: true,
      loadOlder: agentSessionPartsMocks.loadOlder
    }

    renderAgentChat(
      <AgentChat
        {...activeSessionProps()}
        pane={<aside data-testid="session-pane" />}
        paneOpen={true}
        panePosition="left"
        locateMessageId="session-message-target"
        onLocateMessageHandled={onLocateMessageHandled}
      />
    )

    expect(agentSessionPartsMocks.loadOlder).not.toHaveBeenCalled()
    expect(agentSessionPartsMocks.locateAgentMessageInList).not.toHaveBeenCalled()
    expect(onLocateMessageHandled).not.toHaveBeenCalled()
  })

  it('loads older session history for pending locate and clears it only after the target appears', async () => {
    const onLocateMessageHandled = vi.fn()
    agentSessionPartsMocks.result = {
      ...agentSessionPartsMocks.result,
      messages: [{ id: 'session-message-old', role: 'user', parts: [] }],
      isLoading: false,
      hasOlder: true,
      loadOlder: agentSessionPartsMocks.loadOlder
    }

    const { rerender } = renderAgentChat(
      <AgentChat
        {...activeSessionProps()}
        pane={<aside data-testid="session-pane" />}
        paneOpen={true}
        panePosition="left"
        locateMessageId="session-message-target"
        onLocateMessageHandled={onLocateMessageHandled}
      />
    )

    await waitFor(() => expect(agentSessionPartsMocks.loadOlder).toHaveBeenCalledTimes(1))
    expect(onLocateMessageHandled).not.toHaveBeenCalled()

    agentSessionPartsMocks.result = {
      ...agentSessionPartsMocks.result,
      messages: [
        { id: 'session-message-old', role: 'user', parts: [] },
        { id: 'session-message-target', role: 'assistant', parts: [] }
      ],
      isLoading: false,
      hasOlder: false,
      loadOlder: agentSessionPartsMocks.loadOlder
    }
    rerender(
      <AgentChat
        {...activeSessionProps()}
        pane={<aside data-testid="session-pane" />}
        paneOpen={true}
        panePosition="left"
        locateMessageId="session-message-target"
        onLocateMessageHandled={onLocateMessageHandled}
      />
    )

    await waitFor(() => {
      expect(agentSessionPartsMocks.locateAgentMessageInList).toHaveBeenCalledWith(
        'agent-session:session-1',
        'session-message-target',
        true
      )
      expect(onLocateMessageHandled).toHaveBeenCalledTimes(1)
    })
  })

  it('retries a pending locate jump when a concurrent refresh rejected the first attempt', async () => {
    const onLocateMessageHandled = vi.fn()
    const loadOlderWhileRefreshing = vi.fn(() => false)
    const loadOlderAfterRefresh = vi.fn(() => true)
    const baseProps = {
      ...activeSessionProps(),
      pane: <aside data-testid="session-pane" />,
      paneOpen: true,
      panePosition: 'left' as const,
      locateMessageId: 'session-message-target',
      onLocateMessageHandled
    }
    agentSessionPartsMocks.result = {
      ...agentSessionPartsMocks.result,
      messages: [{ id: 'session-message-old', role: 'user', parts: [] }],
      isLoading: false,
      hasOlder: true,
      loadOlder: loadOlderWhileRefreshing
    }

    const { rerender } = renderAgentChat(<AgentChat {...baseProps} />)

    await waitFor(() => expect(loadOlderWhileRefreshing).toHaveBeenCalledTimes(1))
    expect(onLocateMessageHandled).not.toHaveBeenCalled()

    // Background refresh completes with unchanged message count; new loadOlder accepts the call.
    agentSessionPartsMocks.result = {
      ...agentSessionPartsMocks.result,
      messages: [{ id: 'session-message-old', role: 'user', parts: [] }],
      isLoading: false,
      hasOlder: true,
      loadOlder: loadOlderAfterRefresh
    }
    rerender(<AgentChat {...baseProps} />)

    await waitFor(() => expect(loadOlderAfterRefresh).toHaveBeenCalledTimes(1))
    expect(onLocateMessageHandled).not.toHaveBeenCalled()

    agentSessionPartsMocks.result = {
      ...agentSessionPartsMocks.result,
      messages: [
        { id: 'session-message-old', role: 'user', parts: [] },
        { id: 'session-message-target', role: 'assistant', parts: [] }
      ],
      isLoading: false,
      hasOlder: false,
      loadOlder: loadOlderAfterRefresh
    }
    rerender(<AgentChat {...baseProps} />)

    await waitFor(() => {
      expect(agentSessionPartsMocks.locateAgentMessageInList).toHaveBeenCalledWith(
        'agent-session:session-1',
        'session-message-target',
        true
      )
      expect(onLocateMessageHandled).toHaveBeenCalledTimes(1)
    })
  })

  it('continues locating an older message after a retryable history error recovers with unchanged count', async () => {
    const onLocateMessageHandled = vi.fn()
    const loadOlder = vi.fn(() => true)
    const baseProps = {
      ...activeSessionProps(),
      pane: <aside data-testid="session-pane" />,
      paneOpen: true,
      panePosition: 'left' as const,
      locateMessageId: 'page-2-target',
      onLocateMessageHandled
    }
    agentSessionPartsMocks.result = {
      ...agentSessionPartsMocks.result,
      messages: [{ id: 'page-1-msg', role: 'user', parts: [] }],
      isLoading: false,
      hasOlder: true,
      error: new DataApiError(ErrorCode.TIMEOUT, 'Timeout', 504),
      loadOlder
    }

    const { rerender } = renderAgentChat(<AgentChat {...baseProps} />)

    await waitFor(() => expect(loadOlder).toHaveBeenCalledTimes(1))
    expect(onLocateMessageHandled).not.toHaveBeenCalled()

    // A repeated retryable error must not trigger an infinite retry loop.
    agentSessionPartsMocks.result = {
      ...agentSessionPartsMocks.result,
      messages: [{ id: 'page-1-msg', role: 'user', parts: [] }],
      isLoading: false,
      hasOlder: true,
      error: new DataApiError(ErrorCode.TIMEOUT, 'Timeout again', 504),
      loadOlder
    }
    rerender(<AgentChat {...baseProps} />)
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
    expect(loadOlder).toHaveBeenCalledTimes(1)

    // Once revalidation clears the error with the same message count, locate must request page 2.
    agentSessionPartsMocks.result = {
      ...agentSessionPartsMocks.result,
      messages: [{ id: 'page-1-msg', role: 'user', parts: [] }],
      isLoading: false,
      hasOlder: true,
      error: undefined,
      loadOlder
    }
    rerender(<AgentChat {...baseProps} />)

    await waitFor(() => expect(loadOlder).toHaveBeenCalledTimes(2))
    expect(onLocateMessageHandled).not.toHaveBeenCalled()

    agentSessionPartsMocks.result = {
      ...agentSessionPartsMocks.result,
      messages: [
        { id: 'page-1-msg', role: 'user', parts: [] },
        { id: 'page-2-target', role: 'assistant', parts: [] }
      ],
      isLoading: false,
      hasOlder: false,
      error: undefined,
      loadOlder
    }
    rerender(<AgentChat {...baseProps} />)

    await waitFor(() => {
      expect(agentSessionPartsMocks.locateAgentMessageInList).toHaveBeenCalledWith(
        'agent-session:session-1',
        'page-2-target',
        true
      )
      expect(onLocateMessageHandled).toHaveBeenCalledTimes(1)
    })
  })

  it('opens the classic-layout resource pane when a locate reveal request arrives on the same session branch', async () => {
    const resourcePane = { node: <div data-testid="session-resource-list">Sessions</div>, label: 'title.work' }
    const baseProps = {
      ...activeSessionProps(),
      pane: <aside data-testid="session-pane" />,
      paneOpen: true,
      panePosition: 'left' as const,
      resourcePane,
      sessionPaneOpen: false,
      onSessionPaneOpenChange: vi.fn()
    }

    const { rerender } = renderAgentChat(<AgentChat {...baseProps} />)

    expect(screen.getByTestId('agent-right-pane')).toHaveAttribute('data-open', 'false')

    rerender(
      <AgentChat
        {...baseProps}
        resourcePaneRevealRequest={{ itemId: 'session-2', requestId: 1, clearFilters: true, clearQuery: true }}
      />
    )

    await waitFor(() => expect(screen.getByTestId('agent-right-pane')).toHaveAttribute('data-open', 'true'))
    expect(screen.getByTestId('session-resource-list')).toBeInTheDocument()
  })

  it('seeds the classic-layout resource pane open on the first frame when the session pane is persisted open', () => {
    const resourcePane = { node: <div data-testid="session-resource-list">Sessions</div>, label: 'title.work' }

    renderAgentChat(
      <AgentChat
        {...activeSessionProps()}
        pane={<aside data-testid="session-pane" />}
        paneOpen={true}
        panePosition="left"
        resourcePane={resourcePane}
        sessionPaneOpen={true}
        onSessionPaneOpenChange={vi.fn()}
      />
    )

    // No reveal request: the stable AgentChat shell seeds `open` directly from sessionPaneOpen.
    expect(screen.getByTestId('agent-right-pane')).toHaveAttribute('data-open', 'true')
  })

  it('keeps the classic-layout resource pane open across missing-agent selection → persistent session handoff', async () => {
    const resourcePane = { node: <div data-testid="session-resource-list">Sessions</div>, label: 'title.work' }

    const { rerender } = renderAgentChat(
      <AgentChat
        conversationBootstrap={createConversationBootstrap(null, false, 'none')}
        missingAgentSelection={true}
        pane={<aside data-testid="session-pane" />}
        paneOpen={true}
        panePosition="left"
        resourcePane={resourcePane}
        sessionPaneOpen={true}
        onSessionPaneOpenChange={vi.fn()}
      />
    )

    // The stable shell is seeded once and survives the capability readiness handoff.
    const rightPane = screen.getByTestId('agent-right-pane')
    expect(rightPane).toHaveAttribute('data-open', 'true')

    // Hand off to the persisted session without replacing the Shell/Viewport owner.
    rerender(
      <AgentChat
        {...activeSessionProps()}
        pane={<aside data-testid="session-pane" />}
        paneOpen={true}
        panePosition="left"
        resourcePane={resourcePane}
        sessionPaneOpen={true}
        onSessionPaneOpenChange={vi.fn()}
      />
    )

    await waitFor(() => expect(screen.getByTestId('agent-right-pane')).toHaveAttribute('data-open', 'true'))
  })
})
