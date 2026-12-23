import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { Activity, type ComponentProps, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { ScheduledRunReportCard } from '@renderer/components/chat/messages/blocks/ScheduledRunReportCard'
import type ConversationShell from '@renderer/components/chat/shell/ConversationShell'
import { CommandProvider } from '@renderer/components/command/CommandProvider'
import type { TaskFormDialogProps } from '@renderer/components/ScheduledTask/TaskFormDialog'
import { dataApiService } from '@renderer/data/DataApiService'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import { useCommandRuntime } from '@renderer/hooks/command'
import type * as TabHooks from '@renderer/hooks/tab'
import { TabIdContext } from '@renderer/hooks/tab/useCurrentTab'
import { WindowFrameContext } from '@renderer/hooks/useWindowFrame'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'

import ScheduledTasksPage from '../ScheduledTasksPage'

vi.unmock('@cherrystudio/ui')

const state = vi.hoisted(() => ({
  active: true,
  tabs: [] as TabHooks.Tab[],
  setActiveTab: vi.fn(),
  openTab: vi.fn(),
  navigate: vi.fn(),
  search: { taskId: 'task' } as Record<string, string>,
  activeTasks: { tasks: [] as Array<Record<string, unknown>>, total: 0 },
  selectedTask: undefined as Record<string, unknown> | undefined
}))
vi.mock('@renderer/hooks/tab', async (importOriginal) => ({
  ...(await importOriginal<typeof TabHooks>()),
  useOptionalTabsContext: () => state,
  useIsActiveTab: () => state.active
}))
vi.mock('@tanstack/react-router', () => ({
  getRouteApi: () => ({ useSearch: () => state.search }),
  useNavigate: () => state.navigate,
  useRouter: () => ({ state: { location: { pathname: '/app/scheduled-tasks' } }, navigate: state.navigate })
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
vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({ useMessageListActions: () => ({}) }))
vi.mock('../AgentConversation', () => ({
  default: ({ sessionId, initialMessageId }: { sessionId: string; initialMessageId?: string }) => (
    <section aria-label="Embedded conversation">
      {sessionId}/{initialMessageId ?? 'latest'}
      <textarea aria-label="Follow-up draft" />
      {initialMessageId && (
        <ScheduledRunReportCard
          message={{
            id: 'original',
            role: 'user',
            topicId: sessionId,
            createdAt: '2026-01-01T00:00:00Z',
            status: 'success'
          }}
          delivery={undefined}
          scheduledRun={{ taskId: 'task', runId: 'older-run', firedAt: '2026-01-01T00:00:00Z' }}
        />
      )}
    </section>
  )
}))
vi.mock('../components/ScheduledTaskSidebar', () => ({ ScheduledTaskGroup: () => null }))
vi.mock('@renderer/components/ScheduledTask/SelectableTaskFormDialog', () => ({
  SelectableTaskFormDialog: ({ open, agentNotice }: TaskFormDialogProps) => (open ? agentNotice : null)
}))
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
  vi.clearAllMocks()
  vi.spyOn(dataApiService, 'get').mockImplementation(async (path) => queryData.get(path) as never)
  vi.mocked(window.api.ipcApi.request)
    .mockReset()
    .mockImplementation(async (route) => ({
      ok: true,
      data: route === 'navigation.focus_existing_conversation' ? false : undefined
    }))
  state.tabs = [{ id: 'task-tab', type: 'route', url: '/app/scheduled-tasks', title: 'Tasks' }]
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
  state.activeTasks = { tasks: [], total: 0 }
  state.selectedTask = undefined
  queryData.clear()
  MockUseDataApiUtils.resetMocks()
  MockDataApiUtils.resetMocks()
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
  renderPage(
    <TabIdContext value="task-tab">
      <ScheduledTasksPage />
    </TabIdContext>
  )

  expect(screen.getByLabelText(i18next.t('scheduledTasks.recent.unread', { count: 2 }))).toHaveTextContent('2')
  // The row names the cause in the interface language; the raw error waits in the process dialog.
  expect(await screen.findByText(i18next.t('error.diagnosis.network'))).toBeInTheDocument()
  expect(screen.queryByText('Model request timed out')).not.toBeInTheDocument()
  const user = userEvent.setup()
  const report = screen.getByRole('button', {
    name: new RegExp(`${i18next.t('scheduledTasks.run.viewConversation')}$`)
  })
  await user.click(report)
  expect(await screen.findByLabelText('Embedded conversation')).toHaveTextContent('conv/msg')
  expect(report).not.toBeVisible()
  expectNoNewTab()
  await user.click(screen.getByRole('button', { name: i18next.t('common.back') }))
  expect(report).toBeVisible()
  expect(screen.queryByLabelText('Embedded conversation')).not.toBeInTheDocument()
  queryData.set('/agent-task-runs/:runId/process', {
    steps: [{ kind: 'tool', name: 'web_search', input: '{"query":"AI news"}', failed: false }],
    clearsAt: null
  })
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: new RegExp(`${i18next.t('scheduledTasks.run.viewProcess')}$`) }))
  const dialog = await screen.findByRole('dialog')
  expect(within(dialog).getByText('web_search {"query":"AI news"}')).toBeInTheDocument()
  expect(within(dialog).getByText('Model request timed out')).toBeInTheDocument()
  expect(mockUseQuery).toHaveBeenCalledWith(
    '/agent-task-runs/:runId/process',
    expect.objectContaining({ params: { runId: 'failed' }, enabled: true })
  )
})

