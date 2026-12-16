import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { act, render, screen, waitFor } from '@testing-library/react'
import i18next from 'i18next'
import type { ComponentProps } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import { CommandProvider } from '@renderer/components/command/CommandProvider'
import { useCommandRuntime } from '@renderer/hooks/command'
import type * as TabHooks from '@renderer/hooks/tab'
import { TabIdContext } from '@renderer/hooks/tab/useCurrentTab'
import { clearConversationLocate, requestConversationLocate } from '@renderer/hooks/useConversationLocateRequest'
import { WindowFrameContext } from '@renderer/hooks/useWindowFrame'
import { ipcApi } from '@renderer/ipc'
import type { McpEventSubscriptionSummary } from '@shared/types/mcpEvents'

import type AgentChat from '../AgentChat'
import ScheduledTasksPage from '../ScheduledTasksPage'

vi.unmock('@cherrystudio/ui')

const state = vi.hoisted(() => ({
  active: true,
  navigate: vi.fn(),
  visible: true,
  taskId: 'task' as string | undefined,
  notificationId: undefined as string | undefined,
  runStatus: 'failed' as 'failed' | 'completed'
}))
vi.mock('@renderer/hooks/tab', async (importOriginal) => ({
  ...(await importOriginal<typeof TabHooks>()),
  useIsActiveTab: () => state.active
}))
vi.mock('@tanstack/react-router', () => ({
  getRouteApi: () => ({ useSearch: () => ({ taskId: state.taskId, notificationId: state.notificationId }) }),
  useNavigate: () => state.navigate
}))
vi.mock('@renderer/hooks/agent/useTasks', () => ({
  TASKS_PAGE_LIMIT: 50,
  useAllTasks: () => ({ tasks: [] }),
  useTask: () => ({
    task: { id: 'task', runSummary: { status: state.runStatus, finishedAt: '2026-11-11T14:31:00Z' } }
  }),
  useCreateTask: () => ({ createTask: vi.fn() })
}))
vi.mock('@renderer/hooks/agent/useTaskConversation', () => ({
  useTaskConversation: () => ({
    session: state.visible ? { id: 'session' } : null,
    result: { session: { id: 'session' }, logs: [] }
  })
}))
vi.mock('../useAgentConversationBootstrap', () => ({ useAgentConversationBootstrap: (value: unknown) => value }))
vi.mock('../components/ScheduledTaskSidebar', () => ({ ScheduledTaskGroup: () => null }))
vi.mock('../AgentChat', () => ({
  default: ({
    locateMessageId,
    locateToEnd,
    onLocateMessageHandled,
    pane,
    paneOpen,
    conversationToolbar,
    onStartNewTaskConversation,
    centerSurface
  }: ComponentProps<typeof AgentChat>) => (
    <>
      <header>{conversationToolbar}</header>
      <aside>{pane}</aside>
      <main>{centerSurface?.content}</main>
      <button type="button" onClick={() => onStartNewTaskConversation?.('task-agent')}>
        New conversation
      </button>
      <button type="button" aria-expanded={paneOpen} onClick={onLocateMessageHandled}>
        {locateMessageId ?? (locateToEnd ? 'latest' : 'no request')}
      </button>
    </>
  )
}))

afterEach(() => {
  clearConversationLocate('task-tab')
  state.visible = true
  state.active = true
  state.taskId = 'task'
  state.notificationId = undefined
  state.runStatus = 'failed'
  state.navigate.mockReset()
  MockUseDataApiUtils.resetMocks()
  vi.restoreAllMocks()
})

it('opens the newly created conversation by ID instead of routing to the existing conversations', async () => {
  MockUseDataApiUtils.mockMutationSuccess('POST', '/agent-sessions', { id: 'created-session' } as never)
  render(
    <TabIdContext value="task-tab">
      <ScheduledTasksPage />
    </TabIdContext>
  )

  act(() => screen.getByRole('button', { name: 'New conversation' }).click())
  await waitFor(() =>
    expect(state.navigate).toHaveBeenCalledWith({ to: '/app/agents', search: { sessionId: 'created-session' } })
  )
})

it.each(['message', null])('delivers navigation %s only when the task conversation is visible', (messageId) => {
  state.visible = false
  requestConversationLocate('task-tab', 'session', messageId)
  const page = (
    <TabIdContext value="task-tab">
      <ScheduledTasksPage />
    </TabIdContext>
  )
  const view = render(page)
  expect(screen.getByRole('button', { name: 'no request' })).toBeInTheDocument()

  state.visible = true
  view.rerender(
    <TabIdContext value="task-tab">
      <ScheduledTasksPage />
    </TabIdContext>
  )
  const request = screen.getByRole('button', { name: messageId ?? 'latest' })
  act(() => request.click())
  expect(screen.getByRole('button', { name: 'no request' })).toBeInTheDocument()
})

