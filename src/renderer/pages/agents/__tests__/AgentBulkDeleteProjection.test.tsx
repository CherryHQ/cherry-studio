import type * as TanStackRouter from '@tanstack/react-router'
import { mockDataApiService } from '@test-mocks/renderer/DataApiService'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import i18next from 'i18next'
import { createContext, type ReactNode, use, useCallback, useState } from 'react'
import { expect, it, vi } from 'vitest'

import type * as CherryStudioUI from '@cherrystudio/ui'
import { ResourceViewSourceProvider } from '@renderer/components/ResourceViewSourceProvider'
import { createSWRTestWrapper, installCacheApiMock } from '@renderer/data/hooks/__tests__/testUtils'
import type * as TabHooks from '@renderer/hooks/tab'
import { CloseConversationTabsContext, TabIdContext } from '@renderer/hooks/tab'
import { useAgentSessionParts } from '@renderer/hooks/useAgentSessionParts'
import type * as RecycleBinFeedback from '@renderer/services/recycleBinFeedback'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

import AgentPage from '../AgentPage'
import type { AgentConversationBootstrap } from '../useAgentConversationBootstrap'

const { request, showRecycleBinBatchUndo } = vi.hoisted(() => ({
  request: vi.fn(),
  showRecycleBinBatchUndo: vi.fn<(options: { itemCount: number; onUndo: () => Promise<unknown> }) => void>()
}))

vi.unmock('@data/hooks/useDataApi')
vi.unmock('@data/hooks/useCache')
vi.unmock('@data/CacheService')

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const { MockCherrystudioUI } = await import('@test-mocks/renderer/CherrystudioUI')
  return {
    ...(await importOriginal<typeof CherryStudioUI>()),
    ...MockCherrystudioUI
  }
})

vi.mock('@renderer/ipc', () => ({ ipcApi: { request }, useIpcOn: vi.fn() }))
vi.mock('@renderer/services/recycleBinFeedback', async (importOriginal) => ({
  ...(await importOriginal<typeof RecycleBinFeedback>()),
  showRecycleBinBatchUndo
}))
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof TanStackRouter>()),
  getRouteApi: () => ({ useSearch: () => use(RouteContext).search }),
  useNavigate: () => use(RouteContext).navigate
}))
vi.mock('@renderer/hooks/tab', async (importOriginal) => ({
  ...(await importOriginal<typeof TabHooks>()),
  useTabs: () => tabs
}))
vi.mock('../AgentSidePanel', () => ({
  default: ({
    onOpenHistoryRecords,
    setActiveSessionId
  }: {
    onOpenHistoryRecords?: () => void
    setActiveSessionId?: (sessionId: string | null) => void
  }) => (
    <>
      <button type="button" onClick={onOpenHistoryRecords}>
        Open history
      </button>
      <button type="button" onClick={() => setActiveSessionId?.(b)}>
        Select B from sidebar
      </button>
      <button type="button" onClick={() => setActiveSessionId?.(c)}>
        Select C from sidebar
      </button>
    </>
  )
}))
vi.mock('@renderer/components/chat/resourceList/AgentResourceList', () => ({ AgentResourceList: () => null }))
vi.mock('../components/sessions', () => ({ Sessions: () => null }))
vi.mock('../components/AgentCreateDialog', () => ({ AgentCreateDialog: () => null }))
vi.mock('@renderer/components/resourceCatalog/conversation', () => ({ ConversationResourceView: () => null }))
vi.mock('../components/AgentTabRuntime', () => ({ AgentTabRuntime: () => null }))
vi.mock('@renderer/components/VirtualList', () => ({
  DynamicVirtualList: <T extends { id: string }>({
    children,
    header,
    list,
    role
  }: {
    children: (item: T, index: number) => ReactNode
    header?: ReactNode
    list: T[]
    role?: string
  }) => (
    <div role={role}>
      {header}
      {list.map((item, index) => (
        <div key={item.id}>{children(item, index)}</div>
      ))}
    </div>
  )
}))
vi.mock('../AgentChat', () => ({
  default: function ProjectionReader({
    centerSurface,
    conversationBootstrap,
    pane
  }: {
    centerSurface?: { content: ReactNode }
    conversationBootstrap: AgentConversationBootstrap
    pane: ReactNode
  }) {
    const { session } = conversationBootstrap
    const { messages } = useAgentSessionParts(session?.id ?? '', { enabled: Boolean(session) })
    return (
      <>
        {pane}
        {centerSurface?.content}
        <output aria-label="Bound session">{session?.id}</output>
        <output aria-label="Loaded messages">{messages.map(({ id }) => id).join(', ')}</output>
      </>
    )
  }
}))

