import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import type { ComponentProps } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import type ConversationShell from '@renderer/components/chat/shell/ConversationShell'
import { dataApiService } from '@renderer/data/DataApiService'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import type {
  AgentTaskRunListItem,
  AgentTaskRunProcess,
  ScheduledTaskDetail,
  ScheduledTaskListItem
} from '@shared/data/api/schemas/agents'

import ScheduledTasksPage from '../ScheduledTasksPage'

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')
vi.mock('@renderer/components/chat/shell/ConversationShell', () => ({
  default: ({ pane, topBar, center }: ComponentProps<typeof ConversationShell>) => (
    <>
      <nav aria-label="pane">{pane}</nav>
      <header>{topBar}</header>
      <main>{center}</main>
    </>
  )
}))

const i18n = createInstance()
beforeAll(async () => {
  HTMLElement.prototype.hasPointerCapture ??= () => false
  HTMLElement.prototype.setPointerCapture ??= () => {}
  HTMLElement.prototype.releasePointerCapture ??= () => {}
  HTMLElement.prototype.scrollIntoView ??= () => {}
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})
afterEach(() => vi.restoreAllMocks())

const statuses = ['active', 'paused', 'completed', 'missed'] as const
function task(status: ScheduledTaskListItem['status'], index = 0): ScheduledTaskDetail {
  return {
    id: `${status}-${index}`,
    agentId: `${status}-owner-${index}`,
    name: `${status} task ${index}`,
    prompt: 'Report',
    trigger: { kind: 'once', at: 1 },
    timeoutMinutes: 5,
    workspace: { type: 'system' },
    reuseSession: false,
    reuseSessionId: null,
    enabled: status === 'active',
    status,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    runSummary: null,
    recentOutcomes: { completed: 0, failed: 0, missed: 0 }
  }
}

function run(id: string, values: Partial<AgentTaskRunListItem>): AgentTaskRunListItem {
  return {
    id,
    scheduleId: 'completed-0',
    taskName: 'completed task 0',
    agentId: 'completed-owner-0',
    sessionId: null,
    startedAt: '2026-01-02T00:00:00Z',
    durationMs: 1000,
    status: 'completed',
    trigger: 'schedule',
    reasonCode: null,
    missedCount: null,
    result: null,
    error: null,
    report: 'none',
    reportSessionId: null,
    reportMessageId: null,
    unread: false,
    ...values
  }
}

async function openPage({
  withHistory = true,
  tasksPerStatus = 2,
  taskReadFails = false,
  running = [],
  unread = [],
  readProcess,
  recentOutcomes
}: {
  withHistory?: boolean
  tasksPerStatus?: number
  taskReadFails?: boolean
  running?: string[]
  unread?: string[]
  readProcess?: () => AgentTaskRunProcess
  recentOutcomes?: ScheduledTaskDetail['recentOutcomes']
} = {}) {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  HTMLElement.prototype.scrollIntoView = () => {}
  const tasks = Array.from({ length: tasksPerStatus }, (_, index) =>
    statuses.map((status) => task(status, index))
  ).flat()
  // Runs whose conversations are gone keep only their stored text.
  const runs = [
    run('recent', { result: 'recent stored result' }),
    run('older', {
      startedAt: '2026-01-01T00:00:00Z',
      status: 'failed',
      error: 'failure sentinel\n<script>plain text</script>'
    })
  ]
  if (readProcess) runs.unshift(run('live', { status: 'running', sessionId: 'background', durationMs: null }))
  vi.spyOn(dataApiService, 'get').mockImplementation(async (path, options) => {
    if (path === '/agent-task-runs/live/process' && readProcess) return readProcess() as never
    const query = options?.query as
      | { status?: string | string[]; page?: number; limit?: number; ids?: string[]; taskId?: string }
      | undefined
    if (path === '/agent-tasks') {
      const items = tasks.filter((item) =>
        Array.isArray(query?.status) ? query.status.includes(item.status) : item.status === query?.status
      )
      const page = query?.page ?? 1
      return { items: items.slice((page - 1) * 50, page * 50), total: items.length, page, limit: 50 } as never
    }
    if (path.startsWith('/agent-tasks/')) {
      if (taskReadFails) throw new Error('transport timeout')
      const found = tasks.find((item) => path.endsWith('/' + item.id))
      return (found && recentOutcomes ? { ...found, recentOutcomes } : found) as never
    }
    if (path === '/agents')
      return { items: query?.ids?.slice(0, query.limit).map((id) => ({ id, name: `Owner ${id}` })) ?? [] } as never
    if (path === '/agent-task-runs') {
      const items = withHistory ? runs.filter((item) => !query?.taskId || item.scheduleId === query.taskId) : []
      return { items, total: items.length, page: 1 } as never
    }
    if (path === '/agent-task-runs/attention')
      return {
        unread: unread.map((taskId) => ({ taskId, count: 1 })),
        running: running.map((taskId) => ({ taskId }))
      } as never
    throw new Error(`Unexpected read: ${path}`)
  })
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/app/scheduled-tasks',
    component: ScheduledTasksPage,
    validateSearch: (search: Record<string, unknown>) => ({
      taskId: search.taskId as string | undefined,
      runId: search.runId as string | undefined
    })
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ['/app/scheduled-tasks'] })
  })
  await router.load()
  const { Wrapper } = createSWRTestWrapper()
  render(
    <I18nextProvider i18n={i18n}>
      <Wrapper>
        <RouterProvider router={router} />
      </Wrapper>
    </I18nextProvider>
  )
  return { router, tasks }
}

