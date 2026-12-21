import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'

import { AgentTasksPage } from '../AgentTasksPage'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

// The code editor needs app providers; the prompt field is not under test here.
vi.mock('@renderer/components/PromptEditorField', () => ({ default: () => null }))

const { ipcRequest } = vi.hoisted(() => ({ ipcRequest: vi.fn() }))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: ipcRequest },
  useIpcOn: vi.fn()
}))

let completed = false
let manyTasks = false
let dailyReviewExtra: Record<string, unknown> = {}

const task = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  agentId: 'agent-1',
  name,
  prompt: 'Summarize new PRs',
  trigger: { kind: 'cron', exprs: ['0 9 * * 1-5'] },
  timeoutMinutes: 10,
  workspace: { type: 'system' },
  reuseSession: false,
  reuseSessionId: null,
  enabled: true,
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...extra
})

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  HTMLElement.prototype.hasPointerCapture ??= () => false
  HTMLElement.prototype.releasePointerCapture ??= () => {}
  HTMLElement.prototype.scrollIntoView = () => {}
})

beforeEach(() => {
  completed = false
  manyTasks = false
  dailyReviewExtra = {}
  MockUseDataApiUtils.resetMocks()
  ipcRequest.mockReset().mockResolvedValue({})
  mockUseQuery.mockImplementation((path, options) => ({
    data:
      path === '/agents/:agentId/tasks'
        ? {
            items:
              manyTasks && options?.query && 'page' in options.query && options.query.page === 2
                ? [task('t51', 'On the second page')]
                : [
                    task('t1', 'Daily review', dailyReviewExtra),
                    task('t2', 'Weekly report', { enabled: false, status: 'paused' })
                  ],
            total: manyTasks ? 51 : 2
          }
        : path === '/agent-tasks/:taskId'
          ? task('t1', 'Daily review', { ...dailyReviewExtra, status: completed ? 'completed' : 'active' })
          : path === '/agents/:agentId/tasks/:taskId/logs'
            ? {
                items: [
                  { id: 'run-3', scheduleId: 't1', startedAt: '2026-01-04T09:00:00.000Z', status: 'interrupted' },
                  { id: 'run-2', scheduleId: 't1', startedAt: '2026-01-03T09:00:00.000Z', status: 'missed' },
                  { id: 'run-1', scheduleId: 't1', startedAt: '2026-01-02T09:00:00.000Z', status: 'completed' }
                ]
              }
            : undefined,
    isLoading: false,
    isRefreshing: false,
    error: undefined,
    refetch: vi.fn(),
    mutate: vi.fn()
  }))
})

