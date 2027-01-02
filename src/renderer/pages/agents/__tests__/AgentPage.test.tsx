import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Activity, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import { WindowFrameProvider } from '@renderer/components/chat/shell/WindowFrameContext'
import {
  getAgentDraftCacheKey,
  readAgentDraftCache
} from '@renderer/components/composer/variants/agent/agentDraftCache'
import { useCommandHandler } from '@renderer/hooks/command'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

vi.unmock('@cherrystudio/ui')

const agentPageMocks = vi.hoisted(() => ({
  historyOnActiveRecordChange: undefined as ((sessionId: string | null) => void) | undefined,
  historyOnPending: undefined as ((id: string | null) => void) | undefined,
  workspace: {
    id: 'workspace-a',
    name: 'Workspace A',
    path: '/workspace/a',
    type: 'user',
    orderKey: 'a0',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  },
  workspaceNext: {
    id: 'workspace-next',
    name: 'Workspace Next',
    path: '/workspace/next',
    type: 'user',
    orderKey: 'a1',
    createdAt: '2026-01-02T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z'
  },
  persistedSession: {
    id: 'session-created',
    agentId: 'agent-a',
    name: 'hello',
    description: '',
    workspaceId: 'workspace-a',
    workspace: {
      id: 'workspace-a',
      name: 'Workspace A',
      path: '/workspace/a',
      type: 'user',
      orderKey: 'a0',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    orderKey: 'p0',
    lastActivityAt: '2026-01-03T00:00:00.000Z',
    createdAt: '2026-01-03T00:00:00.000Z',
    updatedAt: '2026-01-03T00:00:00.000Z'
  },
  agents: [{ id: 'agent-a', model: 'model-a', name: 'Agent A' }] as Array<{
    id: string
    model: string
    name: string
    configuration?: Record<string, unknown>
  }>,
  agentsLoading: false,
  agentsError: undefined as Error | undefined,
  lastUsedAgentId: null as string | null,
  lastUsedSessionId: null as string | null,
  classicLayoutRightPaneOpenOverride: null as boolean | null,
  agentResourceListSessionsSource: undefined as unknown,
  agentSidePanelSessionsSource: undefined as unknown,
  activeSessionOptions: null as {
    activeSessionId: string | null
    setActiveSessionId: (id: string | null) => void
  } | null,
  pendingSession: null as any,
  fileNavigationRequest: vi.fn((transition: () => void) => transition()),
  setLastUsedAgentId: vi.fn(),
  setLastUsedSessionId: vi.fn(),
  setClassicLayoutRightPaneOpenOverride: vi.fn(),
  setShowSidebar: vi.fn(),
  closeConversationTabs: vi.fn(),
  sessionDisplayMode: 'time' as 'time' | 'workdir' | 'agent' | 'status',
  sessionPanePosition: 'right' as 'left' | 'right',
  isActiveTab: false,
  showSidebar: false,
  routeSearch: { sessionId: 'session-initial' } as Record<string, unknown>,
  tabUrl: '/app/agents?sessionId=session-initial',
  tabMetadata: {} as Record<string, unknown>,
  navigate: vi.fn(),
  composerLaunchOptions: undefined as any,
  dataApiGet: vi.fn(),
  dataApiPost: vi.fn(),
  dataApiDelete: vi.fn(),
  loadLatestSession: vi.fn(),
  reuseOrCreateSession: vi.fn(),
  updateSession: vi.fn(),
  setSessionWorkspace: vi.fn(),
  invalidateCache: vi.fn(),
  createdAgentSessionsSource: undefined as unknown,
  rightPanelSessionsSource: undefined as unknown,
  classicLayoutSessions: [] as Array<{
    id: string
    agentId?: string
    name: string
    isNameManuallyEdited?: boolean
    lastActivityAt?: string
    createdAt?: string
    updatedAt: string
    workspaceId?: string
    workspace?: { type?: string }
  }>,
  sessionsFirstPageLoading: false,
  sessionsLoadingAll: false,
  sessionsFullyLoaded: true
}))

const activeSessionMocks = vi.hoisted(() => ({
  session: null as any,
  isLoading: false,
  mutate: vi.fn(),
  error: undefined as Error | undefined,
  sessionSource: 'none' as 'query' | 'pending' | 'none'
}))

const ipcMocks = vi.hoisted(() => ({ request: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: ipcMocks.request }, useIpcOn: vi.fn() }))

vi.mock('@data/DataApiService', () => ({
  dataApiService: {
    get: agentPageMocks.dataApiGet,
    post: agentPageMocks.dataApiPost
  }
}))

vi.mock('@renderer/hooks/resourceViewSources', () => ({
  useAgentSessionsSource: () => {
    const source = {
      sessions: agentPageMocks.classicLayoutSessions,
      isFullyLoaded: agentPageMocks.sessionsFullyLoaded,
      isLoadingAll: agentPageMocks.sessionsLoadingAll,
      isLoading: agentPageMocks.sessionsFirstPageLoading,
      hasMore: false,
      loadLatestSession: agentPageMocks.loadLatestSession,
      reuseOrCreateSession: agentPageMocks.reuseOrCreateSession
    }
    agentPageMocks.createdAgentSessionsSource = source
    return source
  }
}))

vi.mock('@renderer/hooks/command', () => ({
  useCommandHandler: vi.fn(),
  useResolvedCommand: () => ({
    enabled: true,
    execute: vi.fn(),
    label: 'Toggle sidebar',
    shortcutLabel: ''
  })
}))

vi.mock('@data/hooks/usePreference', async () => {
  const React = await import('react')

  return {
    usePreference: (key: string) => {
      const [value, setValue] = React.useState<unknown>(
        key === 'topic.tab.show'
          ? agentPageMocks.showSidebar
          : key === 'agent.session.display_mode'
            ? agentPageMocks.sessionDisplayMode
            : key === 'agent.session.position'
              ? agentPageMocks.sessionPanePosition
              : undefined
      )
      const setPreference = vi.fn(async (nextValue: unknown) => {
        if (key === 'topic.tab.show') {
          agentPageMocks.showSidebar = Boolean(nextValue)
          agentPageMocks.setShowSidebar(nextValue)
        } else if (key === 'agent.session.display_mode') {
          agentPageMocks.sessionDisplayMode = nextValue as 'time' | 'workdir' | 'agent' | 'status'
        } else if (key === 'agent.session.position') {
          agentPageMocks.sessionPanePosition = nextValue as 'left' | 'right'
        }
        setValue(nextValue)
      })

      return [value, setPreference]
    }
  }
})

vi.mock('@renderer/hooks/agent/useAgentSessionStreamStatuses', () => ({
  useAgentSessionStreamStatuses: () => new Map()
}))

vi.mock('@renderer/data/hooks/useCache', async () => {
  const React = await import('react')

  return {
    useCache: () => [undefined, vi.fn()],
    useSharedCache: () => [null, vi.fn()],
    usePersistCache: (key: string) => {
      const initialValue = (() => {
        switch (key) {
          case 'ui.agent.last_used_agent_id':
            return agentPageMocks.lastUsedAgentId
          case 'ui.agent.last_used_session_id':
            return agentPageMocks.lastUsedSessionId
          case 'ui.agent.right_pane_open_override':
            return agentPageMocks.classicLayoutRightPaneOpenOverride
          default:
            return undefined
        }
      })()
      const [value, setValue] = React.useState(initialValue)
      if (
        key !== 'ui.agent.last_used_agent_id' &&
        key !== 'ui.agent.last_used_session_id' &&
        key !== 'ui.agent.right_pane_open_override'
      ) {
        return [undefined, vi.fn()]
      }

      const setCache = vi.fn((nextValue: string | boolean | null) => {
        if (key === 'ui.agent.last_used_agent_id') {
          agentPageMocks.lastUsedAgentId = nextValue as string | null
          agentPageMocks.setLastUsedAgentId(nextValue)
        } else if (key === 'ui.agent.last_used_session_id') {
          agentPageMocks.lastUsedSessionId = nextValue as string | null
          agentPageMocks.setLastUsedSessionId(nextValue)
        } else if (key === 'ui.agent.right_pane_open_override') {
          agentPageMocks.classicLayoutRightPaneOpenOverride = nextValue as boolean | null
          agentPageMocks.setClassicLayoutRightPaneOpenOverride(nextValue)
        }
        setValue(nextValue)
      })

      return [value, setCache]
    }
  }
})

vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgents: () => ({
    agents: agentPageMocks.agents,
    isLoading: agentPageMocks.agentsLoading,
    error: agentPageMocks.agentsError
  }),
  useAgent: (id: string | null) => ({
    agent: id ? agentPageMocks.agents.find((a) => a.id === id) : undefined
  })
}))

vi.mock('@renderer/hooks/agent/useSession', () => {
  return {
    useUpdateSession: () => ({
      updateSession: agentPageMocks.updateSession,
      setSessionWorkspace: agentPageMocks.setSessionWorkspace
    }),
    useActiveSession: (options: {
      activeSessionId: string | null
      setActiveSessionId: (id: string | null) => void
    }) => {
      agentPageMocks.activeSessionOptions = {
        activeSessionId: options.activeSessionId,
        setActiveSessionId: options.setActiveSessionId
      }
      // Mirror the real hook: it owns the pending session and writes the id back via setActiveSessionId.
      const selectSession = (sessionId: string | null, entity?: any) => {
        agentPageMocks.pendingSession = entity ?? null
        options.setActiveSessionId(sessionId)
      }
      const pendingSession =
        agentPageMocks.pendingSession && agentPageMocks.pendingSession.id === options.activeSessionId
          ? agentPageMocks.pendingSession
          : null
      return {
        session: pendingSession ?? activeSessionMocks.session ?? undefined,
        isLoading: activeSessionMocks.isLoading,
        mutate: activeSessionMocks.mutate,
        error: activeSessionMocks.error,
        sessionSource: pendingSession
          ? 'pending'
          : activeSessionMocks.session
            ? activeSessionMocks.sessionSource
            : 'none',
        activeSessionId: options.activeSessionId,
        setActiveSessionId: options.setActiveSessionId,
        pendingSession: agentPageMocks.pendingSession,
        selectSession,
        setActiveSession: (entity: any) => selectSession(entity.id, entity),
        clearActiveSession: () => selectSession(null, null),
        setPendingSession: (entity: any) => {
          agentPageMocks.pendingSession = entity ?? null
        }
      }
    }
  }
})

vi.mock('@renderer/data/hooks/useDataApi', async () => ({
  ...(await import('@test-mocks/renderer/useDataApi')).MockUseDataApi,
  useInvalidateCache: () => agentPageMocks.invalidateCache
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => agentPageMocks.navigate,
  getRouteApi: () => ({ useSearch: () => agentPageMocks.routeSearch })
}))

vi.mock('@renderer/components/chat/shell/ConversationShell', () => ({
  default: ({ center, pane }: { center?: ReactNode; pane?: ReactNode }) => (
    <section data-testid="agent-conversation-shell">
      {pane}
      {center}
    </section>
  )
}))

vi.mock('@renderer/hooks/tab', async (importOriginal) => {
  const updateTab = (_id: string, updates: { metadata: Record<string, unknown> }) => {
    agentPageMocks.tabMetadata = updates.metadata
  }
  return {
    ...(await importOriginal<typeof TabHooks>()),
    useCloseConversationTabs: () => agentPageMocks.closeConversationTabs,
    useCurrentTab: () => ({
      id: 'agent-tab',
      type: 'route' as const,
      title: 'Agents',
      url: agentPageMocks.tabUrl,
      metadata: agentPageMocks.tabMetadata
    }),
    useTabs: () => ({ updateTab }),
    useCurrentTabId: () => 'agent-tab',
    useIsActiveTab: () => agentPageMocks.isActiveTab,
    useTabSelfVisuals: vi.fn()
  }
})

vi.mock('@renderer/services/EventService', () => ({
  EVENT_NAMES: {
    FOCUS_CHAT_COMPOSER: 'FOCUS_CHAT_COMPOSER',
    GLOBAL_SEARCH_SELECT_AGENT_SESSION: 'GLOBAL_SEARCH_SELECT_AGENT_SESSION',
    GLOBAL_SEARCH_SELECT_AGENT_SESSION_MESSAGE: 'GLOBAL_SEARCH_SELECT_AGENT_SESSION_MESSAGE',
    REVEAL_ACTIVE_RESOURCE_LIST: 'REVEAL_ACTIVE_RESOURCE_LIST'
  },
  EventEmitter: {
    emit: vi.fn(),
    on: vi.fn(() => vi.fn())
  }
}))

vi.mock('react-i18next', () => {
  const t = (key: string, options?: { name?: string }) =>
    ({
      'agent.session.list.title': '任务',
      'common.back': '返回',
      'settings.about.feedback.agent.description': '使用内置的问题反馈 Agent 获取使用帮助或提交反馈。',
      'settings.skills.intentInvalid': 'Skill unavailable',
      'settings.skills.launchDraft': `Use ${options?.name ?? ''} Skill to help me.`
    })[key] ?? key
  return {
    initReactI18next: {
      init: vi.fn(),
      type: '3rdParty'
    },
    useTranslation: () => ({ t, i18n: { language: 'en-US' } })
  }
})