it('combines paused and missed tasks into one paginated group while keeping other pages independent', async () => {
  const user = userEvent.setup()
  await openPage({ tasksPerStatus: 51 })
  const completed = await screen.findByRole('region', { name: 'Completed' })
  const paused = await screen.findByRole('region', { name: 'Paused' })
  await within(completed).findByRole('button', { name: /completed task 49 Owner completed-owner-49/ })
  expect(screen.queryByRole('region', { name: 'Missed' })).not.toBeInTheDocument()
  expect(within(completed).getByRole('button', { name: 'Completed 51' })).toBeVisible()
  expect(within(paused).getByRole('button', { name: 'Paused 102' })).toBeVisible()
  expect(within(paused).getByRole('button', { name: /paused task 24 Owner paused-owner-24/ })).toBeVisible()
  expect(within(paused).getByRole('button', { name: /missed task 24 Owner missed-owner-24/ })).toHaveTextContent(
    'Missed scheduled time'
  )
  await user.click(within(completed).getByRole('button', { name: 'Next' }))
  await within(completed).findByRole('button', { name: /completed task 50 Owner completed-owner-50/ })
  expect(within(paused).getByText('1 / 3')).toBeVisible()
  await user.click(within(paused).getByRole('button', { name: 'Next' }))
  await within(paused).findByRole('button', { name: /missed task 49 Owner missed-owner-49/ })
  await user.click(within(paused).getByRole('button', { name: 'Next' }))
  await within(paused).findByRole('button', { name: /missed task 50 Owner missed-owner-50/ })
  expect(within(completed).getByText('2 / 2')).toBeVisible()
})

it('marks a task row with its run in progress or its unread report', async () => {
  await openPage({ running: ['active-1'], unread: ['paused-0'] })
  const active = await screen.findByRole('region', { name: 'Active' })
  const paused = await screen.findByRole('region', { name: 'Paused' })
  expect(await within(active).findAllByRole('img', { name: en['agent.tasks.runSummary.running'] })).toHaveLength(1)
  expect(within(active).queryByRole('img', { name: en['scheduledTasks.run.unread'] })).not.toBeInTheDocument()
  expect(within(paused).getAllByRole('img', { name: en['scheduledTasks.run.unread'] })).toHaveLength(1)
})

