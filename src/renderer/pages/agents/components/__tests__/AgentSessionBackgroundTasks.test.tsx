import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { AgentRunTaskStopsProvider } from '../AgentRunTaskStops'
import { AgentBackgroundTaskSegment } from '../AgentSessionBackgroundTasks'

const mocks = vi.hoisted(() => ({
  backgroundTasks: [] as Array<{ id: string; type: string; description: string; toolCallId?: string }>,
  taskEvents: {} as Record<string, Record<string, unknown>>,
  openAgentToolFlow: vi.fn(),
  request: vi.fn()
}))

vi.mock('@renderer/hooks/agent/useAgentSessionBackgroundTasks', () => ({
  useAgentSessionBackgroundTasks: () => mocks.backgroundTasks
}))

vi.mock('@renderer/hooks/agent/useAgentSessionTaskEvents', () => ({
  useAgentSessionTaskEvents: () => mocks.taskEvents
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (...args: unknown[]) => mocks.request(...args)
  }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) => `${key}:${options?.count ?? ''}`
  })
}))

describe('AgentBackgroundTaskSegment', () => {
  beforeEach(() => {
    mocks.backgroundTasks = []
    mocks.taskEvents = {}
    mocks.openAgentToolFlow.mockReset()
    mocks.request.mockReset()
  })

  it('aggregates running tasks into one capsule with openable rows', async () => {
    mocks.backgroundTasks = [
      { id: 'shell', type: 'local_bash', description: 'pnpm test', toolCallId: 'launch' },
      { id: 'subagent', type: 'subagent', description: 'Review changes', toolCallId: 'spawn' },
      { id: 'workflow', type: 'local_workflow', description: 'Release flow' }
    ]
    const user = userEvent.setup()
    const { container } = render(
      <AgentBackgroundTaskSegment sessionId="session-1" onOpenToolFlow={mocks.openAgentToolFlow} />
    )

    const label = screen.getByText('agent.composer.background_running:3')
    expect(label).toBeVisible()
    expect(container.querySelector('.animation-shimmer')).not.toBeNull()

    await user.hover(label)
    const details = await screen.findByTestId('agent-background-task-details')
    expect(within(details).getByText('Release flow')).toBeVisible()
    fireEvent.click(within(details).getByRole('button', { name: 'pnpm test' }))
    expect(mocks.openAgentToolFlow).toHaveBeenCalledWith({
      toolCallId: 'launch',
      taskId: 'shell',
      title: 'pnpm test',
      flowKind: 'shell'
    })
    fireEvent.click(within(details).getByRole('button', { name: 'Review changes' }))
    expect(mocks.openAgentToolFlow).toHaveBeenCalledWith({
      toolCallId: 'spawn',
      taskId: 'subagent',
      title: 'Review changes',
      flowKind: 'subagent'
    })
  })

  it('opens a shell task from its latest task event when the snapshot has no call id', async () => {
    mocks.backgroundTasks = [{ id: 'shell', type: 'local_bash', description: 'git log -S pending' }]
    mocks.taskEvents = {
      shell: {
        event: 'started',
        taskId: 'shell',
        toolUseId: 'cmd-shell',
        taskType: 'local_bash',
        status: 'in_progress'
      }
    }
    const user = userEvent.setup()
    render(<AgentBackgroundTaskSegment sessionId="session-1" onOpenToolFlow={mocks.openAgentToolFlow} />)

    await user.hover(screen.getByText('agent.composer.background_running:1'))
    const details = await screen.findByTestId('agent-background-task-details')
    fireEvent.click(within(details).getByRole('button', { name: 'git log -S pending' }))
    expect(mocks.openAgentToolFlow).toHaveBeenCalledWith({
      toolCallId: 'cmd-shell',
      taskId: 'shell',
      title: 'git log -S pending',
      flowKind: 'shell'
    })
  })

  it('stops a running shell task from the capsule', async () => {
    mocks.backgroundTasks = [{ id: 'shell', type: 'local_bash', description: 'pnpm test', toolCallId: 'launch' }]
    mocks.request.mockResolvedValue(true)
    const user = userEvent.setup()
    render(
      <AgentRunTaskStopsProvider>
        <AgentBackgroundTaskSegment sessionId="session-1" />
      </AgentRunTaskStopsProvider>
    )

    await user.hover(screen.getByText('agent.composer.background_running:1'))
    const details = await screen.findByTestId('agent-background-task-details')
    const stop = within(details).getByRole('button', { name: /agent\.right_pane\.status\.stop_run_task/ })
    fireEvent.click(stop)

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('ai.agent.session.stop_background_task', {
        sessionId: 'session-1',
        taskId: 'shell'
      })
    )
    expect(stop).toBeDisabled()
  })

  it('hides stop when the task cannot be stopped', async () => {
    mocks.backgroundTasks = [{ id: 'shell', type: 'local_bash', description: 'pnpm test' }]
    mocks.taskEvents = { shell: { taskId: 'shell', canStop: false } }
    const user = userEvent.setup()
    render(
      <AgentRunTaskStopsProvider>
        <AgentBackgroundTaskSegment sessionId="session-1" />
      </AgentRunTaskStopsProvider>
    )

    await user.hover(screen.getByText('agent.composer.background_running:1'))
    const details = await screen.findByTestId('agent-background-task-details')
    expect(within(details).queryByRole('button', { name: /agent\.right_pane\.status\.stop_run_task/ })).toBeNull()
  })

  it('keeps the capsule calm while foreground generation owns the shimmer', () => {
    mocks.backgroundTasks = [{ id: 'shell', type: 'local_bash', description: 'sleep 300' }]
    const { container } = render(<AgentBackgroundTaskSegment sessionId="session-1" streaming />)
    expect(screen.getByText('agent.composer.background_running:1')).toBeVisible()
    expect(container.querySelector('.animation-shimmer')).toBeNull()
  })

  it('renders nothing without running background tasks', () => {
    const { container } = render(<AgentBackgroundTaskSegment sessionId="session-1" />)
    expect(container).toBeEmptyDOMElement()
  })
})