function renderPage(ui: ReactNode) {
  const { Wrapper } = createSWRTestWrapper()
  return render(ui, { wrapper: Wrapper })
}

function expectNoNewTab() {
  expect(state.navigate).not.toHaveBeenCalled()
  expect(state.setActiveTab).not.toHaveBeenCalled()
  expect(state.openTab).not.toHaveBeenCalled()
  expect(window.api.ipcApi.request).not.toHaveBeenCalledWith('navigation.focus_or_open_conversation', expect.anything())
}

function task() {
  return {
    id: 'task',
    agentId: 'agent',
    name: 'Inbox check',
    prompt: 'Check inbox',
    status: 'active',
    trigger: { kind: 'interval', ms: 60_000 },
    workspace: { type: 'system' },
    reuseSession: false,
    reuseSessionId: null,
    reuseRevision: 0,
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

function renderTaskTab() {
  const page = () => (
    <Activity mode={state.active ? 'visible' : 'hidden'}>
      <TabIdContext value="task-tab">
        <ScheduledTasksPage />
      </TabIdContext>
    </Activity>
  )
  const { rerender } = renderPage(page())
  return {
    hide() {
      state.active = false
      rerender(page())
    },
    show() {
      state.active = true
      rerender(page())
    },
    switchAwayAndBack() {
      state.active = false
      rerender(page())
      state.active = true
      rerender(page())
    },
    updateTask(changes: Record<string, unknown>) {
      state.selectedTask = { ...state.selectedTask, ...changes }
      rerender(page())
    },
    navigate(search: Record<string, string>) {
      state.search = search
      rerender(page())
    }
  }
}

async function openBoundSession() {
  const user = userEvent.setup()
  state.selectedTask = {
    ...task(),
    status: 'paused',
    enabled: false,
    reuseSession: true,
    reuseSessionId: 'bound-session'
  }
  const tab = renderTaskTab()
  const open = screen.getByRole('button', { name: i18next.t('scheduledTasks.detail.openConversation') })
  await user.click(open)
  expect(await screen.findByLabelText('Embedded conversation')).toHaveTextContent('bound-session/latest')
  return { tab, open, user }
}

it('opens the bound conversation in place before the first run and returns to the empty history', async () => {
  const { user } = await openBoundSession()
  expectNoNewTab()
  await user.click(screen.getByRole('button', { name: i18next.t('common.back') }))
  expect(await screen.findByText(i18next.t('scheduledTasks.recent.empty'))).toBeVisible()
  expectNoNewTab()
})

it('returns to the paused task immediately after saving New session and stays there across tab switches', async () => {
  const { tab, open } = await openBoundSession()
  const back = { name: i18next.t('common.back') }
  const session = i18next.t('agent.tasks.runMode.conversation.label')
  expect(screen.getByRole('heading', { name: 'Inbox check' })).toBeVisible()
  expect(screen.getByText(session)).toBeVisible()
  expect(screen.getByRole('button', back)).toBeVisible()
  expect(open).not.toBeVisible()

  const expectUnboundDetails = () => {
    expect(screen.queryByLabelText('Embedded conversation')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', back)).not.toBeInTheDocument()
    expect(screen.queryByText(session)).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: i18next.t('scheduledTasks.detail.openConversation') })
    ).not.toBeInTheDocument()
    expect(screen.getByText(i18next.t('scheduledTasks.recent.empty'))).toBeVisible()
  }
  tab.updateTask({ reuseSession: false, reuseSessionId: null })
  expectUnboundDetails()
  tab.switchAwayAndBack()
  expectUnboundDetails()

  tab.updateTask({ reuseSession: true, reuseSessionId: 'bound-session' })
  expect(screen.getByRole('button', { name: i18next.t('scheduledTasks.detail.openConversation') })).toBeVisible()
  expect(screen.queryByLabelText('Embedded conversation')).not.toBeInTheDocument()
})

