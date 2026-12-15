import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { beforeAll, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import type { AgentTaskRunListItem } from '@shared/data/api/schemas/agents'

import { TaskRunList } from '../ScheduledTaskRuns'

vi.mock('@cherrystudio/ui', async () => {
  const { MockCherrystudioUI } = await import('@test-mocks/renderer/CherrystudioUI')
  const button = await import('@cherrystudio/ui/components/primitives/button')
  return { ...MockCherrystudioUI, ...button }
})
const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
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
  const delivered = screen.getByRole('button', { name: /^.*delivered.*View in conversation$/ })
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
