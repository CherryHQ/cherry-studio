import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, render, screen, waitFor } from '@testing-library/react'
import { type ComponentProps, type PropsWithChildren, type ReactNode, useEffect } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentEntity } from '@shared/data/types/agent'
import type { CherryUIMessage } from '@shared/data/types/message'

import AgentChat from '../AgentChat'
import type { AgentConversationBootstrap } from '../useAgentConversationBootstrap'

const EMPTY_MAP = new Map()
const EMPTY_ACTIONS = {}
const EMPTY_EXECUTIONS: never[] = []
const EMPTY_REPLIES: never[] = []
const stableLoadOlder = vi.fn()
const stableRefresh = vi.fn().mockResolvedValue(undefined)
const stableRevalidate = vi.fn().mockResolvedValue(undefined)
const stableRefreshReserved = vi.fn().mockResolvedValue(undefined)
const stableDisplayIndex = vi.fn()
const stableDeleteMessage = vi.fn()
const stableGetMessageSiblings = vi.fn(() => null)
const stableSetActiveBranch = vi.fn()
const stableStop = vi.fn()

const mocks = vi.hoisted(() => ({
  sessionPartsById: new Map<
    string,
    {
      messages: CherryUIMessage[]
      persistedPartsByMessageId: Record<string, CherryUIMessage['parts']>
      isLoading: boolean
      isStale: boolean
      pagesBelongToSession: boolean
      hasOlder: boolean
    }
  >(),
  streamPendingBySession: new Map<string, boolean>(),
  dataChangeListeners: new Map<string, Set<(effects: Array<{ kind?: string; entityIds?: string[] }>) => void>>(),
  dataApiGet: vi.fn(),
  composerMounts: 0,
  composerUnmounts: 0,
  messagesMountsBySession: new Map<string, number>(),
  messagesUnmountsBySession: new Map<string, number>(),
  restoreCallbackBySession: new Map<string, ((unavailable: boolean) => void) | undefined>()
}))

const DEFAULT_PARTS_STATE = {
  messages: [] as CherryUIMessage[],
  persistedPartsByMessageId: {} as Record<string, CherryUIMessage['parts']>,
  isLoading: false,
  isStale: false,
  pagesBelongToSession: true,
  hasOlder: false
}

function setSessionParts(
  sessionId: string,
  state: {
    messages: CherryUIMessage[]
    isLoading: boolean
    isStale: boolean
    pagesBelongToSession: boolean
    hasOlder: boolean
  }
) {
  mocks.sessionPartsById.set(sessionId, {
    ...state,
    persistedPartsByMessageId: Object.fromEntries(state.messages.map((m) => [m.id, m.parts]))
  })
}

vi.mock('@renderer/data/hooks/useCache', async () => {
  const { MockUseCache } = await import('@test-mocks/renderer/useCache')
  return MockUseCache
})

vi.mock('@renderer/data/DataApiService', () => ({
  dataApiService: {
    get: (...args: unknown[]) => mocks.dataApiGet(...args)
  }
}))

vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useDataChange: (endpoint: string, callback: (effects: Array<{ kind?: string; entityIds?: string[] }>) => void) => {
    useEffect(() => {
      const set = mocks.dataChangeListeners.get(endpoint) ?? new Set()
      set.add(callback)
      mocks.dataChangeListeners.set(endpoint, set)
      return () => {
        set.delete(callback)
      }
    }, [callback, endpoint])
  },
  useQuery: () => ({ data: undefined, isLoading: false, refetch: vi.fn() }),
  useInvalidateCache: () => vi.fn(),
  useMutation: () => ({ trigger: vi.fn(), isLoading: false })
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} }
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(() => () => {})
  },
  useIpcOn: vi.fn()
}))

vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useUpdateAgent: () => ({ updateAgent: vi.fn() })
}))

vi.mock('@renderer/hooks/agent/useSession', () => ({
  useUpdateSession: () => ({ updateSession: vi.fn(), reassignSessionAgent: vi.fn() })
}))

vi.mock('@renderer/hooks/agent/useAgentModelFilter', () => ({
  useAgentModelFilter: () => undefined
}))

