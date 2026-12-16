import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import i18next from 'i18next'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type ConversationShell from '@renderer/components/chat/shell/ConversationShell'
import { CommandProvider } from '@renderer/components/command/CommandProvider'
import { useCommandRuntime } from '@renderer/hooks/command'
import type * as TabHooks from '@renderer/hooks/tab'
import { TabIdContext } from '@renderer/hooks/tab/useCurrentTab'
import { WindowFrameContext } from '@renderer/hooks/useWindowFrame'

import ScheduledTasksPage from '../ScheduledTasksPage'

vi.unmock('@cherrystudio/ui')

const state = vi.hoisted(() => ({
  active: true,
  navigate: vi.fn(),
  search: { taskId: 'task' } as Record<string, string>
}))
vi.mock('@renderer/hooks/tab', async (importOriginal) => ({
  ...(await importOriginal<typeof TabHooks>()),
  useIsActiveTab: () => state.active
}))
vi.mock('@tanstack/react-router', () => ({
  getRouteApi: () => ({ useSearch: () => state.search }),
  useNavigate: () => state.navigate
}))
vi.mock('@renderer/hooks/agent/useTasks', () => ({
  TASKS_PAGE_LIMIT: 50,
  useAllTasks: () => ({ tasks: [] }),
  useTask: () => ({ task: undefined }),
  useCreateTask: () => ({ createTask: vi.fn() })
}))
vi.mock('../components/ScheduledTaskSidebar', () => ({ ScheduledTaskGroup: () => null }))
vi.mock('@renderer/components/chat/shell/ConversationShell', () => ({
  default: ({ pane, paneOpen, topBar, center }: ComponentProps<typeof ConversationShell>) => (
    <>
      <nav aria-label="pane" aria-expanded={paneOpen}>
        {pane}
      </nav>
      <header>{topBar}</header>
      <main>{center}</main>
    </>
  )
}))

const run = (values: Record<string, unknown>) =>
  ({
    scheduleId: 'task',
    taskName: 'Inbox check',
    agentId: 'agent',
    startedAt: new Date().toISOString(),
    durationMs: 30_000,
    status: 'completed',
    trigger: 'schedule',
    reasonCode: null,
    missedCount: null,
    result: null,
    error: null,
    report: 'none',
    reportSessionId: null,
    reportMessageId: null,
    sessionId: null,
    unread: false,
    ...values
  }) as never

// Query results by path; a disabled query returns no data.
const queryData = new Map<string, unknown>()
beforeEach(() => {
  queryData.set('/agent-task-runs', { items: [], total: 0, page: 1 })
  queryData.set('/agent-task-runs/attention', { unread: [], running: [] })
  queryData.set('/agents', { items: [], total: 0, page: 1 })
  mockUseQuery.mockImplementation((path: string, options?: { enabled?: boolean }) => ({
    data: options?.enabled === false ? undefined : queryData.get(path),
    isLoading: false,
    isRefreshing: false,
    error: undefined,
    refetch: vi.fn().mockResolvedValue(undefined),
    mutate: vi.fn()
  }))
})

afterEach(() => {
  state.active = true
  state.search = { taskId: 'task' }
  state.navigate.mockReset()
  queryData.clear()
  MockUseDataApiUtils.resetMocks()
  vi.restoreAllMocks()
})

// The recent runs view routes each run to where its result is: the report message, or the retained run process.
it('opens a report at its message and a failed run at its retained process', async () => {
  state.search = {}
  queryData.set('/agent-task-runs', {
    items: [
      run({ id: 'reported', report: 'relayed', reportSessionId: 'conv', reportMessageId: 'msg', unread: true }),
      run({ id: 'failed', status: 'failed', error: 'Model request timed out', sessionId: 'run-session' })
    ],
    total: 2,
    page: 1
  })
  queryData.set('/agent-task-runs/attention', { unread: [{ taskId: 'task', count: 2 }], running: [] })
  render(
    <TabIdContext value="task-tab">
      <ScheduledTasksPage />
    </TabIdContext>
  )

  expect(screen.getByLabelText(i18next.t('scheduledTasks.recent.unread', { count: 2 }))).toHaveTextContent('2')
  expect(screen.getByText('Model request timed out')).toBeInTheDocument()
  act(() => screen.getByRole('button', { name: i18next.t('scheduledTasks.run.viewConversation') }).click())
  await waitFor(() =>
    expect(window.api.ipcApi.request).toHaveBeenCalledWith('navigation.focus_or_open_conversation', {
      target: { conversationType: 'agent', conversationId: 'conv' },
      title: 'Inbox check',
      messageId: 'msg'
    })
  )
  queryData.set('/agent-task-runs/:runId/process', {
    contextSource: null,
    contextReason: null,
    steps: [{ kind: 'tool', name: 'web_search', input: '{"query":"AI news"}', failed: false }]
  })
  act(() => screen.getByRole('button', { name: i18next.t('scheduledTasks.run.viewProcess') }).click())
  const dialog = await screen.findByRole('dialog')
  expect(within(dialog).getByText('web_search {"query":"AI news"}')).toBeInTheDocument()
  expect(within(dialog).getByText('Model request timed out')).toBeInTheDocument()
  expect(mockUseQuery).toHaveBeenCalledWith(
    '/agent-task-runs/:runId/process',
    expect.objectContaining({ params: { runId: 'failed' }, enabled: true })
  )
})

// Catches the dialog keeping the clicked copy: a run that fails while open never shows its error or stops polling.
it('follows a running run in its process dialog until it settles', async () => {
  state.search = {}
  const runs = (values: Record<string, unknown>) => ({
    items: [run({ id: 'live', sessionId: 'run-session', ...values })],
    total: 1,
    page: 1
  })
  queryData.set('/agent-task-runs', runs({ status: 'running', durationMs: null }))
  queryData.set('/agent-task-runs/:runId/process', { contextSource: null, contextReason: null, steps: [] })
  // A new element each time, so a rerender reads the changed query data.
  const page = () => (
    <TabIdContext value="task-tab">
      <ScheduledTasksPage />
    </TabIdContext>
  )
  const { rerender } = render(page())
  const processPolling = () =>
    mockUseQuery.mock.calls.filter(([path]) => path === '/agent-task-runs/:runId/process').at(-1)?.[1]?.swrOptions
      ?.refreshInterval
  act(() => screen.getByRole('button', { name: i18next.t('scheduledTasks.run.viewProcess') }).click())
  const dialog = await screen.findByRole('dialog')
  expect(processPolling()).toBe(3000)

  queryData.set('/agent-task-runs', runs({ status: 'failed', error: 'Model request timed out' }))
  rerender(page())
  expect(within(dialog).getByText('Model request timed out')).toBeInTheDocument()
  expect(processPolling()).toBe(0)
})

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
  const pane = () => screen.getByRole('navigation', { name: 'pane' })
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
