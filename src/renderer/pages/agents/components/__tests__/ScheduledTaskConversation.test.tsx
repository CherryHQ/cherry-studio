import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createScheduledTaskFormat } from '@renderer/components/ScheduledTask/useScheduledTaskFormat'
import type { TaskConversation } from '@renderer/hooks/agent/useTaskRuns'
import type { ScheduledTaskEntity } from '@shared/data/api/schemas/agents'

import {
  getAutomationsIndicator,
  getAutomationsSummary,
  SessionAutomationsList
} from '../AgentRightPane/SessionAutomationsSection'
import { TaskConversationStatus } from '../ScheduledTaskConversation'
import { RecentRunsView } from '../ScheduledTaskViews'

const runWhen = (iso: string) => createScheduledTaskFormat(i18next.t, i18next.resolvedLanguage).runWhen(iso)

const NOW = new Date('2026-12-16T10:00:00Z').getTime()
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()

function task(id: string, status: ScheduledTaskEntity['status'], reuseSessionId: string | null): ScheduledTaskEntity {
  return {
    id,
    agentId: 'agent',
    name: `Task ${id}`,
    prompt: 'Report',
    trigger: { kind: 'cron', expr: '0 9 * * *' },
    timeoutMinutes: 10,
    workspace: { type: 'system' },
    guard: { type: 'always' },
    guardApproval: null,
    reuseSession: true,
    reuseSessionId,
    nextRun: '2026-12-17T09:00:00Z',
    enabled: status === 'active',
    status,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z'
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('scheduled task conversation', () => {
  const running = {
    task: task('running-task', 'active', 'conv'),
    run: { taskId: 'running-task', startedAt: minutesAgo(5) }
  }
  const queued = { task: task('queued-task', 'active', 'conv'), run: { taskId: 'queued-task', startedAt: null } }
  // A static active-dot icon signals execution only once started, never for queued tasks (#28682), without an infinite spinner.
  const runningIcon = 'svg.lucide-circle-dot'
  const spinner = 'svg[class*="animate-spin"]'

  it('relabels the next run from tomorrow to today once midnight passes', () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 16, 23, 59) })
    const next = {
      ...task('idle', 'active', 'conv'),
      nextRun: new Date(2026, 11, 17, 15, 0).toISOString(),
      reuseRevision: 0,
      runSummary: null
    }
    render(
      <>
        <TaskConversationStatus bindings={[{ task: next }]} />
        <SessionAutomationsList scheduledTasks={[{ task: next }]} />
        <RecentRunsView
          runs={[]}
          upcoming={[next]}
          agentLabels={new Map()}
          tasks={new Map()}
          hasMore={false}
          loading={false}
          onRetry={vi.fn()}
          onLoadMore={vi.fn()}
          onViewConversation={vi.fn()}
          onViewProcess={vi.fn()}
        />
      </>
    )
    const tomorrow = i18next.t('scheduledTasks.when.tomorrow', { time: '15:00' })
    const today = i18next.t('scheduledTasks.when.today', { time: '15:00' })
    expect(screen.getAllByText(tomorrow, { exact: false })).toHaveLength(3)

    act(() => {
      vi.advanceTimersByTime(3 * 60_000)
    })

    expect(screen.queryAllByText(tomorrow, { exact: false })).toHaveLength(0)
    expect(screen.getAllByText(today, { exact: false })).toHaveLength(3)
  })

  it('shows a queued task without a running label or spinner in the sidebar', () => {
    render(<TaskConversationStatus bindings={[queued]} unread />)
    const status = screen.getByTestId('scheduled-task-conversation-status')
    expect(status).toHaveTextContent(i18next.t('scheduledTasks.conversation.queued'))
    expect(status).not.toHaveTextContent(i18next.t('agent.tasks.runSummary.running'))
    expect(status.querySelector(runningIcon)).toBeNull()
    expect(status.querySelector(spinner)).toBeNull()
    expect(within(status).getByRole('img', { name: i18next.t('message.tools.status.done') })).toBeVisible()
  })

  it('uses the readable dark-theme foreground for the queued label', () => {
    render(<TaskConversationStatus bindings={[queued]} />)
    // The tertiary foreground falls below 4.5:1 on a selected dark conversation row (#28976).
    expect(screen.getByText(i18next.t('scheduledTasks.conversation.queued'))).toHaveClass(
      'text-foreground-tertiary',
      'dark:text-foreground'
    )
  })

  it('prioritizes running over queued and queued over the next scheduled run', () => {
    const { rerender } = render(<TaskConversationStatus bindings={[queued, running]} />)
    const status = screen.getByTestId('scheduled-task-conversation-status')
    expect(status).toHaveTextContent(i18next.t('agent.tasks.runSummary.running'))
    expect(status.querySelector(runningIcon)).toBeInTheDocument()
    expect(status.querySelector(spinner)).toBeNull()
    rerender(<TaskConversationStatus bindings={[{ task: task('idle', 'active', 'conv') }, queued]} />)
    expect(status).toHaveTextContent(i18next.t('scheduledTasks.conversation.queued'))
  })

  it('counts only started runs as running in the Automations summary', () => {
    const t = i18next.getFixedT('en-US')
    expect(getAutomationsSummary([queued], [], t)).toBe('1 queued')
    expect(getAutomationsSummary([queued, running], [], t)).toBe('1 running · 1 queued')
    expect(getAutomationsSummary([running], [], t)).toBe('1 running')
  })

  it('keeps watch counts separate from queued tasks and falls back to the total when idle', () => {
    const watch = {
      id: 'sub-1',
      scope: 'session',
      agentId: 'agent',
      sessionId: 'conv',
      serverId: 'srv-1',
      serverName: 'everything-e2e',
      eventName: 'custom-event',
      deliveryMode: 'push',
      lifecycle: 'manual',
      expiresAt: null,
      debounceMs: 3000,
      instruction: 'Alert on errors',
      reuseSession: false,
      permissionProfile: 'readonly_notify',
      consecutiveAutoFires: 0,
      status: 'active',
      lastError: null,
      lastErrorCode: null,
      lastFiredAt: null,
      createdAt: NOW,
      updatedAt: NOW
    } as const
    const t = i18next.getFixedT('en-US')
    expect(getAutomationsSummary([queued], [watch], t)).toBe('1 queued · 1 watching')
    expect(getAutomationsSummary([{ task: task('idle', 'active', 'conv') }], [{ ...watch, status: 'paused' }], t)).toBe(
      '2'
    )
  })

  it('shows a static running indicator in the expanded list only once execution starts', () => {
    const { container, rerender } = render(<SessionAutomationsList scheduledTasks={[queued]} />)
    expect(screen.getByText(i18next.t('scheduledTasks.conversation.queued'))).toBeVisible()
    expect(container.querySelector(runningIcon)).toBeNull()
    expect(container.querySelector(spinner)).toBeNull()
    rerender(<SessionAutomationsList scheduledTasks={[running]} />)
    expect(container.querySelector(runningIcon)).toBeInTheDocument()
    expect(container.querySelector(spinner)).toBeNull()
    expect(
      screen.getByText(
        `${i18next.t('agent.tasks.runSummary.running')} ${i18next.t('scheduledTasks.run.elapsed', { minutes: 5 })}`
      )
    ).toBeVisible()
  })

  it('shows running duration, queued, paused, missed, completed, and next run states in Automations and opens the task on Manage', async () => {
    const onOpenTask = vi.fn()
    const bindings: TaskConversation[] = [
      running,
      queued,
      { task: task('paused-task', 'paused', 'conv') },
      { task: task('missed-task', 'missed', 'conv') },
      { task: task('done-task', 'completed', 'conv') },
      { task: task('idle-task', 'active', 'conv') }
    ]

    render(<SessionAutomationsList scheduledTasks={bindings} onOpenTask={onOpenTask} />)

    expect(
      screen.getByText(
        `${i18next.t('agent.tasks.runSummary.running')} ${i18next.t('scheduledTasks.run.elapsed', { minutes: 5 })}`
      )
    ).toBeVisible()
    expect(screen.getByText(i18next.t('scheduledTasks.conversation.queued'))).toBeVisible()
    expect(screen.getByText(i18next.t('agent.tasks.status.paused'))).toBeVisible()
    expect(screen.getByText(i18next.t('scheduledTasks.missedTime'))).toBeVisible()
    expect(screen.getByText(i18next.t('scheduledTasks.conversation.ended'))).toBeVisible()
    expect(
      screen.getByText(`${i18next.t('scheduledTasks.detail.nextRun')} ${runWhen('2026-12-17T09:00:00Z')}`)
    ).toBeVisible()

    const manageButtons = screen.getAllByRole('button', { name: i18next.t('scheduledTasks.conversation.manage') })
    await userEvent.click(manageButtons[2])
    expect(onOpenTask).toHaveBeenCalledWith('paused-task')
  })

  it('derives automations indicator severity across multiple bound tasks', () => {
    expect(
      getAutomationsIndicator(
        [
          { task: task('running', 'active', 'conv'), run: { taskId: 'running', startedAt: minutesAgo(1) } },
          { task: task('missed', 'missed', 'conv') }
        ],
        []
      )
    ).toBe('warning')
    expect(
      getAutomationsIndicator(
        [
          { task: task('paused', 'paused', 'conv') },
          { task: task('queued', 'active', 'conv'), run: { taskId: 'queued', startedAt: null } }
        ],
        []
      )
    ).toBe('active')
    expect(getAutomationsIndicator([{ task: task('paused', 'paused', 'conv') }], [])).toBeNull()
  })

  it('ends the row with the run in progress first, then pause, end, or next run', () => {
    const run = { taskId: 'daily', startedAt: minutesAgo(1) }
    const cases = [
      [{ task: task('daily', 'paused', 'conv'), run }, i18next.t('agent.tasks.runSummary.running')],
      [{ task: task('daily', 'missed', 'conv') }, i18next.t('agent.tasks.status.paused')],
      [{ task: task('daily', 'completed', 'conv') }, i18next.t('scheduledTasks.conversation.ended')],
      [{ task: task('daily', 'active', 'conv') }, runWhen('2026-12-17T09:00:00Z')]
    ] as const
    for (const [binding, text] of cases) {
      const { unmount } = render(<TaskConversationStatus bindings={[binding]} />)
      expect(screen.getByTestId('scheduled-task-conversation-status')).toHaveTextContent(text)
      unmount()
    }
  })

  // Catches a row of several tasks showing a pause or a later run over the one that runs next.
  it('ends the row of several tasks with a run in progress, then the soonest run, then a pause, then the end', () => {
    const soon = { ...task('soon', 'active', 'conv'), nextRun: '2026-12-16T12:00:00Z' }
    const cases = [
      [[task('later', 'active', 'conv'), soon], runWhen('2026-12-16T12:00:00Z')],
      [[task('paused', 'paused', 'conv'), task('later', 'active', 'conv')], runWhen('2026-12-17T09:00:00Z')],
      [[task('ended', 'completed', 'conv'), task('paused', 'paused', 'conv')], i18next.t('agent.tasks.status.paused')],
      [[soon, task('busy', 'paused', 'conv')], i18next.t('agent.tasks.runSummary.running'), 'busy']
    ] as const
    for (const [tasks, text, runningId] of cases) {
      const bindings = tasks.map((item) =>
        item.id === runningId ? { task: item, run: { taskId: item.id, startedAt: minutesAgo(1) } } : { task: item }
      )
      const { unmount } = render(<TaskConversationStatus bindings={bindings} />)
      expect(screen.getByTestId('scheduled-task-conversation-status')).toHaveTextContent(text)
      unmount()
    }
  })

  // Catches the spinner of a run in progress hiding that the conversation has an unread reply.
  it('keeps the unread dot beside a run in progress', () => {
    render(
      <TaskConversationStatus
        bindings={[{ task: task('daily', 'active', 'conv'), run: { taskId: 'daily', startedAt: minutesAgo(1) } }]}
        unread
      />
    )
    const status = screen.getByTestId('scheduled-task-conversation-status')
    expect(status).toHaveTextContent(i18next.t('agent.tasks.runSummary.running'))
    expect(within(status).getByRole('img', { name: i18next.t('message.tools.status.done') })).toBeInTheDocument()
  })
})