vi.mock('@renderer/hooks/agent/useAgentWorkspaceWarning', () => ({
  useAgentWorkspaceWarning: () => undefined
}))

vi.mock('@renderer/hooks/agent/useLocalAgentSessionInfo', () => ({
  useLocalAgentSessionInfoSelector: () => undefined
}))

vi.mock('@renderer/hooks/useAgentSessionParts', () => ({
  useAgentSessionParts: (sessionId: string) => {
    const state = mocks.sessionPartsById.get(sessionId) ?? DEFAULT_PARTS_STATE
    return {
      messages: state.messages,
      replyHistory: EMPTY_MAP,
      historyActions: EMPTY_ACTIONS,
      getMessageSiblings: stableGetMessageSiblings,
      setActiveBranch: stableSetActiveBranch,
      persistedPartsByMessageId: state.persistedPartsByMessageId,
      isLoading: state.isLoading,
      isStale: state.isStale,
      pagesBelongToSession: state.pagesBelongToSession,
      hasOlder: state.hasOlder,
      loadOlder: stableLoadOlder,
      refresh: stableRefresh,
      revalidate: stableRevalidate,
      refreshReservedMessages: stableRefreshReserved,
      displayIndex: stableDisplayIndex,
      deleteMessage: stableDeleteMessage
    }
  }
}))

vi.mock('@renderer/hooks/useChatWithHistory', () => ({
  useChatWithHistory: () => ({
    activeExecutions: EMPTY_EXECUTIONS,
    stop: stableStop,
    projection: undefined
  })
}))

vi.mock('@renderer/hooks/useHistoryReplies', () => ({ useHistoryReplies: () => EMPTY_REPLIES }))
vi.mock('@renderer/hooks/useTopicSpeech', () => ({ useTopicSpeech: () => {} }))
vi.mock('@renderer/hooks/useTopicCompletion', () => ({ useTopicCompletion: () => {} }))
vi.mock('@renderer/hooks/useTopicStreamStatus', () => ({
  useTopicStreamStatus: (topicId: string) => {
    const sessionId = topicId.replace(/^agent-session:/, '')
    const isPending = mocks.streamPendingBySession.get(sessionId) ?? false
    return { status: isPending ? 'streaming' : undefined, isPending }
  }
}))

vi.mock('@renderer/components/chat/shell/ConversationShell', () => ({
  default: ({ center, topBar }: { center?: ReactNode; topBar?: ReactNode }) => (
    <div data-testid="conversation-shell">
      {topBar}
      {center}
    </div>
  )
}))

vi.mock('@renderer/components/chat/shell/ConversationStageCenter', () => ({
  default: ({ main, composer }: { main?: ReactNode; composer?: ReactNode }) => (
    <div data-testid="stage-center">
      {main}
      {composer}
    </div>
  )
}))

vi.mock('@renderer/components/chat/shell/ConversationGreeting', () => ({
  ConversationGreeting: ({ title }: { title: string }) => <div data-testid="conversation-greeting">{title}</div>
}))

vi.mock('../components/AgentChatNavbar', () => ({
  AgentChatNavbar: ({ conversationControls }: { conversationControls?: ReactNode }) => (
    <div data-testid="agent-navbar">{conversationControls}</div>
  )
}))

vi.mock('@renderer/components/composer/variants/agent/AgentConversationControls', () => ({
  AgentConversationControls: () => <div data-testid="agent-conversation-controls" />,
  WorkspaceControl: () => <div data-testid="workspace-control" />
}))

vi.mock('../components/AgentRightPane', () => ({
  AgentRightPane: {
    Scope: ({ children }: PropsWithChildren) => <>{children}</>,
    Viewport: () => null,
    BottomViewport: () => null,
    Shortcuts: () => null
  },
  AgentComposerStatusCapsule: ({ sessionId, streaming }: { sessionId: string; streaming: boolean }) => (
    <div data-testid="status-capsule" data-session-id={sessionId} data-streaming={String(streaming)} />
  ),
  useAgentRightPaneActions: () => ({}),
  useOptionalAgentRightPaneActions: () => undefined,
  useOptionalAgentWorkbench: () => undefined
}))

