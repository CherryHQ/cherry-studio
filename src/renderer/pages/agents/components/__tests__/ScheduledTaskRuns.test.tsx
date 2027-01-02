import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { beforeAll, beforeEach, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import zh from '@renderer/i18n/locales/zh-cn.json'
import type { AgentTaskRunListItem } from '@shared/data/api/schemas/agents'
import { AGENT_TASK_RUN_COALESCED_REASON } from '@shared/data/api/schemas/agentTaskRuns'
import type { Provider } from '@shared/data/types/provider'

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

function runList(items: AgentTaskRunListItem[], showTask: boolean, instance = i18n) {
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
        onViewConversation={vi.fn()}
        onViewProcess={vi.fn()}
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

// Two languages, so one of them always differs from the locale of the machine running the test.
it.each([
  { lng: 'zh-CN', catalog: zh, heading: '12月22日周二' },
  { lng: 'en-US', catalog: en, heading: 'Tue, December 22' }
])('formats run dates in the $lng interface language', async ({ lng, catalog, heading }) => {
  const instance = createInstance()
  await instance.init({ lng, resources: { [lng]: { translation: catalog } }, keySeparator: false })
  render(runList([run('past', { startedAt: new Date(2020, 11, 22, 8).toISOString() })], false, instance))

  expect(screen.getByRole('heading')).toHaveTextContent(heading)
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

// BUG-20799: a custom provider id is not a translation key, so the row must use the configured name.
it('names a custom provider in a sign-in failure without a translation lookup of its id', async () => {
  const providerId = '0b6f6f0e-6c3d-4f0a-9d53-2f4f0d7c9a11'
  const missingKeys: string[] = []
  const instance = createInstance()
  await instance.init({
    lng: 'en',
    resources: { en: { translation: en } },
    keySeparator: false,
    saveMissing: true,
    missingKeyHandler: (_languages, _namespace, key) => missingKeys.push(key)
  })
  MockUseDataApiUtils.mockQueryData('/providers/:providerId', {
    id: providerId,
    name: 'Acme Gateway'
  } as unknown as Provider)
  const failed = run('expired', {
    status: 'failed',
    result: null,
    error: `Authentication required for provider "${providerId}".`
  })

  render(runList([failed], false, instance))

  expect(screen.getByText('Sign in to Acme Gateway again in Model Providers, then retry.')).toBeVisible()
  expect(missingKeys).toEqual([])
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
it.each([true, false])('visibly distinguishes delivery failures (recent: %s)', (showTask) => {
  render(
    runList(
      [run('lost', { report: 'undelivered' }), run('unanswered', { report: 'relay-failed', reportSessionId: 'conv' })],
      showTask
    )
  )
  expect(screen.getByText(en['scheduledTasks.run.undelivered'])).not.toHaveClass('sr-only')
  expect(screen.getByText(en['scheduledTasks.run.relayFailed'])).not.toHaveClass('sr-only')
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
        runs={[run('short', { result: 'Done.', durationMs: 65000, startedAt: '2026-01-02T00:01:00Z' }), item]}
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

  expect(screen.queryByText('1 s')).not.toBeInTheDocument()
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

// #28528: after retention deletes the run session, a failed run has no process to open, so the
// clipped error on its row is the only place the full failure reason can be read. The failure
// text must stay unrecognized by the error classifier: recognized causes are shown as a short
// localized diagnosis instead, while unrecognized ones keep their verbatim text on the row.
it.each([false, true])(
  'reveals a clipped long error on a failed run whose process was cleaned up (showTask=%s)',
  async (showTask) => {
    const user = userEvent.setup()
    const error =
      'MCV audit example begins — the local work item stalled while waiting for its dependency to register. '.repeat(
        4
      ) + 'Final cause: dependency database is locked.'
    const item = run('failed-cleaned', { status: 'failed', result: null, error, sessionId: null })
    const onViewConversation = vi.fn()
    const onViewProcess = vi.fn()
    using height = vi.spyOn(Element.prototype, 'clientHeight', 'get')
    using scroll = vi.spyOn(Element.prototype, 'scrollHeight', 'get')
    height.mockReturnValue(40)
    scroll.mockImplementation(function (this: Element) {
      return this.textContent === error ? 360 : 20
    })
    render(
      <I18nextProvider i18n={i18n}>
        <TaskRunList
          runs={[
            run('failed-short', {
              status: 'failed',
              result: null,
              error: 'Dependency is locked.',
              startedAt: '2026-01-02T00:01:00Z'
            }),
            item
          ]}
          showTask={showTask}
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

    await user.hover(screen.getByText('Dependency is locked.'))
    // Tooltip opening is timer-driven, so give a wrongly enabled tooltip time to mount first.
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    await user.tab()
    expect((await screen.findByRole('tooltip')).textContent).toBe(error)
    await user.tab()
    expect(screen.getByRole('button', { name: en['scheduledTasks.recent.more'] })).toHaveFocus()
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())

    const detail = screen.getByText(error)
    await user.hover(detail)
    expect((await screen.findByRole('tooltip')).textContent).toBe(error)
    await user.click(detail)
    expect(onViewConversation).not.toHaveBeenCalled()
    expect(onViewProcess).not.toHaveBeenCalled()
    expect(item.error).toBe(error)
  }
)

// #28835 measured a silent run with a long identifier at scrollWidth 1323 > clientWidth 674 with
// equal heights (20/20), which the height-only check missed. Both detail spans now carry
// wrap-anywhere, so in a real browser that token wraps instead and clips by height once it needs
// more than two lines (the 'wrapped' case); jsdom has no layout, so the getters replay the
// measured metrics — the 'width' case pins the width axis of the measure, the 'wrapped' case
// pins the path the current spans actually take.
it.each([
  { showTask: false, clippedBy: 'width' },
  { showTask: false, clippedBy: 'wrapped' },
  { showTask: true, clippedBy: 'width' },
  { showTask: true, clippedBy: 'wrapped' }
])(
  'reveals a long identifier clipped by $clippedBy on hover and focus (showTask=$showTask)',
  async ({ showTask, clippedBy }) => {
    const user = userEvent.setup()
    const identifier = 'archive-' + 'a'.repeat(300) + '-west-7391'
    const item = run('silent-id', { result: identifier })
    using height = vi.spyOn(Element.prototype, 'clientHeight', 'get')
    using scroll = vi.spyOn(Element.prototype, 'scrollHeight', 'get')
    using width = vi.spyOn(Element.prototype, 'clientWidth', 'get')
    using scrollWidth = vi.spyOn(Element.prototype, 'scrollWidth', 'get')
    height.mockReturnValue(clippedBy === 'width' ? 20 : 40)
    scroll.mockImplementation(function (this: Element) {
      return clippedBy === 'wrapped' && this.textContent === identifier ? 80 : 20
    })
    width.mockReturnValue(674)
    scrollWidth.mockImplementation(function (this: Element) {
      return clippedBy === 'width' && this.textContent === identifier ? 1323 : 674
    })
    render(
      <I18nextProvider i18n={i18n}>
        <TaskRunList
          runs={[item]}
          showTask={showTask}
          tasks={new Map()}
          agentLabels={new Map()}
          hasMore
          loading={false}
          onRetry={vi.fn()}
          onLoadMore={vi.fn()}
          onViewConversation={vi.fn()}
          onViewProcess={vi.fn()}
        />
      </I18nextProvider>
    )

    const detail = screen.getByText(identifier)
    expect(detail).toHaveClass('wrap-anywhere')
    await user.tab()
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip.textContent).toBe(identifier)
    expect(tooltip.closest('[data-slot="tooltip-content"]')).toHaveClass('wrap-anywhere', 'overflow-y-auto')

    await user.tab()
    expect(screen.getByRole('button', { name: en['scheduledTasks.recent.more'] })).toHaveFocus()
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())

    await user.hover(detail)
    expect((await screen.findByRole('tooltip')).textContent).toBe(identifier)
    expect(item.result).toBe(identifier)
  }
)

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
          run('missed', { status: 'missed', trigger: 'missed', durationMs: null, startedAt: '2026-01-01T12:00:00Z' }),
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
  expect(heading).toHaveTextContent('1 s')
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

it.each([
  { lng: 'en-US', catalog: en, showTask: false },
  { lng: 'en-US', catalog: en, showTask: true },
  { lng: 'zh-CN', catalog: zh, showTask: false },
  { lng: 'zh-CN', catalog: zh, showTask: true }
])(
  'shows execution-limit timeout instead of a network error in run history ($lng, showTask=$showTask) (#29901)',
  async ({ lng, catalog, showTask }) => {
    const instance = createInstance()
    await instance.init({ lng, resources: { [lng]: { translation: catalog } }, keySeparator: false })
    const timedOut = run('timed-out', {
      status: 'failed',
      reasonCode: 'timeout',
      sessionId: 'timed-out-session',
      result: null,
      error: 'Task timed out after 1 minute(s)'
    })
    const fractionalTimedOut = run('fractional-timed-out', {
      status: 'failed',
      reasonCode: 'timeout',
      sessionId: 'fractional-session',
      result: null,
      error: 'Task timed out after 1.5 minute(s)'
    })
    const genericTimedOut = run('generic-timed-out', {
      status: 'failed',
      reasonCode: 'timeout',
      sessionId: 'generic-session',
      result: null,
      error: 'Timed out'
    })
    const upstreamTimeout = run('upstream-timeout', {
      status: 'failed',
      reasonCode: null,
      sessionId: 'upstream-session',
      result: null,
      error: 'Task timed out after 1 minute(s)'
    })
    const view = render(runList([timedOut, fractionalTimedOut, genericTimedOut, upstreamTimeout], showTask, instance))

    const rows = screen.getAllByRole('button')
    expect(rows).toHaveLength(4)
    expect(rows[0]).not.toHaveTextContent(catalog['error.diagnosis.network'])
    expect(rows[0]).toHaveTextContent(instance.t('scheduledTasks.run.timeoutReason', { minutes: 1 }))
    expect(rows[1]).not.toHaveTextContent(catalog['error.diagnosis.network'])
    expect(rows[1]).toHaveTextContent(instance.t('scheduledTasks.run.timeoutReason', { minutes: 1.5 }))
    expect(rows[2]).not.toHaveTextContent(catalog['error.diagnosis.network'])
    expect(rows[2]).toHaveTextContent(catalog['scheduledTasks.run.timeoutReasonGeneric'])
    // Provider errors without reasonCode === 'timeout' keep standard diagnosis even if wording matches.
    expect(rows[3]).toHaveTextContent(catalog['error.diagnosis.network'])

    MockUseDataApiUtils.mockQueryResult('/agent-task-runs/:runId/process', { data: { steps: [], clearsAt: null } })
    view.rerender(
      <I18nextProvider i18n={instance}>
        <RunProcessDialog run={timedOut} onClose={vi.fn()} />
      </I18nextProvider>
    )
    expect(screen.getByRole('listitem')).toHaveTextContent('Task timed out after 1 minute(s)')
  }
)
