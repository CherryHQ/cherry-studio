import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { beforeAll, beforeEach, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import zh from '@renderer/i18n/locales/zh-cn.json'
import type { AgentTaskRunListItem, ScheduledTaskListItem } from '@shared/data/api/schemas/agents'
import { AGENT_TASK_RUN_COALESCED_REASON } from '@shared/data/api/schemas/agentTaskRuns'

import { RunProcessDialog, TaskRunList } from '../ScheduledTaskRuns'

vi.mock('@cherrystudio/ui', async () => {
  const { MockCherrystudioUI } = await import('@test-mocks/renderer/CherrystudioUI')
  const button = await import('@cherrystudio/ui/components/primitives/button')
  const dialog = await import('@cherrystudio/ui/components/primitives/dialog')
  const tooltip = await import('@cherrystudio/ui/components/primitives/tooltip')
  return { ...MockCherrystudioUI, ...button, ...dialog, ...tooltip }
})
const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})

beforeEach(() => {
  MockUseDataApiUtils.resetMocks()
})

function run(id: string, values: Partial<AgentTaskRunListItem>): AgentTaskRunListItem {
  return {
    id,
    scheduleId: 'task',
    taskName: 'Daily digest',
    agentId: 'agent',
    sessionId: null,
    startedAt: '2026-01-02T00:00:00Z',
    durationMs: 1000,
    status: 'completed',
    trigger: 'schedule',
    reasonCode: null,
    missedCount: null,
    result: id,
    error: null,
    report: 'none',
    reportSessionId: null,
    reportMessageId: null,
    unread: false,
    ...values
  }
}

function runList(
  items: AgentTaskRunListItem[],
  showTask: boolean,
  instance = i18n,
  tasks = new Map<string, ScheduledTaskListItem>(),
  onViewConversation = vi.fn()
) {
  return (
    <I18nextProvider i18n={instance}>
      <TaskRunList
        runs={items}
        showTask={showTask}
        tasks={tasks}
        agentLabels={new Map()}
        hasMore={false}
        loading={false}
        onRetry={vi.fn()}
        onLoadMore={vi.fn()}
        onViewConversation={onViewConversation}
        onViewProcess={vi.fn()}
      />
    </I18nextProvider>
  )
}

it('opens a queued run in its bound conversation only when one exists', async () => {
  const user = userEvent.setup()
  const queued = run('waiting', { status: 'queued', durationMs: null, result: null })
  const task: ScheduledTaskListItem = {
    id: queued.scheduleId,
    agentId: queued.agentId,
    name: queued.taskName,
    prompt: 'Report',
    trigger: { kind: 'once', at: 1 },
    timeoutMinutes: 5,
    workspace: { type: 'system' },
    reuseSession: true,
    reuseSessionId: 'bound-conv',
    enabled: true,
    status: 'active',
    createdAt: queued.startedAt,
    updatedAt: queued.startedAt,
    runSummary: null
  }
  const onViewConversation = vi.fn()
  const list = (item: ScheduledTaskListItem) =>
    runList([queued], true, i18n, new Map([[item.id, item]]), onViewConversation)
  const view = render(list(task))
  expect(screen.getByText('Waiting to run')).toBeInTheDocument()
  expect(screen.queryByText(/Running|\d+ min/)).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: /View in session/ }))
  expect(onViewConversation).toHaveBeenCalledWith(queued, 'bound-conv')

  view.rerender(list({ ...task, reuseSessionId: null }))
  expect(screen.getByText('Waiting to run')).toBeInTheDocument()
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
})