vi.mock('../components/WorkspaceEnvironmentAction', () => ({
  getUserWorkspaceId: (session: AgentSessionEntity) =>
    session.workspace?.type === 'user' ? (session.workspaceId ?? null) : null,
  useWorkspaceEnvironmentBarData: () => ({ workspaceId: null, provisioners: [], environments: [] }),
  WorkspaceEnvironmentComposerBar: ({ session }: { session: AgentSessionEntity }) => (
    <div data-testid="workspace-env-bar" data-session-id={session.id} />
  )
}))

vi.mock('../AgentComposerSlot', () => ({
  default: function MockAgentComposerSlot({
    sessionId,
    isStreaming,
    aboveControls
  }: {
    sessionId: string
    isStreaming: boolean
    aboveControls?: ReactNode
  }) {
    useEffect(() => {
      mocks.composerMounts += 1
      return () => {
        mocks.composerUnmounts += 1
      }
    }, [])
    return (
      <div data-testid="agent-composer-slot" data-session-id={sessionId} data-streaming={String(isStreaming)}>
        {aboveControls}
      </div>
    )
  }
}))

vi.mock('../AgentChatMain', () => ({
  default: function MockAgentChatMain({
    sessionId,
    messages,
    isLoading,
    isMessagesStale,
    onLocalRestoreChecked
  }: {
    sessionId: string
    messages: CherryUIMessage[]
    isLoading: boolean
    isMessagesStale?: boolean
    onLocalRestoreChecked?: (unavailable: boolean) => void
  }) {
    mocks.restoreCallbackBySession.set(sessionId, onLocalRestoreChecked)
    useEffect(() => {
      mocks.messagesMountsBySession.set(sessionId, (mocks.messagesMountsBySession.get(sessionId) ?? 0) + 1)
      return () => {
        mocks.messagesUnmountsBySession.set(sessionId, (mocks.messagesUnmountsBySession.get(sessionId) ?? 0) + 1)
      }
    }, [sessionId])
    return (
      <div
        data-testid="agent-chat-main"
        data-session-id={sessionId}
        data-loading={String(isLoading)}
        data-stale={String(Boolean(isMessagesStale))}>
        {messages.map((m) => m.id).join(',')}
      </div>
    )
  }
}))

function makeMessage(id: string): CherryUIMessage {
  return {
    id,
    role: 'assistant',
    parts: [{ type: 'text', text: id }],
    metadata: { status: 'success', createdAt: '2026-01-01T00:00:00.000Z' }
  }
}

function makeSession(id: string, overrides: Partial<AgentSessionEntity> = {}): AgentSessionEntity {
  return {
    id,
    agentId: 'agent-native',
    groupId: null,
    model: 'provider::model-1',
    name: `Session ${id}`,
    isNameManuallyEdited: false,
    workspaceId: 'ws-sys',
    workspace: { id: 'ws-sys', type: 'system', name: 'System', path: '/tmp/sys' },
    orderKey: 'a0',
    lastActivityAt: '2026-01-01T00:00:00.000Z',
    completedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  } as AgentSessionEntity
}

const nativeAgent = {
  id: 'agent-native',
  name: 'Native Agent',
  type: 'pi-durable',
  model: 'provider::model-1',
  configuration: {}
} as unknown as AgentEntity

const localAcpAgent = {
  id: 'agent-local',
  name: 'Local ACP Agent',
  type: 'local',
  model: null,
  configuration: {},
  localRuntime: {
    providerId: 'custom-provider',
    executableOverride: '/custom/acp',
    enabled: true,
    args: [],
    env: {}
  }
} as unknown as AgentEntity

function makeBootstrap(session: AgentSessionEntity, agent: AgentEntity = nativeAgent): AgentConversationBootstrap {
  return {
    session,
    sessionLoading: false,
    sessionSource: 'query',
    resources: {
      agent,
      agentLoading: false,
      model: { id: 'provider::model-1', name: 'Model 1', providerId: 'provider' } as never,
      modelLoading: false
    }
  }
}

function getMainSlots() {
  return screen.getAllByTestId('agent-chat-main').map((node) => ({
    sessionId: node.getAttribute('data-session-id'),
    text: node.textContent,
    loading: node.getAttribute('data-loading') === 'true',
    stale: node.getAttribute('data-stale') === 'true',
    hidden: node.style.display === 'none'
  }))
}