vi.mock('../AgentChat', () => {
  return {
    default: ({
      centerSurface,
      conversationBootstrap,
      missingAgentSelection,
      noAgentsState,
      onCreateEmptySession,
      onMissingAgentSelectionAgentChange,
      onVisibleAgentChange,
      onSessionWorkspaceChange,
      locateMessageId,
      pane,
      paneOpen,
      panePosition,
      resourcePaneCount,
      resourcePane,
      showResourceListControls,
      minimalSessionListButton,
      onSidebarToggle,
      sessionPaneOpen,
      onSessionPaneOpenChange,
      sessionPaneUserOpenIntentSeq,
      onPaneCollapse,
      onPaneAutoCollapseChange,
      onFileNavigationRequestChange,
      paneManualToggle,
      composerLaunchOptions
    }: {
      centerSurface?: { content?: ReactNode } | null
      conversationBootstrap: {
        session: { id: string; agentId?: string | null; workspaceId?: string; workspace?: { type: string } } | null
        sessionLoading: boolean
      }
      missingAgentSelection?: boolean
      noAgentsState?: ReactNode
      onCreateEmptySession?: (defaults?: {
        agentId?: string | null
        workspace?: { type: string; workspaceId?: string }
        handoffDraft?: {
          text: string
          tokens: unknown[]
          files: unknown[]
          knowledgeBaseIds: string[]
          mentionedModelIds: string[]
          modelMultiSelectMode: boolean
        }
      }) => void | Promise<unknown>
      onMissingAgentSelectionAgentChange?: (agentId: string | null) => void | Promise<void>
      onVisibleAgentChange?: (agentId: string) => void
      onSessionWorkspaceChange?: (workspaceId: string | null) => void | Promise<void>
      locateMessageId?: string
      pane?: ReactNode
      paneOpen?: boolean
      panePosition?: string
      resourcePaneCount?: { label: string; count: number }
      resourcePane?: { node?: ReactNode; label?: string } | null
      showResourceListControls?: boolean
      minimalSessionListButton?: ReactNode
      onSidebarToggle?: () => void
      sessionPaneOpen?: boolean
      onSessionPaneOpenChange?: (open: boolean) => void
      sessionPaneUserOpenIntentSeq?: number
      onPaneCollapse?: () => void
      onPaneAutoCollapseChange?: (collapsed: boolean) => void
      onFileNavigationRequestChange?: (request: ((transition: () => void) => void) | null) => void
      paneManualToggle?: { seq: number; open: boolean }
      composerLaunchOptions?: unknown
    }) => (
      <section
        data-testid="agent-chat"
        ref={(node) => {
          agentPageMocks.composerLaunchOptions = composerLaunchOptions
          onFileNavigationRequestChange?.(node ? agentPageMocks.fileNavigationRequest : null)
        }}>
        <output data-testid="active-session">{conversationBootstrap.session?.id ?? ''}</output>
        <output data-testid="active-session-loading">{String(conversationBootstrap.sessionLoading)}</output>
        <output data-testid="missing-agent-selection">{String(Boolean(missingAgentSelection))}</output>
        <div data-testid="no-agents">{missingAgentSelection && noAgentsState}</div>
        <output data-testid="locate-message-id">{locateMessageId ?? ''}</output>
        <output data-testid="pane-open">{String(paneOpen)}</output>
        <output data-testid="pane-position">{panePosition ?? ''}</output>
        <output data-testid="session-pane-open">{String(sessionPaneOpen)}</output>
        <output data-testid="session-pane-user-open-intent-seq">{String(sessionPaneUserOpenIntentSeq ?? 0)}</output>
        <output data-testid="pane-manual-toggle">
          {paneManualToggle ? `${paneManualToggle.seq}:${paneManualToggle.open}` : 'none'}
        </output>
        <output data-testid="show-resource-list-controls">{String(showResourceListControls)}</output>
        {showResourceListControls && onSidebarToggle && (
          <button type="button" onClick={onSidebarToggle}>
            Toggle sidebar
          </button>
        )}
        {onPaneAutoCollapseChange && (
          <>
            <button type="button" onClick={() => onPaneAutoCollapseChange(true)}>
              Auto collapse pane
            </button>
            <button type="button" onClick={() => onPaneAutoCollapseChange(false)}>
              Auto restore pane
            </button>
          </>
        )}
        {resourcePaneCount && (
          <output data-testid="resource-pane-count">
            {resourcePaneCount.label}:{resourcePaneCount.count}
          </output>
        )}
        <button type="button" onClick={() => void onSessionWorkspaceChange?.('workspace-next')}>
          Select session workspace
        </button>
        <button type="button" onClick={() => void onCreateEmptySession?.({ agentId: 'agent-a' })}>
          Create session for agent
        </button>
        {onCreateEmptySession && (
          <button
            type="button"
            onClick={() => {
              const session = conversationBootstrap.session
              void onCreateEmptySession({
                agentId: session?.agentId,
                workspace:
                  session?.workspace?.type === 'user'
                    ? { type: 'user', workspaceId: session.workspaceId }
                    : { type: 'system' }
              })
            }}>
            Create empty session from composer
          </button>
        )}
        {onCreateEmptySession && (
          <button
            type="button"
            onClick={() => {
              void onCreateEmptySession({
                agentId: 'agent-a',
                workspace: { type: 'user', workspaceId: 'workspace-a' },
                handoffDraft: {
                  // The shape ConversationHandoff.tsx sends: the reviewed note is a Markdown file
                  // token, not inline text, so a fixture with plain text could not notice the
                  // attachment being dropped on the way to the new session.
                  text: '',
                  tokens: [
                    {
                      id: 'file:handoff-file',
                      kind: 'file',
                      label: 'conversation-handoff.md',
                      index: 0,
                      textOffset: 0
                    }
                  ],
                  files: [
                    {
                      fileTokenSourceId: 'handoff-file',
                      blob: new Blob(['# Reviewed handoff\n\n- evidence'], { type: 'text/markdown' }),
                      name: 'conversation-handoff',
                      origin_name: 'conversation-handoff.md',
                      ext: '.md',
                      size: 29,
                      type: 'text'
                    }
                  ],
                  knowledgeBaseIds: [],
                  mentionedModelIds: [],
                  modelMultiSelectMode: false
                }
              })
            }}>
            Create handoff session
          </button>
        )}
        <button type="button" onClick={() => void onMissingAgentSelectionAgentChange?.('agent-b')}>
          Select missing agent
        </button>
        <button type="button" onClick={() => onVisibleAgentChange?.('agent-visible')}>
          Show visible agent
        </button>
        {onSessionPaneOpenChange && (
          <button type="button" onClick={() => onSessionPaneOpenChange(false)}>
            Close session pane
          </button>
        )}
        {onPaneCollapse && (
          <button type="button" onClick={onPaneCollapse}>
            Collapse pane
          </button>
        )}
        {minimalSessionListButton}
        {(!minimalSessionListButton || paneOpen) && pane}
        {resourcePane?.node}
        {centerSurface && (
          <section data-testid="agent-conversation-page-shell">
            <output data-testid="resource-pane-open">{String(paneOpen)}</output>
            {centerSurface.content}
          </section>
        )}
      </section>
    )
  }
})

vi.mock('../components/AgentChatNavbar', () => ({
  AgentChatNavbar: ({ onSidebarToggle }: { onSidebarToggle?: () => void }) => (
    <div data-testid="agent-chat-navbar">
      {onSidebarToggle && (
        <button type="button" onClick={onSidebarToggle}>
          Toggle sidebar
        </button>
      )}
    </div>
  )
}))

vi.mock('../AgentSidePanel', () => ({
  default: ({
    activeSessionId,
    historyRecordsActive,
    agentSessionsSource,
    onAddAgent,
    onManageAgents,
    onOpenHistoryRecords,
    onSetPanePosition,
    onCreateSession,
    minimalNavigation,
    onShowMissingAgentSelection,
    revealRequest,
    setActiveSessionId
  }: any) => {
    agentPageMocks.agentSidePanelSessionsSource = agentSessionsSource

    return (
      <div
        data-active-session-id={activeSessionId ?? ''}
        data-history-active={String(Boolean(historyRecordsActive))}
        data-reveal-request={JSON.stringify(revealRequest ?? null)}
        data-testid="agent-side-panel">
        <button type="button" onClick={() => void minimalNavigation.openLatestSession('agent-b')}>
          Start with agent B
        </button>
        <button
          type="button"
          onClick={() => {
            setActiveSessionId?.('session-next', {
              id: 'session-next',
              agentId: 'agent-a',
              name: 'Session Next',
              description: '',
              workspaceId: agentPageMocks.workspace.id,
              workspace: agentPageMocks.workspace,
              orderKey: 'next',
              createdAt: '2026-01-02T00:00:00.000Z',
              updatedAt: '2026-01-02T00:00:00.000Z'
            })
          }}>
          Select session next
        </button>
        <button type="button" onClick={() => setActiveSessionId?.(null)}>
          Clear panel session
        </button>
        {onOpenHistoryRecords && (
          <button type="button" onClick={onOpenHistoryRecords}>
            Open history records
          </button>
        )}
        {onManageAgents && (
          <button type="button" onClick={onManageAgents}>
            Manage agents
          </button>
        )}
        {onSetPanePosition && (
          <button type="button" onClick={() => void onSetPanePosition('right')}>
            Move sessions right
          </button>
        )}
        <button type="button" onClick={() => void onAddAgent?.()}>
          Open agent picker
        </button>
        <button type="button" onClick={() => onShowMissingAgentSelection?.()}>
          Show missing agent selection
        </button>
        <button
          type="button"
          onClick={() => onCreateSession?.({ agentId: 'agent-a', workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM } })}>
          Create panel session
        </button>
        <button
          type="button"
          onClick={() =>
            onCreateSession?.({
              agentId: null,
              workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: 'workspace-a' }
            })
          }>
          Create workspace session without agent
        </button>
      </div>
    )
  }
}))

vi.mock('@renderer/components/chat/resourceList/AgentResourceList', () => ({
  AgentResourceList: ({
    activeAgentId,
    activeSessionId,
    historyRecordsActive,
    agentSessionsSource,
    onAddAgent,
    onActiveAgentDeleted,
    onManageAgents,
    onOpenHistoryRecords,
    onSelectedAgentClick
  }: {
    activeAgentId?: string | null
    activeSessionId?: string | null
    historyRecordsActive?: boolean
    agentSessionsSource?: unknown
    onAddAgent?: () => void | Promise<void>
    onActiveAgentDeleted?: (agentId: string) => void | Promise<void>
    onManageAgents?: () => void
    onOpenHistoryRecords?: () => void | Promise<void>
    onSelectedAgentClick?: () => void | Promise<void>
  }) => {
    agentPageMocks.agentResourceListSessionsSource = agentSessionsSource

    return (
      <div
        data-active-agent-id={activeAgentId ?? ''}
        data-active-session-id={activeSessionId ?? ''}
        data-history-active={String(Boolean(historyRecordsActive))}
        data-testid="agent-resource-list">
        <button type="button" onClick={() => void onAddAgent?.()}>
          Open agent picker
        </button>
        <button type="button" onClick={() => void onOpenHistoryRecords?.()}>
          Open history records
        </button>
        {onManageAgents && (
          <button type="button" onClick={onManageAgents}>
            Manage agents
          </button>
        )}
        <button type="button" onClick={() => void onActiveAgentDeleted?.(activeAgentId ?? '')}>
          Delete active agent
        </button>
        <button type="button" onClick={() => void onSelectedAgentClick?.()}>
          Toggle selected agent pane
        </button>
      </div>
    )
  }
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/AgentCreateDialog', () => ({
  AgentCreateDialog: ({
    open,
    onStartConversation
  }: {
    open?: boolean
    onStartConversation?: (agentId: string) => void
  }) =>
    open ? (
      <div data-testid="agent-create-dialog">
        <button type="button" onClick={() => onStartConversation?.('agent-b')}>
          Create resource agent
        </button>
      </div>
    ) : null
}))

vi.mock('../components/sessions', () => ({
  Sessions: ({
    agentSessionsSource,
    agentIdFilter,
    onLocalPermanentDeletePendingChange,
    onSetPanePosition,
    presentation
  }: {
    agentSessionsSource?: unknown
    agentIdFilter?: string | null
    onLocalPermanentDeletePendingChange?: (id: string | null) => void
    onSetPanePosition?: (position: 'left' | 'right') => void | Promise<void>
    presentation?: string
  }) => {
    agentPageMocks.rightPanelSessionsSource = agentSessionsSource

    return (
      <div
        data-agent-id={agentIdFilter ?? ''}
        data-presentation={presentation ?? ''}
        data-testid="session-resource-panel">
        <button type="button" onClick={() => void onSetPanePosition?.('left')}>
          Move sessions left
        </button>
        <button type="button" onClick={() => onLocalPermanentDeletePendingChange?.('session-open')}>
          Begin pending delete
        </button>
        <button type="button" onClick={() => onLocalPermanentDeletePendingChange?.(null)}>
          End pending delete
        </button>
      </div>
    )
  }
}))

vi.mock('@renderer/components/resourceCatalog/conversation', () => ({
  ConversationResourceView: ({ kind, toolbarLeading }: { kind: string; toolbarLeading?: ReactNode }) => (
    <section aria-label={`Manage ${kind} resources`}>{toolbarLeading}</section>
  )
}))

vi.mock('@renderer/components/history/HistoryRecordsView', () => ({
  default: ({
    open,
    onActiveRecordChange,
    onLocalPermanentDeletePendingChange,
    toolbarLeading
  }: {
    open?: boolean
    toolbarLeading?: ReactNode
    onActiveRecordChange?: (sessionId: string | null) => void
    onLocalPermanentDeletePendingChange?: (id: string | null) => void
  }) => {
    agentPageMocks.historyOnActiveRecordChange = onActiveRecordChange
    agentPageMocks.historyOnPending = onLocalPermanentDeletePendingChange
    return open ? (
      <div data-testid="history-records-view">
        {toolbarLeading}
        <button type="button" onClick={() => onActiveRecordChange?.('session-next')}>
          Replace history session
        </button>
        <button type="button" onClick={() => onActiveRecordChange?.(null)}>
          Clear history session
        </button>
      </div>
    ) : null
  }
}))

import type * as TabHooks from '@renderer/hooks/tab'
import { TabIdContext, useTabSelfVisuals } from '@renderer/hooks/tab'
import { MinimalModeContext } from '@renderer/hooks/useMinimalMode'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { toast } from '@renderer/services/toast'

import AgentPage from '../AgentPage'