it.each([false, true])(
  'stays on details after hidden rebinding, observing intermediate data: %s',
  async (observeUnbinding) => {
    const { tab } = await openBoundSession()
    tab.hide()
    if (observeUnbinding) tab.updateTask({ reuseSession: false, reuseSessionId: null, reuseRevision: 1 })
    tab.updateTask({ reuseSession: true, reuseSessionId: 'bound-session', reuseRevision: 2 })
    tab.show()
    expect(screen.queryByLabelText('Embedded conversation')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: i18next.t('scheduledTasks.detail.openConversation') })).toBeVisible()
  }
)

it.each([null, 'other-session'])('closes the old session when the binding changes to %s', async (reuseSessionId) => {
  const { tab } = await openBoundSession()
  tab.updateTask({ reuseSessionId })
  expect(screen.queryByLabelText('Embedded conversation')).not.toBeInTheDocument()
  if (reuseSessionId) {
    expect(screen.getByRole('button', { name: i18next.t('scheduledTasks.detail.openConversation') })).toBeVisible()
  } else {
    expect(screen.getByText(i18next.t('agent.tasks.reuseSession.pending'))).toBeVisible()
  }
})

it('updates the embedded title without losing the draft when the task is renamed', async () => {
  const { tab, user } = await openBoundSession()
  await user.type(screen.getByRole('textbox', { name: 'Follow-up draft' }), 'Keep me')
  tab.hide()
  tab.updateTask({ name: 'Morning check', updatedAt: '2026-12-22T12:00:00.000Z' })
  tab.show()
  expect(screen.getByRole('heading', { name: 'Morning check' })).toBeVisible()
  expect(screen.getByRole('textbox', { name: 'Follow-up draft' })).toHaveValue('Keep me')
})

it('returns to details when navigating to another task', async () => {
  const { tab } = await openBoundSession()
  state.selectedTask = { ...task(), id: 'other', name: 'Other task' }
  tab.navigate({ taskId: 'other' })
  expect(screen.queryByLabelText('Embedded conversation')).not.toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'Other task' })).toBeVisible()
})