// AC7: this Agent's tasks, pause and resume, and the task form with the Agent fixed.
describe('AgentTasksPage', () => {
  it("lists this Agent's tasks and pauses or resumes them", async () => {
    const user = userEvent.setup()
    render(
      <AgentTasksPage agentId="agent-1" agentName="Reviewer" agentType="claude-code" onCreateWithAgent={vi.fn()} />
    )

    expect(screen.getByText('Daily review')).toBeInTheDocument()
    expect(within(screen.getByRole('button', { name: /Weekly report/ })).getByText('已暂停')).toBeInTheDocument()

    await user.click(screen.getByRole('switch', { name: /Daily review/ }))
    await waitFor(() =>
      expect(ipcRequest).toHaveBeenCalledWith('ai.agent.task.pause', { agentId: 'agent-1', taskId: 't1' })
    )
    await user.click(screen.getByRole('switch', { name: /Weekly report/ }))
    await waitFor(() =>
      expect(ipcRequest).toHaveBeenCalledWith('ai.agent.task.resume', { agentId: 'agent-1', taskId: 't2' })
    )
  })

  // The new-task button asks the Agent by default; the form is the menu's manual option.
  it('hands a new task to the Agent without opening the form', async () => {
    const user = userEvent.setup()
    const onCreateWithAgent = vi.fn()
    render(
      <AgentTasksPage
        agentId="agent-1"
        agentName="Reviewer"
        agentType="claude-code"
        onCreateWithAgent={onCreateWithAgent}
      />
    )

    await user.click(screen.getByRole('button', { name: '智能体创建' }))

    expect(onCreateWithAgent).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens a manual new task with this Agent fixed', async () => {
    const user = userEvent.setup()
    render(
      <AgentTasksPage agentId="agent-1" agentName="Reviewer" agentType="claude-code" onCreateWithAgent={vi.fn()} />
    )

    await user.click(screen.getByRole('button', { name: '新建任务' }))
    await user.click(await screen.findByRole('menuitem', { name: '手动创建' }))

    const agentPicker = await screen.findByRole('button', { name: '绑定智能体' })
    expect(agentPicker).toHaveTextContent('Reviewer')
    expect(agentPicker).toBeDisabled()
  })

  it('can reach the next page of this Agent’s tasks', async () => {
    manyTasks = true
    const user = userEvent.setup()
    render(
      <AgentTasksPage agentId="agent-1" agentName="Reviewer" agentType="claude-code" onCreateWithAgent={vi.fn()} />
    )

    await user.click(screen.getByRole('button', { name: '下一页' }))
    expect(screen.getByText('On the second page')).toBeInTheDocument()
    expect(screen.queryByText('Daily review')).not.toBeInTheDocument()
  })

  it('removes Run now when the open edit form’s task completes', async () => {
    const user = userEvent.setup()
    const view = render(
      <AgentTasksPage agentId="agent-1" agentName="Reviewer" agentType="claude-code" onCreateWithAgent={vi.fn()} />
    )

    await user.click(screen.getByRole('button', { name: /Daily review/ }))
    const form = await screen.findByRole('dialog')
    expect(within(form).getByRole('button', { name: /立即执行/ })).toBeInTheDocument()

    completed = true
    view.rerender(
      <AgentTasksPage agentId="agent-1" agentName="Reviewer" agentType="claude-code" onCreateWithAgent={vi.fn()} />
    )
    expect(within(form).queryByRole('button', { name: /立即执行/ })).not.toBeInTheDocument()
  })

  it('offers run history, Run now, and Delete when editing a task', async () => {
    const user = userEvent.setup()
    render(
      <AgentTasksPage agentId="agent-1" agentName="Reviewer" agentType="claude-code" onCreateWithAgent={vi.fn()} />
    )

    await user.click(screen.getByRole('button', { name: /Daily review/ }))
    const form = await screen.findByRole('dialog')
    expect(within(form).getByText('运行历史')).toBeInTheDocument()
    expect(within(form).getByText(/已完成/)).toBeInTheDocument()
    // Audit-only outcomes need their own labels in the run history.
    expect(within(form).getByText(/已错过/)).toBeInTheDocument()
    expect(within(form).getByText(/已中断/)).toBeInTheDocument()

    await user.click(within(form).getByRole('button', { name: /立即执行/ }))
    await waitFor(() =>
      expect(ipcRequest).toHaveBeenCalledWith('ai.agent.task.run', { agentId: 'agent-1', taskId: 't1' })
    )

    await user.click(within(form).getByRole('button', { name: /删除/ }))
    const confirm = screen.getAllByRole('dialog').at(-1)!
    await user.click(within(confirm).getByRole('button', { name: '删除' }))
    await waitFor(() =>
      expect(ipcRequest).toHaveBeenCalledWith('ai.agent.task.delete', {
        agentId: 'agent-1',
        taskId: 't1',
        deleteConversations: false
      })
    )
  })

  it('summarizes every rule of a multi-rule task and keeps them all when the schedule is not edited', async () => {
    dailyReviewExtra = { trigger: { kind: 'cron', exprs: ['0 9 * * *', '30 18 * * *'] } }
    const user = userEvent.setup()
    render(
      <AgentTasksPage agentId="agent-1" agentName="Reviewer" agentType="claude-code" onCreateWithAgent={vi.fn()} />
    )
    expect(screen.getByText('每天 09:00；每天 18:30')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Daily review/ }))
    const form = await screen.findByRole('dialog')
    expect(within(form).getAllByRole('toolbar', { name: '星期' })).toHaveLength(2)
    const name = within(form).getByRole('textbox', { name: /名称/ })
    await user.clear(name)
    await user.type(name, 'Twice daily')
    await user.click(within(form).getByRole('button', { name: '保存' }))
    await waitFor(() =>
      expect(ipcRequest).toHaveBeenCalledWith('ai.agent.task.update', {
        agentId: 'agent-1',
        taskId: 't1',
        patch: { name: 'Twice daily' }
      })
    )
  })

  it('closes an untouched multi-rule task without asking to discard changes', async () => {
    dailyReviewExtra = { trigger: { kind: 'cron', exprs: ['0 9,18 * * 1-5', '0 9 1 * *'] } }
    const user = userEvent.setup()
    render(
      <AgentTasksPage agentId="agent-1" agentName="Reviewer" agentType="claude-code" onCreateWithAgent={vi.fn()} />
    )

    await user.click(screen.getByRole('button', { name: /Daily review/ }))
    const form = await screen.findByRole('dialog')
    await user.click(within(form).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('saves a time added to the task as another rule', async () => {
    dailyReviewExtra = { trigger: { kind: 'cron', exprs: ['0 9 * * *', '30 18 * * *'] } }
    const user = userEvent.setup()
    render(
      <AgentTasksPage agentId="agent-1" agentName="Reviewer" agentType="claude-code" onCreateWithAgent={vi.fn()} />
    )

    await user.click(screen.getByRole('button', { name: /Daily review/ }))
    const form = await screen.findByRole('dialog')
    await user.click(within(form).getByRole('button', { name: '添加时间' }))
    await user.click(within(form).getByRole('button', { name: '保存' }))
    await waitFor(() =>
      expect(ipcRequest).toHaveBeenCalledWith('ai.agent.task.update', {
        agentId: 'agent-1',
        taskId: 't1',
        patch: { trigger: { kind: 'cron', exprs: ['0 9 * * *', '30 18,19 * * *'] } }
      })
    )
  })

  it('does not save a time left without days', async () => {
    const user = userEvent.setup()
    render(
      <AgentTasksPage agentId="agent-1" agentName="Reviewer" agentType="claude-code" onCreateWithAgent={vi.fn()} />
    )

    await user.click(screen.getByRole('button', { name: /Daily review/ }))
    const form = await screen.findByRole('dialog')
    const days = within(form).getByRole('toolbar', { name: '星期' })
    for (const day of within(days).getAllByRole('button', { pressed: true })) await user.click(day)
    expect(within(form).getByText('未选日期')).toBeInTheDocument()

    await user.click(within(form).getByRole('button', { name: '保存' }))
    expect(await within(form).findByText('每个时间至少选择一天。')).toBeInTheDocument()
    expect(ipcRequest).not.toHaveBeenCalledWith('ai.agent.task.update', expect.anything())
  })
})