it.each([
  { taskId: 'task', notificationId: 'notice', runStatus: 'failed' as const, visible: true },
  { taskId: 'another-task', notificationId: 'notice', runStatus: 'failed' as const, visible: false },
  { taskId: 'task', notificationId: 'stale-notice', runStatus: 'failed' as const, visible: false },
  { taskId: 'task', notificationId: 'notice', runStatus: 'completed' as const, visible: false }
])(
  'reveals the matching error from the failed run summary on keyboard focus: %j',
  async ({ taskId, notificationId, runStatus, visible }) => {
    state.notificationId = 'notice'
    state.runStatus = runStatus
    MockUseDataApiUtils.mockQueryResult('/notifications/:id', {
      data: {
        id: notificationId,
        target: { kind: 'scheduled-task', taskId, result: { errorSummary: 'Execution failed' } }
      } as never
    })
    const query = mockUseQuery.getMockImplementation()!
    mockUseQuery.mockImplementation((path, options) => ({
      ...query(path, options),
      ...(path === '/agents' ? { data: undefined } : {})
    }))
    render(
      <TabIdContext value="task-tab">
        <ScheduledTasksPage />
      </TabIdContext>
    )
    expect(screen.queryByText('Execution failed')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    const label = i18next
      .t(runStatus === 'failed' ? 'agent.tasks.runSummary.failed' : 'agent.tasks.runSummary.completed', { time: '' })
      .trim()
    const summary = screen.getByText((text) => text.startsWith(label)).parentElement!
    if (visible) {
      act(() => summary.focus())
      expect(await screen.findByRole('tooltip')).toHaveTextContent('Execution failed')
    } else {
      expect(summary).not.toHaveAttribute('tabindex')
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    }
  }
)

function ToggleCommand() {
  const runtime = useCommandRuntime()
  return (
    <button type="button" onClick={() => runtime.execute('app.sidebar.toggle')}>
      toggle sidebar
    </button>
  )
}

it('toggles the task sidebar through the command only while its tab is active', () => {
  const page = () => (
    <CommandProvider>
      <WindowFrameContext value={{ mode: 'window' }}>
        <TabIdContext value="task-tab">
          <ScheduledTasksPage />
        </TabIdContext>
      </WindowFrameContext>
      <ToggleCommand />
    </CommandProvider>
  )
  const view = render(page())
  const pane = () => screen.getByRole('button', { name: 'no request' })
  expect(pane()).toHaveAttribute('aria-expanded', 'false')
  act(() => screen.getByRole('button', { name: 'toggle sidebar' }).click())
  expect(pane()).toHaveAttribute('aria-expanded', 'true')
  state.active = false
  view.rerender(page())
  act(() => screen.getByRole('button', { name: 'toggle sidebar' }).click())
  expect(pane()).toHaveAttribute('aria-expanded', 'true')
  state.active = true
  view.rerender(page())
  act(() => screen.getByRole('button', { name: 'toggle sidebar' }).click())
  expect(pane()).toHaveAttribute('aria-expanded', 'false')
})

it('selects an MCP event trigger from the sidebar and renders its detail view', async () => {
  state.taskId = undefined
  state.visible = false
  const now = Date.now()
  const sub: McpEventSubscriptionSummary = {
    id: 'sub-ui-1',
    scope: 'agent',
    agentId: 'agent-1',
    sessionId: 'sess-99',
    serverId: 'cherry-events',
    serverName: 'Cherry Studio Events',
    eventName: 'workspace.file_changed',
    deliveryMode: 'push',
    lifecycle: 'persistent',
    expiresAt: null,
    debounceMs: 3000,
    instruction: 'Summarize workspace changes and notify me.',
    reuseSession: false,
    permissionProfile: 'readonly_notify',
    consecutiveAutoFires: 3,
    status: 'active',
    lastError: null,
    lastFiredAt: now,
    createdAt: now,
    updatedAt: now
  }
  const defaultQueryImpl = mockUseQuery.getMockImplementation()
  try {
    mockUseQuery.mockImplementation((path: any, opts?: any) => {
      if (path === '/mcp-event-subscriptions') {
        return {
          data: [sub],
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn().mockResolvedValue([sub]),
          mutate: vi.fn()
        }
      }
      return defaultQueryImpl ? defaultQueryImpl(path, opts) : ({ data: undefined, isLoading: false } as any)
    })
    vi.spyOn(ipcApi, 'request').mockResolvedValue(null)
    vi.spyOn(ipcApi, 'on').mockImplementation(() => () => {})

    render(
      <TabIdContext value="task-tab">
        <ScheduledTasksPage />
      </TabIdContext>
    )

    const rowBtn = await screen.findByRole('button', { name: /Cherry Studio Events · workspace\.file_changed/ })
    act(() => rowBtn.click())

    const detail = await screen.findByTestId('mcp-event-trigger-detail-sub-ui-1')
    expect(detail).toBeInTheDocument()
    expect(detail).toHaveTextContent('Summarize workspace changes and notify me.')
    expect(detail).toHaveTextContent('3 / 15')
  } finally {
    if (defaultQueryImpl) mockUseQuery.mockImplementation(defaultQueryImpl)
  }
})