it('closes the fallback conversation for a running task when the task is unbound', async () => {
  state.selectedTask = { ...task(), reuseSession: true, reuseSessionId: 'bound-session' }
  queryData.set('/agent-task-runs', {
    items: [run({ id: 'live', status: 'running', durationMs: null })],
    total: 1,
    page: 1
  })
  const tab = renderTaskTab()
  await userEvent
    .setup()
    .click(
      await screen.findByRole('button', { name: new RegExp(`${i18next.t('scheduledTasks.run.viewConversation')}$`) })
    )
  expect(await screen.findByLabelText('Embedded conversation')).toHaveTextContent('bound-session/latest')
  tab.updateTask({ reuseSession: false, reuseSessionId: null })
  expect(screen.queryByLabelText('Embedded conversation')).not.toBeInTheDocument()
  expect(screen.getByRole('heading', { name: i18next.t('scheduledTasks.detail.runs') })).toBeVisible()
})

it('keeps the bound session and unsent draft across repeated tab switches', async () => {
  const { tab, open, user } = await openBoundSession()
  const draft = () => screen.getByRole('textbox', { name: 'Follow-up draft' })
  await user.type(draft(), 'What changed?')

  for (let i = 0; i < 2; i++) {
    tab.switchAwayAndBack()
    expect(screen.getByLabelText('Embedded conversation')).toHaveTextContent('bound-session/latest')
    expect(screen.getByRole('button', { name: i18next.t('common.back') })).toBeVisible()
    expect(draft()).toHaveValue('What changed?')
    expect(open).not.toBeVisible()
  }
  await user.click(screen.getByRole('button', { name: i18next.t('common.back') }))
  expect(open).toBeVisible()
})

it('returns to task details when the route targets a run', async () => {
  const { tab, open } = await openBoundSession()
  tab.navigate({ taskId: 'task', runId: 'another-run' })
  expect(screen.queryByLabelText('Embedded conversation')).not.toBeInTheDocument()
  expect(open).toBeVisible()
})

it('returns to recent runs when the task is removed from the route', async () => {
  const { tab } = await openBoundSession()
  tab.navigate({})
  expect(screen.queryByLabelText('Embedded conversation')).not.toBeInTheDocument()
  expect(screen.getByRole('heading', { name: i18next.t('scheduledTasks.recent.title') })).toBeVisible()
})

async function clickRecentRun(reportMessageId: string | null) {
  const user = userEvent.setup()
  state.search = {}
  queryData.set('/agent-task-runs', {
    items: [run({ id: 'reported', report: 'relayed', reportSessionId: 'conv', reportMessageId })],
    total: 1,
    page: 1
  })
  const tab = renderTaskTab()
  await user.click(
    await screen.findByRole('button', { name: new RegExp(`${i18next.t('scheduledTasks.run.viewConversation')}$`) })
  )
  return tab
}

it.each(['msg', null])(
  'keeps a recent report (message %s) across a tab switch for a New session task',
  async (messageId) => {
    state.activeTasks = { tasks: [task()], total: 1 }
    const tab = await clickRecentRun(messageId)
    const target = `conv/${messageId ?? 'latest'}`
    expect(await screen.findByLabelText('Embedded conversation')).toHaveTextContent(target)
    expect(window.api.ipcApi.request).toHaveBeenCalledWith('navigation.focus_existing_conversation', {
      requestId: expect.any(String),
      target: { conversationType: 'agent', conversationId: 'conv' },
      title: 'Inbox check',
      ...(messageId ? { messageId } : {})
    })
    expectNoNewTab()
    tab.switchAwayAndBack()
    expect(screen.getByLabelText('Embedded conversation')).toHaveTextContent(target)
    expect(screen.getByRole('button', { name: i18next.t('common.back') })).toBeVisible()
  }
)

it('reuses a detached session window from a regular task tab without opening an inline copy', async () => {
  vi.mocked(window.api.ipcApi.request).mockImplementation(async (route) => ({
    ok: true,
    data: route === 'navigation.focus_existing_conversation'
  }))
  await clickRecentRun('msg')
  await waitFor(() =>
    expect(window.api.ipcApi.request).toHaveBeenCalledWith('navigation.focus_existing_conversation', {
      requestId: expect.any(String),
      target: { conversationType: 'agent', conversationId: 'conv' },
      title: 'Inbox check',
      messageId: 'msg'
    })
  )
  expect(screen.queryByLabelText('Embedded conversation')).not.toBeInTheDocument()
  expect(
    screen.getByRole('button', { name: new RegExp(`${i18next.t('scheduledTasks.run.viewConversation')}$`) })
  ).toBeVisible()
  expectNoNewTab()
})