it('keeps a task selected when a state change moves it to another group', async () => {
  const user = userEvent.setup()
  const { router, tasks } = await openPage()
  const completed = await screen.findByRole('region', { name: 'Completed' })
  await user.click(await within(completed).findByRole('button', { name: /completed task 0 / }))
  await within(screen.getByRole('main')).findByText('recent stored result')
  tasks.find((item) => item.id === 'completed-0')!.status = 'missed'
  await act(async () => {
    MockDataApiUtils.emitDataChange([
      { endpoint: '/agent-tasks', kind: 'projection', entityIds: ['completed-0'] },
      { endpoint: '/agent-tasks/:taskId', entityIds: ['completed-0'] }
    ])
  })
  await within(screen.getByRole('region', { name: 'Paused' })).findByRole('button', { name: /completed task 0 / })
  expect(within(completed).queryByRole('button', { name: /completed task 0 / })).not.toBeInTheDocument()
  expect(router.state.location.search).toMatchObject({ taskId: 'completed-0' })
  expect(await within(screen.getByRole('main')).findByText('Missed scheduled time')).toBeVisible()
})

it.each([
  ['completed', 'Completed'],
  ['missed', 'Missed scheduled time']
] as const)('describes a %s task without runs without promising a next run', async (status, state) => {
  const user = userEvent.setup()
  const { router } = await openPage({ withHistory: false })
  const group = await screen.findByRole('region', { name: status === 'completed' ? 'Completed' : 'Paused' })
  await user.click(await within(group).findByRole('button', { name: new RegExp(`${status} task 0 `) }))
  const main = screen.getByRole('main')
  expect(await within(main).findByText(en['scheduledTasks.recent.empty'])).toBeVisible()
  expect(within(main).getByText(state)).toBeVisible()
  expect(within(main).queryByText(en['scheduledTasks.detail.nextRun'])).not.toBeInTheDocument()
  expect(router.state.location.search).toMatchObject({ taskId: `${status}-0` })
})

it('shows the stored result or failure of runs whose conversations are gone, as plain text', async () => {
  const { router } = await openPage()
  await act(async () => router.navigate({ to: '/app/scheduled-tasks', search: { taskId: 'completed-0' } }))
  const main = screen.getByRole('main')
  expect(await within(main).findByText('recent stored result')).toBeVisible()
  expect(within(main).getByText('failure sentinel', { exact: false }).textContent).toBe(
    'failure sentinel\n<script>plain text</script>'
  )
  expect(main.querySelector('script')).toBeNull()
})

// Counting the loaded runs instead would report 1 completed and 1 failed here.
it('summarizes the outcomes of the last 7 days from the task read, not from the loaded runs', async () => {
  const { router } = await openPage({ recentOutcomes: { completed: 12, failed: 0, missed: 3 } })
  await act(async () => router.navigate({ to: '/app/scheduled-tasks', search: { taskId: 'completed-0' } }))
  const main = screen.getByRole('main')
  expect(await within(main).findByText('Last 7 days: 12 completed · 3 missed')).toBeVisible()
})

it('keeps unexpected failures in the error and retry path', async () => {
  const { router } = await openPage({ taskReadFails: true })
  await act(async () => router.navigate({ to: '/app/scheduled-tasks', search: { taskId: 'completed-0' } }))
  expect(await screen.findByRole('alert')).toHaveTextContent(en['scheduledTasks.unavailable'])
  expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible()
  expect(screen.queryByText('recent stored result')).not.toBeInTheDocument()
})

it('replaces the waiting status with the first steps on the next three-second poll', async () => {
  const readProcess = vi.fn<() => AgentTaskRunProcess>().mockReturnValue({ steps: [], clearsAt: null })
  await openPage({ readProcess })
  const row = await screen.findByRole('button', { name: /View run process/ })
  vi.useFakeTimers()
  try {
    await act(async () => {
      row.click()
    })
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByRole('status')).toHaveTextContent('Waiting for the first output…')
    expect(dialog.queryByRole('list')).not.toBeInTheDocument()
    expect(readProcess).toHaveBeenCalledOnce()
    readProcess.mockReturnValue({
      steps: [
        { kind: 'text', text: 'First output' },
        { kind: 'tool', name: 'lookup', input: '{}', failed: false }
      ],
      clearsAt: null
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(readProcess).toHaveBeenCalledTimes(2)
    expect(dialog.queryByRole('status')).not.toBeInTheDocument()
    expect(
      within(dialog.getByRole('list'))
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    ).toEqual(['First output', 'lookup {}'])
  } finally {
    vi.useRealTimers()
  }
})
