import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'
import {
  AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY,
  AGENT_SESSION_TASK_EVENTS_CACHE_KEY
} from '@shared/ai/agentSessionBackgroundTasks'

const { request } = vi.hoisted(() => ({ request: vi.fn() }))

vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))
vi.unmock('@cherrystudio/ui')

import { AgentBackgroundTasksDock } from '../AgentBackgroundTasksDock'

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  request.mockReset().mockResolvedValue(true)
  vi.mocked(toast.error).mockClear()
  MockUseCacheUtils.resetMocks()
})

function runTasks() {
  MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY('session-1'), [
    { id: 'task-a', type: 'subagent', description: 'Review the parser', toolCallId: 'call-a' },
    { id: 'task-b', type: 'local_bash', description: 'pnpm test --watch', toolCallId: 'call-b' }
  ])
}

async function expand() {
  await userEvent.click(screen.getByRole('button', { name: /Background tasks \(2\)/ }))
}

it('stays hidden without running tasks and names every running task in its folded header', () => {
  const { rerender } = render(<AgentBackgroundTasksDock sessionId="session-1" />)
  expect(screen.queryByRole('button', { name: /Background tasks/ })).toBeNull()

  runTasks()
  rerender(<AgentBackgroundTasksDock sessionId="session-1" />)

  const header = screen.getByRole('button', { name: /Background tasks \(2\)/ })
  expect(header).toHaveAttribute('aria-expanded', 'false')
  expect(header).toHaveTextContent('Review the parser, pnpm test --watch')
})

it("opens a subagent's Flow view from its row and gives a shell row no Flow entry", async () => {
  runTasks()
  const onOpenFlow = vi.fn()
  render(<AgentBackgroundTasksDock sessionId="session-1" onOpenFlow={onOpenFlow} />)
  await expand()

  await userEvent.click(screen.getByRole('button', { name: 'Review the parser' }))

  expect(onOpenFlow).toHaveBeenCalledWith({ toolCallId: 'call-a', title: 'Review the parser' })
  expect(screen.queryByRole('button', { name: 'pnpm test --watch' })).toBeNull()
  expect(screen.getByText('pnpm test --watch')).toBeInTheDocument()
})

it("stops only the task whose row's Stop was clicked", async () => {
  runTasks()
  render(<AgentBackgroundTasksDock sessionId="session-1" />)
  await expand()

  const [stopA, stopB] = screen.getAllByRole('button', { name: 'Stop task' })
  await userEvent.click(stopB)

  expect(request).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledWith('ai.agent.session.stop_background_task', {
    sessionId: 'session-1',
    taskId: 'task-b'
  })
  expect(stopB).toBeDisabled()
  expect(stopA).toBeEnabled()
  expect(toast.error).not.toHaveBeenCalled()
})

it('says so and lets the user retry when Main refuses the stop', async () => {
  runTasks()
  request.mockResolvedValueOnce(false)
  render(<AgentBackgroundTasksDock sessionId="session-1" />)
  await expand()

  const stopA = screen.getAllByRole('button', { name: 'Stop task' })[0]
  await userEvent.click(stopA)

  expect(toast.error).toHaveBeenCalledWith('Failed to stop task')
  expect(stopA).toBeEnabled()
})

it('offers no Stop for a task its runtime cannot stop', async () => {
  runTasks()
  MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_TASK_EVENTS_CACHE_KEY('session-1'), {
    'task-a': { event: 'started', taskId: 'task-a', canStop: false }
  })
  render(<AgentBackgroundTasksDock sessionId="session-1" />)
  await expand()

  expect(screen.getAllByRole('button', { name: 'Stop task' })).toHaveLength(1)
})