it('keeps the task tab and shows a localized error when detached window discovery times out', async () => {
  const error = new Error('Timed out waiting for conversation owners: agent:conv')
  vi.mocked(window.api.ipcApi.request).mockRejectedValueOnce(error)
  await clickRecentRun('msg')
  await waitFor(() =>
    expect(toast.errorFromException).toHaveBeenCalledWith(error, { title: i18next.t('scheduledTasks.unavailable') })
  )
  expect(toast.error).not.toHaveBeenCalled()
  expect(screen.queryByLabelText('Embedded conversation')).not.toBeInTheDocument()
  expect(
    screen.getByRole('button', { name: new RegExp(`${i18next.t('scheduledTasks.run.viewConversation')}$`) })
  ).toBeVisible()
  expectNoNewTab()
})

function lastFocusRequestId(): string {
  const call = vi
    .mocked(window.api.ipcApi.request)
    .mock.calls.findLast(([route]) => route === 'navigation.focus_existing_conversation')
  const payload = call?.[1] as { requestId?: string } | undefined
  if (!payload?.requestId) throw new Error('Expected focus_existing_conversation requestId')
  return payload.requestId
}

it.each([
  ['unbound', { reuseSession: false, reuseSessionId: null }],
  ['bound to a different session', { reuseSessionId: 'other-session' }],
  ['rebound to the same session', { reuseRevision: 1 }]
] as const)('cancels pending focus when the task is %s', async (_, changes) => {
  const user = userEvent.setup()
  state.selectedTask = { ...task(), reuseSession: true, reuseSessionId: 'bound-session' }
  const lookup = Promise.withResolvers<{ ok: true; data: boolean }>()
  vi.mocked(window.api.ipcApi.request).mockReturnValueOnce(lookup.promise)
  const tab = renderTaskTab()
  await user.click(screen.getByRole('button', { name: i18next.t('scheduledTasks.detail.openConversation') }))
  const requestId = lastFocusRequestId()

  tab.updateTask({ name: 'Renamed task' })
  expect(window.api.ipcApi.request).not.toHaveBeenCalledWith('navigation.cancel_focus_existing_conversation', {
    requestId
  })
  tab.updateTask(changes)
  expect(window.api.ipcApi.request).toHaveBeenCalledWith('navigation.cancel_focus_existing_conversation', { requestId })

  await act(async () => {
    lookup.resolve({ ok: true, data: false })
  })
  expect(screen.queryByLabelText('Embedded conversation')).not.toBeInTheDocument()
})

it('cancels an in-flight detached-window lookup when opening a newer report', async () => {
  const user = userEvent.setup()
  state.search = {}
  queryData.set('/agent-task-runs', {
    items: [
      run({
        id: 'run-a',
        taskName: 'Report A',
        report: 'relayed',
        reportSessionId: 'conv-a',
        reportMessageId: 'msg-a'
      }),
      run({ id: 'run-b', taskName: 'Report B', report: 'relayed', reportSessionId: 'conv-b', reportMessageId: 'msg-b' })
    ],
    total: 2,
    page: 1
  })
  let resolveFirst!: (value: { ok: true; data: boolean }) => void
  vi.mocked(window.api.ipcApi.request).mockImplementation((route, payload: any) => {
    if (route === 'navigation.focus_existing_conversation' && payload?.target?.conversationId === 'conv-a') {
      return new Promise((resolve) => {
        resolveFirst = resolve
      })
    }
    return Promise.resolve({
      ok: true,
      data: route === 'navigation.focus_existing_conversation' ? false : undefined
    })
  })

  renderPage(
    <TabIdContext value="task-tab">
      <ScheduledTasksPage />
    </TabIdContext>
  )

  const reportButtons = await screen.findAllByRole('button', {
    name: new RegExp(`${i18next.t('scheduledTasks.run.viewConversation')}$`)
  })
  await user.click(reportButtons[0])
  const firstRequestId = lastFocusRequestId()

  await user.click(reportButtons[1])
  expect(window.api.ipcApi.request).toHaveBeenCalledWith('navigation.cancel_focus_existing_conversation', {
    requestId: firstRequestId
  })
  expect(await screen.findByLabelText('Embedded conversation')).toHaveTextContent('conv-b/msg-b')

  await act(async () => {
    resolveFirst({ ok: true, data: false })
  })
  expect(screen.getByLabelText('Embedded conversation')).toHaveTextContent('conv-b/msg-b')
})

