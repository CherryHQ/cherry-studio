import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { beforeAll, beforeEach, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import zh from '@renderer/i18n/locales/zh-cn.json'
import type { AgentTaskRunListItem } from '@shared/data/api/schemas/agents'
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
  onViewProcess = vi.fn(),
  onViewConversation = vi.fn()
) {
  return (
    <I18nextProvider i18n={instance}>
      <TaskRunList
        runs={items}
        showTask={showTask}
        tasks={new Map()}
        agentLabels={new Map()}
        hasMore={false}
        loading={false}
        onRetry={vi.fn()}
        onLoadMore={vi.fn()}
        onViewConversation={onViewConversation}
        onViewProcess={onViewProcess}
      />
    </I18nextProvider>
  )
}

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

// Observed in the Chinese UI: Cherry Cloud 500 bodies leaked into the run list as raw English JSON.
it('shows failed provider runs as a localized cause and keeps the raw body in the run process', async () => {
  const unavailable =
    '500: {"error":{"message":"Cherry Cloud model is unavailable","type":"server_error","code":"internal_error"}}'
  const refreshFailed =
    '500: {"error":{"cause":{"name":"Error","message":"Cherry Cloud request failed (409)"},"message":"Cherry Cloud model availability could not be refreshed","type":"server_error","code":"internal_error"}}'
  const instance = createInstance()
  await instance.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zh } }, keySeparator: false })
  const failed = (id: string, error: string) =>
    run(id, { status: 'failed', sessionId: `${id}-session`, result: null, error })
  const view = render(runList([failed('unavailable', unavailable), failed('refresh', refreshFailed)], false, instance))

  const rows = screen.getAllByRole('button')
  expect(rows).toHaveLength(2)
  for (const row of rows) {
    expect(row).toHaveTextContent(zh['error.diagnosis.server'])
    expect(row).not.toHaveTextContent('Cherry Cloud')
    expect(row).not.toHaveTextContent('{')
  }

  MockUseDataApiUtils.mockQueryResult('/agent-task-runs/:runId/process', { data: { steps: [], clearsAt: null } })
  view.rerender(
    <I18nextProvider i18n={instance}>
      <RunProcessDialog run={failed('unavailable', unavailable)} onClose={vi.fn()} />
    </I18nextProvider>
  )
  expect(screen.getByRole('listitem')).toHaveTextContent(unavailable)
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

it('keeps focus and opens the updated run when a running session times out', async () => {
  const user = userEvent.setup()
  const onViewProcess = vi.fn()
  const running = run('first', { status: 'running', sessionId: 'bg-session', result: null })
  const failed = { ...running, status: 'failed' as const, error: 'Timed out' }
  const { rerender } = render(runList([running], true, i18n, onViewProcess))

  await user.tab()
  const row = screen.getByRole('button', { name: /View run process$/ })
  expect(row).toHaveFocus()
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

  rerender(runList([failed], true, i18n, onViewProcess))
  expect(screen.getByText('Timed out')).toBeInTheDocument()
  expect.soft(row).toHaveFocus()
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  await user.keyboard('{Enter}')
  expect(onViewProcess).toHaveBeenCalledWith(failed)
})

