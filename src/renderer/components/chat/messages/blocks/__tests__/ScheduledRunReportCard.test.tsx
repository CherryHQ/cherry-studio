import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { MessageListItem } from '../../types'
import { ScheduledRunReportCard } from '../ScheduledRunReportCard'

vi.unmock('@cherrystudio/ui')

const navigateToRoute = vi.fn()
vi.mock('../../MessageListProvider', () => ({ useMessageListActions: () => ({ navigateToRoute }) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const taskName = 'Operations Review '.repeat(5) + '— Suffix-28574-End'
const scheduledRun = { taskId: 'task-1', runId: 'run-1', firedAt: '2026-12-14T08:00:00.000Z', taskName }
const message: MessageListItem = {
  id: 'report-1',
  role: 'user',
  topicId: 'topic-1',
  createdAt: scheduledRun.firedAt,
  status: 'success',
  presentation: 'marker'
}

describe('ScheduledRunReportCard', () => {
  it('reveals the full name on hover and keeps it readable alongside the failure and report after opening', async () => {
    const user = userEvent.setup()
    const delivery: MessageListItem['delivery'] = {
      version: 1,
      scheduledRun,
      sender: { agentId: 'agent', sessionId: 'run' },
      receiver: { agentId: 'agent', sessionId: 'bound' },
      replyPolicy: 'none',
      sourceMessageId: null,
      turnRef: null,
      inReplyTo: null,
      status: 'failed',
      outcome: 'failed',
      statusAt: scheduledRun.firedAt,
      error: { code: 'TARGET_UNAVAILABLE', message: 'No model' }
    }
    render(
      <ScheduledRunReportCard
        message={message}
        scheduledRun={scheduledRun}
        delivery={delivery}
        reportText="Review complete."
      />
    )
    const trigger = screen.getByRole('button', { name: /Suffix-28574-End/ })
    expect(screen.getByText('agent.session_delivery.status.failed')).toBeVisible()
    expect(screen.queryByText('Review complete.')).not.toBeInTheDocument()
    await user.hover(trigger)
    expect(await screen.findByRole('tooltip')).toHaveTextContent(taskName)
    await user.click(trigger)
    const content = within(screen.getByTestId('scheduled-run-report-content'))
    expect(content.getByText(taskName)).toBeVisible()
    expect(content.getByText('No model')).toBeVisible()
    expect(await content.findByText('Review complete.')).toBeVisible()
    await user.click(trigger)
    expect(screen.queryByText('Review complete.')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'agent.session_delivery.scheduled_run.open' }))
    expect(navigateToRoute).toHaveBeenCalledWith({
      path: '/app/scheduled-tasks',
      query: { taskId: 'task-1', runId: 'run-1' }
    })
  })

  it('shows the full name on keyboard focus even without expandable details', async () => {
    const user = userEvent.setup()
    render(<ScheduledRunReportCard message={message} scheduledRun={scheduledRun} delivery={undefined} />)
    const trigger = screen.getByRole('button', { name: /Suffix-28574-End/ })
    expect(trigger).not.toHaveAttribute('aria-expanded')
    await user.tab()
    expect(trigger).toHaveFocus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent(taskName)
  })
})