it.each([
  { lng: 'zh-CN', catalog: zh, waiting: '等待执行', running: '运行中', elapsed: '已 2 分钟' },
  { lng: 'en-US', catalog: en, waiting: 'Waiting to run', running: 'Running', elapsed: '2 min' }
])(
  'counts elapsed time only after a queued run starts in $lng',
  async ({ lng, catalog, waiting, running, elapsed }) => {
    const instance = createInstance()
    await instance.init({ lng, resources: { [lng]: { translation: catalog } }, keySeparator: false })
    const now = Date.now()
    vi.useFakeTimers({ now, toFake: ['Date'] })
    try {
      const queued = run('queue-wait-probe', {
        status: 'queued',
        startedAt: new Date(now - 12 * 60_000).toISOString(),
        durationMs: null
      })
      const view = render(runList([queued], false, instance))
      expect(screen.getByText('queue-wait-probe')).toBeInTheDocument()
      expect(screen.getByText(waiting)).toBeInTheDocument()
      expect(screen.queryByText(running)).not.toBeInTheDocument()
      expect(screen.queryByText(/\d+ min|已 \d+ 分钟/)).not.toBeInTheDocument()

      view.rerender(
        runList(
          [{ ...queued, status: 'running', startedAt: new Date(now - 2 * 60_000).toISOString() }],
          false,
          instance
        )
      )
      expect(screen.getByText(running)).toBeInTheDocument()
      expect(screen.getByText(elapsed)).toBeInTheDocument()
      expect(screen.queryByText(/12 min|已 12 分钟/)).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  }
)

it.each([
  { lng: 'zh-CN', catalog: zh, result: 'Skipped (another run is running)' },
  { lng: 'en-US', catalog: en, result: null }
])('localizes overlapping manual runs in $lng and preserves other skip reasons', async ({ lng, catalog, result }) => {
  const instance = createInstance()
  await instance.init({ lng, resources: { [lng]: { translation: catalog } }, keySeparator: false })
  const runs = [
    run('overlap', {
      trigger: 'manual',
      status: 'coalesced',
      reasonCode: AGENT_TASK_RUN_COALESCED_REASON,
      durationMs: null,
      result
    }),
    run('disabled', { status: 'skipped', reasonCode: 'owner-disabled', result: 'Skipped (disabled)' }),
    run('retired', { status: 'skipped', reasonCode: 'retired-heartbeat', result: 'Skipped (retired heartbeat)' })
  ]
  render(runList(runs, false, instance))

  expect(screen.getByText(catalog['agent.tasks.logs.coalesced'])).toBeInTheDocument()
  if (lng === 'zh-CN') expect(screen.queryByText('Skipped (another run is running)')).not.toBeInTheDocument()
  expect(screen.getByText(catalog['scheduledTasks.run.coalescedReason'])).toBeInTheDocument()
  expect(screen.getByText('Skipped (disabled)')).toBeInTheDocument()
  expect(screen.getByText('Skipped (retired heartbeat)')).toBeInTheDocument()
})

it.each([true, false])('groups delayed runs by local start day as history grows (showTask=%s)', (showTask) => {
  const at = (id: string, day: number, hour: number) =>
    run(id, { startedAt: new Date(2026, 11, day, hour).toISOString() })
  const runs = [at('morning', 16, 0), at('previous', 15, 12), at('delayed', 16, 23)]
  const view = render(runList(runs, showTask))
  expect(screen.getAllByRole('heading')).toHaveLength(2)
  const [latest, previous] = screen.getAllByRole('region')
  expect(latest).toHaveTextContent(/delayed.*morning/)
  expect(previous).toHaveTextContent('previous')

  view.rerender(runList([...runs, at('oldest', 14, 12), at('evening', 15, 20)], showTask))
  const days = screen.getAllByRole('region')
  expect(days).toHaveLength(3)
  expect(days[0]).toHaveTextContent(/delayed.*morning/)
  expect(days[1]).toHaveTextContent(/evening.*previous/)
  expect(days[2]).toHaveTextContent('oldest')
})

// A failed relay leaves the report in its conversation, so it must not read as never delivered.
it('tells a report that never arrived from one its Agent could not reply to', () => {
  render(
    <I18nextProvider i18n={i18n}>
      <TaskRunList
        runs={[
          run('lost', { report: 'undelivered' }),
          run('unanswered', { report: 'relay-failed', reportSessionId: 'conv' })
        ]}
        showTask={false}
        tasks={new Map()}
        agentLabels={new Map()}
        hasMore={false}
        loading={false}
        onRetry={vi.fn()}
        onLoadMore={vi.fn()}
        onViewConversation={vi.fn()}
        onViewProcess={vi.fn()}
      />
    </I18nextProvider>
  )

  expect(screen.getByText(en['scheduledTasks.run.undelivered'])).toBeInTheDocument()
  expect(screen.getByText(en['scheduledTasks.run.relayFailed'])).toBeInTheDocument()
})

it.each(['silent', 'relayed'])('reveals a clipped %s summary on keyboard focus and hover', async (kind) => {
  const user = userEvent.setup()
  const summary = 'Checked all scheduled reports and archived the completed items. '.repeat(8) + 'All done.'
  const item = run(kind, {
    result: summary,
    ...(kind === 'relayed' && { report: 'relayed', reportSessionId: 'conv' })
  })
  const onViewConversation = vi.fn()
  using height = vi.spyOn(Element.prototype, 'clientHeight', 'get')
  using scroll = vi.spyOn(Element.prototype, 'scrollHeight', 'get')
  height.mockReturnValue(40)
  scroll.mockImplementation(function (this: Element) {
    return this.textContent === summary ? 100 : 20
  })
  render(
    <I18nextProvider i18n={i18n}>
      <TaskRunList
        runs={[run('short', { result: 'Done.', startedAt: '2026-01-02T00:01:00Z' }), item]}
        showTask={false}
        tasks={new Map()}
        agentLabels={new Map()}
        hasMore
        loading={false}
        onRetry={vi.fn()}
        onLoadMore={vi.fn()}
        onViewConversation={onViewConversation}
        onViewProcess={vi.fn()}
      />
    </I18nextProvider>
  )

  const detail = screen.getByText(summary)
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  await user.tab()
  expect((await screen.findByRole('tooltip')).textContent).toBe(summary)
  await user.tab()
  expect(screen.getByRole('button', { name: en['scheduledTasks.recent.more'] })).toHaveFocus()
  await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())

  await user.hover(detail)
  expect((await screen.findByRole('tooltip')).textContent).toBe(summary)
  await user.click(detail)
  if (kind === 'relayed') expect(onViewConversation).toHaveBeenCalledWith(item, 'conv')
  else expect(onViewConversation).not.toHaveBeenCalled()
  expect(item.result).toBe(summary)
})