describe('AgentChat session switching & warm Activity slots', () => {
  beforeEach(() => {
    MockUseCacheUtils.resetMocks()
    mocks.sessionPartsById.clear()
    mocks.streamPendingBySession.clear()
    mocks.dataChangeListeners.clear()
    mocks.dataApiGet.mockReset()
    mocks.composerMounts = 0
    mocks.composerUnmounts = 0
    mocks.messagesMountsBySession.clear()
    mocks.messagesUnmountsBySession.clear()
    mocks.restoreCallbackBySession.clear()
  })

  it('keeps AgentComposer mounted and preserves up to 3 warm session Activity slots with LRU eviction', () => {
    for (const id of ['session-a', 'session-b', 'session-c', 'session-d']) {
      setSessionParts(id, {
        messages: [makeMessage(`msg-${id}`)],
        isLoading: false,
        isStale: false,
        pagesBelongToSession: true,
        hasOlder: false
      })
    }

    const view = render(<AgentChat conversationBootstrap={makeBootstrap(makeSession('session-a'))} />)
    const sessionADomNode = screen.getByTestId('agent-chat-main')
    expect(getMainSlots()).toEqual([
      { sessionId: 'session-a', text: 'msg-session-a', loading: false, stale: false, hidden: false }
    ])
    expect(mocks.composerMounts).toBe(1)

    view.rerender(<AgentChat conversationBootstrap={makeBootstrap(makeSession('session-b'))} />)
    expect(getMainSlots()).toEqual([
      { sessionId: 'session-a', text: 'msg-session-a', loading: false, stale: false, hidden: true },
      { sessionId: 'session-b', text: 'msg-session-b', loading: false, stale: false, hidden: false }
    ])

    // Revisiting session-a promotes it as MRU without remounting or reordering DOM nodes.
    view.rerender(<AgentChat conversationBootstrap={makeBootstrap(makeSession('session-a'))} />)
    expect(getMainSlots()).toEqual([
      { sessionId: 'session-a', text: 'msg-session-a', loading: false, stale: false, hidden: false },
      { sessionId: 'session-b', text: 'msg-session-b', loading: false, stale: false, hidden: true }
    ])
    // React Activity preserves the exact DOM node across hide/show (no teardown/recreation).
    expect(screen.getAllByTestId('agent-chat-main')[0]).toBe(sessionADomNode)
    expect(mocks.composerMounts).toBe(1)
    expect(mocks.composerUnmounts).toBe(0)

    view.rerender(<AgentChat conversationBootstrap={makeBootstrap(makeSession('session-c'))} />)
    // 4th distinct session evicts LRU (session-b) while keeping session-a and session-c warm.
    view.rerender(<AgentChat conversationBootstrap={makeBootstrap(makeSession('session-d'))} />)
    expect(getMainSlots()).toEqual([
      { sessionId: 'session-a', text: 'msg-session-a', loading: false, stale: false, hidden: true },
      { sessionId: 'session-c', text: 'msg-session-c', loading: false, stale: false, hidden: true },
      { sessionId: 'session-d', text: 'msg-session-d', loading: false, stale: false, hidden: false }
    ])
    expect(mocks.composerMounts).toBe(1)
    expect(mocks.composerUnmounts).toBe(0)
  })

  it('isolates empty vs non-empty states and stale SWR frames across switches while keeping warm messages visible', () => {
    const userWorkspace = {
      id: 'ws-user',
      type: 'user' as const,
      name: 'Repo',
      path: '/tmp/repo',
      orderKey: 'a0',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }
    const nonEmptySession = makeSession('session-non-empty', { workspaceId: 'ws-user', workspace: userWorkspace })
    const emptySession = makeSession('session-empty', { workspaceId: 'ws-user', workspace: userWorkspace })

    setSessionParts('session-non-empty', {
      messages: [makeMessage('msg-1')],
      isLoading: false,
      isStale: false,
      pagesBelongToSession: true,
      hasOlder: false
    })
    // Cold session still fetching (`pagesBelongToSession: false`, `isLoading: true`).
    setSessionParts('session-empty', {
      messages: [makeMessage('msg-1')], // simulates stale previous-session array before SWR clears
      isLoading: true,
      isStale: true,
      pagesBelongToSession: false,
      hasOlder: false
    })

    const onSessionWorkspaceChange = vi.fn()
    const view = render(
      <AgentChat
        conversationBootstrap={makeBootstrap(nonEmptySession)}
        onSessionWorkspaceChange={onSessionWorkspaceChange}
      />
    )
    expect(screen.queryByTestId('conversation-greeting')).not.toBeInTheDocument()
    expect(screen.queryByTestId('workspace-env-bar')).not.toBeInTheDocument()

    // Switching to cold session must neither leak old messages nor prematurely flash greeting/workspace bar.
    view.rerender(
      <AgentChat
        conversationBootstrap={makeBootstrap(emptySession)}
        onSessionWorkspaceChange={onSessionWorkspaceChange}
      />
    )
    expect(screen.queryByTestId('conversation-greeting')).not.toBeInTheDocument()
    expect(screen.queryByTestId('workspace-env-bar')).not.toBeInTheDocument()
    expect(getMainSlots().find((s) => s.sessionId === 'session-empty')).toEqual({
      sessionId: 'session-empty',
      text: '',
      loading: true,
      stale: true,
      hidden: false
    })

    // Once settled empty, greeting + workspace bar appear.
    setSessionParts('session-empty', {
      messages: [],
      isLoading: false,
      isStale: false,
      pagesBelongToSession: true,
      hasOlder: false
    })
    view.rerender(
      <AgentChat
        conversationBootstrap={makeBootstrap(emptySession)}
        onSessionWorkspaceChange={onSessionWorkspaceChange}
      />
    )
    expect(screen.getByTestId('conversation-greeting')).toBeInTheDocument()
    expect(screen.getByTestId('workspace-env-bar')).toHaveAttribute('data-session-id', 'session-empty')

    // Revisiting warm non-empty session while SWR temporarily reports `pagesBelongToSession: false`
    // must keep warm messages visible immediately and hide greeting/workspace bar.
    setSessionParts('session-non-empty', {
      messages: [],
      isLoading: true,
      isStale: true,
      pagesBelongToSession: false,
      hasOlder: false
    })
    view.rerender(
      <AgentChat
        conversationBootstrap={makeBootstrap(nonEmptySession)}
        onSessionWorkspaceChange={onSessionWorkspaceChange}
      />
    )
    expect(screen.queryByTestId('conversation-greeting')).not.toBeInTheDocument()
    expect(screen.queryByTestId('workspace-env-bar')).not.toBeInTheDocument()
    expect(getMainSlots().find((s) => s.sessionId === 'session-non-empty')).toEqual({
      sessionId: 'session-non-empty',
      text: 'msg-1',
      loading: false,
      stale: false,
      hidden: false
    })

    // Live background revalidation updates the warm slot once `pagesBelongToSession: true`.
    setSessionParts('session-non-empty', {
      messages: [makeMessage('msg-1'), makeMessage('msg-2')],
      isLoading: false,
      isStale: false,
      pagesBelongToSession: true,
      hasOlder: false
    })
    view.rerender(
      <AgentChat
        conversationBootstrap={makeBootstrap(nonEmptySession)}
        onSessionWorkspaceChange={onSessionWorkspaceChange}
      />
    )
    expect(getMainSlots().find((s) => s.sessionId === 'session-non-empty')?.text).toBe('msg-1,msg-2')
  })

  it('evicts a warm hidden session slot when /agent-sessions emits a membership deletion', async () => {
    setSessionParts('session-a', {
      messages: [makeMessage('msg-a')],
      isLoading: false,
      isStale: false,
      pagesBelongToSession: true,
      hasOlder: false
    })
    setSessionParts('session-b', {
      messages: [makeMessage('msg-b')],
      isLoading: false,
      isStale: false,
      pagesBelongToSession: true,
      hasOlder: false
    })

    const view = render(<AgentChat conversationBootstrap={makeBootstrap(makeSession('session-a'))} />)
    view.rerender(<AgentChat conversationBootstrap={makeBootstrap(makeSession('session-b'))} />)
    expect(getMainSlots()).toHaveLength(2)

    mocks.dataApiGet.mockImplementation(async (path: string) => {
      if (path === '/agent-sessions/session-a') throw DataApiErrorFactory.notFound('Session', 'session-a')
      return makeSession('session-b')
    })

    await act(async () => {
      for (const listener of mocks.dataChangeListeners.get('/agent-sessions') ?? []) {
        listener([{ kind: 'membership' }])
      }
    })

    await waitFor(() => {
      expect(getMainSlots()).toEqual([
        { sessionId: 'session-b', text: 'msg-b', loading: false, stale: false, hidden: false }
      ])
    })
  })

  it('resets localRestoreUnavailable synchronously when switching sessions and ignores hidden slot callbacks', () => {
    const localSession1 = makeSession('local-1', { agentId: localAcpAgent.id })
    const localSession2 = makeSession('local-2', { agentId: localAcpAgent.id })
    setSessionParts('local-1', {
      messages: [makeMessage('l1')],
      isLoading: false,
      isStale: false,
      pagesBelongToSession: true,
      hasOlder: false
    })
    setSessionParts('local-2', {
      messages: [makeMessage('l2')],
      isLoading: false,
      isStale: false,
      pagesBelongToSession: true,
      hasOlder: false
    })

    const onStartNewTaskConversation = vi.fn()
    const props: Partial<ComponentProps<typeof AgentChat>> = { onStartNewTaskConversation }
    const view = render(<AgentChat {...props} conversationBootstrap={makeBootstrap(localSession1, localAcpAgent)} />)

    act(() => mocks.restoreCallbackBySession.get('local-1')?.(true))
    expect(screen.getByText('local_agents.no_resume')).toBeInTheDocument()
    expect(screen.queryByTestId('agent-composer-slot')).not.toBeInTheDocument()

    // Switching to another local session clears localRestoreUnavailable immediately (enters checkingRestore).
    view.rerender(<AgentChat {...props} conversationBootstrap={makeBootstrap(localSession2, localAcpAgent)} />)
    expect(screen.queryByText('local_agents.no_resume')).not.toBeInTheDocument()

    // Confirm local-2 is restorable -> composer appears.
    act(() => mocks.restoreCallbackBySession.get('local-2')?.(false))
    expect(screen.getByTestId('agent-composer-slot')).toHaveAttribute('data-session-id', 'local-2')

    // A late callback from hidden warm slot local-1 must not override active local-2.
    act(() => mocks.restoreCallbackBySession.get('local-1')?.(true))
    expect(screen.getByTestId('agent-composer-slot')).toHaveAttribute('data-session-id', 'local-2')
    expect(screen.queryByText('local_agents.no_resume')).not.toBeInTheDocument()
  })

  it('reflects streaming vs idle state differences immediately on switch without unmounting composer', () => {
    setSessionParts('session-streaming', {
      messages: [makeMessage('s1')],
      isLoading: false,
      isStale: false,
      pagesBelongToSession: true,
      hasOlder: false
    })
    setSessionParts('session-idle', {
      messages: [makeMessage('i1')],
      isLoading: false,
      isStale: false,
      pagesBelongToSession: true,
      hasOlder: false
    })
    mocks.streamPendingBySession.set('session-streaming', true)
    mocks.streamPendingBySession.set('session-idle', false)

    const view = render(<AgentChat conversationBootstrap={makeBootstrap(makeSession('session-streaming'))} />)
    expect(screen.getByTestId('status-capsule')).toHaveAttribute('data-streaming', 'true')
    expect(screen.getByTestId('agent-composer-slot')).toHaveAttribute('data-streaming', 'true')

    view.rerender(<AgentChat conversationBootstrap={makeBootstrap(makeSession('session-idle'))} />)
    expect(screen.getByTestId('status-capsule')).toHaveAttribute('data-streaming', 'false')
    expect(screen.getByTestId('agent-composer-slot')).toHaveAttribute('data-streaming', 'false')
    expect(mocks.composerMounts).toBe(1)
    expect(mocks.composerUnmounts).toBe(0)
  })
})