const a = 'session-a'
const b = 'session-b'
const c = 'session-c'
const d = 'session-d'
const tabs = {
  tabs: [{ id: 'tab-a', type: 'route', url: '/app/agents?sessionId=session-a' }],
  activeTabId: 'tab-a',
  updateTab: vi.fn()
}

const RouteContext = createContext<{
  search: { sessionId?: string }
  navigate: (options: { search: { sessionId?: string } }) => Promise<void>
}>(null!)

function Tab({ tabId, initialSessionId }: { tabId: string; initialSessionId: string }) {
  const [search, setSearch] = useState<{ sessionId?: string }>({ sessionId: initialSessionId })
  const navigate = useCallback(async ({ search }: { search: { sessionId?: string } }) => {
    const sessionId = search.sessionId ?? (await mockDataApiService.get('/agent-sessions/latest')).session?.id
    setSearch({ sessionId })
  }, [])
  return (
    <section aria-label={tabId}>
      <TabIdContext value={tabId}>
        <RouteContext value={{ search, navigate }}>
          <AgentPage />
        </RouteContext>
      </TabIdContext>
    </section>
  )
}

type RequestRecord = {
  path: string
  kind: 'messages' | 'message-detail' | 'session-detail' | 'latest' | 'list'
  sessionId?: string
  deletedAtCall: boolean
  phase: string
}