// Tabbing through up to 500 rows to reach Load more was the failure this guards against.
it('takes one tab stop and moves between the runs that open something with arrow keys', async () => {
  const user = userEvent.setup()
  const onViewConversation = vi.fn()
  const onViewProcess = vi.fn()
  render(
    <I18nextProvider i18n={i18n}>
      <TaskRunList
        runs={[
          run('delivered', { report: 'relayed', reportSessionId: 'conv' }),
          run('missed', { status: 'missed', trigger: 'missed', startedAt: '2026-01-01T12:00:00Z' }),
          run('failed', { status: 'failed', sessionId: 'run-session', startedAt: '2026-01-01T00:00:00Z' })
        ]}
        showTask={false}
        tasks={new Map()}
        agentLabels={new Map()}
        hasMore
        loading={false}
        onRetry={vi.fn()}
        onLoadMore={vi.fn()}
        onViewConversation={onViewConversation}
        onViewProcess={onViewProcess}
      />
    </I18nextProvider>
  )
  const delivered = screen.getByRole('button', { name: /^.*delivered.*View in session$/ })
  const failed = screen.getByRole('button', { name: /failed.*View run process$/ })
  expect(screen.queryByRole('button', { name: /missed/ })).not.toBeInTheDocument()

  await user.tab()
  expect(delivered).toHaveFocus()
  await user.keyboard('{ArrowDown}')
  expect(failed).toHaveFocus()
  await user.keyboard('{Home}')
  expect(delivered).toHaveFocus()
  await user.keyboard('{End}{Enter}')
  expect(onViewProcess).toHaveBeenCalledWith(expect.objectContaining({ id: 'failed' }))

  await user.tab()
  expect(screen.getByRole('button', { name: en['scheduledTasks.recent.more'] })).toHaveFocus()
  await user.tab({ shift: true })
  expect(failed).toHaveFocus()
  expect(onViewConversation).not.toHaveBeenCalled()
})