it('cancels an in-flight detached-window lookup on route change and unmount', async () => {
  const user = userEvent.setup()
  state.search = {}
  queryData.set('/agent-task-runs', {
    items: [
      run({ id: 'run-a', taskName: 'Report A', report: 'relayed', reportSessionId: 'conv-a', reportMessageId: 'msg-a' })
    ],
    total: 1,
    page: 1
  })
  vi.mocked(window.api.ipcApi.request).mockImplementation((route) => {
    if (route === 'navigation.focus_existing_conversation') return new Promise(() => {})
    return Promise.resolve({ ok: true, data: undefined })
  })

  const view = renderPage(
    <TabIdContext value="task-tab">
      <ScheduledTasksPage />
    </TabIdContext>
  )
  await user.click(
    await screen.findByRole('button', { name: new RegExp(`${i18next.t('scheduledTasks.run.viewConversation')}$`) })
  )
  const firstRequestId = lastFocusRequestId()

  state.search = { taskId: 'other-task' }
  view.rerender(
    <TabIdContext value="task-tab">
      <ScheduledTasksPage />
    </TabIdContext>
  )
  expect(window.api.ipcApi.request).toHaveBeenCalledWith('navigation.cancel_focus_existing_conversation', {
    requestId: firstRequestId
  })

  // Start another in-flight request and verify unmount cancels it too.
  state.search = {}
  view.rerender(
    <TabIdContext value="task-tab">
      <ScheduledTasksPage />
    </TabIdContext>
  )
  await user.click(
    await screen.findByRole('button', { name: new RegExp(`${i18next.t('scheduledTasks.run.viewConversation')}$`) })
  )
  const secondRequestId = lastFocusRequestId()

  view.unmount()
  expect(window.api.ipcApi.request).toHaveBeenCalledWith('navigation.cancel_focus_existing_conversation', {
    requestId: secondRequestId
  })
})

it('keeps pinned tasks in place even if the conversation is open elsewhere', async () => {
  state.tabs[0].isPinned = true
  state.tabs.push({ id: 'agent-tab', type: 'route', url: '/app/agents?sessionId=conv', title: 'Inbox check' })
  await clickRecentRun('msg')
  expect(await screen.findByLabelText('Embedded conversation')).toHaveTextContent('conv/msg')
  expectNoNewTab()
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
  const { rerender } = renderPage(page())
  const processPolling = () =>
    mockUseQuery.mock.calls.filter(([path]) => path === '/agent-task-runs/:runId/process').at(-1)?.[1]?.swrOptions
      ?.refreshInterval
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: new RegExp(`${i18next.t('scheduledTasks.run.viewProcess')}$`) }))
  const dialog = await screen.findByRole('dialog')
  expect(processPolling()).toBe(3000)

  queryData.set('/agent-task-runs', runs({ status: 'failed', error: 'Model request timed out' }))
  await act(async () => MockDataApiUtils.emitDataChange([{ endpoint: '/agent-task-runs', kind: 'membership' }]))
  rerender(page())
  expect(await within(dialog).findByText('Model request timed out')).toBeInTheDocument()
  expect(processPolling()).toBe(0)
})