function setup({
  neighbor = c,
  order = [a, b, neighbor, neighbor === c ? d : c]
}: { neighbor?: string; order?: readonly string[] } = {}) {
  installCacheApiMock()
  showRecycleBinBatchUndo.mockClear()
  const requests: RequestRecord[] = []
  const deletedSessions = new Set<string>()
  const sessions = order.map((id, index): AgentSessionEntity => {
    const activity = new Date(Date.UTC(2026, 4, 20 - index)).toISOString()
    return {
      id,
      agentId: 'agent-1',
      name: id.toUpperCase(),
      workspaceId: 'workspace-1',
      workspace: {
        id: 'workspace-1',
        name: 'Workspace',
        path: '/workspaces/test',
        type: 'user',
        orderKey: 'a0',
        createdAt: activity,
        updatedAt: activity
      },
      orderKey: `a${index}`,
      lastActivityAt: activity,
      createdAt: activity,
      updatedAt: activity,
      isNameManuallyEdited: true
    }
  })
  const agent = { id: 'agent-1', name: 'Test agent', type: 'claude-code', configuration: {}, orderKey: 'a0' }
  const availableSessions = () => sessions.filter(({ id }) => !deletedSessions.has(id))
  const pending = new Map<string, PromiseWithResolvers<{ deletedIds: string[] }>>()
  let phase = 'initial'
  mockDataApiService.get.mockReset().mockImplementation(async (path) => {
    if (path === '/agents') return { items: [agent] }
    if (path === '/agents/agent-1') return agent
    if (path === '/pins') return []
    const [, sessionId, messages, messageId] = path.split('/').slice(1)
    if (!path.startsWith('/agent-sessions')) throw new Error(`Unexpected test request: ${path}`)
    const deletedAtCall = sessionId !== undefined && deletedSessions.has(sessionId)
    const kind = messageId
      ? 'message-detail'
      : messages
        ? 'messages'
        : sessionId === 'latest'
          ? 'latest'
          : sessionId
            ? 'session-detail'
            : 'list'
    requests.push({ path, kind, sessionId, deletedAtCall, phase })

    if (deletedAtCall) throw DataApiErrorFactory.notFound('Session', sessionId)
    if (kind === 'latest') return { session: availableSessions()[0] }
    if (kind === 'list') return { items: availableSessions() }
    if (kind === 'session-detail') return sessions.find(({ id }) => id === sessionId)
    const message = { id: `message-${sessionId}`, sessionId, role: 'user', status: 'success', data: { parts: [] } }
    return kind === 'messages' ? { items: [message] } : message
  })
  request.mockReset().mockImplementation(async (channel, params) => {
    if (channel === 'ai.agent.session.restore') {
      deletedSessions.delete(params.sessionId)
      return sessions.find(({ id }) => id === params.sessionId)
    }
    if (channel !== 'ai.agent.session.delete') throw new Error(`Unexpected test IPC: ${channel}`)
    const [id] = params.sessionIds
    const deletion = Promise.withResolvers<{ deletedIds: string[] }>()
    pending.set(id, deletion)
    return deletion.promise
  })

  function MountedTabs() {
    const [backgroundOpen, setBackgroundOpen] = useState(true)
    const closeTabs = useCallback((app: string, ids: readonly string[]) => {
      if (app === 'agents' && ids.includes(b)) setBackgroundOpen(false)
    }, [])
    return (
      <CloseConversationTabsContext value={closeTabs}>
        <ResourceViewSourceProvider>
          <Tab tabId="tab-a" initialSessionId={a} />
          {backgroundOpen && <Tab tabId="tab-b" initialSessionId={b} />}
        </ResourceViewSourceProvider>
      </CloseConversationTabsContext>
    )
  }
  const { Wrapper } = createSWRTestWrapper()
  render(<MountedTabs />, { wrapper: Wrapper })

  const foreground = within(screen.getByRole('region', { name: 'tab-a' }))
  const background = within(screen.getByRole('region', { name: 'tab-b' }))
  const rowCheckbox = (name: string) => {
    const row = foreground.getByText(name.toUpperCase()).closest('[role="row"]') as HTMLElement
    return within(row).getByRole('checkbox')
  }
  const notifyMessages = (sessionId: string) =>
    mockDataApiService._emitDataChange([
      { endpoint: '/agent-sessions/:sessionId/messages', routeParams: { sessionId }, kind: 'membership' }
    ])
  const commit = async (id: string, messageNotificationFor: string) => {
    await act(async () => {
      phase = `committed-${id}`
      deletedSessions.add(id)
      mockDataApiService._emitDataChange([
        { endpoint: '/agent-sessions', kind: 'membership', entityIds: [id] },
        { endpoint: '/agent-sessions/:sessionId', entityIds: [id] },
        { endpoint: '/agent-sessions/latest' }
      ])
      notifyMessages(messageNotificationFor)
    })
  }
  const begin = async () => {
    await waitFor(() => {
      expect(foreground.getByLabelText('Loaded messages')).toHaveTextContent(`message-${a}`)
      expect(background.getByLabelText('Loaded messages')).toHaveTextContent(`message-${b}`)
    })
    await import('@renderer/components/history/AgentHistoryRecords')
    await act(async () => fireEvent.click(foreground.getByRole('button', { name: 'Open history' })))
    await foreground.findByText(a.toUpperCase())
    fireEvent.click(rowCheckbox(a))
    fireEvent.click(rowCheckbox(b))
    requests.length = 0
    phase = 'in-flight'
    fireEvent.click(foreground.getByRole('button', { name: `${i18next.t('history.records.bulkArchive')} (2)` }))
    await waitFor(() => expect([...pending.keys()]).toEqual([a, b]))
  }
  const complete = async (id: string, options: { failed?: boolean } = {}) => {
    await act(async () => {
      phase = `settled-${id}`
      if (options.failed) pending.get(id)!.reject(new Error('Session is busy'))
      else pending.get(id)!.resolve({ deletedIds: [id] })
    })
  }
  const projectionReads = (...ids: string[]) =>
    requests.filter(
      ({ kind, sessionId }) => (kind === 'messages' || kind === 'message-detail') && ids.includes(sessionId!)
    )
  const expectSelected = async (id: string) => {
    await waitFor(() => {
      expect(foreground.getByLabelText('Bound session')).toHaveTextContent(id)
      expect(foreground.getByLabelText('Loaded messages')).toHaveTextContent(`message-${id}`)
    })
  }
  return { foreground, rowCheckbox, begin, commit, complete, notifyMessages, projectionReads, expectSelected, requests }
}

it('does not issue message projection GETs for deleted sessions across mounted tabs during bulk delete', async () => {
  const view = setup()
  await view.begin()
  await view.commit(a, b)
  await view.commit(b, b)
  await view.complete(a)
  await view.complete(b)

  const detailReads = view.requests.filter(({ kind, deletedAtCall }) => kind === 'session-detail' && deletedAtCall)
  console.info('Deleted session detail GETs', detailReads.length)
  expect(view.projectionReads(a, b)).toEqual([])
  await view.expectSelected(c)
  expect(view.projectionReads(c).some(({ kind }) => kind === 'messages')).toBe(true)
  expect(screen.queryByRole('region', { name: 'tab-b' })).not.toBeInTheDocument()
})

