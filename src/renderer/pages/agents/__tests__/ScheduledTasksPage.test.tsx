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
  search: { taskId: 'task' } as Record<string, string>,
  activeTasks: { tasks: [] as Array<Record<string, unknown>>, total: 0 },
  selectedTask: undefined as Record<string, unknown> | undefined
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
  useAllTasks: (status?: unknown) => (status === 'active' ? state.activeTasks : { tasks: [] }),
  useTask: () => ({ task: state.selectedTask }),
  useCreateTask: () => ({ createTask: vi.fn() }),
  useSetTaskEnabled: () => ({ setTaskEnabled: vi.fn() }),
  useRunTask: () => ({ runTask: vi.fn() }),
  useUpdateTask: () => ({ updateTask: vi.fn() }),
  useDeleteTask: () => ({ deleteTask: vi.fn() })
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
  Element.prototype.scrollIntoView ??= () => {}
  queryData.set('/agent-task-runs', { items: [], total: 0, page: 1 })
  queryData.set('/agent-task-runs/attention', { unread: [], running: [] })
  queryData.set('/agents', { items: [], total: 0, page: 1 })
  mockUseQuery.mockImplementation((path: string, options?: { enabled?: boolean }) => ({
    data: options?.enabled === false ? undefined : queryData.get(path),
    isLoading: path === '/agent-task-runs' && options?.enabled !== false && !queryData.has(path),
    isRefreshing: false,
    error: undefined,
    refetch: vi.fn().mockResolvedValue(undefined),
    mutate: vi.fn()
  }))
})