it.each(['window', 'embedded'] as const)('opens Work from %s when there are no agents', async (mode) => {
  const user = userEvent.setup()
  const request = vi.spyOn(ipcApi, 'request').mockResolvedValue(undefined)
  state.search = {}
  renderPage(
    <WindowFrameContext value={{ mode }}>
      <TabIdContext value="task-tab">
        <ScheduledTasksPage />
      </TabIdContext>
    </WindowFrameContext>
  )

  await user.click(screen.getByRole('button', { name: i18next.t('scheduledTasks.add') }))
  await user.click(await screen.findByRole('button', { name: i18next.t('title.work') }))
  if (mode === 'window') {
    expect(request).toHaveBeenCalledWith('navigation.open_route_in_main', { path: '/app/agents' })
    expect(state.navigate).not.toHaveBeenCalled()
  } else {
    expect(state.navigate).toHaveBeenCalledWith({ to: '/app/agents' })
    expect(request).not.toHaveBeenCalledWith('navigation.open_route_in_main', expect.anything())
  }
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
  const view = renderPage(page())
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

it('shows and scrolls to an older run when deep-linking to it on the task page', async () => {
  const scrollIntoView = vi.fn()
  const originalScrollIntoView = Element.prototype.scrollIntoView
  Element.prototype.scrollIntoView = scrollIntoView
  state.search = { taskId: 'task', runId: 'older-run' }
  state.selectedTask = task()
  queryData.set('/agent-task-runs', {
    items: [run({ id: 'older-run', result: 'Older report' })],
    total: 80,
    page: 1
  })
  try {
    renderPage(
      <TabIdContext value="task-tab">
        <ScheduledTasksPage />
      </TabIdContext>
    )
    expect(await screen.findByText('Older report')).toBeInTheDocument()
    expect(dataApiService.get).toHaveBeenCalledWith('/agent-task-runs', {
      query: { taskId: 'task', includeRunId: 'older-run', page: 1, limit: 50 }
    })
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' })
  } finally {
    Element.prototype.scrollIntoView = originalScrollIntoView
  }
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
        trigger: { kind: 'cron', expr: '0 * * * *' },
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
        trigger: { kind: 'cron', expr: '0 * * * *' },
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
  renderPage(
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

it('preserves the history position on Back but re-centers each explicit View run request', async () => {
  const user = userEvent.setup()
  const original = Element.prototype.scrollIntoView
  const scroll = vi.fn()
  Element.prototype.scrollIntoView = scroll
  state.search = { taskId: 'task', runId: 'older-run' }
  state.selectedTask = task()
  queryData.set('/agent-task-runs', {
    items: [
      run({ id: 'older-run', result: 'Original target' }),
      run({ id: 'other', result: 'Another report', report: 'relayed', reportSessionId: 'conv', reportMessageId: 'msg' })
    ],
    total: 2,
    page: 1
  })
  try {
    renderTaskTab()
    const other = await screen.findByText('Another report')
    expect(scroll).toHaveBeenCalledTimes(1)
    const history = screen.getByText('Original target')
    await user.click(other)
    await user.click(await screen.findByRole('button', { name: i18next.t('common.back') }))
    expect(other).toBeVisible()
    expect(scroll).toHaveBeenCalledTimes(1)
    for (let n = 2; n <= 3; n++) {
      await user.click(other)
      await user.click(
        await screen.findByRole('button', { name: i18next.t('agent.session_delivery.scheduled_run.open') })
      )
      expect(state.navigate).toHaveBeenLastCalledWith(
        expect.objectContaining({ search: { taskId: 'task', runId: 'older-run' } })
      )
      expect(scroll).toHaveBeenCalledTimes(n)
      expect(scroll.mock.contexts.at(-1)).toContainElement(history)
    }
  } finally {
    Element.prototype.scrollIntoView = original
  }
})
