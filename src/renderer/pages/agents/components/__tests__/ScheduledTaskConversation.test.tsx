import { mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentTaskRunAttention, ScheduledTaskEntity } from '@shared/data/api/schemas/agents'

import { TaskConversationButton, TaskConversationNotice, TaskConversationStatus } from '../ScheduledTaskConversation'
import { formatRunWhen } from '../ScheduledTaskRuns'

const { openRoute } = vi.hoisted(() => ({ openRoute: vi.fn() }))
vi.mock('@renderer/services/mainWindowNavigation', () => ({ openRoute }))

const defaultQuery = mockUseQuery.getMockImplementation()!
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

function serve(tasks: ScheduledTaskEntity[], running: AgentTaskRunAttention['running'] = []) {
  mockUseQuery.mockImplementation((path, options) => {
    const data =
      path === '/agent-task-conversations'
        ? tasks
        : path === '/agent-task-runs/attention'
          ? { unread: [], running }
          : undefined
    if (data === undefined) return defaultQuery(path, options)
    return { data, isLoading: false, isRefreshing: false, error: undefined, refetch: vi.fn(), mutate: vi.fn() }
  })
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  openRoute.mockClear()
})
afterEach(() => {
  vi.useRealTimers()
  mockUseQuery.mockImplementation(defaultQuery)
})

describe('scheduled task conversation', () => {
  it("tells a bound conversation how long its task's newest run has been going", () => {
    serve(
      [task('daily', 'active', 'conv')],
      [
        { taskId: 'daily', startedAt: minutesAgo(5) },
        { taskId: 'daily', startedAt: minutesAgo(40) }
      ]
    )
    render(<TaskConversationNotice sessionId="conv" />)

    expect(screen.getByRole('status')).toHaveTextContent(
      i18next.t('scheduledTasks.conversation.notice.running', { name: 'Task daily', minutes: 5 })
    )
  })

  it('says a queued run is about to start instead of counting minutes', () => {
    serve([task('daily', 'active', 'conv')], [{ taskId: 'daily', startedAt: null }])
    render(<TaskConversationNotice sessionId="conv" />)

    expect(screen.getByRole('status')).toHaveTextContent(
      i18next.t('scheduledTasks.conversation.notice.queued', { name: 'Task daily' })
    )
  })

  it.each(['paused', 'missed'] as const)('offers to manage a %s bound task from its conversation', async (status) => {
    serve([task('daily', status, 'conv')])
    render(<TaskConversationNotice sessionId="conv" />)

    expect(
      screen.getByText(i18next.t('scheduledTasks.conversation.notice.paused', { name: 'Task daily' }))
    ).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: i18next.t('scheduledTasks.conversation.manage') }))
    expect(openRoute).toHaveBeenCalledWith('/app/scheduled-tasks', { taskId: 'daily' })
  })

  it('stays out of conversations without a task and of idle active tasks', () => {
    serve([task('daily', 'active', 'conv'), task('other', 'paused', 'elsewhere')])
    const { container } = render(
      <>
        <TaskConversationNotice sessionId="conv" />
        <TaskConversationNotice sessionId="plain" />
        <TaskConversationButton sessionId="plain" />
      </>
    )

    expect(container).toBeEmptyDOMElement()
  })

  it("opens the bound task from the conversation's header", async () => {
    serve([task('daily', 'active', 'conv')])
    render(<TaskConversationButton sessionId="conv" />)

    await userEvent.click(screen.getByRole('button', { name: i18next.t('scheduledTasks.conversation.button') }))
    expect(openRoute).toHaveBeenCalledWith('/app/scheduled-tasks', { taskId: 'daily' })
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
      const { unmount } = render(<TaskConversationStatus binding={binding} />)
      expect(screen.getByTestId('scheduled-task-conversation-status')).toHaveTextContent(text)
      unmount()
    }
  })

  // Catches the spinner of a run in progress hiding that the conversation has an unread reply.
  it('keeps the unread dot beside a run in progress', () => {
    render(
      <TaskConversationStatus
        binding={{ task: task('daily', 'active', 'conv'), run: { taskId: 'daily', startedAt: minutesAgo(1) } }}
        unread
      />
    )
    const status = screen.getByTestId('scheduled-task-conversation-status')
    expect(status).toHaveTextContent(i18next.t('agent.tasks.runSummary.running'))
    expect(within(status).getByRole('img', { name: i18next.t('message.tools.status.done') })).toBeInTheDocument()
  })
})