afterEach(() => {
  state.active = true
  state.search = { taskId: 'task' }
  state.activeTasks = { tasks: [], total: 0 }
  state.selectedTask = undefined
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
  act(() =>
    screen.getByRole('button', { name: new RegExp(`${i18next.t('scheduledTasks.run.viewConversation')}$`) }).click()
  )
  await waitFor(() =>
    expect(window.api.ipcApi.request).toHaveBeenCalledWith('navigation.focus_or_open_conversation', {
      target: { conversationType: 'agent', conversationId: 'conv' },
      title: 'Inbox check',
      messageId: 'msg'
    })
  )
  queryData.set('/agent-task-runs/:runId/process', {
    steps: [{ kind: 'tool', name: 'web_search', input: '{"query":"AI news"}', failed: false }],
    clearsAt: null
  })
  act(() => screen.getByRole('button', { name: new RegExp(`${i18next.t('scheduledTasks.run.viewProcess')}$`) }).click())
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
  act(() => screen.getByRole('button', { name: new RegExp(`${i18next.t('scheduledTasks.run.viewProcess')}$`) }).click())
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

function selectTask() {
  state.selectedTask = {
    id: 'task',
    agentId: 'agent',
    name: 'Inbox check',
    prompt: 'Check inbox',
    status: 'active',
    trigger: { kind: 'interval', ms: 60_000 },
    workspace: { type: 'system' },
    reuseSession: false,
    reuseSessionId: null,
    timeoutMinutes: 5,
    channelIds: [],
    enabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    nextRun: null,
    lastRun: null,
    recentOutcomes: { completed: 0, failed: 0, missed: 0 }
  }
}

it.each([false, true])('explains a missing linked run (has newer run: %s)', (hasNewer) => {
  selectTask()
  state.search.runId = 'expired'
  const items = hasNewer ? [run({ id: 'newer', result: 'Newer report' })] : []
  queryData.set('/agent-task-runs', { items, total: items.length, page: 1 })
  render(
    <TabIdContext value="task-tab">
      <ScheduledTasksPage />
    </TabIdContext>
  )
  expect(screen.getByText(i18next.t('scheduledTasks.process.unavailable'))).toHaveAttribute('role', 'status')
  expect(screen.queryByText(i18next.t('scheduledTasks.recent.empty'))).not.toBeInTheDocument()
  if (hasNewer) expect(screen.getByText('Newer report')).toBeVisible()
})

it('keeps the ordinary empty state without a linked run', () => {
  selectTask()
  render(
    <TabIdContext value="task-tab">
      <ScheduledTasksPage />
    </TabIdContext>
  )
  expect(screen.getByText(i18next.t('scheduledTasks.recent.empty'))).toBeVisible()
})

it('centers a linked run and scrolls to its removal notice only once across refresh and pagination', () => {
  const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView')
  state.search = { taskId: 'task', runId: 'older-run' }
  selectTask()
  const newer = run({ id: 'newer-run', result: 'Newer report' })
  const older = run({ id: 'older-run', result: 'Older report', startedAt: '2025-01-01T00:00:00Z' })
  const page = () => (
    <TabIdContext value="task-tab">
      <ScheduledTasksPage />
    </TabIdContext>
  )
  queryData.set('/agent-task-runs', { items: [newer, older], total: 80, page: 1 })
  const { rerender } = render(page())
  expect(mockUseQuery).toHaveBeenCalledWith(
    '/agent-task-runs',
    expect.objectContaining({
      query: expect.objectContaining({ taskId: 'task', includeRunId: 'older-run' }),
      enabled: true
    })
  )
  expect(screen.getByText('Older report')).toBeInTheDocument()
  expect(screen.queryByText(i18next.t('scheduledTasks.process.unavailable'))).not.toBeInTheDocument()
  expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' })
  scrollIntoView.mockClear()

  queryData.set('/agent-task-runs', { items: [newer], total: 79, page: 1 })
  rerender(page())
  const notice = screen.getByText(i18next.t('scheduledTasks.process.unavailable'))
  expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
  expect(scrollIntoView.mock.contexts[0]).toBe(notice)

  const refreshed = { items: [run({ id: 'newest-run' }), newer], total: 80, page: 1 }
  queryData.set('/agent-task-runs', refreshed)
  rerender(page())
  queryData.delete('/agent-task-runs')
  act(() => screen.getByRole('button', { name: i18next.t('scheduledTasks.recent.more') }).click())
  expect(screen.getByText(i18next.t('common.loading'))).toBeVisible()
  queryData.set('/agent-task-runs', refreshed)
  rerender(page())
  expect(screen.getByText(i18next.t('scheduledTasks.process.unavailable'))).toBeVisible()
  expect(screen.getByText('Newer report')).toBeVisible()
  expect(scrollIntoView).toHaveBeenCalledTimes(1)
})

it('queries globally earliest upcoming active tasks when active tasks exceed one page', () => {
  state.search = {}
  state.activeTasks = {
    tasks: [
      {
        id: 'later-task',
        agentId: 'agent-1',
        name: 'Later task',
        status: 'active',
        nextRun: '2099-01-02T09:00:00.000Z'
      }
    ],
    total: 51
  }
  queryData.set('/agent-tasks', {
    items: [
      {
        id: 'earliest-page-2',
        agentId: 'agent-2',
        name: 'Earliest page-2 task',
        status: 'active',
        nextRun: '2099-01-01T08:00:00.000Z'
      }
    ],
    total: 51,
    page: 1
  })
  queryData.set('/agents', {
    items: [{ id: 'agent-2', name: 'Helper Agent', configuration: {} }],
    total: 1,
    page: 1
  })
  render(
    <TabIdContext value="task-tab">
      <ScheduledTasksPage />
    </TabIdContext>
  )
  expect(mockUseQuery).toHaveBeenCalledWith(
    '/agent-tasks',
    expect.objectContaining({
      query: { status: 'active', sortBy: 'nextRun', limit: 3 },
      enabled: true
    })
  )
  expect(screen.getByText('Earliest page-2 task')).toBeInTheDocument()
  expect(screen.getByText('Helper Agent')).toBeInTheDocument()
})
