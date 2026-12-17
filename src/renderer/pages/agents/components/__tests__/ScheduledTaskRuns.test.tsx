import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { beforeAll, beforeEach, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import type { AgentTaskRunListItem } from '@shared/data/api/schemas/agents'

import { RunProcessDialog, TaskRunList } from '../ScheduledTaskRuns'

vi.mock('@cherrystudio/ui', async () => {
  const { MockCherrystudioUI } = await import('@test-mocks/renderer/CherrystudioUI')
  const button = await import('@cherrystudio/ui/components/primitives/button')
  const dialog = await import('@cherrystudio/ui/components/primitives/dialog')
  return { ...MockCherrystudioUI, ...button, ...dialog }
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

it.each([true, false])('groups delayed runs by local start day as history grows (showTask=%s)', (showTask) => {
  const at = (id: string, day: number, hour: number) =>
    run(id, { startedAt: new Date(2026, 11, day, hour).toISOString() })
  const runs = [at('morning', 16, 0), at('previous', 15, 12), at('delayed', 16, 23)]
  const list = (items: AgentTaskRunListItem[]) => (
    <I18nextProvider i18n={i18n}>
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
  const view = render(list(runs))
  expect(screen.getAllByRole('heading')).toHaveLength(2)
  const [latest, previous] = screen.getAllByRole('region')
  expect(latest).toHaveTextContent(/delayed.*morning/)
  expect(previous).toHaveTextContent('previous')

  view.rerender(list([...runs, at('oldest', 14, 12), at('evening', 15, 20)]))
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