it.each(['process', 'conversation', 'silent'])('keeps the focused %s run across summary resizes', async (kind) => {
  const user = userEvent.setup()
  const summary = 'Checked the scheduled reports and archived completed items. '.repeat(3).trim()
  const item = run('first', {
    result: summary,
    sessionId: kind === 'silent' ? null : 'session',
    ...(kind === 'conversation' && { report: 'relayed', reportSessionId: 'conv' })
  })
  const next = run('next', { sessionId: 'next-session', startedAt: '2026-01-01T00:00:00Z' })
  const onViewProcess = vi.fn()
  const onViewConversation = vi.fn()
  let scrollHeight = 60
  let resize: () => void
  using height = vi.spyOn(Element.prototype, 'clientHeight', 'get')
  using scroll = vi.spyOn(Element.prototype, 'scrollHeight', 'get')
  const BaseObserver = ResizeObserver
  using observer = vi.spyOn(globalThis, 'ResizeObserver')
  height.mockReturnValue(40)
  scroll.mockImplementation(function (this: Element) {
    return this.textContent === summary ? scrollHeight : 20
  })
  observer.mockImplementation(
    class extends BaseObserver {
      constructor(private callback: ResizeObserverCallback) {
        super(callback)
      }
      observe(target: Element) {
        if (target.textContent === summary) resize = () => this.callback([], this)
      }
    }
  )
  render(runList([item, next], true, i18n, onViewProcess, onViewConversation))
  await user.tab()
  const row = document.activeElement
  expect(row).toHaveTextContent(summary)
  expect((await screen.findByRole('tooltip')).textContent).toBe(summary)

  for (const size of [40, 60, 40]) {
    scrollHeight = size
    act(() => resize())
    expect.soft(row).toHaveFocus()
    if (kind !== 'silent') {
      await user.keyboard('{Enter}')
      if (kind === 'conversation') expect(onViewConversation).toHaveBeenCalledWith(item, 'conv')
      else expect(onViewProcess).toHaveBeenCalledWith(item)
      onViewConversation.mockClear()
      onViewProcess.mockClear()
    }
    if (size === 40) await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
  }

  await user.keyboard('{ArrowDown}')
  const nextButton = screen.getByRole('button', { name: /next/ })
  expect(nextButton).toHaveFocus()
  await user.keyboard('{Home}')
  expect(kind === 'silent' ? nextButton : row).toHaveFocus()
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

it('reveals the full clipped run process task name on hover and keyboard focus', async () => {
  const user = userEvent.setup()
  const taskName = 'Daily digest ' + 'archive-'.repeat(40) + 'west-7391'
  const startedAt = new Date()
  startedAt.setHours(14, 35, 0, 0)
  const item = run('failed', { taskName, startedAt: startedAt.toISOString(), status: 'failed', error: 'Timed out' })
  const reply = 'Gathering results. '.repeat(30) + 'Last result.'
  MockUseDataApiUtils.mockQueryResult('/agent-task-runs/:runId/process', {
    data: {
      steps: [
        { kind: 'text', text: reply },
        { kind: 'tool', name: 'web_search', input: '{"query":"news"}', failed: true }
      ],
      clearsAt: null
    }
  })
  using width = vi.spyOn(Element.prototype, 'clientWidth', 'get')
  using scroll = vi.spyOn(Element.prototype, 'scrollWidth', 'get')
  width.mockReturnValue(200)
  scroll.mockImplementation(function (this: Element) {
    return this.textContent === taskName ? 1200 : 200
  })
  render(
    <I18nextProvider i18n={i18n}>
      <RunProcessDialog run={item} onClose={vi.fn()} />
    </I18nextProvider>
  )

  const heading = screen.getByRole('heading')
  expect(heading).toHaveTextContent(en['scheduledTasks.process.title'])
  expect(heading).toHaveTextContent('14:35')
  const name = screen.getByText(taskName)
  expect(heading).toContainElement(name)
  expect(screen.getByText(en['scheduledTasks.process.retention'])).toBeVisible()
  expect(screen.getAllByRole('listitem').map((step) => step.textContent)).toEqual([
    reply,
    'web_search {"query":"news"}',
    'Timed out'
  ])
  expect(screen.getByText(en['common.close'])).toHaveFocus()
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

  await user.hover(name)
  expect((await screen.findByRole('tooltip')).textContent).toBe(taskName)
  await user.hover(heading)
  await user.pointer({ target: heading, coords: { clientX: 100, clientY: 100 } })
  await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
  await user.tab({ shift: true })
  expect(name).toHaveFocus()
  expect((await screen.findByRole('tooltip')).textContent).toBe(taskName)
})

it('keeps a fitting run process task name out of the tab order and skips the tooltip', async () => {
  const user = userEvent.setup()
  const item = run('short', { taskName: 'Digest' })
  using width = vi.spyOn(Element.prototype, 'clientWidth', 'get')
  using scroll = vi.spyOn(Element.prototype, 'scrollWidth', 'get')
  width.mockReturnValue(200)
  scroll.mockReturnValue(200)
  render(
    <I18nextProvider i18n={i18n}>
      <RunProcessDialog run={item} onClose={vi.fn()} />
    </I18nextProvider>
  )

  const name = screen.getByText(item.taskName)
  expect(name).not.toHaveAttribute('tabindex')
  await user.hover(name)
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
})