it('restores message reads and keeps selection for failed items on partial bulk delete', async () => {
  const view = setup()
  await view.begin()
  await view.commit(a, a)
  await view.complete(a)
  await view.complete(b, { failed: true })

  expect(view.projectionReads(a)).toEqual([])
  await view.expectSelected(b)
  expect(view.rowCheckbox(b)).toHaveAttribute('aria-checked', 'true')
  await act(async () => view.notifyMessages(b))
  expect(view.projectionReads(b).some(({ phase }) => phase === 'settled-session-b')).toBe(true)
  expect(showRecycleBinBatchUndo).toHaveBeenCalledExactlyOnceWith({ itemCount: 1, onUndo: expect.any(Function) })
  await act(async () => {
    await showRecycleBinBatchUndo.mock.calls[0][0].onUndo()
  })
  expect(request.mock.calls.filter(([channel]) => channel === 'ai.agent.session.restore')).toEqual([
    ['ai.agent.session.restore', { sessionId: a }]
  ])
})

it('keeps a surviving session selected from the sidebar after closing History mid-batch without overwriting it on settle', async () => {
  const view = setup({ neighbor: d })
  await view.begin()
  fireEvent.click(view.foreground.getByRole('button', { name: i18next.t('common.back') }))
  await waitFor(() => expect(view.foreground.queryByTestId('history-records-view')).not.toBeInTheDocument())
  fireEvent.click(view.foreground.getByRole('button', { name: 'Select C from sidebar' }))
  await view.expectSelected(c)
  await view.commit(a, b)
  await view.commit(b, b)
  await view.complete(a)
  await view.complete(b)

  await waitFor(() => expect(showRecycleBinBatchUndo).toHaveBeenCalledOnce())
  expect(view.foreground.getByLabelText('Bound session')).toHaveTextContent(c)
  expect(view.foreground.getByLabelText('Loaded messages')).toHaveTextContent(`message-${c}`)
  expect(view.projectionReads(a, b)).toEqual([])
  expect(view.projectionReads(c).length).toBeGreaterThan(0)
  expect(view.projectionReads(d)).toEqual([])
})

it('keeps a failed bulk-delete session selected from the sidebar after closing History mid-batch and restores its messages on settle', async () => {
  const view = setup({ order: [a, d, b, c] })
  await view.begin()
  fireEvent.click(view.foreground.getByRole('button', { name: i18next.t('common.back') }))
  await waitFor(() => expect(view.foreground.queryByTestId('history-records-view')).not.toBeInTheDocument())
  fireEvent.click(view.foreground.getByRole('button', { name: 'Select B from sidebar' }))
  expect(view.projectionReads(a, b)).toEqual([])

  await view.commit(a, a)
  await view.complete(a)
  await view.complete(b, { failed: true })

  await waitFor(() =>
    expect(showRecycleBinBatchUndo).toHaveBeenCalledExactlyOnceWith({ itemCount: 1, onUndo: expect.any(Function) })
  )
  await view.expectSelected(b)
  expect(view.projectionReads(a)).toEqual([])
  expect(view.projectionReads(d)).toEqual([])
  await act(async () => view.notifyMessages(b))
  await waitFor(() => expect(view.projectionReads(b).some(({ phase }) => phase === 'settled-session-b')).toBe(true))
})

it('advances to the surviving neighbor when a session selected from the sidebar after closing History is also archived by the same batch', async () => {
  const view = setup({ order: [a, d, b, c] })
  await view.begin()
  fireEvent.click(view.foreground.getByRole('button', { name: i18next.t('common.back') }))
  await waitFor(() => expect(view.foreground.queryByTestId('history-records-view')).not.toBeInTheDocument())
  fireEvent.click(view.foreground.getByRole('button', { name: 'Select B from sidebar' }))

  await view.commit(a, b)
  await view.commit(b, b)
  await view.complete(a)
  await view.complete(b)

  await waitFor(() => expect(showRecycleBinBatchUndo).toHaveBeenCalledOnce())
  await view.expectSelected(d)
  expect(view.projectionReads(a, b)).toEqual([])
})
