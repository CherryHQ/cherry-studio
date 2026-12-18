import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { TaskConversation } from '@renderer/hooks/agent/useTaskRuns'
import type { ScheduledTaskEntity } from '@shared/data/api/schemas/agents'

import { getAutomationsIndicator, SessionAutomationsList } from '../AgentRightPane/SessionAutomationsSection'
import { TaskConversationStatus } from '../ScheduledTaskConversation'
import { formatRunWhen } from '../ScheduledTaskRuns'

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
  it('shows running duration, queued, paused, missed, completed, and next run states in Automations and opens the task on Manage', async () => {
    const onOpenTask = vi.fn()
    const bindings: TaskConversation[] = [
      { task: task('running-task', 'active', 'conv'), run: { taskId: 'running-task', startedAt: minutesAgo(5) } },
      { task: task('queued-task', 'active', 'conv'), run: { taskId: 'queued-task', startedAt: null } },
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
      screen.getByText(
        `${i18next.t('scheduledTasks.detail.nextRun')} ${formatRunWhen('2026-12-17T09:00:00Z', i18next.t)}`
      )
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
      [{ task: task('daily', 'active', 'conv') }, formatRunWhen('2026-12-17T09:00:00Z', i18next.t)]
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
      [[task('later', 'active', 'conv'), soon], formatRunWhen('2026-12-16T12:00:00Z', i18next.t)],
      [
        [task('paused', 'paused', 'conv'), task('later', 'active', 'conv')],
        formatRunWhen('2026-12-17T09:00:00Z', i18next.t)
      ],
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