describe('AgentPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    agentPageMocks.fileNavigationRequest.mockImplementation((transition) => transition())
    agentPageMocks.routeSearch = { sessionId: 'session-initial' }
    agentPageMocks.tabUrl = '/app/agents?sessionId=session-initial'
    agentPageMocks.tabMetadata = {}
    agentPageMocks.navigate.mockReset()
    agentPageMocks.navigate.mockResolvedValue(undefined)
    agentPageMocks.composerLaunchOptions = undefined
    agentPageMocks.agents = [{ id: 'agent-a', model: 'model-a', name: 'Agent A' }]
    agentPageMocks.agentsLoading = false
    agentPageMocks.agentsError = undefined
    agentPageMocks.classicLayoutSessions = []
    agentPageMocks.sessionsFirstPageLoading = false
    agentPageMocks.sessionsLoadingAll = false
    agentPageMocks.sessionsFullyLoaded = true
    agentPageMocks.agentResourceListSessionsSource = undefined
    agentPageMocks.agentSidePanelSessionsSource = undefined
    agentPageMocks.createdAgentSessionsSource = undefined
    agentPageMocks.rightPanelSessionsSource = undefined
    agentPageMocks.lastUsedAgentId = null
    agentPageMocks.lastUsedSessionId = null
    // AgentPage writes its write-only persist keys (session expansion, global-search
    // recents) straight through cacheService, bypassing the hook mock below.
    MockCacheUtils.resetMocks()
    agentPageMocks.classicLayoutRightPaneOpenOverride = null
    agentPageMocks.activeSessionOptions = null
    agentPageMocks.pendingSession = null
    agentPageMocks.historyOnActiveRecordChange = undefined
    agentPageMocks.historyOnPending = undefined
    agentPageMocks.sessionDisplayMode = 'time'
    agentPageMocks.sessionPanePosition = 'right'
    agentPageMocks.showSidebar = false
    agentPageMocks.isActiveTab = false
    agentPageMocks.dataApiGet.mockImplementation(async (path: string) => {
      if (path.startsWith('/agent-sessions/') && path.endsWith('/messages')) {
        return { items: [{ id: 'message-existing' }], nextCursor: undefined }
      }
      if (path === '/agent-workspaces/workspace-next') return agentPageMocks.workspaceNext
      if (path === '/agent-workspaces/workspace-remembered') {
        return { ...agentPageMocks.workspaceNext, id: 'workspace-remembered' }
      }
      return agentPageMocks.workspace
    })
    agentPageMocks.dataApiPost.mockResolvedValue(agentPageMocks.persistedSession)
    agentPageMocks.dataApiDelete.mockResolvedValue({ deletedIds: [] })
    agentPageMocks.loadLatestSession.mockReset().mockResolvedValue(null)
    agentPageMocks.reuseOrCreateSession
      .mockReset()
      .mockImplementation(async (agentId: string, workspace, excludeSessionId?: string) => {
        const reusableSessions = [activeSessionMocks.session, ...agentPageMocks.classicLayoutSessions]
          .filter((session): session is NonNullable<typeof session> => !!session)
          .filter((session) => {
            if (session.id === excludeSessionId) return false
            if (session.agentId !== agentId || session.name.trim() || session.isNameManuallyEdited) return false
            if (workspace.type === AGENT_WORKSPACE_TYPE.SYSTEM) {
              return session.workspace?.type === 'system' || !session.workspaceId
            }
            return session.workspaceId === workspace.workspaceId
          })
          .sort((left, right) => {
            const leftMs = Date.parse(left.updatedAt)
            const rightMs = Date.parse(right.updatedAt)
            return (
              (Number.isFinite(rightMs) ? rightMs : Number.NEGATIVE_INFINITY) -
              (Number.isFinite(leftMs) ? leftMs : Number.NEGATIVE_INFINITY)
            )
          })
        const reusable = reusableSessions[0]
        if (reusable) {
          return {
            session: reusable,
            created: false,
            deletedDuplicateSessionIds: []
          }
        }

        const session = await agentPageMocks.dataApiPost('/agent-sessions', {
          body: { agentId, name: '', workspace }
        })
        return { session, created: true, deletedDuplicateSessionIds: [] }
      })
    agentPageMocks.updateSession.mockResolvedValue(agentPageMocks.persistedSession)
    agentPageMocks.setSessionWorkspace.mockResolvedValue(agentPageMocks.persistedSession)
    agentPageMocks.invalidateCache.mockResolvedValue(undefined)
    activeSessionMocks.session = null
    activeSessionMocks.isLoading = false
    activeSessionMocks.mutate.mockReset()
    activeSessionMocks.error = undefined
    activeSessionMocks.sessionSource = 'none'

    ipcMocks.request.mockReset()
    ipcMocks.request.mockResolvedValue(undefined)
  })

  it('opens the current agent’s conversations from the header with the sidebar closed', async () => {
    const user = userEvent.setup()
    const selected = { ...agentPageMocks.persistedSession, id: 'session-initial', name: 'Current conversation' }
    const older = { ...selected, id: 'older', name: 'Earlier conversation' }
    agentPageMocks.classicLayoutSessions = [
      selected,
      older,
      { ...older, id: 'unrelated', agentId: 'agent-b', name: 'Another agent conversation' }
    ]
    activeSessionMocks.session = selected
    activeSessionMocks.sessionSource = 'query'
    render(
      <MinimalModeContext value={{ enabled: true, homeTabId: 'agent-tab' }}>
        <TabIdContext value="agent-tab">
          <AgentPage />
        </TabIdContext>
      </MinimalModeContext>
    )

    await user.click(screen.getByRole('button', { name: 'Collapse pane' }))
    expect(screen.queryByTestId('agent-side-panel')).not.toBeInTheDocument()
    const trigger = screen.getByRole('button', { name: 'minimal.session_list' })
    await user.click(trigger)
    const drawer = await screen.findByRole('dialog', { name: 'minimal.session_list Agent A' })
    expect(within(drawer).getByRole('button', { name: 'Current conversation', pressed: true })).toBeVisible()
    expect(within(drawer).getByRole('button', { name: 'Earlier conversation' })).toBeVisible()
    expect(within(drawer).queryByRole('button', { name: 'Another agent conversation' })).not.toBeInTheDocument()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(drawer).not.toBeInTheDocument())
    expect(trigger).toHaveFocus()
  })

  it('preserves the manually collapsed minimal sidebar when its home becomes visible again', () => {
    const home = (visible: boolean) => (
      <MinimalModeContext value={{ enabled: true, homeTabId: 'agent-tab' }}>
        <Activity mode={visible ? 'visible' : 'hidden'}>
          <TabIdContext value="agent-tab">
            <AgentPage />
          </TabIdContext>
        </Activity>
      </MinimalModeContext>
    )
    const { rerender } = render(home(true))
    expect(screen.getByTestId('pane-open')).toHaveTextContent('true')
    fireEvent.click(screen.getByRole('button', { name: 'Collapse pane' }))
    expect(screen.getByTestId('pane-open')).toHaveTextContent('false')
    rerender(home(false))
    rerender(home(true))
    expect(screen.getByTestId('pane-open')).toHaveTextContent('false')
  })

  it.each([
    { agentId: 'agent-a', expected: { type: AGENT_WORKSPACE_TYPE.SYSTEM } },
    { agentId: 'agent-b', expected: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: 'workspace-a' } }
  ])(
    'only inherits the visible workspace for the same agent in minimal mode (from $agentId to agent-b)',
    async ({ agentId, expected }) => {
      activeSessionMocks.session = { ...agentPageMocks.persistedSession, id: 'session-initial', agentId }
      activeSessionMocks.sessionSource = 'query'
      agentPageMocks.sessionDisplayMode = 'agent'
      render(
        <MinimalModeContext value={{ enabled: true, homeTabId: 'agent-tab' }}>
          <TabIdContext value="agent-tab">
            <AgentPage />
          </TabIdContext>
        </MinimalModeContext>
      )
      fireEvent.click(screen.getByRole('button', { name: 'Start with agent B' }))
      await waitFor(() => expect(agentPageMocks.reuseOrCreateSession).toHaveBeenCalledWith('agent-b', expected))
      expect(screen.getByTestId('session-pane-open')).toHaveTextContent('undefined')
    }
  )

  it('uses a prepared feedback session as a transient launch and skips the normal resume path', async () => {
    // Opening must not depend on Cherry Support already being present in the renderer's stale Agent list.
    agentPageMocks.agents = []
    const previousSession = {
      ...agentPageMocks.persistedSession,
      id: 'session-previous',
      agentId: 'cherry-support',
      name: '',
      workspaceId: undefined,
      workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
    }
    const feedbackSession = {
      ...agentPageMocks.persistedSession,
      id: 'session-feedback',
      agentId: 'cherry-support',
      workspaceId: undefined,
      workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
    }
    agentPageMocks.routeSearch = { intent: 'feedback', sessionId: feedbackSession.id }
    agentPageMocks.lastUsedSessionId = previousSession.id
    agentPageMocks.classicLayoutSessions = [previousSession]
    activeSessionMocks.session = feedbackSession
    activeSessionMocks.sessionSource = 'query'

    const view = render(<AgentPage />)

    await waitFor(() => expect(agentPageMocks.composerLaunchOptions).toBeDefined())
    expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-feedback')
    expect(agentPageMocks.dataApiPost).not.toHaveBeenCalled()
    expect(agentPageMocks.dataApiGet).not.toHaveBeenCalledWith(
      `/agent-sessions/${previousSession.id}/messages`,
      expect.anything()
    )

    expect(agentPageMocks.navigate).toHaveBeenCalledWith({
      to: '/app/agents',
      search: { sessionId: 'session-feedback' },
      replace: true
    })
    expect(cacheService.has(getAgentDraftCacheKey('session-feedback'))).toBe(false)

    agentPageMocks.routeSearch = { sessionId: 'session-feedback' }
    view.unmount()
    agentPageMocks.composerLaunchOptions = undefined
    render(<AgentPage />)

    await waitFor(() => expect(agentPageMocks.composerLaunchOptions).toBeUndefined())
  })

  it('pre-fills the scheduled task starter prompt without sending it, and drops it once sent', async () => {
    agentPageMocks.agents = []
    const taskSession = {
      ...agentPageMocks.persistedSession,
      id: 'session-task-chat',
      workspaceId: undefined,
      workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
    }
    agentPageMocks.routeSearch = { intent: 'task', sessionId: taskSession.id }
    activeSessionMocks.session = taskSession
    activeSessionMocks.sessionSource = 'query'

    render(<AgentPage />)

    await waitFor(() =>
      expect(agentPageMocks.navigate).toHaveBeenCalledWith({
        to: '/app/agents',
        search: { sessionId: 'session-task-chat' },
        replace: true
      })
    )
    expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-task-chat')
    expect(agentPageMocks.composerLaunchOptions).toMatchObject({
      initialDraft: { text: 'settings.scheduledTasks.chatDraft', tokens: [] }
    })
    expect(agentPageMocks.dataApiPost).not.toHaveBeenCalled()

    act(() => {
      agentPageMocks.composerLaunchOptions.onQueued('queued-launch-item')
    })
    await waitFor(() =>
      expect(agentPageMocks.composerLaunchOptions).toMatchObject({ queuedItemId: 'queued-launch-item' })
    )

    agentPageMocks.routeSearch = { sessionId: 'session-task-chat' }
    act(() => {
      agentPageMocks.composerLaunchOptions.onSent()
    })

    await waitFor(() => expect(agentPageMocks.composerLaunchOptions).toBeUndefined())
  })

  it('consumes a prepared Skill intent once and creates a composer token from the installed Skill', async () => {
    agentPageMocks.agents = []
    const skillSession = {
      ...agentPageMocks.persistedSession,
      id: 'session-skill',
      agentId: 'cherry-assistant',
      workspaceId: undefined,
      workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
    }
    agentPageMocks.routeSearch = { intent: 'skill', sessionId: skillSession.id, skillId: 'skill-1' }
    activeSessionMocks.session = skillSession
    activeSessionMocks.sessionSource = 'query'
    agentPageMocks.dataApiGet.mockImplementation(async (path: string) => {
      if (path === '/skills/skill-1') {
        return {
          id: 'skill-1',
          name: 'Writer',
          description: 'Draft clear prose',
          folderName: 'writer',
          source: 'local',
          sourceUrl: null,
          namespace: null,
          author: null,
          version: null,
          sourceTags: [],
          contentHash: 'hash',
          isGlobalEnabled: true,
          isEnabled: true,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        }
      }
      return agentPageMocks.workspace
    })

    const view = render(<AgentPage />)

    await waitFor(() => expect(agentPageMocks.composerLaunchOptions).toBeDefined())
    expect(agentPageMocks.composerLaunchOptions).toMatchObject({
      initialDraft: {
        text: 'Use Writer Skill to help me.',
        tokens: [
          expect.objectContaining({
            description: 'Draft clear prose',
            id: 'skill:writer',
            kind: 'skill',
            promptText: 'Use the writer skill.'
          })
        ]
      }
    })
    expect(agentPageMocks.invalidateCache).toHaveBeenCalledWith([
      '/agents',
      '/skills',
      '/agent-sessions',
      '/agent-sessions/session-skill'
    ])
    expect(agentPageMocks.navigate).toHaveBeenCalledWith({
      to: '/app/agents',
      search: { sessionId: 'session-skill' },
      replace: true
    })
    expect(cacheService.has(getAgentDraftCacheKey('session-skill'))).toBe(false)

    agentPageMocks.routeSearch = { sessionId: 'session-skill' }
    view.unmount()
    agentPageMocks.composerLaunchOptions = undefined
    render(<AgentPage />)

    await waitFor(() => expect(agentPageMocks.composerLaunchOptions).toBeUndefined())
  })

  it('clears an invalid Skill intent without creating a composer draft', async () => {
    const skillSession = {
      ...agentPageMocks.persistedSession,
      id: 'session-missing-skill',
      agentId: 'cherry-assistant',
      workspaceId: undefined,
      workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
    }
    agentPageMocks.routeSearch = {
      intent: 'skill',
      sessionId: skillSession.id,
      skillId: 'missing-skill'
    }
    activeSessionMocks.session = skillSession
    activeSessionMocks.sessionSource = 'query'
    agentPageMocks.dataApiGet.mockRejectedValueOnce(new Error('missing'))

    render(<AgentPage />)

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Skill unavailable'))
    expect(agentPageMocks.composerLaunchOptions).toBeUndefined()
    expect(agentPageMocks.navigate).toHaveBeenCalledWith({
      to: '/app/agents',
      search: { sessionId: 'session-missing-skill' },
      replace: true
    })
  })

  it('records a user open intent when the rail header opens the classic session pane', () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.classicLayoutRightPaneOpenOverride = false
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, agentId: 'agent-a' }
    activeSessionMocks.sessionSource = 'query'

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Toggle selected agent pane' }))

    expect(agentPageMocks.setClassicLayoutRightPaneOpenOverride).toHaveBeenCalledWith(true)
  })

  it('does not record a user open intent when the rail header closes the classic session pane', () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.classicLayoutRightPaneOpenOverride = true
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, agentId: 'agent-a' }
    activeSessionMocks.sessionSource = 'query'

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Toggle selected agent pane' }))

    expect(agentPageMocks.setClassicLayoutRightPaneOpenOverride).toHaveBeenCalledWith(false)
  })

  describe('without any Agent', () => {
    it('offers the marketplace Agents and the creation dialog', async () => {
      agentPageMocks.routeSearch = {}
      agentPageMocks.agents = []
      const { rerender } = render(<AgentPage />)

      expect(await screen.findByText('selector.agent.empty_text')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'agent.empty.add_from_marketplace' }))
      expect(ipcMocks.request).toHaveBeenCalledWith('navigation.open_route_in_main', {
        path: '/app/marketplace?type=agent'
      })
      fireEvent.click(screen.getByRole('button', { name: 'selector.agent.create_new' }))
      expect(screen.getByTestId('agent-create-dialog')).toBeInTheDocument()

      agentPageMocks.agents = [{ id: 'agent-a', model: 'model-a', name: 'Agent A' }]
      rerender(<AgentPage />)
      expect(screen.getByTestId('no-agents')).toBeEmptyDOMElement()
    })

    describe('once an Agent is available again', () => {
      const cherryAssistant = { id: 'agent-cherry', model: 'model-a', name: 'Cherry Assistant' }
      const renderWithoutAgents = async () => {
        agentPageMocks.routeSearch = {}
        agentPageMocks.agents = []
        const view = render(<AgentPage />)
        await waitFor(() => expect(screen.getByTestId('missing-agent-selection')).toHaveTextContent('true'))
        return view
      }

      it('reopens the latest session of the restored Agent', async () => {
        const restored = { ...agentPageMocks.persistedSession, id: 'session-restored', agentId: 'agent-cherry' }
        agentPageMocks.loadLatestSession.mockResolvedValue(restored)
        const { rerender } = await renderWithoutAgents()

        agentPageMocks.agents = [cherryAssistant]
        rerender(<AgentPage />)

        await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-restored'))
        expect(agentPageMocks.loadLatestSession).toHaveBeenCalledWith('agent-cherry')
        expect(screen.getByTestId('missing-agent-selection')).toHaveTextContent('false')
        expect(agentPageMocks.reuseOrCreateSession).not.toHaveBeenCalled()
      })

      it('leaves the selection page when the Agent was added while the tab was hidden', async () => {
        const session = { ...agentPageMocks.persistedSession, id: 'session-added', agentId: 'agent-cherry' }
        agentPageMocks.loadLatestSession.mockResolvedValue(session)
        agentPageMocks.routeSearch = {}
        agentPageMocks.agents = []
        const tab = (mode: 'visible' | 'hidden') => (
          <Activity mode={mode}>
            <AgentPage />
          </Activity>
        )
        const { rerender } = render(tab('visible'))
        await waitFor(() => expect(screen.getByTestId('missing-agent-selection')).toHaveTextContent('true'))

        rerender(tab('hidden'))
        agentPageMocks.agents = [cherryAssistant]
        rerender(tab('visible'))

        await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-added'))
        expect(screen.getByTestId('missing-agent-selection')).toHaveTextContent('false')
      })

      it('starts an empty session when the Agent has none', async () => {
        agentPageMocks.dataApiPost.mockResolvedValue({
          ...agentPageMocks.persistedSession,
          id: 'session-first',
          agentId: 'agent-cherry'
        })
        const { rerender } = await renderWithoutAgents()

        agentPageMocks.agents = [cherryAssistant]
        rerender(<AgentPage />)

        await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-first'))
        expect(agentPageMocks.reuseOrCreateSession).toHaveBeenCalledExactlyOnceWith('agent-cherry', {
          type: AGENT_WORKSPACE_TYPE.SYSTEM
        })
      })

      it('keeps the workspace requested while there was no Agent', async () => {
        agentPageMocks.loadLatestSession.mockResolvedValue({
          ...agentPageMocks.persistedSession,
          id: 'session-other-workspace',
          agentId: 'agent-cherry'
        })
        agentPageMocks.dataApiPost.mockResolvedValue({
          ...agentPageMocks.persistedSession,
          id: 'session-workspace-a',
          agentId: 'agent-cherry'
        })
        const { rerender } = await renderWithoutAgents()
        fireEvent.click(screen.getByRole('button', { name: 'Create workspace session without agent' }))

        agentPageMocks.agents = [cherryAssistant]
        rerender(<AgentPage />)

        await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-workspace-a'))
        expect(agentPageMocks.reuseOrCreateSession).toHaveBeenCalledExactlyOnceWith('agent-cherry', {
          type: AGENT_WORKSPACE_TYPE.USER,
          workspaceId: 'workspace-a'
        })
      })

      it('waits for the creation dialog to close', async () => {
        const { rerender } = await renderWithoutAgents()
        fireEvent.click(screen.getByRole('button', { name: 'selector.agent.create_new' }))

        agentPageMocks.agents = [cherryAssistant]
        rerender(<AgentPage />)

        expect(screen.getByTestId('agent-create-dialog')).toBeInTheDocument()
        expect(agentPageMocks.loadLatestSession).not.toHaveBeenCalled()
        expect(agentPageMocks.reuseOrCreateSession).not.toHaveBeenCalled()
      })

      it('stays on the selection page and reports a failed lookup once', async () => {
        agentPageMocks.loadLatestSession.mockRejectedValue(new Error('lookup failed'))
        const { rerender } = await renderWithoutAgents()

        agentPageMocks.agents = [cherryAssistant]
        rerender(<AgentPage />)
        await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
        rerender(<AgentPage />)

        expect(agentPageMocks.loadLatestSession).toHaveBeenCalledTimes(1)
        expect(screen.getByTestId('missing-agent-selection')).toHaveTextContent('true')
      })
    })

    it('keeps a session whose Agent was deleted readable', () => {
      agentPageMocks.agents = []
      agentPageMocks.routeSearch = { sessionId: 'session-a' }
      activeSessionMocks.session = { ...agentPageMocks.persistedSession, id: 'session-a', agentId: null }
      activeSessionMocks.sessionSource = 'query'
      render(<AgentPage />)

      expect(screen.getByTestId('active-session')).toHaveTextContent('session-a')
      expect(screen.getByTestId('no-agents')).toBeEmptyDOMElement()
    })

    it('does not claim there are no Agents when they could not be loaded', async () => {
      agentPageMocks.routeSearch = {}
      agentPageMocks.agents = []
      agentPageMocks.agentsError = new Error('load failed')
      render(<AgentPage />)

      await waitFor(() => expect(screen.getByTestId('missing-agent-selection')).toHaveTextContent('true'))
      expect(screen.getByTestId('no-agents')).toBeEmptyDOMElement()
    })
  })

  it('opens the agent create dialog from the modern add entry', () => {
    agentPageMocks.sessionDisplayMode = 'time'

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Open agent picker' }))

    expect(screen.getByTestId('agent-create-dialog')).toBeInTheDocument()
  })

  it.each(['time', 'agent'] as const)(
    'returns from history to the same session and sidebar in %s layout',
    (displayMode) => {
      agentPageMocks.sessionDisplayMode = displayMode
      agentPageMocks.showSidebar = true
      activeSessionMocks.session = { ...agentPageMocks.persistedSession, agentId: 'agent-a' }
      activeSessionMocks.sessionSource = 'query'
      render(<AgentPage />)

      fireEvent.click(screen.getByRole('button', { name: 'Open history records' }))
      expect(screen.getByTestId('history-records-view')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: '返回' }))
      expect(screen.queryByTestId('history-records-view')).not.toBeInTheDocument()
      expect(screen.getByTestId('active-session')).toHaveTextContent(agentPageMocks.persistedSession.id)
      expect(screen.getByTestId('pane-open')).toHaveTextContent('true')
      expect(agentPageMocks.setShowSidebar).not.toHaveBeenCalled()
    }
  )

  it.each(['time', 'agent'] as const)(
    'opens agent management in the current %s workspace and returns to its session',
    (displayMode) => {
      const session = { ...agentPageMocks.persistedSession, id: 'session-initial' }
      agentPageMocks.sessionDisplayMode = displayMode
      agentPageMocks.showSidebar = true
      activeSessionMocks.session = session
      activeSessionMocks.sessionSource = 'query'
      render(<AgentPage />)

      fireEvent.click(screen.getByRole('button', { name: 'Manage agents' }))
      const management = screen.getByRole('region', { name: 'Manage agent resources' })
      expect(management).toBeVisible()
      expect(agentPageMocks.navigate).not.toHaveBeenCalled()

      fireEvent.click(within(management).getByRole('button', { name: '返回' }))
      expect(management).not.toBeInTheDocument()
      expect(screen.getByTestId('active-session')).toHaveTextContent(session.id)
      expect(screen.getByTestId('pane-open')).toHaveTextContent('true')
      expect(agentPageMocks.navigate).not.toHaveBeenCalled()
    }
  )

  it('activates the created agent session when it is ready', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.sessionPanePosition = 'left'
    agentPageMocks.routeSearch = { sessionId: 'session-created' }
    agentPageMocks.agents = [
      { id: 'agent-a', model: 'model-a', name: 'Agent A' },
      { id: 'agent-b', model: 'model-b', name: 'Agent B' }
    ]
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, agentId: 'agent-a' }
    activeSessionMocks.sessionSource = 'query'
    let resolveSession!: (session: unknown) => void
    agentPageMocks.dataApiPost.mockReturnValue(
      new Promise<unknown>((resolve) => {
        resolveSession = resolve
      })
    )

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Open agent picker' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create resource agent' }))

    await waitFor(() =>
      expect(agentPageMocks.dataApiPost).toHaveBeenCalledWith('/agent-sessions', {
        body: {
          agentId: 'agent-b',
          name: '',
          workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
        }
      })
    )
    expect(screen.queryByTestId('agent-create-dialog')).not.toBeInTheDocument()

    await act(async () => {
      resolveSession({
        ...agentPageMocks.persistedSession,
        id: 'session-picker',
        agentId: 'agent-b',
        workspaceId: undefined,
        workspace: {
          type: 'system',
          name: 'No project',
          path: ''
        }
      })
      await Promise.resolve()
    })

    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('session-picker'))
  })

  it('prevents duplicate empty session creation from rapid classic-layout agent creation callback', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.sessionPanePosition = 'left'
    agentPageMocks.routeSearch = { sessionId: 'session-created' }
    agentPageMocks.agents = [
      { id: 'agent-a', model: 'model-a', name: 'Agent A' },
      { id: 'agent-b', model: 'model-b', name: 'Agent B' }
    ]
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, agentId: 'agent-a' }
    activeSessionMocks.sessionSource = 'query'
    let resolveSession!: (session: unknown) => void
    agentPageMocks.dataApiPost.mockReturnValue(
      new Promise<unknown>((resolve) => {
        resolveSession = resolve
      })
    )

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Open agent picker' }))
    const selectAgentButton = screen.getByRole('button', { name: 'Create resource agent' })
    fireEvent.click(selectAgentButton)
    fireEvent.click(selectAgentButton)

    await waitFor(() => expect(agentPageMocks.dataApiPost).toHaveBeenCalledTimes(1))

    await act(async () => {
      resolveSession({
        ...agentPageMocks.persistedSession,
        id: 'session-picker',
        agentId: 'agent-b',
        workspaceId: undefined,
        workspace: {
          type: 'system',
          name: 'No project',
          path: ''
        }
      })
      await Promise.resolve()
    })
  })

  it('preserves a manually closed classic-layout agent right pane across remounts', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.classicLayoutRightPaneOpenOverride = false
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, agentId: 'agent-a' }
    activeSessionMocks.sessionSource = 'query'

    render(<AgentPage />)

    expect(screen.getByTestId('session-pane-open')).toHaveTextContent('false')
    expect(agentPageMocks.setClassicLayoutRightPaneOpenOverride).not.toHaveBeenCalledWith(true)

    fireEvent.click(screen.getByRole('button', { name: 'Close session pane' }))

    expect(agentPageMocks.setClassicLayoutRightPaneOpenOverride).toHaveBeenCalledWith(false)
  })

  it('selects the latest remaining session after deleting the active agent in classic layout', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    // Pin the active session via the route so the load-time auto-select effect stays out of the way.
    agentPageMocks.routeSearch = { sessionId: 'session-a' }
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, id: 'session-a', agentId: 'agent-a' }
    activeSessionMocks.sessionSource = 'query'
    agentPageMocks.classicLayoutSessions = [
      {
        ...agentPageMocks.persistedSession,
        id: 'session-a',
        agentId: 'agent-a',
        lastActivityAt: '2026-01-02T00:00:00.000Z'
      },
      {
        ...agentPageMocks.persistedSession,
        id: 'session-b-old',
        agentId: 'agent-b',
        lastActivityAt: '2026-01-01T00:00:00.000Z'
      },
      {
        ...agentPageMocks.persistedSession,
        id: 'session-b-new',
        agentId: 'agent-b',
        lastActivityAt: '2026-01-03T00:00:00.000Z'
      }
    ]
    agentPageMocks.loadLatestSession.mockResolvedValue(agentPageMocks.classicLayoutSessions[2])

    render(<AgentPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete active agent' }))

    // Classic layout settles on the latest session of a remaining agent.
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('session-b-new'))
    expect(screen.getByTestId('missing-agent-selection')).toHaveTextContent('false')
    expect(agentPageMocks.loadLatestSession).toHaveBeenCalledWith()
  })

  it('does not overwrite a route change while active-agent fallback is loading', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.routeSearch = { sessionId: 'session-a' }
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, id: 'session-a', agentId: 'agent-a' }
    activeSessionMocks.sessionSource = 'query'
    let resolveLatest!: (session: typeof agentPageMocks.persistedSession | null) => void
    agentPageMocks.loadLatestSession.mockReturnValue(
      new Promise<typeof agentPageMocks.persistedSession | null>((resolve) => {
        resolveLatest = resolve
      })
    )

    const { rerender } = render(<AgentPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete active agent' }))

    agentPageMocks.routeSearch = { sessionId: 'session-external' }
    rerender(<AgentPage />)
    await act(async () => {
      resolveLatest({ ...agentPageMocks.persistedSession, id: 'session-old-fallback', agentId: 'agent-b' })
      await Promise.resolve()
    })

    expect(agentPageMocks.navigate).not.toHaveBeenCalledWith({
      to: '/app/agents',
      search: { sessionId: 'session-old-fallback' },
      replace: true
    })
  })

  it('clears the active session without creating a fallback after deleting the final agent session', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.routeSearch = { sessionId: 'session-a' }
    agentPageMocks.agents = [
      { id: 'agent-a', model: 'model-a', name: 'Agent A' },
      { id: 'agent-b', model: 'model-b', name: 'Agent B' }
    ]
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, id: 'session-a', agentId: 'agent-a' }
    activeSessionMocks.sessionSource = 'query'
    agentPageMocks.classicLayoutSessions = [
      { ...agentPageMocks.persistedSession, id: 'session-a', agentId: 'agent-a', updatedAt: '2026-01-02T00:00:00.000Z' }
    ]

    render(<AgentPage />)
    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-a'))

    fireEvent.click(screen.getByRole('button', { name: 'Delete active agent' }))

    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBeNull())
    expect(agentPageMocks.dataApiPost).not.toHaveBeenCalled()
    expect(agentPageMocks.navigate).toHaveBeenCalledWith({
      to: '/app/agents',
      search: {},
      replace: true
    })
  })

  it('isolates latest-session fallback failure after deleting the active agent', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.loadLatestSession.mockRejectedValue(new Error('latest failed'))

    render(<AgentPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete active agent' }))

    await waitFor(() =>
      expect(agentPageMocks.navigate).toHaveBeenCalledWith({ to: '/app/agents', search: {}, replace: true })
    )
    expect(toast.error).toHaveBeenCalled()
  })

  it('returns to the bare route when the session panel clears its active session', async () => {
    agentPageMocks.routeSearch = { sessionId: 'session-a' }
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, id: 'session-a' }
    activeSessionMocks.sessionSource = 'query'

    render(<AgentPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Clear panel session' }))

    await waitFor(() =>
      expect(agentPageMocks.navigate).toHaveBeenCalledWith({
        to: '/app/agents',
        search: {},
        replace: true
      })
    )
  })

  it('clears the remembered session id and converges when the bound route resolves NOT_FOUND', async () => {
    // Regression for the white-screen crash: the URL binds to a deleted session while
    // `ui.agent.last_used_session_id` still remembers it. Without clearing the remembered
    // id, the bare re-entry re-reads it in `resolveAgentEntrySessionId`, 404s again, and
    // the recovery effect loops until React aborts with a maximum-update-depth error.
    agentPageMocks.routeSearch = { sessionId: 'session-deleted' }
    agentPageMocks.lastUsedSessionId = 'session-deleted'
    // The by-id query settled with NOT_FOUND: the session is gone, and loading finished.
    activeSessionMocks.session = null
    activeSessionMocks.sessionSource = 'none'
    activeSessionMocks.error = DataApiErrorFactory.notFound('Session', 'session-deleted')

    render(<AgentPage />)

    await waitFor(() => expect(cacheService.setPersist).toHaveBeenCalledWith('ui.agent.last_used_session_id', null))
    // Recovery re-enters the bare route exactly once and does not loop.
    const recoveryNavigations = agentPageMocks.navigate.mock.calls.filter(
      (call) => call[0]?.search && Object.keys(call[0].search).length === 0
    )
    expect(recoveryNavigations).toHaveLength(1)
  })

  it('keeps history on the deleted session instead of the globally latest one when NOT_FOUND arrives first', async () => {
    // Bare re-entry resolves to latest C. The pending guard must stay on A so History can still report neighbor B.
    agentPageMocks.routeSearch = { sessionId: 'session-a' }
    agentPageMocks.tabUrl = '/app/agents?sessionId=session-a'
    agentPageMocks.lastUsedSessionId = 'session-a'
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, id: 'session-a' }
    activeSessionMocks.sessionSource = 'query'
    agentPageMocks.navigate.mockImplementation(async (options?: { search?: { sessionId?: string } }) => {
      const sessionId = options?.search?.sessionId
      const nextId = sessionId || 'session-c'
      agentPageMocks.routeSearch = { sessionId: nextId }
      agentPageMocks.tabUrl = `/app/agents?sessionId=${nextId}`
      if (!sessionId || sessionId === 'session-b') {
        activeSessionMocks.error = undefined
        activeSessionMocks.session = { ...agentPageMocks.persistedSession, id: nextId }
        activeSessionMocks.sessionSource = 'query'
      }
    })

    const view = render(<AgentPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Open history records' }))
    agentPageMocks.historyOnPending?.('session-a')
    activeSessionMocks.session = null
    activeSessionMocks.sessionSource = 'none'
    activeSessionMocks.error = DataApiErrorFactory.notFound('Session', 'session-a')
    view.rerender(<AgentPage />)
    await act(async () => {
      await Promise.resolve()
    })
    if (agentPageMocks.routeSearch.sessionId === 'session-c') view.rerender(<AgentPage />)

    const activeId = agentPageMocks.activeSessionOptions?.activeSessionId
    if (activeId === 'session-a') agentPageMocks.historyOnActiveRecordChange?.('session-b')

    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-b'))
    expect(agentPageMocks.routeSearch.sessionId).toBe('session-b')
    expect(agentPageMocks.navigate).not.toHaveBeenCalledWith({ to: '/app/agents', search: {}, replace: true })
  })

  it('lets a newer session choice win while a history permanent delete is still pending', async () => {
    agentPageMocks.routeSearch = { sessionId: 'session-a' }
    agentPageMocks.tabUrl = '/app/agents?sessionId=session-a'
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, id: 'session-a' }
    activeSessionMocks.sessionSource = 'query'

    const view = render(<AgentPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Open history records' }))
    expect(agentPageMocks.historyOnPending).toEqual(expect.any(Function))
    agentPageMocks.historyOnPending?.('session-a')
    activeSessionMocks.session = null
    activeSessionMocks.sessionSource = 'none'
    activeSessionMocks.error = DataApiErrorFactory.notFound('Session', 'session-a')
    view.rerender(<AgentPage />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(agentPageMocks.navigate).not.toHaveBeenCalledWith({ to: '/app/agents', search: {}, replace: true })

    fireEvent.click(screen.getByRole('button', { name: 'Select session next' }))
    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-next'))
    view.rerender(<AgentPage />)
    expect(agentPageMocks.navigate).not.toHaveBeenCalledWith({ to: '/app/agents', search: {}, replace: true })
  })

  it('holds missing-session recovery while the open session is being permanently deleted', async () => {
    // The by-id query reports NOT_FOUND before permanent delete settles. Recovery must not
    // replace the route with the global latest session until that attempt ends without a neighbor.
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.sessionPanePosition = 'right'
    agentPageMocks.showSidebar = true
    agentPageMocks.routeSearch = { sessionId: 'session-open' }
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, id: 'session-open' }
    activeSessionMocks.sessionSource = 'query'

    const view = render(<AgentPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Begin pending delete' }))
    activeSessionMocks.session = null
    activeSessionMocks.sessionSource = 'none'
    activeSessionMocks.error = DataApiErrorFactory.notFound('Session', 'session-open')
    view.rerender(<AgentPage />)

    expect(agentPageMocks.navigate).not.toHaveBeenCalledWith({
      to: '/app/agents',
      search: {},
      replace: true
    })

    fireEvent.click(screen.getByRole('button', { name: 'End pending delete' }))
    await waitFor(() =>
      expect(agentPageMocks.navigate).toHaveBeenCalledWith({
        to: '/app/agents',
        search: {},
        replace: true
      })
    )
  })

  it('still recovers a missing session that is not the one being permanently deleted', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.sessionPanePosition = 'right'
    agentPageMocks.showSidebar = true
    agentPageMocks.routeSearch = { sessionId: 'session-other' }
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, id: 'session-other' }
    activeSessionMocks.sessionSource = 'query'
    activeSessionMocks.error = undefined

    const view = render(<AgentPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Begin pending delete' }))
    expect(agentPageMocks.navigate).not.toHaveBeenCalledWith({
      to: '/app/agents',
      search: {},
      replace: true
    })

    activeSessionMocks.session = null
    activeSessionMocks.sessionSource = 'none'
    activeSessionMocks.error = DataApiErrorFactory.notFound('Session', 'session-other')
    view.rerender(<AgentPage />)

    await waitFor(() =>
      expect(agentPageMocks.navigate).toHaveBeenCalledWith({
        to: '/app/agents',
        search: {},
        replace: true
      })
    )
  })

  it.each(['success', 'not-found', 'failure', 'cancelled'])(
    'settles fork navigation from a fresh destination query, ignoring cached errors: %s',
    async (scenario) => {
      const lookup = Promise.withResolvers<void>()
      activeSessionMocks.mutate.mockImplementation((fetch) => fetch())
      agentPageMocks.dataApiGet.mockReturnValueOnce(lookup.promise)
      activeSessionMocks.error = DataApiErrorFactory.notFound('Session', 'parent')
      agentPageMocks.routeSearch = { sessionId: 'parent', forkReturnSessionId: 'child' }
      const { unmount } = render(<AgentPage />)
      expect(agentPageMocks.dataApiGet).toHaveBeenCalledWith('/agent-sessions/parent')
      expect(agentPageMocks.navigate).not.toHaveBeenCalled()
      expect(toast.error).not.toHaveBeenCalled()
      if (scenario === 'cancelled') unmount()
      await act(async () => {
        if (scenario === 'success' || scenario === 'cancelled') lookup.resolve()
        else lookup.reject(scenario === 'not-found' ? activeSessionMocks.error : new Error('Connection failed'))
      })
      if (scenario === 'cancelled') {
        expect(agentPageMocks.navigate).not.toHaveBeenCalled()
        return
      }
      expect(agentPageMocks.navigate.mock.calls).toEqual([
        [
          {
            to: '/app/agents',
            search: { sessionId: scenario === 'success' ? 'parent' : 'child' },
            replace: true
          }
        ]
      ])
      if (scenario === 'success') expect(toast.error).not.toHaveBeenCalled()
      else
        expect(toast.error).toHaveBeenCalledWith(
          scenario === 'not-found' ? 'agent_session_fork.source_not_found' : 'Connection failed'
        )
    }
  )

  it('creates and activates an empty session after creating an agent from the classic-layout add entry', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.routeSearch = { sessionId: 'session-existing' }
    agentPageMocks.agents = [
      { id: 'agent-a', model: 'model-a', name: 'Agent A' },
      { id: 'agent-b', model: 'model-b', name: 'Agent B' }
    ]
    agentPageMocks.dataApiPost.mockResolvedValue({
      ...agentPageMocks.persistedSession,
      id: 'session-picker',
      agentId: 'agent-b',
      workspaceId: undefined,
      workspace: {
        type: 'system',
        name: 'No project',
        path: ''
      }
    })

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Open agent picker' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create resource agent' }))

    await waitFor(() =>
      expect(agentPageMocks.dataApiPost).toHaveBeenCalledWith('/agent-sessions', {
        body: {
          agentId: 'agent-b',
          name: '',
          workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
        }
      })
    )
    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-picker'))
    expect(screen.getByTestId('active-session')).toHaveTextContent('session-picker')
    expect(screen.getByTestId('missing-agent-selection')).toHaveTextContent('false')
  })

  it('does not reuse the remembered workspace when creating an empty session for a new agent', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.routeSearch = { sessionId: 'session-existing' }
    agentPageMocks.agents = [
      { id: 'agent-a', model: 'model-a', name: 'Agent A' },
      { id: 'agent-b', model: 'model-b', name: 'Agent B' }
    ]
    agentPageMocks.classicLayoutSessions = [
      {
        id: 'session-empty-remembered-workspace',
        agentId: 'agent-b',
        name: '',
        createdAt: '2026-01-02T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
        workspaceId: 'workspace-remembered',
        workspace: { type: 'user' }
      }
    ]
    agentPageMocks.dataApiPost.mockResolvedValue({
      ...agentPageMocks.persistedSession,
      id: 'session-picker-system-workspace',
      agentId: 'agent-b',
      workspaceId: undefined,
      workspace: {
        type: 'system',
        name: 'No project',
        path: ''
      }
    })

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Open agent picker' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create resource agent' }))

    await waitFor(() =>
      expect(agentPageMocks.dataApiPost).toHaveBeenCalledWith('/agent-sessions', {
        body: {
          agentId: 'agent-b',
          name: '',
          workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
        }
      })
    )
    expect(agentPageMocks.dataApiGet).not.toHaveBeenCalled()
  })

  it('reuses the agent latest empty session instead of creating another one from the classic-layout agent create dialog', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.routeSearch = { sessionId: 'session-existing' }
    agentPageMocks.agents = [
      { id: 'agent-a', model: 'model-a', name: 'Agent A' },
      { id: 'agent-b', model: 'model-b', name: 'Agent B' }
    ]
    agentPageMocks.classicLayoutSessions = [
      {
        id: 'session-empty-latest',
        agentId: 'agent-b',
        name: '',
        createdAt: '2026-01-03T00:00:00.000Z',
        updatedAt: '2026-01-03T00:00:00.000Z',
        workspace: { type: 'system' }
      },
      // Named real session -> not an untitled placeholder, so it is never reused.
      {
        id: 'session-real-older',
        agentId: 'agent-b',
        name: 'Real session',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T01:00:00.000Z',
        workspace: { type: 'system' }
      }
    ]

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Open agent picker' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create resource agent' }))

    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-empty-latest'))
    expect(agentPageMocks.dataApiPost).not.toHaveBeenCalled()
  })

  it('reuses the latest empty system session without closing older sessions from the classic-layout agent create dialog', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.routeSearch = { sessionId: 'session-existing' }
    agentPageMocks.agents = [
      { id: 'agent-a', model: 'model-a', name: 'Agent A' },
      { id: 'agent-b', model: 'model-b', name: 'Agent B' }
    ]
    agentPageMocks.classicLayoutSessions = [
      {
        id: 'session-empty-system-latest',
        agentId: 'agent-b',
        name: '',
        isNameManuallyEdited: false,
        createdAt: '2026-01-03T03:00:00.000Z',
        updatedAt: '2026-01-03T03:00:00.000Z',
        workspace: { type: 'system' }
      },
      {
        id: 'session-empty-system-old',
        agentId: 'agent-b',
        name: '',
        isNameManuallyEdited: false,
        createdAt: '2026-01-03T02:00:00.000Z',
        updatedAt: '2026-01-03T02:00:00.000Z',
        workspace: { type: 'system' }
      },
      {
        id: 'session-empty-user-workspace',
        agentId: 'agent-b',
        name: '',
        isNameManuallyEdited: false,
        createdAt: '2026-01-03T01:00:00.000Z',
        updatedAt: '2026-01-03T01:00:00.000Z',
        workspaceId: 'workspace-b',
        workspace: { type: 'user' }
      }
    ]

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Open agent picker' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create resource agent' }))

    await waitFor(() =>
      expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-empty-system-latest')
    )
    expect(agentPageMocks.dataApiPost).not.toHaveBeenCalled()
    expect(agentPageMocks.dataApiDelete).not.toHaveBeenCalled()
    expect(agentPageMocks.closeConversationTabs.mock.calls.flatMap(([, ids]) => ids)).not.toContain(
      'session-empty-system-old'
    )
  })

  it('reuses the latest empty session when an older candidate has an invalid timestamp', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.routeSearch = { sessionId: 'session-existing' }
    agentPageMocks.agents = [
      { id: 'agent-a', model: 'model-a', name: 'Agent A' },
      { id: 'agent-b', model: 'model-b', name: 'Agent B' }
    ]
    agentPageMocks.classicLayoutSessions = [
      {
        id: 'session-empty-invalid',
        agentId: 'agent-b',
        name: '',
        createdAt: 'not-a-date',
        updatedAt: 'not-a-date',
        workspace: { type: 'system' }
      },
      {
        id: 'session-empty-latest',
        agentId: 'agent-b',
        name: '',
        createdAt: '2026-01-03T00:00:00.000Z',
        updatedAt: '2026-01-03T00:00:00.000Z',
        workspace: { type: 'system' }
      }
    ]

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Open agent picker' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create resource agent' }))

    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-empty-latest'))
    expect(agentPageMocks.dataApiPost).not.toHaveBeenCalled()
  })

  it('reuses the current agent empty session from the classic-layout composer button', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    activeSessionMocks.session = {
      ...agentPageMocks.persistedSession,
      id: 'session-active',
      agentId: 'agent-a',
      updatedAt: '2026-01-03T01:00:00.000Z',
      workspaceId: 'workspace-a',
      workspace: agentPageMocks.workspace
    }
    activeSessionMocks.sessionSource = 'query'
    agentPageMocks.classicLayoutSessions = [
      {
        id: 'session-empty-latest',
        agentId: 'agent-a',
        name: '',
        createdAt: '2026-01-03T00:00:00.000Z',
        updatedAt: '2026-01-03T00:00:00.000Z',
        workspaceId: 'workspace-a',
        workspace: { type: 'user' }
      }
    ]

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Create empty session from composer' }))

    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-empty-latest'))
    expect(agentPageMocks.dataApiPost).not.toHaveBeenCalled()
    expect(agentPageMocks.invalidateCache).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(EventEmitter.emit).toHaveBeenCalledWith('FOCUS_CHAT_COMPOSER', {
        topicId: 'agent-session:session-empty-latest'
      })
    )
  })

  it('reuses the latest empty system session without closing older sessions from the composer button', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    activeSessionMocks.session = {
      ...agentPageMocks.persistedSession,
      id: 'session-active',
      agentId: 'agent-a',
      name: '',
      isNameManuallyEdited: false,
      createdAt: '2026-01-03T00:00:00.000Z',
      updatedAt: '2026-01-03T03:00:00.000Z',
      workspaceId: undefined,
      workspace: { type: 'system', name: 'No project', path: '' }
    }
    activeSessionMocks.sessionSource = 'query'
    agentPageMocks.classicLayoutSessions = [
      {
        id: 'session-empty-system-middle',
        agentId: 'agent-a',
        name: '',
        isNameManuallyEdited: false,
        createdAt: '2026-01-03T00:00:00.000Z',
        updatedAt: '2026-01-03T02:00:00.000Z',
        workspaceId: undefined,
        workspace: undefined
      },
      {
        id: 'session-empty-system-oldest',
        agentId: 'agent-a',
        name: '',
        isNameManuallyEdited: false,
        createdAt: '2026-01-03T00:00:00.000Z',
        updatedAt: '2026-01-03T01:00:00.000Z',
        workspaceId: undefined,
        workspace: undefined
      }
    ]
    agentPageMocks.dataApiGet.mockImplementation(async (path: string) => {
      if (path.startsWith('/agent-sessions/') && path.endsWith('/messages')) {
        return { items: [], nextCursor: undefined }
      }
      return agentPageMocks.workspace
    })

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Create empty session from composer' }))

    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-active'))
    expect(agentPageMocks.dataApiPost).not.toHaveBeenCalled()
    expect(agentPageMocks.dataApiDelete).not.toHaveBeenCalled()
    expect(agentPageMocks.closeConversationTabs.mock.calls.flatMap(([, ids]) => ids)).not.toContain(
      'session-empty-system-middle'
    )
    expect(agentPageMocks.closeConversationTabs.mock.calls.flatMap(([, ids]) => ids)).not.toContain(
      'session-empty-system-oldest'
    )
  })

  it('does not reuse an empty session from a different workspace from the classic-layout composer button', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    activeSessionMocks.session = {
      ...agentPageMocks.persistedSession,
      id: 'session-active',
      agentId: 'agent-a',
      updatedAt: '2026-01-03T01:00:00.000Z',
      workspaceId: 'workspace-a',
      workspace: agentPageMocks.workspace
    }
    activeSessionMocks.sessionSource = 'query'
    agentPageMocks.classicLayoutSessions = [
      // Untouched placeholder, but a different workspace → blocked by workspace match, not touched-ness.
      {
        id: 'session-empty-other-workspace',
        agentId: 'agent-a',
        name: '',
        createdAt: '2026-01-03T00:00:00.000Z',
        updatedAt: '2026-01-03T00:00:00.000Z',
        workspaceId: 'workspace-b',
        workspace: { type: 'user' }
      }
    ]
    agentPageMocks.dataApiPost.mockResolvedValue({
      ...agentPageMocks.persistedSession,
      id: 'session-composer-empty',
      agentId: 'agent-a',
      name: '',
      workspaceId: 'workspace-a',
      workspace: agentPageMocks.workspace
    })

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Create empty session from composer' }))

    await waitFor(() =>
      expect(agentPageMocks.dataApiPost).toHaveBeenCalledWith('/agent-sessions', {
        body: {
          agentId: 'agent-a',
          name: '',
          workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: 'workspace-a' }
        }
      })
    )
    expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-composer-empty')
    await waitFor(() =>
      expect(EventEmitter.emit).toHaveBeenCalledWith('FOCUS_CHAT_COMPOSER', {
        topicId: 'agent-session:session-composer-empty'
      })
    )
  })

  it('writes the reviewed handoff draft under the destination session', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    activeSessionMocks.session = {
      ...agentPageMocks.persistedSession,
      id: 'session-active',
      agentId: 'agent-a',
      updatedAt: '2026-01-03T01:00:00.000Z',
      workspaceId: 'workspace-a',
      workspace: agentPageMocks.workspace
    }
    activeSessionMocks.sessionSource = 'query'
    agentPageMocks.dataApiPost.mockResolvedValue({
      ...agentPageMocks.persistedSession,
      id: 'session-handoff',
      agentId: 'agent-a',
      name: 'Reviewed handoff',
      workspaceId: 'workspace-a',
      workspace: agentPageMocks.workspace
    })

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Create handoff session' }))

    await waitFor(() =>
      expect(agentPageMocks.dataApiPost).toHaveBeenCalledWith('/agent-sessions', {
        body: {
          agentId: 'agent-a',
          // The handoff draft carries no inline text, so the name falls back to the default
          // rather than to a first line it does not have.
          name: 'handoff.new',
          workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: 'workspace-a' }
        }
      })
    )
    expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-handoff')

    // The destination keeps the reviewed artifact only in the session-keyed draft cache, so a
    // regression that drops the write leaves the user in an empty conversation.
    const draft = readAgentDraftCache(getAgentDraftCacheKey('session-handoff'), {
      workspaceKey: 'workspace-a\0/workspace/a',
      agentId: 'agent-a'
    })
    expect(draft.files).toHaveLength(1)
    expect(draft.files[0]?.origin_name).toBe('conversation-handoff.md')
    // A file object alone is not sendable: the composer attaches it through the token that names
    // the same fileTokenSourceId, so the destination is only usable if that link survived.
    expect(draft.tokens.map((token) => token.id)).toContain(`file:${draft.files[0]?.fileTokenSourceId}`)
    expect(draft.agentId).toBe('agent-a')
    expect(draft.workspaceKey).toBe('workspace-a\0/workspace/a')
  })

  it('prevents duplicate empty session creation from rapid classic-layout composer clicks', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    activeSessionMocks.session = {
      ...agentPageMocks.persistedSession,
      id: 'session-active',
      agentId: 'agent-a',
      updatedAt: '2026-01-03T01:00:00.000Z',
      workspaceId: 'workspace-a',
      workspace: agentPageMocks.workspace
    }
    activeSessionMocks.sessionSource = 'query'
    let resolveSession!: (session: unknown) => void
    agentPageMocks.dataApiPost.mockReturnValue(
      new Promise<unknown>((resolve) => {
        resolveSession = resolve
      })
    )

    render(<AgentPage />)

    const createSessionButton = screen.getByRole('button', { name: 'Create empty session from composer' })
    fireEvent.click(createSessionButton)
    fireEvent.click(createSessionButton)

    await waitFor(() => expect(agentPageMocks.dataApiPost).toHaveBeenCalledTimes(1))

    await act(async () => {
      resolveSession({
        ...agentPageMocks.persistedSession,
        id: 'session-composer-empty',
        agentId: 'agent-a',
        name: '',
        workspaceId: 'workspace-a',
        workspace: agentPageMocks.workspace
      })
      await Promise.resolve()
    })
  })

  it('creates a fresh session from the classic-layout composer button when the latest is chatted-in with a blank name (auto-naming off)', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    activeSessionMocks.session = {
      ...agentPageMocks.persistedSession,
      id: 'session-active',
      agentId: 'agent-a',
      updatedAt: '2026-01-03T01:00:00.000Z',
      workspaceId: 'workspace-a',
      workspace: agentPageMocks.workspace
    }
    activeSessionMocks.sessionSource = 'query'
    // Auto-naming off keeps the name blank, but the server anti-join finds content — a real
    // conversation that must NOT be reused as an empty placeholder (#16434).
    agentPageMocks.classicLayoutSessions = [
      {
        id: 'session-chatted-blank',
        agentId: 'agent-a',
        name: '',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-03T00:00:00.000Z',
        workspaceId: 'workspace-a',
        workspace: { type: 'user' }
      }
    ]
    agentPageMocks.dataApiPost.mockResolvedValue({
      ...agentPageMocks.persistedSession,
      id: 'session-composer-empty',
      agentId: 'agent-a',
      name: '',
      workspaceId: 'workspace-a',
      workspace: agentPageMocks.workspace
    })
    agentPageMocks.reuseOrCreateSession.mockImplementation(async (agentId: string, workspace) => {
      const session = await agentPageMocks.dataApiPost('/agent-sessions', {
        body: { agentId, name: '', workspace }
      })
      return { session, created: true, deletedDuplicateSessionIds: [] }
    })

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Create empty session from composer' }))

    await waitFor(() =>
      expect(agentPageMocks.dataApiPost).toHaveBeenCalledWith('/agent-sessions', {
        body: {
          agentId: 'agent-a',
          name: '',
          workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: 'workspace-a' }
        }
      })
    )
    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-composer-empty'))
    expect(screen.getByTestId('active-session')).toHaveTextContent('session-composer-empty')
    expect(agentPageMocks.invalidateCache).toHaveBeenCalledWith([
      '/agent-sessions',
      '/agent-workspaces',
      '/agent-sessions/session-composer-empty'
    ])
  })

  it('reuses the exact server placeholder without bounded client message probes', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    activeSessionMocks.session = {
      ...agentPageMocks.persistedSession,
      id: 'session-active',
      agentId: 'agent-a',
      workspaceId: 'workspace-a',
      workspace: agentPageMocks.workspace
    }
    activeSessionMocks.sessionSource = 'query'
    agentPageMocks.classicLayoutSessions = Array.from({ length: 12 }, (_, index) => ({
      id: `session-blank-touched-${index}`,
      agentId: 'agent-a',
      name: '',
      isNameManuallyEdited: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: `2026-01-03T00:00:${String(index).padStart(2, '0')}.000Z`,
      workspaceId: 'workspace-a',
      workspace: { type: 'user' }
    }))
    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Create empty session from composer' }))

    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-blank-touched-11'))
    expect(agentPageMocks.reuseOrCreateSession).toHaveBeenCalledWith('agent-a', {
      type: AGENT_WORKSPACE_TYPE.USER,
      workspaceId: 'workspace-a'
    })
    expect(agentPageMocks.dataApiPost).not.toHaveBeenCalled()
    const messageProbeCalls = agentPageMocks.dataApiGet.mock.calls.filter(
      ([path]) => typeof path === 'string' && path.startsWith('/agent-sessions/') && path.endsWith('/messages')
    )
    expect(messageProbeCalls).toHaveLength(0)
  })

  it('toasts when the classic-layout composer empty-session creation fails', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    activeSessionMocks.session = {
      ...agentPageMocks.persistedSession,
      id: 'session-active',
      agentId: 'agent-a',
      updatedAt: '2026-01-03T01:00:00.000Z',
      workspaceId: 'workspace-a',
      workspace: agentPageMocks.workspace
    }
    activeSessionMocks.sessionSource = 'query'
    agentPageMocks.classicLayoutSessions = []
    agentPageMocks.dataApiPost.mockRejectedValue(new Error('create failed'))

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Create empty session from composer' }))

    await waitFor(() => expect(agentPageMocks.dataApiPost).toHaveBeenCalled())
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    // The active session is unchanged — no new session was activated.
    expect(agentPageMocks.activeSessionOptions?.activeSessionId).not.toBe('session-composer-empty')
  })

  it('updates the active classic-layout session workspace through the composer control', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    activeSessionMocks.session = {
      ...agentPageMocks.persistedSession,
      id: 'session-active',
      agentId: 'agent-a',
      workspaceId: 'workspace-a',
      workspace: agentPageMocks.workspace
    }
    activeSessionMocks.sessionSource = 'query'
    agentPageMocks.setSessionWorkspace.mockResolvedValue({
      ...agentPageMocks.persistedSession,
      id: 'session-active',
      workspaceId: 'workspace-next',
      workspace: agentPageMocks.workspaceNext
    })

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Select session workspace' }))

    await waitFor(() =>
      expect(agentPageMocks.setSessionWorkspace).toHaveBeenCalledWith('session-active', {
        type: AGENT_WORKSPACE_TYPE.USER,
        workspaceId: 'workspace-next'
      })
    )
  })

  it('updates the active modern-layout session workspace through the composer control', async () => {
    agentPageMocks.sessionDisplayMode = 'workdir'
    activeSessionMocks.session = {
      ...agentPageMocks.persistedSession,
      id: 'session-active',
      agentId: 'agent-a',
      workspaceId: undefined,
      workspace: { type: 'system', name: 'No project', path: '' }
    }
    activeSessionMocks.sessionSource = 'query'
    agentPageMocks.setSessionWorkspace.mockResolvedValue({
      ...agentPageMocks.persistedSession,
      id: 'session-active',
      workspaceId: 'workspace-next',
      workspace: agentPageMocks.workspaceNext
    })

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Select session workspace' }))

    await waitFor(() =>
      expect(agentPageMocks.setSessionWorkspace).toHaveBeenCalledWith('session-active', {
        type: AGENT_WORKSPACE_TYPE.USER,
        workspaceId: 'workspace-next'
      })
    )
  })

  it('creates a new session when the agent latest session is not empty from the classic-layout agent create dialog', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.routeSearch = { sessionId: 'session-existing' }
    agentPageMocks.agents = [
      { id: 'agent-a', model: 'model-a', name: 'Agent A' },
      { id: 'agent-b', model: 'model-b', name: 'Agent B' }
    ]
    agentPageMocks.classicLayoutSessions = [
      {
        id: 'session-real-latest',
        agentId: 'agent-b',
        name: 'Real session',
        updatedAt: '2026-01-03T00:00:00.000Z',
        workspace: { type: 'system' }
      }
    ]
    agentPageMocks.dataApiPost.mockResolvedValue({
      ...agentPageMocks.persistedSession,
      id: 'session-created',
      agentId: 'agent-b',
      workspaceId: undefined,
      workspace: { type: 'system', name: 'No project', path: '' }
    })

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Open agent picker' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create resource agent' }))

    await waitFor(() =>
      expect(agentPageMocks.dataApiPost).toHaveBeenCalledWith(
        '/agent-sessions',
        expect.objectContaining({ body: expect.objectContaining({ agentId: 'agent-b' }) })
      )
    )
  })

  it('updates the controlled session selection when the active session changes inside the tab', async () => {
    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Select session next' }))

    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-next'))
    expect(screen.getByTestId('agent-side-panel')).toHaveAttribute('data-active-session-id', 'session-next')
  })

  it('keeps history open after replacing or clearing the active session without creating one', async () => {
    const user = userEvent.setup()
    render(<AgentPage />)
    await user.click(screen.getByRole('button', { name: 'Open history records' }))
    await user.click(screen.getByRole('button', { name: 'Replace history session' }))
    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-next'))
    expect(agentPageMocks.navigate).toHaveBeenCalledWith({
      to: '/app/agents',
      search: { sessionId: 'session-next' },
      replace: true
    })
    expect(screen.getByTestId('history-records-view')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Clear history session' }))
    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBeNull())
    expect(agentPageMocks.navigate).toHaveBeenCalledWith({ to: '/app/agents', search: {}, replace: true })
    expect(screen.getByTestId('history-records-view')).toBeInTheDocument()
    expect(agentPageMocks.dataApiPost).not.toHaveBeenCalled()
  })

  it('writes locate state into the current tab for a global-search session message', async () => {
    const { rerender } = render(<AgentPage />)

    const sessionMessageHandler = vi
      .mocked(EventEmitter.on)
      .mock.calls.find(([eventName]) => eventName === EVENT_NAMES.GLOBAL_SEARCH_SELECT_AGENT_SESSION_MESSAGE)?.[1] as
      | ((payload: unknown) => void)
      | undefined

    act(() => {
      sessionMessageHandler?.({ sessionId: 'session-open', messageId: 'message-open', targetTabId: 'agent-tab' })
    })

    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-open'))
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, id: 'session-open' }
    rerender(<AgentPage />)
    expect(screen.getByTestId('locate-message-id')).toHaveTextContent('message-open')
  })

  it('cancels a pending message locate when the user selects another session', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<AgentPage />)

    const sessionMessageHandler = vi
      .mocked(EventEmitter.on)
      .mock.calls.find(([eventName]) => eventName === EVENT_NAMES.GLOBAL_SEARCH_SELECT_AGENT_SESSION_MESSAGE)?.[1] as
      | ((payload: unknown) => void)
      | undefined

    act(() => {
      sessionMessageHandler?.({ sessionId: 'session-open', messageId: 'message-open', targetTabId: 'agent-tab' })
    })
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, id: 'session-open' }
    rerender(<AgentPage />)
    await waitFor(() => expect(screen.getByTestId('locate-message-id')).toHaveTextContent('message-open'))

    await user.click(screen.getByRole('button', { name: 'Select session next' }))

    expect(screen.getByTestId('active-session')).toHaveTextContent('session-next')
    expect(screen.getByTestId('locate-message-id')).toHaveTextContent('')
  })

  it('drops a pending message locate when the route swaps the session underneath', async () => {
    const { rerender } = render(<AgentPage />)

    const sessionMessageHandler = vi
      .mocked(EventEmitter.on)
      .mock.calls.find(([eventName]) => eventName === EVENT_NAMES.GLOBAL_SEARCH_SELECT_AGENT_SESSION_MESSAGE)?.[1] as
      | ((payload: unknown) => void)
      | undefined

    act(() => {
      sessionMessageHandler?.({ sessionId: 'session-open', messageId: 'message-open', targetTabId: 'agent-tab' })
    })
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, id: 'session-open' }
    rerender(<AgentPage />)
    await waitFor(() => expect(screen.getByTestId('locate-message-id')).toHaveTextContent('message-open'))

    agentPageMocks.routeSearch = { sessionId: 'session-external' }
    activeSessionMocks.session = {
      id: 'session-external',
      agentId: 'agent-a',
      name: 'External session',
      workspaceId: agentPageMocks.workspace.id,
      workspace: agentPageMocks.workspace
    }
    rerender(<AgentPage />)

    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('session-external'))
    expect(screen.getByTestId('locate-message-id')).toHaveTextContent('')
  })

  it('waits for file-navigation confirmation before applying a global-search session jump', async () => {
    let pendingTransition: (() => void) | undefined
    agentPageMocks.fileNavigationRequest.mockImplementation((transition) => {
      pendingTransition = transition
    })
    const { rerender } = render(<AgentPage />)

    const sessionMessageHandler = vi
      .mocked(EventEmitter.on)
      .mock.calls.find(([eventName]) => eventName === EVENT_NAMES.GLOBAL_SEARCH_SELECT_AGENT_SESSION_MESSAGE)?.[1] as
      | ((payload: unknown) => void)
      | undefined

    act(() => {
      sessionMessageHandler?.({ sessionId: 'session-open', messageId: 'message-open', targetTabId: 'agent-tab' })
    })

    expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-initial')
    expect(screen.getByTestId('locate-message-id')).toHaveTextContent('')

    act(() => pendingTransition?.())

    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-open'))
    activeSessionMocks.session = { ...agentPageMocks.persistedSession, id: 'session-open' }
    rerender(<AgentPage />)
    expect(screen.getByTestId('locate-message-id')).toHaveTextContent('message-open')
  })

  it('opens the session pane when a global-search locate targets a session in the current tab', async () => {
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.classicLayoutRightPaneOpenOverride = false

    render(<AgentPage />)

    expect(screen.getByTestId('session-pane-open')).toHaveTextContent('false')
    expect(agentPageMocks.setClassicLayoutRightPaneOpenOverride).not.toHaveBeenCalledWith(true)

    const sessionMessageHandler = vi
      .mocked(EventEmitter.on)
      .mock.calls.find(([eventName]) => eventName === EVENT_NAMES.GLOBAL_SEARCH_SELECT_AGENT_SESSION_MESSAGE)?.[1] as
      | ((payload: unknown) => void)
      | undefined

    act(() => {
      sessionMessageHandler?.({ sessionId: 'session-locate', messageId: 'message-locate', targetTabId: 'agent-tab' })
    })

    expect(screen.getByTestId('session-pane-open')).toHaveTextContent('true')
  })

  it('ignores a global-search session message targeted at another tab', async () => {
    render(<AgentPage />)

    const sessionMessageHandler = vi
      .mocked(EventEmitter.on)
      .mock.calls.find(([eventName]) => eventName === EVENT_NAMES.GLOBAL_SEARCH_SELECT_AGENT_SESSION_MESSAGE)?.[1] as
      | ((payload: unknown) => void)
      | undefined

    act(() => {
      sessionMessageHandler?.({
        sessionId: 'session-open',
        messageId: 'message-open',
        targetTabId: 'other-agent-tab'
      })
    })

    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-initial'))
    expect(screen.getByTestId('locate-message-id')).toHaveTextContent('')
  })

  it('forwards a reveal request when navigation asks the current agent tab to reveal its selection', async () => {
    render(<AgentPage />)

    expect(JSON.parse(screen.getByTestId('agent-side-panel').getAttribute('data-reveal-request') ?? 'null')).toBeNull()

    const revealHandler = vi
      .mocked(EventEmitter.on)
      .mock.calls.find(([eventName]) => eventName === EVENT_NAMES.REVEAL_ACTIVE_RESOURCE_LIST)?.[1] as
      | ((payload: unknown) => void)
      | undefined

    act(() => {
      revealHandler?.({ source: 'agents', tabId: 'agent-tab' })
    })

    expect(JSON.parse(screen.getByTestId('agent-side-panel').getAttribute('data-reveal-request') ?? 'null')).toEqual({
      itemId: 'session-initial',
      requestId: 1
    })

    await act(async () => {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
    })

    expect(JSON.parse(screen.getByTestId('agent-side-panel').getAttribute('data-reveal-request') ?? 'null')).toBeNull()
  })

  it('collapses the agent sidebar when the shared shell requests it', async () => {
    agentPageMocks.showSidebar = true

    render(<AgentPage />)

    expect(screen.getByTestId('pane-open')).toHaveTextContent('true')

    fireEvent.click(screen.getByRole('button', { name: 'Collapse pane' }))

    await waitFor(() => expect(agentPageMocks.setShowSidebar).toHaveBeenCalledWith(false))
    expect(screen.getByTestId('pane-open')).toHaveTextContent('false')
  })
  it('temporarily hides and restores the agent sidebar for responsive auto-collapse without changing the user preference', async () => {
    agentPageMocks.showSidebar = true

    render(<AgentPage />)

    expect(screen.getByTestId('pane-open')).toHaveTextContent('true')

    fireEvent.click(screen.getByRole('button', { name: 'Auto collapse pane' }))

    await waitFor(() => expect(screen.getByTestId('pane-open')).toHaveTextContent('false'))
    expect(agentPageMocks.setShowSidebar).not.toHaveBeenCalled()
    expect(agentPageMocks.showSidebar).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Auto restore pane' }))

    await waitFor(() => expect(screen.getByTestId('pane-open')).toHaveTextContent('true'))
    expect(agentPageMocks.setShowSidebar).not.toHaveBeenCalled()
    expect(agentPageMocks.showSidebar).toBe(true)
  })

  it('keeps detached session sidebar state local, default-closed, and fixed on the left', async () => {
    agentPageMocks.showSidebar = true
    agentPageMocks.sessionDisplayMode = 'agent'
    agentPageMocks.sessionPanePosition = 'right'

    const { unmount } = render(
      <WindowFrameProvider value={{ mode: 'window' }}>
        <AgentPage />
      </WindowFrameProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Toggle sidebar' }))
    expect(screen.getByTestId('pane-open')).toHaveTextContent('true')

    fireEvent.click(screen.getByRole('button', { name: 'Select session next' }))
    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-next'))
    expect(screen.getByTestId('pane-open')).toHaveTextContent('true')

    const shortcutHandler = vi
      .mocked(useCommandHandler)
      .mock.calls.filter(([command]) => command === 'app.sidebar.toggle')
      .at(-1)?.[1]

    act(() => {
      void shortcutHandler?.()
    })

    expect(screen.getByTestId('pane-open')).toHaveTextContent('false')
    expect(agentPageMocks.setShowSidebar).not.toHaveBeenCalled()

    unmount()
    render(
      <WindowFrameProvider value={{ mode: 'window' }}>
        <AgentPage />
      </WindowFrameProvider>
    )
    expect(screen.getByTestId('pane-open')).toHaveTextContent('false')
  })

  it('shows the missing-agent home composer by default when there are no agents', async () => {
    agentPageMocks.routeSearch = {}
    agentPageMocks.agents = []

    render(<AgentPage />)

    expect(screen.getByTestId('active-session')).toHaveTextContent('')
    await waitFor(() => expect(screen.getByTestId('missing-agent-selection')).toHaveTextContent('true'))
    expect(screen.getByTestId('agent-side-panel')).toBeInTheDocument()
    expect(agentPageMocks.dataApiPost).not.toHaveBeenCalled()
  })

  it('creates a real empty session after selecting an agent from missing-agent selection', async () => {
    agentPageMocks.routeSearch = {}
    agentPageMocks.agents = [{ id: 'agent-b', model: 'model-b', name: 'Agent B' }]
    agentPageMocks.dataApiPost.mockResolvedValue({
      ...agentPageMocks.persistedSession,
      id: 'session-missing-agent',
      agentId: 'agent-b',
      name: '',
      workspaceId: undefined,
      workspace: { type: 'system', name: 'No project', path: '' }
    })

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Show missing agent selection' }))

    expect(screen.getByTestId('missing-agent-selection')).toHaveTextContent('true')
    expect(agentPageMocks.dataApiPost).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Select missing agent' }))

    await waitFor(() =>
      expect(agentPageMocks.dataApiPost).toHaveBeenCalledWith('/agent-sessions', {
        body: {
          agentId: 'agent-b',
          name: '',
          workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
        }
      })
    )
    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-missing-agent'))
    expect(screen.getByTestId('missing-agent-selection')).toHaveTextContent('false')
  })

  it('preserves the requested workspace until a missing agent is selected', async () => {
    agentPageMocks.routeSearch = {}
    agentPageMocks.agents = [{ id: 'agent-b', model: 'model-b', name: 'Agent B' }]
    agentPageMocks.dataApiPost.mockResolvedValue({
      ...agentPageMocks.persistedSession,
      id: 'session-workspace-agent',
      agentId: 'agent-b',
      name: '',
      workspaceId: 'workspace-a',
      workspace: agentPageMocks.workspace
    })

    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Create workspace session without agent' }))
    expect(screen.getByTestId('missing-agent-selection')).toHaveTextContent('true')
    expect(agentPageMocks.dataApiPost).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Select missing agent' }))

    await waitFor(() =>
      expect(agentPageMocks.dataApiPost).toHaveBeenCalledWith('/agent-sessions', {
        body: {
          agentId: 'agent-b',
          name: '',
          workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: 'workspace-a' }
        }
      })
    )
  })

  it('does not expose the previous session while the new route session is loading', async () => {
    agentPageMocks.routeSearch = { sessionId: 'session-1' }
    activeSessionMocks.session = {
      id: 'session-1',
      agentId: 'agent-a',
      name: 'Session 1',
      workspaceId: agentPageMocks.workspace.id,
      workspace: agentPageMocks.workspace
    }
    activeSessionMocks.sessionSource = 'query'

    const { rerender } = render(<AgentPage />)

    expect(screen.getByTestId('active-session')).toHaveTextContent('session-1')

    agentPageMocks.routeSearch = { sessionId: 'session-2' }
    activeSessionMocks.session = null
    activeSessionMocks.isLoading = true
    rerender(<AgentPage />)

    await waitFor(() => expect(agentPageMocks.activeSessionOptions?.activeSessionId).toBe('session-2'))
    expect(screen.getByTestId('active-session')).toHaveTextContent('')
    expect(screen.getByTestId('active-session-loading')).toHaveTextContent('true')

    activeSessionMocks.session = {
      id: 'session-2',
      agentId: 'agent-a',
      name: 'Session 2',
      workspaceId: agentPageMocks.workspace.id,
      workspace: agentPageMocks.workspace
    }
    activeSessionMocks.isLoading = false
    rerender(<AgentPage />)

    expect(screen.getByTestId('active-session')).toHaveTextContent('session-2')
    expect(screen.getByTestId('active-session-loading')).toHaveTextContent('false')
  })

  it.each([
    ['emoji glyph', '🚀', { emoji: '🚀', icon: undefined }],
    ['image URL', 'https://example.com/avatar.png', { emoji: undefined, icon: 'https://example.com/avatar.png' }]
  ])('labels the Work tab with an %s avatar through its own slot', (_label, avatar, expected) => {
    // An image URL handed to the emoji slot renders as clipped text in the tab.
    agentPageMocks.routeSearch = { sessionId: 'session-1' }
    agentPageMocks.agents = [{ id: 'agent-a', model: 'model-a', name: 'Agent A', configuration: { avatar } }]
    activeSessionMocks.session = {
      id: 'session-1',
      agentId: 'agent-a',
      name: 'Session 1',
      workspaceId: agentPageMocks.workspace.id,
      workspace: agentPageMocks.workspace
    }
    activeSessionMocks.sessionSource = 'query'

    render(<AgentPage />)

    expect(vi.mocked(useTabSelfVisuals)).toHaveBeenLastCalledWith(expect.objectContaining(expected))
  })

  it.each([
    [
      'preset local agent',
      {
        id: 'agent-local',
        type: 'local',
        model: null,
        name: 'Google Antigravity',
        localRuntime: { enabled: true, presetId: 'antigravity-acp' }
      },
      { emoji: undefined, icon: 'cli:antigravity-cli' }
    ],
    [
      'custom local agent without preset',
      { id: 'agent-custom-local', type: 'local', model: null, name: 'Custom ACP', localRuntime: { enabled: true } },
      { emoji: undefined, icon: 'cli:' }
    ]
  ])('labels the Work tab with the local agent avatar for a %s', (_label, agent, expected) => {
    agentPageMocks.routeSearch = { sessionId: 'session-local' }
    agentPageMocks.agents = [agent as never]
    activeSessionMocks.session = {
      id: 'session-local',
      agentId: agent.id,
      name: 'Local Session',
      workspaceId: agentPageMocks.workspace.id,
      workspace: agentPageMocks.workspace
    }
    activeSessionMocks.sessionSource = 'query'

    render(<AgentPage />)

    expect(vi.mocked(useTabSelfVisuals)).toHaveBeenLastCalledWith(expect.objectContaining(expected))
  })

  it('creates and activates a conversation for an agentId entry with no session yet', async () => {
    agentPageMocks.routeSearch = {}
    agentPageMocks.agents = [
      { id: 'agent-a', model: 'model-a', name: 'Agent A' },
      { id: 'agent-b', model: 'model-b', name: 'Agent B' }
    ]
    agentPageMocks.classicLayoutSessions = []
    const session = {
      ...agentPageMocks.persistedSession,
      id: 'session-pinned-agent',
      agentId: 'agent-a',
      name: '',
      workspaceId: '',
      workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
    }
    let finishCreation!: (value: typeof session) => void
    agentPageMocks.dataApiPost.mockReturnValue(
      new Promise((resolve) => {
        finishCreation = resolve
      })
    )

    const { rerender } = render(<AgentPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Open history records' }))
    expect(screen.getByTestId('history-records-view')).toBeInTheDocument()

    agentPageMocks.routeSearch = { agentId: 'agent-a' }
    agentPageMocks.tabMetadata = { agentPinPending: true, retained: true }
    rerender(<AgentPage />)
    expect(screen.queryByTestId('history-records-view')).not.toBeInTheDocument()
    expect(agentPageMocks.tabMetadata).toEqual({ retained: true })
    expect(screen.getByTestId('active-session')).toBeEmptyDOMElement()

    await waitFor(() =>
      expect(agentPageMocks.dataApiPost).toHaveBeenCalledWith(
        '/agent-sessions',
        expect.objectContaining({ body: expect.objectContaining({ agentId: 'agent-a' }) })
      )
    )
    agentPageMocks.tabMetadata = { retained: 'updated' }
    rerender(<AgentPage />)

    await act(async () => finishCreation(session))
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('session-pinned-agent'))
  })

  it('does not close history when leftover agentId is only in the bound route', async () => {
    agentPageMocks.routeSearch = { sessionId: 'session-pinned-agent' }
    agentPageMocks.tabUrl = '/app/agents?sessionId=session-pinned-agent'
    agentPageMocks.agents = [
      { id: 'agent-a', model: 'model-a', name: 'Agent A' },
      { id: 'agent-b', model: 'model-b', name: 'Agent B' }
    ]
    agentPageMocks.classicLayoutSessions = [
      {
        ...agentPageMocks.persistedSession,
        id: 'session-pinned-agent',
        agentId: 'agent-a',
        name: 'Pinned session'
      }
    ]
    activeSessionMocks.session = {
      ...agentPageMocks.persistedSession,
      id: 'session-pinned-agent',
      agentId: 'agent-a',
      name: 'Pinned session'
    }
    activeSessionMocks.sessionSource = 'query'

    const { rerender } = render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Open history records' }))
    expect(screen.getByTestId('history-records-view')).toBeInTheDocument()

    agentPageMocks.routeSearch = { agentId: 'agent-a', sessionId: 'session-pinned-agent' }
    agentPageMocks.tabUrl = '/app/agents?sessionId=session-pinned-agent'
    rerender(<AgentPage />)

    expect(screen.getByTestId('history-records-view')).toBeInTheDocument()
    expect(screen.getByTestId('active-session')).toHaveTextContent('session-pinned-agent')
  })

  it('keeps history open when leftover agentId is on the tab URL of a bound session', async () => {
    agentPageMocks.routeSearch = { sessionId: 'session-pinned-agent' }
    agentPageMocks.tabUrl = '/app/agents?sessionId=session-pinned-agent'
    agentPageMocks.agents = [
      { id: 'agent-a', model: 'model-a', name: 'Agent A' },
      { id: 'agent-b', model: 'model-b', name: 'Agent B' }
    ]
    agentPageMocks.classicLayoutSessions = [
      {
        ...agentPageMocks.persistedSession,
        id: 'session-pinned-agent',
        agentId: 'agent-a',
        name: 'Pinned session'
      }
    ]
    activeSessionMocks.session = {
      ...agentPageMocks.persistedSession,
      id: 'session-pinned-agent',
      agentId: 'agent-a',
      name: 'Pinned session'
    }
    activeSessionMocks.sessionSource = 'query'

    const { rerender } = render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Open history records' }))
    expect(screen.getByTestId('history-records-view')).toBeInTheDocument()

    agentPageMocks.routeSearch = { sessionId: 'session-pinned-agent' }
    agentPageMocks.tabUrl = '/app/agents?sessionId=session-pinned-agent&agentId=agent-a'
    rerender(<AgentPage />)

    expect(screen.getByTestId('history-records-view')).toBeInTheDocument()
    expect(screen.getByTestId('active-session')).toHaveTextContent('session-pinned-agent')
  })

  it('consumes metadata-only Agent pin delivery and closes again on a second activation', async () => {
    agentPageMocks.routeSearch = { sessionId: 'session-pinned-agent' }
    agentPageMocks.tabUrl = '/app/agents?sessionId=session-pinned-agent'
    agentPageMocks.agents = [
      { id: 'agent-a', model: 'model-a', name: 'Agent A' },
      { id: 'agent-b', model: 'model-b', name: 'Agent B' }
    ]
    agentPageMocks.classicLayoutSessions = [
      {
        ...agentPageMocks.persistedSession,
        id: 'session-pinned-agent',
        agentId: 'agent-a',
        name: 'Pinned session'
      }
    ]
    activeSessionMocks.session = {
      ...agentPageMocks.persistedSession,
      id: 'session-pinned-agent',
      agentId: 'agent-a',
      name: 'Pinned session'
    }
    activeSessionMocks.sessionSource = 'query'

    const { rerender } = render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Open history records' }))
    expect(screen.getByTestId('history-records-view')).toBeInTheDocument()

    const originalMetadata = { agentPinPending: true, retained: 'value' }
    agentPageMocks.tabMetadata = originalMetadata
    rerender(<AgentPage />)

    expect(screen.queryByTestId('history-records-view')).not.toBeInTheDocument()
    expect(screen.getByTestId('active-session')).toHaveTextContent('session-pinned-agent')
    expect(agentPageMocks.tabMetadata).toEqual({ retained: 'value' })
    expect(originalMetadata).toEqual({ agentPinPending: true, retained: 'value' })

    rerender(<AgentPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Open history records' }))
    expect(screen.getByTestId('history-records-view')).toBeInTheDocument()
    agentPageMocks.tabMetadata = { ...agentPageMocks.tabMetadata, agentPinPending: true }
    rerender(<AgentPage />)
    expect(screen.queryByTestId('history-records-view')).not.toBeInTheDocument()
    expect(agentPageMocks.tabMetadata).toEqual({ retained: 'value' })
  })

  it('does not let a stale agentId entry replace a newer Agent conversation', async () => {
    type RouteSessionResult = {
      session: typeof agentPageMocks.persistedSession
      created: boolean
      deletedDuplicateSessionIds: string[]
    }
    let resolveAgentA!: (result: RouteSessionResult) => void
    let resolveAgentB!: (result: RouteSessionResult) => void
    const sessionA = { ...agentPageMocks.persistedSession, id: 'session-agent-a', agentId: 'agent-a' }
    const sessionB = { ...agentPageMocks.persistedSession, id: 'session-agent-b', agentId: 'agent-b' }

    agentPageMocks.routeSearch = { agentId: 'agent-a' }
    agentPageMocks.agents = [
      { id: 'agent-a', model: 'model-a', name: 'Agent A' },
      { id: 'agent-b', model: 'model-b', name: 'Agent B' }
    ]
    agentPageMocks.reuseOrCreateSession.mockImplementation(
      (agentId: string) =>
        new Promise<RouteSessionResult>((resolve) => {
          if (agentId === 'agent-a') resolveAgentA = resolve
          if (agentId === 'agent-b') resolveAgentB = resolve
        })
    )

    const { rerender } = render(<AgentPage />)
    await waitFor(() => expect(resolveAgentA).toEqual(expect.any(Function)))

    agentPageMocks.routeSearch = { agentId: 'agent-b' }
    rerender(<AgentPage />)
    await waitFor(() => expect(resolveAgentB).toEqual(expect.any(Function)))

    await act(async () => {
      resolveAgentB({ session: sessionB, created: true, deletedDuplicateSessionIds: [] })
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(agentPageMocks.navigate).toHaveBeenCalledWith({
        to: '/app/agents',
        search: { sessionId: 'session-agent-b' },
        replace: true
      })
    )

    await act(async () => {
      resolveAgentA({ session: sessionA, created: true, deletedDuplicateSessionIds: [] })
      await Promise.resolve()
    })

    expect(agentPageMocks.navigate).toHaveBeenCalledWith({
      to: '/app/agents',
      search: { sessionId: 'session-agent-b' },
      replace: true
    })
    expect(agentPageMocks.navigate).not.toHaveBeenCalledWith({
      to: '/app/agents',
      search: { sessionId: 'session-agent-a' },
      replace: true
    })
  })

  it('records the visible agent reported by the chat body', async () => {
    const user = userEvent.setup()
    render(<AgentPage />)

    await user.click(screen.getByRole('button', { name: 'Show visible agent' }))

    await waitFor(() =>
      expect(cacheService.setPersist).toHaveBeenCalledWith('ui.agent.last_used_agent_id', 'agent-visible')
    )
  })

  it('does not infer a project from a visible session with the same agent', async () => {
    activeSessionMocks.session = {
      ...agentPageMocks.persistedSession,
      agentId: 'agent-a',
      workspaceId: 'workspace-a',
      workspace: agentPageMocks.workspace
    }
    activeSessionMocks.sessionSource = 'query'
    render(<AgentPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Create session for agent' }))

    await waitFor(() =>
      expect(agentPageMocks.reuseOrCreateSession).toHaveBeenCalledWith('agent-a', {
        type: AGENT_WORKSPACE_TYPE.SYSTEM
      })
    )
  })

  it('defaults to a system workspace when selecting an agent without a project', async () => {
    agentPageMocks.agents = [
      { id: 'agent-a', model: 'model-a', name: 'Agent A' },
      {
        id: 'agent-b',
        model: null,
        name: 'Claude Code',
        type: 'local',
        localRuntime: { providerId: 'claude-provider', presetId: 'claude', enabled: true, args: [], env: {} }
      } as any
    ]
    render(<AgentPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Select missing agent' }))

    await waitFor(() =>
      expect(agentPageMocks.reuseOrCreateSession).toHaveBeenCalledWith('agent-b', {
        type: AGENT_WORKSPACE_TYPE.SYSTEM
      })
    )
  })
})