it('shows the full retained reply between the tool call and the run error', () => {
  const reply = 'END-OF-REPLY'.padStart(671, 'x')
  MockUseDataApiUtils.mockQueryResult('/agent-task-runs/:runId/process', {
    data: {
      steps: [
        { kind: 'text', text: 'Checking dependencies.' },
        { kind: 'tool', name: 'bash', input: '{"command":"npm audit"}', failed: false },
        { kind: 'text', text: reply }
      ],
      clearsAt: null
    }
  })
  render(
    <I18nextProvider i18n={i18n}>
      <RunProcessDialog
        run={run('failed', { status: 'failed', sessionId: 'run-session', error: 'Timed out' })}
        onClose={vi.fn()}
      />
    </I18nextProvider>
  )

  const list = screen.getByRole('list')
  const items = screen.getAllByRole('listitem')
  expect(items.map((item) => item.textContent)).toEqual([
    'Checking dependencies.',
    'bash {"command":"npm audit"}',
    reply,
    'Timed out'
  ])
  expect(items[2]).toBeVisible()
  // Long unbroken replies must wrap inside the scrollable list so their ends can be selected.
  expect(list).toHaveClass('overflow-y-auto', 'select-text')
  expect(items[2]).toHaveClass('wrap-anywhere', 'whitespace-pre-wrap')
})

it('refreshes the run process once when an open running run settles', () => {
  const refetch = vi.fn().mockResolvedValue(undefined)
  MockUseDataApiUtils.mockQueryResult('/agent-task-runs/:runId/process', {
    data: { steps: [{ kind: 'text', text: 'Working...' }], clearsAt: null },
    refetch
  })
  const view = render(
    <I18nextProvider i18n={i18n}>
      <RunProcessDialog run={run('live', { status: 'running' })} onClose={vi.fn()} />
    </I18nextProvider>
  )
  expect(refetch).not.toHaveBeenCalled()

  view.rerender(
    <I18nextProvider i18n={i18n}>
      <RunProcessDialog run={run('live', { status: 'failed', error: 'Timed out' })} onClose={vi.fn()} />
    </I18nextProvider>
  )
  expect(refetch).toHaveBeenCalledOnce()
})

it.each(['queued', 'running'] as const)('polls a %s run process and refreshes once when it settles', (status) => {
  const live = run('live', { status, sessionId: 'run-session', durationMs: null, result: null })
  const expectPolling = (refreshInterval: number) =>
    expect.soft(mockUseQuery).toHaveBeenLastCalledWith(
      '/agent-task-runs/:runId/process',
      expect.objectContaining({
        params: { runId: live.id },
        swrOptions: expect.objectContaining({ refreshInterval })
      })
    )
  const refetch = vi.fn().mockResolvedValue(undefined)
  MockUseDataApiUtils.mockQueryResult('/agent-task-runs/:runId/process', {
    data: { steps: [{ kind: 'text', text: 'Working...' }], clearsAt: null },
    refetch
  })
  const view = render(
    <I18nextProvider i18n={i18n}>
      <RunProcessDialog run={live} onClose={vi.fn()} />
    </I18nextProvider>
  )
  expectPolling(3000)
  expect(refetch).not.toHaveBeenCalled()

  view.rerender(
    <I18nextProvider i18n={i18n}>
      <RunProcessDialog run={{ ...live, status: 'failed', error: 'Timed out' }} onClose={vi.fn()} />
    </I18nextProvider>
  )
  expectPolling(0)
  expect(refetch).toHaveBeenCalledOnce()
})
